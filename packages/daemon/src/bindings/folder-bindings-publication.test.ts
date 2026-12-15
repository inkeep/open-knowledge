import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { probeContentFolderPublication } from '../folder-publication.ts';
import type { FolderBindingManagerDeps } from './folder-bindings.ts';
import { makeHarness, URL_A } from './folder-bindings-harness.test-helper.ts';

const drive = vi.hoisted(() => ({ refusingFolders: new Set<string>() }));

vi.mock('@inkeep/openknowledge-native-config', async (importOriginal) => {
  const native = await importOriginal<typeof import('@inkeep/openknowledge-native-config')>();
  return {
    ...native,
    publishFile(from: string, to: string, replace: boolean): void {
      if (!replace && drive.refusingFolders.has(dirname(to))) {
        throw Object.assign(new Error('Operation not supported (os error 45)'), {
          code: 'no-replace-publication-unsupported',
        });
      }
      native.publishFile(from, to, replace);
    },
  };
});

async function pickedFolder(
  refusesPublication: boolean,
  overrides: Partial<FolderBindingManagerDeps> = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-bind-publication-')));
  const folder = join(root, 'Notes');
  onTestFinished(async () => {
    drive.refusingFolders.delete(folder);
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(folder);
  if (refusesPublication) drive.refusingFolders.add(folder);
  const { manager, bindings, principal } = makeHarness({
    promptFolder: async () => folder,
    realpath: (path) => path,
    probeContentFolderPublication,
    mayStartHost: () => false,
    ...overrides,
  });
  onTestFinished(() => manager.dispose());
  return { folder, manager, bindings, principal };
}

test('an unsupported drive is refused when a folder is chosen for an existing Cloud brain', async () => {
  const { folder, manager, bindings } = await pickedFolder(true);

  const result = await manager.bind(URL_A, 'Notes');

  expect(result).toMatchObject({
    ok: false,
    folder,
    reason: 'unsupported-project-filesystem',
    message: expect.stringContaining('APFS'),
  });
  expect(bindings).toEqual([]);
  expect(await readdir(folder)).toEqual([]);
});

test('a populated folder on an unsupported drive is refused before its upload is offered', async () => {
  const confirmSeedFolder = vi.fn(async () => true);
  const { folder, manager, bindings } = await pickedFolder(true, {
    folderState: () => 'exists-nonempty',
    hasCloudDocuments: async () => false,
    confirmSeedFolder,
  });
  await writeFile(join(folder, 'note.md'), '# Note\n');

  const result = await manager.bind(URL_A, 'Notes');

  expect(result).toMatchObject({ ok: false, folder, reason: 'unsupported-project-filesystem' });
  expect(confirmSeedFolder).not.toHaveBeenCalled();
  expect(bindings).toEqual([]);
  expect(await readdir(folder)).toEqual(['note.md']);
});

test('a compatible drive can keep a folder for an existing Cloud brain', async () => {
  const { folder, manager, bindings } = await pickedFolder(false);

  await expect(manager.bind(URL_A, 'Notes')).resolves.toEqual({ ok: true, folder });
  expect(bindings).toMatchObject([{ projectUrl: URL_A, folder }]);
  expect(await readdir(folder)).toEqual([]);
});

test('choosing a turned-off folder again restores its binding when publication would fail', async () => {
  const { folder, manager, bindings } = await pickedFolder(false);
  await expect(manager.bind(URL_A, 'Notes')).resolves.toEqual({ ok: true, folder });
  await manager.unbind(URL_A);
  await expect(manager.retiredFolders(URL_A)).resolves.toMatchObject([{ folder, sync: 'off' }]);

  drive.refusingFolders.add(folder);

  await expect(manager.bind(URL_A, 'Notes')).resolves.toEqual({ ok: true, folder });
  expect(bindings).toMatchObject([{ projectUrl: URL_A, folder }]);
  await expect(manager.retiredFolders(URL_A)).resolves.toEqual([]);
});

test('refusing a retired replacement for a different account keeps the current binding', async () => {
  const { folder, manager, bindings, principal } = await pickedFolder(false);
  await expect(manager.bind(URL_A, 'Notes')).resolves.toEqual({ ok: true, folder });
  await manager.unbind(URL_A);
  await expect(manager.retiredFolders(URL_A)).resolves.toMatchObject([{ folder, sync: 'off' }]);

  principal.value = 'principal-b';
  const currentFolder = join(dirname(folder), 'Current');
  await mkdir(currentFolder);
  await expect(manager.bind(URL_A, 'Notes', currentFolder)).resolves.toEqual({
    ok: true,
    folder: currentFolder,
  });
  drive.refusingFolders.add(folder);

  const result = await manager.change(URL_A, 'Notes');

  expect({ result, bindings }).toMatchObject({
    result: { ok: false, reason: 'unsupported-project-filesystem', folder },
    bindings: [{ projectUrl: URL_A, folder: currentFolder, principalId: 'principal-b' }],
  });
});
