import { SEGMENTS_INDEX, segmentsClient } from '../../db/client';
import { SEGMENTS_TS_END_INDEX } from '../../db/indexes';
import httpError from './http-error';
import {
  formatTimeRange,
  overlapBounds,
  OverlapBounds,
  parseTimeRange
} from './timerange';

// The empty timerange (AppNote 0008): what a flow without segments covers.
export const EMPTY_TIMERANGE = '()';

// The eternal timerange: the whole timeline, and the spec's default window.
const ETERNITY = '_';

type Index = { ddoc: string; name: string };
type Condition = Record<string, string>;

const findOne = async (
  flowId: string,
  field: 'ts_start' | 'ts_end',
  condition: Condition | null,
  dir: 'asc' | 'desc',
  index: Index
): Promise<{ timerange: string; ts_start: string; ts_end: string } | null> => {
  const result = await segmentsClient.find({
    selector: condition
      ? { flow_id: flowId, [field]: condition }
      : { flow_id: flowId },
    sort: [{ flow_id: dir }, { [field]: dir }],
    fields: ['timerange', 'ts_start', 'ts_end'],
    use_index: [index.ddoc, index.name],
    limit: 1
  });
  return result.docs[0] ?? null;
};

// The first and last segments of a flow that overlap a window. A segment
// [ts_start, ts_end) overlaps it when ts_end is after the window start and
// ts_start is before the window end (see overlapBounds).
//
// Segments of one flow do not overlap each other (the TAMS API requires it), so
// ordering them by ts_start or by ts_end gives the same order. The first
// overlapping segment is then the first that ends after the window start, if it
// also starts before the window end; and the last is the last that starts
// before the window end, if it also ends after the window start. Each is one
// entry read from the [flow_id, ts_end] or [flow_id, ts_start] index, so the
// cost does not grow with the number of segments.
const overlappingEnds = async (flowId: string, bounds: OverlapBounds) => {
  const endsAfterStart =
    bounds.endAbove === null ? null : { [bounds.endOp]: bounds.endAbove };
  const startsBeforeEnd =
    bounds.startBelow === null ? null : { [bounds.startOp]: bounds.startBelow };

  const [first, last] = await Promise.all([
    findOne(flowId, 'ts_end', endsAfterStart, 'asc', SEGMENTS_TS_END_INDEX),
    findOne(flowId, 'ts_start', startsBeforeEnd, 'desc', SEGMENTS_INDEX)
  ]);
  if (first === null || last === null) {
    return null;
  }
  const { startBelow, startOp, endAbove } = bounds;
  const firstStartsBeforeEnd =
    startBelow === null ||
    (startOp === '$lt'
      ? first.ts_start < startBelow
      : first.ts_start <= startBelow);
  const lastEndsAfterStart = endAbove === null || last.ts_end > endAbove;
  return firstStartsBeforeEnd && lastEndsAfterStart ? { first, last } : null;
};

// The timerange a flow covers, computed from its segments (AppNote 0008): from
// the start of its earliest segment to the end of its latest one, keeping the
// inclusivity of those bounds, or the empty timerange if it has none.
//
// With a window, only the segments that partially or wholly overlap it count,
// and they count whole: the result is their extent, not clipped to the window
// (GET /flows/{flowId} `timerange` parameter). An unparseable window is a 400.
export const flowTimerange = async (
  flowId: string,
  window: string = ETERNITY
): Promise<string> => {
  let bounds: OverlapBounds;
  try {
    bounds = overlapBounds(window);
  } catch {
    // An unparseable timerange is a client error, not a server error.
    throw httpError(400, `Invalid timerange "${window}"`);
  }
  // An empty window overlaps nothing.
  if (bounds.empty) {
    return EMPTY_TIMERANGE;
  }

  const ends = await overlappingEnds(flowId, bounds);
  if (ends === null) {
    return EMPTY_TIMERANGE;
  }
  const start = parseTimeRange(ends.first.timerange);
  const end = parseTimeRange(ends.last.timerange);
  return formatTimeRange({
    start: start.start,
    startInclusive: start.startInclusive,
    end: end.end,
    endInclusive: end.endInclusive
  });
};
