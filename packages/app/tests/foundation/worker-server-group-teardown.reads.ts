export const ROUND_READS = {
  test: './worker-server-group-teardown.node.test.ts',
  reads:
    'the lifetime owner, the group leader it spawns and their closure, and the signal-record preload both load',
  roots: [
    'packages/app/tests/stress/_helpers/worker-server-lifetime.cjs',
    'packages/app/tests/stress/_helpers/worker-server-group-leader.cjs',
    'packages/app/tests/foundation/worker-lifetime/signal-record.cjs',
  ],
};
