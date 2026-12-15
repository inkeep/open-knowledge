import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  call,
  documentContent,
  type FolderHostSandbox,
  fileActions,
  filesIn,
  listing,
  makeFolderHostSandbox,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

function probeCaseInsensitiveTmp(): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'ok-restore-case-variant-probe-'));
  try {
    writeFileSync(join(dir, 'Probe.md'), 'x');
    return existsSync(join(dir, 'probe.md'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const CASE_INSENSITIVE_TMP = probeCaseInsensitiveTmp();

const TRASHED_PAGE = '# Notes from the brain\n';
const ARRIVED_PAGE = '# notes written by another app, longer than the trashed one\n';
const TRASHED_CLIP = Buffer.from('trashed clip bytes');
const ARRIVED_CLIP = Buffer.from('clip bytes written by another app');

const sandboxes: FolderHostSandbox[] = [];

afterEach(async () => {
  for (const sandbox of sandboxes.splice(0)) await sandbox.close();
});

async function startWith(files: Readonly<Record<string, string>>) {
  const sandbox = await makeFolderHostSandbox(files, 'ok-restore-case-variant-');
  sandboxes.push(sandbox);
  const host = await sandbox.start();
  await host.opening;
  await host.localBrain.files.reconcile();
  return { sandbox, host };
}

async function deleteToTrash(
  host: LocalFolderHost,
  kind: 'file' | 'asset' | 'folder',
  path: string,
): Promise<string> {
  const deleted = await fileActions(host).delete({ kind, path });
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  return deleted.body.trashEntry.id;
}

function restoreEntry(host: LocalFolderHost, entryId: string) {
  return call(host, 'POST', `trash/${encodeURIComponent(entryId)}/restore`, {});
}

test('a page restored after a file whose name differs only in case appears outside the app comes back under the first free numbered name, and both keep their text', async () => {
  const { sandbox, host } = await startWith({ 'Notes.md': TRASHED_PAGE });
  const entryId = await deleteToTrash(host, 'file', 'Notes.md');
  expect(await host.settleProjection(5000)).toBe(true);
  await writeFile(join(sandbox.folder, 'notes.md'), ARRIVED_PAGE);
  expect(existsSync(join(sandbox.folder, 'Notes.md'))).toBe(CASE_INSENSITIVE_TMP);

  expect(await restoreEntry(host, entryId)).toMatchObject({
    status: 200,
    body: { restoredPath: 'Notes-1.md' },
  });
  expect(await host.settleProjection(5000)).toBe(true);

  expect(filesIn(sandbox.folder)).toEqual(['Notes-1.md', 'notes.md']);
  expect(await readFile(join(sandbox.folder, 'Notes-1.md'), 'utf8')).toBe(TRASHED_PAGE);
  expect(await readFile(join(sandbox.folder, 'notes.md'), 'utf8')).toBe(ARRIVED_PAGE);
  expect(await documentContent(host, 'Notes-1')).toBe(TRASHED_PAGE);
  expect(await documentContent(host, 'notes')).toBe(ARRIVED_PAGE);
}, 60000);

test('an attachment restored after a file whose name differs only in case appears outside the app comes back under the first free numbered name, and both keep their bytes', async () => {
  const { sandbox, host } = await startWith({ 'media/page.md': '# Media\n' });
  await writeFile(join(sandbox.folder, 'media/Clip.png'), TRASHED_CLIP);
  await host.localBrain.files.reconcile();
  const entryId = await deleteToTrash(host, 'asset', 'media/Clip.png');
  expect(listing(join(sandbox.folder, 'media'))).toEqual(['page.md']);
  await writeFile(join(sandbox.folder, 'media/clip.png'), ARRIVED_CLIP);
  expect(existsSync(join(sandbox.folder, 'media/Clip.png'))).toBe(CASE_INSENSITIVE_TMP);

  expect(await restoreEntry(host, entryId)).toMatchObject({
    status: 200,
    body: { restoredPath: 'media/Clip-1.png', filesMissing: false },
  });

  expect(listing(join(sandbox.folder, 'media'))).toEqual(['Clip-1.png', 'clip.png', 'page.md']);
  expect(await readFile(join(sandbox.folder, 'media/Clip-1.png'))).toEqual(TRASHED_CLIP);
  expect(await readFile(join(sandbox.folder, 'media/clip.png'))).toEqual(ARRIVED_CLIP);
}, 60000);

test('a folder restored after a folder whose name differs only in case appears outside the app comes back under the first free numbered name with its page and attachment, and the other folder keeps its files', async () => {
  const { sandbox, host } = await startWith({ 'Archive/page.md': TRASHED_PAGE });
  await writeFile(join(sandbox.folder, 'Archive/Clip.png'), TRASHED_CLIP);
  await host.localBrain.files.reconcile();
  const entryId = await deleteToTrash(host, 'folder', 'Archive');
  expect(await host.settleProjection(5000)).toBe(true);
  await sandbox.write('archive/page.md', ARRIVED_PAGE);
  await writeFile(join(sandbox.folder, 'archive/Clip.png'), ARRIVED_CLIP);
  expect(existsSync(join(sandbox.folder, 'Archive/Clip.png'))).toBe(CASE_INSENSITIVE_TMP);

  expect(await restoreEntry(host, entryId)).toMatchObject({
    status: 200,
    body: { restoredPath: 'Archive-1', filesMissing: false },
  });
  expect(await host.settleProjection(5000)).toBe(true);

  expect(listing(join(sandbox.folder, 'Archive-1'))).toEqual(['Clip.png', 'page.md']);
  expect(listing(join(sandbox.folder, 'archive'))).toEqual(['Clip.png', 'page.md']);
  expect(await readFile(join(sandbox.folder, 'Archive-1/page.md'), 'utf8')).toBe(TRASHED_PAGE);
  expect(await readFile(join(sandbox.folder, 'Archive-1/Clip.png'))).toEqual(TRASHED_CLIP);
  expect(await readFile(join(sandbox.folder, 'archive/page.md'), 'utf8')).toBe(ARRIVED_PAGE);
  expect(await readFile(join(sandbox.folder, 'archive/Clip.png'))).toEqual(ARRIVED_CLIP);
  expect(await documentContent(host, 'Archive-1/page')).toBe(TRASHED_PAGE);
  expect(await documentContent(host, 'archive/page')).toBe(ARRIVED_PAGE);
}, 60000);
