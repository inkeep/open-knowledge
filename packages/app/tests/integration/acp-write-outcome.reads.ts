export const ROUND_READS = {
  test: './acp-write-outcome.test.ts',
  reads:
    'the bundled openknowledge skill staged for ACP agents, the server package manifest for its version, and the parse worker the server starts by path with its imports',
  roots: ['packages/server/src/parse-worker.ts'],
  include: ['packages/server/assets/skills/discovery/**', 'packages/server/package.json'],
};
