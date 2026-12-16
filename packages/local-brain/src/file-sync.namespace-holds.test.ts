import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { HostNameRules } from '@inkeep/openknowledge-core/asset-naming';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { getLogger, stageFileContent } from '@inkeep/openknowledge-server';
import { createBrainRuntime } from '@inkeep/openknowledge-server/brain-runtime';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import {
  createBrainStorageProviders as createProjectStorageProviders,
  type BrainStorageBundle as ProjectStorageBundle,
} from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import { applyLocalBrainMigrations as applyLocalProjectMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import {
  type NodeBrainDb as NodeProjectDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/db/open';
import { appendLogUpdate } from '@inkeep/openknowledge-sqlite-storage/doclog/append';
import { readLogHead } from '@inkeep/openknowledge-sqlite-storage/doclog/log-state';
import { replayDocStateInTransaction } from '@inkeep/openknowledge-sqlite-storage/persistence/replay';
import { expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { LocalFileSync } from './file-sync.ts';
import { LocalBrainImport } from './import.ts';
import { identifyRoot } from './inventory.ts';
import { LocalProjector } from './projector.ts';

const attribution = { actor: 'user', session: 'editor', summary: undefined };

function refuseSymlink(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('Fixture writes refuse symlinks');
  }
}

async function fixture(
  files: Readonly<Record<string, string>>,
  excluded: (relPath: string) => boolean = () => false,
  nameRules?: HostNameRules,
  holdPublication?: (relPath: string) => boolean,
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-filesync-namespace-holds-')));
  const resources: {
    db?: NodeProjectDb;
    importer?: LocalBrainImport;
    storage?: ProjectStorageBundle;
    lease?: Awaited<ReturnType<ProjectStorageBundle['lease']['acquire']>>;
    sync?: LocalFileSync;
    runtime?: Awaited<ReturnType<typeof createBrainRuntime>>;
  } = {};
  onTestFinished(async () => {
    try {
      await resources.sync?.close();
      await resources.runtime?.destroy();
    } finally {
      try {
        await resources.storage?.collaborationPersistence.drain?.(5000);
      } finally {
        try {
          await resources.lease?.release();
        } finally {
          resources.importer?.close();
          resources.db?.close();
          await rm(root, { recursive: true, force: true });
        }
      }
    }
  });
  const folder = join(root, 'content');
  const state = join(root, 'state');
  for (const path of [folder, state]) {
    refuseSymlink(path);
    await mkdir(path);
  }
  for (const [relPath, content] of Object.entries(files)) {
    const path = join(folder, relPath);
    await mkdir(dirname(path), { recursive: true });
    refuseSymlink(path);
    await writeFile(path, content, { flag: 'wx', flush: true });
  }
  const databasePath = join(root, 'project.sqlite');
  refuseSymlink(databasePath);
  const db = openNodeSqliteDb(databasePath);
  resources.db = db;
  await applyLocalProjectMigrations(db);
  const brainId = randomUUID();
  const bindingId = randomUUID();
  const generation = randomUUID();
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
  resources.storage = storage;
  resources.lease = await storage.lease.acquire();
  const runtime = await createBrainRuntime({
    websiteTransport: { fetch: globalThis.fetch },

    storage,
    serverInstanceId: 'namespace-holds',
    maxResidentDocuments: 8,
    principalResolver: {
      name: 'test',
      async resolve() {
        return { outcome: 'resolved', principal: { id: 'principal-test', source: 'test' } };
      },
    },
  });
  resources.runtime = runtime;
  const rows = (
    await db.query<{
      doc_id: string;
      current_epoch: string;
      name: string;
      update_bytes: Uint8Array;
    }>(
      `SELECT d.doc_id, d.current_epoch, d.name, r.update_bytes
      FROM docs d JOIN replica r ON d.doc_id = r.doc_id WHERE r.workspace_id = ?`,
      [`${bindingId}:${generation}:1`],
    )
  ).rows;
  const documents = new Map(
    rows.map((row) => [
      storage.docRegistry.pathForId(parseDocId(row.doc_id)) ?? storedDocumentPath(row.name),
      { ...row },
    ]),
  );
  const published: string[] = [];
  const residents = new Map<string, { readonly name: DocumentPath; readonly document: Y.Doc }>();
  const projector = new LocalProjector({
    db,
    folder,
    bindingId,
    transactCanonical: storage.transactCanonical,
    ...(nameRules === undefined ? {} : { nameRules }),
    ...(holdPublication === undefined ? {} : { holdPublication }),
  });
  const sync = new LocalFileSync({
    db,
    ...(nameRules === undefined ? {} : { nameRules }),
    storage,
    root: await identifyRoot(folder),
    bindingId,
    filter: {
      isExcluded: excluded,
      isDirExcluded: (path) => path === '.openknowledge' || excluded(path),
    },
    projector,
    publishResident: async (docId, decision) => {
      published.push(docId);
      const resident = residents.get(docId);
      if (resident) {
        await storage.collaborationPersistence.publishCommittedRevision(
          resident.document,
          resident.name,
          { epoch: decision.epoch, seq: decision.seq },
        );
      }
    },
  });
  resources.sync = sync;
  const id = (path: DocumentPath): string => {
    const row = documents.get(path);
    if (!row) throw new Error(`Missing imported document ${path}`);
    return row.doc_id;
  };
  return {
    root,
    sync,
    storage,
    projector,
    published,
    id,
    seedExistingPage: async (path: DocumentPath, content: string, from?: DocumentPath) => {
      await storage.docRegistry.runExecCommit(
        async (plan) => {
          if (!plan.ok) throw new Error(plan.reason);
          await storage.transactCanonical((tx) => {
            plan.sql(tx as never);
            if (from !== undefined) return;
            const line = plan.docIds.get(path);
            if (!line) throw new Error(`Missing legacy page ${path}`);
            appendLogUpdate(tx, {
              docId: line.id,
              epoch: line.epoch,
              bytes: stageFileContent(undefined, content),
              principal: 'user',
              session: 'editor',
              brainId,
              actorTimestamp: Date.now(),
            });
          });
          plan.settle();
        },
        {
          observedOnDisk: true,
          createdDocs: from === undefined ? [path] : [],
          renamedDocs: from === undefined ? [] : [{ from, to: path }],
          deletedDocs: [],
          deletedFolders: [],
          createdFolders: [],
          createdAssets: [],
          attribution,
        },
      );
    },
    insertDocWithoutFolders: (name: string) =>
      db.query('INSERT INTO docs (doc_id, brain_id, name, current_epoch) VALUES (?, ?, ?, ?)', [
        randomUUID(),
        brainId,
        `${name}.md`,
        randomUUID(),
      ]),
    recordFileIdentityWithoutBirth: async (path: DocumentPath, relPath: string) => {
      const stat = await lstat(join(folder, relPath), { bigint: true });
      const identity = `${stat.dev}:${stat.ino}`;
      const { rows } = await db.query<{
        rel_path: string;
        file_identity: string;
        file_birth: string | null;
      }>(
        `UPDATE doc_mapping SET file_identity = ?, file_birth = NULL
        WHERE workspace_id = ? AND doc_id = ?
        RETURNING rel_path, file_identity, file_birth`,
        [identity, `${bindingId}:${generation}:1`, id(path)],
      );
      return { identity, rows };
    },
    path: (relPath: string) => join(folder, relPath),
    editInApp: async (path: DocumentPath, content: string) => {
      const row = documents.get(path);
      if (!row) throw new Error(`Missing imported document ${path}`);
      row.update_bytes = stageFileContent(row.update_bytes, content);
      await storage.transactCanonical((tx) =>
        appendLogUpdate(tx, {
          docId: parseDocId(row.doc_id),
          epoch: row.current_epoch,
          bytes: row.update_bytes,
          principal: 'user',
          session: 'editor',
          brainId,
          actorTimestamp: Date.now(),
        }),
      );
    },
    openInEditor: async (name: DocumentPath) => {
      const connection = await runtime.hocuspocus.openDirectConnection(name);
      onTestFinished(() => connection.disconnect());
      const { document } = connection;
      if (!document) throw new Error(`Opened ${name} without a document`);
      const docId = storage.docRegistry.idForPath(name);
      if (docId === undefined) throw new Error(`Opened ${name} without a registered id`);
      residents.set(docId, { name, document });
      return document;
    },
    logged: async (name: DocumentPath) => {
      const docId = storage.docRegistry.idForPath(name);
      if (docId === undefined) throw new Error(`Missing document ${name}`);
      const replayed = new Y.Doc();
      onTestFinished(() => replayed.destroy());
      await storage.transactCanonical((tx) => {
        const epoch = tx.query<{ current_epoch: string }>(
          'SELECT current_epoch FROM docs WHERE doc_id = ?',
          [docId],
        ).rows[0]?.current_epoch;
        if (epoch === undefined) throw new Error(`Missing epoch for ${name}`);
        replayDocStateInTransaction(tx, replayed, docId, epoch, readLogHead(tx, docId, epoch));
      });
      return replayed;
    },
    stored: async (name: DocumentPath) => {
      const head = await storage.collaborationPersistence.readStoredHead(name);
      return head.ok ? head.content : undefined;
    },
    disk: async (relPath: string) => {
      const path = join(folder, relPath);
      return lstatSync(path, { throwIfNoEntry: false }) === undefined
        ? null
        : readFile(path, 'utf8');
    },
    openConflicts: async () =>
      (
        await db.query<{ reason: string }>(
          'SELECT reason FROM conflict_record WHERE resolved_at IS NULL ORDER BY id',
        )
      ).rows.map((row) => row.reason),
    isDeleted: async (docId: string) =>
      (
        await db.query<{ deleted_at: number | null }>(
          'SELECT deleted_at FROM docs WHERE doc_id = ?',
          [docId],
        )
      ).rows[0]?.deleted_at !== null,
  };
}

test('a folder deleted outside the app comes back with the one document whose edit had not reached disk', async () => {
  const f = await fixture({
    'notes/edited.md': 'Edited base.\n',
    'notes/untouched.md': 'Untouched.\n',
    'other.md': 'Other base.\n',
  });
  expect(await f.sync.reconcile()).toMatchObject({ namespaceChanges: [], conflicts: [] });
  await f.editInApp(
    storedDocumentPath('notes/edited.md'),
    'Edited in the app before the folder was deleted.\n',
  );
  await f.editInApp(storedDocumentPath('other.md'), 'Other edited in the app.\n');
  await rm(f.path('notes'), { recursive: true });
  const pass = await f.sync.reconcile();
  expect(
    {
      pass,
      edited: await f.disk('notes/edited.md'),
      untouched: await f.disk('notes/untouched.md'),
      other: await f.disk('other.md'),
      editedIdentity: f.storage.docRegistry.idForPath(storedDocumentPath('notes/edited.md')),
      untouchedDeleted: await f.isDeleted(f.id(storedDocumentPath('notes/untouched.md'))),
      conflicts: await f.openConflicts(),
    },
    JSON.stringify({ root: f.root }),
  ).toEqual({
    pass: expect.objectContaining({
      conflicts: [],
      namespaceChanges: [],
      projection: { settled: 2, conflicts: [] },
    }),
    edited: 'Edited in the app before the folder was deleted.\n',
    untouched: null,
    other: 'Other edited in the app.\n',
    editedIdentity: f.id(storedDocumentPath('notes/edited.md')),
    untouchedDeleted: true,
    conflicts: [],
  });
  expect(await f.sync.reconcile()).toMatchObject({
    accepted: 0,
    conflicts: [],
    namespaceChanges: [],
    projection: { settled: 0, conflicts: [] },
  });
});

test('a folder deleted outside the app while a document in it waits to save comes back with that document once the save is released, and its edit reaches disk', async () => {
  const held = new Set<string>();
  const f = await fixture(
    {
      'notes/edited.md': 'Edited base.\n',
      'notes/untouched.md': 'Untouched.\n',
      'other.md': 'Other base.\n',
    },
    undefined,
    undefined,
    (relPath) => held.has(relPath),
  );
  expect(await f.sync.reconcile()).toMatchObject({ namespaceChanges: [], conflicts: [] });
  held.add('notes/edited.md');
  await f.editInApp(
    storedDocumentPath('notes/edited.md'),
    'Edited in the app before the folder was deleted.\n',
  );
  await f.sync.reconcile();
  expect(await f.disk('notes/edited.md')).toBe('Edited base.\n');
  await rm(f.path('notes'), { recursive: true });
  await f.sync.reconcile();

  held.clear();
  await f.sync.reconcile();
  const last = await f.sync.reconcile();

  expect(
    {
      edited: await f.disk('notes/edited.md'),
      untouched: await f.disk('notes/untouched.md'),
      editedIdentity: f.storage.docRegistry.idForPath(storedDocumentPath('notes/edited.md')),
      editedDeleted: await f.isDeleted(f.id(storedDocumentPath('notes/edited.md'))),
      untouchedDeleted: await f.isDeleted(f.id(storedDocumentPath('notes/untouched.md'))),
      conflicts: await f.openConflicts(),
      last,
    },
    JSON.stringify({ root: f.root }),
  ).toEqual({
    edited: 'Edited in the app before the folder was deleted.\n',
    untouched: null,
    editedIdentity: f.id(storedDocumentPath('notes/edited.md')),
    editedDeleted: false,
    untouchedDeleted: true,
    conflicts: [],
    last: expect.objectContaining({
      conflicts: [],
      namespaceChanges: [],
      projection: { settled: 0, conflicts: [] },
    }),
  });
});

test('a document deleted in the app while its file holds an outside edit comes back as a new document with that edit', async () => {
  const f = await fixture({ 'a.md': 'A base.\n', 'b.md': 'B base.\n' });
  await writeFile(f.path('a.md'), 'A edited outside before the app deleted it.\n', {
    flush: true,
  });
  expect(
    await f.storage.docRegistry.delete({
      scope: 'doc',
      path: storedDocumentPath('a.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  await f.editInApp(storedDocumentPath('b.md'), 'B edited in the app.\n');
  const first = await f.sync.reconcile();
  expect(first, JSON.stringify({ root: f.root })).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
    projection: { settled: 2, conflicts: [] },
  });
  expect(await f.disk('a.md')).toBe('A edited outside before the app deleted it.\n');
  expect(await f.disk('b.md')).toBe('B edited in the app.\n');
  const second = await f.sync.reconcile();
  expect(second, JSON.stringify({ root: f.root })).toMatchObject({
    accepted: 1,
    conflicts: [],
    namespaceChanges: [],
    projection: { conflicts: [] },
  });
  const readmitted = f.storage.docRegistry.idForPath(storedDocumentPath('a.md'));
  expect(readmitted).toBeDefined();
  expect(readmitted).not.toBe(f.id(storedDocumentPath('a.md')));
  expect(await f.isDeleted(f.id(storedDocumentPath('a.md')))).toBe(true);
  expect(await f.stored(storedDocumentPath('a.md'))).toBe(
    'A edited outside before the app deleted it.\n',
  );
  expect(await f.disk('a.md')).toBe('A edited outside before the app deleted it.\n');
  expect(await f.openConflicts()).toEqual([]);
});

test('a recycled file identity beneath the old file name keeps the page held and the new file untouched', async () => {
  const f = await fixture({ 'a.md': 'A base.\n', 'b.md': 'B base.\n' });
  await f.sync.reconcile();
  await f.editInApp(storedDocumentPath('a.md'), 'A edited in the app.\n');
  await f.editInApp(storedDocumentPath('b.md'), 'B edited in the app.\n');
  await mkdir(f.path('prepared'));
  await rm(f.path('a.md'));
  await rename(f.path('prepared'), f.path('a.md'));
  await writeFile(f.path('a.md/inner.md'), 'Inner.\n', { flag: 'wx', flush: true });
  const { identity, rows } = await f.recordFileIdentityWithoutBirth(
    storedDocumentPath('a.md'),
    'a.md/inner.md',
  );
  expect(rows).toEqual([{ rel_path: 'a.md', file_identity: identity, file_birth: null }]);

  const pass = await f.sync.reconcile();
  expect({
    page: f.storage.docRegistry.idForPath(storedDocumentPath('a.md')),
    text: await f.stored(storedDocumentPath('a.md')),
    child: await f.disk('a.md/inner.md'),
    other: await f.disk('b.md'),
    heldNames: pass.heldNames,
  }).toEqual({
    page: f.id(storedDocumentPath('a.md')),
    text: 'A edited in the app.\n',
    child: 'Inner.\n',
    other: 'B edited in the app.\n',
    heldNames: expect.arrayContaining([{ relPath: 'a.md', hazard: 'file-type', kind: 'document' }]),
  });

  await rm(f.path('a.md/inner.md'));
  await rmdir(f.path('a.md'));
  await f.sync.reconcile();
  expect({
    page: f.storage.docRegistry.idForPath(storedDocumentPath('a.md')),
    text: await f.stored(storedDocumentPath('a.md')),
    file: await f.disk('a.md'),
  }).toEqual({
    page: f.id(storedDocumentPath('a.md')),
    text: 'A edited in the app.\n',
    file: 'A edited in the app.\n',
  });
});

test('a genuine rename with unknown birth keeps its file identity and pending edit', async () => {
  const f = await fixture({ 'a.md': 'A base.\n' });
  await f.sync.reconcile();
  const before = await lstat(f.path('a.md'), { bigint: true });
  await f.editInApp(storedDocumentPath('a.md'), 'A edited in the app.\n');
  await rename(f.path('a.md'), f.path('a.md-moved.md'));
  const { identity, rows } = await f.recordFileIdentityWithoutBirth(
    storedDocumentPath('a.md'),
    'a.md-moved.md',
  );
  expect(identity).toBe(`${before.dev}:${before.ino}`);
  expect(rows).toEqual([{ rel_path: 'a.md', file_identity: identity, file_birth: null }]);

  const pass = await f.sync.reconcile();
  expect({
    page: f.storage.docRegistry.idForPath(storedDocumentPath('a.md-moved.md')),
    text: await f.stored(storedDocumentPath('a.md-moved.md')),
    file: await f.disk('a.md-moved.md'),
    oldFile: await f.disk('a.md'),
    heldNames: pass.heldNames,
  }).toEqual({
    page: f.id(storedDocumentPath('a.md')),
    text: 'A edited in the app.\n',
    file: 'A edited in the app.\n',
    oldFile: null,
    heldNames: undefined,
  });
});

test('a new file in a recreated folder that reuses a removed page file identity with unknown birth is a new page', async () => {
  const f = await fixture({
    'notes/alpha.md': 'Tomatoes need sun.\n',
    'notes/beta.md': 'Basil likes warmth.\n',
  });
  await f.sync.reconcile();
  await rm(f.path('notes'), { recursive: true });
  await mkdir(f.path('notes'));
  await writeFile(f.path('notes/alpha.md'), 'Tomatoes need sun.\n', { flag: 'wx', flush: true });
  await writeFile(f.path('notes/omega.md'), 'Rosemary is hardy.\n', { flag: 'wx', flush: true });
  const { identity, rows } = await f.recordFileIdentityWithoutBirth(
    storedDocumentPath('notes/beta.md'),
    'notes/omega.md',
  );
  expect(rows).toEqual([{ rel_path: 'notes/beta.md', file_identity: identity, file_birth: null }]);

  await f.sync.reconcile();
  const omega = f.storage.docRegistry.idForPath(storedDocumentPath('notes/omega.md'));
  expect({
    omegaIsBeta: omega === f.id(storedDocumentPath('notes/beta.md')),
    omegaText: await f.stored(storedDocumentPath('notes/omega.md')),
    beta: f.storage.docRegistry.idForPath(storedDocumentPath('notes/beta.md')),
    betaDeleted: await f.isDeleted(f.id(storedDocumentPath('notes/beta.md'))),
    alpha: f.storage.docRegistry.idForPath(storedDocumentPath('notes/alpha.md')),
  }).toEqual({
    omegaIsBeta: false,
    omegaText: 'Rosemary is hardy.\n',
    beta: undefined,
    betaDeleted: true,
    alpha: f.id(storedDocumentPath('notes/alpha.md')),
  });
});

test('an app rename and a different rename on disk keep both paths', async () => {
  const f = await fixture({ 'a.md': 'A base.\n', 'b.md': 'B base.\n' });
  await f.editInApp(storedDocumentPath('a.md'), 'A edited in the app.\n');
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('a.md'),
      to: storedDocumentPath('renamed.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  await rename(f.path('a.md'), f.path('moved.md'));
  await writeFile(f.path('moved.md'), 'A edited outside after the move.\n', { flush: true });
  const pass = await f.sync.reconcile();
  expect(pass, JSON.stringify({ root: f.root })).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
    projection: { conflicts: [] },
  });
  expect(f.storage.docRegistry.idForPath(storedDocumentPath('renamed.md'))).toBe(
    f.id(storedDocumentPath('a.md')),
  );
  const moved = f.storage.docRegistry.idForPath(storedDocumentPath('moved.md'));
  expect(moved).toBeDefined();
  expect(moved).not.toBe(f.id(storedDocumentPath('a.md')));
  expect(await f.disk('renamed.md')).toBe('A edited in the app.\n');
  expect(await f.disk('moved.md')).toBe('A edited outside after the move.\n');
  expect(await f.stored(storedDocumentPath('moved.md'))).toBe('A edited outside after the move.\n');
  expect(await f.disk('a.md')).toBeNull();
  expect(await f.openConflicts()).toEqual([]);
  expect(await f.sync.reconcile()).toMatchObject({
    accepted: 0,
    conflicts: [],
    namespaceChanges: [],
    projection: { settled: 0, conflicts: [] },
  });
});

test('an app rename and the same rename on disk settle as one document', async () => {
  const f = await fixture({ 'a.md': 'A base.\n', 'b.md': 'B base.\n' });
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('a.md'),
      to: storedDocumentPath('same.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  await rename(f.path('a.md'), f.path('same.md'));
  const pass = await f.sync.reconcile();
  expect(pass, JSON.stringify({ root: f.root })).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
    projection: { conflicts: [] },
  });
  expect(f.storage.docRegistry.idForPath(storedDocumentPath('same.md'))).toBe(
    f.id(storedDocumentPath('a.md')),
  );
  expect(f.storage.docRegistry.list().toSorted()).toEqual(['b.md', 'same.md']);
  expect(await f.disk('same.md')).toBe('A base.\n');
  expect(await f.disk('a.md')).toBeNull();
  expect(await f.openConflicts()).toEqual([]);
  expect(await f.sync.reconcile()).toMatchObject({
    accepted: 0,
    namespaceChanges: [],
    projection: { settled: 0, conflicts: [] },
  });
});

test('an app rename whose old file was deleted on disk publishes at the new path', async () => {
  const f = await fixture({ 'a.md': 'A base.\n', 'b.md': 'B base.\n' });
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('a.md'),
      to: storedDocumentPath('renamed.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  await rm(f.path('a.md'));
  const pass = await f.sync.reconcile();
  expect(pass, JSON.stringify({ root: f.root })).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
    projection: { settled: 1, conflicts: [] },
  });
  expect(f.storage.docRegistry.idForPath(storedDocumentPath('renamed.md'))).toBe(
    f.id(storedDocumentPath('a.md')),
  );
  expect(await f.disk('renamed.md')).toBe('A base.\n');
  expect(await f.disk('a.md')).toBeNull();
  expect(await f.openConflicts()).toEqual([]);
});

test('an app folder rename whose old folder was deleted on disk publishes the folder at the new path', async () => {
  const f = await fixture({
    'sub/inside.md': 'Inside base.\n',
    'sub/deep/note.md': 'Note base.\n',
    'b.md': 'B base.\n',
  });
  await f.sync.reconcile();
  expect(
    await f.storage.docRegistry.rename({ scope: 'subtree', from: 'sub', to: 'sub2', attribution }),
  ).toMatchObject({ ok: true });
  await rm(f.path('sub'), { recursive: true });
  await f.editInApp(storedDocumentPath('b.md'), 'B edited in the app.\n');
  const pass = await f.sync.reconcile();
  expect(pass, JSON.stringify({ root: f.root })).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
    projection: { settled: 3, conflicts: [] },
  });
  expect(pass.projection.heldFolders).toBeUndefined();
  expect(f.storage.docRegistry.idForPath(storedDocumentPath('sub2/inside.md'))).toBe(
    f.id(storedDocumentPath('sub/inside.md')),
  );
  expect(f.storage.docRegistry.idForPath(storedDocumentPath('sub2/deep/note.md'))).toBe(
    f.id(storedDocumentPath('sub/deep/note.md')),
  );
  expect(await f.disk('sub2/inside.md')).toBe('Inside base.\n');
  expect(await f.disk('sub2/deep/note.md')).toBe('Note base.\n');
  expect(await f.disk('b.md')).toBe('B edited in the app.\n');
  expect(existsSync(f.path('sub'))).toBe(false);
  expect(await f.openConflicts()).toEqual([]);
  await expect(f.sync.withFilesSettled(async () => 'ran')).resolves.toBe('ran');
});

test('a folder moved out of a renamed parent after its old folder was deleted keeps its new place when a folder appears at its old place', async () => {
  const f = await fixture({ 'a/sub/inside.md': 'Inside base.\n', 'a/top.md': 'Top base.\n' });
  await f.sync.reconcile();
  expect(
    await f.storage.docRegistry.rename({ scope: 'subtree', from: 'a/sub', to: 'z', attribution }),
  ).toMatchObject({ ok: true });
  expect(
    await f.storage.docRegistry.rename({ scope: 'subtree', from: 'a', to: 'aa', attribution }),
  ).toMatchObject({ ok: true });
  await rm(f.path('a/sub'), { recursive: true });
  const moved = await f.sync.reconcile();
  expect(moved, JSON.stringify({ root: f.root })).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
    projection: { conflicts: [] },
  });
  expect(await f.disk('z/inside.md')).toBe('Inside base.\n');
  expect(await f.disk('aa/top.md')).toBe('Top base.\n');

  await mkdir(f.path('aa/sub'));
  await writeFile(f.path('aa/sub/new.md'), 'New outside.\n', { flag: 'wx', flush: true });
  const later = await f.sync.reconcile();
  expect(later, JSON.stringify({ root: f.root })).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
    projection: { conflicts: [] },
  });
  expect(later.projection.heldFolders).toBeUndefined();
  expect(await f.stored(storedDocumentPath('aa/sub/new.md'))).toBe('New outside.\n');
  expect(await f.disk('z/inside.md')).toBe('Inside base.\n');
  expect(await f.openConflicts()).toEqual([]);
  await expect(f.sync.withFilesSettled(async () => 'ran')).resolves.toBe('ran');
});

test('an app folder rename whose old folder was deleted on disk publishes into a directory already at the new path', async () => {
  const f = await fixture({ 'sub/inside.md': 'Inside base.\n', 'b.md': 'B base.\n' });
  await f.sync.reconcile();
  expect(
    await f.storage.docRegistry.rename({ scope: 'subtree', from: 'sub', to: 'sub2', attribution }),
  ).toMatchObject({ ok: true });
  await mkdir(f.path('sub2'));
  await rm(f.path('sub'), { recursive: true });
  const pass = await f.sync.reconcile();
  expect(pass, JSON.stringify({ root: f.root })).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
    projection: { settled: 1, conflicts: [] },
  });
  expect(pass.projection.heldFolders).toBeUndefined();
  expect(f.storage.docRegistry.idForPath(storedDocumentPath('sub2/inside.md'))).toBe(
    f.id(storedDocumentPath('sub/inside.md')),
  );
  expect(await f.disk('sub2/inside.md')).toBe('Inside base.\n');
  expect(existsSync(f.path('sub'))).toBe(false);
  expect(await f.openConflicts()).toEqual([]);
  await expect(f.sync.withFilesSettled(async () => 'ran')).resolves.toBe('ran');
});

test('a folder taken in from disk and renamed in the app before a pass projects it moves on disk without leaving its old folder behind', async () => {
  let projectingDeferred = false;
  const f = await fixture(
    { 'b.md': 'B base.\n' },
    undefined,
    undefined,
    (relPath) => projectingDeferred && relPath === 'notes',
  );
  await mkdir(f.path('notes'));
  await writeFile(f.path('notes/a.md'), 'A outside.\n', { flag: 'wx', flush: true });
  await writeFile(f.path('notes/c.md'), 'C outside.\n', { flag: 'wx', flush: true });
  projectingDeferred = true;
  expect(await f.sync.reconcile(), JSON.stringify({ root: f.root })).toMatchObject({
    accepted: 2,
    conflicts: [],
    namespaceChanges: [],
  });
  projectingDeferred = false;
  const a = f.storage.docRegistry.idForPath(storedDocumentPath('notes/a.md'));
  expect(a).toBeDefined();

  expect(
    await f.storage.docRegistry.rename({
      scope: 'subtree',
      from: 'notes',
      to: 'renamed',
      attribution,
    }),
  ).toMatchObject({ ok: true });
  const pass = await f.sync.reconcile();
  expect(pass, JSON.stringify({ root: f.root })).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
    projection: { conflicts: [] },
  });
  expect({
    a: await f.disk('renamed/a.md'),
    c: await f.disk('renamed/c.md'),
    oldFolder: existsSync(f.path('notes')),
    folders: f.storage.docRegistry
      .folderGraph()
      .map((folder) => folder.path)
      .sort(),
    renamedPage: f.storage.docRegistry.idForPath(storedDocumentPath('renamed/a.md')),
  }).toEqual({
    a: 'A outside.\n',
    c: 'C outside.\n',
    oldFolder: false,
    folders: ['', 'renamed'],
    renamedPage: a,
  });
  expect(await f.sync.reconcile()).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
    projection: { settled: 0, conflicts: [] },
  });
  expect(existsSync(f.path('notes'))).toBe(false);
});

test('a folder holding only a subfolder of pages, taken in from disk and renamed in the app before a pass projects it, moves on disk without leaving any old folder behind', async () => {
  let projectingDeferred = false;
  const f = await fixture(
    { 'b.md': 'B base.\n' },
    undefined,
    undefined,
    (relPath) => projectingDeferred && (relPath === 'notes' || relPath === 'notes/sub'),
  );
  await mkdir(f.path('notes/sub'), { recursive: true });
  await writeFile(f.path('notes/sub/x.md'), 'X outside.\n', { flag: 'wx', flush: true });
  projectingDeferred = true;
  expect(await f.sync.reconcile(), JSON.stringify({ root: f.root })).toMatchObject({
    accepted: 1,
    conflicts: [],
    namespaceChanges: [],
  });
  projectingDeferred = false;
  const x = f.storage.docRegistry.idForPath(storedDocumentPath('notes/sub/x.md'));
  expect(x).toBeDefined();

  expect(
    await f.storage.docRegistry.rename({
      scope: 'subtree',
      from: 'notes',
      to: 'renamed',
      attribution,
    }),
  ).toMatchObject({ ok: true });
  expect(await f.sync.reconcile(), JSON.stringify({ root: f.root })).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
    projection: { conflicts: [] },
  });
  expect({
    x: await f.disk('renamed/sub/x.md'),
    oldFolder: existsSync(f.path('notes')),
    folders: f.storage.docRegistry
      .folderGraph()
      .map((folder) => folder.path)
      .sort(),
    renamedPage: f.storage.docRegistry.idForPath(storedDocumentPath('renamed/sub/x.md')),
  }).toEqual({
    x: 'X outside.\n',
    oldFolder: false,
    folders: ['', 'renamed', 'renamed/sub'],
    renamedPage: x,
  });
});

test('a folder a page was moved into on disk, renamed in the app before a pass projects it, moves on disk without leaving its old folder behind', async () => {
  let projectingDeferred = false;
  const f = await fixture(
    { 'b.md': 'B base.\n', 'a.md': 'A base.\n' },
    undefined,
    undefined,
    (relPath) => projectingDeferred && relPath === 'notes',
  );
  expect(await f.sync.reconcile()).toMatchObject({ conflicts: [], namespaceChanges: [] });
  await mkdir(f.path('notes'));
  await rename(f.path('a.md'), f.path('notes/a.md'));
  projectingDeferred = true;
  expect(await f.sync.reconcile(), JSON.stringify({ root: f.root })).toMatchObject({
    accepted: 1,
    conflicts: [],
    namespaceChanges: [],
  });
  projectingDeferred = false;
  expect(f.storage.docRegistry.idForPath(storedDocumentPath('notes/a.md'))).toBe(
    f.id(storedDocumentPath('a.md')),
  );

  expect(
    await f.storage.docRegistry.rename({
      scope: 'subtree',
      from: 'notes',
      to: 'renamed',
      attribution,
    }),
  ).toMatchObject({ ok: true });
  const pass = await f.sync.reconcile();
  expect(pass, JSON.stringify({ root: f.root })).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
    projection: { conflicts: [] },
  });
  expect({
    a: await f.disk('renamed/a.md'),
    oldFolder: existsSync(f.path('notes')),
    folders: f.storage.docRegistry
      .folderGraph()
      .map((folder) => folder.path)
      .sort(),
    renamedPage: f.storage.docRegistry.idForPath(storedDocumentPath('renamed/a.md')),
  }).toEqual({
    a: 'A base.\n',
    oldFolder: false,
    folders: ['', 'renamed'],
    renamedPage: f.id(storedDocumentPath('a.md')),
  });
});

test('an undecodable file holds only its own document, which keeps both versions once repaired', async () => {
  const f = await fixture({ 'a.md': 'A base.\n', 'b.md': 'B base.\n' });
  const undecodable = Buffer.from([0xff, 0xfe, 0x41, 0x0a]);
  await writeFile(f.path('a.md'), undecodable, { flush: true });
  await f.editInApp(storedDocumentPath('a.md'), 'A base.\n\nA edited in the app.\n');
  await f.editInApp(storedDocumentPath('b.md'), 'B edited in the app.\n');
  await writeFile(f.path('c.md'), 'C created outside.\n', { flush: true });
  const pass = await f.sync.reconcile();
  expect(pass, JSON.stringify({ root: f.root })).toMatchObject({
    accepted: 1,
    conflicts: [f.id(storedDocumentPath('a.md'))],
    namespaceChanges: [],
    unreadable: ['a.md'],
    projection: { settled: 2, conflicts: [] },
  });
  expect(await readFile(f.path('a.md'))).toEqual(undecodable);
  await expect(f.sync.flushDocuments([f.id(storedDocumentPath('b.md'))])).resolves.toBeUndefined();
  await expect(f.sync.flushDocuments([f.id(storedDocumentPath('a.md'))])).rejects.toThrow(
    'Local document a.md is held (files that are not valid UTF-8: a.md;',
  );
  await expect(f.sync.withFilesSettled(async () => 'ran')).rejects.toThrow(
    'Local files have unresolved changes (files that are not valid UTF-8: a.md;',
  );
  expect(await f.disk('b.md')).toBe('B edited in the app.\n');
  expect(await f.stored(storedDocumentPath('c.md'))).toBe('C created outside.\n');
  expect(await f.stored(storedDocumentPath('a.md'))).toBe('A base.\n\nA edited in the app.\n');
  expect(await f.openConflicts()).toEqual([]);
  await writeFile(f.path('a.md'), 'A base.\n\nA repaired outside.\n', { flush: true });
  const repaired = await f.sync.reconcile();
  expect(repaired, JSON.stringify({ root: f.root })).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
    projection: { conflicts: [] },
  });
  expect(repaired.unreadable).toBeUndefined();
  const merged = await f.disk('a.md');
  expect(merged).toContain('A edited in the app.');
  expect(merged).toContain('A repaired outside.');
  expect(await f.stored(storedDocumentPath('a.md'))).toBe(merged);
});

test('a tracked file excluded from sync holds only its own document', async () => {
  let excluding = false;
  const f = await fixture(
    { 'kept/a.md': 'A base.\n', 'b.md': 'B base.\n' },
    (relPath) => excluding && relPath === 'kept/a.md',
  );
  excluding = true;
  await f.editInApp(storedDocumentPath('kept/a.md'), 'A edited in the app while excluded.\n');
  await f.editInApp(storedDocumentPath('b.md'), 'B edited in the app.\n');
  await writeFile(f.path('kept/a.md'), 'A edited outside while excluded.\n', { flush: true });
  const pass = await f.sync.reconcile();
  expect(pass, JSON.stringify({ root: f.root })).toMatchObject({
    conflicts: [],
    namespaceChanges: ['kept/a.md'],
    held: [f.id(storedDocumentPath('kept/a.md'))],
    projection: { settled: 1, conflicts: [] },
  });
  expect(await f.disk('b.md')).toBe('B edited in the app.\n');
  expect(await f.disk('kept/a.md')).toBe('A edited outside while excluded.\n');
  expect(await f.stored(storedDocumentPath('kept/a.md'))).toBe(
    'A edited in the app while excluded.\n',
  );
  expect(await f.isDeleted(f.id(storedDocumentPath('kept/a.md')))).toBe(false);
  await expect(f.sync.flushDocuments([f.id(storedDocumentPath('b.md'))])).resolves.toBeUndefined();
  await expect(f.sync.flushDocuments([f.id(storedDocumentPath('kept/a.md'))])).rejects.toThrow(
    'Local document kept/a.md is held (unplaced paths: kept/a.md)',
  );
});

test('a tracked ._ sidecar the built-in rule now excludes is retired even with app edits, its file kept, while a user-excluded page stays held', async () => {
  let excluding = false;
  const f = await fixture(
    { 'notes/._iota.md': 'Mac OS X sidecar\n', 'kept/a.md': 'A base.\n', 'b.md': 'B base.\n' },
    (relPath) => excluding && (relPath === 'notes/._iota.md' || relPath === 'kept/a.md'),
  );
  const sidecar = f.id(storedDocumentPath('notes/._iota.md'));
  excluding = true;
  await f.editInApp(storedDocumentPath('notes/._iota.md'), 'Edited in the app.\n');
  const pass = await f.sync.reconcile();
  expect(pass, JSON.stringify({ root: f.root })).toMatchObject({
    conflicts: [],
    namespaceChanges: ['kept/a.md'],
    held: [f.id(storedDocumentPath('kept/a.md'))],
  });
  expect(await f.isDeleted(sidecar)).toBe(true);
  expect(await f.disk('notes/._iota.md')).toBe('Mac OS X sidecar\n');
  expect(await f.isDeleted(f.id(storedDocumentPath('kept/a.md')))).toBe(false);
});

test('a settled document whose file becomes excluded restores no disk acknowledgement, in bulk or on its own, and reads as held', async () => {
  let excluding = false;
  const f = await fixture(
    { 'kept/a.md': 'A base.\n', 'b.md': 'B base.\n' },
    (relPath) => excluding && relPath === 'kept/a.md',
  );
  await f.editInApp(storedDocumentPath('kept/a.md'), 'A edited in the app.\n');
  await f.editInApp(storedDocumentPath('b.md'), 'B edited in the app.\n');
  await f.sync.reconcile();
  const before: DocumentPath[] = [];
  await f.sync.restoreDiskAcks((name) => before.push(name));
  expect(before).toEqual(expect.arrayContaining(['kept/a.md', 'b.md']));
  expect(await f.sync.restoreDiskAck(storedDocumentPath('kept/a.md'))).toBeInstanceOf(Uint8Array);
  expect(f.sync.isHeld(storedDocumentPath('kept/a.md'))).toBe(false);
  excluding = true;
  const after: DocumentPath[] = [];
  await f.sync.restoreDiskAcks((name) => after.push(name));
  expect(after).toContain('b.md');
  expect(after).not.toContain('kept/a.md');
  expect(await f.sync.restoreDiskAck(storedDocumentPath('kept/a.md'))).toBeUndefined();
  expect(await f.sync.restoreDiskAck(storedDocumentPath('b.md'))).toBeInstanceOf(Uint8Array);
  expect(f.sync.isHeld(storedDocumentPath('kept/a.md'))).toBe(true);
  expect(f.sync.isHeld(storedDocumentPath('b.md'))).toBe(false);
});

test('a file renamed on disk and then made undecodable holds the document it came from instead of deleting it', async () => {
  const f = await fixture({ 'a.md': 'A base.\n', 'b.md': 'B base.\n' });
  await rename(f.path('a.md'), f.path('moved.md'));
  await writeFile(f.path('moved.md'), Buffer.from([0xff, 0xfe, 0x41, 0x0a]), { flush: true });
  await f.editInApp(storedDocumentPath('b.md'), 'B edited in the app.\n');
  const pass = await f.sync.reconcile();
  expect(pass, JSON.stringify({ root: f.root })).toMatchObject({
    namespaceChanges: [],
    held: [f.id(storedDocumentPath('a.md'))],
    unreadable: ['moved.md'],
    projection: { settled: 1, conflicts: [] },
  });
  expect(await f.isDeleted(f.id(storedDocumentPath('a.md')))).toBe(false);
  expect(await f.stored(storedDocumentPath('a.md'))).toBe('A base.\n');
  expect(await f.disk('a.md')).toBeNull();
  expect(await f.disk('b.md')).toBe('B edited in the app.\n');
});

test('a deleted folder that still holds an excluded document holds only that folder', async () => {
  let excluding = false;
  const f = await fixture(
    { 'notes/a.md': 'A base.\n', 'b.md': 'B base.\n' },
    (relPath) => excluding && relPath === 'notes/a.md',
  );
  expect(await f.sync.reconcile()).toMatchObject({ namespaceChanges: [], conflicts: [] });
  excluding = true;
  await rm(f.path('notes'), { recursive: true });
  await f.editInApp(storedDocumentPath('b.md'), 'B edited in the app.\n');
  const pass = await f.sync.reconcile();
  expect(pass, JSON.stringify({ root: f.root })).toMatchObject({
    conflicts: [],
    namespaceChanges: ['notes/a.md', 'notes'],
    held: [f.id(storedDocumentPath('notes/a.md'))],
    projection: { settled: 1, conflicts: [] },
  });
  expect(await f.disk('b.md')).toBe('B edited in the app.\n');
  expect(await f.disk('notes/a.md')).toBeNull();
  expect(await f.stored(storedDocumentPath('notes/a.md'))).toBe('A base.\n');
});

function skillFolderFixture() {
  let skillFolder: string | undefined;
  const excluded = (relPath: string): boolean =>
    (relPath === '.agents' || relPath.startsWith('.agents/')) &&
    skillFolder !== undefined &&
    !existsSync(join(skillFolder, 'SKILL.md'));
  return {
    excluded,
    track: (path: string) => {
      skillFolder = path;
    },
  };
}

test('a skill folder deleted outside the app deletes its documents instead of holding them', async () => {
  const skill = skillFolderFixture();
  const f = await fixture(
    {
      '.agents/skills/vanish/SKILL.md': '---\nname: vanish\n---\n# Vanish\n',
      '.agents/skills/vanish/notes.md': 'Notes.\n',
      'b.md': 'B base.\n',
    },
    skill.excluded,
  );
  skill.track(f.path('.agents/skills/vanish'));
  expect(await f.sync.reconcile()).toMatchObject({ namespaceChanges: [], conflicts: [] });
  await rm(f.path('.agents'), { recursive: true });
  await f.editInApp(storedDocumentPath('b.md'), 'B edited in the app.\n');
  const pass = await f.sync.reconcile();
  expect(
    {
      pass,
      held: pass.held,
      manifestDeleted: await f.isDeleted(
        f.id(storedDocumentPath('.agents/skills/vanish/SKILL.md')),
      ),
      notesDeleted: await f.isDeleted(f.id(storedDocumentPath('.agents/skills/vanish/notes.md'))),
      folder: await f.disk('.agents'),
      other: await f.disk('b.md'),
    },
    JSON.stringify({ root: f.root }),
  ).toEqual({
    pass: expect.objectContaining({ conflicts: [], namespaceChanges: [] }),
    held: undefined,
    manifestDeleted: true,
    notesDeleted: true,
    folder: null,
    other: 'B edited in the app.\n',
  });
  expect(await f.sync.reconcile()).toMatchObject({
    accepted: 0,
    conflicts: [],
    namespaceChanges: [],
    projection: { settled: 0, conflicts: [] },
  });
});

test('a skill whose folder stays on disk without its SKILL.md holds its documents', async () => {
  const skill = skillFolderFixture();
  const f = await fixture(
    {
      '.agents/skills/kept/SKILL.md': '---\nname: kept\n---\n# Kept\n',
      '.agents/skills/kept/notes.md': 'Notes.\n',
      'b.md': 'B base.\n',
    },
    skill.excluded,
  );
  skill.track(f.path('.agents/skills/kept'));
  expect(await f.sync.reconcile()).toMatchObject({ namespaceChanges: [], conflicts: [] });
  await rm(f.path('.agents/skills/kept/SKILL.md'));
  const pass = await f.sync.reconcile();
  expect(pass.namespaceChanges, JSON.stringify({ root: f.root })).toEqual(
    expect.arrayContaining(['.agents/skills/kept/SKILL.md', '.agents/skills/kept/notes.md']),
  );
  expect(pass.held).toEqual(
    expect.arrayContaining([
      f.id(storedDocumentPath('.agents/skills/kept/SKILL.md')),
      f.id(storedDocumentPath('.agents/skills/kept/notes.md')),
    ]),
  );
  expect(await f.isDeleted(f.id(storedDocumentPath('.agents/skills/kept/SKILL.md')))).toBe(false);
  expect(await f.isDeleted(f.id(storedDocumentPath('.agents/skills/kept/notes.md')))).toBe(false);
  expect(await f.disk('.agents/skills/kept/notes.md')).toBe('Notes.\n');
});

test('a file created at the path of an empty page not yet written becomes that page', async () => {
  const f = await fixture({ 'b.md': 'B base.\n' });
  expect(
    await f.storage.docRegistry.create(storedDocumentPath('new.md'), attribution),
  ).toMatchObject({
    ok: true,
  });
  const created = f.storage.docRegistry.idForPath(storedDocumentPath('new.md'));
  await writeFile(f.path('new.md'), 'Created outside before the page was written.\n', {
    flush: true,
  });
  await f.editInApp(storedDocumentPath('b.md'), 'B edited in the app.\n');
  const pass = await f.sync.reconcile();
  expect(pass, JSON.stringify({ root: f.root })).toMatchObject({
    accepted: 1,
    conflicts: [],
    namespaceChanges: [],
    projection: { conflicts: [] },
  });
  expect(pass.held).toBeUndefined();
  expect({
    identity: f.storage.docRegistry.idForPath(storedDocumentPath('new.md')),
    page: await f.stored(storedDocumentPath('new.md')),
    disk: await f.disk('new.md'),
    b: await f.disk('b.md'),
    conflicts: await f.openConflicts(),
    published: f.published,
  }).toEqual({
    identity: created,
    page: 'Created outside before the page was written.\n',
    disk: 'Created outside before the page was written.\n',
    b: 'B edited in the app.\n',
    conflicts: [],
    published: [created],
  });
  expect(await f.sync.reconcile()).toMatchObject({
    accepted: 0,
    conflicts: [],
    namespaceChanges: [],
    projection: { settled: 0, conflicts: [] },
  });
});

function blocks(document: Y.Doc): unknown[] {
  return document
    .getXmlFragment('default')
    .toArray()
    .map((node) => node.toJSON());
}

test('a file created at the path of an empty page open in the editor shows only the file in the editor', async () => {
  const f = await fixture({ 'b.md': 'B base.\n' });
  expect(
    await f.storage.docRegistry.create(storedDocumentPath('new.md'), attribution),
  ).toMatchObject({
    ok: true,
  });
  const created = f.storage.docRegistry.idForPath(storedDocumentPath('new.md'));
  const editor = await f.openInEditor(storedDocumentPath('new.md'));
  expect(blocks(editor)).toEqual(['<paragraph></paragraph>']);
  await writeFile(f.path('new.md'), 'Created outside.\n', { flush: true });

  expect(await f.sync.reconcile()).toMatchObject({ accepted: 1, conflicts: [] });
  expect(f.published).toEqual([created]);
  expect(editor.getText('source').toString()).toBe('Created outside.\n');
  expect(blocks(editor)).toEqual(['<paragraph>Created outside.</paragraph>']);
  const logged = await f.logged(storedDocumentPath('new.md'));
  expect(logged.store.pendingStructs).toBeNull();
  expect(blocks(logged)).toEqual(['<paragraph>Created outside.</paragraph>']);
});

test('an empty page whose first write found a file at its path becomes that file', async () => {
  const f = await fixture({ 'b.md': 'B base.\n' });
  await writeFile(f.path('new.md'), 'On disk before the page was created.\n', { flush: true });
  expect(
    await f.storage.docRegistry.create(storedDocumentPath('new.md'), attribution),
  ).toMatchObject({
    ok: true,
  });
  const created = f.storage.docRegistry.idForPath(storedDocumentPath('new.md'));
  expect(await f.projector.drain()).toEqual({ settled: 0, conflicts: [created] });
  expect(await f.openConflicts()).toEqual(['external-edit']);
  const pass = await f.sync.reconcile();
  expect(pass, JSON.stringify({ root: f.root })).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
  });
  expect(pass.held).toBeUndefined();
  expect({
    page: await f.stored(storedDocumentPath('new.md')),
    disk: await f.disk('new.md'),
    conflicts: await f.openConflicts(),
    published: f.published,
  }).toEqual({
    page: 'On disk before the page was created.\n',
    disk: 'On disk before the page was created.\n',
    conflicts: [],
    published: [created],
  });
  expect(await f.sync.reconcile()).toMatchObject({
    accepted: 0,
    conflicts: [],
    namespaceChanges: [],
    projection: { settled: 0, conflicts: [] },
  });
});

test('a file created at the path of a page with its own unwritten text holds only that page', async () => {
  const f = await fixture({ 'b.md': 'B base.\n' });
  expect(
    await f.storage.docRegistry.createSeeded(
      storedDocumentPath('new.md'),
      attribution,
      stageFileContent(undefined, 'Typed in the app before the page was written.\n'),
    ),
  ).toMatchObject({ ok: true });
  const created = f.storage.docRegistry.idForPath(storedDocumentPath('new.md'));
  expect(created).toBeDefined();
  await writeFile(f.path('new.md'), 'Created outside before the page was written.\n', {
    flush: true,
  });
  await f.editInApp(storedDocumentPath('b.md'), 'B edited in the app.\n');
  const pass = await f.sync.reconcile();
  expect(pass, JSON.stringify({ root: f.root })).toMatchObject({
    namespaceChanges: ['new.md'],
    held: [created],
    projection: { settled: 1, conflicts: [] },
  });
  expect(await f.stored(storedDocumentPath('new.md'))).toBe(
    'Typed in the app before the page was written.\n',
  );
  expect(await f.disk('b.md')).toBe('B edited in the app.\n');
  expect(await f.disk('new.md')).toBe('Created outside before the page was written.\n');
});

test('a page whose first write met a file at its path reaches disk at its new name once renamed in the app, and the file stays a page of its own', async () => {
  const f = await fixture({ 'b.md': 'B base.\n' });
  await writeFile(f.path('new.md'), 'Created outside before the page was written.\n', {
    flush: true,
  });
  expect(
    await f.storage.docRegistry.createSeeded(
      storedDocumentPath('new.md'),
      attribution,
      stageFileContent(undefined, 'Typed in the app before the page was written.\n'),
    ),
  ).toMatchObject({ ok: true });
  const typed = f.storage.docRegistry.idForPath(storedDocumentPath('new.md'));
  expect(await f.projector.drain()).toEqual({ settled: 0, conflicts: [typed] });
  expect(await f.openConflicts()).toEqual(['external-edit']);
  expect(await f.sync.reconcile()).toMatchObject({ namespaceChanges: ['new.md'], held: [typed] });

  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('new.md'),
      to: storedDocumentPath('typed.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  await f.sync.reconcile();
  const outside = f.storage.docRegistry.idForPath(storedDocumentPath('new.md'));
  expect(outside).toBeDefined();
  expect(outside).not.toBe(typed);
  expect(f.storage.docRegistry.idForPath(storedDocumentPath('typed.md'))).toBe(typed);
  expect({
    typedPage: await f.stored(storedDocumentPath('typed.md')),
    typedDisk: await f.disk('typed.md'),
    newPage: await f.stored(storedDocumentPath('new.md')),
    newDisk: await f.disk('new.md'),
    conflicts: await f.openConflicts(),
  }).toEqual({
    typedPage: 'Typed in the app before the page was written.\n',
    typedDisk: 'Typed in the app before the page was written.\n',
    newPage: 'Created outside before the page was written.\n',
    newDisk: 'Created outside before the page was written.\n',
    conflicts: [],
  });
  expect(await f.sync.reconcile()).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
    projection: { settled: 0, conflicts: [] },
  });
});

test('a page whose first write met a file at its path keeps that conflict when renamed away and back before the next pass', async () => {
  const f = await fixture({ 'b.md': 'B base.\n' });
  await writeFile(f.path('new.md'), 'Created outside before the page was written.\n', {
    flush: true,
  });
  expect(
    await f.storage.docRegistry.createSeeded(
      storedDocumentPath('new.md'),
      attribution,
      stageFileContent(undefined, 'Typed in the app before the page was written.\n'),
    ),
  ).toMatchObject({ ok: true });
  const typed = f.storage.docRegistry.idForPath(storedDocumentPath('new.md'));
  expect(await f.projector.drain()).toEqual({ settled: 0, conflicts: [typed] });

  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('new.md'),
      to: storedDocumentPath('typed.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('typed.md'),
      to: storedDocumentPath('new.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  expect(await f.sync.reconcile()).toMatchObject({ namespaceChanges: ['new.md'], held: [typed] });
  expect({
    page: await f.stored(storedDocumentPath('new.md')),
    disk: await f.disk('new.md'),
    typedDisk: await f.disk('typed.md'),
    conflicts: await f.openConflicts(),
  }).toEqual({
    page: 'Typed in the app before the page was written.\n',
    disk: 'Created outside before the page was written.\n',
    typedDisk: null,
    conflicts: ['external-edit'],
  });
});

test('an outside edit to a published page whose app edit conflicted with it survives the page being renamed in the app', async () => {
  const f = await fixture({ 'old.md': 'Old base.\n', 'b.md': 'B base.\n' });
  const page = f.id(storedDocumentPath('old.md'));
  await f.editInApp(storedDocumentPath('old.md'), 'Edited in the app.\n');
  await writeFile(f.path('old.md'), 'Edited outside.\n', { flush: true });
  expect(await f.projector.drain()).toEqual({ settled: 0, conflicts: [page] });
  expect(await f.openConflicts()).toEqual(['external-edit']);

  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('old.md'),
      to: storedDocumentPath('renamed.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  expect(await f.projector.drain()).toEqual({ settled: 0, conflicts: [page] });
  expect({
    oldDisk: await f.disk('old.md'),
    renamedDisk: await f.disk('renamed.md'),
    conflicts: await f.openConflicts(),
  }).toEqual({
    oldDisk: 'Edited outside.\n',
    renamedDisk: null,
    conflicts: ['rename-versus-external-edit'],
  });

  await f.sync.reconcile();
  expect(f.storage.docRegistry.idForPath(storedDocumentPath('renamed.md'))).toBe(page);
  expect({
    page: await f.stored(storedDocumentPath('renamed.md')),
    renamedDisk: await f.disk('renamed.md'),
    oldDisk: await f.disk('old.md'),
    conflicts: await f.openConflicts(),
  }).toEqual({
    page: 'Edited in the app.\n\nEdited outside.\n',
    renamedDisk: 'Edited in the app.\n\nEdited outside.\n',
    oldDisk: null,
    conflicts: [],
  });
});

test('a page whose name this computer cannot hold stays in the app with its reason while every other page reaches disk, and reaches disk once renamed', async () => {
  const f = await fixture({ 'b.md': 'B base.\n' }, undefined, 'windows');
  await f.seedExistingPage(storedDocumentPath('ideas/What?.md'), 'Typed in the app.\n');
  const created = f.storage.docRegistry.idForPath(storedDocumentPath('ideas/What?.md'));
  await f.editInApp(storedDocumentPath('b.md'), 'B edited in the app.\n');

  const pass = await f.sync.reconcile();
  expect(pass.heldNames, JSON.stringify({ root: f.root })).toEqual([
    { relPath: 'ideas/What?.md', hazard: 'reserved-character', kind: 'document' },
  ]);
  expect(await f.disk('ideas/What?.md')).toBeNull();
  expect(await f.disk('b.md')).toBe('B edited in the app.\n');
  expect(await f.stored(storedDocumentPath('ideas/What?.md'))).toBe('Typed in the app.\n');

  expect(
    await f.storage.docRegistry.rename({
      scope: 'doc',
      from: storedDocumentPath('ideas/What?.md'),
      to: storedDocumentPath('ideas/What.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  const released = await f.sync.reconcile();
  expect(released.heldNames).toBeUndefined();
  expect(f.storage.docRegistry.idForPath(storedDocumentPath('ideas/What.md'))).toBe(created);
  expect(await f.disk('ideas/What.md')).toBe('Typed in the app.\n');
});

test('an agent write to a page whose name this computer cannot hold answers that the name holds its save until it is renamed', async () => {
  const f = await fixture({ 'b.md': 'B base.\n' }, undefined, 'windows');
  await f.seedExistingPage(storedDocumentPath('What?.md'), 'Written by an agent.\n');

  expect(
    await f.sync.settleAfterAgentWrite(storedDocumentPath('What?.md'), {
      intake: false,
      budgetMs: 5_000,
    }),
  ).toEqual({
    saved: false,
    reason: 'path-held',
    hazard: 'reserved-character',
    heldPath: 'What?.md',
    heldKind: 'file',
    cause:
      'the brain does not accept the name What?.md on this computer (reserved-character); renaming it releases the page',
  });
  expect(await f.disk('What?.md')).toBeNull();
});

test('a page whose name this computer cannot hold, deleted in the app while held, is dropped and never written', async () => {
  const f = await fixture({ 'b.md': 'B base.\n' }, undefined, 'windows');
  await f.seedExistingPage(storedDocumentPath('What?.md'), 'Typed in the app.\n');
  const created = f.storage.docRegistry.idForPath(storedDocumentPath('What?.md'));
  expect((await f.sync.reconcile()).heldNames).toEqual([
    { relPath: 'What?.md', hazard: 'reserved-character', kind: 'document' },
  ]);

  expect(
    await f.storage.docRegistry.delete({
      scope: 'doc',
      path: storedDocumentPath('What?.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });
  const dropped = await f.sync.reconcile();
  expect(dropped.heldNames, JSON.stringify({ root: f.root })).toBeUndefined();
  expect(dropped).toMatchObject({ conflicts: [], projection: { conflicts: [] } });
  expect(created).toBeDefined();
  expect(await f.isDeleted(created ?? '')).toBe(true);
  expect(await f.disk('What?.md')).toBeNull();
  expect(await f.openConflicts()).toEqual([]);
  expect(await f.sync.reconcile()).toMatchObject({
    accepted: 0,
    conflicts: [],
    projection: { settled: 0, conflicts: [] },
  });
  expect(await f.disk('What?.md')).toBeNull();
});

test('a stored page renamed on disk to a name this computer cannot keep, edited in the app and saved over by another editor, stays one held document and comes back under its id', async () => {
  const f = await fixture({ 'notes.md': 'Notes base.\n', 'b.md': 'B base.\n' });
  expect(await f.sync.reconcile()).toMatchObject({ conflicts: [], namespaceChanges: [] });
  const notes = f.id(storedDocumentPath('notes.md'));
  await rename(f.path('notes.md'), f.path('no\\tes.md'));
  expect((await f.sync.reconcile()).heldNames).toEqual([
    { relPath: 'no\\tes.md', hazard: 'backslash', kind: 'document' },
  ]);

  await f.editInApp(storedDocumentPath('notes.md'), 'Notes edited in the app while held.\n');
  await writeFile(f.path('no\\tes.md.tmp'), 'Notes base.\n', { flush: true });
  await rename(f.path('no\\tes.md.tmp'), f.path('no\\tes.md'));
  const held = await f.sync.reconcile();
  expect(held.heldNames, JSON.stringify({ root: f.root })).toEqual([
    { relPath: 'no\\tes.md', hazard: 'backslash', kind: 'document' },
  ]);
  expect(held.held).toContain(notes);
  expect(await f.disk('notes.md')).toBeNull();
  expect(f.storage.docRegistry.idForPath(storedDocumentPath('notes.md'))).toBe(notes);
  expect(await f.isDeleted(notes)).toBe(false);
  await expect(f.sync.flushDocuments([notes])).rejects.toThrow('Local document notes.md is held');

  await rename(f.path('no\\tes.md'), f.path('notes.md'));
  const released = await f.sync.reconcile();
  expect(released.heldNames).toBeUndefined();
  expect(f.storage.docRegistry.idForPath(storedDocumentPath('notes.md'))).toBe(notes);
  expect(await f.disk('notes.md')).toBe('Notes edited in the app while held.\n');
  expect(await f.disk('no\\tes.md')).toBeNull();
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a stored page moved into a held folder that cannot be read in full stays held under its id, and the held-names log names the unreadable path',
  async () => {
    const info = vi.spyOn(getLogger('local-file-sync'), 'info');
    const warn = vi.spyOn(getLogger('local-file-sync'), 'warn');
    onTestFinished(() => {
      info.mockRestore();
      warn.mockRestore();
    });
    const outcomes = (): unknown[] =>
      [...info.mock.calls, ...warn.mock.calls].map(
        ([fields]) => (fields as { outcome?: unknown }).outcome,
      );
    const f = await fixture({ 'notes.md': 'Notes base.\n', 'b.md': 'B base.\n' });
    expect(await f.sync.reconcile()).toMatchObject({ conflicts: [], namespaceChanges: [] });
    expect(outcomes()).not.toContain('held-names');
    expect(outcomes()).not.toContain('held-names-released');
    const notes = f.id(storedDocumentPath('notes.md'));

    await mkdir(f.path('lock\\ed/inner'), { recursive: true });
    await rename(f.path('notes.md'), f.path('lock\\ed/inner/notes.md'));
    await chmod(f.path('lock\\ed/inner'), 0o000);
    try {
      const pass = await f.sync.reconcile();
      expect(pass.heldNames, JSON.stringify({ root: f.root })).toEqual([
        { relPath: 'lock\\ed', hazard: 'backslash', kind: 'folder' },
      ]);
      expect(pass.held).toContain(notes);
      expect(f.storage.docRegistry.idForPath(storedDocumentPath('notes.md'))).toBe(notes);
      expect(await f.isDeleted(notes)).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          outcome: 'held-names',
          heldUnreadable: [{ relPath: 'lock\\ed/inner', code: 'EACCES' }],
        }),
        expect.any(String),
      );
    } finally {
      await chmod(f.path('lock\\ed/inner'), 0o755);
    }
  },
);

test('a pass whose projection stops or is fenced partway logs no release for a page the projector still holds by name', async () => {
  const info = vi.spyOn(getLogger('local-file-sync'), 'info');
  onTestFinished(() => info.mockRestore());
  const f = await fixture({ 'b.md': 'B base.\n' }, undefined, 'windows');
  await f.seedExistingPage(storedDocumentPath('ideas/What?.md'), 'Typed in the app.\n');
  expect((await f.sync.reconcile()).heldNames).toEqual([
    { relPath: 'ideas/What?.md', hazard: 'reserved-character', kind: 'document' },
  ]);

  const drain = vi.spyOn(f.projector, 'drain');
  drain.mockResolvedValueOnce({ settled: 0, conflicts: [], stopped: true });
  expect((await f.sync.reconcile()).heldNames).toBeUndefined();
  drain.mockResolvedValueOnce({ settled: 0, conflicts: [], fenced: true });
  expect((await f.sync.reconcile()).heldNames).toBeUndefined();
  expect(
    info.mock.calls.map(([fields]) => (fields as { outcome?: unknown }).outcome),
  ).not.toContain('held-names-released');
});

test('a published page previously renamed to a name this computer cannot hold and deleted before the next pass leaves no file behind to come back', async () => {
  const f = await fixture({ 'What.md': 'What base.\n', 'b.md': 'B base.\n' }, undefined, 'windows');
  expect(await f.sync.reconcile()).toMatchObject({ conflicts: [], namespaceChanges: [] });
  const page = f.id(storedDocumentPath('What.md'));
  await f.seedExistingPage(storedDocumentPath('What?.md'), '', storedDocumentPath('What.md'));
  expect(
    await f.storage.docRegistry.delete({
      scope: 'doc',
      path: storedDocumentPath('What?.md'),
      attribution,
    }),
  ).toMatchObject({ ok: true });

  const pass = await f.sync.reconcile();
  expect(pass, JSON.stringify({ root: f.root })).toMatchObject({
    conflicts: [],
    projection: { conflicts: [] },
  });
  expect(pass.heldNames).toBeUndefined();
  expect(await f.disk('What.md')).toBeNull();
  expect(await f.isDeleted(page)).toBe(true);
  expect(await f.sync.reconcile()).toMatchObject({ accepted: 0, conflicts: [] });
  expect(f.storage.docRegistry.idForPath(storedDocumentPath('What.md'))).toBeUndefined();
  expect(f.storage.docRegistry.idForPath(storedDocumentPath('What?.md'))).toBeUndefined();
});

test('existing pages inside a folder whose name this computer cannot hold are held once, at the folder, and a flush names the folder', async () => {
  const f = await fixture({ 'b.md': 'B base.\n' }, undefined, 'windows');
  for (const path of [storedDocumentPath('dir./a.md'), storedDocumentPath('dir./b.md')])
    await f.seedExistingPage(path, `${path}\n`);
  await f.editInApp(storedDocumentPath('b.md'), 'B edited in the app.\n');

  const pass = await f.sync.reconcile();
  expect(pass.heldNames, JSON.stringify({ root: f.root })).toEqual([
    { relPath: 'dir.', hazard: 'trailing-dot-or-space', kind: 'folder' },
  ]);
  expect(await f.disk('b.md')).toBe('B edited in the app.\n');
  expect(lstatSync(f.path('dir.'), { throwIfNoEntry: false })).toBeUndefined();
  const created = f.storage.docRegistry.idForPath(storedDocumentPath('dir./a.md'));
  expect(created).toBeDefined();
  await expect(f.sync.flushDocuments([created ?? ''])).rejects.toThrow(
    'does not accept the name dir. on this computer (trailing-dot-or-space)',
  );
});

test('a page in a folder whose name a file holds on disk is held as not a folder while other pages reach disk, a settle names the file, and the page lands once the file is removed', async () => {
  const f = await fixture({ 'b.md': 'B base.\n' });
  await writeFile(f.path('sub'), 'A file.\n');
  await f.sync.reconcile();
  await f.insertDocWithoutFolders('sub/page');
  await f.editInApp(storedDocumentPath('b.md'), 'B edited in the app.\n');

  const pass = await f.sync.reconcile();
  expect(pass.heldNames).toEqual([{ relPath: 'sub', hazard: 'file-type', kind: 'folder' }]);
  expect({ b: await f.disk('b.md'), sub: await f.disk('sub') }).toEqual({
    b: 'B edited in the app.\n',
    sub: 'A file.\n',
  });
  await expect(f.sync.withFilesSettled(async () => 'ran')).rejects.toThrow(
    'Local files have unresolved changes (paths that are not the file or folder a page needs, held until each is renamed or removed: sub (not a folder))',
  );

  await rm(f.path('sub'));
  await f.sync.reconcile();
  expect(await f.disk('sub/page.md')).toBe('');
  await expect(f.sync.withFilesSettled(async () => 'ran')).resolves.toBe('ran');
});

test('a page held on a path that is not the folder it needs is logged as waiting on that path, with renaming or removing what is there as its release', async () => {
  const warn = vi.spyOn(getLogger('local-file-sync'), 'warn');
  onTestFinished(() => warn.mockRestore());
  const f = await fixture({ 'b.md': 'B base.\n' });
  await writeFile(f.path('sub'), 'A file.\n');
  await f.sync.reconcile();
  await f.insertDocWithoutFolders('sub/page');

  await f.sync.reconcile();
  expect(
    warn.mock.calls.filter(([fields]) => {
      const outcome = (fields as { outcome?: unknown }).outcome;
      return outcome === 'held-names' || outcome === 'held-page-paths';
    }),
  ).toEqual([
    [
      { outcome: 'held-page-paths', heldPathCount: 1, paths: ['sub'] },
      "A page's save is waiting on a path that is not the file or folder it needs; renaming or removing what is there releases the page",
    ],
  ]);
});

function heldLogLines(): () => unknown[] {
  const info = vi.spyOn(getLogger('local-file-sync'), 'info');
  const warn = vi.spyOn(getLogger('local-file-sync'), 'warn');
  onTestFinished(() => {
    info.mockRestore();
    warn.mockRestore();
  });
  return () => {
    const lines = [info, warn]
      .flatMap((spy) =>
        spy.mock.calls.map(([fields], index) => ({
          order: spy.mock.invocationCallOrder[index] ?? 0,
          outcome: (fields as { outcome?: unknown }).outcome,
        })),
      )
      .filter(({ outcome }) => typeof outcome === 'string' && outcome.startsWith('held-'))
      .sort((a, b) => a.order - b.order)
      .map(({ outcome }) => outcome);
    info.mockClear();
    warn.mockClear();
    return lines;
  };
}

test('a page that stops waiting on a path logs that path released and no release of names left out of the brain', async () => {
  const lines = heldLogLines();
  const f = await fixture({ 'b.md': 'B base.\n' });
  await writeFile(f.path('sub'), 'A file.\n');
  await f.sync.reconcile();
  await f.insertDocWithoutFolders('sub/page');
  await f.sync.reconcile();
  expect(lines()).toEqual(['held-page-paths']);

  await rm(f.path('sub'));
  expect((await f.sync.reconcile()).heldNames).toBeUndefined();
  expect(await f.disk('sub/page.md')).toBe('');
  expect(lines()).toEqual(['held-page-paths-released']);
});

test('a hard link held out of the brain that is removed logs its release while a page still waits on a path, and the wait is not logged again', async () => {
  const lines = heldLogLines();
  const f = await fixture({ 'b.md': 'B base.\n' });
  await writeFile(f.path('sub'), 'A file.\n');
  await f.sync.reconcile();
  await link(f.path('b.md'), f.path('x.md'));
  await f.insertDocWithoutFolders('sub/page');
  expect((await f.sync.reconcile()).heldNames).toEqual([
    { relPath: 'b.md', hazard: 'hard-link', kind: 'document' },
    { relPath: 'sub', hazard: 'file-type', kind: 'folder' },
    { relPath: 'x.md', hazard: 'hard-link', kind: 'document' },
  ]);
  expect(lines()).toEqual(['held-names', 'held-page-paths']);

  await rm(f.path('x.md'));
  expect((await f.sync.reconcile()).heldNames).toEqual([
    { relPath: 'sub', hazard: 'file-type', kind: 'folder' },
  ]);
  expect(lines()).toEqual(['held-names-released']);
});

const INSIDE = '# Inside\n';
const EDITED = `${INSIDE}\nAgent text.\n`;
const AGENT_WRITE = { intake: false, budgetMs: 5_000 } as const;

async function pageInAFolderMovedAsideAndReplaced(heldPublications = new Set<string>()) {
  const f = await fixture({ 'sub/inside.md': INSIDE }, undefined, undefined, (relPath) =>
    heldPublications.has(relPath),
  );
  await f.sync.reconcile();
  await mkdir(f.path('sub-copy'));
  await writeFile(f.path('sub-copy/inside.md'), INSIDE);
  await rename(f.path('sub'), f.path('sub-old'));
  await rename(f.path('sub-copy'), f.path('sub'));
  const pass = await f.sync.reconcile();
  expect(pass.projection.heldFolders?.map(({ relPath }) => relPath)).toEqual(['sub']);
  await f.editInApp(storedDocumentPath('sub/inside.md'), EDITED);
  expect(
    await f.sync.settleAfterAgentWrite(storedDocumentPath('sub/inside.md'), AGENT_WRITE),
  ).toMatchObject({
    saved: false,
    reason: 'path-held',
    hazard: 'folder-moved-aside',
    heldPath: 'sub',
    heldKind: 'folders',
  });
  return f;
}

test.each([
  {
    release: 'removing sub-old',
    act: (f: Awaited<ReturnType<typeof fixture>>) => rm(f.path('sub-old'), { recursive: true }),
  },
  {
    release: 'moving sub-old out of the project',
    act: (f: Awaited<ReturnType<typeof fixture>>) =>
      rename(f.path('sub-old'), join(f.root, 'sub-old')),
  },
  {
    release: 'recreating sub-old as an empty folder',
    act: async (f: Awaited<ReturnType<typeof fixture>>) => {
      await rm(f.path('sub-old'), { recursive: true });
      await mkdir(f.path('sub-old'));
    },
  },
])(
  'an agent write made after $release and before the next full pass waits for that pass instead of naming a folder moved aside, and the pass saves it',
  async ({ act }) => {
    const f = await pageInAFolderMovedAsideAndReplaced();
    await act(f);

    expect(
      await f.sync.settleAfterAgentWrite(storedDocumentPath('sub/inside.md'), AGENT_WRITE),
    ).toEqual({
      saved: false,
      reason: 'held',
    });
    expect((await f.sync.reconcile()).projection.heldFolders).toBeUndefined();
    expect(await f.disk('sub/inside.md')).toBe(EDITED);
  },
);

test('an agent write made after removing the folder that replaced a folder moved aside, before its save reaches the file or the next full pass runs, does not name the folder moved aside', async () => {
  const heldPublications = new Set<string>();
  const f = await pageInAFolderMovedAsideAndReplaced(heldPublications);
  heldPublications.add('sub/inside.md');
  await rm(f.path('sub'), { recursive: true });

  expect(
    await f.sync.settleAfterAgentWrite(storedDocumentPath('sub/inside.md'), AGENT_WRITE),
  ).toEqual({
    saved: false,
    reason: 'held',
  });
});
