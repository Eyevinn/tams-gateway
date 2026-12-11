// Tracks background work started after a reply (webhook deliveries) so a graceful
// shutdown can wait for it instead of losing it.

const pending = new Set<Promise<unknown>>();

// Track a promise until it settles. Returns the same promise.
export const trackPending = <T>(promise: Promise<T>): Promise<T> => {
  pending.add(promise);
  const drop = () => pending.delete(promise);
  promise.then(drop, drop);
  return promise;
};

// Wait for everything pending to settle, giving up after `capMs`.
export const drainPending = async (capMs: number): Promise<void> => {
  if (pending.size === 0) return;
  let timer: NodeJS.Timeout | undefined;
  const cap = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, capMs);
  });
  await Promise.race([
    Promise.allSettled([...pending]).then(() => undefined),
    cap
  ]);
  clearTimeout(timer);
};

// Number of tracked jobs still running. For tests and diagnostics.
export const pendingCount = (): number => pending.size;
