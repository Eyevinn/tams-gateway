import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { hold, notifySegments, heldCount } from './segmentNotifier';

beforeEach(() => {
  vi.useFakeTimers();
  delete process.env.LONG_POLL_MAX_WAIT_MS;
  delete process.env.LONG_POLL_MAX_WAITERS;
  delete process.env.LONG_POLL_MAX_WAITERS_PER_FLOW;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('segmentNotifier', () => {
  it('wakes only the holds of the notified flow', async () => {
    const a = hold('a', 1000)!;
    const b = hold('b', 1000)!;
    notifySegments('a');
    await expect(a.done).resolves.toBe('notified');
    expect(heldCount()).toBe(1);
    notifySegments('b');
    await expect(b.done).resolves.toBe('notified');
    expect(heldCount()).toBe(0);
  });

  it('times out and frees the slot', async () => {
    const h = hold('a', 500)!;
    vi.advanceTimersByTime(500);
    await expect(h.done).resolves.toBe('timeout');
    expect(heldCount()).toBe(0);
  });

  it('clamps the wait to LONG_POLL_MAX_WAIT_MS', async () => {
    process.env.LONG_POLL_MAX_WAIT_MS = '100';
    const h = hold('a', 60000)!;
    vi.advanceTimersByTime(100);
    await expect(h.done).resolves.toBe('timeout');
  });

  it('is off when the max wait is 0 or the wait is 0', () => {
    expect(hold('a', 0)).toBeNull();
    process.env.LONG_POLL_MAX_WAIT_MS = '0';
    expect(hold('a', 1000)).toBeNull();
  });

  it('removes the hold when the signal aborts', async () => {
    const ctl = new AbortController();
    const h = hold('a', 1000, ctl.signal)!;
    ctl.abort();
    await expect(h.done).resolves.toBe('aborted');
    expect(heldCount()).toBe(0);
  });

  it('refuses a hold over the total or per-flow cap', async () => {
    process.env.LONG_POLL_MAX_WAITERS = '2';
    process.env.LONG_POLL_MAX_WAITERS_PER_FLOW = '1';
    const a = hold('a', 1000)!;
    expect(hold('a', 1000)).toBeNull();
    const b = hold('b', 1000)!;
    expect(hold('c', 1000)).toBeNull();
    a.release();
    b.release();
    expect(heldCount()).toBe(0);
    expect(hold('c', 1000)).not.toBeNull();
    notifySegments('c');
  });

  it('release after settling is harmless', async () => {
    const h = hold('a', 1000)!;
    notifySegments('a');
    h.release();
    await expect(h.done).resolves.toBe('notified');
    expect(heldCount()).toBe(0);
  });
});
