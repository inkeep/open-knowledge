export const ROUND_READS = {
  test: './discovery-skill-index.test.ts',
  reads:
    'the discovery bundle installed during setup and refreshed from the cached index, and the server package manifest the server source reads for its version',
  include: ['packages/server/assets/skills/discovery/**', 'packages/server/package.json'],
};
