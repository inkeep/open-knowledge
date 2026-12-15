export const PACKAGES_SCAN_ROOT = 'packages';
export const SOURCE_DIRECTORY = 'src';

export const ROUND_READS = {
  test: './renderer-capture-scrub-coverage.uncached.test.ts',
  reads: 'every package source tree scanned for renderer capture sinks and each package manifest',
  include: [
    `${PACKAGES_SCAN_ROOT}/*/${SOURCE_DIRECTORY}/**/*.{ts,tsx}`,
    `${PACKAGES_SCAN_ROOT}/*/package.json`,
  ],
  exclude: [
    '**/*.test.ts',
    '**/*.test.tsx',
    '**/*.test-helper.ts',
    '**/*.test-helper.tsx',
    '**/*.e2e.ts',
    '**/*.e2e.tsx',
  ],
};
