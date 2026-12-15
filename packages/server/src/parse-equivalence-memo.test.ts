import { expect, test } from 'vitest';
import {
  createParseEquivalenceMemo,
  type ParseEquivalenceVerdictStore,
} from './parse-equivalence-memo.ts';

function verdictStore(): ParseEquivalenceVerdictStore {
  const entries = new Map<string, unknown>();
  return {
    get: (key) => structuredClone(entries.get(key)),
    put: (key, value) => {
      entries.set(key, structuredClone(value));
    },
  };
}

test('a page keeps the verdicts of its four most recent source states and forgets the oldest first', () => {
  const memo = createParseEquivalenceMemo(verdictStore(), 'build-1', 'rebuild-1');
  const states = ['one', 'two', 'three', 'four', 'five'].map((word) => ({
    source: `Entry ${word}\n`,
    rendered: `Entry ${word}, rendered\n`,
  }));
  for (const { source, rendered } of states)
    memo.remember('notes', source, rendered, 'parse-equivalent');
  expect(states.map(({ source, rendered }) => memo.recall('notes', source, rendered))).toEqual([
    undefined,
    'parse-equivalent',
    'parse-equivalent',
    'parse-equivalent',
    'parse-equivalent',
  ]);
});

test('a later verdict for one source state replaces the earlier one instead of taking another of the four places', () => {
  const memo = createParseEquivalenceMemo(verdictStore(), 'build-1', 'rebuild-1');
  memo.remember('notes', 'Older\n', 'Older, rendered\n', 'parse-equivalent');
  memo.remember('notes', 'Pasted\u0000output\n', 'Pasted output\n', 'diverges');
  memo.remember('notes', 'Pasted\u0000output\n', 'Pasted output\n', 'rebuilt-no-change');
  memo.remember('notes', 'Newer\n', 'Newer, rendered\n', 'parse-equivalent');
  memo.remember('notes', 'Newest\n', 'Newest, rendered\n', 'parse-equivalent');
  expect(memo.recall('notes', 'Older\n', 'Older, rendered\n')).toBe('parse-equivalent');
  expect(memo.recall('notes', 'Pasted\u0000output\n', 'Pasted output\n')).toBe('rebuilt-no-change');
});
