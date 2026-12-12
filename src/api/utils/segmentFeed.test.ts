import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Static } from '@sinclair/typebox';
import { DBSegment } from '../../db/schemas/segments/Segments';
import { CAP, LiveEdge } from './liveEdge';
import { SegmentNotifier } from './segmentNotifier';
import { InMemoryFeedSource, SegmentChange, SegmentFeed } from './segmentFeed';

type Doc = Static<typeof DBSegment>;

const FLOW = 'flow-1';
const key = (sec: number) => String(sec * 1_000_000_000).padStart(20, '0');
const doc = (startSec: number): Doc => ({
  _id: `${FLOW}:${key(startSec)}:obj-${startSec}`,
  flow_id: FLOW,
  object_id: `obj-${startSec}`,
  timerange: `[${startSec}:0_${startSec + 1}:0)`,
  ts_start: key(startSec),
  ts_end: key(startSec + 1)
});

// A gateway core: the per-instance live edge, notifier and feed follower that
// production wires as module singletons. Two cores in one process let a test
// check that a change made on one is seen on the other through a shared feed.
const makeCore = (feed: InMemoryFeedSource) => {
  const liveEdge = new LiveEdge();
  const notifier = new SegmentNotifier();
  const follower = new SegmentFeed(liveEdge, notifier);
  follower.start(feed);
  return { liveEdge, notifier, follower };
};

// Model "register through instance X": the writer updates its own live edge now,
// and the segments feed later delivers the document to every instance.
const registerThrough = (
  writer: ReturnType<typeof makeCore>,
  feed: InMemoryFeedSource,
  segment: Doc
) => {
  writer.liveEdge.recordSegments(FLOW, [segment]);
  feed.push({ id: segment._id, deleted: false, doc: segment });
};

describe('segmentFeed two instances', () => {
  let feed: InMemoryFeedSource;
  let a: ReturnType<typeof makeCore>;
  let b: ReturnType<typeof makeCore>;

  beforeEach(() => {
    delete process.env.SEGMENT_LIVE_CACHE;
    feed = new InMemoryFeedSource();
    a = makeCore(feed);
    b = makeCore(feed);
    // Both instances primed the flow with the same normal read.
    a.liveEdge.primeLiveEdge(FLOW, a.liveEdge.liveEdgeVersion(FLOW), [], CAP);
    b.liveEdge.primeLiveEdge(FLOW, b.liveEdge.liveEdgeVersion(FLOW), [], CAP);
  });

  afterEach(() => {
    a.follower.stop();
    b.follower.stop();
  });

  it('shows a segment registered through A on a newest-read on B', () => {
    registerThrough(a, feed, doc(1));
    expect(b.liveEdge.serveLiveEdge(FLOW, 1)?.map((d) => d.object_id)).toEqual([
      'obj-1'
    ]);
  });

  it('wakes a long-poll held on B when A registers a segment', async () => {
    const held = b.notifier.hold(FLOW, 1000);
    expect(held).not.toBeNull();
    registerThrough(a, feed, doc(2));
    await expect(held!.done).resolves.toBe('notified');
    expect(b.liveEdge.serveLiveEdge(FLOW, 1)?.map((d) => d.object_id)).toEqual([
      'obj-2'
    ]);
  });

  it("removes a segment from B's live edge when A deletes it", () => {
    registerThrough(a, feed, doc(3));
    registerThrough(a, feed, doc(4));
    expect(b.liveEdge.serveLiveEdge(FLOW, 2)?.map((d) => d.object_id)).toEqual([
      'obj-4',
      'obj-3'
    ]);
    // Delete seg 3 through A: its tombstone carries only the document id.
    feed.push({ id: doc(3)._id, deleted: true });
    expect(b.liveEdge.serveLiveEdge(FLOW, 1)?.map((d) => d.object_id)).toEqual([
      'obj-4'
    ]);
    expect(b.liveEdge.serveLiveEdge(FLOW, 2)?.map((d) => d.object_id)).toEqual([
      'obj-4'
    ]);
  });

  it('ignores a design-document change on the feed', () => {
    const change: SegmentChange = {
      id: '_design/segments-index',
      deleted: false
    };
    feed.push(change);
    expect(b.liveEdge.serveLiveEdge(FLOW, 1)).toEqual([]);
  });
});

describe('segmentFeed health', () => {
  afterEach(() => {
    delete process.env.SEGMENT_LIVE_CACHE;
  });

  it('is healthy before start and while connected, unhealthy when the feed is down', () => {
    const follower = new SegmentFeed(new LiveEdge(), new SegmentNotifier());
    // Not started: behaves as a single process.
    expect(follower.healthy()).toBe(true);

    const down = new InMemoryFeedSource(false);
    follower.start(down);
    expect(follower.healthy()).toBe(false);
    // The feed comes back.
    down.poll();
    expect(follower.healthy()).toBe(true);
    // And falls over again.
    down.fail();
    expect(follower.healthy()).toBe(false);
    follower.stop();
  });
});
