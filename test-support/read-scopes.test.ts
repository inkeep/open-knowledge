import { expect, test } from 'vitest';
import {
  readScopeFrom,
  scopeBounds,
  scopeBoundsReadsOf,
  scopeCovers,
  scopeDeclares,
} from './read-scopes';

const module = 'packages/fixture/worker.read-scope.mjs';
const bounded = {
  within: 'packages/fixture',
  tests: ['**/*.test.ts'],
  reads: 'the worker source',
  include: ['packages/fixture/src/worker.ts'],
};

test('a helper scope selects its importers without certifying all their file reads', () => {
  const via = 'packages/fixture/src/rig.test-helper.ts';
  const scope = readScopeFrom(module, { ...bounded, via: [via] });
  if (typeof scope === 'string') throw new Error(scope);
  const consumer = 'packages/fixture/tests/runtime.test.ts';
  expect(scopeCovers(scope, consumer, [via])).toBe(true);
  expect(scopeCovers(scope, consumer, ['packages/fixture/src/other.ts'])).toBe(false);
  expect(scopeBoundsReadsOf(scope, consumer)).toBe(false);
  expect(scopeDeclares(scope, 'packages/fixture/src/worker.ts')).toBe(true);
  expect(scopeBounds(scope, 'packages/fixture/src/other.ts')).toBe(false);
});

test('a scope without a helper still bounds every read in its package', () => {
  const scope = readScopeFrom(module, bounded);
  if (typeof scope === 'string') throw new Error(scope);
  expect(scopeCovers(scope, 'packages/fixture/tests/runtime.test.ts', [])).toBe(true);
  expect(scopeBoundsReadsOf(scope, 'packages/fixture/tests/runtime.test.ts')).toBe(true);
  expect(scopeBounds(scope, 'packages/fixture/src/other.ts')).toBe(true);
  expect(scopeDeclares(scope, 'packages/fixture/src/other.ts')).toBe(false);
});

test.each([
  { via: [] },
  { via: ['packages/fixture/src/*.ts'] },
  { via: ['packages/fixture/../other/rig.ts'] },
  { via: ['packages/other/rig.ts'] },
])('a helper declaration rejects an ambiguous or out-of-package binding: %j', (invalid) => {
  expect(typeof readScopeFrom(module, { ...bounded, ...invalid })).toBe('string');
});
