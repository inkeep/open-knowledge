export const ROUND_READS = {
  test: './api-catalog.uncached.test.mjs',
  reads:
    'the two published API documents it regenerates the catalog from, and the committed catalog',
  include: [
    'packages/core/openapi/public-api.v1.json',
    'packages/core/openapi/local-api.v1.json',
    'lint-plugins/ok-rules/**',
  ],
};
