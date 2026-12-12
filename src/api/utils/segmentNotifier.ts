// In-process notifier that lets a long-polling reader learn of a new segment as
// soon as it is registered.
//
// GET /flows/{id}/segments?wait_ms=...&newer_than=... holds the request here
// (hold) until a segment is announced for the same flow (notify), the wait runs
// out, or the client goes away. Waiters are plain promises in a map keyed by flow
// id; nothing is persisted.
//
// A held request is woken both by a POST handled by THIS process and, across
// instances, by the segments `_changes` feed (see segmentFeed.ts): a registration
// on another instance arrives on this instance's feed follower, which calls
// notifySegments, so a reader held here is woken no matter which instance stored
// the segment.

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

// One set of long-poll waiters. The production routes share a single default
// instance (the exported module functions below), but the class can be
// instantiated so two in-process gateway cores can hold separate waiter sets in a
// test (see segmentFeed.test.ts).
export class SegmentNotifier {
  private readonly waiters = new Map<string, Set<Waiter>>();
  private total = 0;

  // Hold a request for `flowId` for at most `ms` (clamped to the server max).
  // Returns null when no hold is possible (long-poll disabled, nothing to wait,
  // or over the cap in total or for this flow); the caller then answers
  // immediately.
  hold(flowId: string, ms: number, signal?: AbortSignal): Hold | null {
    const wait = Math.min(ms, maxWaitMs());
    if (!(wait > 0) || this.total >= maxWaiters()) return null;
    if (signal?.aborted) return null;
    if ((this.waiters.get(flowId)?.size ?? 0) >= maxWaitersPerFlow())
      return null;

    let settle!: (outcome: HoldOutcome) => void;
    const done = new Promise<HoldOutcome>((resolve) => {
      let settled = false;
      const onAbort = () => settle('aborted');
      settle = (outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        const set = this.waiters.get(flowId);
        if (set?.delete(waiter) && set.size === 0) this.waiters.delete(flowId);
        this.total--;
        resolve(outcome);
      };
      const timer = setTimeout(() => settle('timeout'), wait);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    const waiter: Waiter = { settle };
    let set = this.waiters.get(flowId);
    if (!set) this.waiters.set(flowId, (set = new Set()));
    set.add(waiter);
    this.total++;
    return { done, release: () => settle('aborted') };
  }

  // Wake every request held for `flowId`. Called after a segment was written.
  notifySegments(flowId: string): void {
    const set = this.waiters.get(flowId);
    if (!set) return;
    for (const waiter of [...set]) waiter.settle('notified');
  }

  // Number of requests currently held (all flows). For tests and diagnostics.
  heldCount(): number {
    return this.total;
  }

  // Release every held request at once, as if its wait had timed out: each
  // answers with the current listing. Called on shutdown so held long-polls do
  // not keep server.close() waiting up to the maximum wait.
  releaseAll(): void {
    for (const set of [...this.waiters.values()]) {
      for (const waiter of [...set]) waiter.settle('timeout');
    }
  }
}

// The default notifier shared by the production routes.
export const defaultNotifier = new SegmentNotifier();

export const hold = (
  flowId: string,
  ms: number,
  signal?: AbortSignal
): Hold | null => defaultNotifier.hold(flowId, ms, signal);
export const notifySegments = (flowId: string): void =>
  defaultNotifier.notifySegments(flowId);
export const heldCount = (): number => defaultNotifier.heldCount();
export const releaseAll = (): void => defaultNotifier.releaseAll();
