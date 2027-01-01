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
  segmentsClient: { view: vi.fn() },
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

const view = segmentsClient.view as unknown as Mock;
const s3Delete = deleteS3Objects as unknown as Mock;
const pending = pendingReclaimsClient as unknown as { bulk: Mock; list: Mock };

type ViewParams = { keys: unknown[]; reduce: boolean; limit: number };

// A 400 from CouchDB, as nano reports it.
const limitError = (reason: string) =>
  Object.assign(new Error(reason), {
    statusCode: 400,
    error: 'query_parse_error',
    reason
  });

// Mock the object-id index, queried as a view, against a `referenced` map
// (object_id -> how many surviving segments reference it). As in CouchDB, the
// index keys are one-element arrays, so any other key shape matches nothing,
// rows come back in the order of the requested keys, and `limit` cuts them off.
// A `limit` above the server's `queryLimit` is refused.
const mockReferenced = (
  referenced: Record<string, number>,
  queryLimit = Infinity
) => {
  view.mockImplementation(
    async (_ddoc: string, _name: string, q: ViewParams) => {
      if (q.limit > queryLimit) {
        throw limitError(`Limit is too large, must not exceed ${queryLimit}`);
      }
      const rows: { id: string; key: string[]; value: null }[] = [];
      for (const key of q.keys) {
        if (!Array.isArray(key) || key.length !== 1) continue;
        for (let n = 0; n < (referenced[key[0]] ?? 0); n++) {
          rows.push({ id: `${key[0]}#${n}`, key, value: null });
        }
      }
      return { total_rows: 0, offset: 0, rows: rows.slice(0, q.limit) };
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

    // One lookup for the whole batch (not one per object), on the object_id
    // index. Reading rows rather than the index's reduce needs reduce: false.
    expect(view).toHaveBeenCalledTimes(1);
    const [ddoc, name, params] = view.mock.calls[0];
    expect([ddoc, name]).toEqual(['segments-object-index', 'object-id']);
    expect(params.keys).toEqual([['b/o1'], ['b/o2'], ['b/o3']]);
    expect(params.reduce).toBe(false);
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

  it('keeps an object referenced by segments of several flows', async () => {
    mockReferenced({ 'b/o1': 3 });
    await reclaimUnreferencedObjects(['b/o1', 'b/o2']);

    expect(s3Delete.mock.calls[0][0]).toEqual(['b/o2']);
  });

  it('does not reclaim a referenced object when another object crowds it out of a full response', async () => {
    // o1's segments fill the response, so o2 (also referenced) is cut off.
    mockReferenced({ 'b/o1': 10_000, 'b/o2': 1 });
    await reclaimUnreferencedObjects(['b/o1', 'b/o2', 'b/o3']);

    expect(view).toHaveBeenCalledTimes(2);
    expect(view.mock.calls[1][2].keys).toEqual([['b/o2'], ['b/o3']]);
    expect(s3Delete).toHaveBeenCalledTimes(1);
    expect(s3Delete.mock.calls[0][0]).toEqual(['b/o3']);
  });

  it('resolves more objects than fit in one lookup', async () => {
    const ids = Array.from({ length: 2500 }, (_, i) => `b/o${i}`);
    const live = ids.filter((_, i) => i % 7 === 0);
    mockReferenced(Object.fromEntries(live.map((id) => [id, 1])));
    await reclaimUnreferencedObjects(ids);

    expect(view).toHaveBeenCalledTimes(3);
    expect(s3Delete.mock.calls[0][0]).toEqual(
      ids.filter((_, i) => i % 7 !== 0)
    );
  });

  it('asks again within a lower server query_limit, and keeps to it', async () => {
    const ids = Array.from({ length: 2500 }, (_, i) => `b/o${i}`);
    mockReferenced({ 'b/o0': 1 }, 5000);
    await reclaimUnreferencedObjects(ids);

    expect(view.mock.calls.map((call) => call[2].limit)).toEqual([
      10_000, 5000, 5000, 5000
    ]);
    expect(s3Delete.mock.calls[0][0]).toEqual(ids.slice(1));
  });

  it('judges a response complete by the limit it sent, not the one it first asked for', async () => {
    // o1's segments fill the 5 rows the server allows, so o2 is cut off.
    mockReferenced({ 'b/o1': 5, 'b/o2': 1 }, 5);
    await reclaimUnreferencedObjects(['b/o1', 'b/o2', 'b/o3']);

    expect(s3Delete).toHaveBeenCalledTimes(1);
    expect(s3Delete.mock.calls[0][0]).toEqual(['b/o3']);
  });

  it.each([
    ['fails for another reason', 'Invalid value for integer'],
    ['names no lower limit', 'Limit is too large, must not exceed 10000'],
    ['names a limit of zero', 'Limit is too large, must not exceed 0']
  ])('reclaims nothing when the lookup %s', async (_, reason) => {
    view.mockRejectedValue(limitError(reason));
    await expect(reclaimUnreferencedObjects(['b/o1'])).rejects.toThrow(reason);

    expect(view).toHaveBeenCalledTimes(1);
    expect(s3Delete).not.toHaveBeenCalled();
  });

  it('ignores a row for an equivalent but different object_id', async () => {
    // CouchDB collation treats composed and decomposed characters as equal.
    view.mockResolvedValue({
      rows: [{ id: 's1', key: ['b/caf\u00e9'], value: null }]
    });
    await reclaimUnreferencedObjects(['b/cafe\u0301']);

    expect(view).toHaveBeenCalledTimes(1);
    expect(s3Delete.mock.calls[0][0]).toEqual(['b/cafe\u0301']);
  });

  it('throws instead of looping when a full response rules nothing out', async () => {
    view.mockResolvedValue({
      rows: Array.from({ length: 10_000 }, (_, i) => ({
        id: `s${i}`,
        key: ['b/caf\u00e9'],
        value: null
      }))
    });
    await expect(reclaimUnreferencedObjects(['b/cafe\u0301'])).rejects.toThrow(
      'no progress'
    );
    expect(s3Delete).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty body', ''],
    ['no rows', { error: 'timeout' }]
  ])('reclaims nothing when the lookup returns %s', async (_, response) => {
    view.mockResolvedValue(response);
    await expect(reclaimUnreferencedObjects(['b/o1'])).rejects.toThrow(
      'Malformed response'
    );
    expect(s3Delete).not.toHaveBeenCalled();
  });

  it('does nothing (no query, no delete) for an empty / falsy-only input', async () => {
    await reclaimUnreferencedObjects([]);
    expect(view).not.toHaveBeenCalled();
    expect(s3Delete).not.toHaveBeenCalled();
  });

  it('de-duplicates object_ids before checking', async () => {
    mockReferenced({});
    await reclaimUnreferencedObjects(['b/o1', 'b/o1', 'b/o2']);
    expect(view.mock.calls[0][2].keys).toEqual([['b/o1'], ['b/o2']]);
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
