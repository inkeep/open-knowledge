import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmod,
  cp,
  lstat,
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
import { basename, join } from 'node:path';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { statKeepsBirthTimesNow } from '@inkeep/openknowledge-daemon';
import { folderVolumeUuid } from '@inkeep/openknowledge-native-config';
import { getLogger } from '@inkeep/openknowledge-server';
import {
  AGENT_UPLOAD_COLUMNS,
  AGENT_UPLOAD_INDEXES,
  agentUploadIndexes,
} from '@inkeep/openknowledge-sqlite-storage/db/agent-upload-fields-scenario.test-helper';
import { migrations } from '@inkeep/openknowledge-sqlite-storage/db/migrations.generated';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { readBrainSummary } from './brain-summary.ts';
import { checkLocalBrainFolder } from './discovery.ts';
import { BrainFolderCopyError, BrainOpenElsewhereError } from './import.ts';
import { useEarlierFolderLocator } from './in-folder-locator.test-helper.ts';
import { BrainDatabaseMissingError, type OpenLocalBrain, openLocalBrain } from './open.ts';

vi.mock('@inkeep/openknowledge-native-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-native-config')>();
  return { ...actual, folderVolumeUuid: vi.fn(actual.folderVolumeUuid) };
});
vi.mock('@inkeep/openknowledge-daemon', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-daemon')>();
  return { ...actual, statKeepsBirthTimesNow: vi.fn(actual.statKeepsBirthTimesNow) };
});

let folder: string;
let stateRoot: string;
const opened: OpenLocalBrain[] = [];
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-local-open-'));
  stateRoot = await mkdtemp(join(tmpdir(), 'ok-local-open-state-'));
});
afterEach(async () => {
  for (const brain of opened.splice(0)) brain.close();
  await rm(folder, { recursive: true, force: true });
  await rm(stateRoot, { recursive: true, force: true });
});
async function open(initialName?: string) {
  const brain = await openLocalBrain({ projectDir: folder, folder, stateRoot, initialName });
  opened.push(brain);
  return brain;
}

async function identityRead(path: string) {
  const stat = await lstat(path, { bigint: true });
  return {
    root_inode: String(stat.ino),
    root_volume_uuid: process.platform === 'darwin' ? folderVolumeUuid(path) : null,
    root_birth_ns:
      process.platform === 'linux' && statKeepsBirthTimesNow() && stat.birthtimeNs > 0n
        ? stat.birthtimeNs.toString()
        : null,
  };
}

async function identityRecorded(brain: OpenLocalBrain) {
  return (
    await brain.db.query(
      'SELECT root_inode, root_volume_uuid, root_birth_ns FROM local_import_manifests',
    )
  ).rows;
}

test('opens a folder into its central UUID database and reopens the same identity', async () => {
  await writeFile(join(folder, 'note.md'), '\uFEFF# original\r\n');
  const first = await open();
  expect(await first.readDetails()).toEqual({ name: basename(folder), description: '' });
  expect(first.folder).toBe(await realpath(folder));
  expect(await identityRecorded(first)).toEqual([await identityRead(await realpath(folder))]);
  expect(first.db.file).toBe(join(stateRoot, 'brains', first.projectId, 'project.sqlite'));
  expect(
    (
      await first.db.query(
        "SELECT name FROM sqlite_master WHERE name IN ('recovery_episode', 'recovery_operation')",
      )
    ).rows,
  ).toEqual([]);
  const brainId = first.projectId;
  first.close();
  opened.splice(0);
  await writeFile(join(first.stateDirectory, 'summary.json'), '{"version":1,');
  const second = await open('Another name');
  expect((await second.readDetails()).name).toBe(basename(folder));
  expect(second.projectId).toBe(brainId);
  expect(readBrainSummary(second.stateDirectory)).toMatchObject({
    brainId: brainId,
    rootPath: await realpath(folder),
    state: 'active',
  });
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('\uFEFF# original\r\n');
  expect((await second.db.query('SELECT doc_id FROM docs')).rows).toHaveLength(1);
  expect(
    (
      await second.db.query(
        "SELECT name FROM sqlite_master WHERE name IN ('recovery_episode', 'recovery_operation')",
      )
    ).rows,
  ).toEqual([]);
});

test("renaming a brain stores the new name and its summary file shows it, while the folder's name is unchanged", async () => {
  const brain = await open('Field notes');
  expect(readBrainSummary(brain.stateDirectory)?.name).toBe('Field notes');

  expect(await brain.updateDetails({ name: 'Lab journal' })).toEqual({
    name: 'Lab journal',
    description: '',
  });

  expect((await brain.readDetails()).name).toBe('Lab journal');
  expect(readBrainSummary(brain.stateDirectory)).toMatchObject({
    brainId: brain.projectId,
    name: 'Lab journal',
    rootPath: await realpath(folder),
  });
});

test('a description is stored beside the name, changes alone, and clears with an empty string', async () => {
  const brain = await open('Field notes');

  expect(await brain.updateDetails({ description: 'Bird counts from the north ridge' })).toEqual({
    name: 'Field notes',
    description: 'Bird counts from the north ridge',
  });
  expect(await brain.updateDetails({ name: 'Lab journal' })).toEqual({
    name: 'Lab journal',
    description: 'Bird counts from the north ridge',
  });
  expect(await brain.updateDetails({ description: '' })).toEqual({
    name: 'Lab journal',
    description: '',
  });
  expect(await brain.readDetails()).toEqual({ name: 'Lab journal', description: '' });
});

test('an import stopped partway finishes on the next open, which keeps the usual checkpoint size', async () => {
  for (let index = 0; index < 100; index++)
    await writeFile(join(folder, `note-${index}.md`), `# Note ${index}\n`);
  await expect(
    openLocalBrain({
      projectDir: folder,
      folder,
      stateRoot,
      onImportProgress: (progress) => {
        if (progress.phase === 'importing' && progress.done === 40)
          throw new Error('stopped partway');
      },
    }),
  ).rejects.toThrow('stopped partway');

  const brain = await open();
  expect(
    (
      await brain.db.query<{ count: number }>(
        'SELECT count(*) AS count FROM docs WHERE deleted_at IS NULL',
      )
    ).rows[0]?.count,
  ).toBe(100);
  expect((await brain.db.query('SELECT state FROM local_projection_bindings')).rows).toEqual([
    { state: 'active' },
  ]);
  expect((await brain.db.query('PRAGMA wal_autocheckpoint')).rows).toEqual([
    { wal_autocheckpoint: 1000 },
  ]);
});

test('a local brain database opens and reopens with every shipped migration, the agent upload fields included', async () => {
  await writeFile(join(folder, 'note.md'), 'note');
  const first = await open();
  first.close();
  opened.splice(0);
  const brain = await open();

  const columns = (await brain.db.query<{ name: string }>("PRAGMA table_info('uploads')")).rows.map(
    (row) => row.name,
  );
  expect(columns).toEqual(expect.arrayContaining([...AGENT_UPLOAD_COLUMNS]));
  expect(await agentUploadIndexes(brain.db)).toEqual([...AGENT_UPLOAD_INDEXES]);
  expect(
    (
      await brain.db.query<{ hash: string }>(
        'SELECT hash FROM __drizzle_migrations ORDER BY created_at',
      )
    ).rows.map((row) => row.hash),
  ).toEqual(migrations.map((migration) => migration.hash));
});

test('an in-place skill that appears on disk changes content exclusion once, when the intake refreshes', async () => {
  const brain = await open();
  const changes = vi.fn();
  const stop = brain.onContentExclusionChange(changes);
  const skill = '.agents/skills/demo/SKILL.md';
  expect(brain.filter.isExcluded(skill)).toBe(true);

  await mkdir(join(folder, '.agents', 'skills', 'demo'), { recursive: true });
  await writeFile(join(folder, skill), '---\nname: demo\ndescription: d\n---\n\n# Demo\n');
  brain.intakeFilter.refresh();
  expect(brain.filter.isExcluded(skill)).toBe(false);
  expect(changes).toHaveBeenCalledTimes(1);

  brain.intakeFilter.refresh();
  expect(changes).toHaveBeenCalledTimes(1);

  stop();
  await rm(join(folder, '.agents'), { recursive: true });
  brain.intakeFilter.refresh();
  expect(brain.filter.isExcluded(skill)).toBe(true);
  expect(changes).toHaveBeenCalledTimes(1);
});

test.skipIf(process.platform === 'win32')(
  'rejected import leaves no folder locator and resumes the original central staging database',
  async () => {
    await writeFile(join(folder, 'Note.md'), 'one');
    execFileSync('mkfifo', [join(folder, 'note.mdx')]);
    await expect(open()).rejects.toThrow('non-regular document');
    await expect(readFile(join(brainLockDir(folder), 'brain.json'))).rejects.toThrow();
    const before = await readdir(join(stateRoot, 'brains'));
    expect(before).toHaveLength(1);
    await rm(join(folder, 'note.mdx'));
    const brain = await open();
    expect(brain.projectId).toBe(before[0]);
  },
);

test('a missing database behind an activated locator is never replaced', async () => {
  await writeFile(join(folder, 'note.md'), 'retained');
  const brain = await open();
  brain.close();
  opened.splice(0);
  await rm(brain.db.file);
  await expect(open()).rejects.toBeInstanceOf(BrainDatabaseMissingError);
  await expect(readFile(brain.db.file)).rejects.toThrow();
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('retained');
});

test('an explicit re-import rebuilds a missing database from the files and sets the old locator aside', async () => {
  await writeFile(join(folder, 'note.md'), 'retained');
  const brain = await open();
  const staleId = brain.projectId;
  brain.close();
  opened.splice(0);
  await rm(brain.db.file);
  await writeFile(join(folder, 'later.md'), 'edited while the database was gone');

  const rebuilt = await openLocalBrain({
    projectDir: folder,
    folder,
    stateRoot,
    reimportMissingDatabase: true,
  });
  opened.push(rebuilt);

  expect(rebuilt.projectId).not.toBe(staleId);
  expect((await rebuilt.db.query('SELECT name FROM docs ORDER BY name')).rows).toEqual([
    { name: 'later.md' },
    { name: 'note.md' },
  ]);
  expect(
    JSON.parse(await readFile(join(brainLockDir(folder), 'brain.json'), 'utf8')),
  ).toMatchObject({
    projectId: rebuilt.projectId,
  });
  expect(
    JSON.parse(
      await readFile(join(brainLockDir(folder), `brain.orphaned-${staleId}.json`), 'utf8'),
    ),
  ).toMatchObject({ projectId: staleId });
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('retained');
});

test('re-import never replaces a database that still exists', async () => {
  await writeFile(join(folder, 'note.md'), 'retained');
  const brain = await open();
  const brainId = brain.projectId;
  brain.close();
  opened.splice(0);
  const reopened = await openLocalBrain({
    projectDir: folder,
    folder,
    stateRoot,
    reimportMissingDatabase: true,
  });
  opened.push(reopened);
  expect(reopened.projectId).toBe(brainId);
});

test('copying only the notes gives each folder an independent database', async () => {
  await writeFile(join(folder, 'note.md'), 'retained');
  const first = await open();
  const copy = join(stateRoot, 'copied-notes');
  await cp(folder, copy, { recursive: true });
  const second = await openLocalBrain({ projectDir: copy, folder: copy, stateRoot });
  opened.push(second);
  expect(second.projectId).not.toBe(first.projectId);
  expect((await second.db.query('SELECT name FROM docs')).rows).toEqual([{ name: 'note.md' }]);
  expect(await readdir(copy)).toEqual(['note.md']);
});

test('renaming a folder with external state imports its notes and leaves the original database intact', async () => {
  await writeFile(join(folder, 'note.md'), 'retained');
  const first = await open();
  const originalDatabase = first.db.file;
  first.close();
  opened.splice(0);
  const renamed = `${folder}-renamed`;
  await rename(folder, renamed);
  folder = renamed;

  const second = await open();
  expect(second.projectId).not.toBe(first.projectId);
  expect((await second.db.query('SELECT name FROM docs')).rows).toEqual([{ name: 'note.md' }]);
  expect((await lstat(originalDatabase)).isFile()).toBe(true);
  expect(await readdir(folder)).toEqual(['note.md']);
});

test('a different folder at the same path cannot take over the original database', async () => {
  await writeFile(join(folder, 'original.md'), '# Original');
  const first = await open();
  const database = first.db.file;
  first.close();
  opened.splice(0);
  const moved = join(stateRoot, 'moved');
  await rename(folder, moved);
  await mkdir(folder);
  await writeFile(join(folder, 'replacement.md'), '# Replacement');

  expect(checkLocalBrainFolder(first.projectId, { stateRoot })).toMatchObject({ kind: 'changed' });
  const second = await open();
  expect(second.projectId).not.toBe(first.projectId);
  expect((await second.db.query('SELECT name FROM docs')).rows).toEqual([
    { name: 'replacement.md' },
  ]);
  expect((await lstat(database)).isFile()).toBe(true);
  expect(await readdir(folder)).toEqual(['replacement.md']);
  expect(await readFile(join(moved, 'original.md'), 'utf8')).toBe('# Original');
});

test('a copied locator cannot attach a second folder to the writable database', async () => {
  await writeFile(join(folder, 'note.md'), 'retained');
  const brain = await open();
  const copy = join(stateRoot, `copy-${randomUUID()}`);
  await cp(folder, copy, { recursive: true });
  await cp(brainLockDir(folder), brainLockDir(copy), { recursive: true });
  await expect(
    openLocalBrain({ projectDir: copy, folder: copy, stateRoot }),
  ).rejects.toBeInstanceOf(BrainFolderCopyError);
  expect((await brain.db.query('SELECT doc_id FROM docs')).rows).toHaveLength(1);
});

describe('an earlier brain with a locator in its folder', () => {
  async function importedAndClosed(): Promise<string> {
    await writeFile(join(folder, 'note.md'), 'kept');
    const brain = await open();
    brain.close();
    opened.splice(0);
    await useEarlierFolderLocator(folder);
    return brain.projectId;
  }

  async function elsewhere(name: string): Promise<string> {
    const parent = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-open-elsewhere-')));
    onTestFinished(() => rm(parent, { recursive: true, force: true }));
    return join(parent, name);
  }

  async function binding(brain: OpenLocalBrain) {
    return (
      await brain.db.query<{ root_path: string; root_device: string; root_inode: string }>(
        `SELECT b.root_path, m.root_device, m.root_inode FROM local_projection_bindings b
         JOIN local_import_manifests m ON m.binding_id = b.binding_id`,
      )
    ).rows;
  }

  async function identityOf(path: string) {
    const stat = await lstat(path, { bigint: true });
    return { root_path: path, root_device: String(stat.dev), root_inode: String(stat.ino) };
  }

  async function openAt(path: string): Promise<OpenLocalBrain> {
    const brain = await openLocalBrain({ projectDir: path, folder: path, stateRoot });
    opened.push(brain);
    return brain;
  }

  test('a folder moved to another directory reopens as the same brain and the binding follows it', async () => {
    const brainId = await importedAndClosed();
    const moved = await elsewhere('moved-notes');
    await rename(folder, moved);

    const reopened = await openAt(moved);

    expect(reopened.projectId).toBe(brainId);
    expect((await reopened.db.query('SELECT name FROM docs')).rows).toEqual([{ name: 'note.md' }]);
    expect(await binding(reopened)).toEqual([await identityOf(moved)]);
    expect(await identityRecorded(reopened)).toEqual([await identityRead(moved)]);
    expect(readBrainSummary(reopened.stateDirectory)?.rootPath).toBe(moved);
    expect(await readFile(join(moved, 'note.md'), 'utf8')).toBe('kept');
  });

  test('a renamed folder reopens as the same brain', async () => {
    const brainId = await importedAndClosed();
    const renamed = `${await realpath(folder)}-renamed`;
    onTestFinished(() => rm(renamed, { recursive: true, force: true }));
    await rename(folder, renamed);

    const reopened = await openAt(renamed);

    expect(reopened.projectId).toBe(brainId);
    expect(await binding(reopened)).toEqual([await identityOf(renamed)]);
  });

  test('a folder restored at its old path with a new inode reopens as the same brain', async () => {
    const brainId = await importedAndClosed();
    const original = await realpath(folder);
    const before = await identityOf(original);
    const backup = await elsewhere('backup');
    await cp(original, backup, { recursive: true });
    const lost = await elsewhere('lost');
    await rename(original, lost);
    await cp(backup, original, { recursive: true });
    await rm(lost, { recursive: true });
    const restored = await identityOf(original);
    expect(restored.root_inode).not.toBe(before.root_inode);

    const reopened = await openAt(original);

    expect(reopened.projectId).toBe(brainId);
    expect(await binding(reopened)).toEqual([restored]);
    expect(await identityRecorded(reopened)).toEqual([await identityRead(original)]);
    expect(readBrainSummary(reopened.stateDirectory)?.rootIdentity).toMatchObject({
      device: restored.root_device,
      inode: restored.root_inode,
    });
  });

  test.skipIf(process.platform === 'win32')(
    'a folder first opened while its second part could not be read records the part when reopened at the same place',
    async () => {
      const unread =
        process.platform === 'darwin'
          ? vi.mocked(folderVolumeUuid).mockImplementation(() => {
              throw new Error('getattrlist failed');
            })
          : vi.mocked(statKeepsBirthTimesNow).mockReturnValue(false);
      onTestFinished(() => {
        unread.mockRestore();
      });
      await writeFile(join(folder, 'note.md'), 'kept');
      const first = await open();
      const { root_inode } = await identityOf(await realpath(folder));
      expect(await identityRecorded(first)).toEqual([
        { root_inode, root_volume_uuid: null, root_birth_ns: null },
      ]);
      expect(readBrainSummary(first.stateDirectory)?.rootIdentity).toMatchObject({
        volumeUuid: null,
        birthNs: null,
      });
      first.close();
      opened.splice(0);
      unread.mockRestore();

      const contentRoot = await realpath(folder);
      const read = await identityRead(contentRoot);
      expect(read.root_volume_uuid ?? read.root_birth_ns).not.toBeNull();
      expect(checkLocalBrainFolder(first.projectId, { stateRoot })).toEqual({
        kind: 'present',
        contentRoot,
        identity: {
          device: expect.any(String),
          inode: root_inode,
          birth: String((await lstat(contentRoot, { bigint: true })).birthtimeNs),
        },
        directoryIdentity: 'same-without-second-part',
      });

      const reopened = await open();

      expect(reopened.projectId).toBe(first.projectId);
      expect(await identityRecorded(reopened)).toEqual([read]);
      expect(readBrainSummary(reopened.stateDirectory)?.rootIdentity).toMatchObject({
        volumeUuid: read.root_volume_uuid,
        birthNs: read.root_birth_ns,
      });
    },
  );

  test('a folder renamed while its brain is open is refused at the new path and the binding stays with the holder', async () => {
    await writeFile(join(folder, 'note.md'), 'kept');
    const holder = await open();
    await useEarlierFolderLocator(folder);
    const original = await realpath(folder);
    const before = await identityOf(original);
    const renamed = await elsewhere('renamed-while-open');
    await rename(original, renamed);

    const refusal = await openLocalBrain({
      projectDir: renamed,
      folder: renamed,
      stateRoot,
    }).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(BrainOpenElsewhereError);
    expect(refusal).toMatchObject({
      folder: renamed,
      holderFolder: original,
      holderPid: process.pid,
      projectId: holder.projectId,
    });
    expect((refusal as Error).message).toContain(`already open from ${original}`);
    expect(await binding(holder)).toEqual([before]);
    holder.close();
    opened.splice(0);
    const reopened = await openAt(renamed);
    expect(reopened.projectId).toBe(holder.projectId);
    expect(await binding(reopened)).toEqual([await identityOf(renamed)]);
  });

  test('a copy opened while the brain is open from a folder whose locator cannot be read is refused as open elsewhere and the failed check is logged', async () => {
    await writeFile(join(folder, 'note.md'), 'kept');
    const holder = await open();
    await useEarlierFolderLocator(folder);
    const original = await realpath(folder);
    const copy = await elsewhere('copy');
    await cp(original, copy, { recursive: true });
    await writeFile(join(original, '.openknowledge/local/brain.json'), '{ not json');
    const warn = vi.spyOn(getLogger('local-brain'), 'warn');
    onTestFinished(() => warn.mockRestore());

    const refusal = await openLocalBrain({ projectDir: copy, folder: copy, stateRoot }).catch(
      (error: unknown) => error,
    );

    expect(refusal).toBeInstanceOf(BrainOpenElsewhereError);
    expect(refusal).toMatchObject({ folder: copy, holderFolder: original });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: holder.projectId,
        folder: copy,
        holderFolder: original,
        err: expect.objectContaining({
          message: expect.stringContaining(`checking whether ${original}, where this brain`),
          cause: expect.any(SyntaxError),
        }),
      }),
      expect.any(String),
    );
    expect((await holder.db.query('SELECT root_path FROM local_projection_bindings')).rows).toEqual(
      [{ root_path: original }],
    );
  });

  test('a copy opened while the original folder still exists is refused and the brain stays with the original', async () => {
    const brainId = await importedAndClosed();
    const original = await realpath(folder);
    const copy = await elsewhere('copy');
    await cp(original, copy, { recursive: true });

    const refusal = await openLocalBrain({ projectDir: copy, folder: copy, stateRoot }).catch(
      (error: unknown) => error,
    );

    expect(refusal).toBeInstanceOf(BrainFolderCopyError);
    expect(refusal).toMatchObject({ folder: copy, original, projectId: brainId });
    const reopened = await openAt(original);
    expect(reopened.projectId).toBe(brainId);
    expect(await binding(reopened)).toEqual([await identityOf(original)]);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a copy whose recorded original has a metadata folder the account cannot search is refused as unreadable metadata',
    async () => {
      await importedAndClosed();
      const original = await realpath(folder);
      const copy = await elsewhere('copy');
      await cp(original, copy, { recursive: true });
      const metadata = join(original, '.openknowledge');
      await chmod(metadata, 0o000);
      try {
        const refusal = await openLocalBrain({ projectDir: copy, folder: copy, stateRoot }).then(
          () => undefined,
          (error: unknown) => error,
        );

        expect(refusal).toMatchObject({
          code: 'unreadable-brain-metadata',
          path: metadata,
        });
      } finally {
        await chmod(metadata, 0o700);
      }
    },
  );

  test.skipIf(process.platform === 'win32')(
    'a copy whose recorded original has its metadata folder replaced by a symbolic link is refused as unsafe metadata',
    async () => {
      await importedAndClosed();
      const original = await realpath(folder);
      const copy = await elsewhere('copy');
      await cp(original, copy, { recursive: true });
      const metadata = join(original, '.openknowledge');
      const relocated = await elsewhere('relocated-metadata');
      await rename(metadata, relocated);
      await symlink(relocated, metadata);

      const refusal = await openLocalBrain({ projectDir: copy, folder: copy, stateRoot }).then(
        () => undefined,
        (error: unknown) => error,
      );

      expect(refusal).toMatchObject({ code: 'unsafe-brain-metadata', path: metadata });
    },
  );

  test('a copy is refused while the original still exists with a damaged locator, and the binding stays with the original', async () => {
    const brainId = await importedAndClosed();
    const original = await realpath(folder);
    const copy = await elsewhere('copy');
    await cp(original, copy, { recursive: true });
    const locator = join(original, '.openknowledge/local/brain.json');
    const intact = await readFile(locator, 'utf8');
    await writeFile(locator, '{ not json');

    const refusal = await openLocalBrain({ projectDir: copy, folder: copy, stateRoot }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toContain(original);
    await writeFile(locator, intact);
    const reopened = await openAt(original);
    expect(reopened.projectId).toBe(brainId);
    expect(await binding(reopened)).toEqual([await identityOf(original)]);
  });

  test('a refused copy opens as a separate brain once its locator is deleted, as the refusal says', async () => {
    const brainId = await importedAndClosed();
    const copy = await elsewhere('copy');
    await cp(folder, copy, { recursive: true });
    const refusal = await openLocalBrain({ projectDir: copy, folder: copy, stateRoot }).then(
      () => undefined,
      (error: unknown) => error,
    );
    const locator = join(brainLockDir(copy), 'brain.json');
    expect(refusal).toBeInstanceOf(BrainFolderCopyError);
    expect((refusal as BrainFolderCopyError).message).toContain(locator);
    await rm(locator);

    const separate = await openAt(copy);

    expect(separate.projectId).not.toBe(brainId);
    expect((await separate.db.query('SELECT name FROM docs')).rows).toEqual([{ name: 'note.md' }]);
  });

  test('a copy becomes the brain once the original folder is gone or no longer carries the locator', async () => {
    const brainId = await importedAndClosed();
    const original = await realpath(folder);
    const first = await elsewhere('first-copy');
    await cp(original, first, { recursive: true });
    await rm(original, { recursive: true });

    const adopted = await openAt(first);
    expect(adopted.projectId).toBe(brainId);
    expect(await binding(adopted)).toEqual([await identityOf(first)]);
    adopted.close();
    opened.splice(0);

    const second = await elsewhere('second-copy');
    await cp(first, second, { recursive: true });
    await mkdir(join(second, '.openknowledge', 'local'), { recursive: true });
    await rename(
      join(brainLockDir(first), 'brain.json'),
      join(second, '.openknowledge/local/brain.json'),
    );

    const readopted = await openAt(second);
    expect(readopted.projectId).toBe(brainId);
    expect(await binding(readopted)).toEqual([await identityOf(second)]);
  });
});

describe('a brain an earlier version stored under projects/', () => {
  test('reopens from that store, and new imports join it until it is moved', async () => {
    await writeFile(join(folder, 'note.md'), 'kept');
    const first = await open();
    const brainId = first.projectId;
    first.close();
    opened.splice(0);
    await rename(join(stateRoot, 'brains'), join(stateRoot, 'projects'));

    const reopened = await open();
    expect(reopened.projectId).toBe(brainId);
    expect(reopened.db.file).toBe(join(stateRoot, 'projects', brainId, 'project.sqlite'));
    expect((await reopened.db.query('SELECT name FROM docs')).rows).toEqual([{ name: 'note.md' }]);

    const other = await mkdtemp(join(tmpdir(), 'ok-local-open-other-'));
    onTestFinished(() => rm(other, { recursive: true, force: true }));
    const second = await openLocalBrain({ projectDir: other, folder: other, stateRoot });
    opened.push(second);
    expect(second.db.file).toBe(join(stateRoot, 'projects', second.projectId, 'project.sqlite'));
    expect(await readdir(stateRoot)).not.toContain('brains');
  });
});

describe('a brain file an earlier version stored as project.json', () => {
  const localDir = () => brainLockDir(folder);

  async function storedAsProjectJson(): Promise<{ projectId: string; locator: string }> {
    await writeFile(join(folder, 'note.md'), 'kept');
    const brain = await open();
    brain.close();
    opened.splice(0);
    await rename(join(localDir(), 'brain.json'), join(localDir(), 'project.json'));
    return {
      projectId: brain.projectId,
      locator: await readFile(join(localDir(), 'project.json'), 'utf8'),
    };
  }

  test('is renamed to brain.json on open, with the same contents', async () => {
    const { projectId: brainId, locator } = await storedAsProjectJson();

    const reopened = await open();

    expect(reopened.projectId).toBe(brainId);
    expect(await readdir(localDir())).toEqual(['brain.json']);
    expect(await readFile(join(localDir(), 'brain.json'), 'utf8')).toBe(locator);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps its name, and the brain still opens, when the folder holding it cannot be written',
    async () => {
      const { projectId: brainId } = await storedAsProjectJson();
      await chmod(localDir(), 0o500);
      try {
        const reopened = await open();

        expect(reopened.projectId).toBe(brainId);
        expect(await readdir(localDir())).toEqual(['project.json']);
      } finally {
        await chmod(localDir(), 0o700);
      }
    },
  );

  test.each([
    ['the same brain', true],
    ['a second brain it imported', false],
  ])(
    'loses to brain.json, and neither file changes, when an earlier version writes it again for %s',
    async (_case, sameBrain) => {
      const { projectId: brainId } = await storedAsProjectJson();
      const renamed = await open();
      const brainFile = await readFile(join(localDir(), 'brain.json'), 'utf8');
      renamed.close();
      opened.splice(0);
      const earlier = sameBrain
        ? brainFile
        : `${JSON.stringify({ formatVersion: 1, projectId: randomUUID(), generation: randomUUID() })}\n`;
      await writeFile(join(localDir(), 'project.json'), earlier);
      const stored = await readdir(join(stateRoot, 'brains'));

      const reopened = await open();

      expect(reopened.projectId).toBe(brainId);
      expect(reopened.db.file).toBe(join(stateRoot, 'brains', brainId, 'project.sqlite'));
      expect(await readFile(join(localDir(), 'brain.json'), 'utf8')).toBe(brainFile);
      expect(await readFile(join(localDir(), 'project.json'), 'utf8')).toBe(earlier);
      expect(await readdir(join(stateRoot, 'brains'))).toEqual(stored);
    },
  );
});
