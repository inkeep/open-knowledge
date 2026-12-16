import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brainSettingsCopyPath } from '@inkeep/openknowledge-core/brain-discovery';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { isProjectRoot } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { assertOpenKnowledgeBrain } from './brain-marker.ts';
import { KEPT_VERSION_NOTICE_REASON } from './document-notices.ts';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';

let folder: string;
let stateRoot: string;
let runtime: LocalBrainRuntime | undefined;
const errors: unknown[] = [];

function git(...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'core.excludesFile=/dev/null',
      '-c',
      'user.name=Test',
      '-c',
      'user.email=t@e.com',
      ...args,
    ],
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

async function open(): Promise<LocalBrainRuntime> {
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => {
      errors.push(error);
    },
  });
  return runtime;
}

async function commitAll(message: string): Promise<void> {
  git('add', '-A');
  git('commit', '-q', '-m', message);
}

const MERMAID = 'graph TD;\n  a-->b;\n';
const MERMAID_OTHER = 'graph TD;\n  a-->b;\n  b-->c;\n';
const MERMAID_APP = 'graph TD;\n  a-->b;\n  a-->a2;\n';
const MAIN_NOTE = 'one\n\ntwo\n\nthree\n';

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-branch-switch-'));
  stateRoot = await mkdtemp(join(tmpdir(), 'ok-branch-switch-state-'));
  errors.length = 0;
  git('init', '-q', '-b', 'main');
  configureTestGitRepository(folder);
  await writeFile(join(folder, 'note.md'), MAIN_NOTE);
  await writeFile(join(folder, 'plain.md'), 'plain main\n');
  await writeFile(join(folder, 'gone.md'), 'gone main\n');
  await writeFile(join(folder, 'same.md'), 'same\n');
  await writeFile(join(folder, 'diagram.mmd'), MERMAID);
  await commitAll('main');
  git('checkout', '-q', '-b', 'other');
  await writeFile(join(folder, 'note.md'), 'other one\n\ntwo\n\nthree\n');
  await writeFile(join(folder, 'plain.md'), 'plain other\n');
  await writeFile(join(folder, 'added.md'), 'added other\n');
  await writeFile(join(folder, 'diagram.mmd'), MERMAID_OTHER);
  git('rm', '-q', 'gone.md');
  await commitAll('other');
  git('checkout', '-q', 'main');
});

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  await rm(folder, { recursive: true, force: true });
  await rm(stateRoot, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function reconcileUntil(
  active: LocalBrainRuntime,
  done: (reasons: readonly string[] | undefined) => boolean,
  what: string,
): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const pass = await active.files.reconcile();
    if (done(pass.fenced?.reasons)) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(25);
  }
}

const synced = (active: LocalBrainRuntime) =>
  reconcileUntil(active, (reasons) => reasons === undefined, 'folder sync to run');

const pausedFor = (active: LocalBrainRuntime, reason: string) =>
  reconcileUntil(
    active,
    (reasons) => reasons?.some((label) => label.startsWith(reason)) === true,
    `a pause for ${reason}`,
  );

async function pausedOnOther(): Promise<LocalBrainRuntime> {
  const active = await open();
  await synced(active);
  git('checkout', '-q', 'other');
  await pausedFor(active, 'mismatch@.:refs/heads/main:refs/heads/other');
  return active;
}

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

async function writeThroughApp(
  active: LocalBrainRuntime,
  documentName: DocumentPath,
  content: string,
): Promise<void> {
  const document = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof active.storage.collaborationPersistence.extension.onLoadDocument>
  >[0];
  await active.storage.collaborationPersistence.extension.onLoadDocument?.({
    document,
    documentName,
  } as unknown as LoadPayload);
  try {
    await active.storage.collaborationPersistence.captureAgentWrite?.({
      document,
      origin: { source: 'agent', agentId: 'branch-switch' },
      documentName,
      attribution: { actor: 'agent-branch-switch', session: 'switch', summary: undefined },
      mutate: (doc) => {
        const text = doc.getText('source');
        text.delete(0, text.length);
        text.insert(0, content);
      },
    });
  } finally {
    document.destroy();
  }
}

const attribution = { actor: 'user', session: 'editor', summary: undefined };

const onDisk = (path: string): Promise<string> => readFile(join(folder, path), 'utf8');
const exists = (path: string): Promise<boolean> =>
  stat(join(folder, path)).then(
    () => true,
    () => false,
  );
const worktreeChanges = (): string =>
  git('status', '--porcelain', '--untracked-files=all')
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('?? .openknowledge/'))
    .join('\n');

async function switched(active: LocalBrainRuntime): Promise<void> {
  const result = await active.switchBranch();
  if (result.kind !== 'switched') throw new Error(`Expected a switch, got ${result.kind}`);
  expect(result.pass.fenced).toBeUndefined();
}

describe('switching the brain to the checked-out branch', () => {
  test('an unedited page takes the branch version, files only the branch has become pages, and the lock moves', async () => {
    const active = await pausedOnOther();
    expect(await canonicalText(active, storedDocumentPath('plain.md'))).toBe('plain main\n');

    await switched(active);
    expect(await canonicalText(active, storedDocumentPath('plain.md'))).toBe('plain other\n');
    expect(await canonicalText(active, storedDocumentPath('note.md'))).toBe(
      'other one\n\ntwo\n\nthree\n',
    );
    expect(await canonicalText(active, storedDocumentPath('added.md'))).toBe('added other\n');
    expect(active.gitFence.currentLock().policy?.associations[0]?.branchRef).toBe(
      'refs/heads/other',
    );
    expect(active.gitFence.pauseReasons()).toEqual([]);
    expect(worktreeChanges()).toBe('');
    expect(errors).toEqual([]);
  });

  test('an edited page merges with the branch version', async () => {
    const active = await pausedOnOther();
    await writeThroughApp(active, storedDocumentPath('note.md'), 'one\n\ntwo\n\nthree app\n');
    await switched(active);
    expect(await canonicalText(active, storedDocumentPath('note.md'))).toBe(
      'other one\n\ntwo\n\nthree app\n',
    );
    expect(await onDisk('note.md')).toBe('other one\n\ntwo\n\nthree app\n');
    expect(worktreeChanges()).toBe(' M note.md');
    expect(errors).toEqual([]);
  });

  test('an edited page that conflicts with the branch keeps both versions', async () => {
    const active = await pausedOnOther();
    await writeThroughApp(active, storedDocumentPath('note.md'), 'app one\n\ntwo\n\nthree\n');
    await switched(active);
    const page = 'app one\n\nother one\n\ntwo\n\nthree\n';
    expect(await canonicalText(active, storedDocumentPath('note.md'))).toBe(page);
    expect(await onDisk('note.md')).toBe(page);
    expect(errors).toEqual([]);
  });

  test('an uncommitted folder edit on the new branch is kept', async () => {
    const active = await pausedOnOther();
    await writeFile(join(folder, 'plain.md'), 'plain dirty\n');
    await switched(active);
    expect(await canonicalText(active, storedDocumentPath('plain.md'))).toBe('plain dirty\n');
    expect(await onDisk('plain.md')).toBe('plain dirty\n');
    expect(worktreeChanges()).toBe(' M plain.md');
    expect(errors).toEqual([]);
  });

  test('a page whose file the branch lacks is removed from the brain', async () => {
    const active = await pausedOnOther();
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('gone.md'))).toBeDefined();
    await switched(active);
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('gone.md'))).toBeUndefined();
    expect(await exists('gone.md')).toBe(false);
    expect(errors).toEqual([]);
  });

  test('an edited page whose file the branch lacks is kept and written into the folder', async () => {
    const active = await pausedOnOther();
    await writeThroughApp(active, storedDocumentPath('gone.md'), 'gone edited\n');
    await switched(active);
    expect(await canonicalText(active, storedDocumentPath('gone.md'))).toBe('gone edited\n');
    expect(await onDisk('gone.md')).toBe('gone edited\n');
    expect(worktreeChanges()).toBe('?? gone.md');
    expect(errors).toEqual([]);
  });

  test('a page created, renamed and deleted in the app during the pause stays that way', async () => {
    const active = await pausedOnOther();
    const registry = active.storage.docRegistry;
    expect(await registry.create(storedDocumentPath('fresh.md'), attribution)).toMatchObject({
      ok: true,
    });
    await writeThroughApp(active, storedDocumentPath('fresh.md'), 'fresh app\n');
    expect(
      await registry.rename({
        scope: 'doc',
        from: storedDocumentPath('plain.md'),
        to: storedDocumentPath('plain-renamed.md'),
        attribution,
      }),
    ).toMatchObject({ ok: true });
    await switched(active);
    expect(await onDisk('fresh.md')).toBe('fresh app\n');
    expect(await canonicalText(active, storedDocumentPath('fresh.md'))).toBe('fresh app\n');
    expect(registry.idForPath(storedDocumentPath('plain-renamed.md'))).toBeDefined();
    expect(registry.idForPath(storedDocumentPath('plain.md'))).toBeUndefined();
    expect(await exists('plain-renamed.md')).toBe(true);
    expect(await exists('plain.md')).toBe(false);
    expect(errors).toEqual([]);
  });

  test('a page deleted in the app during the pause stays deleted when the branch did not change its file', async () => {
    const active = await pausedOnOther();
    const registry = active.storage.docRegistry;
    expect(
      await registry.delete({ scope: 'doc', path: storedDocumentPath('same.md'), attribution }),
    ).toMatchObject({
      ok: true,
    });
    await switched(active);
    expect(registry.idForPath(storedDocumentPath('same.md'))).toBeUndefined();
    expect(await exists('same.md')).toBe(false);
    expect(worktreeChanges()).toBe(' D same.md');
    expect(errors).toEqual([]);
  });

  test('a page deleted in the app during the pause returns with the branch version when the branch changed its file', async () => {
    const active = await pausedOnOther();
    const registry = active.storage.docRegistry;
    expect(
      await registry.delete({ scope: 'doc', path: storedDocumentPath('plain.md'), attribution }),
    ).toMatchObject({
      ok: true,
    });
    await switched(active);
    await active.files.reconcile();
    expect(await canonicalText(active, storedDocumentPath('plain.md'))).toBe('plain other\n');
    expect(await onDisk('plain.md')).toBe('plain other\n');
    expect(errors).toEqual([]);
  });

  test('a text file the merge cannot merge keeps the app edit and records no notice', async () => {
    const active = await pausedOnOther();
    await writeThroughApp(active, storedDocumentPath('diagram.mmd'), MERMAID_APP);
    await switched(active);
    expect(await canonicalText(active, storedDocumentPath('diagram.mmd'))).toBe(MERMAID_APP);
    expect(await onDisk('diagram.mmd')).toBe(MERMAID_APP);
    const noticed = await active.project.db.query<{ id: number; detail: string | null }>(
      'SELECT id, detail FROM notice WHERE reason = ?',
      [KEPT_VERSION_NOTICE_REASON],
    );
    expect(noticed.rows).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('a path the new branch gitignore covers is not taken in', async () => {
    git('checkout', '-q', 'other');
    await writeFile(join(folder, '.gitignore'), 'ignored.md\n');
    await commitAll('ignore');
    git('checkout', '-q', 'main');
    const active = await pausedOnOther();
    await writeFile(join(folder, 'ignored.md'), 'ignored\n');
    await switched(active);
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('ignored.md'))).toBeUndefined();
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('added.md'))).toBeDefined();
    expect(errors).toEqual([]);
  });

  test('switching back to the old branch undoes a switch', async () => {
    const active = await pausedOnOther();
    await switched(active);
    expect(await canonicalText(active, storedDocumentPath('plain.md'))).toBe('plain other\n');

    git('checkout', '-q', 'main');
    await reconcileUntil(
      active,
      (reasons) => reasons?.some((label) => label.startsWith('mismatch@')) === true,
      'a pause on main',
    );
    await switched(active);
    expect(await canonicalText(active, storedDocumentPath('plain.md'))).toBe('plain main\n');
    expect(await canonicalText(active, storedDocumentPath('note.md'))).toBe(MAIN_NOTE);
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('added.md'))).toBeUndefined();
    expect(await canonicalText(active, storedDocumentPath('gone.md'))).toBe('gone main\n');
    expect(worktreeChanges()).toBe('');
    expect(errors).toEqual([]);
  });

  test('refuses on a detached HEAD and changes nothing', async () => {
    const active = await pausedOnOther();
    git('checkout', '-q', '--detach', 'other');
    const result = await active.switchBranch();
    expect(result).toMatchObject({ kind: 'refused', reasons: [{ kind: 'detached' }] });
    expect(active.gitFence.currentLock().policy?.associations[0]?.branchRef).toBe(
      'refs/heads/main',
    );
    expect(await canonicalText(active, storedDocumentPath('plain.md'))).toBe('plain main\n');
  });

  test('refuses while a merge is in progress', async () => {
    const active = await pausedOnOther();
    git('checkout', '-q', 'main');
    await writeFile(join(folder, 'note.md'), 'main one\n\ntwo\n\nthree\n');
    await commitAll('main edit');
    expect(() => git('merge', '-q', 'other')).toThrow();
    const result = await active.switchBranch();
    expect(result).toMatchObject({ kind: 'refused', reasons: [{ kind: 'busy' }] });
    expect(active.gitFence.currentLock().policy?.associations[0]?.branchRef).toBe(
      'refs/heads/main',
    );
  });

  test('Resume sync after .git is removed while paused merges against the folder as it is', async () => {
    const active = await pausedOnOther();
    await writeThroughApp(active, storedDocumentPath('note.md'), 'one\n\ntwo\n\nthree app\n');
    await rm(join(folder, '.git'), { recursive: true, force: true });
    await pausedFor(active, 'git-removed@.:refs/heads/main');

    const result = await active.switchBranch();
    expect(result.kind).toBe('switched');
    expect(active.gitFence.currentLock().policy).toBeNull();
    await active.files.reconcile();
    expect(await canonicalText(active, storedDocumentPath('plain.md'))).toBe('plain other\n');
    expect(await canonicalText(active, storedDocumentPath('note.md'))).toBe(
      'other one\n\ntwo\n\nthree app\n',
    );
    expect(active.storage.docRegistry.idForPath(storedDocumentPath('gone.md'))).toBeUndefined();

    await writeThroughApp(active, storedDocumentPath('plain.md'), 'plain app\n');
    await synced(active);
    expect(await onDisk('plain.md')).toBe('plain app\n');
    expect(errors).toEqual([]);
  });

  test('the brain settings file is kept and written into the folder when the branch lacks it', async () => {
    await brainSettingsOnMain();
    const active = await pausedOnOther();
    expect(await exists('.openknowledge/config.yml')).toBe(false);
    expect(await readFile(brainSettingsCopyPath(folder), 'utf8')).toBe(SETTINGS);

    await switched(active);
    expect(await onDisk('.openknowledge/config.yml')).toBe(SETTINGS);
    expect(git('status', '--porcelain', '--untracked-files=all')).toContain(
      '?? .openknowledge/config.yml',
    );
    expect(errors).toEqual([]);
  });

  test('a settings change seen while syncing refreshes the saved copy, so a switch keeps it', async () => {
    await brainSettingsOnMain();
    const active = await open();
    await synced(active);

    await writeFile(join(folder, '.openknowledge', 'config.yml'), SETTINGS_RENAMED);
    active.refreshBrainSettingsWhileSyncing();
    expect(await readFile(brainSettingsCopyPath(folder), 'utf8')).toBe(SETTINGS_RENAMED);
    await commitAll('rename');

    git('checkout', '-q', 'other');
    await pausedFor(active, 'mismatch@.:refs/heads/main:refs/heads/other');
    const result = await active.switchBranch();
    expect(result.kind).toBe('switched');
    expect(await onDisk('.openknowledge/config.yml')).toBe(SETTINGS_RENAMED);
    expect(errors).toEqual([]);
  });

  test('the saved copy is not refreshed while paused, even when the checked-out branch has a different settings file', async () => {
    await brainSettingsOnMain();
    await branchWithOwnSettings();
    const active = await open();
    await synced(active);
    git('checkout', '-q', 'custom');
    await pausedFor(active, 'mismatch@.:refs/heads/main:refs/heads/custom');
    expect(await onDisk('.openknowledge/config.yml')).toBe(SETTINGS_CUSTOM);

    active.refreshBrainSettingsWhileSyncing();
    await active.files.reconcile();
    expect(await readFile(brainSettingsCopyPath(folder), 'utf8')).toBe(SETTINGS);
    expect(errors).toEqual([]);
  });

  test('a branch with its own settings file keeps it on a switch and the saved copy follows it', async () => {
    await brainSettingsOnMain();
    await branchWithOwnSettings();
    const active = await open();
    await synced(active);
    git('checkout', '-q', 'custom');
    await pausedFor(active, 'mismatch@.:refs/heads/main:refs/heads/custom');

    const result = await active.switchBranch();
    expect(result.kind).toBe('switched');
    await expect.poll(() => readFile(brainSettingsCopyPath(folder), 'utf8')).toBe(SETTINGS_CUSTOM);
    expect(await onDisk('.openknowledge/config.yml')).toBe(SETTINGS_CUSTOM);
    expect(worktreeChanges()).toBe('');
    expect(errors).toEqual([]);
  });

  test('a restart on a branch without the settings file starts paused and the brain is still recognised', async () => {
    await brainSettingsOnMain();
    const active = await pausedOnOther();
    await active.close();
    runtime = undefined;
    expect(await exists('.openknowledge/config.yml')).toBe(false);
    expect(isProjectRoot(folder)).toBe(true);
    expect(() => assertOpenKnowledgeBrain(folder)).not.toThrow();

    const reopened = await open();
    await pausedFor(reopened, 'mismatch@.:refs/heads/main:refs/heads/other');
    expect(await canonicalText(reopened, storedDocumentPath('plain.md'))).toBe('plain main\n');
    await switched(reopened);
    expect(await onDisk('.openknowledge/config.yml')).toBe(SETTINGS);
    expect(errors).toEqual([]);
  });

  test('refuses a branch that is not checked out and changes nothing', async () => {
    const active = await pausedOnOther();
    const result = await active.switchBranch({ branch: 'main' });
    expect(result).toEqual({
      kind: 'not-checked-out',
      branch: 'main',
      checkedOutBranches: ['other'],
    });
    expect(active.gitFence.currentLock().policy?.associations[0]?.branchRef).toBe(
      'refs/heads/main',
    );
    expect(await canonicalText(active, storedDocumentPath('plain.md'))).toBe('plain main\n');
  });

  test('switches when the named branch is the checked-out one', async () => {
    const active = await pausedOnOther();
    const result = await active.switchBranch({ branch: 'other' });
    expect(result.kind).toBe('switched');
    expect(active.gitFence.folderSync()).toEqual({
      kind: 'syncing',
      repositories: [{ path: '', lockedBranch: 'other', checkedOutBranch: 'other' }],
    });
  });

  test('folder sync reports the locked branch while syncing and the pause with its way out', async () => {
    const active = await open();
    await synced(active);
    expect(active.gitFence.folderSync()).toEqual({
      kind: 'syncing',
      repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'main' }],
    });
    const changes: string[] = [];
    active.gitFence.onChange(() => {
      changes.push(active.gitFence.folderSync().kind);
    });
    git('checkout', '-q', 'other');
    await pausedFor(active, 'mismatch@.:refs/heads/main:refs/heads/other');
    expect(active.gitFence.folderSync()).toEqual({
      kind: 'paused',
      repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'other' }],
      pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'other' }],
      action: 'switch',
    });
    expect(changes).toContain('paused');

    git('checkout', '-q', '--detach', 'other');
    await pausedFor(active, 'detached@.:refs/heads/main');
    expect(active.gitFence.folderSync()).toMatchObject({
      kind: 'paused',
      pauses: [{ kind: 'detached', path: '', lockedBranch: 'main', checkedOutBranch: null }],
      action: null,
    });

    git('checkout', '-q', 'main');
    await synced(active);
    expect(active.gitFence.folderSync().kind).toBe('syncing');
    expect(changes.at(-1)).toBe('syncing');
  });

  test('folder sync offers Resume sync after .git is removed while paused', async () => {
    const active = await pausedOnOther();
    await rm(join(folder, '.git'), { recursive: true, force: true });
    await pausedFor(active, 'git-removed@.:refs/heads/main');
    expect(active.gitFence.folderSync()).toEqual({
      kind: 'paused',
      repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: null }],
      pauses: [{ kind: 'git_removed', path: '', lockedBranch: 'main', checkedOutBranch: null }],
      action: 'resume',
    });
  });

  test('a folder with neither the settings file nor a saved copy is not a brain', () => {
    expect(isProjectRoot(folder)).toBe(false);
    expect(() => assertOpenKnowledgeBrain(folder)).toThrow();
  });
});

const SETTINGS = 'brain:\n  name: Branch switch\n';
const SETTINGS_RENAMED = 'brain:\n  name: Renamed\n';
const SETTINGS_CUSTOM = 'brain:\n  name: Custom\n';

async function branchWithOwnSettings(): Promise<void> {
  git('checkout', '-q', '-b', 'custom', 'main');
  await writeFile(join(folder, '.openknowledge', 'config.yml'), SETTINGS_CUSTOM);
  await commitAll('custom settings');
  git('checkout', '-q', 'main');
}

async function brainSettingsOnMain(): Promise<void> {
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), SETTINGS);
  await writeFile(join(folder, '.gitignore'), '.openknowledge/local/\n');
  await commitAll('settings');
}
