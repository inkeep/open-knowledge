export const ROUND_READS = {
  test: './local-folder-builtin-skill.test.ts',
  reads:
    'the bundled openknowledge skill folder the test copies into a brain as its built-in skill, the parse worker module the server starts by path with everything it imports, and the server package manifest the server source reads for its version',
  roots: ['packages/server/src/parse-worker.ts'],
  include: ['packages/server/assets/skills/discovery/**', 'packages/server/package.json'],
};
