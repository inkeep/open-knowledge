export const ROUND_READS = {
  test: './worker-server-lifetime-ipc.node.test.ts',
  reads:
    'the lifetime owner it starts and the group leader the owner spawns, with everything they require, and the failing send preload its child loads',
  roots: [
    'packages/app/tests/stress/_helpers/worker-server-lifetime.cjs',
    'packages/app/tests/stress/_helpers/worker-server-group-leader.cjs',
    'packages/app/tests/foundation/worker-lifetime/failing-ipc-send.cjs',
  ],
};
