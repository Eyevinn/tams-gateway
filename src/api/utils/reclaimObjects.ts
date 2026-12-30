// Reclaim media objects that no surviving Flow Segment references.
//
// A media object can be referenced by Flow Segments in more than one Flow (see
// the TAMS Object schema's `referenced_by_flows`). After deleting some segments,
// only the objects that no remaining (non-deleted) segment references may be
// removed from the store. Shared by deleteFlow and deleteSegments. The allocation
// GC worker deletes its objects through here too, and retries the failed ones.

import { pendingReclaimsClient, segmentsClient } from '../../db/client';
import deleteS3Objects from './deleteS3Objects';
import Logger from '../../utils/Logger';
import withCouchRetry from '../../db/withCouchRetry';

// How many object_ids to check per $in query. One round resolves the whole
// batch when none are still referenced (the common case once a flow's own
// segments are deleted); otherwise a few rounds as referenced ids drop out.
const RECLAIM_BATCH = 1000;

const findUnreferencedObjects = async (
  objectIds: string[]
): Promise<string[]> => {
  const unreferenced: string[] = [];
  // Batched reference check (one query for up to RECLAIM_BATCH objects instead
  // of one per object). For each batch we keep a `remaining` set of candidates
  // and ask for ANY surviving segment that references one of them ($in, backed
  // by SEGMENTS_OBJECT_INDEX; deleted segments are already excluded from Mango
  // results). Every returned segment proves its object_id is still referenced,
  // so we drop that id from `remaining`.
  //
  // Safety invariant (no live object is ever wrongly reclaimed): an object_id is
  // declared unreferenced ONLY when a query whose $in still INCLUDED it returns
  // zero docs, i.e. no segment references any id in the set. A page `limit` can
  // therefore never cause a referenced object to be reclaimed; in the worst case
  // a crowded result just costs another round. Termination: a non-empty result
  // removes at least one id from `remaining`, so it strictly shrinks.
  for (let i = 0; i < objectIds.length; i += RECLAIM_BATCH) {
    const remaining = new Set(objectIds.slice(i, i + RECLAIM_BATCH));
    while (remaining.size > 0) {
      const ids = [...remaining];
      const referencing = await withCouchRetry(() =>
        segmentsClient.find({
          selector: { object_id: { $in: ids } },
          fields: ['object_id'],
          limit: ids.length
        })
      );
      if (referencing.docs.length === 0) {
        // No surviving segment references any remaining id: all reclaimable.
        for (const id of remaining) unreferenced.push(id);
        break;
      }
      for (const doc of referencing.docs) {
        const objectId = (doc as { object_id?: string }).object_id;
        if (objectId) remaining.delete(objectId);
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
