import { expect, test, vi } from 'vitest';

test('the next file reads the real date and performance clock', () => {
  expect(vi.getMockedSystemTime()).toBeNull();
  expect(new Date().getUTCFullYear()).toBeGreaterThan(1970);
  expect(performance.now()).toBeGreaterThan(0);
});
