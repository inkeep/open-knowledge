import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createLinkedWorktree, type LinkedWorktreeHandle } from './worktree-test-harness.ts';

let handle: LinkedWorktreeHandle | null = null;

afterEach(() => {
  handle?.cleanup();
  handle = null;
});

describe('createLinkedWorktree harness sanity', () => {
  beforeEach(() => {
    handle = null;
  });

  test('creates a real linked worktree where .git is a file pointing at the source repo', () => {
    handle = createLinkedWorktree();
    expect(existsSync(handle.repoRoot)).toBe(true);
    expect(existsSync(handle.worktreePath)).toBe(true);
    const dotGitPath = resolve(handle.worktreePath, '.git');
    expect(statSync(dotGitPath).isFile()).toBe(true);
    const pointerContent = readFileSync(dotGitPath, 'utf-8');
    expect(pointerContent).toContain('gitdir:');
    expect(pointerContent).toContain(handle.worktreeGitdir);
  });
});
