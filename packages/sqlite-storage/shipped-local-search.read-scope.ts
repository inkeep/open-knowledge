const within = 'packages/sqlite-storage';
const migrationsFolder = `${within}/drizzle-local/search`;

export const SHIPPED_LOCAL_SEARCH_MIGRATION_INPUTS = [
  `${migrationsFolder}/meta/_journal.json`,
  `${migrationsFolder}/*.sql`,
] as const;

export const READ_SCOPE = {
  within,
  tests: [
    'src/db/brain-names-migration.test.ts',
    'src/db/local-search-migrations.test.ts',
    'src/local-store-inspector.test.ts',
  ],
  reads: 'the shipped local-search migration journal and its SQL',
  include: SHIPPED_LOCAL_SEARCH_MIGRATION_INPUTS,
};
