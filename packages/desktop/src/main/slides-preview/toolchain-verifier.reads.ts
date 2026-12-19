export const ROUND_READS = {
  test: './toolchain-verifier.uncached.test.ts',
  reads: 'Runs the Slidev toolchain verifier against workspace and lockfile-shaped fixtures.',
  include: [
    'package.json',
    'packages/slidev-toolchain/package.json',
    'packages/slidev-toolchain/plugin/package-lock.json',
  ],
  roots: ['packages/slidev-toolchain/runner/verify.mjs', 'packages/slidev-toolchain/payload.mjs'],
};
