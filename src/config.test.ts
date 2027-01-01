import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { loadConfig } from './config';

const REQUIRED = [
  'DB_URL',
  'DB_USERNAME',
  'DB_PASSWORD',
  'S3_BUCKET',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY'
];

describe('loadConfig', () => {
  let saved: NodeJS.ProcessEnv;

  beforeEach(() => {
    saved = { ...process.env };
    for (const key of REQUIRED) {
      process.env[key] = 'x';
    }
    delete process.env.PORT;
    delete process.env.AWS_REGION;
    delete process.env.CORS_ORIGIN;
    delete process.env.LOG_LEVEL;
    delete process.env.API_TOKEN;
  });

  afterEach(() => {
    process.env = saved;
  });

  it('returns defaults when all required vars are set', () => {
    const config = loadConfig();
    expect(config.port).toBe(8000);
    expect(config.awsRegion).toBe('eu-north-1');
    expect(config.corsOrigin).toBe(true);
    expect(config.logLevel).toBe('info');
  });

  it('throws listing every missing required var', () => {
    delete process.env.DB_URL;
    delete process.env.S3_BUCKET;
    expect(() => loadConfig()).toThrow(/DB_URL/);
    expect(() => loadConfig()).toThrow(/S3_BUCKET/);
  });

  it('does not require S3_ENDPOINT_URL (AWS resolves the endpoint from region)', () => {
    delete process.env.S3_ENDPOINT_URL;
    expect(() => loadConfig()).not.toThrow();
  });

  it('does not require API_TOKEN in production, but warns (auth delegated to an upstream gate when unset)', () => {
    process.env.NODE_ENV = 'production';
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(() => loadConfig()).not.toThrow();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('API_TOKEN'));
    log.mockRestore();
  });

  it('does not warn about a missing API_TOKEN outside production', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(() => loadConfig()).not.toThrow();
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('API_TOKEN'));
    log.mockRestore();
  });

  it('parses PORT and comma-separated CORS origins', () => {
    process.env.PORT = '8080';
    process.env.CORS_ORIGIN = 'https://a.example, https://b.example';
    const config = loadConfig();
    expect(config.port).toBe(8080);
    expect(config.corsOrigin).toEqual([
      'https://a.example',
      'https://b.example'
    ]);
  });

  it('defaults and parses the HTTP server timeouts', () => {
    delete process.env.KEEP_ALIVE_TIMEOUT_MS;
    delete process.env.REQUEST_TIMEOUT_MS;
    delete process.env.CONNECTION_TIMEOUT_MS;
    let config = loadConfig();
    expect(config.keepAliveTimeoutMs).toBe(65000);
    expect(config.requestTimeoutMs).toBe(300000);
    expect(config.connectionTimeoutMs).toBe(0);

    process.env.KEEP_ALIVE_TIMEOUT_MS = '90000';
    process.env.REQUEST_TIMEOUT_MS = 'bogus';
    config = loadConfig();
    expect(config.keepAliveTimeoutMs).toBe(90000);
    expect(config.requestTimeoutMs).toBe(300000);
  });

  it('defaults S3_PUT_URL_TTL to 900 and parses it when set', () => {
    delete process.env.S3_PUT_URL_TTL;
    expect(loadConfig().s3PutUrlTtl).toBe(900);

    process.env.S3_PUT_URL_TTL = '3600';
    expect(loadConfig().s3PutUrlTtl).toBe(3600);
    delete process.env.S3_PUT_URL_TTL;
  });

  it.each(['0', '-0', '0.5', '900.5', '604800.5', '604801'])(
    'refuses to start with S3_PUT_URL_TTL=%s',
    (value) => {
      process.env.S3_PUT_URL_TTL = value;
      expect(() => loadConfig()).toThrow(
        `S3_PUT_URL_TTL must be a whole number of seconds from 1 to 604800, got "${value}"`
      );
    }
  );

  it.each(['1', '604800'])('accepts S3_PUT_URL_TTL=%s', (value) => {
    process.env.S3_PUT_URL_TTL = value;
    expect(loadConfig().s3PutUrlTtl).toBe(Number(value));
  });

  it.each(['', ' ', 'abc', '-1', 'Infinity'])(
    'falls back to the default for S3_PUT_URL_TTL="%s"',
    (value) => {
      process.env.S3_PUT_URL_TTL = value;
      expect(loadConfig().s3PutUrlTtl).toBe(900);
    }
  );

  it('defaults and parses the long-poll limits', () => {
    delete process.env.LONG_POLL_MAX_WAIT_MS;
    delete process.env.LONG_POLL_MAX_WAITERS;
    delete process.env.LONG_POLL_MAX_WAITERS_PER_FLOW;
    let config = loadConfig();
    expect(config.longPollMaxWaitMs).toBe(25000);
    expect(config.longPollMaxWaiters).toBe(1000);
    expect(config.longPollMaxWaitersPerFlow).toBe(200);

    process.env.LONG_POLL_MAX_WAIT_MS = '10000';
    process.env.LONG_POLL_MAX_WAITERS = 'bogus';
    config = loadConfig();
    expect(config.longPollMaxWaitMs).toBe(10000);
    expect(config.longPollMaxWaiters).toBe(1000);
    delete process.env.LONG_POLL_MAX_WAIT_MS;
    delete process.env.LONG_POLL_MAX_WAITERS;
  });
});
