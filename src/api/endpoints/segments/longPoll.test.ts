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

// Which flow the next POST registers for, so the allocation guard (issue #126)
// sees each posted object as allocated to the flow it is registered into and
// takes the happy path. Set by the `post` helper before each injection.
const guardState = vi.hoisted(() => ({ registerFlow: 'f1' }));

vi.mock('../../../db/client', () => ({
  segmentsClient: {
    find: vi.fn(),
    fetchRevs: vi.fn(),
    bulk: vi.fn()
  },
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
          flow_id: guardState.registerFlow,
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
import { heldCount } from '../../utils/segmentNotifier';
import { segmentKeys } from '../../utils/timerange';
import postSegments from './postSegments';
import listSegments from './listSegments';

const client = segmentsClient as unknown as {
  find: Mock;
  bulk: Mock;
};

// ts keys are 20-digit zero-padded nanoseconds: 10 s -> 10_000_000_000 ns.
const key = (sec: number) => String(sec * 1_000_000_000).padStart(20, '0');
const doc = (startSec: number, endSec: number) => ({
  object_id: `obj-${startSec}`,
  timerange: `[${startSec}:0_${endSec}:0)`,
  ts_start: key(startSec),
  ts_end: key(endSec)
});
// The same segment with an inclusive end, whose ts_end key is 1ns further on.
const inclusiveDoc = (startSec: number, endSec: number) => {
  const timerange = `[${startSec}:0_${endSec}:0]`;
  const { tsStart, tsEnd } = segmentKeys(timerange);
  return {
    ...doc(startSec, endSec),
    timerange,
    ts_start: tsStart,
    ts_end: tsEnd
  };
};

// The flow's segments as the mock store holds them; find answers from it.
let store: ReturnType<typeof doc>[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  store = [doc(0, 10)];
  client.find.mockImplementation(
    async (q: { fields?: string[]; sort?: Array<Record<string, string>> }) => {
      const desc = q.sort?.[0]?.flow_id === 'desc';
      const docs = desc ? [...store].reverse() : [...store];
      return { docs: q.fields ? docs.slice(0, 1) : docs };
    }
  );
  client.bulk.mockImplementation(async (r: { docs: { _id: string }[] }) =>
    r.docs.map((d) => ({ id: d._id, rev: '1-x' }))
  );
  delete process.env.LONG_POLL_MAX_WAIT_MS;
  delete process.env.LONG_POLL_MAX_WAITERS;
  delete process.env.LONG_POLL_MAX_WAITERS_PER_FLOW;
});

let app: FastifyInstance;
const build = async () => {
  app = fastify().withTypeProvider<TypeBoxTypeProvider>();
  app.register(postSegments);
  app.register(listSegments);
  await app.ready();
};
afterEach(async () => {
  await app?.close();
});

const list = (query: string) =>
  app.inject({ method: 'GET', url: `/flows/f1/segments?${query}` });
const post = (flow: string, startSec: number, endSec: number) => {
  store.push(doc(startSec, endSec));
  guardState.registerFlow = flow;
  return app.inject({
    method: 'POST',
    url: `/flows/${flow}/segments`,
    payload: {
      object_id: `obj-${startSec}`,
      timerange: `[${startSec}:0_${endSec}:0)`
    }
  });
};
const flush = () => new Promise((r) => setTimeout(r, 5));

describe('listSegments long-poll', () => {
  it('answers at once when something newer than newer_than exists', async () => {
    await build();
    const res = await list('wait_ms=5000&newer_than=5:0');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveLength(1);
    expect(heldCount()).toBe(0);
  });

  it('answers at once without the params, and with only one of them', async () => {
    await build();
    for (const q of [
      '',
      'wait_ms=5000',
      'newer_than=10:0',
      'wait_ms=0&newer_than=10:0'
    ]) {
      const res = await list(q);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toHaveLength(1);
    }
    expect(heldCount()).toBe(0);
  });

  it('holds while nothing is newer and answers when a segment is posted', async () => {
    await build();
    let answered = false;
    const pending = list('wait_ms=5000&newer_than=10:0').then((r) => {
      answered = true;
      return r;
    });
    await flush();
    expect(answered).toBe(false);
    expect(heldCount()).toBe(1);

    const posted = Date.now();
    expect((await post('f1', 10, 20)).statusCode).toBe(201);
    const res = await pending;
    expect(Date.now() - posted).toBeLessThan(500);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveLength(2);
    expect(res.headers['x-paging-count']).toBe('2');
    expect(res.headers['server-timing']).toContain('held;dur=');
    expect(heldCount()).toBe(0);
  });

  it('holds when newer_than is the inclusive end of the newest segment', async () => {
    store = [inclusiveDoc(0, 10)];
    await build();
    const pending = list('wait_ms=300&newer_than=10:0');
    await flush();
    expect(heldCount()).toBe(1);
    expect((await pending).statusCode).toBe(200);
  });

  it('shutdown releases held waiters at once with the current listing', async () => {
    await build();
    const pending = list('wait_ms=20000&newer_than=10:0');
    await flush();
    expect(heldCount()).toBe(1);

    const started = Date.now();
    await app.close();
    const res = await pending;
    expect(Date.now() - started).toBeLessThan(2000);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveLength(1);
    expect(heldCount()).toBe(0);
  });

  it('is not woken by a POST to another flow', async () => {
    await build();
    let answered = false;
    const pending = list('wait_ms=300&newer_than=10:0').then((r) => {
      answered = true;
      return r;
    });
    await flush();
    await post('other-flow', 30, 40);
    await flush();
    expect(answered).toBe(false);
    const res = await pending;
    expect(res.statusCode).toBe(200);
  });

  it('answers with the current result on timeout', async () => {
    await build();
    const res = await list('wait_ms=50&newer_than=10:0');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveLength(1);
    expect(heldCount()).toBe(0);
  });

  it('clamps wait_ms to LONG_POLL_MAX_WAIT_MS', async () => {
    process.env.LONG_POLL_MAX_WAIT_MS = '50';
    await build();
    const started = Date.now();
    const res = await list('wait_ms=600000&newer_than=10:0');
    expect(res.statusCode).toBe(200);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('answers immediately instead of holding when over the cap', async () => {
    process.env.LONG_POLL_MAX_WAITERS = '1';
    await build();
    const first = list('wait_ms=300&newer_than=10:0');
    await flush();
    expect(heldCount()).toBe(1);
    const started = Date.now();
    const second = await list('wait_ms=300&newer_than=10:0');
    expect(second.statusCode).toBe(200);
    expect(Date.now() - started).toBeLessThan(250);
    expect((await first).statusCode).toBe(200);
  });

  it('rejects an invalid newer_than with 400', async () => {
    await build();
    const res = await list('wait_ms=1000&newer_than=bogus');
    expect(res.statusCode).toBe(400);
  });

  it('drops the waiter when the client disconnects', async () => {
    app = fastify().withTypeProvider<TypeBoxTypeProvider>();
    app.register(listSegments);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as { port: number };
    const http = await import('node:http');
    const req = http.get(
      `http://127.0.0.1:${port}/flows/f1/segments?wait_ms=20000&newer_than=10:0`
    );
    req.on('error', () => undefined);
    await vi.waitFor(() => expect(heldCount()).toBe(1));
    req.destroy();
    await vi.waitFor(() => expect(heldCount()).toBe(0));
  });
});
