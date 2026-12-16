export const ROUND_READS = {
  test: './managed-runtime.uncached.test.ts',
  reads:
    'the workspace Node version pin and the lockfile Node runtime digests compared against runtime-pins.ts',
  include: ['.node-version', 'pnpm-lock.yaml'],
};
