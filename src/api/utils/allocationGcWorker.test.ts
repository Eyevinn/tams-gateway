import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
  type Mock
} from 'vitest';
import {
  DBAllocationDoc,
  CUTOVER_MARKER_ID,
  GC_LEASE_ID
} from '../../db/schemas/allocations/Allocation';

// Stateful stand-in for the CouchDB allocations client. It replays the GC
// sweep selector on find (allocated_at <= threshold, and only documents that
// carry allocated_at, so the cutover marker and the lease are excluded exactly
// as the real allocated_at index would exclude them) and enforces the `_rev`
// compare-and-swap on insert and destroy (so a concurrent lease claim or a
// registration that consumed a record loses with a 409).
class FakeAllocations {
  docs = new Map<string, Record<string, unknown>>();
  private rev = 100;

  constructor(initial: Record<string, unknown>[] = []) {
    for (const d of initial) this.docs.set(d._id as string, { ...d });
  }

  find = vi.fn(async (q: { selector: { allocated_at?: { $lte: number } } }) => {
    const threshold = q.selector.allocated_at?.$lte ?? Infinity;
    const matching = [...this.docs.values()].filter(
      (d) =>
        typeof d.allocated_at === 'number' &&
        (d.allocated_at as number) <= threshold
    );
    return { docs: matching.slice(0, 500) };
  });

  get = vi.fn(async (id: string) => {
    const d = this.docs.get(id);
    if (!d) throw { statusCode: 404 };
    return { ...d };
  });

  insert = vi.fn(async (doc: Record<string, unknown>) => {
    const existing = this.docs.get(doc._id as string);
    if (existing && existing._rev !== doc._rev) throw { statusCode: 409 };
    const rev = `${++this.rev}-r`;
    this.docs.set(doc._id as string, { ...doc, _rev: rev });
    return { ok: true, id: doc._id, rev };
  });

  destroy = vi.fn(async (id: string, rev: string) => {
    const existing = this.docs.get(id);
    if (!existing) throw { statusCode: 404 };
    if (existing._rev !== rev) throw { statusCode: 409 };
    this.docs.delete(id);
    return { ok: true, id, rev };
  });
}

type ObjectQuery = { selector: { object_id: string | { $in: string[] } } };

// Stateful stand-in for the segments client: returns a referencing doc for any
// object_id in `referenced`.
class FakeSegments {
  constructor(private referenced: Set<string>) {}
  find = vi.fn(async (q: ObjectQuery) => {
    const wanted = q.selector.object_id;
    const ids = typeof wanted === 'string' ? [wanted] : wanted.$in;
    return {
      docs: ids
        .filter((id) => this.referenced.has(id))
        .map((object_id) => ({ object_id }))
    };
  });
  view = vi.fn(
    async (_ddoc: string, _name: string, q: { keys: [string][] }) => ({
      rows: q.keys
        .filter(([id]) => this.referenced.has(id))
        .map((key) => ({ id: key[0], key, value: null }))
    })
  );
}

// Stand-in for the pending_reclaims client: rows are ids awaiting a retry.
class FakePending {
  ids = new Set<string>();
  list = vi.fn(async () => ({
    rows: [...this.ids].map((id) => ({ id, value: { rev: '1-p' } }))
  }));
  bulk = vi.fn(async (q: { docs: { _id: string; _deleted?: boolean }[] }) => {
    for (const { _id, _deleted } of q.docs) {
      if (_deleted) this.ids.delete(_id);
      else this.ids.add(_id);
    }
    return [];
  });
}

let allocations: FakeAllocations;
let pending: FakePending;
let segments: FakeSegments;
let deleteS3: Mock;

vi.mock('../../db/client', () => ({
  allocationsClient: {
    find: (q: { selector: { allocated_at?: { $lte: number } } }) =>
      allocations.find(q),
    get: (id: string) => allocations.get(id),
    insert: (doc: Record<string, unknown>) => allocations.insert(doc),
    destroy: (id: string, rev: string) => allocations.destroy(id, rev)
  },
  segmentsClient: {
    find: (q: ObjectQuery) => segments.find(q),
    view: (ddoc: string, name: string, q: { keys: [string][] }) =>
      segments.view(ddoc, name, q)
  },
  pendingReclaimsClient: {
    list: () => pending.list(),
    bulk: (q: { docs: { _id: string; _deleted?: boolean }[] }) =>
      pending.bulk(q)
  },
  ALLOCATIONS_ALLOCATED_AT_INDEX: { ddoc: 'x', name: 'y' }
}));
vi.mock('../../db/withCouchRetry', () => ({
  __esModule: true,
  default: (op: () => Promise<unknown>) => op()
}));
vi.mock('./deleteS3Objects', () => ({
  __esModule: true,
  default: (ids: string[]) => deleteS3(ids)
}));

type Worker = typeof import('./allocationGcWorker');
const loadWorker = async (): Promise<Worker> => import('./allocationGcWorker');

// Default grace counts from the end of the PUT URL (issue #175):
// max(S3_PUT_URL_TTL default 900, GC_SWEEP_INTERVAL_SEC 300) + MIN_OBJECT_TIMEOUT_SEC
// 300 = 1200s. S3_PUT_URL_TTL is unset in these tests (see the env reset below).
const GRACE_MS = 1_200_000;

const makeRecord = (over: Partial<DBAllocationDoc> = {}): DBAllocationDoc => ({
  _id: 'bucket/obj-1',
  _rev: '1-abc',
  object_id: 'bucket/obj-1',
  flow_id: 'flow-1',
  allocated_at: Date.now() - GRACE_MS - 60_000, // expired by default
  ...over
});

beforeEach(() => {
  vi.resetModules();
  // Grace is computed per sweep from S3_PUT_URL_TTL; keep it unset so the default
  // 1200s grace applies unless a test sets it explicitly.
  delete process.env.S3_PUT_URL_TTL;
  deleteS3 = vi.fn(async () => ({ deleted: [], errors: [] }));
  segments = new FakeSegments(new Set());
  pending = new FakePending();
  vi.stubEnv('S3_BUCKET', 'bucket');
  vi.restoreAllMocks();
});

afterEach(() => {
  delete process.env.S3_PUT_URL_TTL;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('allocation GC worker', () => {
  it('leaves a record still within its grace period untouched', async () => {
    // Allocated and registered within grace: record is recent, so it is not
    // selected and the object is never deleted.
    allocations = new FakeAllocations([
      makeRecord({ allocated_at: Date.now() })
    ]);
    const worker = await loadWorker();
    await worker.__sweepOnce();

    expect(deleteS3).not.toHaveBeenCalled();
    expect(allocations.docs.has('bucket/obj-1')).toBe(true);
  });

  it('reclaims an expired, never-registered object: record and object both gone', async () => {
    // Spy on the shared console sink rather than the Logger instance: the worker
    // is re-imported under vi.resetModules(), so its Logger is a fresh singleton,
    // but console.log is the global both share.
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    allocations = new FakeAllocations([makeRecord()]);
    const worker = await loadWorker();
    await worker.__sweepOnce();

    // Record deleted first, then the object.
    expect(allocations.docs.has('bucket/obj-1')).toBe(false);
    expect(deleteS3).toHaveBeenCalledWith(['bucket/obj-1']);
    // Exactly one reclaim log line, naming the object id.
    const reclaimLogs = logSpy.mock.calls.filter((c) =>
      String(c[0]).includes('reclaimed unregistered object bucket/obj-1')
    );
    expect(reclaimLogs).toHaveLength(1);
  });

  it('keeps an expired object that a segment still references, deleting only the record', async () => {
    segments = new FakeSegments(new Set(['bucket/obj-1']));
    allocations = new FakeAllocations([makeRecord()]);
    const worker = await loadWorker();
    await worker.__sweepOnce();

    expect(allocations.docs.has('bucket/obj-1')).toBe(false); // stale record gone
    expect(deleteS3).not.toHaveBeenCalled(); // object kept, it is in use
  });

  it('aborts the reclaim when a concurrent registration consumed the record (rev conflict)', async () => {
    allocations = new FakeAllocations([makeRecord()]);
    // Simulate registration deleting/replacing the record so our rev-checked
    // destroy loses with a 409.
    allocations.destroy = vi.fn(async () => {
      throw { statusCode: 409 };
    });
    const worker = await loadWorker();
    await worker.__sweepOnce();

    // Record untouched by us and, crucially, the object is never deleted.
    expect(deleteS3).not.toHaveBeenCalled();
  });

  it('never touches the cutover marker', async () => {
    allocations = new FakeAllocations([
      { _id: CUTOVER_MARKER_ID, _rev: '1-m', created_at: 123 },
      makeRecord()
    ]);
    const worker = await loadWorker();
    await worker.__sweepOnce();

    expect(allocations.docs.has(CUTOVER_MARKER_ID)).toBe(true);
    expect(deleteS3).not.toHaveBeenCalledWith([CUTOVER_MARKER_ID]);
  });

  it('skips reserved and malformed docs even if the sweep selector returns them, and still terminates', async () => {
    // The real allocated_at index never surfaces the cutover marker, the lease,
    // a _design doc, or a record missing object_id/allocated_at. Here the mocked
    // find DOES return all of them, so the code guard (isReclaimable) rather than
    // the mock is what must protect them. Without the guard the cutover marker
    // would be destroyed and deleteS3Objects called with a missing object_id.
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    allocations = new FakeAllocations([
      { _id: CUTOVER_MARKER_ID, _rev: '1-m', created_at: 123 },
      {
        _id: GC_LEASE_ID,
        _rev: '9-old',
        owner: 'crashed-instance',
        lease_expiry: new Date(Date.now() - 60_000).toISOString()
      },
      { _id: '_design/allocations', _rev: '1-d' },
      // Malformed record: numeric allocated_at but no object_id, the exact shape
      // that would make deleteS3Objects([undefined]) if it were not skipped.
      {
        _id: 'bucket/malformed',
        _rev: '1-bad',
        flow_id: 'flow-x',
        allocated_at: Date.now() - GRACE_MS - 60_000
      },
      makeRecord() // the single genuine, expired allocation record
    ]);
    // Unlike the real index, return every stored document (reserved + malformed
    // included), reflecting deletions so the drain can terminate naturally.
    allocations.find = vi.fn(async () => ({
      docs: [...allocations.docs.values()]
    }));
    const worker = await loadWorker();
    await worker.__sweepOnce();

    // Only the genuine record is reclaimed: its record and object are gone.
    expect(allocations.docs.has('bucket/obj-1')).toBe(false);
    // The reserved and malformed docs all survive, never destroyed.
    expect(allocations.docs.has(CUTOVER_MARKER_ID)).toBe(true);
    expect(allocations.docs.has(GC_LEASE_ID)).toBe(true);
    expect(allocations.docs.has('_design/allocations')).toBe(true);
    expect(allocations.docs.has('bucket/malformed')).toBe(true);
    // deleteS3Objects is only ever called with the genuine object id, never with
    // a reserved id or a missing object_id.
    expect(deleteS3.mock.calls.map((c) => c[0])).toEqual([['bucket/obj-1']]);
    // The sweep terminated rather than spinning on the un-reclaimable docs.
    expect(allocations.find.mock.calls.length).toBeLessThanOrEqual(2);
    logSpy.mockRestore();
  });

  it('keeps an object a store failed to delete and deletes it on a later pass', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    allocations = new FakeAllocations([makeRecord()]);
    deleteS3.mockResolvedValueOnce({
      deleted: [],
      errors: [{ object_id: 'bucket/obj-1', message: 'store down' }]
    });
    const worker = await loadWorker();
    await worker.__sweepOnce();

    // The record is gone, so pending_reclaims is all that names the object.
    expect(allocations.docs.has('bucket/obj-1')).toBe(false);
    expect([...pending.ids]).toEqual(['bucket/obj-1']);
    expect(
      logSpy.mock.calls.some((c) => String(c[0]).includes('reclaimed'))
    ).toBe(false);

    await worker.__sweepOnce();
    expect(deleteS3).toHaveBeenCalledTimes(2);
    expect(pending.ids.size).toBe(0);
  });

  it('still sweeps when the pending deletes cannot be read', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    pending.list.mockRejectedValue(new Error('pending_reclaims unavailable'));
    allocations = new FakeAllocations([makeRecord()]);
    const worker = await loadWorker();
    await worker.__sweepOnce();

    expect(allocations.docs.has('bucket/obj-1')).toBe(false);
    expect(deleteS3).toHaveBeenCalledWith(['bucket/obj-1']);
    expect(logSpy.mock.calls.flat().join('\n')).toContain(
      'pending_reclaims unavailable'
    );
  });

  it('does not sweep when another instance holds an unexpired lease', async () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    allocations = new FakeAllocations([
      {
        _id: GC_LEASE_ID,
        _rev: '9-live',
        owner: 'other-instance',
        lease_expiry: future
      },
      makeRecord()
    ]);
    const worker = await loadWorker();
    await worker.__sweepOnce();

    // Blocked: expired record is left and the object is not deleted.
    expect(pending.list).not.toHaveBeenCalled();
    expect(deleteS3).not.toHaveBeenCalled();
    expect(allocations.docs.has('bucket/obj-1')).toBe(true);
    // The live lease is untouched.
    expect(allocations.docs.get(GC_LEASE_ID)?._rev).toBe('9-live');
  });

  it('takes over an expired lease and sweeps', async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    allocations = new FakeAllocations([
      {
        _id: GC_LEASE_ID,
        _rev: '9-dead',
        owner: 'crashed-instance',
        lease_expiry: past
      },
      makeRecord()
    ]);
    const worker = await loadWorker();
    await worker.__sweepOnce();

    expect(deleteS3).toHaveBeenCalledWith(['bucket/obj-1']);
    expect(allocations.docs.has('bucket/obj-1')).toBe(false);
    // Lease was re-claimed by this instance (owner changed, rev advanced).
    const lease = allocations.docs.get(GC_LEASE_ID);
    expect(lease?.owner).not.toBe('crashed-instance');
  });

  it('two instances never both sweep behind one unexpired lease', async () => {
    allocations = new FakeAllocations([makeRecord()]);
    const a = await loadWorker();
    vi.resetModules();
    const b = await loadWorker();

    await Promise.all([a.__sweepOnce(), b.__sweepOnce()]);

    // Only one instance reclaimed the object (one lease holder, one S3 delete).
    expect(deleteS3).toHaveBeenCalledTimes(1);
    expect(allocations.docs.has('bucket/obj-1')).toBe(false);
  });

  // Grace is counted from the end of the PUT URL, not its start, so an object is
  // never reclaimed while its presigned PUT URL could still be used (issue #175).
  describe('grace tracks the PUT URL TTL (#175)', () => {
    const ageMs = (ms: number): DBAllocationDoc =>
      makeRecord({ allocated_at: Date.now() - ms });

    const sweep = async (rec: DBAllocationDoc): Promise<void> => {
      allocations = new FakeAllocations([rec]);
      const worker = await loadWorker();
      await worker.__sweepOnce();
    };

    // AC1: default (S3_PUT_URL_TTL unset) grace is 1200s.
    it('default: survives at 700s, reclaimed past 1200s', async () => {
      await sweep(ageMs(700_000));
      expect(deleteS3).not.toHaveBeenCalled();
      expect(allocations.docs.has('bucket/obj-1')).toBe(true);

      await sweep(ageMs(1_200_000 + 60_000));
      expect(deleteS3).toHaveBeenCalledWith(['bucket/obj-1']);
      expect(allocations.docs.has('bucket/obj-1')).toBe(false);
    });

    // AC2: S3_PUT_URL_TTL=3600 pushes the grace to max(3600, 300) + 300 = 3900s.
    it('TTL 3600: survives at 1300s, reclaimed past 3900s', async () => {
      process.env.S3_PUT_URL_TTL = '3600';

      await sweep(ageMs(1_300_000));
      expect(deleteS3).not.toHaveBeenCalled();
      expect(allocations.docs.has('bucket/obj-1')).toBe(true);

      await sweep(ageMs(3_900_000 + 60_000));
      expect(deleteS3).toHaveBeenCalledWith(['bucket/obj-1']);
      expect(allocations.docs.has('bucket/obj-1')).toBe(false);
    });

    // AC3: a TTL at or below min_object_timeout floors the grace at 600s, so a
    // short TTL never shrinks eligibility below max(300, 300) + 300 = 600s.
    it('TTL 60: eligibility unchanged at 600s', async () => {
      process.env.S3_PUT_URL_TTL = '60';

      await sweep(ageMs(500_000));
      expect(deleteS3).not.toHaveBeenCalled();
      expect(allocations.docs.has('bucket/obj-1')).toBe(true);

      await sweep(ageMs(700_000));
      expect(deleteS3).toHaveBeenCalledWith(['bucket/obj-1']);
      expect(allocations.docs.has('bucket/obj-1')).toBe(false);
    });
  });
});
