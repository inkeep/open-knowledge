import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { type BranchLockStore, LocalGitFence } from './git-fence.ts';

let folder: string;

function git(...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    {
      cwd: folder,
      encoding: 'utf8',
      stdio: 'pipe',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
        ),
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    },
  ).trim();
}

function memoryStore(): BranchLockStore {
  let stored: string | undefined;
  return {
    load: async () => stored,
    save: async (serialized) => {
      stored = serialized;
    },
  };
}

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-fence-synced-branch-'));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

async function repository(): Promise<void> {
  git('init', '-q', '-b', 'main');
  configureTestGitRepository(folder);
  await writeFile(join(folder, 'note.md'), 'one\n');
  git('add', 'note.md');
  git('commit', '-q', '-m', 'main');
  git('branch', 'feature');
}

test('the synced branch stays the locked branch while sync is paused on another branch or a detached HEAD', async () => {
  await repository();
  const fence = new LocalGitFence(folder, { settleMs: 0 });
  expect(fence.observe().kind).toBe('steady');
  expect(fence.syncedBranch()).toBe('main');

  git('checkout', '-q', 'feature');
  expect(fence.observe().kind).toBe('busy');
  expect(fence.syncedBranch()).toBe('main');

  git('checkout', '-q', '--detach');
  expect(fence.observe().kind).toBe('busy');
  expect(fence.syncedBranch()).toBe('main');
});

test('a fence loading a stored lock names the locked branch before it observes the checkout', async () => {
  await repository();
  const store = memoryStore();
  const first = new LocalGitFence(folder, { store });
  await first.load();
  first.observe();
  git('checkout', '-q', 'feature');
  first.observe();
  expect(await first.persisted()).toBe(true);

  const restarted = new LocalGitFence(folder, { store });
  await restarted.load();

  expect(restarted.syncedBranch()).toBe('main');
});

test('before a branch is locked, the synced branch is the checked-out one', async () => {
  await repository();
  git('checkout', '-q', 'feature');

  expect(new LocalGitFence(folder).syncedBranch()).toBe('feature');
});

test('a first detection on a detached HEAD locks nothing and names the detached commit', async () => {
  await repository();
  git('checkout', '-q', '--detach');
  const fence = new LocalGitFence(folder);
  fence.observe();

  expect(fence.syncedBranch()).toBe(`detached-${git('rev-parse', 'HEAD').slice(0, 12)}`);
});

test('a folder outside Git has no synced branch', () => {
  const fence = new LocalGitFence(folder);
  fence.observe();

  expect(fence.syncedBranch()).toBeUndefined();
});
