import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import fastify, { FastifyInstance, FastifyPluginCallback } from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';

vi.mock('../../../db/client', () => ({
  segmentsClient: {
    get: vi.fn(),
    insert: vi.fn(),
    find: vi.fn(),
    // Object registration lookup on the object_id index.
    view: vi.fn(),
    // POST _all_docs keys lookup for existing revisions, then the bulk write.
    fetchRevs: vi.fn(),
    bulk: vi.fn()
  },
  // Allocation guard (issue #126): fetch the records by object_id, read the
  // cutover marker, and bulk-delete consumed records.
  allocationsClient: {
    get: vi.fn(),
    fetch: vi.fn(),
    bulk: vi.fn()
  },
  // notifyWebhooks queries this; no subscribers in these tests.
  webhooksClient: { find: vi.fn().mockResolvedValue({ docs: [] }) }
}));
vi.mock('../../utils/createS3URL', () => ({
  __esModule: true,
  default: vi.fn(async () => 'https://s3.example/signed')
}));

import {
  segmentsClient,
  allocationsClient,
  webhooksClient
} from '../../../db/client';
import { invalidateWebhookCache } from '../../utils/notifyWebhooks';
import createS3URL from '../../utils/createS3URL';
import postSegments from './postSegments';
import listSegments from './listSegments';

const mockClient = segmentsClient as unknown as {
  get: Mock;
  insert: Mock;
  find: Mock;
  view: Mock;
  fetchRevs: Mock;
  bulk: Mock;
};

const allocClient = allocationsClient as unknown as {
  get: Mock;
  fetch: Mock;
  bulk: Mock;
};

// A POST _all_docs (fetch, include_docs) response for the allocations database.
// `records` supplies the allocation doc (flow_id + rev) for specific object_ids;
// every other requested id comes back as a not_found row (no record).
const allocFetchResponse = (
  keys: string[],
  records: Record<string, { flow_id: string; rev: string }> = {}
) => ({
  total_rows: 0,
  offset: 0,
  rows: keys.map((key) =>
    records[key]
      ? {
          id: key,
          key,
          doc: {
            _id: key,
            _rev: records[key].rev,
            object_id: key,
            flow_id: records[key].flow_id,
            allocated_at: 1
          }
        }
      : { key, error: 'not_found' }
  )
});

// Default guard setup: every requested object is allocated to `flowId` (the
// happy registration path). Individual tests override allocClient.fetch for the
// cross-flow, reuse and cutover cases.
const allocatedTo = (flowId: string, rev = '1-alloc') => {
  allocClient.fetch.mockImplementation(async ({ keys }: { keys: string[] }) =>
    allocFetchResponse(
      keys,
      Object.fromEntries(keys.map((k) => [k, { flow_id: flowId, rev }]))
    )
  );
};

// The object_id index queried as a view, holding one row per segment: `stored` is
// the object_id of each. As in CouchDB, index keys are one-element arrays, so any
// other key shape matches nothing, and `limit` cuts the rows off.
const mockRegistered = (stored: string[]) => {
  mockClient.view.mockImplementation(
    async (
      _ddoc: string,
      _name: string,
      q: { keys: unknown[]; limit: number; reduce: boolean }
    ) => {
      const rows = stored
        .map((id, n) => ({ id: `segment-${n}`, key: [id], value: null }))
        .filter(({ key }) =>
          q.keys.some((k) => JSON.stringify(k) === JSON.stringify(key))
        );
      return q.reduce === false
        ? { total_rows: stored.length, offset: 0, rows: rows.slice(0, q.limit) }
        : { rows: [{ key: null, value: rows.length }] };
    }
  );
};

// A timerange with a start makes two find calls: first a lookup of the first
// segment that ends after the window start (it asks for `fields`), then the main
// query. This answers both: `lookupTsStart` is the ts_start the lookup finds (null
// when no segment ends after the window start) and `docs` are the main query rows.
const mockWindowFind = (
  opts: { lookupTsStart?: string | null; docs?: unknown[] } = {}
) => {
  const lookup =
    opts.lookupTsStart === undefined
      ? '00000000000000000000'
      : opts.lookupTsStart;
  mockClient.find.mockImplementation(async (q: { fields?: string[] }) =>
    q.fields
      ? { docs: lookup === null ? [] : [{ ts_start: lookup }] }
      : { docs: opts.docs ?? [] }
  );
};
const tsKey = (sec: number) =>
  (BigInt(sec) * 1_000_000_000n).toString().padStart(20, '0');

type FindQuery = {
  selector: Record<string, unknown>;
  sort?: unknown;
  limit?: number;
  fields?: string[];
  use_index?: string[];
};
const findCalls = () =>
  mockClient.find.mock.calls.map((c) => c[0] as FindQuery);
const lookupQuery = () => findCalls().find((q) => q.fields);
const mainQuery = () => findCalls().find((q) => !q.fields) as FindQuery;

// An _all_docs (list with keys) response. By default every requested id is
// absent (a not_found error row with no value), so the handler inserts without
// a _rev. Pass `existing` to supply a current rev for specific ids, optionally
// tombstoned (deleted: true), exactly as CouchDB returns for a deleted id.
const allDocsResponse = (
  ids: string[],
  existing: Record<string, { rev: string; deleted?: boolean }> = {}
) => ({
  total_rows: 0,
  offset: 0,
  rows: ids.map((id) =>
    existing[id]
      ? { id, key: id, value: existing[id] }
      : { key: id, error: 'not_found' }
  )
});

// A _bulk_docs all-success response: one ok row (id + rev) per doc, in order.
const bulkOk = (docs: Array<{ _id: string }>) =>
  docs.map((doc, i) => ({ id: doc._id, rev: `1-rev${i}` }));

const buildApp = (plugin: FastifyPluginCallback): FastifyInstance => {
  const app = fastify().withTypeProvider<TypeBoxTypeProvider>();
  app.register(plugin);
  return app;
};

beforeEach(() => {
  vi.clearAllMocks();
  // Default: the object being registered was allocated to flow-1, so the guard
  // takes the happy path (one allocations fetch, no segments lookup, no
  // marker read) and the segment writes as before.
  allocatedTo('flow-1');
  allocClient.bulk.mockResolvedValue([]);
  allocClient.get.mockResolvedValue(undefined);
});

describe('postSegments', () => {
  it('replies without waiting for a slow webhook', async () => {
    invalidateWebhookCache();
    const find = webhooksClient.find as unknown as Mock;
    find.mockResolvedValueOnce({
      docs: [
        {
          id: 'wh-1',
          url: 'https://hook.example.com/x',
          events: ['flows/segments_added'],
          status: 'started'
        }
      ]
    });
    // The subscriber answers only when told; the POST must complete before.
    let answer!: () => void;
    const fetchMock = vi.fn(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ ok: true, status: 200 });
        })
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      const id = 'flow-1:00000000000000000000:bucket/obj-1';
      mockClient.bulk.mockResolvedValue([{ id, rev: '1-new' }]);
      const app = buildApp(postSegments);
      const res = await app.inject({
        method: 'POST',
        url: '/flows/flow-1/segments',
        payload: { object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' }
      });
      expect(res.statusCode).toBe(201);
      // Delivery was still started, just not awaited.
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      // Let the delivery finish so close() (which now drains it) returns.
      answer();
      await app.close();
    } finally {
      vi.unstubAllGlobals();
      invalidateWebhookCache();
    }
  });

  it('shutdown waits for an in-flight webhook delivery', async () => {
    invalidateWebhookCache();
    const find = webhooksClient.find as unknown as Mock;
    find.mockResolvedValueOnce({
      docs: [
        {
          id: 'wh-1',
          url: 'https://hook.example.com/x',
          events: ['flows/segments_added'],
          status: 'started'
        }
      ]
    });
    let finish!: () => void;
    let delivered = false;
    const fetchMock = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = () => {
            delivered = true;
            resolve({ ok: true, status: 200 });
          };
        })
    );
    vi.stubGlobal('fetch', fetchMock);
    try {
      const id = 'flow-1:00000000000000000000:bucket/obj-1';
      mockClient.bulk.mockResolvedValue([{ id, rev: '1-new' }]);
      const app = buildApp(postSegments);
      const res = await app.inject({
        method: 'POST',
        url: '/flows/flow-1/segments',
        payload: { object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' }
      });
      expect(res.statusCode).toBe(201);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

      let closed = false;
      const closing = app.close().then(() => {
        closed = true;
      });
      await new Promise((r) => setTimeout(r, 50));
      // close() is still waiting for the delivery.
      expect(closed).toBe(false);
      finish();
      await closing;
      expect(delivered).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      invalidateWebhookCache();
    }
  });

  it('upserts a new segment with derived flow_id and keys', async () => {
    const id = 'flow-1:00000000000000000000:bucket/obj-1';
    mockClient.bulk.mockResolvedValue([{ id, rev: '1-new' }]);

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: { object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' }
    });

    expect(res.statusCode).toBe(201);
    // One bulk write and no rev lookup, not a per-segment insert loop.
    expect(mockClient.fetchRevs).not.toHaveBeenCalled();
    expect(mockClient.bulk).toHaveBeenCalledTimes(1);
    expect(mockClient.insert).not.toHaveBeenCalled();
    const docs = mockClient.bulk.mock.calls[0][0].docs;
    expect(docs).toHaveLength(1);
    const doc = docs[0];
    expect(doc.flow_id).toBe('flow-1');
    expect(doc.ts_start).toBe('00000000000000000000');
    expect(doc.ts_end).toBe('00000000010000000000');
    expect(doc._id).toBe(id);
    expect(doc._rev).toBeUndefined();
    // get_urls is presigned on read, never stored.
    expect(doc.get_urls).toBeUndefined();
    await app.close();
  });

  it('keeps the start as written in the id of an exclusive-start segment', async () => {
    // Ids predate key normalisation, so they must not move with ts_start.
    const id = 'flow-1:00000000010000000000:bucket/obj-1';
    mockClient.fetchRevs.mockResolvedValue(allDocsResponse([id]));
    mockClient.bulk.mockResolvedValue([{ id, rev: '1-new' }]);

    const app = buildApp(postSegments);
    await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: { object_id: 'bucket/obj-1', timerange: '(10:0_12:0)' }
    });

    const [doc] = mockClient.bulk.mock.calls[0][0].docs;
    expect(doc._id).toBe(id);
    expect(doc.ts_start).toBe('00000000010000000001');
    await app.close();
  });

  it('reuses the revision when the segment already exists (re-post upserts)', async () => {
    const id = 'flow-1:00000000000000000000:bucket/obj-1';
    mockClient.bulk
      .mockResolvedValueOnce([
        { id, error: 'conflict', reason: 'Document update conflict.' }
      ])
      .mockResolvedValueOnce([{ id, rev: '3-def' }]);
    mockClient.fetchRevs.mockResolvedValue(
      allDocsResponse([id], { [id]: { rev: '2-abc' } })
    );

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: { object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' }
    });

    expect(res.statusCode).toBe(201);
    // The first write conflicts; the current rev is fetched for that doc only
    // and carried into one retry, so the re-post upserts as before.
    expect(mockClient.bulk).toHaveBeenCalledTimes(2);
    expect(mockClient.bulk.mock.calls[0][0].docs[0]._rev).toBeUndefined();
    expect(mockClient.fetchRevs).toHaveBeenCalledTimes(1);
    expect(mockClient.fetchRevs.mock.calls[0][0].keys).toEqual([id]);
    expect(mockClient.bulk.mock.calls[1][0].docs[0]._rev).toBe('2-abc');
    await app.close();
  });

  it('recreates a previously deleted segment using the tombstone rev (no 409)', async () => {
    const id = 'flow-1:00000000000000000000:bucket/obj-1';
    // _all_docs returns the tombstone row for a deleted id: value carries the
    // rev and deleted: true. A plain GET would have 404'd, dropping the rev and
    // forcing a conflict on insert.
    mockClient.bulk
      .mockResolvedValueOnce([
        { id, error: 'conflict', reason: 'Document update conflict.' }
      ])
      .mockResolvedValueOnce([{ id, rev: '6-recreated' }]);
    mockClient.fetchRevs.mockResolvedValue(
      allDocsResponse([id], { [id]: { rev: '5-deleted', deleted: true } })
    );

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: { object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' }
    });

    expect(res.statusCode).toBe(201);
    // The tombstone rev is carried so CouchDB resurrects the doc instead of 409.
    expect(mockClient.bulk.mock.calls[1][0].docs[0]._rev).toBe('5-deleted');
    await app.close();
  });

  it('stores a registered_at write time and reports Server-Timing', async () => {
    const before = Date.now();
    mockClient.bulk.mockImplementation(async ({ docs }) => bulkOk(docs));
    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: { object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' }
    });
    expect(res.statusCode).toBe(201);
    const doc = mockClient.bulk.mock.calls[0][0].docs[0];
    expect(doc.registered_at).toBeGreaterThanOrEqual(before);
    expect(doc.registered_at).toBeLessThanOrEqual(Date.now());
    expect(res.headers['server-timing']).toMatch(/^bulk;dur=\d/);
    await app.close();
  });

  it('rejects a malformed timerange', async () => {
    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: { object_id: 'bucket/obj-1', timerange: 'nonsense' }
    });

    // Schema validation rejects the body before the handler runs.
    expect(res.statusCode).toBe(400);
    expect(mockClient.bulk).not.toHaveBeenCalled();
    await app.close();
  });

  it('registers an array of segments in one bulk write and returns 201', async () => {
    const ids = [
      'flow-1:00000000000000000000:bucket/obj-1',
      'flow-1:00000000010000000000:bucket/obj-2'
    ];
    mockClient.bulk.mockImplementation(async ({ docs }) => bulkOk(docs));

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: [
        { object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' },
        { object_id: 'bucket/obj-2', timerange: '[10:0_20:0)' }
      ]
    });

    expect(res.statusCode).toBe(201);
    expect(res.body).toBe('');
    // Fresh segments: exactly one CouchDB call, no rev lookup.
    expect(mockClient.fetchRevs).not.toHaveBeenCalled();
    expect(mockClient.bulk).toHaveBeenCalledTimes(1);
    expect(mockClient.get).not.toHaveBeenCalled();
    expect(mockClient.insert).not.toHaveBeenCalled();
    expect(mockClient.find).not.toHaveBeenCalled();
    expect(
      mockClient.bulk.mock.calls[0][0].docs.map((d: { _id: string }) => d._id)
    ).toEqual(ids);
    expect(mockClient.bulk.mock.calls[0][0].docs).toHaveLength(2);
    await app.close();
  });

  it('returns 200 with the failed segments on partial failure', async () => {
    const ids = [
      'flow-1:00000000000000000000:bucket/obj-1',
      'flow-1:00000000010000000000:bucket/obj-2'
    ];
    // First doc conflicts, second succeeds. Per-doc bulk errors map to
    // failed_segments while the batch as a whole still resolves.
    mockClient.bulk
      .mockResolvedValueOnce([
        { id: ids[0], error: 'conflict', reason: 'Document update conflict.' },
        { id: ids[1], rev: '1-ok' }
      ])
      // The conflicting doc is retried once; it conflicts again and fails.
      .mockResolvedValueOnce([
        { id: ids[0], error: 'conflict', reason: 'Document update conflict.' }
      ]);
    mockClient.fetchRevs.mockResolvedValue(
      allDocsResponse([ids[0]], { [ids[0]]: { rev: '2-abc' } })
    );

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: [
        { object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' },
        { object_id: 'bucket/obj-2', timerange: '[10:0_20:0)' }
      ]
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.failed_segments).toHaveLength(1);
    expect(body.failed_segments[0].object_id).toBe('bucket/obj-1');
    expect(body.failed_segments[0].error.summary).toBe(
      'Document update conflict.'
    );
    // Only the conflicting doc was looked up and retried.
    expect(mockClient.fetchRevs.mock.calls[0][0].keys).toEqual([ids[0]]);
    expect(mockClient.bulk).toHaveBeenCalledTimes(2);
    expect(mockClient.bulk.mock.calls[1][0].docs).toHaveLength(1);
    await app.close();
  });

  it('retries a conflicting doc once without a rev when no rev row exists', async () => {
    const id = 'flow-1:00000000000000000000:bucket/obj-1';
    mockClient.bulk
      .mockResolvedValueOnce([
        { id, error: 'conflict', reason: 'Document update conflict.' }
      ])
      .mockResolvedValueOnce([{ id, rev: '1-new' }]);
    // The doc vanished between the write and the rev lookup: not_found row.
    mockClient.fetchRevs.mockResolvedValue(allDocsResponse([id]));

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: { object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' }
    });
    expect(res.statusCode).toBe(201);
    expect(mockClient.bulk).toHaveBeenCalledTimes(2);
    expect(mockClient.bulk.mock.calls[1][0].docs[0]._rev).toBeUndefined();
    await app.close();
  });

  it('reports the real error when the rev-less retry still conflicts', async () => {
    const id = 'flow-1:00000000000000000000:bucket/obj-1';
    const conflict = [
      { id, error: 'conflict', reason: 'Document update conflict.' }
    ];
    mockClient.bulk
      .mockResolvedValueOnce(conflict)
      .mockResolvedValueOnce(conflict);
    mockClient.fetchRevs.mockResolvedValue(allDocsResponse([id]));

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: { object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().failed_segments[0].error.summary).toBe(
      'Document update conflict.'
    );
    expect(mockClient.bulk).toHaveBeenCalledTimes(2);
    await app.close();
  });

  it('fails only the bad timerange and bulk-writes the rest', async () => {
    const goodId = 'flow-1:00000000000000000000:bucket/obj-1';
    mockClient.bulk.mockResolvedValue([{ id: goodId, rev: '1-ok' }]);

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: [
        { object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' },
        // Passes the body schema (both bounds present) but the nanosecond key
        // overflows the 20-digit width, so segmentKeys throws and fails only
        // this segment, not the whole request.
        {
          object_id: 'bucket/obj-2',
          timerange: '[999999999999:0_999999999999:1)'
        }
      ]
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.failed_segments).toHaveLength(1);
    expect(body.failed_segments[0].object_id).toBe('bucket/obj-2');
    // The good segment is still written, in one bulk call.
    expect(mockClient.bulk.mock.calls[0][0].docs).toHaveLength(1);
    expect(mockClient.bulk.mock.calls[0][0].docs[0]._id).toBe(goodId);
    await app.close();
  });

  it('fails the whole batch with 200 when the bulk write throws after retries', async () => {
    mockClient.bulk.mockRejectedValue(new Error('service unavailable'));

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: { object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' }
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.failed_segments).toHaveLength(1);
    expect(body.failed_segments[0].object_id).toBe('bucket/obj-1');
    expect(body.failed_segments[0].error.summary).toBe('service unavailable');
    await app.close();
  });
});

describe('postSegments allocation guard (#126)', () => {
  // The cutover window equals the GC grace, counted from the end of the PUT URL
  // (issue #175). With S3_PUT_URL_TTL unset: max(900, 300) + 300 = 1200s.
  const WINDOW_MS = 1_200_000;
  const SEGMENT = { object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' };

  beforeEach(() => {
    delete process.env.S3_PUT_URL_TTL;
    mockClient.bulk.mockImplementation(async ({ docs }) => bulkOk(docs));
  });

  // C2: an object allocated for the same flow registers and its record is consumed.
  it('registers a same-flow allocated object and deletes its record', async () => {
    allocClient.fetch.mockImplementation(async ({ keys }) =>
      allocFetchResponse(keys, {
        'bucket/obj-1': { flow_id: 'flow-1', rev: '1-alloc' }
      })
    );

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: SEGMENT
    });

    expect(res.statusCode).toBe(201);
    // Bulk by design: one allocations fetch, no segments lookup (no misses),
    // one bulk renewal and one bulk delete (criterion 9). No object-storage access (c8).
    expect(allocClient.fetch).toHaveBeenCalledTimes(1);
    expect(mockClient.view).not.toHaveBeenCalled();
    expect(createS3URL).not.toHaveBeenCalled();
    expect(allocClient.bulk).toHaveBeenCalledTimes(2);
    const deleted = allocClient.bulk.mock.calls[1][0].docs;
    expect(deleted).toEqual([
      { _id: 'bucket/obj-1', _rev: '1-alloc', _deleted: true }
    ]);
    await app.close();
  });

  it('renews the record before writing the segment, and deletes the renewal', async () => {
    allocClient.fetch.mockImplementation(async ({ keys }) =>
      allocFetchResponse(keys, {
        'bucket/obj-1': { flow_id: 'flow-1', rev: '1-alloc' }
      })
    );
    allocClient.bulk.mockResolvedValueOnce([
      { id: 'bucket/obj-1', rev: '2-renewed' }
    ]);
    const before = Date.now();

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: SEGMENT
    });

    expect(res.statusCode).toBe(201);
    const [renewed] = allocClient.bulk.mock.calls[0][0].docs;
    expect(renewed).toMatchObject({ _id: 'bucket/obj-1', _rev: '1-alloc' });
    expect(renewed.allocated_at).toBeGreaterThanOrEqual(before);
    expect(allocClient.bulk.mock.invocationCallOrder[0]).toBeLessThan(
      mockClient.bulk.mock.invocationCallOrder[0]
    );
    expect(allocClient.bulk.mock.calls[1][0].docs).toEqual([
      { _id: 'bucket/obj-1', _rev: '2-renewed', _deleted: true }
    ]);
    await app.close();
  });

  it('refuses an object whose record is removed before the renewal, writing nothing', async () => {
    allocClient.fetch
      .mockImplementationOnce(async ({ keys }) =>
        allocFetchResponse(keys, {
          'bucket/obj-1': { flow_id: 'flow-1', rev: '1-alloc' }
        })
      )
      .mockImplementation(async ({ keys }) => allocFetchResponse(keys));
    allocClient.bulk.mockResolvedValueOnce([
      { id: 'bucket/obj-1', error: 'conflict' }
    ]);
    mockRegistered([]);
    allocClient.get.mockResolvedValue({
      _id: 'cutover',
      created_at: Date.now() - 100 * 24 * 60 * 60 * 1000
    });

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: SEGMENT
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().summary).toContain('is not registered in any flow');
    expect(mockClient.bulk).not.toHaveBeenCalled();
    await app.close();
  });

  // C3 (single): an id with neither a record nor a registration, outside the
  // cutover window, returns 400 with an error body and writes nothing.
  it('rejects a never-allocated single segment with 400 outside the cutover window', async () => {
    allocClient.fetch.mockImplementation(async ({ keys }) =>
      allocFetchResponse(keys)
    );
    mockRegistered([]);
    allocClient.get.mockResolvedValue({
      _id: 'cutover',
      created_at: Date.now() - WINDOW_MS - 1
    });

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: SEGMENT
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.type).toBe('RegistrationError');
    expect(body.summary).toContain('was not allocated for flow flow-1');
    expect(typeof body.time).toBe('string');
    // Nothing written, no record consumed.
    expect(mockClient.bulk).not.toHaveBeenCalled();
    expect(allocClient.bulk).not.toHaveBeenCalled();
    // One allocations fetch, one segments lookup for the miss only.
    expect(allocClient.fetch).toHaveBeenCalledTimes(1);
    expect(mockClient.view).toHaveBeenCalledTimes(1);
    expect(mockClient.view).toHaveBeenCalledWith(
      'segments-object-index',
      'object-id',
      { keys: [['bucket/obj-1']], reduce: false, limit: 1 }
    );
    await app.close();
  });

  // C3 (bulk): the never-allocated id fails via failed_segments while the rest
  // of the batch still registers.
  it('fails only the never-allocated id in a batch and registers the rest', async () => {
    allocClient.fetch.mockImplementation(async ({ keys }) =>
      allocFetchResponse(keys, {
        'bucket/obj-1': { flow_id: 'flow-1', rev: '1-alloc' }
      })
    );
    // The miss (obj-2) is not registered anywhere.
    mockRegistered([]);
    allocClient.get.mockResolvedValue({
      _id: 'cutover',
      created_at: Date.now() - WINDOW_MS - 1
    });

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: [
        { object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' },
        { object_id: 'bucket/obj-2', timerange: '[10:0_20:0)' }
      ]
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.failed_segments).toHaveLength(1);
    expect(body.failed_segments[0].object_id).toBe('bucket/obj-2');
    // Only the allowed segment was written.
    expect(mockClient.bulk).toHaveBeenCalledTimes(1);
    const written = mockClient.bulk.mock.calls[0][0].docs.map(
      (d: { object_id: string }) => d.object_id
    );
    expect(written).toEqual(['bucket/obj-1']);
    await app.close();
  });

  // C4: an object already registered as a segment in any flow is accepted as
  // cross-flow reuse (and a re-post after record consumption still succeeds).
  it('registers an object already stored as a segment in another flow', async () => {
    allocClient.fetch.mockImplementation(async ({ keys }) =>
      allocFetchResponse(keys)
    );
    // No record, but a segment already references the object somewhere.
    mockRegistered(['bucket/obj-1']);

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-2/segments',
      payload: SEGMENT
    });

    expect(res.statusCode).toBe(201);
    // Reuse is allowed via the existing registration; the marker is never read
    // and no record is consumed (there was none).
    expect(allocClient.get).not.toHaveBeenCalled();
    expect(allocClient.bulk).not.toHaveBeenCalled();
    expect(mockClient.view).toHaveBeenCalledTimes(1);
    await app.close();
  });

  // C5: an allocation record held by a different flow is rejected and kept.
  it('rejects an object allocated to a different flow and keeps its record', async () => {
    allocClient.fetch.mockImplementation(async ({ keys }) =>
      allocFetchResponse(keys, {
        'bucket/obj-1': { flow_id: 'flow-1', rev: '1-alloc' }
      })
    );

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-2/segments',
      payload: SEGMENT
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().summary).toContain('allocated to another flow');
    // A different-flow record is a definitive reject: no segments lookup,
    // nothing written, record not consumed.
    expect(mockClient.view).not.toHaveBeenCalled();
    expect(mockClient.bulk).not.toHaveBeenCalled();
    expect(allocClient.bulk).not.toHaveBeenCalled();
    await app.close();
  });

  // One lookup per object: another object's segments must not hide it.
  it('accepts reuse of every object when one of them has many segments', async () => {
    allocClient.fetch.mockImplementation(async ({ keys }) =>
      allocFetchResponse(keys)
    );
    mockRegistered(['bucket/obj-1', 'bucket/obj-1', 'bucket/obj-2']);

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-2/segments',
      payload: [
        { object_id: 'bucket/obj-1', timerange: '[0:0_1:0)' },
        { object_id: 'bucket/obj-2', timerange: '[1:0_2:0)' }
      ]
    });

    expect(res.statusCode).toBe(201);
    expect(allocClient.get).not.toHaveBeenCalled();
    await app.close();
  });

  it('checks every object of a large batch with a bounded number of lookups at a time', async () => {
    const ids = Array.from({ length: 35 }, (_, i) => `bucket/obj-${i}`);
    const missing = [ids[3], ids[34]];
    allocClient.fetch.mockImplementation(async ({ keys }) =>
      allocFetchResponse(keys)
    );
    mockRegistered(ids.filter((id) => !missing.includes(id)));
    const lookup = mockClient.view.getMockImplementation()!;
    let inFlight = 0;
    let most = 0;
    mockClient.view.mockImplementation(async (...args) => {
      most = Math.max(most, ++inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight--;
      return lookup(...args);
    });

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-2/segments',
      payload: ids.map((object_id, i) => ({
        object_id,
        timerange: `[${i}:0_${i + 1}:0)`
      }))
    });

    expect(res.statusCode).toBe(200);
    expect(
      res.json().failed_segments.map((f: { object_id: string }) => f.object_id)
    ).toEqual(missing);
    expect(mockClient.view).toHaveBeenCalledTimes(35);
    expect(most).toBe(10);
    await app.close();
  });

  it('does not take an equivalent but different object_id for a registration', async () => {
    allocClient.fetch.mockImplementation(async ({ keys }) =>
      allocFetchResponse(keys)
    );
    // CouchDB collation treats composed and decomposed characters as equal.
    mockClient.view.mockResolvedValue({
      rows: [{ id: 's1', key: ['bucket/caf\u00e9'], value: null }]
    });

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: { object_id: 'bucket/cafe\u0301', timerange: '[0:0_10:0)' }
    });

    expect(res.statusCode).toBe(400);
    expect(mockClient.bulk).not.toHaveBeenCalled();
    await app.close();
  });

  // Inside the cutover window an unregistered object is accepted, so a bad
  // response read as "not registered" would let it through.
  it.each([
    ['an empty body', ''],
    ['no rows', { error: 'timeout' }]
  ])(
    'registers nothing when the lookup returns %s, even inside the cutover window',
    async (_, response) => {
      allocClient.fetch.mockImplementation(async ({ keys }) =>
        allocFetchResponse(keys)
      );
      mockClient.view.mockResolvedValue(response);
      allocClient.get.mockResolvedValue({
        _id: 'cutover',
        created_at: Date.now()
      });

      const app = buildApp(postSegments);
      const res = await app.inject({
        method: 'POST',
        url: '/flows/flow-1/segments',
        payload: SEGMENT
      });

      expect(res.statusCode).toBe(500);
      expect(mockClient.bulk).not.toHaveBeenCalled();
      await app.close();
    }
  );

  // C6: two segments in one batch referencing the same freshly allocated object
  // both register, consuming the single record once.
  it('registers two segments that reuse one freshly allocated object', async () => {
    allocClient.fetch.mockImplementation(async ({ keys }) =>
      allocFetchResponse(keys, {
        'bucket/obj-1': { flow_id: 'flow-1', rev: '1-alloc' }
      })
    );

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: [
        { object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' },
        { object_id: 'bucket/obj-1', timerange: '[10:0_20:0)' }
      ]
    });

    expect(res.statusCode).toBe(201);
    // One fetch for the single distinct object; both segments written.
    expect(allocClient.fetch.mock.calls[0][0].keys).toEqual(['bucket/obj-1']);
    expect(mockClient.bulk.mock.calls[0][0].docs).toHaveLength(2);
    // The one record is renewed once and deleted once.
    expect(allocClient.bulk).toHaveBeenCalledTimes(2);
    expect(allocClient.bulk.mock.calls[1][0].docs).toHaveLength(1);
    await app.close();
  });

  // C7: cutover window, tested on both sides of the boundary.
  it('accepts a record-less, never-registered object inside the cutover window', async () => {
    allocClient.fetch.mockImplementation(async ({ keys }) =>
      allocFetchResponse(keys)
    );
    mockRegistered([]);
    allocClient.get.mockResolvedValue({
      _id: 'cutover',
      created_at: Date.now()
    });

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: SEGMENT
    });

    expect(res.statusCode).toBe(201);
    expect(mockClient.bulk).toHaveBeenCalledTimes(1);
    await app.close();
  });

  // A removed record means the object may have been deleted from the store, so
  // the window does not vouch for it. A surviving registration still does.
  it.each([
    ['rejects', 'no segment references it', [], 400],
    ['accepts', 'a segment references it', [{ key: ['bucket/obj-1'] }], 201]
  ])(
    '%s an object with a removed record inside the window when %s',
    async (_verb, _when, rows, status) => {
      allocClient.fetch.mockImplementation(async ({ keys }) => ({
        total_rows: 1,
        offset: 0,
        rows: keys.map((key: string) => ({
          id: key,
          key,
          value: { rev: '2-gone', deleted: true },
          doc: null
        }))
      }));
      mockClient.view.mockResolvedValue({ rows });
      allocClient.get.mockResolvedValue({
        _id: 'cutover',
        created_at: Date.now() - 1000
      });

      const app = buildApp(postSegments);
      const res = await app.inject({
        method: 'POST',
        url: '/flows/flow-1/segments',
        payload: SEGMENT
      });

      expect(res.statusCode).toBe(status);
      await app.close();
    }
  );

  it('rejects a record-less, never-registered object past the cutover window', async () => {
    allocClient.fetch.mockImplementation(async ({ keys }) =>
      allocFetchResponse(keys)
    );
    mockRegistered([]);
    allocClient.get.mockResolvedValue({
      _id: 'cutover',
      created_at: Date.now() - WINDOW_MS - 1000
    });

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: SEGMENT
    });

    expect(res.statusCode).toBe(400);
    expect(mockClient.bulk).not.toHaveBeenCalled();
    await app.close();
  });

  it('rejects a record-less object when the cutover marker is missing (fail closed)', async () => {
    allocClient.fetch.mockImplementation(async ({ keys }) =>
      allocFetchResponse(keys)
    );
    mockRegistered([]);
    allocClient.get.mockResolvedValue(undefined);

    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: SEGMENT
    });

    expect(res.statusCode).toBe(400);
    await app.close();
  });

  // The cutover window follows S3_PUT_URL_TTL through the same resolver the PUT
  // URL is signed with, so a writer holding a longer URL still registers (#175).
  // With TTL 3600 the window is max(3600, 300) + 300 = 3900s.
  it('stretches the cutover window to the configured S3_PUT_URL_TTL', async () => {
    process.env.S3_PUT_URL_TTL = '3600';
    allocClient.fetch.mockImplementation(async ({ keys }) =>
      allocFetchResponse(keys)
    );
    mockClient.find.mockResolvedValue({ docs: [] });

    const app = buildApp(postSegments);

    // Inside the stretched 3900s window but past the default 1200s one: accepted.
    allocClient.get.mockResolvedValue({
      _id: 'cutover',
      created_at: Date.now() - 1_300_000
    });
    const inside = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: SEGMENT
    });
    expect(inside.statusCode).toBe(201);

    // Past the stretched 3900s window: rejected.
    allocClient.get.mockResolvedValue({
      _id: 'cutover',
      created_at: Date.now() - 3_900_000 - 1000
    });
    const outside = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: SEGMENT
    });
    expect(outside.statusCode).toBe(400);

    delete process.env.S3_PUT_URL_TTL;
    await app.close();
  });
});

describe('listSegments', () => {
  it('queries by flow_id and overlap bounds and presigns get_urls', async () => {
    mockWindowFind({
      lookupTsStart: '00000000004000000000',
      docs: [{ object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' }]
    });

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?timerange=[5:0_15:0)'
    });

    expect(res.statusCode).toBe(200);
    const selector = mainQuery().selector;
    expect(selector.flow_id).toBe('flow-1');
    // Upper bound from the window end, lower bound from the lookup.
    expect(selector.ts_start).toEqual({
      $lt: '00000000015000000000',
      $gte: '00000000004000000000'
    });
    expect(selector.ts_end).toEqual({ $gt: '00000000005000000000' });

    const body = res.json();
    expect(body[0].get_urls[0].url).toBe('https://s3.example/signed');
    await app.close();
  });

  it('reports step timings and never exposes registered_at', async () => {
    mockWindowFind({
      docs: [
        {
          object_id: 'bucket/obj-1',
          timerange: '[0:0_10:0)',
          registered_at: Date.now() - 50
        }
      ]
    });
    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?timerange=[5:0_15:0)'
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['server-timing']).toMatch(
      /^window;dur=[\d.]+, find;dur=[\d.]+, sign;dur=[\d.]+$/
    );
    expect(JSON.stringify(res.json())).not.toContain('registered_at');
    await app.close();
  });

  it.each(['', '?presigned=true'])(
    'marks the get_urls as presigned for %s',
    async (query) => {
      mockWindowFind({
        docs: [{ object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' }]
      });

      const app = buildApp(listSegments);
      const res = await app.inject({
        method: 'GET',
        url: `/flows/flow-1/segments${query}`
      });

      expect(res.json()[0].get_urls).toEqual([
        { url: 'https://s3.example/signed', presigned: true }
      ]);
      await app.close();
    }
  );

  it('returns no get_urls, unsigned, for presigned=false', async () => {
    // Every URL the gateway serves is presigned, so none match.
    mockWindowFind({
      docs: [{ object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' }]
    });

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?presigned=false'
    });

    expect(res.json()[0].get_urls).toEqual([]);
    expect(createS3URL).not.toHaveBeenCalled();
    await app.close();
  });

  it('uses $lte on ts_start for an inclusive-end query', async () => {
    mockWindowFind();

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?timerange=[5:0_15:0]'
    });

    expect(res.statusCode).toBe(200);
    const selector = mainQuery().selector;
    // Inclusive end => a segment beginning exactly at 15:0 must match.
    expect(selector.ts_start).toEqual({
      $lte: '00000000015000000000',
      $gte: '00000000000000000000'
    });
    expect(selector.ts_end).toEqual({ $gt: '00000000005000000000' });
    await app.close();
  });

  it('treats an instant query [t] as ts_start <= t and ts_end > t', async () => {
    mockWindowFind();

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?timerange=[10:0]'
    });

    expect(res.statusCode).toBe(200);
    const selector = mainQuery().selector;
    // A segment starting exactly at 10:0 (ts_start == 10:0) must match.
    expect(selector.ts_start).toEqual({
      $lte: '00000000010000000000',
      $gte: '00000000000000000000'
    });
    expect(selector.ts_end).toEqual({ $gt: '00000000010000000000' });
    await app.close();
  });

  it('keeps $lt for an exclusive-end query (no regression)', async () => {
    mockWindowFind();

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?timerange=(5:0_15:0)'
    });

    expect(res.statusCode).toBe(200);
    const selector = mainQuery().selector;
    expect(selector.ts_start).toEqual({
      $lt: '00000000015000000000',
      $gte: '00000000000000000000'
    });
    // An exclusive start "(5:0" begins at 5:0 + 1ns.
    expect(selector.ts_end).toEqual({ $gt: '00000000005000000001' });
    await app.close();
  });

  it('omits the open side for half-open queries', async () => {
    mockWindowFind({ lookupTsStart: '00000000010000000000' });

    const app = buildApp(listSegments);
    const resStart = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?timerange=[10:0_'
    });
    expect(resStart.statusCode).toBe(200);
    const openEnd = mainQuery().selector;
    // No end: no upper bound on ts_start, only the lower one the lookup found.
    expect(openEnd.ts_start).toEqual({ $gte: '00000000010000000000' });
    expect(openEnd.ts_end).toEqual({ $gt: '00000000010000000000' });

    vi.clearAllMocks();
    mockWindowFind();
    const resEnd = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?timerange=_15:0)'
    });
    expect(resEnd.statusCode).toBe(200);
    const openStart = mainQuery().selector;
    expect(openStart.ts_start).toEqual({ $lt: '00000000015000000000' });
    expect(openStart.ts_end).toBeUndefined();
    // No start: nothing to look up, a single query as before.
    expect(mockClient.find).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('rejects an unparseable timerange with 400', async () => {
    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?timerange=%C2%84'
    });

    expect(res.statusCode).toBe(400);
    expect(mockClient.find).not.toHaveBeenCalled();
    await app.close();
  });

  it('omits the timerange selector when no timerange is given', async () => {
    mockClient.find.mockResolvedValue({ docs: [] });

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments'
    });

    expect(res.statusCode).toBe(200);
    expect(mainQuery().selector).toEqual({
      flow_id: 'flow-1'
    });
    await app.close();
  });

  it('sorts ascending by default', async () => {
    mockClient.find.mockResolvedValue({ docs: [] });

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments'
    });

    expect(res.statusCode).toBe(200);
    expect(mockClient.find.mock.calls[0][0].sort).toEqual([
      { flow_id: 'asc' },
      { ts_start: 'asc' }
    ]);
    await app.close();
  });

  it('sorts descending for reverse_order=true (newest first, enables span discovery)', async () => {
    // The plain CouchDB path; the in-memory live edge has its own tests.
    process.env.SEGMENT_LIVE_CACHE = 'false';
    mockClient.find.mockResolvedValue({ docs: [] });

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?reverse_order=true&limit=1'
    });
    delete process.env.SEGMENT_LIVE_CACHE;

    expect(res.statusCode).toBe(200);
    expect(mockClient.find.mock.calls[0][0].sort).toEqual([
      { flow_id: 'desc' },
      { ts_start: 'desc' }
    ]);
    // Paging fetches one extra row (limit + 1) to detect a following page.
    expect(mockClient.find.mock.calls[0][0].limit).toBe(2);
    await app.close();
  });
});

describe('listSegments paging', () => {
  // ts_start / ts_end are 20-digit nanosecond keys. A segment starting at `sec`
  // seconds and 2 seconds long.
  const docAt = (sec: number) => {
    const startNs = BigInt(sec) * 1_000_000_000n;
    const endNs = startNs + 2_000_000_000n;
    return {
      object_id: `bucket/${sec}`,
      timerange: `[${sec}:0_${sec + 2}:0)`,
      ts_start: startNs.toString().padStart(20, '0'),
      ts_end: endNs.toString().padStart(20, '0')
    };
  };
  it('always returns the paging headers', async () => {
    mockClient.find.mockResolvedValue({ docs: [docAt(0)] });

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments'
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-paging-limit']).toBe('1000');
    expect(res.headers['x-paging-count']).toBe('1');
    expect(res.headers['x-paging-reverse-order']).toBe('false');
    expect(res.headers['x-paging-timerange']).toBe('[0:0_2:0)');
    // Single page: no next cursor.
    expect(res.headers['x-paging-nextkey']).toBeUndefined();
    expect(res.headers['link']).toBeUndefined();
    await app.close();
  });

  it('emits NextKey and a Link header when a further page exists', async () => {
    // limit=2 fetches 3; the third row signals more and is the next cursor.
    mockClient.find.mockResolvedValue({
      docs: [docAt(0), docAt(2), docAt(4)]
    });

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?limit=2'
    });

    expect(res.statusCode).toBe(200);
    expect(mockClient.find.mock.calls[0][0].limit).toBe(3);
    const body = res.json();
    expect(body).toHaveLength(2);
    const expectedKey = tsKey(4);
    expect(res.headers['x-paging-nextkey']).toBe(expectedKey);
    expect(res.headers['link']).toBe(
      `</flows/flow-1/segments?limit=2&page=${expectedKey}>; rel="next"`
    );
    await app.close();
  });

  it('rejects a non-numeric page cursor with 400 and runs no query', async () => {
    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?timerange=[0:0_100:0)&reverse_order=true&page=~'
    });

    // Schema validation rejects the cursor before the handler runs, so CouchDB
    // is never asked with a contradictory ts_start range (#139). The wire body
    // ({ code, message }) is shaped by the global error handler, as for every
    // other querystring validation 400; see the malformed-timerange tests.
    expect(res.statusCode).toBe(400);
    expect(mockClient.find).not.toHaveBeenCalled();
    await app.close();
  });

  it('rejects a page cursor the gateway could not have issued (not 20 digits)', async () => {
    const app = buildApp(listSegments);
    // A short numeric string is not a key toKey ever emits (keys are always
    // zero-padded to 20 digits), so it is rejected like any other foreign cursor.
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?page=123'
    });

    expect(res.statusCode).toBe(400);
    expect(mockClient.find).not.toHaveBeenCalled();
    await app.close();
  });

  it('keeps presigned in the Link header', async () => {
    mockClient.find.mockResolvedValue({
      docs: [docAt(0), docAt(2), docAt(4)]
    });

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?limit=2&presigned=false'
    });

    expect(res.headers['link']).toContain('presigned=false');
    await app.close();
  });

  it('applies the page cursor as an inclusive lower bound when ascending', async () => {
    mockClient.find.mockResolvedValue({ docs: [] });
    const cursor = '00000000000000000010';

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: `/flows/flow-1/segments?page=${cursor}`
    });

    expect(res.statusCode).toBe(200);
    expect(mainQuery().selector.ts_start).toEqual({
      $gte: cursor
    });
    await app.close();
  });

  it('applies the page cursor as an inclusive upper bound when descending', async () => {
    mockClient.find.mockResolvedValue({ docs: [] });
    const cursor = '00000000000000000010';

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: `/flows/flow-1/segments?reverse_order=true&page=${cursor}`
    });

    expect(res.statusCode).toBe(200);
    expect(mainQuery().selector.ts_start).toEqual({
      $lte: cursor
    });
    await app.close();
  });

  it('merges the page cursor with an existing timerange bound on ts_start', async () => {
    // The window starts at 5 s; the first segment that ends after it starts at 4 s.
    mockWindowFind({ lookupTsStart: tsKey(4) });
    const cursor = tsKey(10);

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: `/flows/flow-1/segments?timerange=[5:0_15:0)&page=${cursor}`
    });

    expect(res.statusCode).toBe(200);
    // Upper bound from the timerange end, lower bound from the cursor: it is
    // later than the lookup's, so it is the stricter one.
    expect(mainQuery().selector.ts_start).toEqual({
      $lt: '00000000015000000000',
      $gte: cursor
    });
    await app.close();
  });

  it('keeps the lookup bound when a cursor falls before it', async () => {
    mockWindowFind({ lookupTsStart: tsKey(4) });
    const cursor = tsKey(1);

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: `/flows/flow-1/segments?timerange=[5:0_15:0)&page=${cursor}`
    });

    expect(res.statusCode).toBe(200);
    expect(mainQuery().selector.ts_start).toEqual({
      $lt: '00000000015000000000',
      $gte: tsKey(4)
    });
    await app.close();
  });

  it('takes the descending cursor as an upper bound and keeps the lookup as the lower', async () => {
    mockWindowFind({ lookupTsStart: tsKey(4) });
    const cursor = tsKey(10);

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: `/flows/flow-1/segments?timerange=[5:0_15:0)&reverse_order=true&page=${cursor}`
    });

    expect(res.statusCode).toBe(200);
    expect(mainQuery().selector.ts_start).toEqual({
      $lt: '00000000015000000000',
      $lte: cursor,
      $gte: tsKey(4)
    });
    await app.close();
  });

  // The lookup finds a segment starting at 4 s in each of these.
  it.each([
    ['ascending, at an exclusive end', `[5:0_15:0)&page=${tsKey(15)}`, 1],
    ['ascending, past an exclusive end', `[5:0_15:0)&page=${tsKey(20)}`, 1],
    ['ascending, past an inclusive end', `[5:0_15:0]&page=${tsKey(20)}`, 1],
    ['ascending, past the end of an open start', `_15:0)&page=${tsKey(20)}`, 0],
    [
      'descending, before the first segment of the window',
      `[5:0_15:0)&reverse_order=true&page=${tsKey(3)}`,
      1
    ]
  ])(
    'returns an empty page without the main query for a cursor %s',
    async (_name, query, queries) => {
      mockWindowFind({ lookupTsStart: tsKey(4) });

      const app = buildApp(listSegments);
      const res = await app.inject({
        method: 'GET',
        url: `/flows/flow-1/segments?timerange=${query}`
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([]);
      expect(res.headers['x-paging-count']).toBe('0');
      expect(res.headers['x-paging-nextkey']).toBeUndefined();
      expect(findCalls()).toHaveLength(queries);
      await app.close();
    }
  );

  it.each([
    ['at an inclusive end', `[5:0_15:0]&page=${tsKey(15)}`],
    [
      'at the first segment of the window, descending',
      `[5:0_15:0)&reverse_order=true&page=${tsKey(4)}`
    ]
  ])('queries for a cursor %s', async (_name, query) => {
    mockWindowFind({ lookupTsStart: tsKey(4) });

    const app = buildApp(listSegments);
    await app.inject({
      method: 'GET',
      url: `/flows/flow-1/segments?timerange=${query}`
    });

    expect(mainQuery()).toBeDefined();
    await app.close();
  });
});

describe('listSegments window lookup', () => {
  it('looks up the first segment that ends after the window start, on the ts_end index', async () => {
    mockWindowFind({ lookupTsStart: '00000000004000000000' });

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?timerange=[5:0_15:0)'
    });

    expect(res.statusCode).toBe(200);
    expect(lookupQuery()).toEqual({
      selector: { flow_id: 'flow-1', ts_end: { $gt: '00000000005000000000' } },
      sort: [{ flow_id: 'asc' }, { ts_end: 'asc' }],
      fields: ['ts_start'],
      use_index: ['segments-ts-end-index', 'flow-ts-end'],
      limit: 1
    });
    // The lookup runs first, then the main query reads only the window.
    expect(findCalls()).toHaveLength(2);
    expect(findCalls()[0]).toBe(lookupQuery());
    expect(mainQuery().selector).toEqual({
      flow_id: 'flow-1',
      ts_start: { $lt: '00000000015000000000', $gte: '00000000004000000000' },
      ts_end: { $gt: '00000000005000000000' }
    });
    await app.close();
  });

  it('returns an empty list without the main query when no segment ends after the start', async () => {
    mockWindowFind({ lookupTsStart: null });

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?timerange=[500:0_510:0)'
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
    expect(res.headers['x-paging-count']).toBe('0');
    expect(res.headers['x-paging-nextkey']).toBeUndefined();
    expect(findCalls()).toHaveLength(1);
    await app.close();
  });

  it.each([
    ['starts after an exclusive end', '[5:0_15:0)', 20],
    ['starts at an exclusive end', '[5:0_15:0)', 15],
    ['starts after an inclusive end', '[5:0_15:0]', 20],
    ['starts after an instant', '[10:0]', 12]
  ])(
    'returns an empty list without the main query when the first segment %s',
    async (_name, timerange, startSec) => {
      mockWindowFind({ lookupTsStart: tsKey(startSec) });

      const app = buildApp(listSegments);
      const res = await app.inject({
        method: 'GET',
        url: `/flows/flow-1/segments?timerange=${timerange}`
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([]);
      expect(res.headers['x-paging-count']).toBe('0');
      expect(findCalls()).toHaveLength(1);
      await app.close();
    }
  );

  it('queries a segment that starts at an inclusive end', async () => {
    mockWindowFind({ lookupTsStart: tsKey(15) });

    const app = buildApp(listSegments);
    await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?timerange=[5:0_15:0]'
    });

    expect(mainQuery().selector.ts_start).toEqual({
      $lte: tsKey(15),
      $gte: tsKey(15)
    });
    await app.close();
  });

  it.each(['()', '[500:0_500:0)', '[510:0_500:0)'])(
    'returns an empty list without any query for the empty timerange %s',
    async (timerange) => {
      const app = buildApp(listSegments);
      const res = await app.inject({
        method: 'GET',
        url: `/flows/flow-1/segments?timerange=${timerange}`
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([]);
      expect(findCalls()).toHaveLength(0);
      await app.close();
    }
  );

  it('does no lookup without a timerange or when the timerange has no start', async () => {
    mockWindowFind();
    const app = buildApp(listSegments);

    await app.inject({ method: 'GET', url: '/flows/flow-1/segments' });
    expect(findCalls()).toHaveLength(1);
    expect(lookupQuery()).toBeUndefined();

    vi.clearAllMocks();
    mockWindowFind();
    await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?timerange=_15:0)'
    });
    expect(findCalls()).toHaveLength(1);
    expect(lookupQuery()).toBeUndefined();
    await app.close();
  });

  it('applies the strict ts_end side to the lookup for an instant query', async () => {
    mockWindowFind({ lookupTsStart: '00000000010000000000' });

    const app = buildApp(listSegments);
    await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?timerange=[10:0]'
    });

    expect(lookupQuery()?.selector.ts_end).toEqual({
      $gt: '00000000010000000000'
    });
    await app.close();
  });
});

describe('ts_offset round-trip (#165)', () => {
  const TS_OFFSET = '1797682355:123456789';

  beforeEach(() => {
    mockClient.bulk.mockImplementation(async ({ docs }) => bulkOk(docs));
  });

  it('stores ts_offset on the segment document when registered', async () => {
    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: {
        object_id: 'bucket/obj-1',
        timerange: '[0:0_10:0)',
        ts_offset: TS_OFFSET
      }
    });

    expect(res.statusCode).toBe(201);
    expect(mockClient.bulk.mock.calls[0][0].docs[0].ts_offset).toBe(TS_OFFSET);
    await app.close();
  });

  it('stores a negative ts_offset verbatim (opaque signed timestamp)', async () => {
    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: {
        object_id: 'bucket/obj-1',
        timerange: '[0:0_10:0)',
        ts_offset: '-100:0'
      }
    });

    expect(res.statusCode).toBe(201);
    expect(mockClient.bulk.mock.calls[0][0].docs[0].ts_offset).toBe('-100:0');
    await app.close();
  });

  it('stores no ts_offset when the field is omitted', async () => {
    const app = buildApp(postSegments);
    const res = await app.inject({
      method: 'POST',
      url: '/flows/flow-1/segments',
      payload: { object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' }
    });

    expect(res.statusCode).toBe(201);
    expect(mockClient.bulk.mock.calls[0][0].docs[0].ts_offset).toBeUndefined();
    await app.close();
  });

  it.each(['1:2:3', '01:0', '1:1234567890', 'abc'])(
    'rejects a malformed ts_offset %j with 400 at body validation',
    async (badOffset) => {
      const app = buildApp(postSegments);
      const res = await app.inject({
        method: 'POST',
        url: '/flows/flow-1/segments',
        payload: {
          object_id: 'bucket/obj-1',
          timerange: '[0:0_10:0)',
          ts_offset: badOffset
        }
      });

      // The body schema's Timestamp pattern rejects it before the handler runs.
      expect(res.statusCode).toBe(400);
      expect(mockClient.bulk).not.toHaveBeenCalled();
      await app.close();
    }
  );

  it('returns ts_offset from GET when the stored segment has one', async () => {
    mockWindowFind({
      docs: [
        {
          object_id: 'bucket/obj-1',
          timerange: '[0:0_10:0)',
          ts_offset: TS_OFFSET
        }
      ]
    });

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?timerange=[5:0_15:0)'
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()[0].ts_offset).toBe(TS_OFFSET);
    await app.close();
  });

  it('returns a negative ts_offset from GET verbatim', async () => {
    mockWindowFind({
      docs: [
        {
          object_id: 'bucket/obj-1',
          timerange: '[0:0_10:0)',
          ts_offset: '-100:0'
        }
      ]
    });

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?timerange=[5:0_15:0)'
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()[0].ts_offset).toBe('-100:0');
    await app.close();
  });

  it('omits ts_offset from GET when the stored segment has none', async () => {
    mockWindowFind({
      docs: [{ object_id: 'bucket/obj-1', timerange: '[0:0_10:0)' }]
    });

    const app = buildApp(listSegments);
    const res = await app.inject({
      method: 'GET',
      url: '/flows/flow-1/segments?timerange=[5:0_15:0)'
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()[0]).not.toHaveProperty('ts_offset');
    await app.close();
  });
});
