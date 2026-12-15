export const ROUND_READS = {
  test: './shared-worker-timers.uncached.test.ts',
  reads: 'the generated shared project, its timer setups and the fixture files run in it',
  roots: [
    'test-support/fixtures/shared-worker-timers/**',
    'packages/app/tests/foundation/animation-frame.setup.ts',
    'test-support/owner-lifeline.ts',
    'test-support/bun-global-shim.ts',
    'test-support/no-net-connect.ts',
    'test-support/read-declarations.ts',
    'test-support/test-home.ts',
    'test-support/test-home.setup.ts',
    'test-support/shared-worker-timer-entry.setup.ts',
    'test-support/shared-worker-timer-baseline.setup.ts',
  ],
  include: ['package.json', 'tsconfig.json'],
};
