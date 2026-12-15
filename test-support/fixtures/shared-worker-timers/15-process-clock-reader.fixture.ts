import { hrtime } from 'node:process';
import { expect, test, vi } from 'vitest';

test('the next file reads the real process clock', () => {
  expect(process.hrtime).toBe(hrtime);
  expect(vi.isFakeTimers()).toBe(false);
});
