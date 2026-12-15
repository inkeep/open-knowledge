import { TEST_ONLY_SOURCE_SUFFIXES } from '../../../test-support/test-only-source-file.mjs';

export const PACKAGES_SCAN_ROOT = 'packages';
export const SOURCE_DIRECTORY = 'src';
export const SKIPPED_SCAN_PACKAGES = ['app', 'server'];
const SOURCE_SCAN_ROOTS = [`${PACKAGES_SCAN_ROOT}/*/${SOURCE_DIRECTORY}`];

export const ROUND_READS = {
  test: './brain-retiring-routes.uncached.test.ts',
  reads: 'source files under the roots this scanner enumerates as text',
  include: SOURCE_SCAN_ROOTS.map((root) => `${root}/**/*.{ts,tsx,mts}`),
  exclude: [
    ...SOURCE_SCAN_ROOTS.flatMap((root) =>
      TEST_ONLY_SOURCE_SUFFIXES.map((suffix) => `${root}/**/*${suffix}`),
    ),
    ...SKIPPED_SCAN_PACKAGES.map((pkg) => `${PACKAGES_SCAN_ROOT}/${pkg}/${SOURCE_DIRECTORY}/**`),
  ],
};
