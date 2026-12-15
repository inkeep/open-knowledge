import { expect, test, vi } from 'vitest';

test('a file leaves the system time set on real timers', () => {
  vi.setSystemTime(0);
  expect(vi.isFakeTimers()).toBe(false);
  expect(new Date().getUTCFullYear()).toBe(1970);
});
