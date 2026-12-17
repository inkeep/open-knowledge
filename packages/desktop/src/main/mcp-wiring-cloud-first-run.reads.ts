export const ROUND_READS = {
  test: './mcp-wiring-cloud-first-run.test.ts',
  reads: 'the discovery bundle installed by Finish setup and the CLI and server manifests',
  include: [
    'packages/server/assets/skills/discovery/**',
    'packages/cli/package.json',
    'packages/server/package.json',
  ],
};
