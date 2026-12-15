import { describe, expect, test } from 'vitest';
import { ACCOUNT_SETTINGS_POLL_MS, accountSettingsPollDelayMs } from './cadence.ts';

describe('account settings poll cadence', () => {
  test('polls every five minutes', () => {
    expect(ACCOUNT_SETTINGS_POLL_MS).toBe(300_000);
  });

  test.each([
    [0, 240_000],
    [0.5, 300_000],
    [1, 360_000],
  ])('jitters the delay to 80-120 percent of the interval (random %s)', (random, delay) => {
    expect(accountSettingsPollDelayMs(() => random)).toBeCloseTo(delay, 6);
  });

  test('stays within the jitter window with the default random source', () => {
    for (let index = 0; index < 50; index += 1) {
      const delay = accountSettingsPollDelayMs();
      expect(delay).toBeGreaterThanOrEqual(ACCOUNT_SETTINGS_POLL_MS * 0.8);
      expect(delay).toBeLessThanOrEqual(ACCOUNT_SETTINGS_POLL_MS * 1.2);
    }
  });
});
