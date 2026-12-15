import { TEST_ONLY_SOURCE_SUFFIXES } from '../../../test-support/test-only-source-file.mjs';

export const SOURCE_SCAN_ROOTS = ['packages/app/src', 'packages/server/src', 'packages/core/src'];

export const ROUND_READS = {
  test: './normalize-write-sink-gate.uncached.test.ts',
  reads: 'source files under the roots this scanner enumerates as text',
  include: [
    ...SOURCE_SCAN_ROOTS.map((root) => `${root}/**/*.{ts,tsx}`),
    'packages/server/package.json',
  ],
  exclude: SOURCE_SCAN_ROOTS.flatMap((root) =>
    TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `${root}/**/*${suffix}`),
  ),
};
