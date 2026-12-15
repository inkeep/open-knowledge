import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { isUnhiddenOrPublicationArtifact } from '../../daemon/src/publication-artifact.test-helper.ts';
import {
  call,
  documentIdOf,
  type FolderHostSandbox,
  fileActions,
  makeFolderHostSandbox,
  onDisk,
  settledOrRefusal,
  trashedPaths,
  unsettledObligations,
  writeAt,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const SAVED = '# Notes\n\nDraft.\n';
const AGENT_EDIT = '# Notes\n\nAgent edit.\n';
const PERSON_EDIT = '# Notes\n\nMy own change.\n';

function listing(path: string): readonly string[] | 'absent' {
  return existsSync(path)
    ? readdirSync(path).filter(isUnhiddenOrPublicationArtifact).sort()
    : 'absent';
}

async function livePages(host: LocalFolderHost): Promise<readonly string[]> {
  return (
    await host.localBrain.project.db.query<{ name: string }>(
      "SELECT CASE WHEN name GLOB '*.mdx' THEN substr(name, 1, length(name) - 4) WHEN name GLOB '*.md' THEN substr(name, 1, length(name) - 3) ELSE name END AS name FROM docs WHERE deleted_at IS NULL ORDER BY name",
      [],
    )
  ).rows.map(({ name }) => name);
}

async function liveFolders(host: LocalFolderHost): Promise<readonly string[]> {
  return (
    await host.localBrain.project.db.query<{ name: string }>(
      'SELECT name FROM folders WHERE deleted_at IS NULL ORDER BY name',
      [],
    )
  ).rows.map(({ name }) => name);
}

async function pageText(host: LocalFolderHost, docName: string): Promise<string | number> {
  const { status, body } = await call(
    host,
    'GET',
    `documents/content?${new URLSearchParams({ path: `${docName}.md` })}`,
  );
  return status === 200 ? body.content : status;
}

async function passes(host: LocalFolderHost, count: number): Promise<void> {
  for (let pass = 0; pass < count; pass += 1) await host.localBrain.files.reconcile();
}

async function restore(host: LocalFolderHost, entryId: string) {
  return call(host, 'POST', `trash/${encodeURIComponent(entryId)}/restore`, {});
}

async function pageWhoseSaveIsHeld(
  files: Readonly<Record<string, string>>,
  page: string,
): Promise<{
  sandbox: FolderHostSandbox;
  host: LocalFolderHost;
  release: () => void;
  docName: string;
}> {
  const sandbox = await makeFolderHostSandbox(files, 'ok-deleted-folder-held-save-');
  onTestFinished(() => sandbox.close());
  const held = new Set([page]);
  const host = await sandbox.start({ holdPublication: (relPath) => held.has(relPath) });
  await host.opening;
  await host.localBrain.files.reconcile();
  const docName = page.replace(/\.md$/, '');
  const edit = await writeAt(
    host,
    page,
    { content: AGENT_EDIT, mode: 'replace' },
    { create: false },
  );
  expect(edit.status).toBe(200);
  expect(edit.body).toMatchObject({ outcome: 'projection_held', saved: false });
  await host.localBrain.files.reconcile();
  expect(await onDisk(join(sandbox.folder, page))).toBe(SAVED);
  return { sandbox, host, release: () => held.clear(), docName };
}

async function folderDeletedWhileItsPageSaveIsHeld() {
  const held = await pageWhoseSaveIsHeld(
    { 'sub/notes.md': SAVED, 'other.md': '# Other\n' },
    'sub/notes.md',
  );
  const notes = await documentIdOf(held.host, 'sub/notes.md');
  const deleted = await fileActions(held.host).delete({
    kind: 'folder',
    path: 'sub',
    includeDeleted: true,
  });
  expect(deleted).toMatchObject({
    status: 200,
    body: { deleted: [{ kind: 'document', documentId: notes }] },
  });
  await held.host.localBrain.files.reconcile();
  const sub = join(held.sandbox.folder, 'sub');
  expect(listing(sub)).toEqual(['notes.md']);
  expect(await onDisk(join(sub, 'notes.md'))).toBe(SAVED);
  return { ...held, sub, entryId: deleted.body.trashEntry.id as string };
}

async function deletedEnding(host: LocalFolderHost, sandbox: FolderHostSandbox, sub: string) {
  return {
    root: listing(sandbox.folder),
    sub: listing(sub),
    pages: await livePages(host),
    open: await unsettledObligations(host),
    trashed: await trashedPaths(host),
    settled: await settledOrRefusal(host),
  };
}

const DELETED_ENDING = {
  root: ['other.md'],
  sub: 'absent',
  pages: ['other'],
  open: [],
  trashed: ['sub'],
  settled: 'ran',
};

test('a folder deleted in the app while a page in it waits to save stays deleted with its file once the save is released, and the page stays deleted', async () => {
  const { sandbox, host, release, sub } = await folderDeletedWhileItsPageSaveIsHeld();

  release();
  await passes(host, 3);

  expect(await deletedEnding(host, sandbox, sub)).toEqual(DELETED_ENDING);
});

test('restoring a folder deleted in the app while a page in it waited to save brings the page back with its edit, written to disk', async () => {
  const { host, release, sub, docName, entryId } = await folderDeletedWhileItsPageSaveIsHeld();
  release();
  await passes(host, 3);

  const restored = await restore(host, entryId);
  await passes(host, 2);

  expect(restored).toMatchObject({ status: 200, body: { restoredPath: 'sub' } });
  expect({
    sub: listing(sub),
    notes: await onDisk(join(sub, 'notes.md')),
    page: await pageText(host, docName),
    pages: await livePages(host),
    open: await unsettledObligations(host),
    trashed: await trashedPaths(host),
    settled: await settledOrRefusal(host),
  }).toEqual({
    sub: ['notes.md'],
    notes: AGENT_EDIT,
    page: AGENT_EDIT,
    pages: ['notes', 'other'],
    open: [],
    trashed: [],
    settled: 'ran',
  });
});

test('a restart after a folder is deleted in the app, before the held save of a page in it lands, keeps the folder and the page deleted, and restoring the folder then brings the page back with its edit', async () => {
  const { sandbox, host, sub, docName, entryId } = await folderDeletedWhileItsPageSaveIsHeld();
  await host.close();
  const next = await sandbox.start();
  await next.opening;

  await passes(next, 3);

  expect(await deletedEnding(next, sandbox, sub)).toEqual(DELETED_ENDING);

  const restored = await restore(next, entryId);
  await passes(next, 2);

  expect(restored).toMatchObject({ status: 200, body: { restoredPath: 'sub' } });
  expect({
    notes: await onDisk(join(sub, 'notes.md')),
    page: await pageText(next, docName),
    open: await unsettledObligations(next),
    settled: await settledOrRefusal(next),
  }).toEqual({ notes: AGENT_EDIT, page: AGENT_EDIT, open: [], settled: 'ran' });
});

test('a page restored with a folder deleted in the app while it waited to save has its edit written by the restore, and a later edit to its file by the person is taken in, never overwritten', async () => {
  const { host, release, sub, docName, entryId } = await folderDeletedWhileItsPageSaveIsHeld();
  release();
  await passes(host, 3);
  const restored = await restore(host, entryId);
  expect(restored.status).toBe(200);
  const written = await onDisk(join(sub, 'notes.md'));
  writeFileSync(join(sub, 'notes.md'), PERSON_EDIT);

  await passes(host, 3);

  expect({
    written,
    notes: await onDisk(join(sub, 'notes.md')),
    page: await pageText(host, docName),
    open: await unsettledObligations(host),
    settled: await settledOrRefusal(host),
  }).toEqual({
    written: AGENT_EDIT,
    notes: PERSON_EDIT,
    page: PERSON_EDIT,
    open: [],
    settled: 'ran',
  });
});

test.each([
  ['in a folder', 'sub/notes.md', { 'sub/notes.md': SAVED, 'sub/keep.md': '# Keep\n' }],
  ['at the top of the project', 'notes.md', { 'notes.md': SAVED, 'keep.md': '# Keep\n' }],
])(
  'a page %s deleted in the app while its save is held loses its file once the save is released, and restoring it brings the page back with its edit',
  async (_, page, files) => {
    const { sandbox, host, release, docName } = await pageWhoseSaveIsHeld(files, page);
    const deleted = await fileActions(host).delete({ kind: 'file', path: page });
    expect(deleted).toMatchObject({ status: 200, body: { document: { path: `${docName}.md` } } });
    release();
    await passes(host, 3);

    expect({
      file: await onDisk(join(sandbox.folder, page)),
      pages: await livePages(host),
      open: await unsettledObligations(host),
      settled: await settledOrRefusal(host),
    }).toEqual({ file: null, pages: ['keep'], open: [], settled: 'ran' });

    const restored = await restore(host, deleted.body.trashEntry.id);
    await passes(host, 2);

    expect(restored.status).toBe(200);
    expect({
      file: await onDisk(join(sandbox.folder, page)),
      page: await pageText(host, docName),
      pages: await livePages(host),
      open: await unsettledObligations(host),
      settled: await settledOrRefusal(host),
    }).toEqual({
      file: AGENT_EDIT,
      page: AGENT_EDIT,
      pages: ['keep', 'notes'],
      open: [],
      settled: 'ran',
    });
  },
);

test('a folder deleted in the app and restored from the trash before the held save of a page in it is released comes back once, with that page and its edit on disk', async () => {
  const { sandbox, host, release, sub, docName, entryId } =
    await folderDeletedWhileItsPageSaveIsHeld();
  const restored = await restore(host, entryId);
  expect(restored).toMatchObject({ status: 200, body: { restoredPath: 'sub' } });
  await passes(host, 1);

  release();
  await passes(host, 3);

  expect({
    root: listing(sandbox.folder),
    sub: listing(sub),
    notes: await onDisk(join(sub, 'notes.md')),
    page: await pageText(host, docName),
    pages: await livePages(host),
    folders: await liveFolders(host),
    open: await unsettledObligations(host),
    trashed: await trashedPaths(host),
    settled: await settledOrRefusal(host),
  }).toEqual({
    root: ['other.md', 'sub'],
    sub: ['notes.md'],
    notes: AGENT_EDIT,
    page: AGENT_EDIT,
    pages: ['notes', 'other'],
    folders: ['sub'],
    open: [],
    trashed: [],
    settled: 'ran',
  });
});

test('two folders deleted in the app while pages in them with the same saved text wait to save each bring back their own page with its edit when restored one at a time', async () => {
  const sandbox = await makeFolderHostSandbox(
    { 'one/notes.md': SAVED, 'two/notes.md': SAVED, 'other.md': '# Other\n' },
    'ok-deleted-folder-held-save-',
  );
  onTestFinished(() => sandbox.close());
  const held = new Set(['one/notes.md', 'two/notes.md']);
  const host = await sandbox.start({ holdPublication: (relPath) => held.has(relPath) });
  await host.opening;
  await host.localBrain.files.reconcile();
  const edits = { one: '# Notes\n\nOne.\n', two: '# Notes\n\nTwo.\n' };
  for (const [folder, content] of Object.entries(edits)) {
    const edit = await writeAt(
      host,
      `${folder}/notes.md`,
      { content, mode: 'replace' },
      { create: false },
    );
    expect(edit.body).toMatchObject({ outcome: 'projection_held', saved: false });
  }
  await host.localBrain.files.reconcile();
  const entries: Record<string, string> = {};
  for (const folder of Object.keys(edits)) {
    const notes = await documentIdOf(host, `${folder}/notes.md`);
    const deleted = await fileActions(host).delete({
      kind: 'folder',
      path: folder,
      includeDeleted: true,
    });
    expect(deleted).toMatchObject({
      status: 200,
      body: { deleted: [{ kind: 'document', documentId: notes }] },
    });
    entries[folder] = deleted.body.trashEntry.id;
  }
  held.clear();
  await passes(host, 3);
  const restoredOne = async (folder: 'one' | 'two') => {
    const restored = await restore(host, entries[folder] ?? '');
    await passes(host, 2);
    return {
      restored: restored.status,
      file: await onDisk(join(sandbox.folder, folder, 'notes.md')),
      page: await pageText(host, `${folder}/notes`),
      open: await unsettledObligations(host),
      settled: await settledOrRefusal(host),
    };
  };

  const first = await restoredOne('one');
  const second = await restoredOne('two');

  expect({ first, second }).toEqual({
    first: { restored: 200, file: edits.one, page: edits.one, open: [], settled: 'ran' },
    second: { restored: 200, file: edits.two, page: edits.two, open: [], settled: 'ran' },
  });
});

test('a page renamed and then deleted in the app while an edit of it waits to save stays deleted, with no file at either name once the save is released', async () => {
  const { sandbox, host, release } = await pageWhoseSaveIsHeld(
    { 'notes.md': SAVED, 'keep.md': '# Keep\n' },
    'notes.md',
  );
  const moved = await fileActions(host).move({
    kind: 'file',
    fromPath: 'notes.md',
    toPath: 'renamed.md',
  });
  expect(moved.status).toBe(200);
  const deleted = await fileActions(host).delete({ kind: 'file', path: 'renamed.md' });
  expect(deleted).toMatchObject({ status: 200, body: { document: { path: 'renamed.md' } } });
  await host.localBrain.files.reconcile();

  release();
  await passes(host, 3);

  expect({
    root: listing(sandbox.folder),
    pages: await livePages(host),
    open: await unsettledObligations(host),
    settled: await settledOrRefusal(host),
  }).toEqual({ root: ['keep.md'], pages: ['keep'], open: [], settled: 'ran' });
});

test('a page renamed twice and then deleted in the app while its first rename waits to save at the middle name stays deleted, with no file at any of its names once the save is released', async () => {
  const sandbox = await makeFolderHostSandbox(
    { 'notes.md': SAVED, 'keep.md': '# Keep\n' },
    'ok-deleted-folder-held-save-',
  );
  onTestFinished(() => sandbox.close());
  const held = new Set(['middle.md']);
  const host = await sandbox.start({ holdPublication: (relPath) => held.has(relPath) });
  await host.opening;
  await host.localBrain.files.reconcile();
  const first = await fileActions(host).move({
    kind: 'file',
    fromPath: 'notes.md',
    toPath: 'middle.md',
  });
  expect(first.status).toBe(200);
  await host.localBrain.files.reconcile();
  const whileHeld = listing(sandbox.folder);
  const second = await fileActions(host).move({
    kind: 'file',
    fromPath: 'middle.md',
    toPath: 'last.md',
  });
  expect(second.status).toBe(200);
  const deleted = await fileActions(host).delete({ kind: 'file', path: 'last.md' });
  expect(deleted).toMatchObject({ status: 200, body: { document: { path: 'last.md' } } });
  await host.localBrain.files.reconcile();
  const beforeRelease = {
    root: listing(sandbox.folder),
    open: await unsettledObligations(host),
  };

  held.clear();
  await passes(host, 3);

  expect({
    whileHeld,
    beforeRelease,
    root: listing(sandbox.folder),
    pages: await livePages(host),
    open: await unsettledObligations(host),
    settled: await settledOrRefusal(host),
  }).toEqual({
    whileHeld: ['keep.md', 'notes.md'],
    beforeRelease: { root: ['keep.md'], open: ['middle.md'] },
    root: ['keep.md'],
    pages: ['keep'],
    open: [],
    settled: 'ran',
  });
});
