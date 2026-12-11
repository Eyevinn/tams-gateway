import { describe, it, expect } from 'vitest';
import api, { resolveServerTimeouts } from './api';

describe('api', () => {
  it('lists the available root paths', async () => {
    const server = api({ title: 'TAMS-Gateway' });
    const response = await server.inject({
      method: 'GET',
      url: '/'
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.json()).toEqual(['flows', 'sources']);
  });

  it('returns JSON root paths for an application/json client even when UI is on', async () => {
    const server = api({ title: 'TAMS-Gateway', enableUi: true });
    const response = await server.inject({
      method: 'GET',
      url: '/',
      headers: { accept: 'application/json' }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(['flows', 'sources']);
    await server.close();
  });

  it('redirects a browser (Accept text/html) at the root to /ui when UI is enabled', async () => {
    const server = api({ title: 'TAMS-Gateway', enableUi: true });
    const response = await server.inject({
      method: 'GET',
      url: '/',
      headers: { accept: 'text/html,application/xhtml+xml' }
    });
    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe('/ui');
    await server.close();
  });

  it('does not redirect the root when the UI is disabled', async () => {
    const server = api({ title: 'TAMS-Gateway', enableUi: false });
    const response = await server.inject({
      method: 'GET',
      url: '/',
      headers: { accept: 'text/html' }
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(['flows', 'sources']);
    await server.close();
  });

  // Fastify auto-exposes HEAD for every GET route (exposeHeadRoutes default), so
  // the TAMS HEAD operations work at runtime even though they are not declared
  // in the generated OpenAPI. Lock that behaviour in on a DB-free route.
  it('serves HEAD for a GET route (no body)', async () => {
    const server = api({ title: 'TAMS-Gateway', enableUi: false });
    const response = await server.inject({ method: 'HEAD', url: '/' });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe('');
    await server.close();
  });
});

describe('HTTP server timeouts', () => {
  it('defaults keep-alive to 65 s with headersTimeout above it', () => {
    const t = resolveServerTimeouts({ title: 't' });
    expect(t.keepAliveTimeout).toBe(65000);
    expect(t.headersTimeout).toBeGreaterThan(t.keepAliveTimeout);
    expect(t.requestTimeout).toBeGreaterThanOrEqual(t.headersTimeout);
    const server = api({ title: 't' });
    expect(server.server.keepAliveTimeout).toBe(65000);
    expect(server.server.headersTimeout).toBe(t.headersTimeout);
  });

  it('keeps headersTimeout above a larger configured keep-alive', () => {
    const t = resolveServerTimeouts({
      title: 't',
      keepAliveTimeoutMs: 120000,
      requestTimeoutMs: 1000
    });
    expect(t.headersTimeout).toBeGreaterThan(120000);
    expect(t.requestTimeout).toBeGreaterThanOrEqual(t.headersTimeout);
  });
});
