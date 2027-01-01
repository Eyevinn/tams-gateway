import { describe, it, expect, beforeEach, afterEach, vi, Mock } from 'vitest';
import fastify, { FastifyInstance } from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';

vi.mock('../../utils/createS3URL', () => ({
  __esModule: true,
  default: vi.fn(
    async (
      _method: string,
      key?: string,
      _options?: { expiresIn?: number; signingDate?: Date }
    ) => `https://s3.example/${key}`
  )
}));

// Allocation records are written in one bulk request; no network in tests.
vi.mock('../../../db/client', () => ({
  allocationsClient: { bulk: vi.fn().mockResolvedValue([]) }
}));

import postStorage from './postStorage';
import createS3URL from '../../utils/createS3URL';
import { allocationsClient } from '../../../db/client';

const allocBulk = (allocationsClient as unknown as { bulk: Mock }).bulk;

const build = (): FastifyInstance => {
  const app = fastify().withTypeProvider<TypeBoxTypeProvider>();
  app.register(postStorage);
  return app;
};

describe('postStorage', () => {
  let saved: string | undefined;

  let savedTtl: string | undefined;

  beforeEach(() => {
    saved = process.env.S3_BUCKET;
    savedTtl = process.env.S3_PUT_URL_TTL;
    process.env.S3_BUCKET = 'tams-bucket';
    delete process.env.S3_PUT_URL_TTL;
    vi.mocked(createS3URL).mockClear();
    allocBulk.mockClear();
    allocBulk.mockResolvedValue([]);
  });

  afterEach(() => {
    if (saved === undefined) {
      delete process.env.S3_BUCKET;
    } else {
      process.env.S3_BUCKET = saved;
    }
    if (savedTtl === undefined) {
      delete process.env.S3_PUT_URL_TTL;
    } else {
      process.env.S3_PUT_URL_TTL = savedTtl;
    }
  });

  it('allocates one object in the configured bucket by default', async () => {
    const app = build();
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/storage',
      payload: {}
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.media_objects).toHaveLength(1);
    expect(body.media_objects[0].object_id.startsWith('tams-bucket/')).toBe(
      true
    );
    expect(body.media_objects[0].put_url['content-type']).toBe('video/mp2t');
    await app.close();
  });

  it('honors limit and content_type', async () => {
    const app = build();
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/storage',
      payload: { limit: 3, content_type: 'video/mp4' }
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.media_objects).toHaveLength(3);
    expect(body.media_objects[0].put_url['content-type']).toBe('video/mp4');
    await app.close();
  });

  it('gives default (video/mp2t) object keys a .ts extension', async () => {
    const app = build();
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/storage',
      payload: {}
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.media_objects[0].object_id.endsWith('.ts')).toBe(true);
    await app.close();
  });

  it('gives video/mp4 object keys a .mp4 extension', async () => {
    const app = build();
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/storage',
      payload: { content_type: 'video/mp4' }
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.media_objects[0].object_id.endsWith('.mp4')).toBe(true);
    await app.close();
  });

  it('gives an unknown content type no extension', async () => {
    const app = build();
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/storage',
      payload: { content_type: 'application/octet-stream' }
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    const objectId: string = body.media_objects[0].object_id;
    // Bare `<bucket>/<uuid>`, no trailing extension.
    expect(objectId.startsWith('tams-bucket/')).toBe(true);
    expect(/\.[a-z0-9]+$/.test(objectId.split('/')[1])).toBe(false);
    await app.close();
  });

  it('presigns the PUT URL with the default 900s TTL when S3_PUT_URL_TTL is unset', async () => {
    const app = build();
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/storage',
      payload: {}
    });
    expect(res.statusCode).toBe(201);
    expect(createS3URL).toHaveBeenCalledWith('PUT', expect.any(String), {
      expiresIn: 900
    });
    await app.close();
  });

  it('presigns the PUT URL with the configured S3_PUT_URL_TTL', async () => {
    process.env.S3_PUT_URL_TTL = '3600';
    const app = build();
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/storage',
      payload: {}
    });
    expect(res.statusCode).toBe(201);
    expect(createS3URL).toHaveBeenCalledWith('PUT', expect.any(String), {
      expiresIn: 3600
    });
    await app.close();
  });

  it('writes one allocation record per object in a single bulk request', async () => {
    // Acceptance criterion 1 (issue #126): POST /flows/{id}/storage with limit N
    // writes N allocation records (object_id, flow_id, allocated_at) at once.
    const before = Date.now();
    const app = build();
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-7/storage',
      payload: { limit: 3 }
    });
    expect(res.statusCode).toBe(201);
    const returned = res
      .json()
      .media_objects.map((m: { object_id: string }) => m.object_id);
    expect(allocBulk).toHaveBeenCalledTimes(1);
    const docs = allocBulk.mock.calls[0][0].docs;
    expect(docs).toHaveLength(3);
    for (const doc of docs) {
      expect(doc.flow_id).toBe('flow-7');
      // Keyed by object_id, and the record carries the same object_id.
      expect(doc._id).toBe(doc.object_id);
      expect(returned).toContain(doc.object_id);
      expect(doc.allocated_at).toBeGreaterThanOrEqual(before);
      expect(doc.allocated_at).toBeLessThanOrEqual(Date.now());
    }
    await app.close();
  });

  it('hands out no URL when a record was not written', async () => {
    allocBulk.mockResolvedValueOnce([
      { id: 'x', error: 'forbidden', reason: 'read only' }
    ]);
    const app = build();
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-7/storage',
      payload: {}
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().media_objects).toBeUndefined();
    await app.close();
  });

  it('hands out URLs when a retried write finds its own records', async () => {
    allocBulk
      .mockRejectedValueOnce(
        Object.assign(new Error('unavailable'), { statusCode: 503 })
      )
      .mockResolvedValueOnce([{ id: 'a', error: 'conflict' }]);
    const app = build();
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-7/storage',
      payload: { limit: 1 }
    });
    expect(res.statusCode).toBe(201);
    expect(allocBulk).toHaveBeenCalledTimes(2);
    await app.close();
  });

  it('writes no allocation record when limit is 0', async () => {
    const app = build();
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-7/storage',
      payload: { limit: 0 }
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().media_objects).toHaveLength(0);
    expect(allocBulk).not.toHaveBeenCalled();
    await app.close();
  });

  it('rejects a limit above the server cap with 400 (DoS guard)', async () => {
    // An unbounded limit previously allocated until the V8 heap OOMed; the
    // schema now caps it so an over-limit request is rejected, not fatal.
    const app = build();
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/storage',
      payload: { limit: 1_000_001 }
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });
});
