import { segmentsClient } from './db/client';
import migrateSegmentKeys from './db/migrateSegmentKeys';

// One-off data migrations, run with `pnpm run migrate` against the database
// configured by DB_URL / DB_USERNAME / DB_PASSWORD. Each migration records when
// it has run, so running this again does nothing.
const main = async () => {
  const rewritten = await migrateSegmentKeys(segmentsClient);
  console.log(
    rewritten === null
      ? 'Segment keys: already migrated'
      : `Segment keys: rewrote ${rewritten} segment(s)`
  );
};

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
