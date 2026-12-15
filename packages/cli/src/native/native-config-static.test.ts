import * as addon from '@inkeep/openknowledge-native-config';
import { expect, test } from 'vitest';
import * as shim from './native-config-static.ts';

const callables = (module: object) =>
  Object.fromEntries(Object.entries(module).filter(([, value]) => typeof value === 'function'));

test('the bundled CLI re-exports every function and class of the native addon', () => {
  const exported = callables(addon);
  expect(Object.keys(exported).length).toBeGreaterThan(0);
  expect(callables(shim)).toEqual(exported);
});
