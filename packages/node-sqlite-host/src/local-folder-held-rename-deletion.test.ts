import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, onTestFinished, test } from 'vitest';
import {
  deletePage,
  makeFolderHostSandbox,
  renamePage,
  writeAt,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const SAVED = '# Old\n\nSaved.\n';
const OUTSIDE = 'Outside at the new name.\n';
const EDITED = `${SAVED}\nEdited outside.\n`;

async function v1(host: LocalFolderHost, method: string, route: string, body: unknown) {
  const response = await fetch(`${host.url}/v1/brains/local/${route}`, {
    method,
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify(body),
  });
  expect(response.ok, await response.clone().text()).toBe(true);
}

async function pageText(host: LocalFolderHost, docName: string): Promise<string> {
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path: `${docName}.md` })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { content: string }).content;
}

async function restoreFromTrash(host: LocalFolderHost, path: string): Promise<number> {
  const listed = await fetch(`${host.url}/v1/brains/local/trash`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  const { items } = (await listed.json()) as { items: { id: string; path: string }[] };
  const entry = items.find((candidate) => candidate.path === path);
  if (entry === undefined) throw new Error(`${path} is not in the trash`);
  const restored = await fetch(
    `${host.url}/v1/brains/local/trash/${encodeURIComponent(entry.id)}/restore`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: '{}',
    },
  );
  return restored.status;
}

function onDisk(path: string): Promise<string | null> {
  return readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function livePages(host: LocalFolderHost): Promise<{ name: string; doc_id: string }[]> {
  return (
    await host.localBrain.project.db.query<{ name: string; doc_id: string }>(
      "SELECT CASE WHEN name GLOB '*.mdx' THEN substr(name, 1, length(name) - 4) WHEN name GLOB '*.md' THEN substr(name, 1, length(name) - 3) ELSE name END AS name, doc_id FROM docs WHERE deleted_at IS NULL ORDER BY name",
      [],
    )
  ).rows;
}

async function pageRenamedWhileItsRenameWaits(outsideFileAtNewName: boolean) {
  const sandbox = await makeFolderHostSandbox({ 'old.md': SAVED }, 'ok-held-rename-deletion-');
  onTestFinished(() => sandbox.close());
  const heldPublication = new Set(['renamed.md']);
  const host = await sandbox.start({
    holdPublication: (relPath) => heldPublication.has(relPath),
  });
  await host.opening;
  const page = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('old.md'));
  if (page === undefined) throw new Error('old.md was not taken in');
  await renamePage(host, 'old.md', 'renamed.md');
  if (outsideFileAtNewName) {
    await sandbox.write('renamed.md', OUTSIDE);
    heldPublication.clear();
  }
  await host.localBrain.files.reconcile();
  const oldFile = join(sandbox.folder, 'old.md');
  const newFile = join(sandbox.folder, 'renamed.md');
  expect(await onDisk(oldFile)).toBe(SAVED);
  expect(await onDisk(newFile)).toBe(outsideFileAtNewName ? OUTSIDE : null);
  const holdTheDeletion = () => heldPublication.add('renamed.md');
  const release = async () => {
    heldPublication.clear();
    for (let pass = 0; pass < 3; pass += 1) await host.localBrain.files.reconcile();
  };
  const deleteThePage = async () => {
    expect(await deletePage(host, 'renamed.md')).toBe(200);
    await release();
  };
  return { host, page, oldFile, newFile, holdTheDeletion, release, deleteThePage };
}

test('deleting a page whose rename is held by a file at its new name removes its file at the old name, and the page stays deleted', async () => {
  const { host, page, oldFile, newFile, deleteThePage } =
    await pageRenamedWhileItsRenameWaits(true);

  await deleteThePage();

  expect(await onDisk(oldFile)).toBeNull();
  expect(await onDisk(newFile)).toBe(OUTSIDE);
  const pages = await livePages(host);
  expect(pages.map(({ name }) => name)).toEqual(['renamed']);
  expect(pages.map(({ doc_id }) => doc_id)).not.toContain(page);
});

test('deleting a page whose rename has not reached disk removes its file at the old name, and the page stays deleted', async () => {
  const { host, oldFile, newFile, deleteThePage } = await pageRenamedWhileItsRenameWaits(false);

  await deleteThePage();

  expect(await onDisk(oldFile)).toBeNull();
  expect(await onDisk(newFile)).toBeNull();
  expect(await livePages(host)).toEqual([]);
});

test('deleting a page whose rename is held keeps its file at the old name when an outside edit lands there before the deletion reaches disk, and the file comes in as a page', async () => {
  const { host, page, oldFile, newFile, holdTheDeletion, release } =
    await pageRenamedWhileItsRenameWaits(true);
  holdTheDeletion();
  expect(await deletePage(host, 'renamed.md')).toBe(200);
  await writeFile(oldFile, EDITED);
  await host.localBrain.files.reconcile();
  expect(await onDisk(oldFile)).toBe(EDITED);
  expect((await livePages(host)).map(({ name }) => name)).toEqual(['renamed']);

  await release();

  expect(await onDisk(oldFile)).toBe(EDITED);
  expect(await onDisk(newFile)).toBe(OUTSIDE);
  const pages = await livePages(host);
  expect(pages.map(({ name }) => name)).toEqual(['old', 'renamed']);
  expect(pages.map(({ doc_id }) => doc_id)).not.toContain(page);
});

test('deleting a page whose rename is held removes its file at the old name once file sync has taken in an outside edit there, and the page in the trash keeps the edit', async () => {
  const { host, page, oldFile, newFile, deleteThePage } =
    await pageRenamedWhileItsRenameWaits(true);
  await writeFile(oldFile, EDITED);
  await host.localBrain.files.reconcile();
  expect(await pageText(host, 'renamed')).toBe(EDITED);

  await deleteThePage();

  expect(await onDisk(oldFile)).toBeNull();
  expect(await onDisk(newFile)).toBe(OUTSIDE);
  const pages = await livePages(host);
  expect(pages.map(({ name }) => name)).toEqual(['renamed']);
  expect(pages.map(({ doc_id }) => doc_id)).not.toContain(page);
  await renamePage(host, 'renamed.md', 'outside.md');
  await host.localBrain.files.reconcile();
  expect(await restoreFromTrash(host, 'renamed.md')).toBe(200);
  await host.localBrain.files.reconcile();
  expect(host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('renamed.md'))).toBe(
    page,
  );
  expect(await pageText(host, 'renamed')).toBe(EDITED);
  expect(await onDisk(newFile)).toBe(EDITED);
});

test('deleting a page whose rename is held keeps its file at the old name when a new page there holds the same text', async () => {
  const { host, page, oldFile, newFile, deleteThePage } =
    await pageRenamedWhileItsRenameWaits(true);
  await v1(host, 'POST', 'documents', { path: 'old.md', content: '' });
  const written = await writeAt(
    host,
    'old.md',
    { content: SAVED, mode: 'replace' },
    { create: false },
  );
  expect(written.status, JSON.stringify(written.body)).toBe(200);
  await host.localBrain.files.reconcile();
  const newPage = host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('old.md'));
  if (newPage === undefined) throw new Error('the new page at old.md was not created');

  await deleteThePage();

  expect(await onDisk(oldFile)).toBe(SAVED);
  expect(await onDisk(newFile)).toBe(OUTSIDE);
  const pages = await livePages(host);
  expect(pages.map(({ name }) => name)).toEqual(['old', 'renamed']);
  expect(pages.find(({ name }) => name === 'old')?.doc_id).toBe(newPage);
  expect(pages.map(({ doc_id }) => doc_id)).not.toContain(page);
});
