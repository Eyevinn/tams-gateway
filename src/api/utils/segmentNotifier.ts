// In-process notifier that lets a long-polling reader learn of a new segment as
// soon as it is registered.
//
// GET /flows/{id}/segments?wait_ms=...&newer_than=... holds the request here
// (hold) until postSegments announces a segment for the same flow (notify), the
// wait runs out, or the client goes away. Waiters are plain promises in a map
// keyed by flow id; nothing is persisted.
//
// Single instance: a held request is only woken by a POST handled by THIS
// process. With several gateway pods behind one ingress a POST on pod A does not
// wake a reader held on pod B, which then simply times out and answers with the
// current result (no worse than polling). Cross-pod notification is not built.
// deletionWorker makes the same single-instance assumption.

import {
  DEFAULT_LONG_POLL_MAX_WAITERS,
  DEFAULT_LONG_POLL_MAX_WAITERS_PER_FLOW,
  DEFAULT_LONG_POLL_MAX_WAIT_MS,
  parseMs
} from '../../config';

export type HoldOutcome = 'notified' | 'timeout' | 'aborted';

export interface Hold {
  // Settles once, with why the hold ended.
  done: Promise<HoldOutcome>;
  // Drop the hold early (e.g. the data turned out to be there already). Settles
  // `done` as 'aborted' and frees the slot. Safe to call after it settled.
  release: () => void;
}

interface Waiter {
  settle: (outcome: HoldOutcome) => void;
}

const waiters = new Map<string, Set<Waiter>>();
let total = 0;

// Read the limits per call, like the other env-driven settings, so tests and
// deployments need no wiring.
export const maxWaitMs = (): number =>
  parseMs(process.env.LONG_POLL_MAX_WAIT_MS, DEFAULT_LONG_POLL_MAX_WAIT_MS);
const maxWaiters = (): number =>
  parseMs(process.env.LONG_POLL_MAX_WAITERS, DEFAULT_LONG_POLL_MAX_WAITERS);
const maxWaitersPerFlow = (): number =>
  parseMs(
    process.env.LONG_POLL_MAX_WAITERS_PER_FLOW,
    DEFAULT_LONG_POLL_MAX_WAITERS_PER_FLOW
  );

// Hold a request for `flowId` for at most `ms` (clamped to the server max).
// Returns null when no hold is possible (long-poll disabled, nothing to wait, or
// over the cap in total or for this flow); the caller then answers immediately.
export const hold = (
  flowId: string,
  ms: number,
  signal?: AbortSignal
): Hold | null => {
  const wait = Math.min(ms, maxWaitMs());
  if (!(wait > 0) || total >= maxWaiters()) return null;
  if (signal?.aborted) return null;
  if ((waiters.get(flowId)?.size ?? 0) >= maxWaitersPerFlow()) return null;

  let settle!: (outcome: HoldOutcome) => void;
  const done = new Promise<HoldOutcome>((resolve) => {
    let settled = false;
    const onAbort = () => settle('aborted');
    settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const set = waiters.get(flowId);
      if (set?.delete(waiter) && set.size === 0) waiters.delete(flowId);
      total--;
      resolve(outcome);
    };
    const timer = setTimeout(() => settle('timeout'), wait);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  const waiter: Waiter = { settle };
  let set = waiters.get(flowId);
  if (!set) waiters.set(flowId, (set = new Set()));
  set.add(waiter);
  total++;
  return { done, release: () => settle('aborted') };
};

// Wake every request held for `flowId`. Called after a segment was written.
export const notifySegments = (flowId: string): void => {
  const set = waiters.get(flowId);
  if (!set) return;
  for (const waiter of [...set]) waiter.settle('notified');
};

// Number of requests currently held (all flows). For tests and diagnostics.
export const heldCount = (): number => total;

// Release every held request at once, as if its wait had timed out: each answers
// with the current listing. Called on shutdown so held long-polls do not keep
// server.close() waiting up to the maximum wait.
export const releaseAll = (): void => {
  for (const set of [...waiters.values()]) {
    for (const waiter of [...set]) waiter.settle('timeout');
  }
};
