import { Static, Type } from '@sinclair/typebox';
import { FastifyPluginCallback } from 'fastify';
import Segment from '../../../db/schemas/segments/Segment';
import { DBSegment } from '../../../db/schemas/segments/Segments';
import { segmentsClient } from '../../../db/client';
import { segmentKeys } from '../../utils/timerange';
import withCouchRetry from '../../../db/withCouchRetry';
import notifyWebhooks from '../../utils/notifyWebhooks';
import { recordSegments } from '../../utils/liveEdge';
import { notifySegments } from '../../utils/segmentNotifier';
import { StepTimer } from '../../utils/stepTimer';
import { drainPending, trackPending } from '../../utils/pendingWork';

// Longest shutdown waits for in-flight webhook deliveries.
const SHUTDOWN_WEBHOOK_WAIT_MS = 5000;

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
    Reply: Static<typeof FailedSegments> | undefined;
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
        prepared.push({
          object_id: segment.object_id,
          timerange: segment.timerange,
          segment,
          doc: {
            ...segment,
            _id: `${id}:${tsStart}:${segment.object_id}`,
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

    // Successfully registered segments, emitted in the flows/segments_added event.
    const registered: Static<typeof Segment>[] = [];
    const storedDocs: Static<typeof DBSegment>[] = [];

    if (prepared.length > 0) {
      try {
        // Two ids in one batch can collapse to the same _id (same flow, start
        // and object). _bulk_docs rejects duplicate _ids within one request, so
        // keep the last write per _id and key the existing-rev lookup by _id.
        const byId = new Map<string, PreparedSegment>();
        for (const p of prepared) {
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
        // after retries). Every prepared segment in the batch failed.
        const message = err instanceof Error ? err.message : String(err);
        for (const p of prepared) {
          failed.push(registrationError(p.object_id, p.timerange, message));
        }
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
    if (failed.length > 0) {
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
