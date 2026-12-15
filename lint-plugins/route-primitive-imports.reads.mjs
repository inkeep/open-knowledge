export const PACKAGES_SCAN_ROOT = 'packages';
export const SOURCE_DIRECTORY = 'src';

export const ROUND_READS = {
  test: './route-primitive-imports.uncached.test.mjs',
  reads:
    'package production sources scanned for route-and-admit consumers and the lint fixture inputs',
  include: [
    `${PACKAGES_SCAN_ROOT}/*/${SOURCE_DIRECTORY}/**/*.{ts,tsx,mts}`,
    'lint-plugins/**',
    'oxlint.config.ts',
    'tsconfig.json',
    'no-comments.config.jsonc',
    'no-comments.tag-globs.generated.json',
    'PRECEDENTS.md',
    'test-support/test-only-source-file.mjs',
  ],
  exclude: [
    `${PACKAGES_SCAN_ROOT}/**/*.{test,test-helper,type-tests}.{ts,tsx,mts}`,
    `${PACKAGES_SCAN_ROOT}/**/*.d.ts`,
  ],
};
