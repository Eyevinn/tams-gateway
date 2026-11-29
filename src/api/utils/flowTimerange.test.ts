import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';

vi.mock('../../db/client', () => ({
  segmentsClient: { find: vi.fn() },
  SEGMENTS_INDEX: { ddoc: 'segments-index', name: 'flow-ts-start' }
}));

import { segmentsClient } from '../../db/client';
import { flowTimerange } from './flowTimerange';
import { segmentKeys, toKey } from './timerange';

const segments = segmentsClient as unknown as { find: Mock };

// Stub the first-overlapping then last-overlapping segment lookups.
const stub = (first?: string, last?: string): void => {
  for (const timerange of [first, last]) {
    const docs = timerange
      ? [
          {
            timerange,
            ts_start: segmentKeys(timerange).tsStart,
            ts_end: segmentKeys(timerange).tsEnd
          }
        ]
      : [];
    segments.find.mockResolvedValueOnce({ docs });
  }
};

const selectors = () => segments.find.mock.calls.map(([q]) => q.selector);
const sec = (s: number) => toKey(BigInt(s) * 1_000_000_000n);

beforeEach(() => {
  vi.clearAllMocks();
});

describe('flowTimerange', () => {
  it('spans the first and last segments, keeping their bound inclusivity', async () => {
    stub('(10:0_12:0)', '[20:0_22:0]');

    expect(await flowTimerange('flow-1')).toBe('(10:0_22:0]');
    expect(selectors()).toEqual([{ flow_id: 'flow-1' }, { flow_id: 'flow-1' }]);
  });

  it('is empty when the flow has no segments', async () => {
    stub();

    expect(await flowTimerange('flow-1')).toBe('()');
  });

  it('limits to the segments overlapping a timerange', async () => {
    stub('[10:0_12:0)', '[12:0_14:0)');

    expect(await flowTimerange('flow-1', '[11:0_13:0]')).toBe('[10:0_14:0)');
    expect(selectors()).toEqual([
      { flow_id: 'flow-1', ts_end: { $gt: sec(11) } },
      { flow_id: 'flow-1', ts_start: { $lte: sec(13) } }
    ]);
  });

  it('respects segment bound inclusivity at the window edges', async () => {
    stub('[10:0_12:0]', '[10:0_12:0]');
    expect(await flowTimerange('flow-1', '[12:0_13:0)')).toBe('[10:0_12:0]');

    stub('(10:0_12:0)', '(10:0_12:0)');
    expect(await flowTimerange('flow-1', '[9:0_10:0]')).toBe('()');
  });

  it('is empty when no segment overlaps the timerange', async () => {
    // The first segment ending after 15:0 starts after 18:0.
    stub('[20:0_22:0)', '[12:0_14:0)');

    expect(await flowTimerange('flow-1', '[15:0_18:0)')).toBe('()');
  });

  it.each(['()', '[15:0_15:0)'])(
    'is empty for the empty timerange %s without a lookup',
    async (timerange) => {
      expect(await flowTimerange('flow-1', timerange)).toBe('()');
      expect(segments.find).not.toHaveBeenCalled();
    }
  );

  it('rejects an unparseable timerange with 400', async () => {
    await expect(flowTimerange('flow-1', 'nope')).rejects.toMatchObject({
      statusCode: 400
    });
  });
});
