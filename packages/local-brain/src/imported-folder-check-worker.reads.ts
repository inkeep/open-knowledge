export const ROUND_READS = {
  test: './imported-folder-check-worker.test.ts',
  reads:
    'the imported folder check worker the child process starts, the preload that records its module graph, the driver that asks it a question, and the planted entry that imports the full locator module with the server manifest its import resolves',
  include: ['packages/server/package.json'],
  roots: [
    'packages/local-brain/src/imported-folder-check-worker.ts',
    'packages/local-brain/src/imported-folder-check-worker-graph.test-helper.ts',
    'packages/local-brain/src/imported-folder-check-worker-driver.test-helper.ts',
    'packages/local-brain/src/imported-folder-check-worker-planted.test-helper.ts',
  ],
};
