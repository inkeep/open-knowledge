import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { existsSync, unlinkSync } from 'node:fs';
import { chmod, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isBrainOpenRefusalCode } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { FolderSyncPausedError } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { LocalFileSyncClosedError } from './file-sync.ts';
import {
  BRANCH_SETTLE_MS,
  folderBranchCheck,
  GIT_SETTLING_FENCE,
  GitTransitionDuringPass,
  LocalGitFence,
} from './git-fence.ts';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';

const POLL_DEADLINE_MS = 15_000;
const HELD_CHECKOUT_SETTLE_MS = 60_000;
const MAIN_NOTE = 'main note\n';
const OTHER_NOTE = 'other note\n';
const ADDED = 'added on other\n';

let folder: string;
let stateRoot: string;
let runtime: LocalBrainRuntime | undefined;
let checkout: ChildProcess | undefined;
const errors: unknown[] = [];

const gitEnv = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
});

const GIT_IDENTITY = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com'];

function git(...args: string[]): string {
  return execFileSync('git', [...GIT_IDENTITY, ...args], {
    cwd: folder,
    encoding: 'utf8',
    stdio: 'pipe',
    env: gitEnv(),
  });
}

async function open(
  options: { readonly gitSettleMs?: number; readonly checkFirstImportLater?: true } = {},
): Promise<LocalBrainRuntime> {
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => {
      errors.push(error);
    },
    ...options,
  });
  return runtime;
}

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, what: string) {
  const deadline = Date.now() + POLL_DEADLINE_MS;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(25);
  }
}

const synced = (active: LocalBrainRuntime) =>
  until(
    () => active.files.reconcile(),
    (pass) => pass.fenced === undefined,
    'folder sync to run',
  );

async function canonicalText(
  active: LocalBrainRuntime,
  documentName: DocumentPath,
): Promise<string> {
  const document = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof active.storage.collaborationPersistence.extension.onLoadDocument>
  >[0];
  try {
    await active.storage.collaborationPersistence.extension.onLoadDocument?.({
      document,
      documentName,
    } as unknown as LoadPayload);
    return document.getText('source').toString();
  } finally {
    document.destroy();
  }
}

async function ageGitMetadata(): Promise<void> {
  const longAgo = new Date(Date.now() - 3_600_000);
  const entries = await readdir(join(folder, '.git'), { recursive: true });
  for (const entry of ['', ...entries]) await utimes(join(folder, '.git', entry), longAgo, longAgo);
}

const headRef = async (): Promise<string> =>
  (await readFile(join(folder, '.git', 'HEAD'), 'utf8')).trim();

const releasePath = (): string => join(folder, '.git', 'test-checkout-release');

async function holdCheckoutAfterIndexWrite(): Promise<{ held: string; release: string }> {
  const held = join(folder, '.git', 'test-checkout-held');
  const release = releasePath();
  const hook = join(folder, '.git', 'hooks', 'post-index-change');
  await writeFile(
    hook,
    [
      '#!/bin/sh',
      `touch "${held}"`,
      'i=0',
      `while [ ! -e "${release}" ] && [ "$i" -lt 1200 ]; do sleep 0.05; i=$((i + 1)); done`,
      '',
    ].join('\n'),
  );
  await chmod(hook, 0o755);
  checkout = spawn('git', [...GIT_IDENTITY, 'checkout', '-q', 'other'], {
    cwd: folder,
    env: gitEnv(),
    stdio: 'ignore',
  });
  await until(
    () => existsSync(held),
    (present) => present,
    'Git to stop inside the checkout',
  );
  return { held, release };
}

async function finishCheckout(release: string): Promise<number | null> {
  const running = checkout;
  if (running === undefined) throw new Error('No checkout is running');
  const exited = new Promise<number | null>((resolve) => {
    if (running.exitCode !== null) resolve(running.exitCode);
    else running.once('exit', (code) => resolve(code));
  });
  await writeFile(release, '');
  const code = await exited;
  checkout = undefined;
  return code;
}

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-checkout-moment-'));
  stateRoot = await mkdtemp(join(tmpdir(), 'ok-checkout-moment-state-'));
  errors.length = 0;
  git('init', '-q', '-b', 'main');
  configureTestGitRepository(folder);
  await writeFile(join(folder, 'note.md'), MAIN_NOTE);
  git('add', 'note.md');
  git('commit', '-q', '-m', 'main');
  git('checkout', '-q', '-b', 'other');
  await writeFile(join(folder, 'note.md'), OTHER_NOTE);
  await writeFile(join(folder, 'added.md'), ADDED);
  git('add', 'note.md', 'added.md');
  git('commit', '-q', '-m', 'other');
  git('checkout', '-q', 'main');
});

afterEach(async () => {
  const running = checkout;
  checkout = undefined;
  if (running !== undefined && running.exitCode === null) {
    const exited = new Promise((resolve) => running.once('exit', resolve));
    await writeFile(releasePath(), '');
    const backstop = setTimeout(() => running.kill('SIGKILL'), 5_000);
    await exited;
    clearTimeout(backstop);
  }
  await runtime?.close();
  runtime = undefined;
  await rm(folder, { recursive: true, force: true });
  await rm(stateRoot, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('a checkout held inside Git’s window', () => {
  test('is a real window: the new branch’s files are on disk while HEAD still names the old branch', async () => {
    const { release } = await holdCheckoutAfterIndexWrite();

    expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe(OTHER_NOTE);
    expect(await readFile(join(folder, 'added.md'), 'utf8')).toBe(ADDED);
    expect(await headRef()).toBe('ref: refs/heads/main');
    expect(existsSync(join(folder, '.git', 'index.lock'))).toBe(false);
    expect(existsSync(join(folder, '.git', 'HEAD.lock'))).toBe(false);

    expect(await finishCheckout(release)).toBe(0);
    expect(await headRef()).toBe('ref: refs/heads/other');
  });

  test('a pass run inside the window takes nothing in, and the finished checkout pauses sync', async () => {
    await ageGitMetadata();
    const active = await open({ gitSettleMs: HELD_CHECKOUT_SETTLE_MS });
    await synced(active);
    expect(await canonicalText(active, storedDocumentPath('note.md'))).toBe(MAIN_NOTE);

    const { release } = await holdCheckoutAfterIndexWrite();
    const held = await active.files.reconcile();

    expect(held.accepted).toBe(0);
    expect(held.fenced?.reasons).toEqual([GIT_SETTLING_FENCE]);
    expect(await canonicalText(active, storedDocumentPath('note.md'))).toBe(MAIN_NOTE);
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('added.md'))).toBeUndefined();
    expect(await headRef()).toBe('ref: refs/heads/main');

    expect(await finishCheckout(release)).toBe(0);
    const paused = await active.files.reconcile();
    expect(paused.fenced?.reasons).toEqual(['mismatch@.:refs/heads/main:refs/heads/other']);
    expect(active.gitFence.pauseReasons()).toEqual([
      {
        kind: 'mismatch',
        coverageRoot: '',
        lockedRef: 'refs/heads/main',
        checkedOutRef: 'refs/heads/other',
      },
    ]);
    expect(await canonicalText(active, storedDocumentPath('note.md'))).toBe(MAIN_NOTE);
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('added.md'))).toBeUndefined();
    expect(errors).toEqual([]);
  });
});

describe('the settle period on Git state', () => {
  test('holds intake while Git’s newest write is younger than the period, then lets it in', async () => {
    let now = Date.now() + 60_000;
    const fence = new LocalGitFence(folder, { now: () => now });
    const steady = fence.observe();
    expect(steady.kind).toBe('steady');
    fence.accept(steady);

    await writeFile(join(folder, 'note.md'), 'staged\n');
    git('add', 'note.md');
    await utimes(join(folder, '.git', 'index'), new Date(now), new Date(now));
    expect(fence.unchanged()).toBe(false);
    expect(fence.observe()).toEqual({ kind: 'busy', reasons: [GIT_SETTLING_FENCE] });

    now += BRANCH_SETTLE_MS - 1;
    expect(fence.observe()).toEqual({ kind: 'busy', reasons: [GIT_SETTLING_FENCE] });

    now += 1;
    expect(fence.observe()).toEqual(steady);
  });

  test('a reader that reads again on each change sees the hold end once the period after a return to the locked branch is over', async () => {
    let now = Date.now() + 60_000;
    const fence = new LocalGitFence(folder, { now: () => now });
    const check = folderBranchCheck(fence);
    expect(fence.observe().kind).toBe('steady');
    git('checkout', '-q', 'other');
    expect(fence.observe().kind).toBe('busy');

    let changed = false;
    fence.onChange(() => {
      changed = true;
    });
    const heldOnEachRead: boolean[] = [];
    const observeThenReadIfChanged = (): void => {
      fence.observe();
      if (!changed) return;
      changed = false;
      heldOnEachRead.push(check.heldNow() !== undefined);
    };

    git('checkout', '-q', 'main');
    observeThenReadIfChanged();
    expect(check.heldNow()).toBeDefined();
    now += BRANCH_SETTLE_MS;
    observeThenReadIfChanged();

    expect(check.heldNow()).toBeUndefined();
    expect(heldOnEachRead.at(-1)).toBe(false);
  });

  test('a settled pass run right after a commit waits out the period and takes the edit in', async () => {
    const active = await open();
    await synced(active);

    await writeFile(join(folder, 'note.md'), 'committed\n');
    git('commit', '-qam', 'edit');
    const settled = await active.files.reconcileSettled();

    expect(settled.fenced).toBeUndefined();
    expect(await canonicalText(active, storedDocumentPath('note.md'))).toBe('committed\n');
    expect(errors).toEqual([]);
  });

  test('a commit-only projection run right after a commit waits out the period too', async () => {
    const active = await open();
    await synced(active);

    await writeFile(join(folder, 'note.md'), 'committed\n');
    git('commit', '-qam', 'edit');
    const projected = await active.files.project();

    expect(projected.fenced).toBeUndefined();
    expect(await canonicalText(active, storedDocumentPath('note.md'))).toBe('committed\n');
    expect(errors).toEqual([]);
  });

  test('a settled pass held by a Git lock ends as soon as projection stops', async () => {
    const active = await open();
    await synced(active);
    await writeFile(join(folder, '.git', 'index.lock'), '');

    const startedAt = performance.now();
    const settled = active.files.reconcileSettled();
    await sleep(300);
    active.files.stopProjection();

    await expect(settled).rejects.toBeInstanceOf(LocalFileSyncClosedError);
    expect(performance.now() - startedAt).toBeLessThan(2_500);
  });

  test('a requested projection that a stop ends is not reported as a failure', async () => {
    const active = await open();
    await synced(active);
    await writeFile(join(folder, 'note.md'), 'committed\n');
    git('commit', '-qam', 'edit');

    active.files.requestProjection();
    active.files.stopProjection();

    await expect(active.files.project()).rejects.toBeInstanceOf(LocalFileSyncClosedError);
    expect(errors).toEqual([]);
  });
});

describe('the settle period on Git state, measured by this process', () => {
  const stage = async (): Promise<void> => {
    await writeFile(join(folder, 'note.md'), 'staged\n');
    git('add', 'note.md');
  };

  test('a filesystem clock behind the process clock does not shorten the period', async () => {
    const now = Date.now() + 1_000;
    const fence = new LocalGitFence(folder, { now: () => now });
    const steady = fence.observe();
    expect(steady.kind).toBe('steady');

    await stage();
    expect(fence.observe()).toEqual({ kind: 'busy', reasons: [GIT_SETTLING_FENCE] });
  });

  test('a write stamped long ago still waits out the period from when this process saw it', async () => {
    let now = Date.now() + BRANCH_SETTLE_MS;
    const fence = new LocalGitFence(folder, { now: () => now });
    const steady = fence.observe();

    await stage();
    const longAgo = new Date(now - 3_600_000);
    for (const name of ['', 'index', 'HEAD'])
      await utimes(join(folder, '.git', name), longAgo, longAgo);
    expect(fence.observe()).toEqual({ kind: 'busy', reasons: [GIT_SETTLING_FENCE] });

    now += BRANCH_SETTLE_MS - 1;
    expect(fence.observe()).toEqual({ kind: 'busy', reasons: [GIT_SETTLING_FENCE] });
    now += 1;
    expect(fence.observe()).toEqual(steady);
  });

  test('a write stamped in the future settles once this process has seen it unchanged for the period', async () => {
    let now = Date.now() + BRANCH_SETTLE_MS;
    const fence = new LocalGitFence(folder, { now: () => now });
    const steady = fence.observe();

    await stage();
    const later = new Date(now + 3_600_000);
    await utimes(join(folder, '.git', 'index'), later, later);
    expect(fence.observe()).toEqual({ kind: 'busy', reasons: [GIT_SETTLING_FENCE] });

    now += BRANCH_SETTLE_MS;
    expect(fence.observe()).toEqual(steady);
  });

  test('the first observation of a fence waits out a Git write younger than the period', async () => {
    await stage();
    let now = Date.now();
    const fence = new LocalGitFence(folder, { now: () => now });
    expect(fence.observe()).toEqual({ kind: 'busy', reasons: [GIT_SETTLING_FENCE] });
    now += BRANCH_SETTLE_MS;
    expect(fence.observe().kind).toBe('steady');
  });

  test('the first observation of a fence does not wait on a Git write older than the period', async () => {
    await stage();
    const fence = new LocalGitFence(folder, { now: () => Date.now() + BRANCH_SETTLE_MS });
    expect(fence.observe().kind).toBe('steady');
  });

  test('a git status that leaves the index as it was does not open a settle period', async () => {
    const longAgo = new Date(Date.now() - 3_600_000);
    await utimes(join(folder, 'note.md'), longAgo, longAgo);
    git('status', '--porcelain');
    const fence = new LocalGitFence(folder, { now: () => Date.now() + BRANCH_SETTLE_MS });
    const steady = fence.observe();
    expect(steady.kind).toBe('steady');
    fence.accept(steady);
    await utimes(join(folder, '.git'), longAgo, longAgo);
    const gitDirBefore = await stat(join(folder, '.git'), { bigint: true });
    const indexBefore = await stat(join(folder, '.git', 'index'), { bigint: true });

    git('status', '--porcelain');

    const gitDirAfter = await stat(join(folder, '.git'), { bigint: true });
    const indexAfter = await stat(join(folder, '.git', 'index'), { bigint: true });
    expect(gitDirAfter.mtimeNs).not.toBe(gitDirBefore.mtimeNs);
    expect([indexAfter.ino, indexAfter.mtimeNs]).toEqual([indexBefore.ino, indexBefore.mtimeNs]);
    expect(fence.unchanged()).toBe(true);
    expect(fence.observe()).toEqual(steady);
  });
});

describe('a folder writer’s wait on Git', () => {
  test('goes ahead once a Git lock that clears by itself is gone within the wait', async () => {
    const lock = join(folder, '.git', 'index.lock');
    const fence = new LocalGitFence(folder, { settleMs: 0 });
    expect(fence.observe().kind).toBe('steady');
    await writeFile(lock, '');
    let heldByLock = false;
    const check = folderBranchCheck(
      {
        pausedFolder: () => {
          const paused = fence.pausedFolder();
          if (paused?.hold.clearsByItself === true && !heldByLock) {
            heldByLock = true;
            unlinkSync(lock);
          }
          return paused;
        },
      },
      { pollMs: 10 },
    );

    expect(await check.settled()).toBeUndefined();
    expect(heldByLock).toBe(true);
  });
});

describe('the first import', () => {
  test('of a folder on a branch locks that branch', async () => {
    const active = await open();
    await synced(active);
    expect(active.gitFence.currentLock().policy?.associations).toEqual([
      expect.objectContaining({ coverageRoot: '', branchRef: 'refs/heads/main' }),
    ]);
    expect(await canonicalText(active, storedDocumentPath('note.md'))).toBe(MAIN_NOTE);
  });

  test('of a folder on a detached HEAD is refused with the reason, and a checked-out branch then imports', async () => {
    git('checkout', '-q', '--detach', 'other');

    const refused = await open().catch((error: unknown) => error);
    runtime = undefined;
    expect(refused).toBeInstanceOf(FolderSyncPausedError);
    expect((refused as FolderSyncPausedError).message).toBe(
      "Importing this folder isn't available while folder sync is paused: this folder has a detached HEAD; check out a branch to resume.",
    );
    expect(isBrainOpenRefusalCode((refused as { code?: unknown }).code)).toBe(true);

    git('checkout', '-q', 'main');
    const active = await open();
    await synced(active);
    expect(await canonicalText(active, storedDocumentPath('note.md'))).toBe(MAIN_NOTE);
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('added.md'))).toBeUndefined();
  });

  test('restarted on another branch is refused with both branches, and imports once the locked branch is back', async () => {
    const first = await open({ checkFirstImportLater: true });
    expect(first.gitFence.currentLock().policy?.associations).toEqual([
      expect.objectContaining({ branchRef: 'refs/heads/main' }),
    ]);
    await first.close();
    runtime = undefined;
    git('checkout', '-q', 'other');

    const refused = await open().catch((error: unknown) => error);
    runtime = undefined;
    expect(refused).toBeInstanceOf(FolderSyncPausedError);
    expect((refused as FolderSyncPausedError).pause).toMatchObject({
      lockedBranch: 'main',
      checkedOutBranch: 'other',
    });
    expect((refused as FolderSyncPausedError).message).toBe(
      "Importing this folder isn't available while the folder is on other; check out main to import it.",
    );
    expect(isBrainOpenRefusalCode((refused as { code?: unknown }).code)).toBe(true);
    expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe(OTHER_NOTE);
    expect(git('status', '--porcelain', '--untracked-files=no')).toBe('');

    git('checkout', '-q', 'main');
    const active = await open();
    await synced(active);
    expect(await canonicalText(active, storedDocumentPath('note.md'))).toBe(MAIN_NOTE);
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('added.md'))).toBeUndefined();
    expect(errors).toEqual([]);
  });
});

describe('the first import refuses Git states it cannot take in', () => {
  test('a checkout away and back while the import reads the folder fails the import', async () => {
    const refused = await openLocalBrainRuntime({
      folder,
      projectDir: folder,
      stateRoot,
      resident: async () => undefined,
      invalidateResident: async () => undefined,
      onError: (error) => {
        errors.push(error);
      },
      onImportStart: () => {
        git('checkout', '-q', 'other');
        git('checkout', '-q', 'main');
      },
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(GitTransitionDuringPass);
  });

  test('a Git operation that does not end within the wait refuses the import, and the next import locks the branch checked out then', async () => {
    await writeFile(join(folder, '.git', 'index.lock'), '');
    const refused = await open().catch((error: unknown) => error);
    runtime = undefined;
    expect(refused).toBeInstanceOf(FolderSyncPausedError);
    expect((refused as FolderSyncPausedError).pause.kind).toBe('busy');

    await rm(join(folder, '.git', 'index.lock'));
    git('checkout', '-q', 'other');
    const active = await open();
    await synced(active);
    expect(active.gitFence.currentLock().policy?.associations).toEqual([
      expect.objectContaining({ coverageRoot: '', branchRef: 'refs/heads/other' }),
    ]);
    expect(await canonicalText(active, storedDocumentPath('note.md'))).toBe(OTHER_NOTE);
  }, 20_000);

  test('a submodule refuses the import with its reason', async () => {
    const source = await mkdtemp(join(tmpdir(), 'ok-checkout-moment-submodule-'));
    try {
      execFileSync('git', [...GIT_IDENTITY, 'init', '-q', '-b', 'main', source], { env: gitEnv() });
      execFileSync(
        'git',
        [...GIT_IDENTITY, '-C', source, 'commit', '-q', '--allow-empty', '-m', 'x'],
        {
          env: gitEnv(),
        },
      );
      git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'vendored');
      git('commit', '-q', '-m', 'submodule');
      const refused = await open().catch((error: unknown) => error);
      runtime = undefined;
      expect(refused).toBeInstanceOf(FolderSyncPausedError);
      expect((refused as FolderSyncPausedError).pause).toMatchObject({
        kind: 'submodule',
        path: 'vendored',
      });
    } finally {
      await rm(source, { recursive: true, force: true });
    }
  });
});

describe('history moves on the locked branch between two looks', () => {
  test.each([
    ['a commit', () => git('commit', '-q', '--allow-empty', '-m', 'next')],
    ['an amend', () => git('commit', '-q', '--amend', '--allow-empty', '-m', 'amended')],
    [
      'a commit then a soft reset',
      () => {
        git('commit', '-q', '--allow-empty', '-m', 'next');
        git('reset', '-q', '--soft', 'HEAD~1');
      },
    ],
    ['a fast-forward merge', () => git('merge', '-q', '--ff-only', 'ahead')],
  ])('%s is not a change once Git has settled', (_label, move) => {
    git('checkout', '-q', '-b', 'ahead');
    git('commit', '-q', '--allow-empty', '-m', 'ahead');
    git('checkout', '-q', 'main');
    const fence = new LocalGitFence(folder, { settleMs: 0 });
    const before = fence.observe();
    expect(before.kind).toBe('steady');
    fence.accept(before);

    move();
    expect(fence.unchanged()).toBe(true);
  });
});

describe('a checkout away and back between two looks', () => {
  test('is a change the observation key sees, though both looks name the same branch', () => {
    const fence = new LocalGitFence(folder, { settleMs: 0 });
    const before = fence.observe();
    expect(before.kind).toBe('steady');
    fence.accept(before);
    expect(fence.unchanged()).toBe(true);

    git('checkout', '-q', 'other');
    git('checkout', '-q', 'main');
    expect(fence.unchanged()).toBe(false);
  });
});
