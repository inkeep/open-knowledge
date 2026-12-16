import { fork, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveDesktopProductName } from '@inkeep/openknowledge-core';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import {
  acquireServerLock,
  markServerLockDraining,
  releaseServerLock,
  resolveLockDir,
  updateServerLockPort,
} from '@inkeep/openknowledge-server';
import { resolveInstalledNativeBinding } from '@inkeep/openknowledge-sqlite-storage/db/installed-native-binding.test-helper';
import { applyLocalBrainMigrations as applyLocalProjectMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import { currentNativeBindingTarget } from '@inkeep/openknowledge-sqlite-storage/db/native-binding';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { inspectLocalStore } from '@inkeep/openknowledge-sqlite-storage/local-store-inspector';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { testHomeEnvironment } from '../../../test-support/test-home-environment.test-helper.ts';
import { aliasClaimOwner, recordImportedBrain, releaseLocalAliases } from './brain-metadata.ts';
import { BrainSettingsCopy } from './brain-settings-copy.ts';
import { markBrainConverting } from './conversion.ts';
import {
  backfillLocalBrainMetadata,
  type CheckedImport,
  checkLocalBrainFolder,
  discoverLocalBrains,
  localBrainCheck,
  localBrainEntry,
  localBrainNameCandidates,
  lookupLocalBrain,
} from './discovery.ts';
import { useEarlierFolderLocator } from './in-folder-locator.test-helper.ts';
import { brainLocatorPath } from './locator.ts';
import { type OpenLocalBrain, openLocalBrain } from './open.ts';
import { recordedAlias } from './recorded-alias.test-helper.ts';
import { brainDatabasePath } from './state-root.ts';

let base: string;
let stateRoot: string;
const opened: OpenLocalBrain[] = [];
const locks: string[] = [];

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'ok-discovery-')));
  stateRoot = join(base, 'state');
  await mkdir(stateRoot);
});

afterEach(async () => {
  for (const lockDir of locks.splice(0)) releaseServerLock(lockDir);
  for (const brain of opened.splice(0)) brain.close();
  await rm(base, { recursive: true, force: true });
});

async function folderBrain(name: string): Promise<{ projectRoot: string; contentRoot: string }> {
  const brainRoot = join(base, name);
  await mkdir(join(brainRoot, '.openknowledge'), { recursive: true });
  await writeFile(join(brainRoot, '.openknowledge', 'config.yml'), '');
  await writeFile(join(brainRoot, 'note.md'), `# ${name}\n`);
  return { projectRoot: brainRoot, contentRoot: brainRoot };
}

async function importFolder(contentRoot: string, initialName?: string): Promise<string> {
  const brain = await openLocalBrain({
    projectDir: contentRoot,
    folder: contentRoot,
    initialName,
    stateRoot,
  });
  const id = brain.projectId;
  brain.close();
  return id;
}

const brainsRoot = () => join(stateRoot, 'brains');

function recordedCreatedAt(brainId: string): number {
  using reader = new DatabaseSync(brainDatabasePath(stateRoot, brainId), { readOnly: true });
  const createdAt = reader
    .prepare('SELECT created_at FROM brains WHERE brain_id = ?')
    .get(brainId)?.created_at;
  if (typeof createdAt !== 'number')
    throw new Error(`No record says when brain ${brainId} was created.`);
  return createdAt;
}

function checkedImport(brainId: string): CheckedImport {
  const checked = localBrainCheck(brainId, { stateRoot });
  if (checked?.binding === undefined)
    throw new Error(`Expected ${brainId} to be a recorded import`);
  return { entry: checked.entry, binding: checked.binding };
}

async function firstOpenStillChecking(name: string) {
  const { projectRoot: brainRoot, contentRoot } = await folderBrain(name);
  const brain = await openLocalBrain({
    projectDir: brainRoot,
    folder: contentRoot,
    stateRoot,
    checkFirstImportLater: true,
  });
  const brainId = brain.projectId;
  brain.close();
  await recordImportedBrain({
    projectsRoot: brainsRoot(),
    projectId: brainId,
    contentRoot,
  });
  return {
    projectRoot: brainRoot,
    contentRoot,
    projectId: brainId,
    lockDir: resolveLockDir(brainRoot),
  };
}

function serverLock(lockDir: string, worktreeRoot: string, port: number): void {
  locks.push(lockDir);
  acquireServerLock(lockDir, { port: 0, worktreeRoot });
  if (port > 0) updateServerLockPort(lockDir, port, `http://127.0.0.1:${port}`);
}

const lockStatesWithNoServingHost: Record<
  string,
  (lockDir: string, root: string) => Promise<void>
> = {
  'no lock': async () => undefined,
  'a draining lock': async (lockDir, root) => {
    serverLock(lockDir, root, 4321);
    markServerLockDraining(lockDir);
  },
  'a lock whose process has exited': async (lockDir, root) => {
    serverLock(lockDir, root, 4321);
    const exited = spawnSync(process.execPath, ['-e', '']).pid;
    const path = join(lockDir, 'server.lock');
    const lock = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    await writeFile(path, JSON.stringify({ ...lock, pid: exited }));
  },
  'a lock not yet listening on a port': async (lockDir, root) => serverLock(lockDir, root, 0),
};

describe('discoverLocalBrains', () => {
  test('lists a named imported folder under the local scope', async () => {
    const { projectRoot: brainRoot, contentRoot } = await folderBrain('wiki');
    const importedId = await importFolder(contentRoot, 'Q4: Plan');
    await recordImportedBrain({
      projectsRoot: brainsRoot(),
      projectId: importedId,
      contentRoot,
    });
    const entries = discoverLocalBrains({ stateRoot });
    expect(entries).toEqual([
      expect.objectContaining({
        kind: 'imported',
        alias: 'wiki',
        name: 'Q4: Plan',
        projectId: importedId,
        contentRoot,
        projectRoot: brainRoot,
        lockDir: brainLockDir(brainRoot),
      }),
    ]);
  });

  test('lists an imported brain with its stored description', async () => {
    const { contentRoot } = await folderBrain('field');
    const brain = await openLocalBrain({
      projectDir: contentRoot,
      folder: contentRoot,
      initialName: 'Field notes',
      stateRoot,
    });
    await brain.updateDetails({ description: 'Bird counts from the north ridge' });
    const importedId = brain.projectId;
    brain.close();
    await recordImportedBrain({ projectsRoot: brainsRoot(), projectId: importedId, contentRoot });
    expect(discoverLocalBrains({ stateRoot })).toEqual([
      expect.objectContaining({
        kind: 'imported',
        name: 'Field notes',
        description: 'Bird counts from the north ridge',
      }),
    ]);
  });

  test('lists an imported brain with the time its record was created', async () => {
    const { contentRoot } = await folderBrain('ledger');
    const before = Date.now();
    const importedId = await importFolder(contentRoot, 'Ledger');
    const after = Date.now();
    await recordImportedBrain({
      projectsRoot: brainsRoot(),
      projectId: importedId,
      contentRoot,
    });

    const [entry] = discoverLocalBrains({ stateRoot });

    expect(entry).toMatchObject({ kind: 'imported', projectId: importedId });
    expect(entry?.createdAt).toBeGreaterThanOrEqual(before);
    expect(entry?.createdAt).toBeLessThanOrEqual(after);
  });

  test('lists an imported folder as its brain after a branch without its settings file is checked out', async () => {
    const { projectRoot: brainRoot, contentRoot } = await folderBrain('branch-notes');
    const importedId = await importFolder(contentRoot);
    await recordImportedBrain({
      projectsRoot: brainsRoot(),
      projectId: importedId,
      contentRoot,
    });
    new BrainSettingsCopy(brainRoot).refresh();
    await rm(join(brainRoot, '.openknowledge', 'config.yml'));

    expect(discoverLocalBrains({ stateRoot })).toEqual([
      expect.objectContaining({
        kind: 'imported',
        alias: 'branch-notes',
        projectId: importedId,
        contentRoot,
        projectRoot: brainRoot,
        lockDir: brainLockDir(brainRoot),
      }),
    ]);
  });

  test('lists imported brains an earlier version stored under the projects folder', async () => {
    const { projectRoot: brainRoot, contentRoot } = await folderBrain('wiki');
    const importedId = await importFolder(contentRoot);
    await recordImportedBrain({
      projectsRoot: brainsRoot(),
      projectId: importedId,
      contentRoot,
    });
    const listed = [
      expect.objectContaining({
        kind: 'imported',
        alias: 'wiki',
        projectId: importedId,
        projectRoot: brainRoot,
      }),
    ];

    expect(discoverLocalBrains({ stateRoot })).toEqual(listed);
    await rename(brainsRoot(), join(stateRoot, 'projects'));
    expect(discoverLocalBrains({ stateRoot })).toEqual(listed);
    expect(lookupLocalBrain(importedId, { stateRoot })).toMatchObject({
      kind: 'imported',
      alias: 'wiki',
    });
  });

  test.each([
    ['as project.json, the name an earlier version gave it', 'project.json'],
    ['as brain.json with a project.json an earlier version wrote beside it', 'both'],
  ])('lists an imported folder once whose brain file is stored %s', async (_case, stored) => {
    const { projectRoot: brainRoot, contentRoot } = await folderBrain('wiki');
    const importedId = await importFolder(contentRoot);
    await recordImportedBrain({
      projectsRoot: brainsRoot(),
      projectId: importedId,
      contentRoot,
    });
    const imported = [
      expect.objectContaining({
        kind: 'imported',
        alias: 'wiki',
        projectId: importedId,
        projectRoot: brainRoot,
      }),
    ];
    const localDir = brainLockDir(contentRoot);

    expect(discoverLocalBrains({ stateRoot })).toEqual(imported);
    if (stored === 'project.json')
      await rename(join(localDir, 'brain.json'), join(localDir, 'project.json'));
    else
      await writeFile(
        join(localDir, 'project.json'),
        JSON.stringify({ formatVersion: 1, projectId: randomUUID(), generation: randomUUID() }),
      );
    expect(discoverLocalBrains({ stateRoot })).toEqual(imported);
  });

  test('lists only the brains folder when an earlier version makes a projects folder beside it', async () => {
    const wiki = await folderBrain('wiki');
    const wikiId = await importFolder(wiki.contentRoot);
    await recordImportedBrain({
      projectsRoot: brainsRoot(),
      projectId: wikiId,
      contentRoot: wiki.contentRoot,
    });
    const stray = await folderBrain('stray');
    const strayId = await importFolder(stray.contentRoot);
    await recordImportedBrain({
      projectsRoot: brainsRoot(),
      projectId: strayId,
      contentRoot: stray.contentRoot,
    });
    await mkdir(join(stateRoot, 'projects'), { recursive: true });
    await rename(join(brainsRoot(), strayId), join(stateRoot, 'projects', strayId));

    expect(discoverLocalBrains({ stateRoot })).toEqual([
      expect.objectContaining({
        kind: 'imported',
        alias: 'wiki',
        projectId: wikiId,
      }),
    ]);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'lists nothing when the state folder cannot be searched',
    async () => {
      const { contentRoot } = await folderBrain('wiki');
      const importedId = await importFolder(contentRoot);
      await recordImportedBrain({
        projectsRoot: brainsRoot(),
        projectId: importedId,
        contentRoot,
      });
      await chmod(stateRoot, 0o000);
      try {
        expect(discoverLocalBrains({ stateRoot })).toEqual([]);
        expect(lookupLocalBrain(randomUUID(), { stateRoot })).toEqual({
          kind: 'unreadable',
          detail: expect.stringContaining('EACCES'),
        });
      } finally {
        await chmod(stateRoot, 0o700);
      }
    },
  );

  test.skipIf(process.platform === 'win32')(
    'refuses a brains link it cannot follow instead of reading the projects folder',
    async () => {
      const { contentRoot } = await folderBrain('wiki');
      const importedId = await importFolder(contentRoot);
      await recordImportedBrain({
        projectsRoot: brainsRoot(),
        projectId: importedId,
        contentRoot,
      });
      await rename(brainsRoot(), join(stateRoot, 'projects'));
      expect(lookupLocalBrain(importedId, { stateRoot })).toMatchObject({
        kind: 'imported',
        alias: 'wiki',
      });

      await symlink('brains', join(stateRoot, 'brains'));
      expect(discoverLocalBrains({ stateRoot })).toEqual([]);
      expect(lookupLocalBrain(importedId, { stateRoot })).toEqual({
        kind: 'unreadable',
        detail: expect.stringContaining('ELOOP'),
      });
    },
  );

  test('listing writes nothing, and an unnamed import is a notice until the backfill names it', async () => {
    const { projectRoot: brainRoot, contentRoot } = await folderBrain('docs-site');
    const importedId = await importFolder(contentRoot);
    const store = join(brainsRoot(), importedId);
    const before = await readdir(store);
    const database = await readFile(join(store, 'project.sqlite'));
    const [unnamed] = discoverLocalBrains({ stateRoot });
    expect(unnamed).toMatchObject({ kind: 'unavailable', reason: 'not-yet-named' });
    expect(
      (await readdir(store)).filter((name) => !name.endsWith('-shm') && !name.endsWith('-wal')),
    ).toEqual(before);
    expect(await readFile(join(store, 'project.sqlite'))).toEqual(database);

    const backfill = await backfillLocalBrainMetadata({ stateRoot });
    expect(backfill).toEqual({ named: 1, failed: [] });
    expect(discoverLocalBrains({ stateRoot })).toEqual([
      expect.objectContaining({
        kind: 'imported',
        alias: 'docs-site',
        projectRoot: brainRoot,
        contentRoot,
      }),
    ]);
  });

  test('an imported brain that holds its own name is not a naming candidate, and one with no name is', async () => {
    const named = await folderBrain('wiki');
    await importFolder(named.contentRoot);
    await backfillLocalBrainMetadata({ stateRoot });
    const unnamed = await folderBrain('notes');
    const unnamedId = await importFolder(unnamed.contentRoot);

    expect(localBrainNameCandidates({ stateRoot })).toEqual([
      { projectId: unnamedId, rootPath: unnamed.contentRoot },
    ]);
  });

  test('naming from a checked entry passes over a brain whose folder changed after the check, and a check of its new folder names it', async () => {
    const { contentRoot } = await folderBrain('travel');
    const importedId = await importFolder(contentRoot);
    const checked = checkedImport(importedId);
    expect(checked.entry).toMatchObject({
      projectId: importedId,
      reason: 'not-yet-named',
      contentRoot,
    });
    const moved = join(base, 'travel-moved');
    await useEarlierFolderLocator(contentRoot);
    await rename(contentRoot, moved);
    expect(await importFolder(moved)).toBe(importedId);

    expect(await backfillLocalBrainMetadata({ stateRoot, checked: [checked] })).toEqual({
      named: 0,
      failed: [],
    });
    const rechecked = checkedImport(importedId);
    expect(rechecked.entry).toMatchObject({
      projectId: importedId,
      reason: 'not-yet-named',
      contentRoot: moved,
    });

    expect(await backfillLocalBrainMetadata({ stateRoot, checked: [rechecked] })).toEqual({
      named: 1,
      failed: [],
    });
    expect(discoverLocalBrains({ stateRoot })).toEqual([
      expect.objectContaining({ kind: 'imported', projectId: importedId, contentRoot: moved }),
    ]);
  });

  async function importsForHeldRead(held: 'earlier' | 'later' | 'shared') {
    async function unnamed(alias: string) {
      const { contentRoot } = await folderBrain(alias);
      return { alias, contentRoot, projectId: await importFolder(contentRoot) };
    }
    const one = await unnamed('handbook');
    const two = await unnamed('notes');
    const [earlier, later] = one.projectId < two.projectId ? [one, two] : [two, one];
    if (held === 'later') return { slow: later, gated: earlier, others: [] };
    const three = await unnamed('drafts');
    if (held === 'earlier') {
      if (three.projectId < earlier.projectId)
        return { slow: three, gated: earlier, others: [later] };
      if (three.projectId < later.projectId)
        return { slow: earlier, gated: three, others: [later] };
      return { slow: earlier, gated: later, others: [three] };
    }
    const [replacement, healthy] =
      later.projectId < three.projectId ? [later, three] : [three, later];
    await useEarlierFolderLocator(earlier.contentRoot);
    await rename(earlier.contentRoot, join(base, 'old-folder'));
    await useEarlierFolderLocator(replacement.contentRoot);
    await rename(replacement.contentRoot, earlier.contentRoot);
    expect(await importFolder(earlier.contentRoot)).toBe(replacement.projectId);
    expect(localBrainEntry(earlier.projectId, { stateRoot })).toMatchObject({
      reason: 'folder-changed',
      contentRoot: earlier.contentRoot,
    });
    expect(lookupLocalBrain(replacement.projectId, { stateRoot })).toMatchObject({
      kind: 'imported',
      contentRoot: earlier.contentRoot,
    });
    return { slow: { ...earlier, projectId: replacement.projectId }, gated: healthy, others: [] };
  }

  test.for([
    { when: 'before', folder: 'another', held: 'earlier' },
    { when: 'after', folder: 'another', held: 'earlier' },
    { when: 'before', folder: 'a higher-sorting', held: 'later' },
    { when: 'before', folder: 'a reimported', held: 'shared' },
  ] as const)(
    "names a reachable import $when $folder folder's pending read is released",
    async ({ when, held }, { signal }) => {
      const { slow, gated, others } = await importsForHeldRead(held);
      const healthy = [gated, ...others];
      const healthyEntries = () =>
        healthy.map(({ projectId: brainId }) => localBrainEntry(brainId, { stateRoot }));
      const unnamed = healthy.map(({ projectId: brainId }) =>
        expect.objectContaining({ projectId: brainId, reason: 'not-yet-named' }),
      );
      expect(localBrainEntry(slow.projectId, { stateRoot })).toMatchObject({
        projectId: slow.projectId,
        reason: 'not-yet-named',
      });
      expect(healthyEntries()).toEqual(unnamed);

      const heldRead = new URL('./held-locator-read.test-helper.ts', import.meta.url);
      heldRead.searchParams.set('held', brainLocatorPath(slow.contentRoot));
      heldRead.searchParams.set('gated', brainLocatorPath(gated.contentRoot));
      const child = fork(
        new URL('./held-locator-backfill.test-helper.ts', import.meta.url),
        [stateRoot],
        {
          cwd: base,
          execArgv: ['--no-wasm-code-gc', '--import', heldRead.href],
          env: testHomeEnvironment({
            home: homedir(),
            environment: {
              OPENKNOWLEDGE_CHANNEL: resolveDesktopProductName(),
              OTEL_SDK_DISABLED: 'true',
              PATH: process.env.PATH,
              SystemRoot: process.env.SystemRoot,
            },
          }),
          stdio: ['ignore', 'ignore', 'inherit', 'ipc', 'pipe', 'pipe', 'pipe'],
          signal,
        },
      );
      const closed = once(child, 'close');
      const [release, heldReads, gate] = [child.stdio.at(4), child.stdio.at(5), child.stdio.at(6)];
      if (!release || !heldReads || !gate)
        throw new Error('The backfill needs its release, held-read and gate pipes');
      try {
        const heldRead = await Promise.race([
          once(heldReads, 'data').then(() => 'held' as const),
          closed.then(() => 'finished without reading it' as const),
          once(AbortSignal.timeout(10_000), 'abort').then(() => 'not begun within 10 s' as const),
        ]);
        expect(heldRead, 'the backfill began reading the held locator').toBe('held');
        expect(healthyEntries()).toEqual(unnamed);
        if (when === 'after') release.destroy();
        gate.destroy();
        await expect
          .poll(healthyEntries, {
            timeout: 10_000,
            message:
              when === 'before'
                ? 'every healthy import is named while the other folder is held'
                : "every healthy import is named after the other folder's read was released",
          })
          .toEqual(
            healthy.map(({ projectId: brainId, alias }) =>
              expect.objectContaining({ kind: 'imported', projectId: brainId, alias }),
            ),
          );
        if (when === 'before')
          expect(child.exitCode, 'the backfill still waits on the held folder').toBeNull();
      } finally {
        release.destroy();
        gate.destroy();
        expect(await closed).toEqual([0, null]);
      }
    },
  );

  test('startup naming discards a check whose binding changed while it was pending and names the brain at the next pass', async ({
    signal,
  }) => {
    const { projectRoot: brainRoot, contentRoot } = await folderBrain('activating');
    const brain = await openLocalBrain({
      projectDir: brainRoot,
      folder: contentRoot,
      stateRoot,
      checkFirstImportLater: true,
    });
    opened.push(brain);
    const { projectId: brainId, firstImportCheck } = brain;
    if (!firstImportCheck) throw new Error('Expected a first import still checking');
    await recordImportedBrain({ projectsRoot: brainsRoot(), projectId: brainId, contentRoot });
    await releaseLocalAliases(brainsRoot(), brainId);
    const lockDir = resolveLockDir(brainRoot);
    serverLock(lockDir, brainRoot, 4321);
    const bindingStates = () => {
      const inspection = inspectLocalStore(brainDatabasePath(stateRoot, brainId));
      return inspection.ok ? inspection.bindings.map(({ state }) => state) : inspection.reason;
    };
    expect(bindingStates()).toEqual(['preparing']);
    expect(localBrainEntry(brainId, { stateRoot })).toMatchObject({ reason: 'not-yet-named' });

    const heldRead = new URL('./held-locator-read.test-helper.ts', import.meta.url);
    heldRead.searchParams.set('held', join(lockDir, 'server.lock'));
    const child = fork(
      new URL('./held-locator-backfill.test-helper.ts', import.meta.url),
      [stateRoot],
      {
        cwd: base,
        execArgv: ['--no-wasm-code-gc', '--import', heldRead.href],
        env: testHomeEnvironment({
          home: homedir(),
          environment: {
            OPENKNOWLEDGE_CHANNEL: resolveDesktopProductName(),
            OTEL_SDK_DISABLED: 'true',
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
          },
        }),
        stdio: ['ignore', 'ignore', 'inherit', 'ipc', 'pipe', 'pipe'],
        signal,
      },
    );
    const closed = once(child, 'close');
    const [release, heldReads] = [child.stdio.at(4), child.stdio.at(5)];
    if (!release || !heldReads)
      throw new Error('The backfill needs its release and held-read pipes');
    try {
      const held = await Promise.race([
        once(heldReads, 'data').then(() => 'held' as const),
        closed.then(() => 'finished without reading it' as const),
        once(AbortSignal.timeout(10_000), 'abort').then(() => 'not begun within 10 s' as const),
      ]);
      expect(held, 'the backfill began reading the held server lock').toBe('held');
      await firstImportCheck.finish();
      expect(bindingStates(), 'the first import finished while its check was pending').toEqual([
        'active',
      ]);
    } finally {
      release.destroy();
      expect(await closed).toEqual([0, null]);
    }
    expect(
      aliasClaimOwner(brainsRoot(), 'activating'),
      'the pass named nothing from the check of the earlier binding',
    ).toBeUndefined();
    expect(localBrainEntry(brainId, { stateRoot })).toMatchObject({ reason: 'not-yet-named' });

    expect(await backfillLocalBrainMetadata({ stateRoot })).toEqual({ named: 1, failed: [] });
    expect(localBrainEntry(brainId, { stateRoot })).toMatchObject({
      kind: 'imported',
      projectId: brainId,
      alias: 'activating',
    });
  });

  test('naming from a checked entry claims no name once the binding it was checked against has changed, and a check of the current binding names it', async () => {
    const { projectRoot: brainRoot, contentRoot } = await folderBrain('activating');
    const brain = await openLocalBrain({
      projectDir: brainRoot,
      folder: contentRoot,
      stateRoot,
      checkFirstImportLater: true,
    });
    opened.push(brain);
    const { projectId: brainId, firstImportCheck } = brain;
    if (!firstImportCheck) throw new Error('Expected a first import still checking');
    await recordImportedBrain({ projectsRoot: brainsRoot(), projectId: brainId, contentRoot });
    await releaseLocalAliases(brainsRoot(), brainId);
    serverLock(resolveLockDir(brainRoot), brainRoot, 4321);
    const bindingStates = () => {
      const inspection = inspectLocalStore(brainDatabasePath(stateRoot, brainId));
      return inspection.ok ? inspection.bindings.map(({ state }) => state) : inspection.reason;
    };
    const checked = checkedImport(brainId);
    expect(checked.entry).toMatchObject({ reason: 'not-yet-named', contentRoot });
    expect(bindingStates()).toEqual(['preparing']);
    await firstImportCheck.finish();
    expect(bindingStates(), 'the first import finished after its check').toEqual(['active']);

    expect(await backfillLocalBrainMetadata({ stateRoot, checked: [checked] })).toEqual({
      named: 0,
      failed: [],
    });
    expect(
      aliasClaimOwner(brainsRoot(), 'activating'),
      'nothing is named from the check of the earlier binding',
    ).toBeUndefined();

    expect(
      await backfillLocalBrainMetadata({ stateRoot, checked: [checkedImport(brainId)] }),
    ).toEqual({
      named: 1,
      failed: [],
    });
    expect(localBrainEntry(brainId, { stateRoot })).toMatchObject({
      kind: 'imported',
      projectId: brainId,
      alias: 'activating',
    });
  });

  test.each([
    ['replaced', 'folder-changed'],
    ['converting', 'converted'],
    ['newer', 'folder-newer-release'],
  ] as const)('startup naming leaves a %s import unclaimed', async (condition, reason) => {
    const { contentRoot } = await folderBrain('stale');
    const id = await importFolder(contentRoot);
    const healthy = await folderBrain('handbook');
    const healthyId = await importFolder(healthy.contentRoot);
    if (condition === 'replaced') {
      await useEarlierFolderLocator(contentRoot);
      await rename(contentRoot, join(base, 'earlier-folder'));
      await folderBrain('stale');
    } else if (condition === 'converting') {
      await markBrainConverting(contentRoot, {
        stateRoot,
        projectUrl: 'https://example.test/acme/stale',
        cloudProjectId: 'cloud-stale',
        attemptId: 'move-stale',
      });
    } else {
      const path = brainLocatorPath(contentRoot);
      const marker = JSON.parse(await readFile(path, 'utf8'));
      await writeFile(path, JSON.stringify({ ...marker, formatVersion: 4 }));
    }
    expect(localBrainEntry(id, { stateRoot })).toMatchObject({ projectId: id, reason });

    await backfillLocalBrainMetadata({ stateRoot });
    expect(localBrainEntry(healthyId, { stateRoot })).toMatchObject({
      kind: 'imported',
      projectId: healthyId,
      alias: 'handbook',
    });
    expect(lookupLocalBrain(id, { stateRoot })).toEqual({
      kind: 'imported',
      projectId: id,
      contentRoot,
    });
    expect(await readdir(join(brainsRoot(), '.aliases'))).toEqual(['handbook']);
  });

  test('startup naming restores a missing claim for a serving first import and leaves an unfinished one unclaimed', async () => {
    const serving = await firstOpenStillChecking('serving');
    const idle = await firstOpenStillChecking('unfinished');
    await releaseLocalAliases(brainsRoot(), serving.projectId);
    await releaseLocalAliases(brainsRoot(), idle.projectId);
    serverLock(serving.lockDir, serving.projectRoot, 4321);
    expect(localBrainEntry(serving.projectId, { stateRoot })).toMatchObject({
      reason: 'not-yet-named',
    });
    expect(localBrainEntry(idle.projectId, { stateRoot })).toMatchObject({
      reason: 'import-incomplete',
    });

    await backfillLocalBrainMetadata({ stateRoot });
    expect(localBrainEntry(serving.projectId, { stateRoot })).toMatchObject({
      projectId: serving.projectId,
      kind: 'imported',
      opening: true,
      alias: 'serving',
    });
    expect(aliasClaimOwner(brainsRoot(), 'serving')).toBe(serving.projectId);
    expect(aliasClaimOwner(brainsRoot(), 'unfinished')).toBeUndefined();
  });

  test('startup naming repairs a foreign claim without taking the established alias', async () => {
    const first = await folderBrain('one/notes');
    const firstId = await importFolder(first.contentRoot);
    await recordImportedBrain({
      projectsRoot: brainsRoot(),
      projectId: firstId,
      contentRoot: first.contentRoot,
    });
    await releaseLocalAliases(brainsRoot(), firstId);
    const owner = await folderBrain('two/notes');
    const ownerId = await importFolder(owner.contentRoot);
    await recordImportedBrain({
      projectsRoot: brainsRoot(),
      projectId: ownerId,
      contentRoot: owner.contentRoot,
    });
    expect(localBrainEntry(firstId, { stateRoot })).toMatchObject({
      reason: 'not-yet-named',
      alias: 'notes',
    });
    expect(localBrainEntry(ownerId, { stateRoot })).toMatchObject({
      kind: 'imported',
      alias: 'notes',
    });

    expect(await backfillLocalBrainMetadata({ stateRoot })).toEqual({ named: 1, failed: [] });
    expect(localBrainEntry(firstId, { stateRoot })).toMatchObject({
      kind: 'imported',
      projectId: firstId,
      alias: expect.stringMatching(/^notes-/),
    });
    expect(localBrainEntry(ownerId, { stateRoot })).toMatchObject({
      kind: 'imported',
      projectId: ownerId,
      alias: 'notes',
    });
    expect(await backfillLocalBrainMetadata({ stateRoot })).toEqual({ named: 0, failed: [] });
  });

  test('startup naming reports a failed metadata write for its brain and names a healthy neighbor', async () => {
    const blocked = await folderBrain('blocked');
    const blockedId = await importFolder(blocked.contentRoot);
    const healthy = await folderBrain('healthy');
    const healthyId = await importFolder(healthy.contentRoot);
    await mkdir(join(brainsRoot(), blockedId, 'local.json'));
    expect(localBrainEntry(blockedId, { stateRoot })).toMatchObject({ reason: 'not-yet-named' });

    const result = await backfillLocalBrainMetadata({ stateRoot });
    expect(localBrainEntry(healthyId, { stateRoot })).toMatchObject({
      kind: 'imported',
      projectId: healthyId,
      alias: 'healthy',
    });
    expect(result).toEqual({
      named: 1,
      failed: [
        {
          projectId: blockedId,
          message: expect.stringMatching(/\S/),
          code: expect.stringMatching(/^E[A-Z]+$/),
        },
      ],
    });
  });

  test('startup naming names every eligible import when imports outnumber the folder readers', async () => {
    const independent: { alias: string; projectId: string }[] = [];
    for (const alias of ['atlas', 'beacon', 'compass']) {
      const { contentRoot } = await folderBrain(alias);
      independent.push({ alias, projectId: await importFolder(contentRoot) });
    }
    const shared = await folderBrain('shared');
    const staleId = await importFolder(shared.contentRoot);
    const moved = await folderBrain('moved');
    const replacementId = await importFolder(moved.contentRoot);
    await useEarlierFolderLocator(shared.contentRoot);
    await rename(shared.contentRoot, join(base, 'shared-before'));
    await useEarlierFolderLocator(moved.contentRoot);
    await rename(moved.contentRoot, shared.contentRoot);
    expect(await importFolder(shared.contentRoot)).toBe(replacementId);
    expect(localBrainEntry(staleId, { stateRoot })).toMatchObject({
      reason: 'folder-changed',
      contentRoot: shared.contentRoot,
    });

    expect(await backfillLocalBrainMetadata({ stateRoot })).toEqual({ named: 4, failed: [] });
    for (const { alias, projectId: brainId } of independent)
      expect(localBrainEntry(brainId, { stateRoot })).toMatchObject({
        kind: 'imported',
        projectId: brainId,
        alias,
      });
    expect(localBrainEntry(replacementId, { stateRoot })).toMatchObject({
      kind: 'imported',
      projectId: replacementId,
      alias: 'shared',
    });
    expect(localBrainEntry(staleId, { stateRoot })).toMatchObject({ reason: 'folder-changed' });
  });

  test('a moved folder stays listed as unavailable instead of disappearing or retargeting', async () => {
    const { contentRoot } = await folderBrain('travel');
    const importedId = await importFolder(contentRoot);
    await backfillLocalBrainMetadata({ stateRoot });
    await rename(contentRoot, join(base, 'travel-moved'));
    expect(discoverLocalBrains({ stateRoot })).toEqual([
      expect.objectContaining({
        kind: 'unavailable',
        reason: 'folder-missing',
        projectId: importedId,
        name: 'travel',
        alias: 'travel',
      }),
    ]);
  });

  test('a moved folder reconnects to its brain once it is opened from its new location', async () => {
    const { contentRoot } = await folderBrain('travel');
    const importedId = await importFolder(contentRoot);
    await backfillLocalBrainMetadata({ stateRoot });
    const moved = join(base, 'travel-moved');
    await useEarlierFolderLocator(contentRoot);
    await rename(contentRoot, moved);
    expect(await importFolder(moved)).toBe(importedId);

    expect(discoverLocalBrains({ stateRoot })).toEqual([
      expect.objectContaining({
        kind: 'imported',
        projectId: importedId,
        alias: 'travel',
        contentRoot: moved,
        projectRoot: moved,
      }),
    ]);
  });

  test('a folder restored with its earlier locator at its recorded path with a new inode is still listed', async () => {
    const { contentRoot } = await folderBrain('restored');
    const importedId = await importFolder(contentRoot);
    await backfillLocalBrainMetadata({ stateRoot });
    await useEarlierFolderLocator(contentRoot);
    const backup = join(base, 'backup');
    await cp(contentRoot, backup, { recursive: true });
    await rm(contentRoot, { recursive: true });
    await rename(backup, contentRoot);

    expect(discoverLocalBrains({ stateRoot })).toEqual([
      expect.objectContaining({ kind: 'imported', projectId: importedId, contentRoot }),
    ]);
  });

  test('an unrelated folder at the recorded path is listed as changed, not as the brain', async () => {
    const { contentRoot } = await folderBrain('replaced');
    const importedId = await importFolder(contentRoot);
    await backfillLocalBrainMetadata({ stateRoot });
    await rename(contentRoot, join(base, 'replaced-moved'));
    await mkdir(contentRoot);
    await writeFile(join(contentRoot, 'other.md'), '# other\n');

    expect(discoverLocalBrains({ stateRoot })).toEqual([
      expect.objectContaining({
        kind: 'unavailable',
        reason: 'folder-changed',
        projectId: importedId,
      }),
    ]);
  });

  test('a folder whose brain marker does not parse is listed as unreadable, not as gone or as the brain', async () => {
    const { contentRoot } = await folderBrain('damaged');
    const importedId = await importFolder(contentRoot);
    await backfillLocalBrainMetadata({ stateRoot });
    await writeFile(brainLocatorPath(contentRoot), '{');

    expect(discoverLocalBrains({ stateRoot })).toEqual([
      expect.objectContaining({
        kind: 'unavailable',
        reason: 'marker-unreadable',
        projectId: importedId,
      }),
    ]);
  });

  test('a folder a newer release opened is a newer-release notice, the rest of the scan still lists, and a converged folder lists', async () => {
    const ordinary = await folderBrain('wiki');
    const ordinaryId = await importFolder(ordinary.contentRoot);
    const converged = await folderBrain('converged');
    const convergedId = await importFolder(converged.contentRoot);
    await backfillLocalBrainMetadata({ stateRoot });
    const locatorPath = brainLocatorPath(converged.contentRoot);
    const { generation } = JSON.parse(await readFile(locatorPath, 'utf8'));
    await writeFile(
      locatorPath,
      JSON.stringify({ formatVersion: 4, projectId: convergedId, generation }),
    );

    const entries = discoverLocalBrains({ stateRoot });
    expect(entries).toHaveLength(2);
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'imported', projectId: ordinaryId, alias: 'wiki' }),
        {
          kind: 'unavailable',
          directory: join(brainsRoot(), convergedId),
          reason: 'folder-newer-release',
          message:
            'A local brain was opened by a newer OpenKnowledge version; update OpenKnowledge to use it.',
          projectId: convergedId,
          alias: 'converged',
          name: 'converged',
          description: '',
          createdAt: recordedCreatedAt(convergedId),
          contentRoot: converged.contentRoot,
        },
      ]),
    );

    await writeFile(
      locatorPath,
      JSON.stringify({ formatVersion: 3, projectId: convergedId, generation }),
    );
    expect(discoverLocalBrains({ stateRoot })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'imported', projectId: convergedId, alias: 'converged' }),
      ]),
    );
  });

  test('a folder whose first open is still checking lists as an opening import while its host serves it', async () => {
    const {
      projectRoot: brainRoot,
      contentRoot,
      projectId: brainId,
      lockDir,
    } = await firstOpenStillChecking('handbook');
    serverLock(lockDir, brainRoot, 4321);
    expect(discoverLocalBrains({ stateRoot })).toEqual([
      {
        kind: 'imported',
        scope: 'this-device',
        alias: 'handbook',
        name: 'handbook',
        description: '',
        projectId: brainId,
        directory: join(brainsRoot(), brainId),
        databasePath: join(brainsRoot(), brainId, 'project.sqlite'),
        contentRoot,
        projectRoot: brainRoot,
        lockDir,
        opening: true,
        createdAt: recordedCreatedAt(brainId),
      },
    ]);
  });

  test.each(Object.keys(lockStatesWithNoServingHost))(
    'a folder whose first open did not finish stays import-incomplete with %s',
    async (state) => {
      const {
        projectRoot: brainRoot,
        contentRoot,
        projectId: brainId,
        lockDir,
      } = await firstOpenStillChecking('handbook');
      await lockStatesWithNoServingHost[state]?.(lockDir, brainRoot);
      expect(discoverLocalBrains({ stateRoot })).toEqual([
        expect.objectContaining({
          kind: 'unavailable',
          reason: 'import-incomplete',
          projectId: brainId,
          alias: 'handbook',
          message: `The folder ${contentRoot} has not finished importing; open it in OpenKnowledge to finish.`,
        }),
      ]);
    },
  );

  test('a store from a newer version and a damaged one are notices, not silence', async () => {
    const newer = join(brainsRoot(), randomUUID());
    await mkdir(newer, { recursive: true });
    const db = openNodeSqliteDb(join(newer, 'project.sqlite'));
    await applyLocalProjectMigrations(db);
    await db.query('INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)', [
      'future',
      Number.MAX_SAFE_INTEGER,
    ]);
    db.close();
    const damaged = join(brainsRoot(), randomUUID());
    await mkdir(damaged);
    await writeFile(join(damaged, 'project.sqlite'), 'this is not a database file at all, sorry');
    const reasons = discoverLocalBrains({ stateRoot }).map((entry) =>
      entry.kind === 'unavailable' ? entry.reason : entry.kind,
    );
    expect(reasons.sort()).toEqual(['newer-schema', 'unreadable-database']);
  });
});

describe('lookupLocalBrain', () => {
  test('finds a folder brain by its id, past an unrelated broken folder', async () => {
    const { contentRoot } = await folderBrain('wiki');
    const importedId = await importFolder(contentRoot);
    await recordImportedBrain({
      projectsRoot: brainsRoot(),
      projectId: importedId,
      contentRoot,
    });
    const broken = join(brainsRoot(), 'broken');
    await mkdir(broken);
    await writeFile(join(broken, 'project.json'), '{');

    expect(lookupLocalBrain(importedId, { stateRoot })).toEqual({
      kind: 'imported',
      projectId: importedId,
      contentRoot,
      alias: 'wiki',
    });
  });

  test('gives the folder its record names for brains the listing refuses: a moved folder, and an unfinished first import with no name yet', async () => {
    const travel = await folderBrain('travel');
    const movedId = await importFolder(travel.contentRoot);
    await backfillLocalBrainMetadata({ stateRoot });
    await rename(travel.contentRoot, join(base, 'travel-moved'));
    const handbook = await folderBrain('handbook');
    const unfinished = await openLocalBrain({
      projectDir: handbook.projectRoot,
      folder: handbook.contentRoot,
      stateRoot,
      checkFirstImportLater: true,
    });
    const unfinishedId = unfinished.projectId;
    unfinished.close();
    expect(discoverLocalBrains({ stateRoot })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ projectId: movedId, reason: 'folder-missing' }),
        expect.objectContaining({ projectId: unfinishedId, reason: 'import-incomplete' }),
      ]),
    );

    expect(lookupLocalBrain(movedId, { stateRoot })).toEqual({
      kind: 'imported',
      projectId: movedId,
      contentRoot: travel.contentRoot,
      alias: 'travel',
    });
    expect(lookupLocalBrain(unfinishedId, { stateRoot })).toEqual({
      kind: 'imported',
      projectId: unfinishedId,
      contentRoot: handbook.contentRoot,
    });
  });

  test('an id nothing here carries is absent, before and after brains exist, and so is one outside the id format', async () => {
    expect(lookupLocalBrain(randomUUID(), { stateRoot })).toEqual({ kind: 'absent' });
    const { contentRoot } = await folderBrain('wiki');
    const importedId = await importFolder(contentRoot);

    expect(lookupLocalBrain(randomUUID(), { stateRoot })).toEqual({ kind: 'absent' });
    expect(lookupLocalBrain(importedId.toUpperCase(), { stateRoot })).toEqual({
      kind: 'absent',
    });
  });

  test('a database with no binding row for the brain is unbound', async () => {
    const brainId = randomUUID();
    const directory = join(brainsRoot(), brainId);
    await mkdir(directory, { recursive: true });
    const db = openNodeSqliteDb(join(directory, 'project.sqlite'));
    await applyLocalProjectMigrations(db);
    db.close();

    expect(lookupLocalBrain(brainId, { stateRoot })).toEqual({ kind: 'unbound' });
  });

  test('brn_ brain ids are found like uuids, and other kinds of id are absent', async () => {
    const { contentRoot } = await folderBrain('wiki');
    const brainId = await importFolder(contentRoot);
    await recordImportedBrain({
      projectsRoot: brainsRoot(),
      projectId: brainId,
      contentRoot,
    });
    const unboundId = 'brn_01h455vb4pex5vsknk084sn02r';
    const directory = join(brainsRoot(), unboundId);
    await mkdir(directory, { recursive: true });
    const db = openNodeSqliteDb(join(directory, 'project.sqlite'));
    await applyLocalProjectMigrations(db);
    db.close();

    expect(brainId.startsWith('brn_')).toBe(true);
    expect(lookupLocalBrain(brainId, { stateRoot })).toEqual({
      kind: 'imported',
      projectId: brainId,
      contentRoot,
      alias: 'wiki',
    });
    expect(lookupLocalBrain(unboundId, { stateRoot })).toEqual({ kind: 'unbound' });
    expect(lookupLocalBrain('doc_01h455vb4pex5vsknk084sn02q', { stateRoot })).toEqual({
      kind: 'absent',
    });
    expect(lookupLocalBrain(brainId.toUpperCase(), { stateRoot })).toEqual({ kind: 'absent' });
  });

  test('a database this build cannot read is unreadable with its cause, for a damaged store and for a refused SQLite binding', async () => {
    const damagedId = randomUUID();
    await mkdir(join(brainsRoot(), damagedId), { recursive: true });
    await writeFile(
      join(brainsRoot(), damagedId, 'project.sqlite'),
      'this is not a database file at all, sorry',
    );
    const { contentRoot } = await folderBrain('wiki');
    const importedId = await importFolder(contentRoot);

    expect(lookupLocalBrain(damagedId, { stateRoot })).toEqual({
      kind: 'unreadable',
      detail: expect.stringContaining('not a database'),
    });
    expect(
      lookupLocalBrain(importedId, { stateRoot, nativeBindingRoot: join(base, 'no-such-root') }),
    ).toEqual({ kind: 'unreadable', detail: expect.stringContaining('manifest.json') });
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    "the id's own record folder or the projects folder, when this user cannot read it, is unreadable with the cause, not absent, while the listing still leaves it out",
    async () => {
      const { contentRoot } = await folderBrain('wiki');
      const importedId = await importFolder(contentRoot);
      const unreadable = { kind: 'unreadable', detail: expect.stringContaining('EACCES') };
      for (const [folder, brainId] of [
        [join(brainsRoot(), importedId), importedId],
        [brainsRoot(), randomUUID()],
      ] as const) {
        await chmod(folder, 0o000);
        try {
          expect(lookupLocalBrain(brainId, { stateRoot })).toEqual(unreadable);
          expect(discoverLocalBrains({ stateRoot })).toEqual([]);
        } finally {
          await chmod(folder, 0o700);
        }
      }
    },
  );

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    "an id's own record folder that this user cannot read is an unavailable entry with the cause, not absent",
    async () => {
      const { contentRoot } = await folderBrain('wiki');
      const importedId = await importFolder(contentRoot);
      const folder = join(brainsRoot(), importedId);
      await chmod(folder, 0o000);
      try {
        expect(localBrainEntry(importedId, { stateRoot })).toMatchObject({
          kind: 'unavailable',
          projectId: importedId,
          message: expect.stringContaining('EACCES'),
        });
      } finally {
        await chmod(folder, 0o700);
      }
    },
  );

  test('legacy database-only brains surface end-of-support or Cloud conversion and UUID-named ones are never admitted as imported folders', async () => {
    const legacyId = randomUUID();
    const legacyDir = join(brainsRoot(), 'legacy-notes');
    await mkdir(legacyDir, { recursive: true });
    await writeFile(
      join(legacyDir, 'project.json'),
      JSON.stringify({ version: 1, name: 'legacy-notes', projectId: legacyId }),
    );
    await writeFile(join(legacyDir, 'project.sqlite'), 'legacy-db');

    const convertedId = randomUUID();
    const convertedDir = join(brainsRoot(), 'moved-notes');
    await mkdir(convertedDir, { recursive: true });
    await writeFile(
      join(convertedDir, 'project.json'),
      JSON.stringify({
        version: 2,
        name: 'moved-notes',
        projectId: convertedId,
        conversion: {
          state: 'converted',
          projectUrl: 'https://cloud.example/acme/moved-notes',
          cloudProjectId: 'brn_cloud_moved',
          attemptId: 'att-1',
          at: '2026-11-01T00:00:00.000Z',
        },
      }),
    );

    const uuidAlias = randomUUID();
    const uuidNamedDir = join(brainsRoot(), uuidAlias);
    await mkdir(uuidNamedDir, { recursive: true });
    await writeFile(
      join(uuidNamedDir, 'project.json'),
      JSON.stringify({ version: 1, name: uuidAlias, projectId: uuidAlias }),
    );
    await writeFile(join(uuidNamedDir, 'project.sqlite'), 'uuid-named-legacy-db');

    const entries = discoverLocalBrains({ stateRoot });
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'unavailable',
          reason: 'legacy-database-only',
          alias: 'legacy-notes',
          projectId: legacyId,
          directory: legacyDir,
          message: expect.stringContaining(legacyDir),
        }),
        expect.objectContaining({
          kind: 'unavailable',
          reason: 'converted',
          alias: 'moved-notes',
          projectId: convertedId,
          projectUrl: 'https://cloud.example/acme/moved-notes',
          conversionState: 'converted',
        }),
        expect.objectContaining({
          kind: 'unavailable',
          reason: 'legacy-database-only',
          alias: uuidAlias,
          projectId: uuidAlias,
          directory: uuidNamedDir,
        }),
      ]),
    );
    expect(entries.some((entry) => entry.kind === 'imported')).toBe(false);

    expect(lookupLocalBrain(legacyId, { stateRoot })).toEqual({
      kind: 'legacy-database-only',
      projectId: legacyId,
      alias: 'legacy-notes',
      directory: legacyDir,
    });
    expect(lookupLocalBrain(convertedId, { stateRoot })).toEqual({
      kind: 'converted',
      projectId: convertedId,
      alias: 'moved-notes',
      directory: convertedDir,
      conversion: {
        state: 'converted',
        projectUrl: 'https://cloud.example/acme/moved-notes',
        cloudProjectId: 'brn_cloud_moved',
        attemptId: 'att-1',
        at: '2026-11-01T00:00:00.000Z',
      },
    });
    expect(lookupLocalBrain(uuidAlias, { stateRoot })).toEqual({
      kind: 'legacy-database-only',
      projectId: uuidAlias,
      alias: uuidAlias,
      directory: uuidNamedDir,
    });
  });

  test('legacy metadata enforces versioned schema and directory-name match, distinguishes unreadable from absent, and scans separate projects/ alongside brains/', async () => {
    const separateBrainsRoot = join(stateRoot, 'projects');
    const convertedInBrainsId = randomUUID();
    const convertedInBrainsDir = join(separateBrainsRoot, 'moved-separate');
    await mkdir(convertedInBrainsDir, { recursive: true });
    await writeFile(
      join(convertedInBrainsDir, 'project.json'),
      JSON.stringify({
        version: 2,
        name: 'moved-separate',
        projectId: convertedInBrainsId,
        conversion: {
          state: 'converted',
          projectUrl: 'https://cloud.example/acme/moved-separate',
          cloudProjectId: 'brn_cloud_separate',
          attemptId: 'att-sep',
          at: '2026-11-02T00:00:00.000Z',
        },
      }),
    );

    const brokenV2Id = randomUUID();
    const v2MissingConversionDir = join(brainsRoot(), 'broken-v2');
    await mkdir(v2MissingConversionDir, { recursive: true });
    await writeFile(
      join(v2MissingConversionDir, 'project.json'),
      JSON.stringify({ version: 2, name: 'broken-v2', projectId: brokenV2Id }),
    );

    const mismatchedNameId = randomUUID();
    const mismatchedNameDir = join(brainsRoot(), 'wrong-dir');
    await mkdir(mismatchedNameDir, { recursive: true });
    await writeFile(
      join(mismatchedNameDir, 'project.json'),
      JSON.stringify({ version: 1, name: 'other-name', projectId: mismatchedNameId }),
    );

    expect(lookupLocalBrain(brokenV2Id, { stateRoot })).toMatchObject({
      kind: 'unreadable',
    });
    expect(lookupLocalBrain(mismatchedNameId, { stateRoot })).toMatchObject({
      kind: 'unreadable',
    });
    expect(lookupLocalBrain(randomUUID(), { stateRoot })).toEqual({ kind: 'absent' });

    const damagedShadowDir = join(brainsRoot(), 'damaged-shadow');
    await mkdir(damagedShadowDir, { recursive: true });
    await writeFile(
      join(damagedShadowDir, 'project.json'),
      JSON.stringify({ version: 2, name: 'damaged-shadow', projectId: convertedInBrainsId }),
    );

    const malformedDir = join(brainsRoot(), 'malformed-legacy');
    await mkdir(malformedDir, { recursive: true });
    await writeFile(join(malformedDir, 'project.json'), '{not-json');

    expect(lookupLocalBrain(convertedInBrainsId, { stateRoot })).toEqual({
      kind: 'converted',
      projectId: convertedInBrainsId,
      alias: 'moved-separate',
      directory: convertedInBrainsDir,
      conversion: {
        state: 'converted',
        projectUrl: 'https://cloud.example/acme/moved-separate',
        cloudProjectId: 'brn_cloud_separate',
        attemptId: 'att-sep',
        at: '2026-11-02T00:00:00.000Z',
      },
    });

    const entries = discoverLocalBrains({ stateRoot });
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'unavailable',
          reason: 'marker-unreadable',
          alias: 'broken-v2',
        }),
        expect.objectContaining({
          kind: 'unavailable',
          reason: 'marker-unreadable',
          alias: 'wrong-dir',
        }),
        expect.objectContaining({
          kind: 'unavailable',
          reason: 'marker-unreadable',
          alias: 'malformed-legacy',
        }),
      ]),
    );
    expect(lookupLocalBrain(randomUUID(), { stateRoot })).toMatchObject({
      kind: 'unreadable',
    });
  });
});

describe('checkLocalBrainFolder', () => {
  test("a brain's folder is present at its path, missing once moved away, and changed when a plain folder or another brain takes the path, and checking creates nothing", async () => {
    const travel = await folderBrain('travel');
    const brainId = await importFolder(travel.contentRoot);
    const options = { stateRoot };
    expect(checkLocalBrainFolder(brainId, options)).toEqual({
      kind: 'present',
      identity: {
        device: expect.any(String),
        inode: expect.any(String),
        birth: expect.any(String),
      },
      directoryIdentity: expect.stringMatching(/^(full-match|same-without-second-part)$/),
      contentRoot: travel.contentRoot,
    });

    await rename(travel.contentRoot, join(base, 'travel-moved'));
    expect(checkLocalBrainFolder(brainId, options)).toEqual({
      kind: 'missing',
      contentRoot: travel.contentRoot,
    });

    await mkdir(travel.contentRoot);
    await writeFile(join(travel.contentRoot, 'other.md'), '# other\n');
    expect(checkLocalBrainFolder(brainId, options)).toEqual({
      kind: 'changed',
      contentRoot: travel.contentRoot,
    });
    expect(await readdir(travel.contentRoot)).toEqual(['other.md']);

    await rm(travel.contentRoot, { recursive: true });
    const other = await folderBrain('travel');
    expect(await importFolder(other.contentRoot)).not.toBe(brainId);
    expect(checkLocalBrainFolder(brainId, options)).toEqual({
      kind: 'changed',
      contentRoot: travel.contentRoot,
    });
  });

  test('an unfinished first import is present in the folder it began in, and changed once that folder is recreated at the same path', async () => {
    const handbook = await folderBrain('handbook');
    const unfinished = await openLocalBrain({
      projectDir: handbook.projectRoot,
      folder: handbook.contentRoot,
      stateRoot,
      checkFirstImportLater: true,
    });
    const brainId = unfinished.projectId;
    unfinished.close();
    expect(checkLocalBrainFolder(brainId, { stateRoot })).toEqual({
      kind: 'present',
      identity: {
        device: expect.any(String),
        inode: expect.any(String),
        birth: expect.any(String),
      },
      directoryIdentity: expect.stringMatching(/^(full-match|same-without-second-part)$/),
      contentRoot: handbook.contentRoot,
    });

    const copy = join(base, 'handbook-copy');
    await cp(handbook.contentRoot, copy, { recursive: true });
    await rm(handbook.contentRoot, { recursive: true });
    await rename(copy, handbook.contentRoot);
    const imports = await readdir(join(stateRoot, 'imports'));
    expect(checkLocalBrainFolder(brainId, { stateRoot })).toEqual({
      kind: 'changed',
      contentRoot: handbook.contentRoot,
    });
    expect(await readdir(join(stateRoot, 'imports'))).toEqual(imports);
  });

  test('a folder whose brain marker a newer release wrote is unreadable with the reason, and an id with no folder brain has no folder', async () => {
    const converged = await folderBrain('converged');
    const brainId = await importFolder(converged.contentRoot);
    const locatorPath = brainLocatorPath(converged.contentRoot);
    const { generation } = JSON.parse(await readFile(locatorPath, 'utf8'));
    await writeFile(
      locatorPath,
      JSON.stringify({ formatVersion: 4, projectId: brainId, generation }),
    );

    expect(checkLocalBrainFolder(brainId, { stateRoot })).toEqual({
      kind: 'unreadable',
      contentRoot: converged.contentRoot,
      detail: expect.stringContaining('newer OpenKnowledge version'),
    });
    expect(checkLocalBrainFolder(randomUUID(), { stateRoot })).toEqual({ kind: 'no-folder' });
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a folder that cannot be looked at is unreadable with the cause, not missing, in the check and in the listing',
    async () => {
      const locked = join(base, 'locked');
      await mkdir(locked);
      const notes = join(locked, 'notes');
      await mkdir(join(notes, '.openknowledge'), { recursive: true });
      await writeFile(join(notes, '.openknowledge', 'config.yml'), '');
      await writeFile(join(notes, 'note.md'), '# notes\n');
      const brainId = await importFolder(notes);
      await chmod(locked, 0o000);
      try {
        expect(checkLocalBrainFolder(brainId, { stateRoot })).toEqual({
          kind: 'unreadable',
          contentRoot: notes,
          detail: expect.stringContaining('EACCES'),
        });
        expect(discoverLocalBrains({ stateRoot })).toEqual([
          expect.objectContaining({ projectId: brainId, reason: 'folder-unreadable' }),
        ]);
      } finally {
        await chmod(locked, 0o700);
      }
    },
  );
});

describe('local brain names', () => {
  test('established names are kept and only the newcomer is suffixed', async () => {
    await recordedAlias(brainsRoot(), randomUUID(), 'notes');
    const first = randomUUID();
    const second = randomUUID();
    const one = await recordedAlias(brainsRoot(), first, 'notes');
    const two = await recordedAlias(brainsRoot(), second, 'notes');
    expect(one).toBe(`notes-${first.replaceAll('-', '').slice(0, 8)}`);
    expect(two).toBe(`notes-${second.replaceAll('-', '').slice(0, 8)}`);
    expect(await recordedAlias(brainsRoot(), first, 'notes')).toBe(one);
  });

  test('brn_ brains minted in the same moment are told apart by the random end of their ids', async () => {
    await recordedAlias(brainsRoot(), randomUUID(), 'notes');
    const first = 'brn_01jcx3r7m8e9fq2v5w6yz0abcd';
    const second = 'brn_01jcx3r7m8e9fq2v5w6yz0wxyz';
    const third = 'brn_01jcx3r7m8e9fq2v5w6yz1abcd';

    expect(await recordedAlias(brainsRoot(), first, 'notes')).toBe('notes-6yz0abcd');
    expect(await recordedAlias(brainsRoot(), second, 'notes')).toBe('notes-6yz0wxyz');
    expect(await recordedAlias(brainsRoot(), third, 'notes')).toBe('notes-6yz1abcd');
    expect(await recordedAlias(brainsRoot(), first, 'notes')).toBe('notes-6yz0abcd');
  });

  test('concurrent claims for one name give it to exactly one brain', async () => {
    const ids = Array.from({ length: 8 }, () => randomUUID());
    const names = await Promise.all(ids.map((id) => recordedAlias(brainsRoot(), id, 'team')));
    expect(names.filter((name) => name === 'team')).toHaveLength(1);
    expect(new Set(names).size).toBe(ids.length);
  });
});

describe('discovery with a packaged SQLite binding root', () => {
  function bindingDirectory(root: string): string {
    const target = currentNativeBindingTarget();
    return join(root, `${target.platform}-${target.arch}-${target.runtime}-${target.abi}`);
  }

  async function bindingRoot(addon: Buffer, sha256?: string): Promise<string> {
    const root = join(base, 'sqlite-native');
    const directory = bindingDirectory(root);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'better_sqlite3.node'), addon);
    await writeFile(
      join(directory, 'manifest.json'),
      JSON.stringify({
        ...currentNativeBindingTarget(),
        target: '24.0.0',
        sha256: sha256 ?? createHash('sha256').update(addon).digest('hex'),
      }),
    );
    return root;
  }

  const workingAddon = () => readFile(resolveInstalledNativeBinding());

  async function importedWiki(): Promise<string> {
    const { contentRoot } = await folderBrain('wiki');
    const importedId = await importFolder(contentRoot);
    await recordImportedBrain({
      projectsRoot: brainsRoot(),
      projectId: importedId,
      contentRoot,
    });
    return importedId;
  }

  test('opens imported brain databases with the binding the root names, not the default lookup', async () => {
    const importedId = await importedWiki();
    const root = await bindingRoot(Buffer.from('not a native addon'));
    expect(discoverLocalBrains({ stateRoot, nativeBindingRoot: root })).toEqual([
      expect.objectContaining({
        kind: 'unavailable',
        reason: 'unreadable-database',
        projectId: importedId,
      }),
    ]);
    expect(discoverLocalBrains({ stateRoot })).toEqual([
      expect.objectContaining({ kind: 'imported', alias: 'wiki', projectId: importedId }),
    ]);
  });

  test('a root that names no binding for this runtime makes imported brains unavailable with its cause, reported once', async () => {
    const importedId = await importedWiki();
    const reported: string[] = [];
    const options = {
      stateRoot,
      nativeBindingRoot: join(base, 'no-such-root'),
      onNativeBindingError: (message: string) => reported.push(message),
    };
    const expected = [
      expect.objectContaining({
        kind: 'unavailable',
        reason: 'unreadable-database',
        projectId: importedId,
        message: expect.stringContaining('manifest.json'),
      }),
    ];
    expect(discoverLocalBrains(options)).toEqual(expected);
    expect(discoverLocalBrains(options)).toEqual(expected);
    expect(reported).toEqual([expect.stringContaining('manifest.json')]);
  });

  test('a binding that fails integrity verification is never replaced by the default lookup', async () => {
    const importedId = await importedWiki();
    const root = await bindingRoot(Buffer.from('tampered addon'), 'a'.repeat(64));
    expect(discoverLocalBrains({ stateRoot, nativeBindingRoot: root })).toEqual([
      expect.objectContaining({
        kind: 'unavailable',
        reason: 'unreadable-database',
        projectId: importedId,
        message: expect.stringContaining('failed integrity verification'),
      }),
    ]);
  });

  test('a refused binding names the brain, the packaged SQLite binding, a one-line cause and the remedy', async () => {
    await importedWiki();
    const root = await bindingRoot(Buffer.from('addon'));
    await writeFile(join(bindingDirectory(root), 'manifest.json'), JSON.stringify({}));
    const reported: string[] = [];
    const [entry] = discoverLocalBrains({
      stateRoot,
      nativeBindingRoot: root,
      onNativeBindingError: (message) => reported.push(message),
    });
    expect(entry).toMatchObject({ kind: 'unavailable', reason: 'unreadable-database' });
    const message = entry?.kind === 'unavailable' ? entry.message : '';
    expect(message).toContain('`wiki`');
    expect(message).toContain('packaged SQLite binding');
    expect(message).toContain('manifest is not valid');
    expect(message).toContain('update or reinstall OpenKnowledge');
    expect(message).not.toContain('\n');
    expect(reported).toEqual([expect.stringContaining('\n')]);
  });

  test('a root that cannot be read at first is resolved again once it can be, and its imported brains list without a restart', async () => {
    const importedId = await importedWiki();
    const root = join(base, 'sqlite-native');
    const reported: string[] = [];
    const options = {
      stateRoot,
      nativeBindingRoot: root,
      onNativeBindingError: (message: string) => reported.push(message),
    };
    expect(discoverLocalBrains(options)).toEqual([
      expect.objectContaining({ kind: 'unavailable', projectId: importedId }),
    ]);
    expect(discoverLocalBrains(options)).toEqual([
      expect.objectContaining({ kind: 'unavailable', projectId: importedId }),
    ]);
    await bindingRoot(await workingAddon());
    expect(discoverLocalBrains(options)).toEqual([
      expect.objectContaining({ kind: 'imported', alias: 'wiki', projectId: importedId }),
    ]);
    expect(reported).toHaveLength(1);
  });

  test.each([
    ['a truncated manifest', 'manifest'],
    ['a partly written binding', 'addon'],
  ] as const)(
    'a root refused for %s is judged again once the file is complete, and its imported brains list without a restart',
    async (_, partial) => {
      const importedId = await importedWiki();
      const addon = await workingAddon();
      const root = await bindingRoot(addon);
      const directory = bindingDirectory(root);
      const manifest = await readFile(join(directory, 'manifest.json'));
      if (partial === 'manifest')
        await writeFile(
          join(directory, 'manifest.json'),
          manifest.subarray(0, manifest.length / 2),
        );
      else
        await writeFile(
          join(directory, 'better_sqlite3.node'),
          addon.subarray(0, addon.length / 2),
        );
      const reported: string[] = [];
      const options = {
        stateRoot,
        nativeBindingRoot: root,
        onNativeBindingError: (message: string) => reported.push(message),
      };
      expect(discoverLocalBrains(options)).toEqual([
        expect.objectContaining({ kind: 'unavailable', projectId: importedId }),
      ]);
      expect(discoverLocalBrains(options)).toEqual([
        expect.objectContaining({ kind: 'unavailable', projectId: importedId }),
      ]);
      await writeFile(join(directory, 'manifest.json'), manifest);
      await writeFile(join(directory, 'better_sqlite3.node'), addon);
      expect(discoverLocalBrains(options)).toEqual([
        expect.objectContaining({ kind: 'imported', alias: 'wiki', projectId: importedId }),
      ]);
      expect(reported).toHaveLength(1);
    },
  );

  test('an empty binding root is no binding root, as opening a brain treats it', async () => {
    const importedId = await importedWiki();
    const addon = join(base, 'addon.node');
    await writeFile(addon, await workingAddon());
    expect(discoverLocalBrains({ stateRoot, nativeBinding: addon, nativeBindingRoot: '' })).toEqual(
      [expect.objectContaining({ kind: 'imported', alias: 'wiki', projectId: importedId })],
    );
  });

  test('refuses a binding and a binding root together, as opening a brain does', async () => {
    const root = await bindingRoot(Buffer.from('not a native addon'));
    expect(() =>
      discoverLocalBrains({
        stateRoot,
        nativeBinding: join(base, 'addon.node'),
        nativeBindingRoot: root,
      }),
    ).toThrow('Choose one native binding source');
  });
});
