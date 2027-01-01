import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  CAP,
  invalidateLiveEdge,
  liveEdgeVersion,
  newestEnd,
  primeLiveEdge,
  recordSegments,
  serveLiveEdge
} from './liveEdge';

const key = (n: number) => String(n * 1_000_000_000).padStart(20, '0');
const seg = (n: number) =>
  ({
    _id: `f:${key(n)}:o${n}`,
    flow_id: 'f',
    object_id: `o${n}`,
    timerange: `[${n}:0_${n + 1}:0)`,
    ts_start: key(n),
    ts_end: key(n + 1)
  }) as never;
// Newest first, as a reverse_order read returns them.
const newestFirst = (from: number, to: number) => {
  const out: ReturnType<typeof seg>[] = [];
  for (let n = to; n >= from; n--) out.push(seg(n));
  return out;
};

describe('liveEdge', () => {
  beforeEach(() => {
    delete process.env.SEGMENT_LIVE_CACHE;
    invalidateLiveEdge('f');
    invalidateLiveEdge('g');
  });
  afterEach(() => {
    delete process.env.SEGMENT_LIVE_CACHE;
  });

  it('does nothing when SEGMENT_LIVE_CACHE=false', () => {
    process.env.SEGMENT_LIVE_CACHE = 'false';
    primeLiveEdge('f', liveEdgeVersion('f'), newestFirst(1, 3), CAP);
    expect(serveLiveEdge('f', 2)).toBeUndefined();
    expect(newestEnd('f')).toBeUndefined();
  });

  it('is empty for a flow that was never read, and a write alone does not create an entry', () => {
    expect(serveLiveEdge('f', 2)).toBeUndefined();
    recordSegments('f', [seg(5)]);
    expect(serveLiveEdge('f', 2)).toBeUndefined();
  });

  it('serves the newest rows after a prime, and a short flow answers any limit', () => {
    primeLiveEdge('f', liveEdgeVersion('f'), newestFirst(1, 3), CAP);
    expect(serveLiveEdge('f', 2)?.map((d) => d.object_id)).toEqual([
      'o3',
      'o2'
    ]);
    // 3 segments < CAP: the entry holds the whole flow, so asking for more is fine.
    expect(serveLiveEdge('f', 50)).toHaveLength(3);
    expect(newestEnd('f')).toBe(key(4));
  });

  it('reports the newest end as written, not the normalised ts_end key', () => {
    const inclusive = {
      ...(seg(3) as object),
      timerange: '[3:0_4:0]',
      ts_end: '00000000004000000001'
    } as never;
    primeLiveEdge('f', liveEdgeVersion('f'), [inclusive], CAP);
    expect(newestEnd('f')).toBe(key(4));
  });

  it('adds written segments, keeps order, and replaces a re-posted one', () => {
    primeLiveEdge('f', liveEdgeVersion('f'), newestFirst(1, 3), CAP);
    recordSegments('f', [seg(4)]);
    expect(serveLiveEdge('f', 2)?.map((d) => d.object_id)).toEqual([
      'o4',
      'o3'
    ]);
    recordSegments('f', [{ ...(seg(4) as object), sample_count: 9 } as never]);
    expect(serveLiveEdge('f', 5)).toHaveLength(4);
    expect(
      (serveLiveEdge('f', 1)?.[0] as { sample_count?: number }).sample_count
    ).toBe(9);
  });

  it('refuses a prime when a write landed during its read', () => {
    const version = liveEdgeVersion('f');
    recordSegments('f', [seg(9)]); // arrives while the CouchDB read is in flight
    primeLiveEdge('f', version, newestFirst(1, 3), CAP);
    expect(serveLiveEdge('f', 2)).toBeUndefined();
  });

  it('ignores a prime from a read shorter than CAP', () => {
    primeLiveEdge('f', liveEdgeVersion('f'), newestFirst(1, 3), 9);
    expect(serveLiveEdge('f', 2)).toBeUndefined();
  });

  it('caps the entry and then only serves what it can vouch for', () => {
    primeLiveEdge('f', liveEdgeVersion('f'), newestFirst(1, CAP), CAP); // full read: more may exist
    expect(serveLiveEdge('f', CAP)).toHaveLength(CAP);
    recordSegments('f', [seg(CAP + 1)]); // pushes the oldest out
    expect(serveLiveEdge('f', CAP)).toHaveLength(CAP);
    expect(serveLiveEdge('f', CAP + 1)).toBeUndefined();
    expect(serveLiveEdge('f', 3)?.[0].object_id).toBe(`o${CAP + 1}`);
  });

  it('drops the entry on invalidation and keeps flows apart', () => {
    primeLiveEdge('f', liveEdgeVersion('f'), newestFirst(1, 3), CAP);
    primeLiveEdge('g', liveEdgeVersion('g'), newestFirst(1, 2), CAP);
    invalidateLiveEdge('f');
    expect(serveLiveEdge('f', 2)).toBeUndefined();
    expect(serveLiveEdge('g', 2)).toHaveLength(2);
  });
});
