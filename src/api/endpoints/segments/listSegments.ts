import { Static, Type } from '@sinclair/typebox';
import { FastifyPluginCallback } from 'fastify';
import { MangoSelector } from 'nano';
import { segmentsClient } from '../../../db/client';
import ErrorResponse from '../../utils/error-response';
import Segment from '../../../db/schemas/segments/Segment';
import { DBSegment } from '../../../db/schemas/segments/Segments';
import createS3URL from '../../utils/createS3URL';
import { stores } from '../../utils/stores';
import {
  overlapBounds,
  formatTimeRange,
  parseTimestamp,
  toKey,
  writtenEndKey
} from '../../utils/timerange';
import {
  findWindowStart,
  isEmptyRange,
  withLowerTsStart,
  WindowStart
} from '../../utils/segmentWindow';
import httpError from '../../utils/http-error';
import { StepTimer } from '../../utils/stepTimer';
import { hold, releaseAll } from '../../utils/segmentNotifier';
import {
  CAP,
  liveEdgeEnabled,
  liveEdgeVersion,
  newestEnd,
  primeLiveEdge,
  serveLiveEdge
} from '../../utils/liveEdge';
import { feedHealthy } from '../../utils/segmentFeed';

const SegmentsArray = Type.Array(Segment);

const DEFAULT_LIMIT = 1000;

const opts = {
  schema: {
    tags: ['Storage & Segments'],
    description:
      'List flow segments. Gateway extension (long-poll): with wait_ms > 0 ' +
      'and newer_than (a TAI timestamp "<sec>:<nanosec>"), if the flow has no ' +
      'segment ending after newer_than the request is held until a segment is ' +
      'registered for this flow or wait_ms elapses (clamped to the server ' +
      'maximum), then answered like a plain call. Without these parameters, ' +
      'or when something newer exists, it answers immediately.',
    querystring: {
      type: 'object',
      properties: {
        timerange: { type: 'string' },
        limit: { type: 'integer', minimum: 0 },
        reverse_order: { type: 'boolean', default: false },
        // Only return presigned (true) or non-presigned (false) get_urls.
        presigned: { type: 'boolean' },
        // Add each get_url's storage_id.
        verbose_storage: { type: 'boolean', default: false },
        // Opaque paging cursor (trait_resource_paged_key): the ts_start key of
        // the first segment of the requested page, as returned in a prior
        // response's X-Paging-NextKey / Link header. Every cursor the gateway
        // issues is a 20-digit zero-padded nanosecond key (toKey in
        // ../../utils/timerange), so reject anything else with 400 rather than
        // merge an arbitrary string into the ts_start Mango selector: a value
        // ordered differently by JS and CouchDB can contradict the timerange
        // bound and make CouchDB drop the index and scan every segment (#139).
        page: { type: 'string', pattern: '^[0-9]{20}$' },
        // Long-poll extension, see the route description.
        wait_ms: { type: 'integer', minimum: 0 },
        newer_than: { type: 'string' }
      }
    },
    response: {
      200: SegmentsArray
    }
  }
};

const ListSegmentsParams = Type.Object({
  id: Type.String()
});

const ListSegmentsQueries = Type.Object({
  timerange: Type.Optional(Type.String()),
  limit: Type.Optional(Type.Integer()),
  // BBC TAMS standard param: return segments newest-first. Also lets a client
  // discover the flow's latest segment cheaply with reverse_order=true&limit=1.
  reverse_order: Type.Optional(Type.Boolean()),
  presigned: Type.Optional(Type.Boolean()),
  verbose_storage: Type.Optional(Type.Boolean()),
  page: Type.Optional(Type.String()),
  wait_ms: Type.Optional(Type.Integer()),
  newer_than: Type.Optional(Type.String())
});

// Build the relative "next page" URL, preserving the active query params and
// swapping in the new cursor. Returned in the Link header per the TAMS paging
// trait (clients SHOULD follow Link rel="next").
const nextPageUrl = (
  id: string,
  query: Static<typeof ListSegmentsQueries>,
  nextKey: string
): string => {
  const params = new URLSearchParams();
  if (query.timerange) params.set('timerange', query.timerange);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.reverse_order) params.set('reverse_order', 'true');
  if (query.presigned !== undefined) {
    params.set('presigned', String(query.presigned));
  }
  if (query.verbose_storage) params.set('verbose_storage', 'true');
  params.set('page', nextKey);
  return `/flows/${id}/segments?${params.toString()}`;
};

// The timerange spanned by a page of segments (X-Paging-Timerange), derived from
// the smallest ts_start and largest ts_end among the returned docs. ts_start /
// ts_end are 20-digit zero-padded nanosecond keys, so BigInt(key) recovers the
// nanosecond count and lexicographic min/max equals numeric min/max.
const pagingTimerange = (
  docs: { ts_start: string; ts_end: string }[]
): string => {
  let minStart = BigInt(docs[0].ts_start);
  let maxEnd = BigInt(docs[0].ts_end);
  for (const doc of docs) {
    const start = BigInt(doc.ts_start);
    const end = BigInt(doc.ts_end);
    if (start < minStart) minStart = start;
    if (end > maxEnd) maxEnd = end;
  }
  return formatTimeRange({
    start: minStart,
    end: maxEnd,
    startInclusive: true,
    endInclusive: false
  });
};

// Fetch a flow's segments, filtered by timerange via the Mango index rather
// than loading every segment and filtering in memory. Paged with an opaque
// ts_start cursor: one extra row is fetched to detect whether a next page
// exists, and its ts_start becomes the next cursor (X-Paging-NextKey / Link).
const listSegments: FastifyPluginCallback = (fastify, _, next) => {
  // On shutdown, answer every held long-poll now (as if its wait timed out)
  // before the server starts waiting for connections to finish. preClose runs
  // before close() stops waiting on in-flight requests.
  fastify.addHook('preClose', async () => {
    releaseAll();
  });
  fastify.get<{
    Reply: Static<typeof SegmentsArray | typeof ErrorResponse>;
    Params: Static<typeof ListSegmentsParams>;
    Querystring: Static<typeof ListSegmentsQueries>;
  }>('/flows/:id/segments', opts, async (request, reply) => {
    const { id } = request.params;
    const {
      timerange,
      limit,
      reverse_order,
      presigned,
      verbose_storage,
      page,
      wait_ms,
      newer_than
    } = request.query;

    const timer = new StepTimer();

    // Long-poll: hold the request while the flow has nothing newer than
    // newer_than. The hold is registered BEFORE the check so a segment
    // registered in between still wakes it; the check then releases it if the
    // data was already there.
    if (wait_ms && newer_than !== undefined) {
      let newerThanKey: string;
      try {
        newerThanKey = toKey(parseTimestamp(newer_than));
      } catch {
        throw httpError(400, `Invalid newer_than "${newer_than}"`);
      }
      const closed = new AbortController();
      const onClose = () => {
        if (!reply.raw.writableFinished) closed.abort();
      };
      reply.raw.once('close', onClose);
      const held = hold(id, wait_ms, closed.signal);
      if (held) {
        try {
          // Only trust the cached newest end while the changes feed is healthy;
          // otherwise this instance may not have seen another instance's writes,
          // so read the newest end from CouchDB.
          const cachedEnd = feedHealthy() ? newestEnd(id) : undefined;
          let newestKey: string | null;
          if (cachedEnd !== undefined) {
            newestKey = cachedEnd;
          } else {
            const newest = await timer.time('newest', () =>
              segmentsClient.find({
                selector: { flow_id: id },
                sort: [{ flow_id: 'desc' }, { ts_start: 'desc' }],
                fields: ['timerange'],
                limit: 1
              })
            );
            newestKey =
              newest.docs.length > 0
                ? writtenEndKey(newest.docs[0].timerange)
                : null;
          }
          const hasNewer = newestKey !== null && newestKey > newerThanKey;
          if (hasNewer) {
            held.release();
          } else {
            const heldAt = performance.now();
            const outcome = await held.done;
            timer.add('held', performance.now() - heldAt);
            // The client went away: nothing to answer.
            if (outcome === 'aborted') return reply;
          }
        } finally {
          held.release();
          reply.raw.off('close', onClose);
        }
      } else {
        reply.raw.off('close', onClose);
      }
    }
    const selector: MangoSelector = { flow_id: id };
    let windowStart: WindowStart = { empty: false, lowerTsStart: null };
    if (timerange) {
      let bounds: ReturnType<typeof overlapBounds>;
      try {
        bounds = overlapBounds(timerange);
      } catch {
        // An unparseable timerange is a client error, not a server error.
        throw httpError(400, `Invalid timerange "${timerange}"`);
      }
      // A stored segment [ts_start, ts_end) overlaps the query when ts_start
      // is at/before the query end (inclusive end => $lte, exclusive => $lt)
      // and ts_end is strictly after the query start. See overlapBounds for
      // why the ts_end side is always strict ($gt).
      if (bounds.startBelow !== null) {
        selector.ts_start = { [bounds.startOp]: bounds.startBelow };
      }
      if (bounds.endAbove !== null) {
        selector.ts_end = { [bounds.endOp]: bounds.endAbove };
      }
      // Bound ts_start from below too, so the query reads the window and not
      // every older segment of the flow. See findWindowStart.
      windowStart = await timer.time('window', () =>
        findWindowStart(id, bounds)
      );
      if (!windowStart.empty && windowStart.lowerTsStart !== null) {
        selector.ts_start = withLowerTsStart(
          selector.ts_start as Record<string, string> | undefined,
          windowStart.lowerTsStart
        );
      }
    }

    // CouchDB requires a uniform sort direction across all fields; both ascend
    // or both descend so the [flow_id, ts_start] index can be read forward or in
    // reverse without an in-memory sort.
    const dir = reverse_order ? 'desc' : 'asc';

    // Apply the paging cursor as a bound on ts_start, merged with any timerange
    // bound on the same field. Ascending pages move forward (ts_start >= cursor);
    // descending pages move backward (ts_start <= cursor). The cursor is the
    // ts_start of the first segment of this page, so it is inclusive.
    if (page) {
      const current = selector.ts_start as Record<string, string> | undefined;
      selector.ts_start = reverse_order
        ? { ...current, $lte: page }
        : withLowerTsStart(current, page);
    }

    const max = limit ?? DEFAULT_LIMIT;
    // Fetch one extra row to detect a following page without a second query.
    // Neither an empty window nor a ts_start range that matches nothing (a
    // cursor outside the window's segments) is queried. See isEmptyRange.
    const empty =
      windowStart.empty ||
      isEmptyRange(selector.ts_start as Record<string, string> | undefined);
    // The live edge (newest segments, no window, no page) can come from memory,
    // but only while the changes feed is healthy: if it is not connected or has
    // fallen behind, bypass the live edge and read CouchDB so answers stay
    // correct across instances.
    const liveEdge =
      liveEdgeEnabled() &&
      feedHealthy() &&
      Boolean(reverse_order) &&
      !timerange &&
      !page &&
      max + 1 <= CAP;
    const fromMemory = liveEdge ? serveLiveEdge(id, max + 1) : undefined;
    let result: { docs: Array<Static<typeof DBSegment>> };
    if (empty) {
      result = { docs: [] };
    } else if (fromMemory) {
      timer.add('memory', 0);
      result = { docs: fromMemory };
    } else if (liveEdge) {
      // Read CAP rows so the flow's entry can be primed, answer from them.
      const version = liveEdgeVersion(id);
      const read = await timer.time('find', () =>
        segmentsClient.find({
          selector,
          sort: [{ flow_id: dir }, { ts_start: dir }],
          limit: CAP
        })
      );
      primeLiveEdge(id, version, read.docs, CAP);
      result = { docs: read.docs.slice(0, max + 1) };
    } else {
      result = await timer.time('find', () =>
        segmentsClient.find({
          selector,
          sort: [{ flow_id: dir }, { ts_start: dir }],
          limit: max + 1
        })
      );
    }

    const hasMore = result.docs.length > max;
    const pageDocs = hasMore ? result.docs.slice(0, max) : result.docs;
    // The next cursor is the first segment NOT included in this page, so
    // following it yields the next page with neither a gap nor (for distinct
    // ts_start values) a repeat.
    const nextKey = hasMore ? result.docs[max].ts_start : undefined;

    const segments = await timer.time('sign', () =>
      Promise.all(
        pageDocs.map(async (doc) => ({
          object_id: doc.object_id,
          timerange: doc.timerange,
          sample_count: doc.sample_count,
          sample_offset: doc.sample_offset,
          // Opaque signed Timestamp stored verbatim at registration; returned only
          // when it was set, so a segment stored without it stays omitted (the
          // spec assumes 0:0 when absent).
          ...(doc.ts_offset !== undefined ? { ts_offset: doc.ts_offset } : {}),
          // One per store, the default first. The gateway does not know which
          // stores hold the object, so a client tries them in order. Every URL
          // served is presigned, so presigned=false matches none.
          get_urls:
            presigned === false
              ? []
              : await Promise.all(
                  stores().map(async (store) => ({
                    url: await createS3URL(
                      'GET',
                      doc.object_id,
                      undefined,
                      store
                    ),
                    presigned: true,
                    // Storage metadata, which the spec leaves out unless asked.
                    ...(verbose_storage ? { storage_id: store.id } : {})
                  }))
                )
        }))
      )
    );

    // Newest segment's write-to-read delay: how long after the gateway
    // registered it the segment became visible to this query. Only meaningful
    // for the newest segment of a live flow; absent on pre-existing docs.
    const newestRegisteredAt = pageDocs.reduce<number | undefined>(
      (max, doc) =>
        doc.registered_at !== undefined &&
        (max === undefined || doc.registered_at > max)
          ? doc.registered_at
          : max,
      undefined
    );
    const serverTiming = timer.header();
    if (serverTiming) reply.header('Server-Timing', serverTiming);
    request.log.info(
      {
        flowId: id,
        count: pageDocs.length,
        timingMs: timer.fields(),
        ...(newestRegisteredAt !== undefined
          ? { newestSegmentAgeMs: Date.now() - newestRegisteredAt }
          : {})
      },
      'segment listing timing'
    );

    reply.header('X-Paging-Limit', String(max));
    reply.header('X-Paging-Count', String(pageDocs.length));
    reply.header('X-Paging-Reverse-Order', String(Boolean(reverse_order)));
    // Best-effort: every gateway-stored segment carries ts_start/ts_end, but
    // skip the span header rather than fail the request if one somehow lacks them.
    if (pageDocs.length > 0 && pageDocs[0].ts_start && pageDocs[0].ts_end) {
      reply.header('X-Paging-Timerange', pagingTimerange(pageDocs));
    }
    if (nextKey) {
      reply.header('X-Paging-NextKey', nextKey);
      reply.header(
        'Link',
        `<${nextPageUrl(id, request.query, nextKey)}>; rel="next"`
      );
    }

    reply.code(200).send(segments);
  });
  next();
};

export default listSegments;
