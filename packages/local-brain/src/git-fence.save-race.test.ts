import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseBranchLock } from '@inkeep/openknowledge-daemon/git-coverage';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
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
  );
}

interface HeldSave {
  readonly serialized: string;
  readonly release: () => void;
}

function holdingStore(): {
  readonly store: BranchLockStore;
  readonly saved: () => string | undefined;
  readonly nextSave: () => Promise<HeldSave>;
} {
  let stored: string | undefined;
  const waiting: ((held: HeldSave) => void)[] = [];
  const arrived: HeldSave[] = [];
  return {
    saved: () => stored,
    store: {
      load: async () => stored,
      save: (serialized) =>
        new Promise<void>((resolve) => {
          const held: HeldSave = {
            serialized,
            release: () => {
              stored = serialized;
              resolve();
            },
          };
          const waiter = waiting.shift();
          if (waiter === undefined) arrived.push(held);
          else waiter(held);
        }),
    },
    nextSave: () => {
      const held = arrived.shift();
      return held === undefined
        ? new Promise<HeldSave>((resolve) => waiting.push(resolve))
        : Promise.resolve(held);
    },
  };
}

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-fence-save-race-'));
  git('init', '-q', '-b', 'main');
  configureTestGitRepository(folder);
  await writeFile(join(folder, 'note.md'), 'one\n');
  git('add', 'note.md');
  git('commit', '-q', '-m', 'main');
  git('branch', 'other');
});

afterEach(() => rm(folder, { recursive: true, force: true }));

describe('saving the branch lock', () => {
  test('a paused value skipped while an unpaused save is in flight still reaches the store', async () => {
    const { store, saved, nextSave } = holdingStore();
    let clock = 1_000_000;
    const fence = new LocalGitFence(folder, { store, now: () => clock, settleMs: 0 });
    await fence.load();

    fence.observe();
    (await nextSave()).release();
    await fence.persisted();

    git('checkout', '-q', 'other');
    clock += 10;
    fence.observe();
    const paused = await nextSave();
    expect(parseBranchLock(JSON.parse(paused.serialized))?.paused).toBe(true);
    paused.release();
    await fence.persisted();

    git('checkout', '-q', 'main');
    clock += 10;
    fence.observe();
    const unpaused = await nextSave();
    expect(parseBranchLock(JSON.parse(unpaused.serialized))?.paused).toBe(false);

    git('checkout', '-q', 'other');
    clock += 10;
    fence.observe();
    unpaused.release();
    const followUp = await Promise.race([nextSave(), fence.persisted().then(() => undefined)]);
    followUp?.release();
    await fence.persisted();

    expect(fence.currentLock().paused).toBe(true);
    expect(JSON.parse(saved() ?? 'null')).toEqual(JSON.parse(JSON.stringify(fence.currentLock())));
  });
});
