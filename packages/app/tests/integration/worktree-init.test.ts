import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { initContent } from '@inkeep/openknowledge-server';
import { afterEach, describe, expect, test } from 'vitest';
import { createLinkedWorktree, type LinkedWorktreeHandle } from './worktree-test-harness.ts';

let handle: LinkedWorktreeHandle | null = null;

afterEach(() => {
  handle?.cleanup();
  handle = null;
});

describe('initContent in a linked worktree (FR4 / D7)', () => {
  test('fresh worktree (P3): scaffolds .openknowledge/ on first invocation', () => {
    handle = createLinkedWorktree({ seedOkScaffold: false });
    expect(existsSync(resolve(handle.worktreePath, '.openknowledge'))).toBe(false);

    const result = initContent(handle.worktreePath);

    expect(existsSync(resolve(handle.worktreePath, '.openknowledge/config.yml'))).toBe(true);
    expect(existsSync(resolve(handle.worktreePath, '.openknowledge/.gitignore'))).toBe(true);
    expect(result.created).toContain('config.yml');
    expect(result.created).toContain('.gitignore');
  });

  test('committed config.yml (P1): writeIfMissing skip leaves bytes unchanged on second init', () => {
    handle = createLinkedWorktree({ seedOkScaffold: false });
    const okDir = resolve(handle.worktreePath, '.openknowledge');
    const customConfig = '# user-customized\nlogLevel: debug\n';
    const customGitignore = '# user-customized\nprincipal.json\n';
    mkdirSync(okDir, { recursive: true });
    writeFileSync(resolve(okDir, 'config.yml'), customConfig, 'utf-8');
    writeFileSync(resolve(okDir, '.gitignore'), customGitignore, 'utf-8');

    const result = initContent(handle.worktreePath);

    expect(readFileSync(resolve(okDir, 'config.yml'), 'utf-8')).toBe(customConfig);
    expect(result.skipped).toContain('config.yml');
    const gitignoreAfter = readFileSync(resolve(okDir, '.gitignore'), 'utf-8');
    expect(gitignoreAfter).toContain('# user-customized');
    expect(gitignoreAfter).toContain('principal.json');
  });
});
