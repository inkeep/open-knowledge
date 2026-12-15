import { PUBLISHED_DOCUMENTS } from './capability-convention.reads.ts';

export const CLOUD_TOOL_CONTRACT = 'packages/server/cloud-tool-contract.json';

export const ROUND_READS = {
  test: './api-patterns.test.ts',
  reads:
    'the two published OpenAPI documents the API pattern rules are checked against, and the Cloud tool contract whose outputs the internal reply field rule reads',
  include: [...PUBLISHED_DOCUMENTS.map(({ path }) => path), CLOUD_TOOL_CONTRACT],
};
