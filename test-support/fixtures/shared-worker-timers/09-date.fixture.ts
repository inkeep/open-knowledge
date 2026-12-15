import { expect, test, vi } from 'vitest';

test('the next file reads the real date and can set the system time again', ({
  onTestFinished,
}) => {
  expect(vi.getMockedSystemTime()).toBeNull();
  expect(new Date().getUTCFullYear()).toBeGreaterThan(1970);
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.setSystemTime(0);
  expect(new Date().getUTCFullYear()).toBe(1970);
});
