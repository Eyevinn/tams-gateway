// Reclaim media objects that no surviving Flow Segment references.
//
// A media object can be referenced by Flow Segments in more than one Flow (see
// the TAMS Object schema's `referenced_by_flows`). After deleting some segments,
// only the objects that no remaining (non-deleted) segment references may be
// removed from the store. Shared by deleteFlow and deleteSegments. The allocation
// GC worker deletes its objects through here too, and retries the failed ones.

import { pendingReclaimsClient, segmentsClient } from '../../db/client';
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

// Delete the given objects from the store, without checking for references.
// Returns the ones some store failed to delete. Logs one line per cause: a store
// that is down fails every object alike, and pending ones fail again on every
// retry.
const deleteObjects = async (objectIds: string[]): Promise<Set<string>> => {
  if (objectIds.length === 0) return new Set();
  const { errors } = await deleteS3Objects(objectIds);
  const byMessage = new Map<string, string[]>();
  for (const { message, object_id } of errors) {
    const ids = byMessage.get(message);
    if (ids) ids.push(object_id);
    else byMessage.set(message, [object_id]);
  }
  for (const [message, ids] of byMessage) {
    Logger.red(
      `Failed to delete ${ids.length} media object(s), first ${ids[0]}: ${message}`
    );
  }
  return new Set(errors.map((error) => error.object_id));
};

// Delete objects the caller knows to be unreferenced, and keep the ids of those
// a store failed to delete in pending_reclaims for retryPendingReclaims, as
// nothing else names them any more. Only objects in S3_BUCKET are kept: a
// segment stored before registration was gated on allocations can name any
// object_id, and one the gateway did not allocate may never be deletable.
// Returns whether every object was deleted.
export const deleteObjectsOrRetryLater = async (
  objectIds: string[]
): Promise<boolean> => {
  const failed = await deleteObjects(objectIds);
  const ownPrefix = `${process.env.S3_BUCKET}/`;
  const kept = [...failed].filter(
    (id) => id.startsWith(ownPrefix) && id !== ownPrefix
  );
  if (kept.length > 0) {
    // An id that is already pending comes back as a per-document conflict.
    await withCouchRetry(() =>
      pendingReclaimsClient.bulk({ docs: kept.map((_id) => ({ _id })) })
    );
  }
  return failed.size === 0;
};

// Delete the subset of the given object_ids that no remaining segment
// references. Call after the segment docs are deleted so the just-deleted
// segments do not count as references. A store that fails to delete an object
// does not fail the request; the object is kept to be retried.
export const reclaimUnreferencedObjects = async (
  objectIds: string[]
): Promise<void> => {
  const candidates = [...new Set(objectIds.filter(Boolean))];
  if (candidates.length === 0) return;
  await deleteObjectsOrRetryLater(await findUnreferencedObjects(candidates));
};

// Try every pending object again, checking its references afresh, and forget
// the ones that are gone or in use again. Stops at a page where every delete
// fails, which is what an unreachable store looks like. Called by the
// allocation GC worker under its sweep lease; two passes at once are harmless,
// as deleting an object twice is and the documents are deleted by _rev.
export const retryPendingReclaims = async (): Promise<void> => {
  let startkey: string | undefined;
  for (;;) {
    const page = await withCouchRetry(() =>
      pendingReclaimsClient.list({
        limit: RECLAIM_BATCH + 1,
        ...(startkey === undefined ? {} : { startkey })
      })
    );
    const rows = page.rows.slice(0, RECLAIM_BATCH);
    if (rows.length === 0) return;
    const failed = await deleteObjects(
      await findUnreferencedObjects(rows.map((row) => row.id))
    );
    const settled = rows.filter((row) => !failed.has(row.id));
    if (settled.length === 0) return;
    await withCouchRetry(() =>
      pendingReclaimsClient.bulk({
        docs: settled.map((row) => ({
          _id: row.id,
          _rev: row.value.rev,
          _deleted: true
        }))
      })
    );
    startkey = page.rows.at(RECLAIM_BATCH)?.id;
    if (startkey === undefined) return;
  }
};

export default reclaimUnreferencedObjects;
