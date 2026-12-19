export const ROUND_READS = {
  test: './slides-icon-resolution.uncached.test.ts',
  reads: 'The desktop preview launches the Slidev runner with the workspace payload.',
  include: ['packages/server/package.json', 'packages/slidev-toolchain/package.json'],
  roots: [
    'packages/slidev-toolchain/runner/native-preview.mjs',
    'packages/slidev-toolchain/payload.mjs',
  ],
};
