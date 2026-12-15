import { expect, test } from 'vitest';
import { SUBSCRIPTION_QUICK_RETRIES, subscriptionRetryDelayMs } from './collaboration-reconnect.ts';

test('quick retries double from 250 ms up to 5 s, then wait 30 s', () => {
  const delays = Array.from({ length: SUBSCRIPTION_QUICK_RETRIES + 2 }, (_, attempt) =>
    subscriptionRetryDelayMs(attempt, 1),
  );
  expect(delays).toEqual([
    250, 500, 1_000, 2_000, 4_000, 5_000, 5_000, 5_000, 5_000, 5_000, 30_000, 30_000,
  ]);
});

test('jitter keeps each delay between half and all of its step', () => {
  expect(subscriptionRetryDelayMs(0, 0)).toBe(125);
  expect(subscriptionRetryDelayMs(0, 0.5)).toBe(187.5);
  expect(subscriptionRetryDelayMs(SUBSCRIPTION_QUICK_RETRIES, 0)).toBe(15_000);
});
