import { TEST_ONLY_SOURCE_SUFFIXES } from '../../../../test-support/test-only-source-file.mjs';

export const SOURCE_SCAN_ROOT = 'packages/desktop/src/main';
const SOURCE_SCAN_ROOTS = [SOURCE_SCAN_ROOT];

export const ROUND_READS = {
  test: './ipc-log-coverage.uncached.test.ts',
  reads: 'source files under the roots this scanner enumerates as text',
  include: [...SOURCE_SCAN_ROOTS.map((root) => `${root}/**/*.ts`), 'packages/desktop/package.json'],
  exclude: SOURCE_SCAN_ROOTS.flatMap((root) =>
    TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `${root}/**/*${suffix}`),
  ),
};
