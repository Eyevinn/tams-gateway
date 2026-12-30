import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
  type Mock
} from 'vitest';

vi.mock('../../db/client', () => ({
  segmentsClient: { find: vi.fn() },
  pendingReclaimsClient: { bulk: vi.fn(async () => []), list: vi.fn() }
}));
vi.mock('./deleteS3Objects', () => ({
  __esModule: true,
  default: vi.fn(async () => ({ deleted: [], errors: [] }))
}));
vi.mock('../../utils/Logger', () => ({
  __esModule: true,
  default: { red: vi.fn() }
}));

import { pendingReclaimsClient, segmentsClient } from '../../db/client';
import Logger from '../../utils/Logger';
import deleteS3Objects from './deleteS3Objects';
import reclaimUnreferencedObjects, {
  retryPendingReclaims
} from './reclaimObjects';

const find = segmentsClient.find as unknown as Mock;
const s3Delete = deleteS3Objects as unknown as Mock;
const pending = pendingReclaimsClient as unknown as { bulk: Mock; list: Mock };

// Mock CouchDB Mango against a `referenced` map (object_id -> how many surviving
// segments reference it). Honours the $in selector and the limit exactly as
// CouchDB would, so we can exercise the page-limit "crowding" path.
const mockReferenced = (referenced: Record<string, number>) => {
  find.mockImplementation(
    async (q: {
      selector: { object_id: { $in: string[] } };
      limit: number;
    }) => {
      const ids = q.selector.object_id.$in;
      const docs: { object_id: string }[] = [];
      for (const id of ids) {
        for (let n = 0; n < (referenced[id] ?? 0); n++) {
          docs.push({ object_id: id });
        }
      }
      return { docs: docs.slice(0, q.limit) };
    }
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  s3Delete.mockResolvedValue({ deleted: [], errors: [] });
});

describe('reclaimUnreferencedObjects', () => {
  it('reclaims every object in one query when none are still referenced', async () => {
    mockReferenced({});
    await reclaimUnreferencedObjects(['b/o1', 'b/o2', 'b/o3']);

    // One $in query for the whole batch (not one per object).
    expect(find).toHaveBeenCalledTimes(1);
    expect(find.mock.calls[0][0].selector.object_id.$in).toEqual([
      'b/o1',
      'b/o2',
      'b/o3'
    ]);
    expect(s3Delete).toHaveBeenCalledTimes(1);
    expect(s3Delete.mock.calls[0][0].sort()).toEqual(['b/o1', 'b/o2', 'b/o3']);
  });

  it('never reclaims an object that a surviving segment still references', async () => {
    // o2 is referenced by another flow's segment; o1 and o3 are not.
    mockReferenced({ 'b/o2': 1 });
    await reclaimUnreferencedObjects(['b/o1', 'b/o2', 'b/o3']);

    expect(s3Delete).toHaveBeenCalledTimes(1);
    const reclaimed = s3Delete.mock.calls[0][0].sort();
    expect(reclaimed).toEqual(['b/o1', 'b/o3']);
    expect(reclaimed).not.toContain('b/o2');
  });

  it('does not reclaim a referenced object even when another object crowds the page limit (no data loss)', async () => {
    // o1 has 5 segments; with limit === batch size (3) it fills the first page
    // entirely, so o2 (1 segment, also referenced) is crowded out of round 1.
    // The shrinking-$in loop must still never reclaim o2.
    mockReferenced({ 'b/o1': 5, 'b/o2': 1 });
    await reclaimUnreferencedObjects(['b/o1', 'b/o2', 'b/o3']);

    expect(s3Delete).toHaveBeenCalledTimes(1);
    const reclaimed = s3Delete.mock.calls[0][0];
    // Only the genuinely unreferenced o3 is reclaimed; o1 and o2 survive.
    expect(reclaimed).toEqual(['b/o3']);
    expect(reclaimed).not.toContain('b/o1');
    expect(reclaimed).not.toContain('b/o2');
    // It took more than one round to resolve the crowded set, but terminated.
    expect(find.mock.calls.length).toBeGreaterThan(1);
  });

  it('does nothing (no query, no delete) for an empty / falsy-only input', async () => {
    await reclaimUnreferencedObjects([]);
    expect(find).not.toHaveBeenCalled();
    expect(s3Delete).not.toHaveBeenCalled();
  });

  it('de-duplicates object_ids before checking', async () => {
    mockReferenced({});
    await reclaimUnreferencedObjects(['b/o1', 'b/o1', 'b/o2']);
    expect(find.mock.calls[0][0].selector.object_id.$in).toEqual([
      'b/o1',
      'b/o2'
    ]);
    expect(s3Delete.mock.calls[0][0].sort()).toEqual(['b/o1', 'b/o2']);
  });
});

describe('objects a store fails to delete', () => {
  const failing = (...ids: string[]) =>
    s3Delete.mockImplementation(async (objectIds: string[]) => ({
      deleted: objectIds.filter((id) => !ids.includes(id)),
      errors: objectIds
        .filter((id) => ids.includes(id))
        .map((object_id) => ({ object_id, message: 'down' }))
    }));
  const row = (id: string) => ({ id, key: id, value: { rev: `1-${id}` } });

  const savedBucket = process.env.S3_BUCKET;
  afterEach(() => {
    if (savedBucket === undefined) delete process.env.S3_BUCKET;
    else process.env.S3_BUCKET = savedBucket;
  });

  beforeEach(() => {
    process.env.S3_BUCKET = 'b';
    vi.clearAllMocks();
    mockReferenced({});
  });

  it('logs one line for objects that fail alike', async () => {
    s3Delete.mockResolvedValue({
      deleted: [],
      errors: ['b/o1', 'b/o2', 'b/o3'].map((object_id) => ({
        object_id,
        message: object_id === 'b/o3' ? 'refused' : 'down'
      }))
    });
    await reclaimUnreferencedObjects(['b/o1', 'b/o2', 'b/o3']);

    expect((Logger.red as Mock).mock.calls.flat()).toEqual([
      'Failed to delete 2 media object(s), first b/o1: down',
      'Failed to delete 1 media object(s), first b/o3: refused'
    ]);
  });

  it('does not keep an id with no key, which can never be deleted', async () => {
    s3Delete.mockResolvedValue({
      deleted: [],
      errors: [{ object_id: 'b/', message: 'malformed' }]
    });
    await reclaimUnreferencedObjects(['b/']);

    expect(pending.bulk).not.toHaveBeenCalled();
  });

  it('keeps only the failed ones to retry', async () => {
    failing('b/2');
    await reclaimUnreferencedObjects(['b/1', 'b/2']);
    expect(pending.bulk).toHaveBeenCalledWith({ docs: [{ _id: 'b/2' }] });
  });

  it('does not keep one the gateway did not allocate', async () => {
    failing('no-slash', 'other/1', '_x/1');
    await reclaimUnreferencedObjects(['no-slash', 'other/1', '_x/1']);
    expect(pending.bulk).not.toHaveBeenCalled();
  });

  it('forgets an object once a retry deletes it', async () => {
    failing('b/2');
    pending.list.mockResolvedValue({ rows: [row('b/1'), row('b/2')] });
    await retryPendingReclaims();
    expect(pending.bulk).toHaveBeenCalledWith({
      docs: [{ _id: 'b/1', _rev: '1-b/1', _deleted: true }]
    });
  });

  it('does not delete an object that is in use again, and forgets it', async () => {
    failing();
    mockReferenced({ 'b/1': 1 });
    pending.list.mockResolvedValue({ rows: [row('b/1')] });
    await retryPendingReclaims();
    expect(s3Delete).not.toHaveBeenCalled();
    expect(pending.bulk).toHaveBeenCalledWith({
      docs: [{ _id: 'b/1', _rev: '1-b/1', _deleted: true }]
    });
  });

  it('stops at a page where every delete fails', async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => row(`b/${i}`));
    failing(...rows.map((r) => r.id));
    pending.list.mockResolvedValue({ rows });
    await retryPendingReclaims();
    expect(pending.list).toHaveBeenCalledTimes(1);
    expect(pending.bulk).not.toHaveBeenCalled();
  });

  it('survives two instances retrying at once', async () => {
    failing();
    pending.list.mockResolvedValue({ rows: [row('b/1')] });
    // The slower one finds the document gone: a per-document conflict.
    pending.bulk
      .mockResolvedValueOnce([{ id: 'b/1' }])
      .mockResolvedValueOnce([{ id: 'b/1', error: 'conflict' }]);
    await Promise.all([retryPendingReclaims(), retryPendingReclaims()]);
    for (const [{ docs }] of pending.bulk.mock.calls) {
      expect(docs).toEqual([{ _id: 'b/1', _rev: '1-b/1', _deleted: true }]);
    }
  });

  it('works through every page', async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => row(`b/${i}`));
    failing();
    pending.list
      .mockResolvedValueOnce({ rows })
      .mockResolvedValueOnce({ rows: rows.slice(1000) });
    await retryPendingReclaims();
    expect(pending.list.mock.calls[1][0].startkey).toBe('b/1000');
    expect(pending.bulk.mock.calls[1][0].docs).toHaveLength(1);
  });
});
