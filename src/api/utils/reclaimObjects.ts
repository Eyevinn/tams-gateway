// Reclaim media objects that no surviving Flow Segment references.
//
// A media object can be referenced by Flow Segments in more than one Flow (see
// the TAMS Object schema's `referenced_by_flows`). After deleting some segments,
// only the objects that no remaining (non-deleted) segment references may be
// removed from the store. Shared by deleteFlow and deleteSegments.

import { segmentsClient } from '../../db/client';
import { SEGMENTS_OBJECT_INDEX } from '../../db/indexes';
import deleteS3Objects from './deleteS3Objects';
import Logger from '../../utils/Logger';
import withCouchRetry from '../../db/withCouchRetry';

// How many object_ids to look up per query.
const RECLAIM_BATCH = 1000;

// Most rows one lookup may return, sent explicitly so that a response shorter
// than this is known to be complete. (With no limit, CouchDB would silently
// apply a lower configured query_limit; an explicit limit above it is an
// error, and the lookup is sent again with the server's maximum.) Well above
// RECLAIM_BATCH, so one lookup normally resolves a batch even when its objects
// are referenced by several flows.
const LOOKUP_LIMIT = 10_000;

// The maximum CouchDB names when it refuses a limit above its query_limit.
const serverMaxLimit = (e: unknown): number | undefined => {
  const { error, reason } = e as { error?: string; reason?: string };
  if (error !== 'query_parse_error') return undefined;
  const max = /^Limit is too large, must not exceed (\d+)$/.exec(reason ?? '');
  return max ? Number(max[1]) : undefined;
};

const findUnreferencedObjects = async (
  objectIds: string[]
): Promise<string[]> => {
  const unreferenced: string[] = [];
  let limit = LOOKUP_LIMIT;
  // SEGMENTS_OBJECT_INDEX is queried as a view, with one key per object_id,
  // rather than through Mango: Mango cannot turn $in into index ranges, so it
  // reads the whole index for every batch. The index has a row per (non-deleted)
  // segment, keyed [object_id], and the view query brings it up to date first,
  // just as a Mango query does.
  //
  // Safety invariant (no live object is ever wrongly reclaimed): an object_id is
  // declared unreferenced ONLY when a complete response to a lookup that still
  // INCLUDED it has no row for it. A response that fills the limit sent with
  // that lookup may be cut short, so it only rules ids out and the rest are
  // looked up again. Apart from a refused limit, anything other than a
  // well-formed response throws, and nothing in the batch is reclaimed.
  for (let i = 0; i < objectIds.length; i += RECLAIM_BATCH) {
    const remaining = new Set(objectIds.slice(i, i + RECLAIM_BATCH));
    while (remaining.size > 0) {
      const before = remaining.size;
      let res;
      try {
        res = await withCouchRetry(() =>
          segmentsClient.view<null>(
            SEGMENTS_OBJECT_INDEX.ddoc,
            SEGMENTS_OBJECT_INDEX.name,
            {
              // Index keys are arrays; a bare string would match nothing.
              keys: [...remaining].map((id) => [id]),
              reduce: false,
              limit
            }
          )
        );
      } catch (e: unknown) {
        const max = serverMaxLimit(e);
        // Only ever lower the limit, so that this cannot loop.
        if (max === undefined || max < 1 || max >= limit) throw e;
        limit = max;
        continue;
      }
      // nano resolves with '' when CouchDB fails part-way through a 200 response
      // and the JSON is cut off.
      if (!Array.isArray(res?.rows)) {
        throw new Error('Malformed response to the object reference lookup');
      }
      for (const row of res.rows) {
        const objectId = (row.key as unknown as [string])[0];
        remaining.delete(objectId);
      }
      if (res.rows.length < limit) {
        // Complete: no surviving segment references any remaining id.
        for (const id of remaining) unreferenced.push(id);
        break;
      }
      // CouchDB matches keys by collation, so a row can carry an id that is
      // equivalent to a requested one but not identical. Stop rather than loop
      // if a full response holds nothing else.
      if (remaining.size === before) {
        throw new Error('Object reference lookup made no progress');
      }
    }
  }
  return unreferenced;
};

// Delete the subset of the given object_ids that no remaining segment
// references. Storage reclaim is best-effort: the segment docs are already gone,
// so a failed object delete is logged (the leak is visible and recoverable)
// rather than failing the request. Call after the segment docs are deleted so
// the just-deleted segments do not count as references.
export const reclaimUnreferencedObjects = async (
  objectIds: string[]
): Promise<void> => {
  const candidates = [...new Set(objectIds.filter(Boolean))];
  if (candidates.length === 0) return;
  const unreferenced = await findUnreferencedObjects(candidates);
  if (unreferenced.length === 0) return;
  const { errors } = await deleteS3Objects(unreferenced);
  for (const error of errors) {
    Logger.red(
      `Failed to delete media object ${error.object_id}: ${error.message}`
    );
  }
};

export default reclaimUnreferencedObjects;
