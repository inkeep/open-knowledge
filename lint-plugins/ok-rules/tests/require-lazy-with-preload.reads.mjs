export const ROUND_READS = {
  test: './require-lazy-with-preload.uncached.test.mjs',
  reads:
    'the production lint configuration, copied rule tree and wrapper, and the diagnostic documentation',
  include: [
    'lint-plugins/**',
    'oxlint.config.ts',
    'tsconfig.json',
    'no-comments.config.jsonc',
    'test-support/test-only-source-file.mjs',
    'packages/app/src/lib/lazy-with-preload.ts',
  ],
  roots: ['oxlint.config.ts', 'lint-plugins/ok-rules/index.mjs'],
};
