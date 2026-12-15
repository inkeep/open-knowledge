import { expect, test } from 'vitest';

test('a file leaves its immediate scheduler installed', () => {
  const leaky = new Proxy(setImmediate, {
    apply(target, receiver, args) {
      if (globalThis.setImmediate !== leaky) throw new Error('Retired scheduler used');
      return Reflect.apply(target, receiver, args);
    },
  });
  globalThis.setImmediate = leaky;
  expect(setImmediate).toBe(leaky);
});
