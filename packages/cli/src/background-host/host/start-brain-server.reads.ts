export const ROUND_READS = {
  test: './start-brain-server.test.ts',
  reads:
    'the CLI host and its folder start and lookup implementations, plus the CLI and server version manifests',
  include: [
    'packages/cli/src/background-host/host/run-host.ts',
    'packages/cli/src/background-host/children/brain-server-operation.ts',
    'packages/cli/src/background-host/children/supervisor.ts',
    'packages/cli/package.json',
    'packages/server/package.json',
  ],
};
