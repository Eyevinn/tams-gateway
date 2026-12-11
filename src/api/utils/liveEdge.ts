// In-memory "live edge" for segment lookups. On by default; SEGMENT_LIVE_CACHE=false
// turns it off.
//
// A live capture registers a segment per flow every few hundred ms, and a replay
// reads "the newest N segments" of each flow over and over. Answering that from
// CouchDB means waiting for the index to take in the latest writes (the wait
// grows with the write rate and shrinks with CouchDB's CPU). The gateway already
// sees every segment it stores, so it keeps the newest ones per flow in memory
// and answers the "newest N, no timerange, no page" query from there.
//
// Rules that keep it correct:
// - A flow's entry is created by a normal CouchDB read (prime), never from a
//   write alone, so it is complete or marked incomplete from the start.
// - Every write for the flow goes through recordSegments in this process (the
//   same single-instance assumption as segmentNotifier). A prime only sticks if
//   no write landed while its read was in flight (version check).
// - Deleting segments drops the flow's entry; the next read primes it again.
// - The entry holds at most CAP segments. It is `complete` only while it holds
//   every segment of the flow, otherwise it can serve a query of at most
//   CAP - 1 segments (one extra row tells whether another page follows).
import { Static } from '@sinclair/typebox';
import { DBSegment } from '../../db/schemas/segments/Segments';

type Doc = Static<typeof DBSegment>;

export const CAP = 64;

interface Entry {
  docs: Doc[]; // newest first, by ts_start, unique by _id
  complete: boolean;
  version: number;
}

const entries = new Map<string, Entry>();
const versions = new Map<string, number>();

export const liveEdgeEnabled = (): boolean =>
  process.env.SEGMENT_LIVE_CACHE !== 'false';

const versionOf = (flowId: string): number => versions.get(flowId) ?? 0;
const bump = (flowId: string): number => {
  const v = versionOf(flowId) + 1;
  versions.set(flowId, v);
  return v;
};

// The version to hand back to primeLiveEdge, taken BEFORE the CouchDB read.
export const liveEdgeVersion = (flowId: string): number => versionOf(flowId);

// Add (or replace) just-written segments in the flow's entry.
export const recordSegments = (flowId: string, docs: Doc[]): void => {
  if (!liveEdgeEnabled() || docs.length === 0) return;
  const version = bump(flowId);
  const entry = entries.get(flowId);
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
};

// Store the result of a normal newest-first read of `limit + 1` rows (the extra
// row is what tells whether more exist) as the flow's entry, if nothing was
// written since `version` was taken.
export const primeLiveEdge = (
  flowId: string,
  version: number,
  rows: Doc[],
  asked: number
): void => {
  if (!liveEdgeEnabled() || version !== versionOf(flowId)) return;
  if (asked < CAP) return; // too short a read to know the flow's extent
  entries.set(flowId, {
    docs: rows.slice(0, CAP),
    complete: rows.length < asked,
    version
  });
};

// Up to `rows` newest segments, or undefined when the entry cannot answer.
export const serveLiveEdge = (
  flowId: string,
  rows: number
): Doc[] | undefined => {
  if (!liveEdgeEnabled()) return undefined;
  const entry = entries.get(flowId);
  if (!entry) return undefined;
  if (!entry.complete && rows > entry.docs.length) return undefined;
  return entry.docs.slice(0, rows);
};

// The newest ts_end of the flow, if the entry has one.
export const newestEnd = (flowId: string): string | null | undefined => {
  if (!liveEdgeEnabled()) return undefined;
  const entry = entries.get(flowId);
  if (!entry) return undefined;
  return entry.docs.length ? entry.docs[0].ts_end : null;
};

export const invalidateLiveEdge = (flowId: string): void => {
  bump(flowId);
  entries.delete(flowId);
};
