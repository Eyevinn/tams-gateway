import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';

vi.mock('../../db/client', () => ({
  segmentsClient: { find: vi.fn(), bulk: vi.fn(), view: vi.fn() },
  flowsClient: { get: vi.fn(), destroy: vi.fn() }
}));
vi.mock('../../db/withCouchRetry', () => ({
  __esModule: true,
  // Pass-through: run the op once (the retry logic is tested separately).
  default: (op: () => Promise<unknown>) => op()
}));
vi.mock('./deleteS3Objects', () => ({
  __esModule: true,
  default: vi.fn(async () => ({ deleted: [], errors: [] }))
}));
vi.mock('./notifyWebhooks', () => ({
  __esModule: true,
  default: vi.fn(async () => undefined)
}));
vi.mock('./reclaimSource', () => ({
  __esModule: true,
  default: vi.fn(async () => undefined)
}));

import { segmentsClient, flowsClient } from '../../db/client';
import deleteS3Objects from './deleteS3Objects';
import notifyWebhooks from './notifyWebhooks';
import reclaimSourceIfOrphaned from './reclaimSource';
import performDeletion from './performDeletion';
import { DeletionRequestDoc } from '../../db/schemas/deletion-requests/DeletionRequest';

const segments = segmentsClient as unknown as {
  find: Mock;
  bulk: Mock;
  view: Mock;
};
const flows = flowsClient as unknown as { get: Mock; destroy: Mock };
const s3Delete = deleteS3Objects as unknown as Mock;
const notify = notifyWebhooks as unknown as Mock;
const reclaimSource = reclaimSourceIfOrphaned as unknown as Mock;

const ts = (sec: number) =>
  (BigInt(sec) * 1_000_000_000n).toString().padStart(20, '0');

const seg = (n: number, object_id = `bucket/obj-${n}`) => ({
  _id: `s${n}`,
  _rev: '1',
  object_id,
  ts_start: ts(n),
  ts_end: ts(n + 1)
});

// A find implementation that serves the delete-loop one page per call (deleted
// docs drop out, so we advance through `pages`). The reclaim reference check
// (segmentsClient.view) finds no surviving references.
const scriptPages = (pages: Record<string, unknown>[][]) => {
  let call = 0;
  segments.find.mockImplementation(async () => ({ docs: pages[call++] ?? [] }));
  segments.view.mockResolvedValue({ rows: [] });
};

const flowDoc = (): DeletionRequestDoc => ({
  _id: 'dr-1',
  id: 'dr-1',
  flow_id: 'flow-1',
  timerange_to_delete: '_',
  delete_flow: true,
  status: 'started',
  created: '2026-06-25T00:00:00.000Z',
  updated: '2026-06-25T00:00:00.000Z'
});

beforeEach(() => {
  vi.clearAllMocks();
  segments.bulk.mockResolvedValue([{ ok: true }]);
  flows.get.mockResolvedValue({ _id: 'flow-1', _rev: '1-abc' });
  flows.destroy.mockResolvedValue({ ok: true });
  s3Delete.mockResolvedValue({ deleted: [], errors: [] });
});

describe('performDeletion (per-batch delete + reclaim)', () => {
  it('deletes each batch and reclaims THAT batch before fetching the next', async () => {
    const BATCH = 1000;
    const page = (start: number, count: number) =>
      Array.from({ length: count }, (_, i) => seg(start + i));
    // Two full pages then a short page -> three batches.
    scriptPages([page(0, BATCH), page(BATCH, BATCH), page(2 * BATCH, 5)]);

    const result = await performDeletion(flowDoc());

    expect(result.deleted).toBe(2 * BATCH + 5);
    // One bulk delete per batch.
    expect(segments.bulk).toHaveBeenCalledTimes(3);
    // One reclaim per batch (NOT a single reclaim at the end). This is the
    // orphan-bug fix: each batch's objects are reclaimed with that batch.
    expect(s3Delete).toHaveBeenCalledTimes(3);
    // Each reclaim call handled only its own batch's objects.
    expect(s3Delete.mock.calls[0][0]).toHaveLength(BATCH);
    expect(s3Delete.mock.calls[1][0]).toHaveLength(BATCH);
    expect(s3Delete.mock.calls[2][0]).toHaveLength(5);
    // Within each batch, the segment docs are deleted BEFORE that batch's
    // objects are reclaimed (reclaim must not count the batch's own segments).
    expect(segments.bulk.mock.invocationCallOrder[0]).toBeLessThan(
      s3Delete.mock.invocationCallOrder[0]
    );
  });

  it.each([
    [
      'constrains ts_start for a whole flow, so that an index serves it',
      {},
      { flow_id: 'flow-1', ts_start: { $gt: null } }
    ],
    [
      'leaves a timerange selector alone',
      { timerange_to_delete: '_4:0)' },
      { flow_id: 'flow-1', ts_end: { $lte: ts(4) } }
    ],
    [
      'leaves an object_id selector alone',
      { object_id_filter: 'bucket/obj-1' },
      { flow_id: 'flow-1', object_id: 'bucket/obj-1' }
    ]
  ])('%s', async (_, request, selector) => {
    scriptPages([[]]);

    await performDeletion({ ...flowDoc(), ...request });

    expect(segments.find.mock.calls[0][0].selector).toEqual(selector);
  });

  it('destroys the flow doc and emits flows/deleted only after all batches', async () => {
    scriptPages([[seg(0)]]);

    await performDeletion(flowDoc());

    expect(flows.destroy).toHaveBeenCalledWith('flow-1', '1-abc');
    expect(notify).toHaveBeenCalledWith(
      'flows/deleted',
      { flow_id: 'flow-1' },
      { flowId: 'flow-1' }
    );
    // Flow destroyed after the (only) batch reclaim.
    expect(flows.destroy.mock.invocationCallOrder[0]).toBeGreaterThan(
      s3Delete.mock.invocationCallOrder[0]
    );
  });

  it('leaves no orphaned objects for COMPLETED batches when interrupted mid-run', async () => {
    const BATCH = 1000;
    const page = (start: number, count: number) =>
      Array.from({ length: count }, (_, i) => seg(start + i));
    scriptPages([page(0, BATCH), page(BATCH, BATCH)]);

    // Simulate an interruption: the SECOND batch's reclaim hard-fails (e.g. the
    // pod is torn down / S3 unavailable), which propagates out of performDeletion.
    s3Delete
      .mockResolvedValueOnce({ deleted: [], errors: [] }) // batch 1 reclaim ok
      .mockRejectedValueOnce(new Error('interrupted')); // batch 2 reclaim fails

    await expect(performDeletion(flowDoc())).rejects.toThrow('interrupted');

    // The FIRST (completed) batch already reclaimed its objects before the
    // interruption, so those objects are NOT orphaned. The old code reclaimed
    // only once at the very end, so an interruption orphaned everything.
    expect(s3Delete).toHaveBeenCalledTimes(2);
    expect(s3Delete.mock.calls[0][0]).toHaveLength(BATCH);
    expect(s3Delete.mock.calls[0][0]).toContain('bucket/obj-0');
    // The flow doc is NOT destroyed on an interrupted run, so resume can finish.
    expect(flows.destroy).not.toHaveBeenCalled();
  });

  it('treats an already-deleted flow doc as success (idempotent resume)', async () => {
    scriptPages([[]]); // nothing left to delete on resume
    flows.get.mockRejectedValue({ statusCode: 404 });

    await expect(performDeletion(flowDoc())).resolves.toBeDefined();
    expect(flows.destroy).not.toHaveBeenCalled();
    // Still announces the deletion so subscribers are notified on resume.
    expect(notify).toHaveBeenCalledWith(
      'flows/deleted',
      { flow_id: 'flow-1' },
      { flowId: 'flow-1' }
    );
  });

  it('segment-only delete emits flows/segments_deleted with the deleted span', async () => {
    scriptPages([[seg(0), seg(2)]]);
    const doc: DeletionRequestDoc = {
      ...flowDoc(),
      delete_flow: false,
      timerange_to_delete: '[0:0_4:0)'
    };

    const result = await performDeletion(doc);

    expect(flows.destroy).not.toHaveBeenCalled();
    expect(result.deletedRange).toBe('[0:0_3:0)');
    expect(notify).toHaveBeenCalledWith(
      'flows/segments_deleted',
      { flow_id: 'flow-1', timerange: '[0:0_3:0)' },
      { flowId: 'flow-1' }
    );
  });

  it('compares the exclusive ts_end key with the end of an inclusive-end range', async () => {
    scriptPages([]);

    await performDeletion({
      ...flowDoc(),
      delete_flow: false,
      timerange_to_delete: '[0:0_4:0]'
    });

    const [query] = segments.find.mock.calls[0];
    expect(query.selector.ts_end).toEqual({
      $lte: (4n * 1_000_000_000n + 1n).toString().padStart(20, '0')
    });
  });

  it('segment-only delete with no matches emits no event', async () => {
    scriptPages([[]]);
    const doc: DeletionRequestDoc = {
      ...flowDoc(),
      delete_flow: false,
      timerange_to_delete: '[0:0_4:0)'
    };

    const result = await performDeletion(doc);

    expect(result.deleted).toBe(0);
    expect(segments.bulk).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  it('reclaims the orphaned Source after a flow delete (using the request source_id)', async () => {
    scriptPages([[seg(0)]]);
    const doc: DeletionRequestDoc = { ...flowDoc(), source_id: 'src-1' };

    await performDeletion(doc);

    expect(reclaimSource).toHaveBeenCalledWith('src-1');
    // Source reclaim runs only after the flow doc is destroyed.
    expect(reclaimSource.mock.invocationCallOrder[0]).toBeGreaterThan(
      flows.destroy.mock.invocationCallOrder[0]
    );
  });

  it('does not attempt Source reclaim when the request carries no source_id', async () => {
    scriptPages([[seg(0)]]);

    await performDeletion(flowDoc()); // flowDoc() has no source_id

    expect(reclaimSource).not.toHaveBeenCalled();
  });

  it('does not attempt Source reclaim on a segment-only delete', async () => {
    scriptPages([[seg(0), seg(2)]]);
    const doc: DeletionRequestDoc = {
      ...flowDoc(),
      delete_flow: false,
      source_id: 'src-1',
      timerange_to_delete: '[0:0_4:0)'
    };

    await performDeletion(doc);

    expect(reclaimSource).not.toHaveBeenCalled();
  });

  it('keeps deleting after a short batch until the find is empty', async () => {
    // A server query_limit below BATCH makes every batch short.
    scriptPages([[seg(0), seg(1)], [seg(2), seg(3)], [seg(4)]]);

    const result = await performDeletion(flowDoc());

    expect(result.deleted).toBe(5);
    expect(segments.bulk).toHaveBeenCalledTimes(3);
    expect(flows.destroy.mock.invocationCallOrder[0]).toBeGreaterThan(
      segments.bulk.mock.invocationCallOrder[2]
    );
  });

  it('constrains ts_start on a whole-flow delete so the find uses the flow index', async () => {
    scriptPages([]);

    await performDeletion(flowDoc());

    expect(segments.find.mock.calls[0][0].selector).toEqual({
      flow_id: 'flow-1',
      ts_start: { $gt: null }
    });
  });

  it('retries a rejected segment delete and counts it once', async () => {
    scriptPages([[seg(0), seg(1)], [seg(1)]]);
    segments.bulk
      .mockResolvedValueOnce([
        { id: 's0', ok: true },
        { id: 's1', error: 'conflict' }
      ])
      .mockResolvedValueOnce([{ id: 's1', ok: true }]);

    const result = await performDeletion(flowDoc());

    expect(result).toEqual({ deleted: 2, deletedRange: '[0:0_2:0)' });
    expect(flows.destroy).toHaveBeenCalledTimes(1);
  });

  it('fails, keeping the flow, when every delete keeps being rejected', async () => {
    let finds = 0;
    segments.find.mockImplementation(
      async (q: { selector: { object_id?: unknown } }) => {
        if (q.selector.object_id) return { docs: [seg(0)] };
        // Bounded, so that an unbounded loop fails the test instead of hanging.
        return { docs: ++finds > 20 ? [] : [seg(0)] };
      }
    );
    segments.bulk.mockResolvedValue([
      { id: 's0', error: 'forbidden', reason: 'no' }
    ]);

    await expect(performDeletion(flowDoc())).rejects.toThrow(
      'Failed to delete 1 segment(s), e.g. s0: forbidden (no)'
    );
    expect(segments.bulk).toHaveBeenCalledTimes(5);
    expect(flows.destroy).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });
});
