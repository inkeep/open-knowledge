import { TEST_ONLY_SOURCE_SUFFIXES } from '../../../test-support/test-only-source-file.mjs';

export const SOURCE_SCAN_ROOT = 'packages';
const SOURCE_SCAN_ROOTS = [SOURCE_SCAN_ROOT];

export const ROUND_READS = {
  test: './brain-action-authority.uncached.test.ts',
  reads: 'source files under the roots this scanner enumerates as text',
  include: SOURCE_SCAN_ROOTS.map((root) => `${root}/**/*.{ts,tsx,mts,cts}`),
  exclude: SOURCE_SCAN_ROOTS.flatMap((root) =>
    TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `${root}/**/*${suffix}`),
  ),
};
