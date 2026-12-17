import { expect, test } from 'vitest';
import { normalizeConflictContent } from './folder-bindings.ts';

test('conflict content keeps a matching staged choice and rejects malformed or unrelated choices', () => {
  const sides = {
    documentPath: 'plan',
    relPath: 'plan.md',
    base: '',
    ours: 'o',
    theirs: 't',
    reason: 'conflict',
    shape: 'both-modified',
    revision: 'r1',
  };
  const stagedChoice = { conflictId: 'plan', strategy: 'mine', stagedAtMs: 5 };
  expect(normalizeConflictContent({ ...sides, stagedChoice })).toEqual({ ...sides, stagedChoice });
  for (const invalid of [
    { ...stagedChoice, conflictId: 'other' },
    { ...stagedChoice, strategy: 'bogus' },
    { ...stagedChoice, stagedAtMs: '5' },
  ]) {
    expect(normalizeConflictContent({ ...sides, stagedChoice: invalid })).toEqual({
      ...sides,
      stagedChoice: null,
    });
  }
});

test('older daemon content without staging still reads normally', () => {
  const sides = {
    documentPath: 'plan',
    relPath: 'plan.md',
    base: '',
    ours: 'o',
    theirs: 't',
    reason: 'conflict',
    shape: 'both-modified',
  };
  expect(normalizeConflictContent(sides)).toEqual({ ...sides, revision: '' });
});
