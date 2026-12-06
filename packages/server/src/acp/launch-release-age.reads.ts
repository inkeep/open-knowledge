export const ROUND_READS = {
  test: './launch-release-age.test.ts',
  reads: 'the suite, fixtures, package metadata and Vitest setup loaded by the catalog replay',
  include: [
    'package.json',
    'packages/server/package.json',
    'packages/server/src/acp/npm-json.test-fixture.json',
    'packages/server/src/acp/registry-release-age.test-fixture.json',
  ],
  roots: [
    'packages/server/src/acp/launch-release-age.network.test.ts',
    'packages/server/src/acp/launch-release-age-replay.test-helper.ts',
    'packages/server/vitest.network.config.ts',
    'packages/server/tests/support/zod-compile.test-helper.ts',
    'packages/core/src/{index,server,brain-discovery}.ts',
    'test-support/{bun-global-shim,no-net-connect,read-declarations,test-home,test-home.setup}.ts',
  ],
};
