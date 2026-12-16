import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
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
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  brainLockDir,
  brainSettingsCopyPath,
  brainStateFolderRecordPath,
  brainStateRoot,
  NAMED_BRAIN_PRINCIPAL_FILE,
} from '@inkeep/openknowledge-core/brain-discovery';
import { FolderLock } from '@inkeep/openknowledge-daemon';
import {
  initContent,
  loadPrincipal,
  STATE_MANIFEST_FILENAME,
  shutdownReceiptPath,
  writeShutdownReceipt,
} from '@inkeep/openknowledge-server';
import { afterEach, assert, beforeEach, expect, test, vi } from 'vitest';
import * as metadata from './brain-metadata.ts';
import { aliasClaimOwner, recordImportedBrain } from './brain-metadata.ts';
import { brainRemovalInventory } from './brain-removal-inventory.ts';
import { BrainSettingsCopy } from './brain-settings-copy.ts';
import { brainSummaryPath } from './brain-summary.ts';
import {
  backfillLocalBrainMetadata,
  listLocalBrainRecords,
  localBrainNameCandidates,
  localBrainsRoot,
  lookupLocalBrain,
} from './discovery.ts';
import { failedImportRecordPath, recordFailedImport } from './failed-imports.ts';
import { useEarlierFolderLocator } from './in-folder-locator.test-helper.ts';
import { identifyRoot } from './inventory.ts';
import { brainLocatorPath } from './locator.ts';
import { importMappingPath } from './mapping.ts';
import { BrainDatabaseMissingError, openLocalBrain } from './open.ts';
import { removeLocalBrain } from './remove-local-brain.ts';
import { brainDatabasePath, deletedBrainRecordPath } from './state-root.ts';
import { moveLocalBrainsFolder } from './store-folder.ts';

let sandbox: string;
let folder: string;
let stateRoot: string;

beforeEach(async () => {
  sandbox = await realpath(await mkdtemp(join(tmpdir(), 'remove-local-brain-')));
  const home = join(sandbox, 'home');
  await mkdir(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
  folder = join(sandbox, 'notes');
  stateRoot = join(sandbox, 'store');
  await mkdir(folder);
  await writeFile(join(folder, 'page.md'), '# Page\n');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(sandbox, { recursive: true, force: true });
});

async function importFolder(reimportMissingDatabase = false) {
  initContent(folder);
  const brain = await openLocalBrain({
    folder,
    projectDir: folder,
    stateRoot,
    reimportMissingDatabase,
    converge: { projectDir: folder },
  });
  try {
    await recordImportedBrain({
      contentRoot: folder,
      projectsRoot: localBrainsRoot(stateRoot),
      projectId: brain.projectId,
    });
    return {
      projectId: brain.projectId,
      directory: brain.stateDirectory,
      mapping: importMappingPath(stateRoot, await identifyRoot(folder)),
    };
  } finally {
    brain.close();
  }
}

test('removes the imported brain while its caller holds the brain lock', async () => {
  const { projectId: brainId, directory, mapping } = await importFolder();
  const listed = () => listLocalBrainRecords({ stateRoot }).map((entry) => entry.projectId);
  const owner = () => aliasClaimOwner(localBrainsRoot(stateRoot), 'notes');
  expect(listed()).toContain(brainId);
  expect(owner()).toBe(brainId);
  expect(existsSync(mapping)).toBe(true);
  const lock = FolderLock.acquireBrain({ folder, stateDir: stateRoot, projectId: brainId });
  try {
    const result = await removeLocalBrain({ projectId: brainId, stateRoot });
    expect(existsSync(directory)).toBe(false);
    expect(result).toMatchObject({
      kind: 'removed',
      folder,
      retained: expect.arrayContaining([
        expect.objectContaining({ kind: 'preserved', piece: 'logs', reason: 'folder-path-only' }),
        {
          kind: 'preserved',
          piece: 'deletion-record',
          path: deletedBrainRecordPath(stateRoot, brainId),
          reason: 'deleted-on-this-computer',
        },
      ]),
    });
    expect(existsSync(mapping)).toBe(false);
    expect(owner()).toBeUndefined();
    expect(listed()).not.toContain(brainId);
    expect(lookupLocalBrain(brainId, { stateRoot })).toEqual({ kind: 'absent' });
    expect(existsSync(lock.lockPath)).toBe(true);
    expect(await removeLocalBrain({ projectId: brainId, stateRoot })).toEqual({ kind: 'absent' });
    expect(existsSync(deletedBrainRecordPath(stateRoot, brainId))).toBe(true);
  } finally {
    lock.release();
  }
});

async function folderBytes(path: string) {
  const files: Record<string, Buffer> = {};
  for (const name of await readdir(path, { recursive: true, withFileTypes: true })) {
    if (name.isFile()) {
      const file = join(name.parentPath, name.name);
      files[file.slice(path.length)] = await readFile(file);
    }
  }
  return files;
}

test.each(['stable', 'cloud'] as const)('preserves the kept folder on %s', async (product) => {
  await mkdir(join(folder, '.openknowledge'));
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', product);
  const { projectId: brainId } = await importFolder();
  new BrainSettingsCopy(folder).refresh();
  await loadPrincipal(folder);
  const principal = join(brainLockDir(folder), NAMED_BRAIN_PRINCIPAL_FILE);
  const identity = await readFile(principal);
  await writeShutdownReceipt(brainLockDir(folder), { phaseErrors: [] });
  const bytes = await folderBytes(folder);
  const marker = brainLocatorPath(folder);
  const manifest = join(brainLockDir(folder), STATE_MANIFEST_FILENAME);
  expect(existsSync(marker)).toBe(true);
  expect(existsSync(manifest)).toBe(true);
  expect(existsSync(brainSettingsCopyPath(folder))).toBe(true);
  expect((await removeLocalBrain({ projectId: brainId, stateRoot })).kind).toBe('removed');
  expect(await folderBytes(folder)).toEqual(bytes);
  expect(await readFile(principal)).toEqual(identity);
  expect(existsSync(brainStateFolderRecordPath(brainStateRoot(folder)))).toBe(false);
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(manifest)).toBe(false);
  expect(existsSync(brainSettingsCopyPath(folder))).toBe(false);
  expect((await importFolder()).projectId).not.toBe(brainId);
});

test.each([
  ['stable', 'renamed'],
  ['stable', 'deleted'],
  ['cloud', 'renamed'],
  ['cloud', 'deleted'],
] as const)('removes a %s brain after its folder was %s', async (product, action) => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', product);
  const { projectId: brainId, directory, mapping } = await importFolder();
  const marker = brainLocatorPath(folder);
  const lock = FolderLock.acquireBrain({ folder, stateDir: stateRoot, projectId: brainId });
  try {
    expect(existsSync(mapping)).toBe(true);
    expect(existsSync(marker)).toBe(true);
    await rm(brainSummaryPath(directory));
    if (action === 'renamed') await rename(folder, join(sandbox, 'moved'));
    else await rm(folder, { recursive: true });
    expect((await removeLocalBrain({ projectId: brainId, stateRoot })).kind).toBe('removed');
    expect(existsSync(directory)).toBe(false);
    expect(existsSync(mapping)).toBe(false);
    expect(existsSync(folder)).toBe(false);
    expect(aliasClaimOwner(localBrainsRoot(stateRoot), 'notes')).toBeUndefined();
    expect(lookupLocalBrain(brainId, { stateRoot }).kind).toBe('absent');
    expect(existsSync(marker)).toBe(false);
  } finally {
    lock.release();
  }
});

test.each(['stable', 'cloud'] as const)(
  'removing an earlier %s brain preserves its replacement at the same folder',
  async (product) => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', product);
    const earlier = await importFolder();
    const away = join(sandbox, 'disconnected-store');
    await rename(earlier.directory, away);
    const replacement = await importFolder(true);
    expect(replacement.projectId).not.toBe(earlier.projectId);
    expect(replacement.mapping).toBe(earlier.mapping);
    await rename(away, earlier.directory);
    const root = brainStateRoot(folder);
    const before = await folderBytes(root);
    const mapping = await readFile(replacement.mapping);
    const activeReplacement = await openLocalBrain({ folder, projectDir: folder, stateRoot });
    let result: Awaited<ReturnType<typeof removeLocalBrain>>;
    try {
      result = await removeLocalBrain({ stateRoot, projectId: earlier.projectId });
      expect(existsSync(earlier.directory)).toBe(false);
    } finally {
      activeReplacement.close();
    }
    expect(result).toMatchObject({
      kind: 'removed',
      retained: expect.arrayContaining([
        expect.objectContaining({
          kind: 'unremoved',
          piece: 'import-mapping',
          reason: 'another-brain',
        }),
      ]),
    });
    expect(await folderBytes(root)).toEqual(before);
    expect(await readFile(replacement.mapping)).toEqual(mapping);
    expect((await importFolder()).projectId).toBe(replacement.projectId);
  },
);

test('reports the failed step and leaves a listed brain that a second delete removes', async () => {
  const { projectId: brainId, mapping } = await importFolder();
  await recordFailedImport(mapping, brainId);
  const record = failedImportRecordPath(mapping, brainId);
  const saved = join(sandbox, 'saved-record');
  await rename(record, saved);
  await mkdir(record);
  const result = await removeLocalBrain({ projectId: brainId, stateRoot });
  expect(result).toMatchObject({ kind: 'failed', piece: 'failed-import' });
  expect(existsSync(deletedBrainRecordPath(stateRoot, brainId))).toBe(false);
  expect(listLocalBrainRecords({ stateRoot }).map((entry) => entry.projectId)).toContain(brainId);
  await rm(record, { recursive: true });
  await rename(saved, record);
  expect((await removeLocalBrain({ projectId: brainId, stateRoot })).kind).toBe('removed');
  expect(existsSync(record)).toBe(false);
  expect(lookupLocalBrain(brainId, { stateRoot }).kind).toBe('absent');
});

test('removes a damaged store by id and identifies records it could not locate', async () => {
  const { projectId: brainId, directory, mapping } = await importFolder();
  await recordFailedImport(mapping, brainId);
  await rm(brainSummaryPath(directory));
  await writeFile(brainDatabasePath(stateRoot, brainId), 'damaged');
  expect(lookupLocalBrain(brainId, { stateRoot }).kind).not.toBe('absent');
  expect(await removeLocalBrain({ projectId: brainId, stateRoot })).toMatchObject({
    kind: 'removed',
    folder: null,
    retained: expect.arrayContaining([
      expect.objectContaining({
        kind: 'unremoved',
        piece: 'folder-identity',
        reason: 'error',
        message: expect.any(String),
      }),
      expect.objectContaining({
        kind: 'unremoved',
        piece: 'folder-records',
        reason: 'folder-identity-unavailable',
      }),
    ]),
  });
  expect(existsSync(directory)).toBe(false);
  expect(existsSync(failedImportRecordPath(mapping, brainId))).toBe(false);
  expect(aliasClaimOwner(localBrainsRoot(stateRoot), 'notes')).toBeUndefined();
});

test('a working record that cannot be removed keeps both folder ties until the retry', async () => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  const { projectId: brainId, mapping } = await importFolder();
  const local = brainLockDir(folder);
  await writeShutdownReceipt(local, { phaseErrors: [] });
  const receipt = shutdownReceiptPath(local);
  const saved = join(sandbox, 'saved-receipt');
  await rename(receipt, saved);
  await mkdir(receipt);
  expect(await removeLocalBrain({ projectId: brainId, stateRoot })).toMatchObject({
    kind: 'failed',
    piece: 'external-state',
  });
  expect(existsSync(mapping)).toBe(true);
  expect(existsSync(brainLocatorPath(folder))).toBe(true);
  expect(listLocalBrainRecords({ stateRoot }).map((entry) => entry.projectId)).toContain(brainId);
  await rm(receipt, { recursive: true });
  await rename(saved, receipt);
  expect((await removeLocalBrain({ projectId: brainId, stateRoot })).kind).toBe('removed');
  expect(existsSync(receipt)).toBe(false);
  expect(existsSync(mapping)).toBe(false);
  expect(existsSync(brainLocatorPath(folder))).toBe(false);
});

test('removes the cloud folder marker when the home path passes through a link', async () => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  const linkedHome = join(sandbox, 'linked-home');
  await symlink(join(sandbox, 'home'), linkedHome, 'junction');
  vi.stubEnv('HOME', linkedHome);
  vi.stubEnv('USERPROFILE', linkedHome);
  const { projectId: brainId, mapping } = await importFolder();
  const marker = brainLocatorPath(folder);
  expect(existsSync(marker)).toBe(true);
  const result = await removeLocalBrain({ projectId: brainId, stateRoot });
  expect(result).toMatchObject({ kind: 'removed' });
  expect(result.kind === 'removed' && result.retained).not.toContainEqual(
    expect.objectContaining({ kind: 'unremoved', piece: 'external-state' }),
  );
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(mapping)).toBe(false);
});

test('removes the cloud folder marker when the folders directory links outside the cloud home', async () => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  const folders = dirname(brainStateRoot(folder));
  const outside = join(sandbox, 'outside-folders');
  await mkdir(outside);
  await mkdir(dirname(folders), { recursive: true });
  await symlink(outside, folders, 'junction');
  const { projectId: brainId, mapping } = await importFolder();
  const marker = brainLocatorPath(folder);
  expect(await realpath(marker)).toContain(outside);
  const result = await removeLocalBrain({ projectId: brainId, stateRoot });
  expect(result).toMatchObject({ kind: 'removed' });
  expect(result.kind === 'removed' && result.retained).not.toContainEqual(
    expect.objectContaining({ kind: 'unremoved', piece: 'external-state' }),
  );
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(mapping)).toBe(false);
});

test('removes both import records when a moved folder has been opened at its new path', async () => {
  const first = await importFolder();
  const moved = join(sandbox, 'renamed');
  await useEarlierFolderLocator(folder);
  await rename(folder, moved);
  folder = moved;
  const second = await importFolder();
  expect(second.projectId).toBe(first.projectId);
  expect(second.mapping).not.toBe(first.mapping);
  expect(existsSync(first.mapping)).toBe(true);
  expect(existsSync(second.mapping)).toBe(true);
  expect((await removeLocalBrain({ stateRoot, projectId: first.projectId })).kind).toBe('removed');
  expect(existsSync(first.mapping)).toBe(false);
  expect(existsSync(second.mapping)).toBe(false);
});

test.each([
  ['stable', 'kept'],
  ['stable', 'restored'],
  ['stable', 'copied'],
  ['beta', 'kept'],
] as const)('a %s folder %s after deletion opens as a new brain', async (channel, scenario) => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
  const { projectId: brainId } = await importFolder();
  const marker = brainLocatorPath(folder);
  const oldMarker = await readFile(marker);
  const page = join(folder, 'page.md');
  const config = join(folder, '.openknowledge', 'config.yml');
  await mkdir(join(folder, '.openknowledge'));
  await writeFile(config, '');
  const original = [await readFile(page), await readFile(config)];
  const away = join(sandbox, 'away');
  const lock = FolderLock.acquireBrain({ folder, stateDir: stateRoot, projectId: brainId });
  try {
    if (scenario === 'restored') await rename(folder, away);
    expect((await removeLocalBrain({ projectId: brainId, stateRoot })).kind).toBe('removed');
    if (scenario === 'restored') await rename(away, folder);
    if (scenario === 'copied') {
      await rename(folder, away);
      await cp(away, folder, { recursive: true });
    }
    expect(existsSync(marker)).toBe(false);
    await mkdir(brainLockDir(folder), { recursive: true });
    await writeFile(marker, oldMarker);
  } finally {
    lock.release();
  }
  const next = await openLocalBrain({
    folder,
    projectDir: folder,
    stateRoot,
    converge: { projectDir: folder },
  });
  try {
    expect(next.projectId).not.toBe(brainId);
    expect((await next.db.query('SELECT name FROM docs')).rows).toEqual([{ name: 'page.md' }]);
    expect(JSON.parse(await readFile(marker, 'utf8')).projectId).toBe(next.projectId);
    expect(await readFile(marker.replace(/\.json$/, `.orphaned-${brainId}.json`))).toEqual(
      oldMarker,
    );
    expect([await readFile(page), await readFile(config)]).toEqual(original);
  } finally {
    next.close();
  }
});

test.runIf(process.platform === 'darwin')(
  'a Cloud folder reopens when deletion could not remove its marker',
  async () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    const { projectId: brainId } = await importFolder();
    const marker = brainLocatorPath(folder);
    expect(brainStateRoot(folder)).not.toBe(folder);
    const before = await folderBytes(folder);
    expect(before['/page.md']).toEqual(Buffer.from('# Page\n'));
    const lock = FolderLock.acquireBrain({ folder, stateDir: stateRoot, projectId: brainId });
    try {
      execFileSync('/usr/bin/chflags', ['uchg', marker]);
      try {
        expect(await removeLocalBrain({ projectId: brainId, stateRoot })).toMatchObject({
          kind: 'removed',
          retained: expect.arrayContaining([
            expect.objectContaining({
              kind: 'unremoved',
              piece: 'folder-marker',
              path: marker,
              reason: 'error',
            }),
          ]),
        });
        expect(JSON.parse(await readFile(marker, 'utf8')).projectId).toBe(brainId);
      } finally {
        execFileSync('/usr/bin/chflags', ['nouchg', marker]);
      }
    } finally {
      lock.release();
    }
    const next = await openLocalBrain({
      folder,
      projectDir: folder,
      stateRoot,
      converge: { projectDir: folder },
    });
    try {
      expect(next.projectId).not.toBe(brainId);
      expect(await folderBytes(folder)).toEqual(before);
    } finally {
      next.close();
    }
  },
);

test('a Cloud folder whose marker is put back after deletion opens as a new brain', async () => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  const { projectId: brainId } = await importFolder();
  const marker = brainLocatorPath(folder);
  expect(brainStateRoot(folder)).not.toBe(folder);
  const oldMarker = await readFile(marker);
  const before = await folderBytes(folder);
  const lock = FolderLock.acquireBrain({ folder, stateDir: stateRoot, projectId: brainId });
  try {
    expect((await removeLocalBrain({ projectId: brainId, stateRoot })).kind).toBe('removed');
  } finally {
    lock.release();
  }
  expect(existsSync(marker)).toBe(false);
  await mkdir(dirname(marker), { recursive: true });
  await writeFile(marker, oldMarker);
  const next = await openLocalBrain({
    folder,
    projectDir: folder,
    stateRoot,
    converge: { projectDir: folder },
  });
  try {
    expect(next.projectId).not.toBe(brainId);
    expect(JSON.parse(await readFile(marker, 'utf8')).projectId).toBe(next.projectId);
    expect(await folderBytes(folder)).toEqual(before);
  } finally {
    next.close();
  }
});

test('a restored database opens under its own id even with a deletion record', async () => {
  const { projectId: brainId, directory } = await importFolder();
  const backup = join(sandbox, 'backup');
  await cp(directory, backup, { recursive: true });
  await useEarlierFolderLocator(folder);
  expect((await removeLocalBrain({ projectId: brainId, stateRoot })).kind).toBe('removed');
  expect(existsSync(deletedBrainRecordPath(stateRoot, brainId))).toBe(true);
  await rename(backup, directory);
  const next = await openLocalBrain({ folder, projectDir: folder, stateRoot });
  try {
    expect(next.projectId).toBe(brainId);
  } finally {
    next.close();
  }
});

test('a failed removal keeps the original brain when its database is taken aside and restored', async () => {
  initContent(folder);
  const openIdentity = async (initialName?: string) => {
    const brain = await openLocalBrain({
      folder,
      projectDir: folder,
      stateRoot,
      initialName,
      converge: { projectDir: folder },
    });
    try {
      return { projectId: brain.projectId, name: (await brain.readDetails()).name };
    } finally {
      brain.close();
    }
  };
  const original = await openIdentity('Original notebook');
  expect(original.name).toBe('Original notebook');
  const { projectId: brainId } = original;
  const { detached } = brainRemovalInventory(stateRoot, brainId);
  await writeFile(detached, 'occupied');
  expect(await removeLocalBrain({ stateRoot, projectId: brainId })).toMatchObject({
    kind: 'failed',
    piece: 'store-directory',
  });
  await expect(openIdentity()).resolves.toEqual(original);
  const database = brainDatabasePath(stateRoot, brainId);
  const backup = join(sandbox, 'saved.sqlite');
  await rename(database, backup);
  await expect(openIdentity()).rejects.toBeInstanceOf(BrainDatabaseMissingError);
  await rename(backup, database);
  await expect(openIdentity()).resolves.toEqual(original);
  expect(existsSync(deletedBrainRecordPath(stateRoot, brainId))).toBe(false);
});

test.each([
  ['first removal', 'removed'],
  ['detached cleanup', 'absent'],
] as const)(
  '%s reports an unwritten deletion record and keeps the missing-database refusal',
  async (stage, outcome) => {
    const { projectId: brainId, directory } = await importFolder();
    await useEarlierFolderLocator(folder);
    if (stage === 'detached cleanup')
      await rename(directory, brainRemovalInventory(stateRoot, brainId).detached);
    const path = deletedBrainRecordPath(stateRoot, brainId);
    await mkdir(path, { recursive: true });
    const result = await removeLocalBrain({ projectId: brainId, stateRoot });
    assert(result.kind === outcome);
    expect(existsSync(directory)).toBe(false);
    expect(result.retained?.filter((entry) => entry.piece === 'deletion-record')).toEqual([
      {
        kind: 'unremoved',
        piece: 'deletion-record',
        path,
        reason: 'error',
        message: expect.any(String),
      },
    ]);
    await rm(path, { recursive: true });
    expect((await removeLocalBrain({ projectId: brainId, stateRoot })).kind).toBe('absent');
    expect(existsSync(path)).toBe(false);
    const open = openLocalBrain({ folder, projectDir: folder, stateRoot });
    await expect(open).rejects.toBeInstanceOf(BrainDatabaseMissingError);
    await expect(open).rejects.toMatchObject({
      message: `The OpenKnowledge database for ${folder} is not on this computer (expected ${brainDatabasePath(stateRoot, brainId)})`,
    });
  },
);

test('recovery records a detached brain before folder cleanup so the kept folder opens as new', async () => {
  const { projectId: brainId, directory } = await importFolder();
  const { detached } = brainRemovalInventory(stateRoot, brainId);
  const path = deletedBrainRecordPath(stateRoot, brainId);
  await rename(directory, detached);
  expect(existsSync(path)).toBe(false);

  const record = {
    kind: 'preserved',
    piece: 'deletion-record',
    path,
    reason: 'deleted-on-this-computer',
  };
  const lock = FolderLock.acquire({ folder, stateDir: stateRoot });
  try {
    const pending = await removeLocalBrain({ stateRoot, projectId: brainId });
    assert(pending.kind === 'absent');
    expect(pending.retained).toContainEqual(
      expect.objectContaining({ kind: 'unremoved', piece: 'folder-lock' }),
    );
    expect(existsSync(detached)).toBe(true);
    expect(pending.retained).toContainEqual(record);
    expect(await readFile(path)).toHaveLength(0);
  } finally {
    lock.release();
  }

  const finished = await removeLocalBrain({ stateRoot, projectId: brainId });
  assert(finished.kind === 'absent');
  expect(finished.retained?.filter((entry) => entry.piece === 'deletion-record')).toEqual([record]);
  expect(existsSync(detached)).toBe(false);
  expect((await importFolder()).projectId).not.toBe(brainId);
});

test('a kept folder reopens after only the brains store is kept on this computer', async () => {
  const { projectId: brainId } = await importFolder();
  expect((await removeLocalBrain({ stateRoot, projectId: brainId })).kind).toBe('removed');
  const store = localBrainsRoot(stateRoot);
  for (const name of await readdir(stateRoot)) {
    const path = join(stateRoot, name);
    if (path !== store) await rm(path, { recursive: true });
  }
  expect((await importFolder()).projectId).not.toBe(brainId);
});

test('an earlier store moves with its deletion records and discovers only its live brains', async () => {
  const earlier = join(stateRoot, 'projects');
  await mkdir(earlier, { recursive: true });
  const { projectId: brainId } = await importFolder();
  const liveFolder = join(sandbox, 'work');
  await mkdir(liveFolder);
  initContent(liveFolder);
  const live = await openLocalBrain({ folder: liveFolder, projectDir: liveFolder, stateRoot });
  live.close();
  const candidates = localBrainNameCandidates({ stateRoot });
  expect(candidates).toEqual([{ projectId: live.projectId, rootPath: liveFolder }]);
  expect((await removeLocalBrain({ projectId: brainId, stateRoot })).kind).toBe('removed');
  const record = deletedBrainRecordPath(stateRoot, brainId);
  expect(await readFile(record)).toHaveLength(0);
  expect(await moveLocalBrainsFolder(stateRoot)).toMatchObject({
    outcome: 'moved',
    from: earlier,
  });
  expect(localBrainNameCandidates({ stateRoot })).toEqual(candidates);
  expect(listLocalBrainRecords({ stateRoot }).map((record) => record.projectId)).toEqual([
    live.projectId,
  ]);
  expect(lookupLocalBrain(brainId, { stateRoot })).toEqual({ kind: 'absent' });
  const lock = FolderLock.acquireBrain({
    folder: liveFolder,
    stateDir: stateRoot,
    projectId: live.projectId,
  });
  try {
    expect(await backfillLocalBrainMetadata({ stateRoot })).toEqual({ named: 1, failed: [] });
    expect(aliasClaimOwner(localBrainsRoot(stateRoot), 'work')).toBe(live.projectId);
  } finally {
    lock.release();
  }
  await rm(earlier);
  expect(existsSync(record)).toBe(false);
  expect((await importFolder()).projectId).not.toBe(brainId);
});

test('a different spelling of the id cannot delete the original store', async () => {
  const { projectId: brainId, directory } = await importFolder();
  expect(await removeLocalBrain({ stateRoot, projectId: brainId.toUpperCase() })).toEqual({
    kind: 'absent',
  });
  expect(existsSync(directory)).toBe(true);
  expect(aliasClaimOwner(localBrainsRoot(stateRoot), 'notes')).toBe(brainId);
});

test('an internal folder name never identifies a brain to remove', async () => {
  const { projectId: brainId } = await importFolder();
  expect(await removeLocalBrain({ stateRoot, projectId: '.aliases' })).toEqual({ kind: 'absent' });
  expect(aliasClaimOwner(localBrainsRoot(stateRoot), 'notes')).toBe(brainId);
});

test('a failed detach after the folder moved keeps its alias available for a retry', async () => {
  const { projectId: brainId } = await importFolder();
  const root = localBrainsRoot(stateRoot);
  const { detached } = brainRemovalInventory(stateRoot, brainId);
  await rename(folder, join(sandbox, 'moved'));
  await writeFile(detached, 'occupied');
  expect(await removeLocalBrain({ stateRoot, projectId: brainId })).toMatchObject({
    kind: 'failed',
    piece: 'store-directory',
  });
  expect(aliasClaimOwner(root, 'notes')).toBe(brainId);
  await rm(detached);
  expect((await removeLocalBrain({ stateRoot, projectId: brainId })).kind).toBe('removed');
  expect(aliasClaimOwner(root, 'notes')).toBeUndefined();
});

test('a listing cannot reclaim a released name because the store is already detached', async () => {
  const { projectId: brainId } = await importFolder();
  const root = localBrainsRoot(stateRoot);
  const release = metadata.releaseLocalAliases;
  using duringRelease = vi
    .spyOn(metadata, 'releaseLocalAliases')
    .mockImplementationOnce(async (...args) => {
      await release(...args);
      expect(aliasClaimOwner(root, 'notes')).toBeUndefined();
      expect(await backfillLocalBrainMetadata({ stateRoot })).toEqual({ named: 0, failed: [] });
      expect(aliasClaimOwner(root, 'notes')).toBeUndefined();
    });
  const lock = FolderLock.acquireBrain({ folder, stateDir: stateRoot, projectId: brainId });
  try {
    expect((await removeLocalBrain({ stateRoot, projectId: brainId })).kind).toBe('removed');
    expect(duringRelease).toHaveBeenCalledOnce();
    expect(aliasClaimOwner(root, 'notes')).toBeUndefined();
  } finally {
    lock.release();
  }
});

test('a listing that finishes naming after deletion leaves the name free', async () => {
  initContent(folder);
  const brain = await openLocalBrain({ folder, projectDir: folder, stateRoot });
  brain.close();
  const brainId = brain.projectId;
  const record = metadata.recordImportedBrain;
  using afterRead = vi
    .spyOn(metadata, 'recordImportedBrain')
    .mockImplementationOnce(async (options) => {
      expect((await removeLocalBrain({ stateRoot, projectId: brainId })).kind).toBe('removed');
      return record(options);
    });
  expect(await backfillLocalBrainMetadata({ stateRoot })).toMatchObject({
    named: 0,
    failed: [{ projectId: brainId }],
  });
  expect(afterRead).toHaveBeenCalledOnce();
  expect(aliasClaimOwner(localBrainsRoot(stateRoot), 'notes')).toBeUndefined();
});

test('reports unreadable name claims after the directory is gone and checks them on retry', async () => {
  const { projectId: brainId, directory } = await importFolder();
  const blocked = join(localBrainsRoot(stateRoot), '.aliases', 'unreadable');
  await mkdir(blocked);
  const retained = expect.arrayContaining([
    expect.objectContaining({ kind: 'unremoved', piece: 'name-claims', reason: 'error' }),
  ]);
  expect(await removeLocalBrain({ stateRoot, projectId: brainId })).toMatchObject({
    kind: 'removed',
    retained,
  });
  expect(existsSync(directory)).toBe(false);
  expect(await removeLocalBrain({ stateRoot, projectId: brainId })).toMatchObject({
    kind: 'absent',
    retained,
  });
  await rm(blocked, { recursive: true });
  expect(await removeLocalBrain({ stateRoot, projectId: brainId })).toEqual({ kind: 'absent' });
});

test.each(['detached', 'cleared'] as const)(
  'a later call releases a claim when the directory has been %s',
  async (stage) => {
    const { projectId: brainId, directory } = await importFolder();
    const { detached } = brainRemovalInventory(stateRoot, brainId);
    await rename(directory, detached);
    if (stage === 'cleared') await rm(detached, { recursive: true });
    const root = localBrainsRoot(stateRoot);
    expect(aliasClaimOwner(root, 'notes')).toBe(brainId);
    expect((await removeLocalBrain({ stateRoot, projectId: brainId })).kind).toBe('absent');
    expect(aliasClaimOwner(root, 'notes')).toBeUndefined();
    expect(existsSync(detached)).toBe(false);
  },
);
