import { expect, test, vi } from 'vitest';

test('a file leaves a fake date and performance clock installed', () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance'], now: 0 });
  expect(new Date().getUTCFullYear()).toBe(1970);
  expect(performance.now()).toBe(0);
});
