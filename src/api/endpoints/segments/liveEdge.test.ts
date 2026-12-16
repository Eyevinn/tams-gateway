import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
  type Mock
} from 'vitest';
import fastify, { FastifyInstance } from 'fastify';
import { TypeBoxTypeProvider } from '@fastify/type-provider-typebox';

vi.mock('../../../db/client', () => ({
  segmentsClient: { find: vi.fn(), fetchRevs: vi.fn(), bulk: vi.fn() },
  // The allocation guard (issue #126) treats every posted object as allocated to
  // flow f1 (the only flow these tests post to), so registration takes the happy
  // path without a segments $in query that would skew the find-count assertions.
  allocationsClient: {
    get: vi.fn(),
    fetch: vi.fn(async ({ keys }: { keys: string[] }) => ({
      total_rows: 0,
      offset: 0,
      rows: keys.map((k) => ({
        id: k,
        key: k,
        doc: {
          _id: k,
          _rev: '1-a',
          object_id: k,
          flow_id: 'f1',
          allocated_at: 1
        }
      }))
    })),
    bulk: vi.fn().mockResolvedValue([])
  },
  webhooksClient: { find: vi.fn().mockResolvedValue({ docs: [] }) }
}));
vi.mock('../../utils/createS3URL', () => ({
  __esModule: true,
  default: vi.fn(async () => 'https://s3.example/signed')
}));

import { segmentsClient } from '../../../db/client';
import { invalidateLiveEdge } from '../../utils/liveEdge';
import {
  InMemoryFeedSource,
  startSegmentFeed,
  stopSegmentFeed
} from '../../utils/segmentFeed';
import postSegments from './postSegments';
import listSegments from './listSegments';

const client = segmentsClient as unknown as { find: Mock; bulk: Mock };

const key = (sec: number) => String(sec * 1_000_000_000).padStart(20, '0');
const doc = (startSec: number) => ({
  _id: `f1:${key(startSec)}:obj-${startSec}`,
  flow_id: 'f1',
  object_id: `obj-${startSec}`,
  timerange: `[${startSec}:0_${startSec + 1}:0)`,
  ts_start: key(startSec),
  ts_end: key(startSec + 1)
});

let store: ReturnType<typeof doc>[];
let app: FastifyInstance;

beforeEach(async () => {
  vi.clearAllMocks();
  delete process.env.SEGMENT_LIVE_CACHE;
  invalidateLiveEdge('f1');
  store = [doc(1), doc(2), doc(3)];
  // find answers newest first (the live-edge read), honouring limit.
  client.find.mockImplementation(async (q: { limit?: number }) => ({
    docs: [...store].reverse().slice(0, q.limit)
  }));
  client.bulk.mockImplementation(async (r: { docs: { _id: string }[] }) =>
    r.docs.map((d) => ({ id: d._id, rev: '1-x' }))
  );
  app = fastify().withTypeProvider<TypeBoxTypeProvider>();
  app.register(postSegments);
  app.register(listSegments);
  await app.ready();
});
afterEach(async () => {
  delete process.env.SEGMENT_LIVE_CACHE;
  stopSegmentFeed();
  await app.close();
});

const newest = (limit: number) =>
  app.inject({
    method: 'GET',
    url: `/flows/f1/segments?reverse_order=true&limit=${limit}`
  });

describe('listSegments live edge', () => {
  it('reads CouchDB once, then answers the newest segments from memory', async () => {
    const first = await newest(2);
    expect(first.json().map((s: { object_id: string }) => s.object_id)).toEqual(
      ['obj-3', 'obj-2']
    );
    expect(client.find).toHaveBeenCalledTimes(1);
    const second = await newest(2);
    expect(second.json()).toEqual(first.json());
    expect(client.find).toHaveBeenCalledTimes(1);
  });

  it('shows a segment as soon as it is registered, without a CouchDB read', async () => {
    await newest(2);
    store.push(doc(4));
    const res = await app.inject({
      method: 'POST',
      url: '/flows/f1/segments',
      payload: { object_id: 'obj-4', timerange: '[4:0_5:0)' }
    });
    expect(res.statusCode).toBe(201);
    const after = await newest(2);
    expect(after.json().map((s: { object_id: string }) => s.object_id)).toEqual(
      ['obj-4', 'obj-3']
    );
    expect(client.find).toHaveBeenCalledTimes(1);
  });

  it('keeps the paging headers when the answer comes from memory', async () => {
    await newest(2);
    const res = await newest(2);
    expect(res.headers['x-paging-count']).toBe('2');
    // three segments exist, so a next page follows the newest two.
    expect(res.headers['x-paging-nextkey']).toBe(key(1));
  });

  it('goes to CouchDB for a timerange, a page, or a limit the cache cannot vouch for', async () => {
    await newest(2);
    client.find.mockClear();
    await app.inject({
      method: 'GET',
      url: '/flows/f1/segments?reverse_order=true&timerange=[1:0_9:0)&limit=2'
    });
    await app.inject({
      method: 'GET',
      url: `/flows/f1/segments?reverse_order=true&limit=2&page=${key(2)}`
    });
    await newest(500);
    expect(client.find.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('bypasses the live edge and reads CouchDB when the feed is unavailable', async () => {
    // A first read primes the flow's live edge entry.
    await newest(2);
    expect(client.find).toHaveBeenCalledTimes(1);
    // The changes feed is not connected: this instance may have missed another
    // instance's writes, so the next newest read must not trust the cache.
    startSegmentFeed(new InMemoryFeedSource(false));
    const res = await newest(2);
    expect(res.json().map((s: { object_id: string }) => s.object_id)).toEqual([
      'obj-3',
      'obj-2'
    ]);
    expect(client.find).toHaveBeenCalledTimes(2);
  });

  it('is off with SEGMENT_LIVE_CACHE=false', async () => {
    process.env.SEGMENT_LIVE_CACHE = 'false';
    await newest(2);
    await newest(2);
    expect(client.find).toHaveBeenCalledTimes(2);
  });
});
