import { TEST_ONLY_SOURCE_SUFFIXES } from '../../../test-support/test-only-source-file.mjs';

export const SERVER_SCAN_ROOT = 'packages/server/src';
export const SQLITE_PERSISTENCE_SOURCE = 'packages/sqlite-storage/src/persistence/persistence.ts';
export const LOCAL_RUNTIME_SOURCE = 'packages/local-brain/src/runtime.ts';

export const ROUND_READS = {
  test: './paired-write-enforcement.test.ts',
  reads:
    'server production .ts files for paired writes, SQLite persistence and the folder runtime for committed replay, the server package manifest, and the test-only predicate',
  include: [
    `${SERVER_SCAN_ROOT}/**/*.ts`,
    'packages/server/package.json',
    SQLITE_PERSISTENCE_SOURCE,
    LOCAL_RUNTIME_SOURCE,
    'test-support/test-only-source-file.mjs',
  ],
  exclude: [
    `${SERVER_SCAN_ROOT}/**/*.d.ts`,
    ...TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `${SERVER_SCAN_ROOT}/**/*${suffix}`),
  ],
};
