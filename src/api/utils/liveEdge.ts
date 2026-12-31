// In-memory "live edge" for segment lookups. On by default; SEGMENT_LIVE_CACHE=false
// turns it off.
//
// A live capture registers a segment per flow every few hundred ms, and a replay
// reads "the newest N segments" of each flow over and over. Answering that from
// CouchDB means waiting for the index to take in the latest writes (the wait
// grows with the write rate and shrinks with CouchDB's CPU). The gateway keeps
// the newest segments per flow in memory and answers the "newest N, no
// timerange, no page" query from there.
//
// Multiple instances stay correct because each instance follows the segments
// `_changes` feed (see segmentFeed.ts): a segment registered through any instance
// reaches every instance's live edge, and a deleted segment is removed from every
// instance's live edge. An instance also updates its own live edge immediately on
// a registration it handles, so the writer's own readers see no delay. When the
// feed is not connected or has fallen behind, the read bypasses the live edge and
// goes to CouchDB (see feedHealthy in segmentFeed.ts), so answers stay correct
// and only slower.
//
// Rules that keep an entry correct:
// - A flow's entry is created by a normal CouchDB read (prime), never from a
//   write alone, so it is complete or marked incomplete from the start.
// - A prime only sticks if no write (local or from the feed) landed while its
//   read was in flight (version check).
// - Deleting a segment removes it from the flow's entry (dropSegmentById), or a
//   bulk deletion drops the whole entry; the next read primes it again.
// - The entry holds at most CAP segments. It is `complete` only while it holds
//   every segment of the flow, otherwise it can serve a query of at most
//   CAP - 1 segments (one extra row tells whether another page follows).
import { Static } from '@sinclair/typebox';
import { DBSegment } from '../../db/schemas/segments/Segments';
import { writtenEndKey } from './timerange';

type Doc = Static<typeof DBSegment>;

export const CAP = 64;

interface Entry {
  docs: Doc[]; // newest first, by ts_start, unique by _id
  complete: boolean;
  version: number;
}

export const liveEdgeEnabled = (): boolean =>
  process.env.SEGMENT_LIVE_CACHE !== 'false';

// One flow-indexed live edge. The production routes share a single default
// instance (the exported module functions below), but the class can be
// instantiated so two in-process gateway cores can hold separate live edges in a
// test (see segmentFeed.test.ts).
export class LiveEdge {
  private readonly entries = new Map<string, Entry>();
  private readonly versions = new Map<string, number>();

  private versionOf(flowId: string): number {
    return this.versions.get(flowId) ?? 0;
  }

  private bump(flowId: string): number {
    const v = this.versionOf(flowId) + 1;
    this.versions.set(flowId, v);
    return v;
  }

  // The version to hand back to prime, taken BEFORE the CouchDB read.
  liveEdgeVersion(flowId: string): number {
    return this.versionOf(flowId);
  }

  // Add (or replace) just-written segments in the flow's entry.
  recordSegments(flowId: string, docs: Doc[]): void {
    if (!liveEdgeEnabled() || docs.length === 0) return;
    const version = this.bump(flowId);
    const entry = this.entries.get(flowId);
    if (!entry) return; // not primed: the next read primes it from CouchDB
    const byId = new Map(entry.docs.map((d) => [d._id, d]));
    for (const doc of docs) byId.set(doc._id, doc);
    const merged = [...byId.values()].sort((a, b) =>
      a.ts_start < b.ts_start ? 1 : a.ts_start > b.ts_start ? -1 : 0
    );
    if (merged.length > CAP) {
      merged.length = CAP;
      entry.complete = false;
    }
    entry.docs = merged;
    entry.version = version;
  }

  // Remove a single segment (by its document _id) from whichever flow entry
  // holds it. Used by the changes-feed follower for a deleted document, whose
  // tombstone carries no flow_id. Removing one segment keeps the entry's newest
  // ordering correct: the remaining docs are still the newest of what is left,
  // so an incomplete entry with fewer rows simply serves fewer or bypasses.
  dropSegmentById(segmentId: string): void {
    if (!liveEdgeEnabled()) return;
    for (const [flowId, entry] of this.entries) {
      const idx = entry.docs.findIndex((d) => d._id === segmentId);
      if (idx !== -1) {
        entry.docs.splice(idx, 1);
        entry.version = this.bump(flowId);
        return;
      }
    }
  }

  // Store the result of a normal newest-first read of `limit + 1` rows (the extra
  // row is what tells whether more exist) as the flow's entry, if nothing was
  // written since `version` was taken.
  primeLiveEdge(
    flowId: string,
    version: number,
    rows: Doc[],
    asked: number
  ): void {
    if (!liveEdgeEnabled() || version !== this.versionOf(flowId)) return;
    if (asked < CAP) return; // too short a read to know the flow's extent
    this.entries.set(flowId, {
      docs: rows.slice(0, CAP),
      complete: rows.length < asked,
      version
    });
  }

  // Up to `rows` newest segments, or undefined when the entry cannot answer.
  serveLiveEdge(flowId: string, rows: number): Doc[] | undefined {
    if (!liveEdgeEnabled()) return undefined;
    const entry = this.entries.get(flowId);
    if (!entry) return undefined;
    if (!entry.complete && rows > entry.docs.length) return undefined;
    return entry.docs.slice(0, rows);
  }

  // The newest segment's end as written, if the entry has one.
  newestEnd(flowId: string): string | null | undefined {
    if (!liveEdgeEnabled()) return undefined;
    const entry = this.entries.get(flowId);
    if (!entry) return undefined;
    return entry.docs.length ? writtenEndKey(entry.docs[0].timerange) : null;
  }

  invalidateLiveEdge(flowId: string): void {
    this.bump(flowId);
    this.entries.delete(flowId);
  }
}

// The default live edge shared by the production routes.
export const defaultLiveEdge = new LiveEdge();

export const liveEdgeVersion = (flowId: string): number =>
  defaultLiveEdge.liveEdgeVersion(flowId);
export const recordSegments = (flowId: string, docs: Doc[]): void =>
  defaultLiveEdge.recordSegments(flowId, docs);
export const dropSegmentById = (segmentId: string): void =>
  defaultLiveEdge.dropSegmentById(segmentId);
export const primeLiveEdge = (
  flowId: string,
  version: number,
  rows: Doc[],
  asked: number
): void => defaultLiveEdge.primeLiveEdge(flowId, version, rows, asked);
export const serveLiveEdge = (
  flowId: string,
  rows: number
): Doc[] | undefined => defaultLiveEdge.serveLiveEdge(flowId, rows);
export const newestEnd = (flowId: string): string | null | undefined =>
  defaultLiveEdge.newestEnd(flowId);
export const invalidateLiveEdge = (flowId: string): void =>
  defaultLiveEdge.invalidateLiveEdge(flowId);
