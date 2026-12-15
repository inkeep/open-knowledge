import {
  isTestOnlySourceFile,
  TEST_ONLY_SOURCE_SUFFIXES,
} from '../../../../test-support/test-only-source-file.mjs';
import { CHUNK_RECOVERY_BOUNDARIES } from './chunk-recovery-boundaries.manifest.ts';

export const CHUNK_SCAN_SOURCE_DIR = 'src';

const APP = 'packages/app';
const APP_SOURCE = `${APP}/${CHUNK_SCAN_SOURCE_DIR}`;
const NAMED_TESTS = [
  ...new Set(
    CHUNK_RECOVERY_BOUNDARIES.flatMap(({ testPath }) =>
      testPath === undefined ? [] : [`${APP}/${testPath}`],
    ),
  ),
];

export const ROUND_READS = {
  test: './chunk-recovery-boundary-coverage.test.ts',
  reads:
    'every app source .ts and .tsx file, which it scans for lazy sites and error boundaries, including the source tests the manifest names; the named tests outside the source; and the test-only predicate it filters by',
  include: [
    'test-support/test-only-source-file.mjs',
    `${APP_SOURCE}/**/*.{ts,tsx}`,
    ...NAMED_TESTS.filter((path) => !path.startsWith(`${APP_SOURCE}/`)),
  ],
  exclude: TEST_ONLY_SOURCE_SUFFIXES.filter(
    (suffix) => !isTestOnlySourceFile(suffix, 'vitest'),
  ).map((suffix) => `${APP_SOURCE}/**/*${suffix}`),
};
