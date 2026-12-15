export const ROUND_READS = {
  test: './worker-server-lifetime-diagnostics.node.test.ts',
  reads:
    "the lifetime owner and the CLI source entry the test starts and the group leader the owner spawns, with everything they import, and the folder host the started server imports by package name from @inkeep/openknowledge-node-sqlite-host/local-folder, with everything it imports, then what those processes read at run time: the server package manifest the server source reads for its version, and the worker fixtures module the test process reads when it imports the setup failure report's log tail",
  roots: [
    'test-support/test-account-home.test-helper.ts',
    'packages/app/tests/stress/_helpers/worker-server-lifetime.cjs',
    'packages/app/tests/stress/_helpers/worker-server-group-leader.cjs',
    'packages/cli/src/cli.ts',
    'packages/node-sqlite-host/src/local-folder.ts',
  ],
  include: ['packages/app/tests/stress/_helpers/fixtures.ts', 'packages/server/package.json'],
};
