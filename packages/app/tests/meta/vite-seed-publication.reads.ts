export const ROUND_READS = {
  test: './vite-seed-publication.test.ts',
  reads:
    'the warm-seed race harness, the stress helpers it runs and the owner lifeline it runs under, then what its two warm builds read: the app, core, server, local-brain and node-sqlite-host packages the Vite dev server loads, the test-support modules its child processes load, the lockfile, the project config, the root package.json and the root tsconfig.json, which tsx reads to start the harness',
  include: [
    'packages/app/**',
    'packages/core/**',
    'packages/local-brain/**',
    'packages/node-sqlite-host/**',
    'packages/server/**',
    'test-support/**',
    'pnpm-lock.yaml',
    'package.json',
    'tsconfig.json',
  ],
};
