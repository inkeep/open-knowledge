import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { stageTextOnlyContent } from '@inkeep/openknowledge-server/text-only-write';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import { createBrainStorageProviders as createProjectStorageProviders } from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import { applyLocalBrainMigrations as applyLocalProjectMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import {
  type NodeBrainDb as NodeProjectDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/db/open';
import { appendLogUpdate } from '@inkeep/openknowledge-sqlite-storage/doclog/append';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { expect, onTestFinished, test } from 'vitest';
import { KEPT_VERSION_NOTICE_REASON } from './document-notices.ts';
import { LocalFileSync } from './file-sync.ts';
import { LocalBrainImport } from './import.ts';
import { identifyRoot } from './inventory.ts';
import { LocalProjector } from './projector.ts';

const MERMAID = 'graph TD;\n  a-->b;\n';
const MERMAID_OUTSIDE = 'graph TD;\n  a-->b;\n  b-->c;\n';
const MERMAID_CANONICAL = 'graph TD;\n  a-->b;\n  a-->a2;\n';

type TextOnlyFixtureOptions = {
  readonly relPath: string;
  readonly initial: string;
  readonly canonical: string;
  readonly outside: string;
};

const MERMAID_FIXTURE: TextOnlyFixtureOptions = {
  relPath: 'diagram.mmd',
  initial: MERMAID,
  canonical: MERMAID_CANONICAL,
  outside: MERMAID_OUTSIDE,
};

async function textOnlyFixture(options: TextOnlyFixtureOptions = MERMAID_FIXTURE) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-filesync-text-only-')));
  const resources: {
    db?: NodeProjectDb;
    importer?: LocalBrainImport;
    sync?: LocalFileSync;
  } = {};
  onTestFinished(async () => {
    try {
      await resources.sync?.close();
    } finally {
      try {
        await resources.db?.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });
  const folder = join(root, 'content');
  const state = join(root, 'state');
  await mkdir(folder);
  await mkdir(state);
  const db = openNodeSqliteDb(join(root, 'project.sqlite'));
  resources.db = db;
  await applyLocalProjectMigrations(db);
  const brainId = randomUUID();
  const bindingId = randomUUID();
  const generation = randomUUID();
  await writeFile(join(folder, options.relPath), options.initial, { flag: 'wx', flush: true });
  await writeFile(join(folder, 'note.md'), '# note\n', { flag: 'wx', flush: true });
  const importer = await LocalBrainImport.open({
    db,
    folder,
    stateDir: state,
    projectId: brainId,
    bindingId,
    generation,
    filter: { isExcluded: () => false, isDirExcluded: () => false },
    versionCeiling: 2,
    locatorFormatVersion: 1,
  });
  resources.importer = importer;
  await importer.stage();
  await importer.activate(async () => {});
  const storage = await createProjectStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
  });
  await storage.lease.acquire();
  const rows = (
    await db.query<{
      doc_id: string;
      current_epoch: string;
      name: string;
      update_bytes: Uint8Array;
    }>(
      `SELECT d.doc_id, d.current_epoch, d.name, r.update_bytes
      FROM docs d JOIN replica r ON d.doc_id = r.doc_id
      WHERE r.workspace_id = ? ORDER BY d.name`,
      [`${bindingId}:${generation}:1`],
    )
  ).rows;
  const document = rows.find((row) => row.name === options.relPath);
  if (!document) throw new Error(`Missing imported text fixture document: ${options.relPath}`);
  const update = stageTextOnlyContent(document.update_bytes, options.canonical);
  await storage.transactCanonical((tx) => {
    appendLogUpdate(tx, {
      docId: parseDocId(document.doc_id),
      epoch: document.current_epoch,
      bytes: update,
      principal: 'user',
      session: 'editor',
      brainId,
      actorTimestamp: Date.now(),
    });
  });
  await writeFile(join(folder, options.relPath), options.outside, { flush: true });
  const projector = new LocalProjector({
    db,
    folder,
    bindingId,
    transactCanonical: storage.transactCanonical,
  });
  const sync = new LocalFileSync({
    db,
    storage,
    root: await identifyRoot(folder),
    bindingId,
    filter: { isExcluded: () => false, isDirExcluded: (path) => path === '.openknowledge' },
    projector: {
      recoverOwnedPublications: (options) => projector.recoverOwnedPublications(options),
      close: () => projector.close(),
      heldMove: (revision) => projector.heldMove(revision),
      admitPublicationDestination: (file, ownerDocId) =>
        projector.admitPublicationDestination(file, ownerDocId),
      drain: async (options) => projector.drain(options),
    },
    publishResident: async () => undefined,
  });
  resources.sync = sync;
  return {
    db,
    sync,
    docId: document.doc_id,
    bindingId,
    status: (id: string) => LocalProjectionJournal.status(db, bindingId, id),
    disk: () => readFile(join(folder, options.relPath), 'utf8'),
    diskBytes: () => readFile(join(folder, options.relPath)),
    notices: async () =>
      (
        await db.query<{ id: number; detail: string | null }>(
          'SELECT id, detail FROM notice WHERE reason = ? AND doc_id = ?',
          [KEPT_VERSION_NOTICE_REASON, document.doc_id],
        )
      ).rows,
    folder,
    liveDoc: async (name: string) =>
      (
        await db.query<{ doc_id: string }>(
          'SELECT doc_id FROM docs WHERE name = ? AND deleted_at IS NULL',
          [name],
        )
      ).rows[0]?.doc_id,
  };
}

test('an outside mermaid save over a local edit keeps the local diagram and records no notice', async () => {
  const f = await textOnlyFixture();
  const pass = await f.sync.reconcile();
  expect(pass.conflicts).toEqual([]);
  expect(await f.disk()).toBe(MERMAID_CANONICAL);
  expect((await f.status(f.docId)).state).toBe('settled');
  expect(await f.notices()).toEqual([]);
});

test('an outside bare text save over a local edit keeps the local bytes and records no notice', async () => {
  const initial = '\uFEFFroot:\r\n\tbase\r\nmiddle\nlast';
  const canonical = '\uFEFFroot:\r\n\tlocal\r\nmiddle\nlast';
  const outside = '\uFEFFroot:\r\n\tbase\r\nmiddle\noutside';
  const f = await textOnlyFixture({
    relPath: 'LICENSE',
    initial,
    canonical,
    outside,
  });
  const pass = await f.sync.reconcile();
  expect(pass.conflicts).toEqual([]);
  expect((await f.diskBytes()).toString('hex')).toBe(Buffer.from(canonical).toString('hex'));
  expect((await f.status(f.docId)).state).toBe('settled');
  expect(await f.notices()).toEqual([]);
});

test('an unowned csv that is not UTF-8 stays a file and raises no conflict', async () => {
  const f = await textOnlyFixture();
  await f.sync.reconcile();
  await writeFile(join(f.folder, 'export.csv'), Buffer.from([0xff, 0xfe, 0x00, 0x41]));
  const pass = await f.sync.reconcile();
  expect(pass.conflicts).toEqual([]);
  expect(await f.liveDoc('export.csv')).toBeUndefined();
});

test('an owned text document survives its file being emptied', async () => {
  const f = await textOnlyFixture();
  await writeFile(join(f.folder, 'scratch.txt'), 'draft\n');
  await f.sync.reconcile();
  const docId = await f.liveDoc('scratch.txt');
  expect(docId).toBeTypeOf('string');
  await writeFile(join(f.folder, 'scratch.txt'), '');
  const pass = await f.sync.reconcile();
  expect(pass.conflicts).toEqual([]);
  expect(await f.liveDoc('scratch.txt')).toBe(docId);
});
