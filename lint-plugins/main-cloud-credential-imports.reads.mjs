export const MAIN_SOURCE_ROOT = 'packages/desktop/src/main';

export const ROUND_READS = {
  test: './main-cloud-credential-imports.uncached.test.mjs',
  reads:
    "desktop main's production sources, for the names they import from core's cloud-auth, and the lint fixture inputs",
  include: [
    `${MAIN_SOURCE_ROOT}/**/*.{ts,tsx,mts}`,
    'lint-plugins/**',
    'oxlint.config.ts',
    'tsconfig.json',
    'no-comments.config.jsonc',
    'no-comments.tag-globs.generated.json',
    'PRECEDENTS.md',
    'test-support/test-only-source-file.mjs',
  ],
  exclude: [`${MAIN_SOURCE_ROOT}/**/*.{test,test-helper,type-tests}.{ts,tsx,mts}`],
};
