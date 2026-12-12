// Follows the segments `_changes` feed so every gateway instance's live edge and
// long-poll waiters see the segments any instance registers or deletes, not only
// the ones this process handled. This is what makes several instances behind one
// address give the same answers as one (ADR-010).
//
// Each instance primes its resume point with a normal `_changes` read (since=now)
// and then follows the feed continuously, resuming from the last sequence it saw.
// A new segment document updates this instance's live edge and wakes its waiting
// readers; a deleted document removes the segment from this instance's live edge.
// A registration handled by this instance itself still updates its live edge
// immediately (see postSegments), so the writer's own readers see no delay; the
// feed later delivers the same document, which merges idempotently.
//
// When the feed is not connected or has fallen behind, feedHealthy() is false and
// the read path bypasses the live edge and goes to CouchDB (see listSegments), so
// answers stay correct and only slower. The follower reconnects with backoff on
// error, and stops cleanly on shutdown so no dangling handle keeps the process
// (or a test runner) alive.

import { DocumentScope, DatabaseChangesResultItem } from 'nano';
import { Static } from '@sinclair/typebox';
import { DBSegment } from '../../db/schemas/segments/Segments';
import { segmentsClient } from '../../db/client';
import { LiveEdge, defaultLiveEdge } from './liveEdge';
import { SegmentNotifier, defaultNotifier } from './segmentNotifier';
import Logger from '../../utils/Logger';

type Doc = Static<typeof DBSegment>;

// A change row from the segments `_changes` feed read with include_docs=true.
// nano's DatabaseChangesResultItem does not type the document body, which is
// present for a live document and absent (a tombstone) for a deleted one.
type ChangeRow = DatabaseChangesResultItem & { doc?: Doc };

// One change the follower acts on: a segment document was written (doc present)
// or deleted (deleted=true, no usable body, so only the document id is given).
export interface SegmentChange {
  id: string;
  deleted: boolean;
  doc?: Doc;
}

// Where a follower gets its changes from. The CouchDB-backed source follows the
// real `_changes` feed; an in-memory source lets two in-process gateway cores
// share one feed in a test. start()/stop() own any connection or timer; the on*
// methods register listeners (a source may have several, one per follower).
export interface FeedSource {
  start(): void;
  stop(): void;
  onChange(listener: (change: SegmentChange) => void): void;
  onError(listener: (err: unknown) => void): void;
  // Fired on every successful contact with the feed; the follower treats this as
  // "connected and caught up".
  onPoll(listener: () => void): void;
}

// A design document change on the segments database (the Mango indexes). It
// carries no segment and must not reach the live edge.
const isDesignDoc = (id: string): boolean => id.startsWith('_design/');

// The follower: wires a FeedSource to a live edge and a notifier. The production
// routes use the default follower (startSegmentFeed below); the class is
// instantiable so a test can run two cores, each with its own live edge and
// notifier, against one shared feed.
export class SegmentFeed {
  private source?: FeedSource;
  private started = false;
  private connected = false;

  constructor(
    private readonly liveEdge: LiveEdge,
    private readonly notifier: SegmentNotifier
  ) {}

  start(source: FeedSource): void {
    if (this.started) return;
    this.started = true;
    this.connected = false;
    this.source = source;
    source.onChange((change) => this.apply(change));
    source.onPoll(() => {
      this.connected = true;
    });
    source.onError(() => {
      this.connected = false;
    });
    source.start();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.connected = false;
    this.source?.stop();
    this.source = undefined;
  }

  // Healthy means the live edge can be trusted for cross-instance correctness. A
  // follower that was never started behaves as before (single process); once
  // started, it is healthy only while the feed is connected and caught up.
  healthy(): boolean {
    return this.started ? this.connected : true;
  }

  private apply(change: SegmentChange): void {
    if (isDesignDoc(change.id)) return;
    if (change.deleted) {
      // A tombstone has no flow_id; drop the segment wherever the live edge
      // holds it.
      this.liveEdge.dropSegmentById(change.id);
      return;
    }
    const doc = change.doc;
    if (!doc || typeof doc.flow_id !== 'string') return;
    this.liveEdge.recordSegments(doc.flow_id, [doc]);
    this.notifier.notifySegments(doc.flow_id);
  }
}

// Number of change rows to request per feed call.
const FEED_BATCH_SIZE = Number(process.env.SEGMENT_FEED_BATCH_SIZE) || 100;

// How long a follow longpoll waits for changes before returning (ms). A healthy
// idle feed returns roughly this often.
const FEED_TIMEOUT_MS = Number(process.env.SEGMENT_FEED_TIMEOUT_MS) || 60000;

// First reconnect delay after an unexpected feed end; doubles up to the cap.
const FEED_RECONNECT_MIN_MS =
  Number(process.env.SEGMENT_FEED_RECONNECT_MIN_MS) || 1000;
const FEED_RECONNECT_MAX_MS =
  Number(process.env.SEGMENT_FEED_RECONNECT_MAX_MS) || 60000;

// FeedSource backed by nano's changes-feed follower on the segments database.
export class CouchFeedSource implements FeedSource {
  private readonly changeListeners: ((change: SegmentChange) => void)[] = [];
  private readonly errorListeners: ((err: unknown) => void)[] = [];
  private readonly pollListeners: (() => void)[] = [];
  private stopped = false;
  private since: string | number = 'now';
  private reconnectDelay = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;

  constructor(private readonly db: DocumentScope<Doc>) {}

  onChange(listener: (change: SegmentChange) => void): void {
    this.changeListeners.push(listener);
  }
  onError(listener: (err: unknown) => void): void {
    this.errorListeners.push(listener);
  }
  onPoll(listener: () => void): void {
    this.pollListeners.push(listener);
  }

  private emitChange(change: SegmentChange): void {
    for (const l of this.changeListeners) l(change);
  }
  private emitError(err: unknown): void {
    for (const l of this.errorListeners) l(err);
  }
  private emitPoll(): void {
    for (const l of this.pollListeners) l();
  }

  start(): void {
    this.stopped = false;
    void this.connect();
  }

  // Prime the resume point with a normal read (returns immediately with the
  // current last_seq), then follow continuously from there.
  private async connect(): Promise<void> {
    try {
      const info = await this.db.changes({ since: this.since });
      if (this.stopped) return;
      this.since = info.last_seq;
      this.reconnectDelay = 0;
      this.emitPoll();
    } catch (err) {
      if (this.stopped) return;
      this.emitError(err);
      this.scheduleReconnect();
      return;
    }
    this.follow();
  }

  private follow(): void {
    if (this.stopped) return;
    this.db.changesReader
      .start({
        since: this.since,
        includeDocs: true,
        batchSize: FEED_BATCH_SIZE,
        timeout: FEED_TIMEOUT_MS
      })
      .on('change', (row: ChangeRow) => {
        if (row.seq !== undefined) this.since = row.seq;
        this.emitChange({
          id: row.id,
          deleted: Boolean(row.deleted),
          doc: row.deleted ? undefined : row.doc
        });
      })
      .on('seq', (seq: string | number) => {
        this.since = seq;
        this.reconnectDelay = 0;
        this.emitPoll();
      })
      .on('error', (err: unknown) => {
        // nano retries transient errors itself (with its own backoff); treat the
        // feed as not caught up until the next successful poll.
        this.emitError(err);
      })
      .on('end', () => {
        // nano stops the reader on a fatal error (e.g. bad credentials) or after
        // stop(). If we did not ask to stop, reconnect with backoff.
        if (!this.stopped) {
          this.emitError(new Error('segments changes feed ended'));
          this.scheduleReconnect();
        }
      });
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectDelay = this.reconnectDelay
      ? Math.min(FEED_RECONNECT_MAX_MS, this.reconnectDelay * 2)
      : FEED_RECONNECT_MIN_MS;
    Logger.red(
      `Segment feed: reconnecting in ${this.reconnectDelay}ms after a feed error`
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, this.reconnectDelay);
    this.reconnectTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.db.changesReader.stop();
  }
}

// In-memory FeedSource for tests: changes pushed to it are delivered to every
// follower that subscribed, so two cores can share one feed. No timers or
// connections, so nothing to leak.
export class InMemoryFeedSource implements FeedSource {
  private readonly changeListeners: ((change: SegmentChange) => void)[] = [];
  private readonly errorListeners: ((err: unknown) => void)[] = [];
  private readonly pollListeners: (() => void)[] = [];
  private available: boolean;

  // available=false models a feed that is not connected: start() reports an
  // error instead of a poll, so a follower on it stays unhealthy.
  constructor(available = true) {
    this.available = available;
  }

  onChange(listener: (change: SegmentChange) => void): void {
    this.changeListeners.push(listener);
  }
  onError(listener: (err: unknown) => void): void {
    this.errorListeners.push(listener);
  }
  onPoll(listener: () => void): void {
    this.pollListeners.push(listener);
  }

  start(): void {
    if (this.available) {
      for (const l of this.pollListeners) l();
    } else {
      for (const l of this.errorListeners) l(new Error('feed unavailable'));
    }
  }

  stop(): void {
    /* nothing to release */
  }

  // Test helper: deliver a change to every follower.
  push(change: SegmentChange): void {
    for (const l of this.changeListeners) l(change);
  }

  // Test helper: report a feed error to every follower.
  fail(err: unknown = new Error('feed error')): void {
    this.available = false;
    for (const l of this.errorListeners) l(err);
  }

  // Test helper: report a successful poll (feed caught up again).
  poll(): void {
    this.available = true;
    for (const l of this.pollListeners) l();
  }
}

// The default follower shared by the production routes.
export const defaultSegmentFeed = new SegmentFeed(
  defaultLiveEdge,
  defaultNotifier
);

// Whether the default live edge can be trusted for the hot read path: the live
// cache is enabled and the feed is connected and caught up. When false the read
// path reads CouchDB.
export const feedHealthy = (): boolean =>
  process.env.SEGMENT_LIVE_CACHE !== 'false' && defaultSegmentFeed.healthy();

// Start following the segments changes feed. Idempotent. A test may inject a
// FeedSource; production follows CouchDB. Does nothing when the live cache is
// off, since the live edge is then never consulted.
export const startSegmentFeed = (source?: FeedSource): void => {
  if (process.env.SEGMENT_LIVE_CACHE === 'false') return;
  defaultSegmentFeed.start(source ?? new CouchFeedSource(segmentsClient));
  Logger.black('Segment feed: following the segments changes feed');
};

// Stop the follower so the process can exit cleanly.
export const stopSegmentFeed = (): void => {
  defaultSegmentFeed.stop();
};
