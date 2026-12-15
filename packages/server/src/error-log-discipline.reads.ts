import { TEST_ONLY_SOURCE_SUFFIXES } from '../../../test-support/test-only-source-file.mjs';

export const REQUIRED_SCAN_ROOTS = [
  'packages/server/src',
  'packages/cli/src',
  'packages/desktop/src/main',
];
export const DAEMON_SCAN_ROOT = 'packages/daemon/src';
const SCAN_ROOTS = [...REQUIRED_SCAN_ROOTS, DAEMON_SCAN_ROOT];

export const ROUND_READS = {
  test: './error-log-discipline.uncached.test.ts',
  reads: 'production TypeScript source files inspected for structured error logging',
  include: SCAN_ROOTS.map((root) => `${root}/**/*.ts`),
  exclude: SCAN_ROOTS.flatMap((root) =>
    TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `${root}/**/*${suffix}`),
  ),
};
