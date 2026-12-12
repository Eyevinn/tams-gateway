// In-process background worker that executes Flow Delete Requests.
//
// DELETE /flows/{id} and DELETE /flows/{id}/segments persist a request with
// status `created` and return 202 immediately, so the client is never bound by
// the OSC ingress (~50-60s) request timeout for a large deletion. This worker,
// started from server.ts at startup and stopped on shutdown, claims pending
// requests and runs the per-batch delete + reclaim (performDeletion) to
// completion server-side, moving status created -> started -> done (or ->
// error).
//
// Resume: on startup, and on every poll, the worker scans for claimable
// requests (`created`, or `started` with an expired lease). A `started` request
// left behind by a crashed or restarted instance is re-claimed and re-run once
// its lease expires; performDeletion is idempotent (it re-finds whatever
// segments still remain), so resuming a partially-done request finishes it
// without double-deleting.
//
// Concurrency: several gateway instances can run this worker. A claim stores an
// owner id (per-process, generated at start) and a lease expiry through the
// existing `_rev` compare-and-swap, so only one instance wins a given request.
// Only an unowned (`created`) request, or a `started` request whose lease has
// expired (or a `started` request from before this change, with no lease fields,
// treated as expired), can be claimed. The owner renews the lease while
// performDeletion runs; if a renewal loses the CAS, another instance has taken
// the request over, so this instance stops working on it and does not write a
// terminal status. A crashed instance's request is recovered after its lease
// expires. CouchDB stays the only source of truth; the instance keeps no state
// that affects correctness.

import { v4 as uuidv4 } from 'uuid';
import { deletionRequestsClient } from '../../db/client';
import { DeletionRequestDoc } from '../../db/schemas/deletion-requests/DeletionRequest';
import performDeletion from './performDeletion';
import withCouchRetry from '../../db/withCouchRetry';
import Logger from '../../utils/Logger';

// How often to poll for pending requests when idle.
const POLL_INTERVAL_MS = Number(process.env.DELETION_WORKER_POLL_MS) || 2000;

// How long a claim holds a request before another instance may take it over.
const LEASE_DURATION_MS = Number(process.env.DELETION_WORKER_LEASE_MS) || 30000;

// How often the owner renews its lease while performDeletion runs. Must be well
// below LEASE_DURATION_MS so a brief CouchDB hiccup does not drop a live lease.
const LEASE_RENEW_MS =
  Number(process.env.DELETION_WORKER_LEASE_RENEW_MS) || 10000;

// This instance's owner id, written into every request it claims. Per process,
// so a restart or a second instance uses a different id.
const OWNER_ID = uuidv4();

let timer: NodeJS.Timeout | null = null;
let running = false; // a process() pass is in flight
let stopped = false; // stop() requested; do not schedule further passes

// Whether a request can be claimed now. A `created` request is always free; a
// `started` request is free only once its lease has expired, and a `started`
// request with no lease fields (claimed before this change) is treated as
// expired so it is recovered. Terminal requests are never claimable.
const isClaimable = (doc: DeletionRequestDoc, now: number): boolean => {
  if (doc.status === 'created') return true;
  if (doc.status === 'started') {
    if (!doc.lease_expiry) return true;
    return Date.parse(doc.lease_expiry) <= now;
  }
  return false;
};

// Fetch a claimable request to work on. The selector returns `created` requests
// and `started` requests whose lease has expired or is absent, so a request
// another instance is actively leasing is skipped. The status equality is backed
// by DELETION_REQUESTS_STATUS_INDEX; the lease_expiry range is a post-filter.
// isClaimable re-checks the returned doc against the current time.
const findPending = async (): Promise<DeletionRequestDoc | undefined> => {
  const nowIso = new Date().toISOString();
  const res = await withCouchRetry(() =>
    deletionRequestsClient.find({
      selector: {
        $or: [
          { status: 'created' },
          { status: 'started', lease_expiry: { $exists: false } },
          { status: 'started', lease_expiry: { $lte: nowIso } }
        ]
      },
      limit: 1
    })
  );
  return res.docs[0] as DeletionRequestDoc | undefined;
};

// Claim a request by moving it to `started` and stamping this instance's owner
// id and a fresh lease expiry. Uses the doc's _rev so a concurrent claim loses
// with a 409 (returned as undefined) rather than both running.
const claim = async (
  doc: DeletionRequestDoc,
  now: number
): Promise<DeletionRequestDoc | undefined> => {
  const updated = new Date(now).toISOString();
  const leaseExpiry = new Date(now + LEASE_DURATION_MS).toISOString();
  const next = {
    ...doc,
    status: 'started' as const,
    owner: OWNER_ID,
    lease_expiry: leaseExpiry,
    updated
  };
  try {
    const res = await deletionRequestsClient.insert(next);
    return { ...next, _rev: res.rev };
  } catch (e: unknown) {
    if ((e as { statusCode?: number }).statusCode === 409) {
      // Lost the claim (or the doc moved on); let the next poll re-evaluate.
      return undefined;
    }
    throw e;
  }
};

// Keeps a claimed request's lease alive while performDeletion runs. Renews via
// the same `_rev` compare-and-swap as the claim; a 409 means another instance
// took the request over, which flips `lost` and stops the renewal so this
// instance abandons the request instead of writing a terminal status over the
// new owner's work.
type Renewal = { stop: () => void; readonly lost: boolean };

const startRenewal = (lease: { doc: DeletionRequestDoc }): Renewal => {
  let active = true;
  let lost = false;
  let timer: NodeJS.Timeout | null = null;

  const schedule = () => {
    timer = setTimeout(() => void renew(), LEASE_RENEW_MS);
  };

  const renew = async (): Promise<void> => {
    if (!active) return;
    const now = Date.now();
    const leaseExpiry = new Date(now + LEASE_DURATION_MS).toISOString();
    const next = {
      ...lease.doc,
      owner: OWNER_ID,
      lease_expiry: leaseExpiry,
      updated: new Date(now).toISOString()
    };
    try {
      const res = await deletionRequestsClient.insert(next);
      lease.doc = { ...next, _rev: res.rev };
      if (active) schedule();
    } catch (e: unknown) {
      if ((e as { statusCode?: number }).statusCode === 409) {
        // Another instance claimed this request: stop and let it finish.
        lost = true;
        active = false;
        Logger.red(
          `Deletion worker: lost lease on request ${lease.doc.id}; another instance took over`
        );
        return;
      }
      // Transient error: keep the lease alive by trying again next interval.
      Logger.red(
        `Deletion worker: lease renewal for request ${lease.doc.id} failed: ${
          e instanceof Error ? e.message : String(e)
        }`
      );
      if (active) schedule();
    }
  };

  schedule();
  return {
    stop: () => {
      active = false;
      if (timer) clearTimeout(timer);
    },
    get lost() {
      return lost;
    }
  };
};

// Write a terminal status for the request, re-reading the latest revision first
// so the write wins even if the doc's _rev moved on during a long-running
// delete (performDeletion can run for minutes). Returns true if the terminal
// status was persisted, false if it could not be (caller must NOT keep retrying
// the same doc in a tight loop). Never throws.
const markTerminal = async (
  doc: DeletionRequestDoc,
  status: 'done' | 'error',
  err?: unknown
): Promise<boolean> => {
  const now = new Date().toISOString();
  try {
    const latest = (await withCouchRetry(() =>
      deletionRequestsClient.get(doc.id)
    )) as DeletionRequestDoc;
    // If another writer already moved this request to a terminal state, leave it
    // alone (do not clobber a `done` with a late `error`, or vice versa).
    if (latest.status === 'done' || latest.status === 'error') return true;
    const update: DeletionRequestDoc = { ...latest, status, updated: now };
    if (status === 'error') {
      const summary = err instanceof Error ? err.message : String(err);
      update.error = { type: 'about:blank', summary, time: now };
    }
    await withCouchRetry(() => deletionRequestsClient.insert(update));
    return true;
  } catch (writeErr) {
    // Never let a bookkeeping failure crash the worker loop. Report failure so
    // the caller stops draining and waits for the next scheduled poll (built-in
    // backoff) rather than spinning on a request it cannot terminate.
    Logger.red(
      `Deletion worker: failed to record ${status} for request ${doc.id}: ${
        writeErr instanceof Error ? writeErr.message : String(writeErr)
      }`
    );
    return false;
  }
};

// Outcome of one processing pass, used by the drain loop to decide whether to
// continue immediately or back off to the poll interval.
//   'idle'       - nothing pending; stop draining.
//   'progressed' - a request reached a terminal status; keep draining.
//   'stalled'    - found a request but could not make terminal progress (lost
//                  claim, or terminal write failed); stop draining and let the
//                  scheduled poll retry after POLL_INTERVAL_MS. Prevents a tight
//                  livelock when a request cannot be moved to done/error.
type ProcessResult = 'idle' | 'progressed' | 'stalled';

const processOne = async (): Promise<ProcessResult> => {
  const now = Date.now();
  const pending = await findPending();
  if (!pending) return 'idle';
  // The request is actively leased by another instance (its lease returned by a
  // racing read before it expired). Skip it and back off.
  if (!isClaimable(pending, now)) return 'stalled';

  const claimed = await claim(pending, now);
  // Lost the claim (409). Do NOT re-pick the same doc immediately (that spins);
  // back off to the next scheduled poll.
  if (!claimed) return 'stalled';

  const lease = { doc: claimed };
  const renewal = startRenewal(lease);
  try {
    await performDeletion(claimed);
    renewal.stop();
    // Another instance took the request over mid-run: leave the terminal status
    // to it rather than clobbering its work.
    if (renewal.lost) return 'stalled';
    const ok = await markTerminal(lease.doc, 'done');
    if (ok) Logger.black(`Deletion worker: completed request ${claimed.id}`);
    return ok ? 'progressed' : 'stalled';
  } catch (err) {
    renewal.stop();
    if (renewal.lost) return 'stalled';
    Logger.red(
      `Deletion worker: request ${claimed.id} failed: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    const ok = await markTerminal(lease.doc, 'error', err);
    return ok ? 'progressed' : 'stalled';
  }
};

// One scheduler pass: drain pending requests while we make terminal progress,
// then reschedule. A 'stalled' or 'idle' result stops the drain so we wait a
// full poll interval (backoff) instead of spinning on a request we cannot
// terminate.
const tick = async (): Promise<void> => {
  if (running || stopped) return;
  running = true;
  try {
    let result: ProcessResult;
    do {
      result = await processOne();
    } while (!stopped && result === 'progressed');
  } catch (err) {
    Logger.red(
      `Deletion worker: poll failed: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  } finally {
    running = false;
    if (!stopped) {
      timer = setTimeout(() => void tick(), POLL_INTERVAL_MS);
    }
  }
};

// Start the worker. Idempotent. Runs an immediate pass (which resumes any
// non-terminal requests left by a previous process) and then polls on an
// interval. The status scan is backed by DELETION_REQUESTS_STATUS_INDEX, created
// idempotently in initDatabases (db/client.ts).
export const startDeletionWorker = (): void => {
  stopped = false;
  if (timer) return;
  Logger.black('Deletion worker: started');
  void tick();
};

// Stop the worker so the process can exit cleanly. Cancels the next scheduled
// pass; an in-flight pass finishes (it checks `stopped` between requests).
export const stopDeletionWorker = (): void => {
  stopped = true;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
};

// Exported for tests: run a single drain pass synchronously. Stops as soon as a
// pass does not make terminal progress (idle or stalled), so a request that
// cannot be terminated does not spin the loop.
export const __processAll = async (): Promise<void> => {
  while ((await processOne()) === 'progressed') {
    /* drain */
  }
};
