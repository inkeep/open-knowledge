export const OPEN_PATH_SCAN_ROOT = 'packages/desktop/src';
export const ROUND_READS = {
  test: './shell-open-path-sanctioned-sites.test.ts',
  reads:
    'every desktop source .ts and .tsx file other than unit tests, which it scans for openPath call sites, and the test-only predicate it filters by',
  include: [`${OPEN_PATH_SCAN_ROOT}/**/*.{ts,tsx}`, 'test-support/test-only-source-file.mjs'],
  exclude: [`${OPEN_PATH_SCAN_ROOT}/**/*.test.{ts,tsx}`],
};
