import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import {
  branchLogMark,
  discoverGitRepository,
  type GitRepository,
  renamedBranch,
} from './git-repository.ts';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return gitWith({}, cwd, ...args);
}

function gitWith(env: Record<string, string>, cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'core.excludesFile=/dev/null',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=t@example.com',
      ...args,
    ],
    {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
        ),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        ...env,
      },
    },
  );
}

function repository(): string {
  const root = mkdtempSync(join(tmpdir(), 'ok-git-worktree-state-'));
  roots.push(root);
  git(root, 'init', '-q', '-b', 'main');
  configureTestGitRepository(root);
  writeFileSync(join(root, 'note.md'), 'one\n');
  git(root, 'add', 'note.md');
  git(root, 'commit', '-q', '-m', 'one');
  return root;
}

function repositoryAt(path: string): GitRepository {
  const found = discoverGitRepository(path);
  if (found.kind !== 'repository') throw new Error(`no repository at ${path}`);
  return found.repository;
}

describe('renamedBranch', () => {
  test('follows a deleted branch only to the branch Git recorded renaming it to', () => {
    const root = repository();
    const repo = repositoryAt(root);
    git(root, 'checkout', '-q', '-b', 'nested/side');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'side');
    const main = branchLogMark(repo, 'refs/heads/main');
    const side = branchLogMark(repo, 'refs/heads/nested/side');
    expect(main).toBeDefined();
    expect(branchLogMark(repo, 'refs/heads/main', main)).toBe(main);
    git(root, 'branch', '-q', '-m', 'main', 'team/renamed');
    expect(renamedBranch(repo, 'refs/heads/main', main)).toEqual({
      kind: 'renamed',
      ref: 'refs/heads/team/renamed',
    });
    expect(renamedBranch(repo, 'refs/heads/main', undefined)).toEqual({ kind: 'none' });
    expect(renamedBranch(repo, 'refs/heads/main', side)).toEqual({ kind: 'none' });
    expect(renamedBranch(repo, 'refs/heads/nested/side', side)).toEqual({ kind: 'none' });
    git(root, 'pack-refs', '--all');
    expect(renamedBranch(repo, 'refs/heads/main', main)).toEqual({
      kind: 'renamed',
      ref: 'refs/heads/team/renamed',
    });
    git(root, 'checkout', '-q', 'team/renamed');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'after');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'after again');
    git(root, 'branch', '-q', '-m', 'team/renamed', 'final');
    expect(renamedBranch(repo, 'refs/heads/main', main)).toEqual({
      kind: 'renamed',
      ref: 'refs/heads/final',
    });
  });

  test('does not call a branch at the same commit a rename of a deleted branch', () => {
    const root = repository();
    const repo = repositoryAt(root);
    const main = branchLogMark(repo, 'refs/heads/main');
    git(root, 'branch', '-q', 'twin');
    git(root, 'checkout', '-q', '-b', 'other');
    git(root, 'branch', '-q', '-D', 'main');
    expect(renamedBranch(repo, 'refs/heads/main', main)).toEqual({ kind: 'none' });
  });

  test('does not hand a recreated branch the rename Git recorded for an earlier branch of that name', () => {
    const root = repository();
    const repo = repositoryAt(root);
    const at = { GIT_COMMITTER_DATE: '1700000000 +0000' };
    gitWith(at, root, 'branch', '-q', 'feature');
    gitWith(at, root, 'branch', '-q', '-m', 'feature', 'old');
    gitWith(at, root, 'branch', '-q', 'feature');
    const logs = join(root, '.git', 'logs', 'refs', 'heads');
    expect(readFileSync(join(logs, 'feature'), 'utf8')).toBe(
      `${readFileSync(join(logs, 'old'), 'utf8').split('\n')[0]}\n`,
    );
    const recreated = branchLogMark(repo, 'refs/heads/feature');
    git(root, 'branch', '-q', '-D', 'feature');
    expect(renamedBranch(repo, 'refs/heads/feature', recreated)).toEqual({ kind: 'none' });
  });

  test('does not read a branch log outside the heads tree', () => {
    const root = repository();
    const repo = repositoryAt(root);
    writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/../evil\n');
    writeFileSync(
      join(root, '.git', 'logs', 'refs', 'evil'),
      '0000 0000 t <t> 1 +0000\tBranch: renamed refs/heads/evil to refs/heads/main\n',
    );
    expect(branchLogMark(repo, 'refs/heads/../evil')).toBeUndefined();
  });

  test.skipIf(process.platform === 'win32')('does not read a branch log that is a FIFO', () => {
    const root = repository();
    const repo = repositoryAt(root);
    execFileSync('mkfifo', [join(root, '.git', 'logs', 'refs', 'heads', 'blocked')]);
    writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/blocked\n');
    expect(branchLogMark(repo, 'refs/heads/blocked')).toBeUndefined();
  });

  test('reports a rename it cannot read as unknown rather than as none', {
    skip: (process.getuid?.() ?? 1) === 0,
  }, () => {
    const root = repository();
    const repo = repositoryAt(root);
    git(root, 'checkout', '-q', '-b', 'other');
    const main = branchLogMark(repo, 'refs/heads/main');
    git(root, 'branch', '-q', '-m', 'main', 'renamed');
    const logs = join(root, '.git', 'logs', 'refs', 'heads');
    chmodSync(logs, 0o000);
    try {
      expect(renamedBranch(repo, 'refs/heads/main', main)).toEqual({
        kind: 'unknown',
        cause: 'reflog-unreadable:EACCES',
      });
      expect(branchLogMark(repo, 'refs/heads/renamed', main)).toBe(main);
    } finally {
      chmodSync(logs, 0o755);
    }
    expect(renamedBranch(repo, 'refs/heads/main', main)).toEqual({
      kind: 'renamed',
      ref: 'refs/heads/renamed',
    });
  });

  test('refuses a rename once Git rewrote or copied the observed branch log', () => {
    const root = repository();
    const repo = repositoryAt(root);
    git(root, 'checkout', '-q', '-b', 'other');
    const main = branchLogMark(repo, 'refs/heads/main');
    git(root, 'branch', '-q', '-c', 'main', 'copy');
    git(root, 'branch', '-q', '-D', 'main');
    expect(renamedBranch(repo, 'refs/heads/main', main)).toEqual({ kind: 'none' });
    git(root, 'branch', '-q', 'feature');
    const feature = branchLogMark(repo, 'refs/heads/feature');
    git(root, 'reflog', 'expire', '--expire=now', '--all');
    git(root, 'branch', '-q', '-m', 'feature', 'renamed');
    expect(renamedBranch(repo, 'refs/heads/feature', feature)).toEqual({ kind: 'none' });
  });
});
