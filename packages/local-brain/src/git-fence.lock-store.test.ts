import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseBranchLock } from '@inkeep/openknowledge-daemon/git-coverage';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { type BranchLockStore, branchLockStore, LocalGitFence } from './git-fence.ts';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';

let folder: string;
let stateRoot: string;
let runtime: LocalBrainRuntime | undefined;

function git(...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd: folder,
    stdio: 'pipe',
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
      ),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
}

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-lock-store-'));
  stateRoot = await mkdtemp(join(tmpdir(), 'ok-lock-store-state-'));
  git('init', '-q', '-b', 'main');
  configureTestGitRepository(folder);
  await writeFile(join(folder, 'note.md'), 'one\n');
  git('add', 'note.md');
  git('commit', '-q', '-m', 'main');
  git('branch', 'other');
});

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  await rm(folder, { recursive: true, force: true });
  await rm(stateRoot, { recursive: true, force: true });
});

function failingOnceStore(failWhen: (serialized: string) => boolean): {
  readonly store: BranchLockStore;
  readonly saved: () => string | undefined;
} {
  let stored: string | undefined;
  let failed = false;
  return {
    saved: () => stored,
    store: {
      load: async () => stored,
      save: async (serialized) => {
        if (!failed && failWhen(serialized)) {
          failed = true;
          throw new Error('disk full');
        }
        stored = serialized;
      },
    },
  };
}

const pausedValue = (serialized: string): boolean =>
  parseBranchLock(JSON.parse(serialized))?.paused === true;

describe('saving the branch lock', () => {
  test('a lock change observed inside a database transaction is still stored', async () => {
    runtime = await openLocalBrainRuntime({
      folder,
      projectDir: folder,
      stateRoot,
      resident: async () => undefined,
      invalidateResident: async () => undefined,
      onError: (error) => {
        throw error;
      },
      gitSettleMs: 0,
    });
    const { storage, project: brain } = runtime;
    const store = branchLockStore(storage.transactCanonical, brain.bindingId);
    const fence = new LocalGitFence(folder, { store, settleMs: 0 });
    await fence.load();
    expect(fence.observe().kind).toBe('steady');
    expect(await fence.persisted()).toBe(true);

    git('checkout', '-q', 'other');
    await storage.transactCanonical(() => {
      fence.observe();
    });

    expect(await fence.persisted()).toBe(true);
    const stored = await store.load();
    expect(stored === undefined ? undefined : pausedValue(stored)).toBe(true);
  });

  test('a failed save stops counting once the lock is back at its stored value', async () => {
    const { store, saved } = failingOnceStore(pausedValue);
    const fence = new LocalGitFence(folder, { store, settleMs: 0 });
    await fence.load();
    fence.observe();
    expect(await fence.persisted()).toBe(true);
    const unpaused = saved();

    git('checkout', '-q', 'other');
    fence.observe();
    expect(await fence.persisted()).toBe(false);

    git('checkout', '-q', 'main');
    fence.observe();
    expect(await fence.persisted()).toBe(true);
    expect(saved()).toBe(unpaused);
    expect(JSON.parse(saved() ?? 'null')).toEqual(JSON.parse(JSON.stringify(fence.currentLock())));
  });

  test('a failed save is retried while the lock still differs from the stored value', async () => {
    const { store, saved } = failingOnceStore(pausedValue);
    const fence = new LocalGitFence(folder, { store, settleMs: 0 });
    await fence.load();
    fence.observe();
    await fence.persisted();

    git('checkout', '-q', 'other');
    fence.observe();
    expect(await fence.persisted()).toBe(false);

    fence.observe();
    expect(await fence.persisted()).toBe(true);
    expect(pausedValue(saved() ?? '{}')).toBe(true);
  });
});

describe('a stored branch lock that cannot be read', () => {
  function storeHolding(initial: string): {
    readonly store: BranchLockStore;
    readonly saved: () => string;
  } {
    let stored = initial;
    return {
      saved: () => stored,
      store: {
        load: async () => stored,
        save: async (serialized) => {
          stored = serialized;
        },
      },
    };
  }

  test.each([
    ['is not JSON', '{"policy":'],
    [
      'does not parse as a lock',
      '{"policy":{"version":99},"logMarks":{},"paused":false,"pending":[]}',
    ],
  ])(
    'when it %s pauses sync, keeps the row, and a switch writes a fresh lock',
    async (_label, row) => {
      git('checkout', '-q', 'other');
      const { store, saved } = storeHolding(row);
      const fence = new LocalGitFence(folder, { store, settleMs: 0 });
      await fence.load();

      expect(fence.observe()).toEqual({ kind: 'busy', reasons: ['lock-unreadable@.'] });
      expect(fence.observe()).toEqual({ kind: 'busy', reasons: ['lock-unreadable@.'] });
      expect(fence.currentLock().policy).toBeNull();
      expect(fence.pausedFolder()?.hold.pause).toEqual({
        kind: 'lock_unreadable',
        path: '',
        lockedBranch: null,
        checkedOutBranch: 'other',
      });
      expect(fence.folderSync()).toMatchObject({ kind: 'paused', action: 'switch' });
      await fence.persisted();
      expect(saved()).toBe(row);

      expect(fence.switchToCheckedOut({ branch: 'other' }).kind).toBe('switched');
      expect(fence.observe().kind).toBe('steady');
      expect(await fence.persisted()).toBe(true);
      const repaired = parseBranchLock(JSON.parse(saved()));
      expect(repaired?.policy?.associations.map(({ branchRef }) => branchRef)).toEqual([
        'refs/heads/other',
      ]);
    },
  );

  test('on a detached HEAD offers no switch', async () => {
    git('checkout', '-q', '--detach', 'main');
    const { store } = storeHolding('not json');
    const fence = new LocalGitFence(folder, { store, settleMs: 0 });
    await fence.load();
    fence.observe();
    expect(fence.folderSync()).toMatchObject({ kind: 'paused', action: null });
    expect(fence.switchToCheckedOut().kind).toBe('refused');
    expect(fence.observe().kind).toBe('busy');
  });
});
