// In-process background worker that garbage collects allocated-but-unregistered
// Media Objects.
//
// POST /flows/{id}/storage hands out a presigned PUT URL and writes an
// allocation record (issue #126). The record is removed the moment the object is
// registered as a Flow Segment (postSegments). An object that is allocated but
// never registered would otherwise leak forever: GET /service advertises
// min_object_timeout, and the TAMS spec says a service should garbage collect
// unused Objects after that timeout (spec/TimeAddressableMediaStore.yaml, lines
// 2113-2117). This worker, started from server.ts at startup and stopped on
// shutdown, sweeps every GC_POLL_INTERVAL_MS for allocation records older than
// the grace period and reclaims the object (and its record) when no segment
// references it.
//
// Grace: an object is eligible only once it is older than graceMs()
// (minObjectTimeout.ts), which counts from the end of its presigned PUT URL, not
// the start, so an upload that uses a still-valid URL can always register before
// the record is reclaimed (issue #175). The same helper feeds the postSegments
// cutover window, so the contract and the enforcement cannot drift.
//
// Each pass starts by retrying the objects a store failed to delete earlier, here
// or in the deletion worker (retryPendingReclaims in reclaimObjects.ts).
//
// Concurrency: several gateway instances can run this worker. A single lease
// document in the allocations database (GC_LEASE_ID) gates each sweep via the
// existing _rev compare-and-swap, so only one instance sweeps at a time. An
// unexpired lease held by another instance cannot be taken; an expired one (or a
// crashed instance's lease) can. The sweep itself never relies on the lease for
// correctness: every record delete is rev-checked and every object delete
// happens only after its record delete succeeds, so even two concurrent sweeps
// can never delete a live object or double-reclaim one.

import { v4 as uuidv4 } from 'uuid';
import { allocationsClient, segmentsClient } from '../../db/client';
import {
  CUTOVER_MARKER_ID,
  GC_LEASE_ID,
  buildGcLease,
  DBAllocationDoc,
  DBGcLeaseDoc
} from '../../db/schemas/allocations/Allocation';
import { graceMs } from './minObjectTimeout';
import {
  deleteObjectsOrRetryLater,
  retryPendingReclaims
} from './reclaimObjects';
import getOrUndefined from '../../db/getOrUndefined';
import withCouchRetry from '../../db/withCouchRetry';
import Logger from '../../utils/Logger';

// How often the worker sweeps for expired allocation records. Owner decision
// (issue #127): every 5 minutes.
const GC_POLL_INTERVAL_MS = Number(process.env.ALLOCATION_GC_POLL_MS) || 300000;

// How long a sweep lease is held before another instance may take it over. One
// sweep interval, so an instance that keeps running renews its own lease each
// sweep while a crashed instance's lease is reclaimed after at most one interval.
const LEASE_DURATION_MS =
  Number(process.env.ALLOCATION_GC_LEASE_MS) || GC_POLL_INTERVAL_MS;

// How many expired records to fetch per sweep query. A sweep drains successive
// batches until no further progress is made.
const SWEEP_BATCH = 500;

// This instance's lease owner id, per process so a restart or a second instance
// uses a different id.
const OWNER_ID = uuidv4();

let timer: NodeJS.Timeout | null = null;
let running = false; // a sweep() pass is in flight
let stopped = false; // stop() requested; do not schedule further passes

// Narrow an allocations-database document to the GC lease. The lease is the only
// document carrying lease_expiry (allocation records and the cutover marker do
// not), so the presence of that field identifies it.
const isLease = (doc: unknown): doc is DBGcLeaseDoc =>
  typeof doc === 'object' &&
  doc !== null &&
  typeof (doc as { lease_expiry?: unknown }).lease_expiry === 'string';

// The documents in the allocations database that are never allocation records
// and must never be reclaimed: the #126 cutover marker and this worker's own
// sweep lease.
const RESERVED_IDS: ReadonlySet<string> = new Set([
  CUTOVER_MARKER_ID,
  GC_LEASE_ID
]);

// Is a document returned by the sweep a genuine, reclaimable allocation record?
// The allocated_at index already excludes the reserved documents, so this is
// defence in depth behind that selector: skip the cutover marker, the GC lease,
// any CouchDB _design doc, and any record missing a non-empty string object_id
// or a numeric allocated_at. Without it, a selector change that ever surfaced
// the cutover marker would delete it and then call deleteS3Objects with a
// missing object_id.
const isReclaimable = (doc: unknown): doc is DBAllocationDoc => {
  if (typeof doc !== 'object' || doc === null) return false;
  const d = doc as {
    _id?: unknown;
    object_id?: unknown;
    allocated_at?: unknown;
  };
  if (typeof d._id !== 'string') return false;
  if (RESERVED_IDS.has(d._id) || d._id.startsWith('_design/')) return false;
  return (
    typeof d.object_id === 'string' &&
    d.object_id.length > 0 &&
    typeof d.allocated_at === 'number'
  );
};

// Acquire (or renew) the sweep lease. Returns true when this instance holds it.
// An unexpired lease owned by another instance blocks the sweep; an expired
// lease, an absent lease, or this instance's own lease is (re)claimed with a
// rev-checked write so a concurrent acquire loses with a 409 rather than both
// sweeping.
const acquireLease = async (now: number): Promise<boolean> => {
  const existing = await getOrUndefined(allocationsClient, GC_LEASE_ID);
  if (isLease(existing)) {
    const unexpired = Date.parse(existing.lease_expiry) > now;
    if (unexpired && existing.owner !== OWNER_ID) return false;
  }
  const leaseExpiry = new Date(now + LEASE_DURATION_MS).toISOString();
  const rev = isLease(existing) ? existing._rev : undefined;
  try {
    await allocationsClient.insert(buildGcLease(OWNER_ID, leaseExpiry, rev));
    return true;
  } catch (e: unknown) {
    if ((e as { statusCode?: number }).statusCode === 409) return false;
    throw e;
  }
};

// Fetch one batch of allocation records whose grace has elapsed. Backed by
// ALLOCATIONS_ALLOCATED_AT_INDEX; only documents with allocated_at are indexed,
// so the cutover marker and the GC lease are never returned.
const findExpired = async (threshold: number): Promise<DBAllocationDoc[]> => {
  const res = await withCouchRetry(() =>
    allocationsClient.find({
      selector: { allocated_at: { $lte: threshold } },
      limit: SWEEP_BATCH
    })
  );
  return res.docs as DBAllocationDoc[];
};

// Delete an allocation record, rev-checked. Returns true if it was removed. A
// 409 (another writer changed it) or 404 (already gone) means a concurrent
// registration consumed the record, so the caller must abort this object's
// reclaim and never touch the object. Not retried: a retry after a silent
// success would see 404 and wrongly abort the reclaim.
const deleteRecord = async (rec: DBAllocationDoc): Promise<boolean> => {
  if (!rec._rev) return false;
  try {
    await allocationsClient.destroy(rec._id, rec._rev);
    return true;
  } catch (e: unknown) {
    const sc = (e as { statusCode?: number }).statusCode;
    if (sc === 409 || sc === 404) return false;
    throw e;
  }
};

// Reclaim one expired allocation record. Returns true when the record was
// removed (the sweep made progress), false when the reclaim was aborted because
// a concurrent registration consumed the record.
//
// An object still referenced by a surviving segment keeps its object; only the
// stale record is deleted. Otherwise the record is deleted first (rev-checked)
// and the object is deleted from the store only after that succeeds, so a
// registration racing the sweep (which also deletes the record) makes the record
// delete 409 and the object is never touched.
const reclaimExpired = async (rec: DBAllocationDoc): Promise<boolean> => {
  const objectId = rec.object_id;
  const referencing = await withCouchRetry(() =>
    segmentsClient.find({
      selector: { object_id: objectId },
      fields: ['object_id'],
      limit: 1
    })
  );
  const referenced = referencing.docs.length > 0;

  const removed = await deleteRecord(rec);
  if (!removed) return false;
  if (referenced) return true; // object is in use; only the record was stale

  // With the record gone nothing else names the object, so a failed delete is
  // kept to be retried.
  if (await deleteObjectsOrRetryLater([objectId])) {
    Logger.black(`Allocation GC: reclaimed unregistered object ${objectId}`);
  }
  return true;
};

// Run one full sweep: drain batches of expired records while progress is made.
// A batch of only non-deletable records stops the drain so the sweep never
// spins; the next scheduled sweep re-reads them fresh. "Non-deletable" covers
// both a record aborted by a concurrent registration and a document skipped by
// isReclaimable (a reserved or malformed doc): neither counts as progress, so a
// batch made only of skipped docs terminates the drain.
const sweepExpired = async (now: number): Promise<void> => {
  // graceMs() is computed per sweep (not frozen at module load) so a per-request
  // S3_PUT_URL_TTL change is covered without a restart. See minObjectTimeout.ts.
  const threshold = now - graceMs();
  for (;;) {
    if (stopped) return;
    const expired = await findExpired(threshold);
    if (expired.length === 0) return;
    let progressed = false;
    for (const rec of expired) {
      if (stopped) return;
      if (!isReclaimable(rec)) continue; // never delete a reserved/malformed doc
      if (await reclaimExpired(rec)) progressed = true;
    }
    if (!progressed) return;
  }
};

// One pass under the lease: retry earlier failed deletes, then sweep. A failed
// retry, such as an unreadable pending_reclaims, does not stop the sweep.
const runPass = async (now: number): Promise<void> => {
  if (!(await acquireLease(now))) return;
  try {
    await retryPendingReclaims();
  } catch (err) {
    Logger.red(
      `Allocation GC: retry of pending deletes failed: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  await sweepExpired(now);
};

// One scheduler pass: take the lease, sweep, reschedule. Only the lease holder
// sweeps; an instance that cannot take the lease simply waits for the next pass.
const tick = async (): Promise<void> => {
  if (running || stopped) return;
  running = true;
  try {
    await runPass(Date.now());
  } catch (err) {
    Logger.red(
      `Allocation GC: sweep failed: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  } finally {
    running = false;
    if (!stopped) {
      timer = setTimeout(() => void tick(), GC_POLL_INTERVAL_MS);
    }
  }
};

// Start the worker. Idempotent. Runs an immediate sweep and then sweeps on an
// interval. The expired-record scan is backed by ALLOCATIONS_ALLOCATED_AT_INDEX,
// created idempotently in initDatabases (db/client.ts).
export const startAllocationGcWorker = (): void => {
  stopped = false;
  if (timer) return;
  Logger.black('Allocation GC worker: started');
  void tick();
};

// Stop the worker so the process can exit cleanly. Cancels the next scheduled
// sweep; an in-flight sweep finishes its current record then checks `stopped`.
export const stopAllocationGcWorker = (): void => {
  stopped = true;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
};

// Exported for tests: run a single pass (lease, retry, drain) synchronously.
export const __sweepOnce = async (): Promise<void> => {
  await runPass(Date.now());
};
