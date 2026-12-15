import { expect, test } from 'vitest';

test('the next file reads the worker performance clock', () => {
  expect(performance.now()).toBeGreaterThan(0);
  expect(performance.timeOrigin).toBeGreaterThan(0);
});
