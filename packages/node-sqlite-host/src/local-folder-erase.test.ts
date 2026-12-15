import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { loadRemovedDocsJournal } from '@inkeep/openknowledge-server';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { waitWithinTestBudget } from '@inkeep/openknowledge-server/testing';
import {
  type ErasedSubject,
  erasedPage,
  leftoversNaming,
} from '@inkeep/openknowledge-sqlite-storage/doclog/erase-leftovers.test-helper';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { afterEach, expect, test } from 'vitest';
import {
  bootFolderHostRig,
  call,
  documentContent,
  documentHistory,
  documentHistoryById,
  documentIdOf,
  type FolderHostRig,
  type FolderHostSandbox,
  fileActions,
  filesIn,
  listing,
  onDisk,
  renamePage,
  rootFolders,
  writeAsAgent,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost, LocalFolderHostOptions } from './local-folder.ts';
import { BRAIN_DATABASE_FILE } from './named-brain-metadata.ts';

const WAIT = { timeoutMs: 30_000 };

const sandboxes: FolderHostSandbox[] = [];

afterEach(async () => {
  for (const sandbox of sandboxes.splice(0)) await sandbox.close();
});

async function boot(
  files: Readonly<Record<string, string>>,
  options: Partial<LocalFolderHostOptions> = {},
): Promise<FolderHostRig> {
  const rig = await bootFolderHostRig(files, options);
  sandboxes.push(rig);
  await rig.host.opening;
  return rig;
}

interface Deleted {
  readonly entryId: string;
  readonly docId: string;
}

function docIdOf(entryId: string): string {
  const docId = /^doc:(.+):\d+$/.exec(entryId)?.[1];
  if (docId === undefined) throw new Error(`not a page entry: ${entryId}`);
  return docId;
}

async function deleteFile(host: LocalFolderHost, path: string): Promise<Deleted> {
  const deleted = await fileActions(host).delete({ kind: 'file', path });
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  const entryId: string = deleted.body.trashEntry.id;
  return { entryId, docId: docIdOf(entryId) };
}

async function pageSubject(host: LocalFolderHost, name: DocumentPath): Promise<ErasedSubject> {
  const docId = host.localBrain.storage.docRegistry.idForPath(name);
  if (docId === undefined) throw new Error(`no live page ${name}`);
  const subject = await erasedPage(host.localBrain.project.db, docId);
  if (subject.kind !== 'doc') throw new Error(`${name} is not a page`);
  return { ...subject, names: [name] };
}

async function folderSubject(host: LocalFolderHost, name: string): Promise<ErasedSubject> {
  const { rows } = await host.localBrain.project.db.query<{ folder_id: string }>(
    'SELECT folder_id FROM folders WHERE name = ? AND deleted_at IS NULL',
    [name],
  );
  const id = rows[0]?.folder_id;
  if (id === undefined) throw new Error(`no live folder ${name}`);
  return { kind: 'folder', id };
}

function leftovers(rig: FolderHostSandbox, host: LocalFolderHost, subject: ErasedSubject) {
  return leftoversNaming(host.localBrain.project.db, subject, {
    removedDocsRecords: async () => loadRemovedDocsJournal(rig.folder).map(([name]) => name),
  });
}

async function rowCount(host: LocalFolderHost, sql: string, params: unknown[]): Promise<number> {
  const { rows } = await host.localBrain.project.db.query<{ n: number }>(sql, params);
  return Number(rows[0]?.n);
}

const pageRows = (host: LocalFolderHost, docId: string) =>
  rowCount(host, 'SELECT COUNT(*) AS n FROM docs WHERE doc_id = ?', [docId]);

async function erasedOnWake(
  rig: FolderHostSandbox,
  host: LocalFolderHost,
  subjects: readonly ErasedSubject[],
): Promise<void> {
  await waitWithinTestBudget(
    'the erase of every ended subject',
    async () => {
      host.localBrain.eraser.wake();
      await host.localBrain.eraser.idle();
      for (const subject of subjects)
        if (Object.keys(await leftovers(rig, host, subject)).length > 0) return false;
      return true;
    },
    WAIT,
  );
}

const emptyTrash = (host: LocalFolderHost) => call(host, 'DELETE', 'trash');

const deleteForGood = (host: LocalFolderHost, entryId: string) =>
  call(host, 'DELETE', `trash/${encodeURIComponent(entryId)}`);

const restoreEntry = (host: LocalFolderHost, entryId: string) =>
  call(host, 'POST', `trash/${encodeURIComponent(entryId)}/restore`, {});

const trashIds = async (host: LocalFolderHost): Promise<string[]> => {
  const listed = await call(host, 'GET', 'trash');
  expect(listed.status).toBe(200);
  return listed.body.items.map((entry: { id: string }) => entry.id).sort();
};

test('emptying the trash right after a delete erases the page once its file removal settles', async () => {
  const rig = await boot({ 'plan.md': '# Plan\n\nPrivate words.\n', 'kept.md': '# Kept\n' });
  const subject = await pageSubject(rig.host, storedDocumentPath('plan.md'));

  await deleteFile(rig.host, 'plan.md');
  expect(await emptyTrash(rig.host)).toMatchObject({ status: 200, body: { removed: 1 } });
  await erasedOnWake(rig, rig.host, [subject]);

  expect(existsSync(join(rig.folder, 'plan.md'))).toBe(false);
  expect(await leftovers(rig, rig.host, subject)).toEqual({});
  expect(await trashIds(rig.host)).toEqual([]);
  expect(rig.host.localBrain.storage.docRegistry.list()).toEqual(['kept.md']);
}, 60_000);

const SETTLE_MS = 10_000;

async function settled(host: LocalFolderHost): Promise<void> {
  expect(await host.settleProjection(SETTLE_MS)).toBe(true);
}

async function census(
  rig: FolderHostSandbox,
  host: LocalFolderHost,
  subjects: readonly ErasedSubject[],
): Promise<Record<string, number>[]> {
  const counts: Record<string, number>[] = [];
  for (const subject of subjects) counts.push(await leftovers(rig, host, subject));
  return counts;
}

async function expireNow(host: LocalFolderHost, docId: string): Promise<void> {
  const db = host.localBrain.project.db;
  await db.query('UPDATE docs SET restorable_until = ? WHERE doc_id = ?', [db.now() - 1, docId]);
}

test.each([
  {
    ending: 'deleting it for good',
    end: async (host: LocalFolderHost, { entryId }: Deleted) =>
      expect(await deleteForGood(host, entryId)).toMatchObject({ status: 200 }),
  },
  {
    ending: 'its lifetime running out',
    end: (host: LocalFolderHost, { docId }: Deleted) => expireNow(host, docId),
  },
])(
  'ending one entry by $ending erases its page and leaves every live page and other entry with all their rows',
  async ({ end }) => {
    const rig = await boot({
      'ended.md': '# Ended\n\nSee [kept](kept.md).\n',
      'kept.md': '# Kept\n\nSee [ended](ended.md) and [waiting](waiting.md).\n',
      'waiting.md': '# Waiting\n\nSee [kept](kept.md).\n',
    });
    await settled(rig.host);
    const ended = await pageSubject(rig.host, storedDocumentPath('ended.md'));
    const others = [
      await pageSubject(rig.host, storedDocumentPath('kept.md')),
      await pageSubject(rig.host, storedDocumentPath('waiting.md')),
    ];
    const endedEntry = await deleteFile(rig.host, 'ended.md');
    const waitingEntry = await deleteFile(rig.host, 'waiting.md');
    await settled(rig.host);
    await rig.host.localBrain.eraser.idle();
    const before = await census(rig, rig.host, others);
    expect(before[1]).toMatchObject({ docs: 1, 'removed-docs.json': 1 });

    await end(rig.host, endedEntry);
    await erasedOnWake(rig, rig.host, [ended]);
    await settled(rig.host);

    expect(await leftovers(rig, rig.host, ended)).toEqual({});
    expect(await census(rig, rig.host, others)).toEqual(before);
    expect(await trashIds(rig.host)).toEqual([waitingEntry.entryId]);
    expect(await restoreEntry(rig.host, waitingEntry.entryId)).toMatchObject({
      status: 200,
      body: { restoredPath: 'waiting.md' },
    });
    expect(await documentContent(rig.host, 'waiting')).toBe('# Waiting\n\nSee [kept](kept.md).\n');
  },
  60_000,
);

test('a trashed page is erased by the runner’s own timer once its lifetime ends', async () => {
  const lifetimeMs = 1500;
  const rig = await boot(
    { 'plan.md': '# Plan\n\nPrivate words.\n', 'kept.md': '# Kept\n' },
    { trashLifetimeMs: lifetimeMs },
  );
  const subject = await pageSubject(rig.host, storedDocumentPath('plan.md'));
  const { entryId } = await deleteFile(rig.host, 'plan.md');
  const listed = await call(rig.host, 'GET', 'trash');
  expect(listed.body.items).toMatchObject([{ id: entryId, path: 'plan.md' }]);
  const [entry] = listed.body.items as { deletedAt: string; expiresAt: string }[];
  expect(Date.parse(entry?.expiresAt ?? '') - Date.parse(entry?.deletedAt ?? '')).toBe(lifetimeMs);

  await waitWithinTestBudget(
    'the runner timer to erase the expired page',
    async () => Object.keys(await leftovers(rig, rig.host, subject)).length === 0,
    WAIT,
  );

  expect(await leftovers(rig, rig.host, subject)).toEqual({});
  expect(await trashIds(rig.host)).toEqual([]);
  expect(existsSync(join(rig.folder, 'plan.md'))).toBe(false);
}, 60_000);

test('a permanent delete of a page and of a folder erases both once settled', async () => {
  const rig = await boot({
    'plan.md': '# Plan\n',
    'trip/notes.md': '# Notes\n',
    'trip/days/one.md': '# One\n',
    'kept.md': '# Kept\n',
  });
  await settled(rig.host);
  const subjects = [
    await pageSubject(rig.host, storedDocumentPath('plan.md')),
    await pageSubject(rig.host, storedDocumentPath('trip/notes.md')),
    await pageSubject(rig.host, storedDocumentPath('trip/days/one.md')),
    await folderSubject(rig.host, 'trip'),
    await folderSubject(rig.host, 'days'),
  ];

  const page = await fileActions(rig.host).delete({
    kind: 'file',
    path: 'plan.md',
    permanent: true,
  });
  const folder = await fileActions(rig.host).delete({
    kind: 'folder',
    path: 'trip',
    permanent: true,
  });
  expect([page.status, folder.status]).toEqual([200, 200]);
  expect(await trashIds(rig.host)).toEqual([]);
  await erasedOnWake(rig, rig.host, subjects);

  for (const subject of subjects) expect(await leftovers(rig, rig.host, subject)).toEqual({});
  expect(filesIn(rig.folder)).toEqual(['kept.md']);
  expect(rig.host.localBrain.storage.docRegistry.list()).toEqual(['kept.md']);
}, 60_000);

function heldPublications() {
  const held = new Set<string>();
  return { held, holdPublication: (relPath: string) => held.has(relPath) };
}

test('deleting an entry for good while its page delete is unsettled waits, then erases', async () => {
  const { held, holdPublication } = heldPublications();
  const rig = await boot({ 'plan.md': '# Plan\n', 'kept.md': '# Kept\n' }, { holdPublication });
  await settled(rig.host);
  const subject = await pageSubject(rig.host, storedDocumentPath('plan.md'));
  held.add('plan.md');
  const deleted = await deleteFile(rig.host, 'plan.md');

  expect(await deleteForGood(rig.host, deleted.entryId)).toMatchObject({ status: 200 });
  rig.host.localBrain.eraser.wake();
  await rig.host.localBrain.eraser.idle();
  expect(await pageRows(rig.host, deleted.docId)).toBe(1);
  expect(await onDisk(join(rig.folder, 'plan.md'))).toBe('# Plan\n');

  held.delete('plan.md');
  await settled(rig.host);
  await erasedOnWake(rig, rig.host, [subject]);
  expect(await leftovers(rig, rig.host, subject)).toEqual({});
  expect(await onDisk(join(rig.folder, 'plan.md'))).toBe(null);
}, 60_000);

test('an ended entry is refused by the trash restore and by undo by tombstone before and after its erase', async () => {
  const { held, holdPublication } = heldPublications();
  const rig = await boot({ 'plan.md': '# Plan\n', 'kept.md': '# Kept\n' }, { holdPublication });
  await settled(rig.host);
  const subject = await pageSubject(rig.host, storedDocumentPath('plan.md'));
  held.add('plan.md');
  const deleted = await deleteFile(rig.host, 'plan.md');
  const deletedAt = Number(/:(\d+)$/.exec(deleted.entryId)?.[1]);
  const restoreDocuments = rig.host.runtime.application.restoreDocuments;
  if (restoreDocuments === undefined) throw new Error('the folder host has no document restore');
  const undo = () =>
    restoreDocuments({
      tombstone: { scope: 'doc', id: parseDocId(deleted.docId), deletedAt },
      attribution: { actor: 'erase-test', session: 'erase-test', summary: undefined },
    });

  expect(await emptyTrash(rig.host)).toMatchObject({ status: 200, body: { removed: 1 } });
  rig.host.localBrain.eraser.wake();
  await rig.host.localBrain.eraser.idle();
  expect(await pageRows(rig.host, deleted.docId)).toBe(1);
  expect(await restoreEntry(rig.host, deleted.entryId)).toMatchObject({ status: 404 });
  expect(await undo()).toEqual({ ok: false, reason: 'archived' });
  expect(await trashIds(rig.host)).toEqual([]);

  held.delete('plan.md');
  await settled(rig.host);
  await erasedOnWake(rig, rig.host, [subject]);
  expect(await restoreEntry(rig.host, deleted.entryId)).toMatchObject({ status: 404 });
  expect(await undo()).toEqual({ ok: false, reason: 'stale' });
  expect(rig.host.localBrain.storage.docRegistry.list()).toEqual(['kept.md']);
}, 60_000);

test('a page deleted before the erase shipped is erased on the first pass after the host starts', async () => {
  const rig = await boot({ 'plan.md': '# Plan\n', 'kept.md': '# Kept\n' });
  await settled(rig.host);
  const subject = await pageSubject(rig.host, storedDocumentPath('plan.md'));
  const deleted = await deleteFile(rig.host, 'plan.md');
  await settled(rig.host);
  const database = join(
    rig.root,
    'state',
    'brains',
    rig.host.localBrain.project.projectId,
    BRAIN_DATABASE_FILE,
  );
  await rig.host.close();
  const db = openNodeSqliteDb(database, { fileMustExist: true });
  try {
    await db.query('UPDATE docs SET restorable_until = NULL WHERE doc_id = ?', [deleted.docId]);
  } finally {
    db.close();
  }

  const host = await rig.start();
  await host.opening;
  await waitWithinTestBudget(
    'the first erase pass after the start',
    async () => {
      await host.localBrain.eraser.idle();
      return Object.keys(await leftovers(rig, host, subject)).length === 0;
    },
    WAIT,
  );
  expect(await leftovers(rig, host, subject)).toEqual({});
  expect(host.localBrain.storage.docRegistry.list()).toEqual(['kept.md']);
}, 60_000);

test('a folder erased while its directory still holds an ignored file can be made again under the same name', async () => {
  const rig = await boot({
    '.gitignore': '*.log\n',
    'drafts/page.md': '# Page\n',
    'drafts/cache.log': 'cache\n',
    'kept.md': '# Kept\n',
  });
  await settled(rig.host);
  const page = await pageSubject(rig.host, storedDocumentPath('drafts/page.md'));
  const folder = await folderSubject(rig.host, 'drafts');
  const deleted = await fileActions(rig.host).delete({ kind: 'folder', path: 'drafts' });
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  expect(await emptyTrash(rig.host)).toMatchObject({ status: 200, body: { removed: 1 } });
  await erasedOnWake(rig, rig.host, [page]);
  await waitWithinTestBudget(
    'the erase of the folder whose directory stays',
    async () => {
      rig.host.localBrain.eraser.wake();
      await rig.host.localBrain.eraser.idle();
      return !('folders' in (await leftovers(rig, rig.host, folder)));
    },
    WAIT,
  );
  expect(await leftovers(rig, rig.host, folder)).toEqual({ local_projected_folders: 1 });
  expect(listing(join(rig.folder, 'drafts'))).toEqual(['cache.log']);

  const created = await fileActions(rig.host).createFolder({ path: 'drafts' });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  expect(await rootFolders(rig.host)).toEqual(['drafts']);
  await writeAsAgent(rig.host, 'drafts/new', '# New\n');
  await settled(rig.host);

  expect(await onDisk(join(rig.folder, 'drafts', 'new.md'))).toBe('# New\n');
  expect(listing(join(rig.folder, 'drafts'))).toEqual(['cache.log', 'new.md']);
  expect(await rootFolders(rig.host)).toEqual(['drafts']);
}, 60_000);

test('after pages are erased their document IDs have no history, and the page that held one of their names earlier keeps its history', async () => {
  const rig = await boot({ 'plan.md': '# Plan\n', 'memo.md': '# Memo\n' });
  await settled(rig.host);
  await renamePage(rig.host, 'memo.md', 'notes.md');
  await writeAsAgent(rig.host, 'memo', '# A new memo\n');
  await settled(rig.host);
  const renamedHistory = await documentHistory(rig.host, 'notes.md');
  expect(renamedHistory.status).toBe(200);
  const subjects = [
    await pageSubject(rig.host, storedDocumentPath('plan.md')),
    await pageSubject(rig.host, storedDocumentPath('memo.md')),
  ];
  const erasedIds = [
    await documentIdOf(rig.host, 'plan.md'),
    await documentIdOf(rig.host, 'memo.md'),
  ];
  await deleteFile(rig.host, 'plan.md');
  await deleteFile(rig.host, 'memo.md');
  for (const id of erasedIds) expect((await documentHistoryById(rig.host, id)).status).toBe(200);
  expect(await emptyTrash(rig.host)).toMatchObject({ status: 200, body: { removed: 2 } });
  await erasedOnWake(rig, rig.host, subjects);

  for (const id of erasedIds)
    expect(await documentHistoryById(rig.host, id)).toEqual({ status: 404, versions: [] });
  expect(await documentHistory(rig.host, 'notes.md')).toEqual(renamedHistory);
}, 60_000);

test('a file put back at an ended page’s path before its erase runs comes back as a new page, not the old one', async () => {
  const rig = await boot({ 'plan.md': '# Plan\n\nOld words.\n', 'kept.md': '# Kept\n' });
  await settled(rig.host);
  const deleted = await deleteFile(rig.host, 'plan.md');
  await settled(rig.host);
  await rig.host.localBrain.eraser.idle();
  const database = join(
    rig.root,
    'state',
    'brains',
    rig.host.localBrain.project.projectId,
    BRAIN_DATABASE_FILE,
  );
  await rig.host.close();
  const db = openNodeSqliteDb(database, { fileMustExist: true });
  try {
    await db.query('UPDATE docs SET restorable_until = ? WHERE doc_id = ?', [
      Date.now() - 1,
      deleted.docId,
    ]);
    const { rows } = await db.query<{ n: number }>(
      'SELECT COUNT(*) AS n FROM docs WHERE doc_id = ?',
      [deleted.docId],
    );
    expect(rows).toEqual([{ n: 1 }]);
  } finally {
    db.close();
  }

  await writeFile(join(rig.folder, 'plan.md'), '# Plan\n\nNew words.\n');
  const host = await rig.start();
  await host.opening;
  await settled(host);
  await waitWithinTestBudget(
    'the old page to be erased',
    async () => {
      host.localBrain.eraser.wake();
      await host.localBrain.eraser.idle();
      return (await pageRows(host, deleted.docId)) === 0;
    },
    WAIT,
  );

  expect(host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('plan.md'))).not.toBe(
    deleted.docId,
  );
  expect([...host.localBrain.storage.docRegistry.list()].sort()).toEqual(['kept.md', 'plan.md']);
  expect(await restoreEntry(host, deleted.entryId)).toMatchObject({ status: 404 });
  expect(await onDisk(join(rig.folder, 'plan.md'))).toBe('# Plan\n\nNew words.\n');
}, 60_000);

test('files recreated at an ended folder’s path land in a fresh live folder, with the page and attachment intact', async () => {
  const rig = await boot({ 'trip/notes.md': '# Notes\n', 'kept.md': '# Kept\n' });
  await writeFile(join(rig.folder, 'trip/map.png'), 'old map');
  await rig.host.localBrain.files.reconcile();
  await settled(rig.host);
  const db = rig.host.localBrain.project.db;
  const folderIdOf = async () =>
    (
      await db.query<{ folder_id: string }>(
        "SELECT folder_id FROM folders WHERE name = 'trip' AND deleted_at IS NULL",
        [],
      )
    ).rows.map((row) => row.folder_id);
  const [oldFolder] = await folderIdOf();
  const deleted = await fileActions(rig.host).delete({ kind: 'folder', path: 'trip' });
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  await settled(rig.host);

  expect(await deleteForGood(rig.host, deleted.body.trashEntry.id)).toMatchObject({ status: 200 });
  await mkdir(join(rig.folder, 'trip'), { recursive: true });
  await writeFile(join(rig.folder, 'trip/notes.md'), '# Notes again\n');
  await writeFile(join(rig.folder, 'trip/map.png'), 'new map');
  await rig.host.localBrain.files.reconcile();
  await waitWithinTestBudget(
    'the old folder row to be erased',
    async () => {
      rig.host.localBrain.eraser.wake();
      await rig.host.localBrain.eraser.idle();
      return (
        (await rowCount(rig.host, 'SELECT COUNT(*) AS n FROM folders WHERE folder_id = ?', [
          oldFolder,
        ])) === 0
      );
    },
    WAIT,
  );
  await settled(rig.host);

  const [freshFolder] = await folderIdOf();
  expect(freshFolder).toBeDefined();
  expect(freshFolder).not.toBe(oldFolder);
  expect(
    rig.host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('trip/notes.md')),
  ).toBeDefined();
  expect(rig.host.localBrain.storage.docRegistry.resolveAssetPath('trip/map.png')).toMatchObject({
    path: 'trip/map.png',
  });
  expect(await onDisk(join(rig.folder, 'trip/notes.md'))).toBe('# Notes again\n');
  expect(await onDisk(join(rig.folder, 'trip/map.png'))).toBe('new map');
  expect((await db.query('PRAGMA foreign_key_check', [])).rows).toEqual([]);
}, 60_000);
