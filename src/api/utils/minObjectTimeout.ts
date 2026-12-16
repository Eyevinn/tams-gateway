// Single source of truth for the advertised minimum object timeout and the
// allocation garbage-collection sweep cadence. GET /service advertises
// min_object_timeout; the TAMS spec says a service should garbage collect unused
// Objects after that timeout (spec/TimeAddressableMediaStore.yaml, lines
// 2113-2117). The allocation GC worker (allocationGcWorker.ts) and the
// registration cutover window (postSegments.ts) both derive their grace from the
// same value, so the advertised contract and the enforcement never drift apart.

// Advertised minimum object timeout, in seconds.
export const MIN_OBJECT_TIMEOUT_SEC = 300;

// TAMS Timestamp (<seconds>:<nanoseconds>) advertised at GET /service.
export const MIN_OBJECT_TIMEOUT = `${MIN_OBJECT_TIMEOUT_SEC}:0`;

// How often the allocation GC worker sweeps for expired allocation records.
export const GC_SWEEP_INTERVAL_SEC = 300;
