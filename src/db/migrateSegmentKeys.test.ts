import { describe, it, expect, beforeEach, vi } from 'vitest';
import { DocumentScope } from 'nano';
import { Static } from '@sinclair/typebox';
import { DBSegment } from './schemas/segments/Segments';
import migrateSegmentKeys, { MIGRATION_MARKER } from './migrateSegmentKeys';
import { toKey } from '../api/utils/timerange';

const NS = 1_000_000_000n;

const db = {
  get: vi.fn(),
  insert: vi.fn(),
  find: vi.fn(),
  bulk: vi.fn()
};
const run = () =>
  migrateSegmentKeys(db as unknown as DocumentScope<Static<typeof DBSegment>>);

// A segment stored with the old keys: the timerange bounds, brackets ignored.
const legacy = (id: string, timerange: string, start: bigint, end: bigint) => ({
  _id: id,
  _rev: '1-a',
  flow_id: 'flow-1',
  object_id: `obj-${id}`,
  timerange,
  ts_start: toKey(start),
  ts_end: toKey(end)
});

beforeEach(() => {
  vi.clearAllMocks();
  db.get.mockRejectedValue({ statusCode: 404 });
  db.bulk.mockResolvedValue([]);
});

describe('migrateSegmentKeys', () => {
  it('rewrites the keys of segments that are not half-open', async () => {
    db.find.mockResolvedValueOnce({
      docs: [
        legacy('a', '[10:0_12:0]', 10n * NS, 12n * NS),
        legacy('b', '(12:0_14:0)', 12n * NS, 14n * NS),
        // Already correct (an instant migrated by an earlier, interrupted run).
        legacy('c', '[16:0]', 16n * NS, 16n * NS + 1n)
      ],
      bookmark: 'end'
    });

    expect(await run()).toBe(2);
    expect(db.bulk).toHaveBeenCalledWith({
      docs: [
        expect.objectContaining({ _id: 'a', ts_end: toKey(12n * NS + 1n) }),
        expect.objectContaining({ _id: 'b', ts_start: toKey(12n * NS + 1n) })
      ]
    });
  });

  it('selects only segments with an exclusive start, inclusive end or no "_"', async () => {
    db.find.mockResolvedValueOnce({ docs: [], bookmark: 'end' });

    await run();

    const { selector } = db.find.mock.calls[0][0];
    const pattern = new RegExp(selector.timerange.$regex);
    for (const timerange of ['(10:0_12:0)', '[10:0_12:0]', '[12:0]', '12:0']) {
      expect(pattern.test(timerange)).toBe(true);
    }
    expect(pattern.test('[10:0_12:0)')).toBe(false);
  });

  it('pages with the bookmark until a short page', async () => {
    const full = Array.from({ length: 1000 }, (_, i) =>
      legacy(`s${i}`, '[0:0_1:0]', 0n, NS)
    );
    db.find
      .mockResolvedValueOnce({ docs: full, bookmark: 'b1' })
      .mockResolvedValueOnce({ docs: [], bookmark: 'b2' });

    await run();

    expect(db.find).toHaveBeenCalledTimes(2);
    expect(db.find.mock.calls[1][0].bookmark).toBe('b1');
  });

  it('fails without recording completion when a write is rejected', async () => {
    db.find.mockResolvedValueOnce({
      docs: [legacy('a', '[10:0_12:0]', 10n * NS, 12n * NS)],
      bookmark: 'end'
    });
    db.bulk.mockResolvedValue([{ id: 'a', error: 'conflict' }]);

    await expect(run()).rejects.toThrow(/a/);
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('records completion, and does nothing once recorded', async () => {
    db.find.mockResolvedValueOnce({ docs: [], bookmark: 'end' });

    await run();
    expect(db.insert).toHaveBeenCalledWith(
      expect.objectContaining({ _id: MIGRATION_MARKER })
    );

    vi.clearAllMocks();
    db.get.mockResolvedValue({ _id: MIGRATION_MARKER });
    expect(await run()).toBeNull();
    expect(db.find).not.toHaveBeenCalled();
  });
});
