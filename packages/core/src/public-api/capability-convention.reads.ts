export const PUBLISHED_DOCUMENTS = [
  { name: 'public', path: 'packages/core/openapi/public-api.v1.json' },
  { name: 'local', path: 'packages/core/openapi/local-api.v1.json' },
] as const;

export const ROUND_READS = {
  test: './capability-convention.test.ts',
  reads: 'the two published OpenAPI documents the capability convention is checked against',
  include: PUBLISHED_DOCUMENTS.map(({ path }) => path),
};
