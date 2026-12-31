import { DocumentScope } from 'nano';
import { Static } from '@sinclair/typebox';
import { DBSegment } from './schemas/segments/Segments';
import getOrUndefined from './getOrUndefined';
import { segmentKeys } from '../api/utils/timerange';

type SegmentDb = DocumentScope<Static<typeof DBSegment>>;

// Records that the migration has run. A _local document is not replicated, so
// each database records its own run.
export const MIGRATION_MARKER = '_local/migration-segment-keys-half-open';

// Segments whose keys were stored before they were normalised to half-open:
// an exclusive start, an inclusive end, or an instant (no "_"). Keys of every
// other segment ("[a_b)") were already correct.
const NOT_HALF_OPEN = '^\\(|\\]$|^[^_]*$';

const BATCH = 1000;

// Rewrite segment keys stored before segmentKeys normalised them, recomputing
// them from the stored timerange. Returns how many segments were rewritten, or
// null if the migration had already run (see MIGRATION_MARKER). Reads every
// segment once. Safe to rerun: a segment whose keys are already right is not
// written again.
const migrateSegmentKeys = async (db: SegmentDb): Promise<number | null> => {
  if (await getOrUndefined(db, MIGRATION_MARKER)) {
    return null;
  }
  let rewritten = 0;
  let bookmark: string | undefined;
  for (;;) {
    const page = await db.find({
      selector: { timerange: { $regex: NOT_HALF_OPEN } },
      limit: BATCH,
      bookmark
    });
    const docs = page.docs.flatMap((doc) => {
      const { tsStart, tsEnd } = segmentKeys(doc.timerange);
      return doc.ts_start === tsStart && doc.ts_end === tsEnd
        ? []
        : [{ ...doc, ts_start: tsStart, ts_end: tsEnd }];
    });
    if (docs.length > 0) {
      // A rejected write (e.g. a conflict) does not throw, so check each one:
      // failing here leaves the migration unrecorded, and a rerun finishes it.
      const failed = (await db.bulk({ docs })).filter((r) => r.error);
      if (failed.length > 0) {
        throw new Error(
          `Segment key migration failed for ${failed.map((r) => r.id).join(', ')}`
        );
      }
      rewritten += docs.length;
    }
    if (page.docs.length < BATCH) {
      break;
    }
    bookmark = page.bookmark;
  }
  await db.insert({
    _id: MIGRATION_MARKER,
    completed: new Date().toISOString()
  } as unknown as Static<typeof DBSegment>);
  return rewritten;
};

export default migrateSegmentKeys;
