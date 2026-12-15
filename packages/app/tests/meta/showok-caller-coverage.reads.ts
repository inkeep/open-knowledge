import { TEST_ONLY_SOURCE_SUFFIXES } from '../../../../test-support/test-only-source-file.mjs';

export const SERVER_SCAN_ROOT = 'packages/server/src';
export const CLI_SCAN_ROOT = 'packages/cli/src';
const SCAN_ROOTS = [SERVER_SCAN_ROOT, CLI_SCAN_ROOT];

export const ROUND_READS = {
  test: './showok-caller-coverage.uncached.test.ts',
  reads: 'every server and CLI production TypeScript source file inspected for showOk callers',
  include: SCAN_ROOTS.map((root) => `${root}/**/*.ts`),
  exclude: SCAN_ROOTS.flatMap((root) =>
    TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `${root}/**/*${suffix}`),
  ),
};
