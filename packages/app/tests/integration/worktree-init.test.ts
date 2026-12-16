import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { initContent } from '@inkeep/openknowledge-server';
import { afterEach, describe, expect, test } from 'vitest';
import { createLinkedWorktree, type LinkedWorktreeHandle } from './worktree-test-harness.ts';

let handle: LinkedWorktreeHandle | null = null;

afterEach(() => {
  handle?.cleanup();
  handle = null;
});

describe('initContent in a linked worktree (FR4 / D7)', () => {
  test('fresh worktree (P3): keeps state outside the worktree', () => {
    handle = createLinkedWorktree({ seedOkScaffold: false });
    expect(existsSync(resolve(handle.worktreePath, '.openknowledge'))).toBe(false);

    const result = initContent(handle.worktreePath);

    expect(existsSync(resolve(handle.worktreePath, '.openknowledge'))).toBe(false);
    expect(existsSync(resolve(brainStateRoot(handle.worktreePath), '.openknowledge'))).toBe(true);
    expect(result.created).toEqual(['.openknowledge/']);
  });

  test('committed config.yml (P1): repeated setup preserves user files', () => {
    handle = createLinkedWorktree({ seedOkScaffold: false });
    const okDir = resolve(handle.worktreePath, '.openknowledge');
    const customConfig = '# user-customized\nlogLevel: debug\n';
    const customGitignore = '# user-customized\nprincipal.json\n';
    mkdirSync(okDir, { recursive: true });
    writeFileSync(resolve(okDir, 'config.yml'), customConfig, 'utf-8');
    writeFileSync(resolve(okDir, '.gitignore'), customGitignore, 'utf-8');

    initContent(handle.worktreePath);
    expect(initContent(handle.worktreePath).created).toEqual([]);
    expect(readFileSync(resolve(okDir, 'config.yml'), 'utf-8')).toBe(customConfig);
    expect(readFileSync(resolve(okDir, '.gitignore'), 'utf-8')).toBe(customGitignore);
  });
});
