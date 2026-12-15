export const ROUND_READS = {
  test: './build-skill-assets.test.ts',
  reads:
    "every bundled skill source under the server's assets/skills, which the build script composes into dist, the build script and the server bundle builder it imports with everything they import, the root, cli and server package manifests, and the test home and read observer preloads each Node child it starts loads",
  roots: [
    'packages/cli/scripts/build-skill-assets.ts',
    'test-support/test-account-home.test-helper.ts',
  ],
  include: [
    'package.json',
    'packages/cli/package.json',
    'packages/server/assets/skills/**',
    'packages/server/package.json',
    'test-support/read-declarations-observer-preload.mjs',
  ],
};
