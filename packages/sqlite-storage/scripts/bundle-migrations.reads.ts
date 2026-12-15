import { SHIPPED_LOCAL_SEARCH_MIGRATION_INPUTS } from '../shipped-local-search.read-scope.ts';

export const ROUND_READS = {
  test: './bundle-migrations.test.ts',
  reads: 'the shipped local-search and base migration journals and their SQL',
  include: [
    ...SHIPPED_LOCAL_SEARCH_MIGRATION_INPUTS,
    'packages/sqlite-storage/drizzle/meta/_journal.json',
    'packages/sqlite-storage/drizzle/*.sql',
  ],
};
