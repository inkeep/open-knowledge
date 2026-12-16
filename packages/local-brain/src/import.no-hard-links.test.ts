import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import {
  NO_REPLACE_PUBLICATION_UNSUPPORTED,
  UnsupportedBrainFilesystemError as UnsupportedProjectFilesystemError,
} from '@inkeep/openknowledge-daemon';
import { applyLocalBrainMigrations as applyLocalProjectMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import {
  type NodeBrainDb as NodeProjectDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/db/open';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { LocalBrainImport } from './import.ts';
import { identifyRoot } from './inventory.ts';
import { type BrainLocator, publishBrainLocator, readBrainLocator } from './locator.ts';

const drive = vi.hoisted(() => ({
  failure: undefined as { readonly message: string; readonly code: string } | undefined,
  directory: undefined as string | undefined,
  landsFirst: false,
}));

const refusedLink = {
  message: 'Operation not permitted (os error 1)',
  code: NO_REPLACE_PUBLICATION_UNSUPPORTED,
};

vi.mock('@inkeep/openknowledge-native-config', async (importOriginal) => {
  const native = await importOriginal<typeof import('@inkeep/openknowledge-native-config')>();
  return {
    ...native,
    publishFile(from: string, to: string, replace: boolean): void {
      if (
        replace ||
        drive.failure === undefined ||
        (drive.directory !== undefined && dirname(to) !== drive.directory)
      ) {
        native.publishFile(from, to, replace);
        return;
      }
      if (drive.landsFirst) native.publishFile(from, to, false);
      throw Object.assign(new Error(drive.failure.message), { code: drive.failure.code });
    },
  };
});

let folder: string;
let stateDir: string;
let db: NodeProjectDb;
let importer: LocalBrainImport | undefined;
let locator: BrainLocator;

beforeEach(async () => {
  drive.failure = refusedLink;
  drive.directory = undefined;
  drive.landsFirst = false;
  importer = undefined;
  folder = await realpath(await mkdtemp(join(tmpdir(), 'ok-no-hard-links-')));
  stateDir = await mkdtemp(join(tmpdir(), 'ok-no-hard-links-state-'));
  db = openNodeSqliteDb(join(stateDir, 'project.sqlite'));
  await applyLocalProjectMigrations(db);
  locator = { formatVersion: 1, projectId: randomUUID(), generation: randomUUID() };
});

async function openImporter(metadataRoot?: string): Promise<LocalBrainImport> {
  importer = await LocalBrainImport.open({
    db,
    folder,
    ...(metadataRoot === undefined ? {} : { metadataRoot }),
    stateDir,
    projectId: locator.projectId,
    bindingId: randomUUID(),
    generation: locator.generation,
    filter: { isExcluded: () => false, isDirExcluded: () => false },
    versionCeiling: 2,
    locatorFormatVersion: 1,
  });
  return importer;
}

afterEach(async () => {
  importer?.close();
  db.close();
  await rm(folder, { recursive: true, force: true });
  await rm(stateDir, { recursive: true, force: true });
});

const metadata = () => brainLockDir(folder);

test('a first import on a drive that cannot add a file without replacing one refuses before importing any page', async () => {
  const importer = await openImporter();
  await writeFile(join(folder, 'note.md'), '# Note\n');

  const refusal = await importer.stage().then(
    () => undefined,
    (error: unknown) => error,
  );

  expect(refusal).toBeInstanceOf(UnsupportedProjectFilesystemError);
  expect(refusal).toMatchObject({ code: 'unsupported-project-filesystem', path: folder });
  expect((refusal as Error).message).toContain(
    `did not open ${folder} because the drive that holds ${metadata()}`,
  );
  expect((refusal as Error).message).toContain('Operation not permitted (os error 1)');
  expect((refusal as Error).message).toContain(
    'On Linux, exFAT and FAT32 drives work, but FUSE mounts without hard links do not; on macOS, exFAT and FAT drives do not.',
  );
  expect((refusal as Error).message).toContain(
    `Move ${folder} to a drive formatted as APFS, ext4 or NTFS`,
  );
  expect((await db.query('SELECT doc_id FROM docs')).rows).toEqual([]);
  expect(await readdir(metadata())).toEqual([]);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('# Note\n');
});

test('the same first import proceeds on a drive that can add files without replacing', async () => {
  const importer = await openImporter();
  drive.failure = undefined;
  await writeFile(join(folder, 'note.md'), '# Note\n');

  expect(await importer.stage()).toBe(1);
  expect(await readdir(metadata()).catch(() => [])).toEqual([]);
});

test.each(['content', 'locator'] as const)(
  'an import with external metadata refuses an unsupported %s drive before importing',
  async (target) => {
    const locatorDirectory = brainLockDir(stateDir);
    const importer = await openImporter(stateDir);
    drive.directory = target === 'content' ? folder : locatorDirectory;
    const note = '# Note\n';
    await writeFile(join(folder, 'note.md'), note);

    await expect(importer.stage()).rejects.toMatchObject({
      code: 'unsupported-project-filesystem',
      path: folder,
      message: expect.stringContaining(`drive that holds ${drive.directory}`),
    });

    expect((await db.query('SELECT doc_id FROM docs')).rows).toEqual([]);
    expect(await readdir(folder)).toEqual(['note.md']);
    expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe(note);
  },
);

test('a locator refused on such a drive is explained and leaves no locator or staged file', async () => {
  const root = await identifyRoot(folder);

  const refusal = await publishBrainLocator(root, locator, 2).then(
    () => undefined,
    (error: unknown) => error,
  );

  expect(refusal).toMatchObject({ code: 'unsupported-project-filesystem', path: folder });
  expect(await readBrainLocator(root, 2)).toBeNull();
  expect(await readdir(metadata())).toEqual([]);
});

test('a refusal because another locator took the name is not blamed on the drive', async () => {
  drive.failure = { message: 'File exists (os error 17)', code: 'GenericFailure' };
  drive.landsFirst = true;
  const root = await identifyRoot(folder);

  const refusal = await publishBrainLocator(root, locator, 2).then(
    () => undefined,
    (error: unknown) => error,
  );

  expect(refusal).not.toBeInstanceOf(UnsupportedProjectFilesystemError);
  expect(refusal).toMatchObject({ message: 'File exists (os error 17)' });
});

test('a first import on a full drive fails with the drive error, not as an unsupported drive', async () => {
  const importer = await openImporter();
  drive.failure = { message: 'No space left on device (os error 28)', code: 'GenericFailure' };
  await writeFile(join(folder, 'note.md'), '# Note\n');

  const failure = await importer.stage().then(
    () => undefined,
    (error: unknown) => error,
  );

  expect(failure).not.toBeInstanceOf(UnsupportedProjectFilesystemError);
  expect(failure).toMatchObject({ message: 'No space left on device (os error 28)' });
  expect((await db.query('SELECT doc_id FROM docs')).rows).toEqual([]);
});

test('a first import with external metadata on a full content drive fails with the drive error', async () => {
  const importer = await openImporter(stateDir);
  drive.failure = { message: 'No space left on device (os error 28)', code: 'GenericFailure' };
  drive.directory = folder;
  await writeFile(join(folder, 'note.md'), '# Note\n');

  const failure = await importer.stage().then(
    () => undefined,
    (error: unknown) => error,
  );

  expect(failure).not.toBeInstanceOf(UnsupportedProjectFilesystemError);
  expect(failure).toMatchObject({ message: 'No space left on device (os error 28)' });
  expect((await db.query('SELECT doc_id FROM docs')).rows).toEqual([]);
  expect(await readdir(folder)).toEqual(['note.md']);
});
