import { Static, Type } from '@sinclair/typebox';
import { FastifyPluginCallback } from 'fastify';
import Segment from '../../../db/schemas/segments/Segment';
import { DBSegment } from '../../../db/schemas/segments/Segments';
import { segmentsClient, allocationsClient } from '../../../db/client';
import {
  CUTOVER_MARKER_ID,
  DBAllocationDoc
} from '../../../db/schemas/allocations/Allocation';
import { SEGMENTS_OBJECT_INDEX } from '../../../db/indexes';
import getOrUndefined from '../../../db/getOrUndefined';
import { parseTimeRange, segmentKeys, toKey } from '../../utils/timerange';
import withCouchRetry from '../../../db/withCouchRetry';
import notifyWebhooks from '../../utils/notifyWebhooks';
import { recordSegments } from '../../utils/liveEdge';
import { notifySegments } from '../../utils/segmentNotifier';
import { StepTimer } from '../../utils/stepTimer';
import { drainPending, trackPending } from '../../utils/pendingWork';
import { graceMs } from '../../utils/minObjectTimeout';
import Logger from '../../../utils/Logger';

// Longest shutdown waits for in-flight webhook deliveries.
const SHUTDOWN_WEBHOOK_WAIT_MS = 5000;

// Cutover window inputs (issue #126, triage point 1). An object with no
// allocation record and no existing registration is accepted only while now is
// within graceMs() of the cutover marker, so objects allocated just before the
// upgrade still register. The window is exactly the GC worker's grace
// (minObjectTimeout.ts), reusing the same S3_PUT_URL_TTL resolver as the signing
// path, so the two can never drift and an object is never rejected here while the
// GC worker would still keep it (issue #175).

// Outcome of the allocation guard for one request. `rejected` maps an object_id
// to the reason it may not be registered for this flow; every prepared segment
// referencing it fails. `consumable` maps an allowed object_id (one allocated
// for this flow) to the _rev of its allocation record, which is deleted once the
// segment write for that object succeeds.
interface GuardResult {
  rejected: Map<string, string>;
  consumable: Map<string, string>;
}

// A single segment or an array of segments, per the TAMS spec.
const PostSegmentsBody = Type.Union([Segment, Type.Array(Segment)]);

// Error object (TAMS `error.json`) describing why a segment failed to register.
const SegmentError = Type.Object({
  type: Type.String(),
  summary: Type.String(),
  time: Type.String()
});

// 200 response body: the segments that could not be registered.
const FailedSegments = Type.Object({
  failed_segments: Type.Array(
    Type.Object({
      object_id: Type.String(),
      timerange: Type.Optional(Type.String()),
      error: Type.Optional(SegmentError)
    })
  )
});

const PostSegmentsParams = Type.Object({
  id: Type.String()
});

const opts = {
  schema: {
    tags: ['Storage & Segments'],
    description: 'Register one segment or an array of segments for a flow',
    body: PostSegmentsBody,
    response: {
      // Partial success: some segments failed to register. Full success is 201
      // with no body (not declared here, as an empty body needs no schema).
      // A single-segment request rejected by the allocation guard replies 400
      // with an error body (issue #126); it is left unschematised so Fastify's
      // own schema-validation 400s keep their default shape.
      200: FailedSegments
    }
  }
};

type FailedSegment = Static<typeof FailedSegments>['failed_segments'][number];
type SegmentDoc = Static<typeof DBSegment>;

// A segment whose document was computed successfully and is queued for the bulk
// write. `segment` is the request entry minus get_urls (the shape emitted in
// the flows/segments_added event); `doc` is the stored CouchDB document.
interface PreparedSegment {
  doc: SegmentDoc;
  segment: Static<typeof Segment>;
  object_id: string;
  timerange: string;
}

const byIdDocs = (
  byId: Map<string, PreparedSegment>,
  ids: string[]
): SegmentDoc[] =>
  ids.flatMap((docId) => {
    const p = byId.get(docId);
    return p ? [p.doc] : [];
  });

const registrationError = (
  object_id: string,
  timerange: string | undefined,
  message: string
): FailedSegment => ({
  object_id,
  ...(timerange !== undefined ? { timerange } : {}),
  error: {
    type: 'RegistrationError',
    summary: message,
    time: new Date().toISOString()
  }
});

// Read the cutover marker's created_at (epoch ms), or undefined if the marker
// does not exist. The allocations database holds allocation records and this one
// marker, so narrow on the marker-only field rather than casting.
const cutoverCreatedAt = async (): Promise<number | undefined> => {
  const marker = await getOrUndefined(allocationsClient, CUTOVER_MARKER_ID);
  if (marker && 'created_at' in marker) {
    return marker.created_at;
  }
  return undefined;
};

// How many object lookups one request keeps in flight.
const OBJECT_LOOKUP_CONCURRENCY = 10;

// Whether any segment, in any flow, references the object. SEGMENTS_OBJECT_INDEX
// is read as a view for one key, so the cost depends neither on the size of the
// database nor on how many segments reference the object.
const isRegistered = async (objectId: string): Promise<boolean> => {
  const res = await withCouchRetry(() =>
    segmentsClient.view<null>(
      SEGMENTS_OBJECT_INDEX.ddoc,
      SEGMENTS_OBJECT_INDEX.name,
      // `keys` sends the id in a POST body: `key` would put it in the URL, which
      // a long id overflows. Index keys are arrays; a bare string matches nothing.
      { keys: [[objectId]], reduce: false, limit: 1 }
    )
  );
  // nano resolves with '' when a 200 response is cut off. That must not read as
  // "not registered", which the cutover window accepts.
  if (!Array.isArray(res?.rows)) {
    throw new Error('Malformed response to the object registration lookup');
  }
  // CouchDB matches keys by collation, so the row can be for an equivalent but
  // different id. That does not count as a registration of this one. If both are
  // registered this one may be rejected, but never wrongly accepted.
  return res.rows.some(
    (row) => (row.key as unknown as [string])[0] === objectId
  );
};

// The given object_ids that no segment references, in order. Each id has its own
// lookup: in one query for all of them, the segments of a much-reused object
// could fill the result and hide the others.
const findUnregisteredObjects = async (
  objectIds: string[]
): Promise<string[]> => {
  const unregistered: string[] = [];
  for (let i = 0; i < objectIds.length; i += OBJECT_LOOKUP_CONCURRENCY) {
    const ids = objectIds.slice(i, i + OBJECT_LOOKUP_CONCURRENCY);
    const registered = await Promise.all(ids.map(isRegistered));
    unregistered.push(...ids.filter((_, index) => !registered[index]));
  }
  return unregistered;
};

// Decide which object_ids in a registration request may be registered for the
// flow (issue #126, TAMS "SHOULD reject registrations referencing a newly
// created Media Object not intended for the Flow / SHOULD accept reuse of an
// existing object from another Flow"). One bulk allocations fetch, one indexed
// segments lookup per miss, and the marker read only when a miss survives that.
// No HEAD/GET against object storage.
//
// For each distinct object_id:
//   - an allocation record for THIS flow  -> allowed, record consumed on write;
//   - an allocation record for ANOTHER flow (never registered) -> rejected,
//     record kept (triage point 2);
//   - no record but registered as a segment in ANY flow -> allowed (cross-flow
//     reuse of an existing object);
//   - no record and never registered -> allowed during the cutover window
//     (one log line), rejected after it.
const checkAllocations = async (
  flowId: string,
  prepared: PreparedSegment[]
) => {
  const rejected = new Map<string, string>();
  const consumable = new Map<string, DBAllocationDoc>();
  const objectIds = [...new Set(prepared.map((p) => p.object_id))];
  if (objectIds.length === 0) return { rejected, consumable };

  // One allocations fetch: records are keyed by object_id (_id). fetch uses
  // POST /_all_docs with include_docs, so a batch of ids never overflows the URL.
  const fetched = await withCouchRetry(() =>
    allocationsClient.fetch({ keys: objectIds })
  );
  // Objects whose record was removed: registered once, or garbage collected.
  const removed = new Set<string>();
  const recordByObject = new Map<
    string,
    { flow_id: string; doc: DBAllocationDoc }
  >();
  for (const row of fetched.rows) {
    // fetch rows are a union of found rows ({ id, doc }) and not_found rows
    // ({ key, error }). A removed record is a found row with value.deleted and
    // no doc.
    const r = row as {
      id?: string;
      value?: { deleted?: boolean };
      doc?: DBAllocationDoc;
    };
    if (r.id && r.value?.deleted) removed.add(r.id);
    if (r.id && r.doc?.flow_id && r.doc._rev) {
      recordByObject.set(r.id, { flow_id: r.doc.flow_id, doc: r.doc });
    }
  }

  const noRecord: string[] = [];
  for (const objectId of objectIds) {
    const record = recordByObject.get(objectId);
    if (!record) {
      noRecord.push(objectId);
    } else if (record.flow_id === flowId) {
      consumable.set(objectId, record.doc);
    } else {
      rejected.set(
        objectId,
        `object ${objectId} is allocated to another flow and was not allocated for flow ${flowId}`
      );
    }
  }

  if (noRecord.length === 0) return { rejected, consumable };

  // An object already registered as a segment in ANY flow is allowed cross-flow
  // reuse.
  const unknown = await findUnregisteredObjects(noRecord);
  if (unknown.length === 0) return { rejected, consumable };

  // Objects with neither a record nor an existing registration. Accept them only
  // inside the post-upgrade cutover window, so objects allocated just before the
  // allocations database existed still register; reject them after it. One whose
  // record was removed was allocated since then and may be gone from the store,
  // so it is rejected inside the window too. No HEAD fallback. A missing marker
  // fails closed (reject).
  const createdAt = await cutoverCreatedAt();
  const withinCutover =
    createdAt !== undefined && Date.now() < createdAt + graceMs();
  for (const objectId of unknown) {
    if (withinCutover && !removed.has(objectId)) {
      Logger.yellow(
        `Accepting segment for object ${objectId} in flow ${flowId}: no ` +
          'allocation record, within the post-upgrade cutover window'
      );
    } else {
      rejected.set(
        objectId,
        `object ${objectId} was not allocated for flow ${flowId} and is not registered in any flow`
      );
    }
  }
  return { rejected, consumable };
};

// How often a registration looks again when a record it is about to renew has
// changed under it.
const RENEW_ATTEMPTS = 3;

// Run the guard, then restart the age of every record it will consume, before
// any segment is written. The allocation GC deletes a record against the
// revision it read and only then the object, so a renewed record makes that
// delete conflict, or is too young for a later sweep. Without this a sweep that
// looked for the segment before it was written deletes the object of a segment
// just registered. A renewal the GC (or another registration) got to first
// conflicts instead, and the guard looks again. One bulk write, only for objects
// that still have a record.
const runAllocationGuard = async (
  flowId: string,
  prepared: PreparedSegment[]
): Promise<GuardResult> => {
  for (let attempt = 0; attempt < RENEW_ATTEMPTS; attempt++) {
    const { rejected, consumable } = await checkAllocations(flowId, prepared);
    const records = [...consumable.values()];
    const revs = new Map<string, string>();
    if (records.length === 0) return { rejected, consumable: revs };

    const now = Date.now();
    const results = await withCouchRetry(() =>
      allocationsClient.bulk({
        docs: records.map((record) => ({
          ...record,
          // Never earlier: a record may be dated ahead of now.
          allocated_at: Math.max(record.allocated_at, now)
        }))
      })
    );
    const failed = results.find((r) => r.error && r.error !== 'conflict');
    if (failed) {
      throw new Error(`failed to renew an allocation record: ${failed.reason}`);
    }
    if (results.some((r) => r.error)) continue;
    // bulk preserves the order of the docs it was given.
    records.forEach((record, i) => {
      revs.set(record._id, results[i]?.rev ?? (record._rev as string));
    });
    return { rejected, consumable: revs };
  }
  throw new Error('allocation records kept changing during registration');
};

// Register a batch of segments with bulk CouchDB I/O instead of a per-segment
// get-then-insert loop. The deterministic _id (`<flow>:<ts_start>:<object_id>`)
// makes a re-post an idempotent upsert rather than an append.
//
// The loop the gateway used before did 2N sequential round-trips (a GET to read
// the current _rev, then a PUT) for N segments, which made a 500-segment POST
// take ~22s even though CouchDB itself can absorb tens of thousands of docs per
// second through _bulk_docs. It also 409'd when recreating a segment whose _id
// had been deleted: a plain GET returns 404 for a tombstone, so the insert ran
// without the tombstone's _rev and conflicted. This handler instead:
//   1. computes every doc once,
//   2. writes every doc in one _bulk_docs request with no _rev (a new segment
//      has no stored doc, so this is the whole cost on the live path), and
//   3. for the docs that come back 409 (a re-post, or a recreate after delete),
//      fetches their current _rev in one _all_docs keys request (which returns
//      the rev even for a DELETED/tombstoned id) and retries just those once.
// Per-doc bulk errors are mapped back to failed_segments so a partial failure
// degrades to 200 exactly as before.
//
// Returns 201 (no body) when every segment is stored, or 200 with the list of
// failures (continuing past failures, per the spec) when some could not be
// registered.
const postSegments: FastifyPluginCallback = (fastify, _, next) => {
  // Webhooks run after the reply, so close() does not wait for them: drain the
  // pending deliveries (capped) so a SIGTERM does not lose segments_added events.
  fastify.addHook('onClose', async () => {
    await drainPending(SHUTDOWN_WEBHOOK_WAIT_MS);
  });
  fastify.post<{
    Body: Static<typeof PostSegmentsBody>;
    Reply:
      | Static<typeof FailedSegments>
      | Static<typeof SegmentError>
      | undefined;
    Params: Static<typeof PostSegmentsParams>;
  }>('/flows/:id/segments', opts, async (request, reply) => {
    const { id } = request.params;
    const body = request.body;
    const segments = Array.isArray(body) ? body : [body];

    const timer = new StepTimer();
    const registeredAt = Date.now();
    const failed: FailedSegment[] = [];
    const prepared: PreparedSegment[] = [];

    // Compute each document. A bad timerange fails only its own segment; the
    // rest of the batch proceeds.
    for (const entry of segments) {
      // get_urls are presigned on read, never stored (dropped here).
      const { get_urls: _getUrls, ...segment } = entry;
      try {
        const { tsStart, tsEnd } = segmentKeys(segment.timerange);
        // The id uses the start as written, not the normalised ts_start, so
        // ids stored before keys were normalised stay valid.
        const idStart = toKey(parseTimeRange(segment.timerange).start!);
        prepared.push({
          object_id: segment.object_id,
          timerange: segment.timerange,
          segment,
          doc: {
            ...segment,
            _id: `${id}:${idStart}:${segment.object_id}`,
            flow_id: id,
            ts_start: tsStart,
            ts_end: tsEnd,
            registered_at: registeredAt
          }
        });
      } catch (err) {
        failed.push(
          registrationError(
            segment.object_id,
            segment.timerange,
            err instanceof Error ? err.message : String(err)
          )
        );
      }
    }

    // Allocation guard (issue #126): decide which object_ids this flow may
    // register. Segments referencing a rejected object_id fail (the rest of the
    // batch proceeds); records for allowed, this-flow objects are consumed after
    // their segment is written.
    const guard = await runAllocationGuard(id, prepared);
    for (const p of prepared) {
      const reason = guard.rejected.get(p.object_id);
      if (reason) {
        failed.push(registrationError(p.object_id, p.timerange, reason));
      }
    }
    const allowed = prepared.filter((p) => !guard.rejected.has(p.object_id));

    // Successfully registered segments, emitted in the flows/segments_added event.
    const registered: Static<typeof Segment>[] = [];
    const storedDocs: Static<typeof DBSegment>[] = [];

    if (allowed.length > 0) {
      try {
        // Two ids in one batch can collapse to the same _id (same flow, start
        // and object). _bulk_docs rejects duplicate _ids within one request, so
        // keep the last write per _id and key the existing-rev lookup by _id.
        const byId = new Map<string, PreparedSegment>();
        for (const p of allowed) {
          byId.set(p.doc._id, p);
        }
        // Write every doc in one _bulk_docs request WITHOUT looking up revs
        // first. A new segment never has a stored doc: the _id is deterministic
        // but the object_id is a fresh uuid per /storage allocation, so the
        // common live path is a single CouchDB round-trip.
        const outcome = new Map<string, { error?: string; reason?: string }>();
        const record = (
          docs: Array<{ _id: string }>,
          results: Array<{ error?: string; reason?: string }>
        ) =>
          results.forEach((result, index) => {
            // bulk preserves the order of the docs it was given.
            outcome.set(docs[index]._id, result);
          });

        const docs = [...byId.values()].map(({ doc }) => doc);
        record(
          docs,
          await timer.time('bulk', () =>
            withCouchRetry(() => segmentsClient.bulk({ docs }))
          )
        );

        // A doc that already exists (a re-post of the same segment, or a
        // recreate after delete) comes back as a 409 conflict. Only for those,
        // fetch the current rev and retry once, so a re-post still upserts.
        //
        // This MUST use fetchRevs (POST /_all_docs with the keys in the request
        // body), not list({ keys }) which puts the keys in the query string: a
        // real batch of segment ids overflows CouchDB's URL limit (414).
        // _all_docs returns a row for a tombstoned id with value.deleted ===
        // true and the tombstone's rev, which we reuse so a recreate-after-
        // delete does not 409 again. A never-existed id comes back as an error
        // row (not_found) with no value and is not retried.
        const conflictIds = docs
          .filter(({ _id }) => outcome.get(_id)?.error === 'conflict')
          .map(({ _id }) => _id);
        if (conflictIds.length > 0) {
          const existing = await timer.time('revs', () =>
            withCouchRetry(() =>
              segmentsClient.fetchRevs({ keys: conflictIds })
            )
          );
          const revById = new Map<string, string>();
          for (const row of existing.rows) {
            // fetchRevs rows are a union of found rows ({ id, value.rev }, with
            // value.deleted on a tombstone) and not_found rows ({ key, error });
            // narrow both off one cast and keep only rows that carry a rev.
            const r = row as { id?: string; value?: { rev?: string } };
            if (r.id && r.value?.rev) {
              revById.set(r.id, r.value.rev);
            }
          }
          // A conflicting doc with no rev row (it vanished between the write and
          // the lookup) is retried once without a _rev rather than reported
          // failed; if it conflicts again the real error is reported below.
          const retryDocs = byIdDocs(byId, conflictIds).map((doc) => {
            const rev = revById.get(doc._id);
            return rev ? { ...doc, _rev: rev } : doc;
          });
          if (retryDocs.length > 0) {
            record(
              retryDocs,
              await timer.time('bulk', () =>
                withCouchRetry(() => segmentsClient.bulk({ docs: retryDocs }))
              )
            );
          }
        }

        for (const [docId, source] of byId) {
          const result = outcome.get(docId);
          if (!result) continue;
          if (result.error) {
            failed.push(
              registrationError(
                source.object_id,
                source.timerange,
                result.reason || result.error
              )
            );
          } else {
            registered.push(source.segment);
            storedDocs.push(source.doc);
          }
        }
      } catch (err) {
        // The bulk fetch or write failed as a whole (e.g. CouchDB unreachable
        // after retries). Every segment we attempted to write failed.
        const message = err instanceof Error ? err.message : String(err);
        for (const p of allowed) {
          failed.push(registrationError(p.object_id, p.timerange, message));
        }
      }
    }

    // Consume the allocation records of objects that were registered for this
    // flow. Best-effort and only after a successful write: a failed delete
    // leaves a stale record (GC'd by issue #127), it never loses a segment. One
    // bulk delete for the whole batch.
    const storedObjectIds = new Set(storedDocs.map((d) => d.object_id));
    const toDelete = [...guard.consumable.entries()]
      .filter(([objectId]) => storedObjectIds.has(objectId))
      .map(([objectId, rev]) => ({
        _id: objectId,
        _rev: rev,
        _deleted: true
      }));
    if (toDelete.length > 0) {
      try {
        await withCouchRetry(() => allocationsClient.bulk({ docs: toDelete }));
      } catch (err) {
        request.log.error(
          { err, flowId: id },
          'failed to delete consumed allocation records'
        );
      }
    }

    const logTiming = () =>
      request.log.info(
        {
          flowId: id,
          segments: segments.length,
          failed: failed.length,
          timingMs: timer.fields()
        },
        'segment registration timing'
      );

    // Wake long-polling readers of this flow (GET ...?wait_ms=) now that the
    // segments are stored, before the reply so they do not wait on it.
    if (registered.length > 0) {
      recordSegments(id, storedDocs);
      notifySegments(id);
    }

    // Steps measured so far go out as Server-Timing; the webhook step runs after
    // the reply, so it is only in the log line below.
    const serverTiming = timer.header();
    if (serverTiming) reply.header('Server-Timing', serverTiming);

    // Reply first: webhook delivery must not delay the response. notifyWebhooks
    // never throws; the catch is a last guard against an unhandled rejection.
    //
    // A single-segment request (not an array) whose one object is rejected by
    // the allocation guard returns 400 with an error body, per the TAMS
    // SHOULD-reject clause; an array always returns 200 with failed_segments so
    // the rest of the batch still registers (issue #126, acceptance criterion 3).
    const singleRejected =
      !Array.isArray(body) && guard.rejected.has(segments[0].object_id);
    if (singleRejected) {
      reply.code(400).send({
        type: 'RegistrationError',
        summary: guard.rejected.get(segments[0].object_id) as string,
        time: new Date().toISOString()
      });
    } else if (failed.length > 0) {
      reply.code(200).send({ failed_segments: failed });
    } else {
      reply.code(201).send(undefined);
    }

    // Emit the segments-added notification for the segments that registered,
    // after the reply has been sent. Skip when none succeeded.
    if (registered.length > 0) {
      trackPending(
        timer
          .time('webhooks', () =>
            notifyWebhooks(
              'flows/segments_added',
              { flow_id: id, segments: registered },
              { flowId: id }
            )
          )
          .catch((err) => {
            request.log.error(
              { err },
              'segments_added webhook notification failed'
            );
          })
          .finally(() => logTiming())
      );
    } else {
      logTiming();
    }
  });
  next();
};

export default postSegments;
