export const ROUND_READS = {
  test: './failed-imports.identity-change.test.ts',
  reads: 'the pre-rename fixture migrations, server version and parse worker',
  include: [
    'packages/sqlite-storage/drizzle-local/search/meta/_journal.json',
    'packages/sqlite-storage/drizzle-local/search/*.sql',
    'packages/server/package.json',
  ],
  roots: ['packages/server/src/parse-worker.ts'],
};
