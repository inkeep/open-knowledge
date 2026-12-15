import { expect, test } from 'vitest';
import { waitForHeadBatchIdle } from './head-batch-idle.ts';

test('a server with no git batch in progress is idle at once', async () => {
  expect(await waitForHeadBatchIdle({ isBatchInProgress: () => false }, 0)).toBe(true);
});

test('a stop waits for a branch switch to finish', async () => {
  let checks = 0;
  const state = { isBatchInProgress: () => ++checks < 4 };
  expect(await waitForHeadBatchIdle(state, 5_000, { pollMs: 1 })).toBe(true);
  expect(checks).toBe(4);
});

test('a batch that outlasts the budget is reported, so the caller decides', async () => {
  let clock = 0;
  const result = await waitForHeadBatchIdle({ isBatchInProgress: () => true }, 50, {
    pollMs: 1,
    now: () => {
      clock += 10;
      return clock;
    },
  });
  expect(result).toBe(false);
});
