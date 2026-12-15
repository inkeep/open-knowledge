export const ROUND_READS = {
  test: './discovery.test.ts',
  reads:
    'the pre-rename fixture migrations, server version, parse worker, backfill process and its held-read preload',
  include: [
    'packages/sqlite-storage/drizzle-local/search/meta/_journal.json',
    'packages/sqlite-storage/drizzle-local/search/*.sql',
    'packages/server/package.json',
  ],
  roots: [
    'packages/server/src/parse-worker.ts',
    'packages/local-brain/src/held-locator-backfill.test-helper.ts',
    'packages/local-brain/src/held-locator-read.test-helper.ts',
    'packages/local-brain/src/imported-folder-check-worker.ts',
  ],
};
