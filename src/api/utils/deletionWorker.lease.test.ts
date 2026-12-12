import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DeletionRequestDoc } from '../../db/schemas/deletion-requests/DeletionRequest';

// A small stateful stand-in for the CouchDB deletion-requests client. It enforces
// the `_rev` compare-and-swap on insert (so a second claim on the same revision
// loses with a 409) and replays the worker's claimable-request selector on find
// (created, or started with an expired or absent lease). This is what makes the
// multi-instance behaviour observable: two worker modules below share ONE of
// these, so a claim that wins for one instance 409s for the other.
class FakeDb {
  private docs = new Map<string, DeletionRequestDoc>();
  private rev = 100;

  constructor(initial: DeletionRequestDoc[]) {
    for (const d of initial) this.docs.set(d._id, { ...d });
  }

  // Replays the worker's claimable selector against the current state.
  find = vi.fn(async (_arg?: unknown) => {
    const now = Date.now();
    const claimable = [...this.docs.values()].filter((d) => {
      if (d.status === 'created') return true;
      if (d.status === 'started') {
        return !d.lease_expiry || Date.parse(d.lease_expiry) <= now;
      }
      return false;
    });
    return { docs: claimable.slice(0, 1) };
  });

  // Check + mutate run synchronously (no await before them) so two concurrent
  // claims on the same revision cannot both succeed: the first mutates the rev,
  // the second sees the new rev and 409s.
  insert = vi.fn(async (doc: DeletionRequestDoc) => {
    const existing = this.docs.get(doc._id);
    if (existing && existing._rev !== doc._rev) {
      throw { statusCode: 409 };
    }
    const rev = `${++this.rev}-r`;
    this.docs.set(doc._id, { ...doc, _rev: rev });
    return { ok: true, id: doc._id, rev };
  });

  get = vi.fn(async (id: string) => {
    const d = this.docs.get(id);
    if (!d) throw { statusCode: 404 };
    return { ...d };
  });

  snapshot(id: string): DeletionRequestDoc | undefined {
    const d = this.docs.get(id);
    return d ? { ...d } : undefined;
  }
}

// The shared db and performDeletion stub, swapped per test. The mock factories
// delegate to these module-level bindings, so re-importing the worker after
// vi.resetModules() (to get a second instance with a different owner id) keeps
// talking to the same db.
let db: FakeDb;
let performImpl: (doc: DeletionRequestDoc) => Promise<unknown>;

vi.mock('../../db/client', () => ({
  deletionRequestsClient: {
    find: (arg: unknown) => db.find(arg),
    insert: (doc: DeletionRequestDoc) => db.insert(doc),
    get: (id: string) => db.get(id)
  },
  DELETION_REQUESTS_STATUS_INDEX: { ddoc: 'x', name: 'y' }
}));
vi.mock('../../db/withCouchRetry', () => ({
  __esModule: true,
  default: (op: () => Promise<unknown>) => op()
}));
vi.mock('./performDeletion', () => ({
  __esModule: true,
  default: (doc: DeletionRequestDoc) => performImpl(doc)
}));

type Worker = typeof import('./deletionWorker');

const loadWorker = async (): Promise<Worker> => import('./deletionWorker');

const makeDoc = (
  over: Partial<DeletionRequestDoc> = {}
): DeletionRequestDoc => ({
  _id: 'dr-1',
  _rev: '1-abc',
  id: 'dr-1',
  flow_id: 'flow-1',
  timerange_to_delete: '_',
  delete_flow: true,
  status: 'created',
  created: '2026-06-25T00:00:00.000Z',
  updated: '2026-06-25T00:00:00.000Z',
  ...over
});

beforeEach(() => {
  vi.resetModules();
  performImpl = async () => ({ deleted: 0, deletedRange: null });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('deletion worker lease', () => {
  it('two instances never run the same request at the same time', async () => {
    const perform = vi.fn(performImpl);
    performImpl = perform;
    db = new FakeDb([makeDoc({ status: 'created' })]);

    // Two worker modules with distinct owner ids, sharing the one FakeDb.
    const a = await loadWorker();
    vi.resetModules();
    const b = await loadWorker();

    await Promise.all([a.__processAll(), b.__processAll()]);

    // Only one instance won the claim and ran the deletion.
    expect(perform).toHaveBeenCalledTimes(1);
    const final = db.snapshot('dr-1');
    expect(final?.status).toBe('done');
    // Exactly one owner ended up on the request.
    expect(typeof final?.owner).toBe('string');
  });

  it('finishes a started request whose lease has expired, from another instance', async () => {
    const perform = vi.fn(performImpl);
    performImpl = perform;
    const past = new Date(Date.now() - 60000).toISOString();
    db = new FakeDb([
      makeDoc({
        status: 'started',
        owner: 'crashed-instance',
        lease_expiry: past
      })
    ]);

    const worker = await loadWorker();
    await worker.__processAll();

    expect(perform).toHaveBeenCalledTimes(1);
    const final = db.snapshot('dr-1');
    expect(final?.status).toBe('done');
    // A different instance took it over, so the owner is no longer the crashed one.
    expect(final?.owner).not.toBe('crashed-instance');
  });

  it('recovers a started request from before the lease existed (no lease fields)', async () => {
    const perform = vi.fn(performImpl);
    performImpl = perform;
    db = new FakeDb([makeDoc({ status: 'started' })]); // no owner, no lease_expiry

    const worker = await loadWorker();
    await worker.__processAll();

    expect(perform).toHaveBeenCalledTimes(1);
    expect(db.snapshot('dr-1')?.status).toBe('done');
  });

  it('never takes over a request whose lease is still live', async () => {
    const perform = vi.fn(performImpl);
    performImpl = perform;
    const future = new Date(Date.now() + 60000).toISOString();
    const live = makeDoc({
      status: 'started',
      owner: 'other-instance',
      lease_expiry: future,
      _rev: '7-live'
    });
    db = new FakeDb([live]);

    const worker = await loadWorker();
    await worker.__processAll();

    expect(perform).not.toHaveBeenCalled();
    const final = db.snapshot('dr-1');
    // Untouched: same owner, same revision.
    expect(final?.owner).toBe('other-instance');
    expect(final?._rev).toBe('7-live');
  });

  it('renews the lease while the deletion runs, extending its expiry', async () => {
    vi.useFakeTimers();
    let releasePerform: (() => void) | undefined;
    performImpl = () =>
      new Promise<unknown>((resolve) => {
        releasePerform = () => resolve({ deleted: 0, deletedRange: null });
      });
    db = new FakeDb([makeDoc({ status: 'created' })]);

    const worker = await loadWorker();
    const done = worker.__processAll();

    // Let the claim settle; performDeletion is now pending.
    await vi.advanceTimersByTimeAsync(0);
    const afterClaim = db.snapshot('dr-1');
    expect(afterClaim?.status).toBe('started');
    const firstExpiry = Date.parse(afterClaim!.lease_expiry!);

    // Advance past the renewal interval: the owner renews its lease.
    await vi.advanceTimersByTimeAsync(10000);
    const renewed = db.snapshot('dr-1');
    const renewedExpiry = Date.parse(renewed!.lease_expiry!);
    expect(renewedExpiry).toBeGreaterThan(firstExpiry);
    expect(renewed?.owner).toBe(afterClaim?.owner);

    // Finish the deletion; the request completes.
    releasePerform?.();
    await vi.advanceTimersByTimeAsync(0);
    await done;
    expect(db.snapshot('dr-1')?.status).toBe('done');
  });
});
