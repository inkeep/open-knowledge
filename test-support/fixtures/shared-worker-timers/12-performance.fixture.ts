import { expect, test } from 'vitest';

test('a file assigns its own performance object', () => {
  Reflect.set(globalThis, 'performance', { now: () => 0 });
  expect(performance.now()).toBe(0);
});
