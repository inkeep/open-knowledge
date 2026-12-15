export const ROUND_READS = {
  test: './agent-registry-apply.test.ts',
  reads:
    'the bundled discovery skill folder the skill install copies, and the cli and server package manifests read for their versions',
  include: [
    'packages/server/assets/skills/discovery/**',
    'packages/cli/package.json',
    'packages/server/package.json',
  ],
};
