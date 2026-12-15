import { describe, expect, test } from 'vitest';
import { describeGitFence, gitFenceClearsByItself, onlyGitTransitionFences } from './git-fence.ts';

describe('a ref table read that raced a Git write', () => {
  test('clears by itself and is polled as a transition', () => {
    expect(gitFenceClearsByItself(['reftable-changed'])).toBe(true);
    expect(onlyGitTransitionFences(['reftable-changed'])).toBe(true);
    expect(describeGitFence(['reftable-changed'])).toBe(
      'Git changed the worktree during the sync; the next pass continues',
    );
  });
});

describe('a pause from Git metadata that cannot be read', () => {
  test('names the ref table cause', () => {
    expect(gitFenceClearsByItself(['reftable-unreadable:EIO'])).toBe(false);
    expect(describeGitFence(['reftable-unreadable:EIO'])).toBe(
      "Git could not read this repository's refs (EIO); check that the repository is readable",
    );
  });

  test('names a malformed or unreadable HEAD', () => {
    expect(describeGitFence(['head-malformed'])).toBe(
      "this repository's HEAD file is malformed; restore it",
    );
    expect(describeGitFence(['head-unreadable:EACCES'])).toBe(
      "this repository's HEAD file cannot be read (EACCES); check that the repository is readable",
    );
  });
});
