import { SHIPPED_LOCAL_SEARCH_MIGRATION_INPUTS } from '../../sqlite-storage/shipped-local-search.read-scope.ts';

export const ROUND_READS = {
  test: './cloud-conversion.test.ts',
  reads: 'the pre-rename fixture migrations and server version',
  include: [...SHIPPED_LOCAL_SEARCH_MIGRATION_INPUTS, 'packages/server/package.json'],
};
