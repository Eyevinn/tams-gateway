// Centralized runtime configuration.
//
// loadConfig() is called once at startup (not at import time, so tests that
// import modules without a full environment do not fail). It validates the
// required environment variables and fails fast with a clear message listing
// everything that is missing, and refuses an S3_PUT_URL_TTL that would break
// storage allocation.

import Logger from './utils/Logger';

export interface Config {
  port: number;
  awsRegion: string;
  corsOrigin: string[] | boolean;
  logLevel: string;
  apiToken?: string;
  // HLS output (ADR-006). hlsUrlTtl is the presigned-URL lifetime (seconds) for
  // segment URIs in a manifest; liveRecencyWindow is how recent the latest
  // segment must be (seconds) for the recency fallback to classify a flow live.
  hlsUrlTtl: number;
  liveRecencyWindow: number;
  // Presigned-URL lifetime (seconds) for the PUT URLs returned by
  // POST /flows/{id}/storage. Defaults to the AWS SDK default (900s) so
  // behaviour is unchanged when unset; raise it for writers that may stay
  // offline longer than 15 minutes before finishing an upload (#129).
  s3PutUrlTtl: number;
  // Built-in read-only inspector UI (ADR-007 D4). When true, the gateway serves
  // static assets and the /ui route; when false they are not registered at all
  // (lean conformance API). Optional, NOT in REQUIRED_ENV, default ON.
  enableUi: boolean;
  // HTTP server timeouts (ms). See DEFAULT_KEEP_ALIVE_TIMEOUT_MS.
  keepAliveTimeoutMs: number;
  requestTimeoutMs: number;
  connectionTimeoutMs: number;
  // Long-poll for new segments (GET /flows/{id}/segments?wait_ms=...). See
  // DEFAULT_LONG_POLL_MAX_WAIT_MS.
  longPollMaxWaitMs: number;
  longPollMaxWaiters: number;
  longPollMaxWaitersPerFlow: number;
}

// Shared defaults so a single source defines them. createS3URL reads the region
// from the environment directly (the AWS SDK is env-driven) but falls back to
// the same default rather than duplicating the literal.
export const DEFAULT_PORT = 8000;
export const DEFAULT_AWS_REGION = 'eu-north-1';
export const DEFAULT_LOG_LEVEL = 'info';
// HLS output defaults (ADR-006 D6/D3). 6h presigned-URL TTL outlives a typical
// VOD session; 30s recency window for live-vs-VOD fallback.
export const DEFAULT_HLS_URL_TTL = 21600;
export const DEFAULT_LIVE_RECENCY_WINDOW = 30;
// Presigned PUT URL TTL default (seconds). 900s matches the AWS SDK default, so
// the allocation endpoint behaves exactly as before unless S3_PUT_URL_TTL is set.
export const DEFAULT_S3_PUT_URL_TTL = 900;
// Longest presigned URL lifetime SigV4 allows (seconds, 7 days).
export const MAX_S3_PUT_URL_TTL = 604800;
// Live playlist span in seconds: a DVR window ending at the live edge (default
// 5 minutes), not the whole flow. Big enough for a few -10s jumps.
export const DEFAULT_LIVE_WINDOW_SEC = 300;
// Inspector UI defaults ON (ADR-007 D4): the inspector is the human value of
// "single-click runnable", is read-only and cheap. Set ENABLE_UI=false to drop it.
export const DEFAULT_ENABLE_UI = true;
// HTTP server timeouts. Node's default keep-alive timeout is 5 s, below the idle
// timeout of typical ingress / load balancers, so a client can reuse a socket
// the gateway has just closed ("connection closed before message completed").
// 65 s outlives the common 60 s ingress idle timeout. The request timeout is
// Node's default (5 min, whole request incl. body); the connection timeout
// defaults to 0 (disabled, Fastify's default).
export const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 65000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 300000;
export const DEFAULT_CONNECTION_TIMEOUT_MS = 0;
// How long (ms) the list of active webhooks is cached in memory before it is
// re-read from the database. Webhook create/update/delete through this API
// invalidates the cache immediately; the TTL only bounds staleness for changes
// made elsewhere (another gateway pod, direct DB edits). 0 disables the cache.
export const DEFAULT_WEBHOOK_CACHE_TTL_MS = 5000;
// Per-webhook delivery timeout (ms) for outbound event POSTs. A slow or hung
// subscriber must not stall the API request that triggered the event.
export const DEFAULT_WEBHOOK_TIMEOUT_MS = 5000;
// Long-poll for new segments (a gateway extension of GET /flows/{id}/segments).
// The longest a request may be held (ms); a larger wait_ms is clamped to it. It
// must stay below the idle timeout of typical ingresses (often 30-60 s) and
// below KEEP_ALIVE_TIMEOUT_MS. 0 disables the long-poll. The cap on requests
// held at once (in total and per flow) keeps a flood of pollers from piling up
// open connections; a request over the cap is answered immediately, as without
// wait_ms. Held requests live in this process only (single gateway instance).
export const DEFAULT_LONG_POLL_MAX_WAIT_MS = 25000;
export const DEFAULT_LONG_POLL_MAX_WAITERS = 1000;
export const DEFAULT_LONG_POLL_MAX_WAITERS_PER_FLOW = 200;

// Parse a boolean env var. Treats unset as the provided default; "false"/"0"/"no"
// (case-insensitive) as false; everything else present as true.
export const parseBool = (
  value: string | undefined,
  fallback: boolean
): boolean => {
  if (value === undefined) return fallback;
  const v = value.trim().toLowerCase();
  if (v === 'false' || v === '0' || v === 'no' || v === '') return false;
  return true;
};

// Parse a non-negative number of milliseconds from an env var, falling back to
// the default when unset, empty or not a valid number.
export const parseMs = (
  value: string | undefined,
  fallback: number
): number => {
  if (value === undefined || value.trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

// Resolve the presigned PUT URL TTL (seconds) from S3_PUT_URL_TTL. This is the
// single resolver used by both the signing path (postStorage, which hands the
// value straight to the AWS SDK as expiresIn) and the GC grace (minObjectTimeout),
// so the grace always covers the lifetime of the URL actually issued. Unset,
// empty, or non-numeric values fall back to the default, exactly as parseMs
// treats any other duration env var. Keeping one resolver removes the divergent
// parse that let issue #175 slip through.
export const resolveS3PutUrlTtlSec = (): number =>
  parseMs(process.env.S3_PUT_URL_TTL, DEFAULT_S3_PUT_URL_TTL);

// Parse a comma-separated CORS_ORIGIN allow-list, or `true` (reflect any origin)
// when it is unset.
export const parseCorsOrigin = (
  value: string | undefined
): string[] | boolean =>
  value ? value.split(',').map((origin) => origin.trim()) : true;

// Variables that must be present for the gateway to operate. DB credentials are
// consumed by the CouchDB client; AWS credentials are read from the environment
// by the AWS SDK when presigning S3 URLs. S3_ENDPOINT_URL is intentionally NOT
// required: when set it targets an S3-compatible endpoint (e.g. MinIO,
// path-style), when unset the AWS SDK resolves the native AWS S3 endpoint from
// AWS_REGION and the bucket. See createS3URL.
const REQUIRED_ENV = [
  'DB_URL',
  'DB_USERNAME',
  'DB_PASSWORD',
  'S3_BUCKET',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY'
];

export const loadConfig = (): Config => {
  const missing = REQUIRED_ENV.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(', ')}`
    );
  }

  // API_TOKEN is optional. When set, the gateway enforces its own bearer token
  // (see api.ts). When unset, authentication is delegated to the surrounding
  // deployment, i.e. an upstream authenticating proxy / access gate such as the
  // OSC ingress gate, which validates the caller before the request reaches the
  // gateway. We warn (rather than fail) in production so an accidentally
  // unprotected deploy is visible, without blocking gate-fronted deployments that
  // intentionally run without a gateway-level token.
  if (process.env.NODE_ENV === 'production' && !process.env.API_TOKEN) {
    Logger.yellow(
      'WARNING: running in production without API_TOKEN; the gateway will not ' +
        'enforce its own bearer auth. Ensure an upstream authenticating ' +
        'proxy/gate protects this service before exposing it.'
    );
  }

  // Checked here rather than in the resolver, which runs per request. Above the
  // maximum the presigner throws; 0 or a fraction yields a URL the store rejects.
  const s3PutUrlTtl = resolveS3PutUrlTtlSec();
  if (
    !Number.isInteger(s3PutUrlTtl) ||
    s3PutUrlTtl < 1 ||
    s3PutUrlTtl > MAX_S3_PUT_URL_TTL
  ) {
    throw new Error(
      `S3_PUT_URL_TTL must be a whole number of seconds from 1 to ${MAX_S3_PUT_URL_TTL}, got "${process.env.S3_PUT_URL_TTL}"`
    );
  }

  return {
    port: process.env.PORT ? Number(process.env.PORT) : DEFAULT_PORT,
    awsRegion: process.env.AWS_REGION || DEFAULT_AWS_REGION,
    corsOrigin: parseCorsOrigin(process.env.CORS_ORIGIN),
    logLevel: process.env.LOG_LEVEL || DEFAULT_LOG_LEVEL,
    apiToken: process.env.API_TOKEN,
    hlsUrlTtl: process.env.HLS_URL_TTL
      ? Number(process.env.HLS_URL_TTL)
      : DEFAULT_HLS_URL_TTL,
    liveRecencyWindow: process.env.LIVE_RECENCY_WINDOW
      ? Number(process.env.LIVE_RECENCY_WINDOW)
      : DEFAULT_LIVE_RECENCY_WINDOW,
    s3PutUrlTtl,
    enableUi: parseBool(process.env.ENABLE_UI, DEFAULT_ENABLE_UI),
    keepAliveTimeoutMs: parseMs(
      process.env.KEEP_ALIVE_TIMEOUT_MS,
      DEFAULT_KEEP_ALIVE_TIMEOUT_MS
    ),
    requestTimeoutMs: parseMs(
      process.env.REQUEST_TIMEOUT_MS,
      DEFAULT_REQUEST_TIMEOUT_MS
    ),
    connectionTimeoutMs: parseMs(
      process.env.CONNECTION_TIMEOUT_MS,
      DEFAULT_CONNECTION_TIMEOUT_MS
    ),
    longPollMaxWaitMs: parseMs(
      process.env.LONG_POLL_MAX_WAIT_MS,
      DEFAULT_LONG_POLL_MAX_WAIT_MS
    ),
    longPollMaxWaiters: parseMs(
      process.env.LONG_POLL_MAX_WAITERS,
      DEFAULT_LONG_POLL_MAX_WAITERS
    ),
    longPollMaxWaitersPerFlow: parseMs(
      process.env.LONG_POLL_MAX_WAITERS_PER_FLOW,
      DEFAULT_LONG_POLL_MAX_WAITERS_PER_FLOW
    )
  };
};
