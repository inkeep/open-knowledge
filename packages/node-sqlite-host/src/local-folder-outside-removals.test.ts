import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { loadRemovedDocsJournal } from '@inkeep/openknowledge-server';
import { waitWithinTestBudget } from '@inkeep/openknowledge-server/testing';
import {
  type ErasedSubject,
  erasedPage,
  leftoversNaming,
} from '@inkeep/openknowledge-sqlite-storage/doclog/erase-leftovers.test-helper';
import { afterEach, expect, test } from 'vitest';
import {
  bootFolderHostRig,
  call,
  documentHistory,
  type FolderHostRig,
  newestVersion,
  onDisk,
  unsettledObligations,
  writeAt,
} from './folder-host-rig.test-helper.ts';

const WAIT = { timeoutMs: 30_000 };

const rigs: FolderHostRig[] = [];

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.close();
});

async function boot(files: Readonly<Record<string, string>>): Promise<FolderHostRig> {
  const rig = await bootFolderHostRig(files);
  rigs.push(rig);
  await rig.host.opening;
  await rig.host.localBrain.files.reconcile();
  return rig;
}

async function removeOutsideTheApp(rig: FolderHostRig, relPath: string): Promise<void> {
  await rm(join(rig.folder, relPath), { recursive: true });
  await rig.host.localBrain.files.reconcile();
}

async function trashed(rig: FolderHostRig): Promise<string[]> {
  const listed = await call(rig.host, 'GET', 'trash');
  expect(listed.status).toBe(200);
  return listed.body.items
    .map((entry: { kind: string; path: string }) => `${entry.kind}:${entry.path}`)
    .sort();
}

async function catalogId(
  rig: FolderHostRig,
  table: 'assets' | 'docs' | 'folders',
  name: string,
): Promise<string> {
  const column = { assets: 'asset_id', docs: 'doc_id', folders: 'folder_id' }[table];
  const { rows } = await rig.host.localBrain.project.db.query<{ id: string }>(
    `SELECT ${column} AS id FROM ${table} WHERE name = ? AND deleted_at IS NULL`,
    [name],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`no live ${table} row named ${name}`);
  return id;
}

async function erased(rig: FolderHostRig, subjects: readonly ErasedSubject[]): Promise<void> {
  const db = rig.host.localBrain.project.db;
  await waitWithinTestBudget(
    'the erase of every removed subject',
    async () => {
      rig.host.localBrain.eraser.wake();
      await rig.host.localBrain.eraser.idle();
      for (const subject of subjects) {
        const left = await leftoversNaming(db, subject, {
          removedDocsRecords: async () => loadRemovedDocsJournal(rig.folder).map(([name]) => name),
        });
        if (Object.keys(left).length > 0) return false;
      }
      return true;
    },
    WAIT,
  );
}

test('an attachment removed outside the app makes no trash entry and is erased', async () => {
  const rig = await boot({ 'page.md': '# Page\n\n![Pic](pic.png)\n', 'pic.png': 'picture' });
  const asset = await catalogId(rig, 'assets', 'pic.png');

  await removeOutsideTheApp(rig, 'pic.png');

  expect(await trashed(rig)).toEqual([]);
  await erased(rig, [{ kind: 'asset', id: asset }]);
});

test('the attachments of a folder removed outside the app make no trash entry and are erased', async () => {
  const rig = await boot({
    'trip/notes.md': '# Notes\n\n![Map](map.png)\n',
    'trip/map.png': 'map',
    'trip/photos/beach.jpg': 'beach',
  });
  const assets = [
    await catalogId(rig, 'assets', 'map.png'),
    await catalogId(rig, 'assets', 'beach.jpg'),
  ];

  await removeOutsideTheApp(rig, 'trip');

  expect((await trashed(rig)).filter((entry) => entry.startsWith('asset:'))).toEqual([]);
  const listed = await call(rig.host, 'GET', 'trash');
  expect(
    listed.body.items.reduce(
      (files: number, entry: { fileCount: number }) => files + entry.fileCount,
      0,
    ),
  ).toBe(1);
  await erased(
    rig,
    assets.map((id) => ({ kind: 'asset', id })),
  );
});

async function pageSubject(rig: FolderHostRig, name: DocumentPath): Promise<ErasedSubject> {
  const docId = rig.host.localBrain.storage.docRegistry.idForPath(name);
  if (docId === undefined) throw new Error(`no live page ${name}`);
  const subject = await erasedPage(rig.host.localBrain.project.db, docId);
  return subject.kind === 'doc' ? { ...subject, names: [name] } : subject;
}

const SKILL = '---\nname: tidy\ndescription: Tidy notes\n---\n\n# Tidy\n';

test.each(['SKILL.md', 'skill.md'])(
  'a skill folder with %s removed outside the app makes one folder entry, and its restore brings back its pages with the same ids',
  async (manifest) => {
    const rig = await boot({
      [`tidy/${manifest}`]: SKILL,
      'tidy/steps.md': '# Steps\n',
      'kept.md': '# Kept\n',
    });
    const manifestPage = storedDocumentPath(`tidy/${manifest}`);
    const registry = rig.host.localBrain.storage.docRegistry;
    const ids = [
      registry.idForPath(manifestPage),
      registry.idForPath(storedDocumentPath('tidy/steps.md')),
    ];
    expect(ids.every((id) => id !== undefined)).toBe(true);

    await removeOutsideTheApp(rig, 'tidy');

    expect(await trashed(rig)).toEqual(['folder:tidy']);
    const listed = await call(rig.host, 'GET', 'trash');
    const entryId: string = listed.body.items[0].id;
    const restored = await call(
      rig.host,
      'POST',
      `trash/${encodeURIComponent(entryId)}/restore`,
      {},
    );
    expect(restored, JSON.stringify(restored.body)).toMatchObject({
      status: 200,
      body: { restoredPath: 'tidy' },
    });
    expect([
      registry.idForPath(manifestPage),
      registry.idForPath(storedDocumentPath('tidy/steps.md')),
    ]).toEqual(ids);
    expect(await trashed(rig)).toEqual([]);
  },
);

test('a text file giving way to a page of its name makes no trash entry and its old page is erased', async () => {
  const rig = await boot({ README: 'plain words\n', 'kept.md': '# Kept\n' });
  const text = await pageSubject(rig, storedDocumentPath('README'));

  const created = await fetch(`${rig.host.url}/v1/brains/local/documents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ content: '', path: 'README.md' }),
  });
  expect(created.status, await created.clone().text()).toBe(201);
  await rig.host.localBrain.files.reconcile();

  expect(await trashed(rig)).toEqual([]);
  await erased(rig, [text]);
});

async function rewrite(rig: FolderHostRig, documentPath: string, content: string): Promise<void> {
  expect(
    await writeAt(rig.host, `${documentPath}.md`, {
      content,
      mode: 'replace',
    }),
  ).toMatchObject({ status: 200 });
  await rig.host.localBrain.files.reconcile();
}

async function pagesById(rig: FolderHostRig, paths: readonly string[]) {
  const registry = rig.host.localBrain.storage.docRegistry;
  return Object.fromEntries(
    await Promise.all(
      paths.map(async (path) => [
        path,
        {
          id: registry.idForPath(storedDocumentPath(path)),
          history: await documentHistory(rig.host, path),
        },
      ]),
    ),
  );
}

async function obligationCount(rig: FolderHostRig): Promise<number> {
  const { rows } = await rig.host.localBrain.project.db.query<{ n: number }>(
    'SELECT COUNT(*) AS n FROM local_projection_obligations',
    [],
  );
  return Number(rows[0]?.n);
}

async function restore(rig: FolderHostRig, entryId: string) {
  return call(rig.host, 'POST', `trash/${encodeURIComponent(entryId)}/restore`, {});
}

async function entryIdOf(rig: FolderHostRig, kindAndPath: string): Promise<string> {
  const listed = await call(rig.host, 'GET', 'trash');
  const entry = listed.body.items.find(
    (candidate: { kind: string; path: string }) =>
      `${candidate.kind}:${candidate.path}` === kindAndPath,
  );
  if (entry === undefined) throw new Error(`no trash entry ${kindAndPath}`);
  return entry.id;
}

test('a folder removed outside the app in one pass is one entry that restores the folder, its pages and their history', async () => {
  const rig = await boot({
    'trip/notes.md': '# Notes v1\n\n![Map](map.png)\n',
    'trip/map.png': 'map',
    'trip/days/one.md': '# Day one\n',
    'kept.md': '# Kept\n',
  });
  const imported = await newestVersion(rig.host, 'trip/notes.md');
  await rewrite(rig, 'trip/notes', '# Notes v2\n\n![Map](map.png)\n');
  const before = await pagesById(rig, ['trip/notes.md', 'trip/days/one.md']);
  expect(before['trip/notes.md'].history.versions[0]?.version).not.toBe(imported);
  const obligationsBefore = await obligationCount(rig);

  await removeOutsideTheApp(rig, 'trip');

  expect(await trashed(rig)).toEqual(['folder:trip']);
  expect(await unsettledObligations(rig.host)).toEqual([]);
  expect(await obligationCount(rig)).toBe(obligationsBefore + 2);
  expect(await restore(rig, await entryIdOf(rig, 'folder:trip'))).toMatchObject({
    status: 200,
    body: { restoredPath: 'trip' },
  });
  expect(await rig.host.settleProjection(10_000)).toBe(true);
  expect(await pagesById(rig, ['trip/notes.md', 'trip/days/one.md'])).toEqual(before);
  expect(await onDisk(join(rig.folder, 'trip/notes.md'))).toBe('# Notes v2\n\n![Map](map.png)\n');
  expect(await onDisk(join(rig.folder, 'trip/days/one.md'))).toBe('# Day one\n');
  expect(await trashed(rig)).toEqual([]);
});

test('pages removed in an earlier pass than their folder stay entries of their own and still restore into it', async () => {
  const rig = await boot({ 'trip/notes.md': '# Notes\n', 'trip/plan.md': '# Plan\n' });
  const before = await pagesById(rig, ['trip/notes.md', 'trip/plan.md']);

  await removeOutsideTheApp(rig, 'trip/notes.md');
  await removeOutsideTheApp(rig, 'trip');

  expect(await trashed(rig)).toEqual(['document:trip/notes.md', 'folder:trip']);
  expect(await restore(rig, await entryIdOf(rig, 'folder:trip'))).toMatchObject({
    status: 200,
    body: { restoredPath: 'trip' },
  });
  expect(await trashed(rig)).toEqual(['document:trip/notes.md']);
  expect(await restore(rig, await entryIdOf(rig, 'document:trip/notes.md'))).toMatchObject({
    status: 200,
    body: { restoredPath: 'trip/notes.md' },
  });
  expect(await rig.host.settleProjection(10_000)).toBe(true);
  expect(await pagesById(rig, ['trip/notes.md', 'trip/plan.md'])).toEqual(before);
  expect(await onDisk(join(rig.folder, 'trip/notes.md'))).toBe('# Notes\n');
  expect(await trashed(rig)).toEqual([]);
});

test.each([
  {
    removal: 'an rm',
    remove: (rig: FolderHostRig) => rm(join(rig.folder, 'notes/alpha.md')),
  },
  {
    removal: 'a Finder delete',
    remove: async (rig: FolderHostRig) => {
      await mkdir(join(rig.root, 'Trash'), { recursive: true });
      await rename(join(rig.folder, 'notes/alpha.md'), join(rig.root, 'Trash', 'alpha.md'));
    },
  },
])(
  'a page removed outside the app by $removal is an entry that restores the same page with its history and comments',
  async ({ remove }) => {
    const rig = await boot({
      'notes/alpha.md': '# Alpha\n\nThe quick brown fox.\n',
      'kept.md': '# Kept\n',
    });
    await rewrite(rig, 'notes/alpha', '# Alpha\n\nThe quick brown fox jumps.\n');
    const before = await pagesById(rig, ['notes/alpha.md']);
    const docId = before['notes/alpha.md'].id;
    if (docId === undefined) throw new Error('no page notes/alpha');
    const comments = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: rig.host.url,
      validation: 'full',
    }).brains.comments;
    const thread = await comments.create({
      brainId: 'local',
      idempotencyKey: crypto.randomUUID(),
      documentId: docId,
      target: { kind: 'text', quote: 'quick brown fox' },
      visibility: 'shared',
      body: 'Is this still accurate?',
    });

    await remove(rig);
    await rig.host.localBrain.files.reconcile();

    expect(await trashed(rig)).toEqual(['document:notes/alpha.md']);
    expect(await restore(rig, await entryIdOf(rig, 'document:notes/alpha.md'))).toMatchObject({
      status: 200,
      body: { restoredPath: 'notes/alpha.md' },
    });
    expect(await rig.host.settleProjection(10_000)).toBe(true);
    expect(await pagesById(rig, ['notes/alpha.md'])).toEqual(before);
    expect(await onDisk(join(rig.folder, 'notes/alpha.md'))).toBe(
      '# Alpha\n\nThe quick brown fox jumps.\n',
    );
    const listed = await comments.list({ brainId: 'local', documentId: docId });
    expect(
      listed.items.map((item) => [item.id, item.messages.map((message) => message.body)]),
    ).toEqual([[thread.id, ['Is this still accurate?']]]);
  },
);

test('a file put back at the path of a page removed outside the app is a new page, and the old page restores beside it as -1', async () => {
  const rig = await boot({ 'plan.md': '# Plan\n\nOld words.\n' });
  const before = await pagesById(rig, ['plan.md']);

  await removeOutsideTheApp(rig, 'plan.md');
  await rig.write('plan.md', '# Plan\n\nOld words.\n');
  await rig.host.localBrain.files.reconcile();

  const returned = rig.host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('plan.md'));
  expect(returned).toEqual(expect.any(String));
  expect(returned).not.toBe(before['plan.md'].id);
  expect(await restore(rig, await entryIdOf(rig, 'document:plan.md'))).toMatchObject({
    status: 200,
    body: { restoredPath: 'plan-1.md' },
  });
  expect(await rig.host.settleProjection(10_000)).toBe(true);
  expect(await pagesById(rig, ['plan-1.md'])).toEqual({ 'plan-1.md': before['plan.md'] });
  expect(rig.host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('plan.md'))).toBe(
    returned,
  );
  expect(await onDisk(join(rig.folder, 'plan-1.md'))).toBe('# Plan\n\nOld words.\n');
});
