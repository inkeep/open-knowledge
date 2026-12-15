import { randomUUID } from 'node:crypto';
import { lstatSync, utimesSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { CustodyStore, daemonFsAdapter } from '@inkeep/openknowledge-daemon';
import { publishFile, syncFileAndParents } from '@inkeep/openknowledge-native-config';
import { stageFileContent } from '@inkeep/openknowledge-server';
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
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { publicationArtifactPrefix } from '../../daemon/src/publication-artifact.test-helper.ts';
import { LocalFileSync } from './file-sync.ts';
import { LocalBrainImport } from './import.ts';
import { identifyRoot } from './inventory.ts';
import { LocalProjector, type ProjectionPass } from './projector.ts';

const baseA = '# Topic A\n\nThe base paragraph.\n';
const canonicalA = '# Topic A\n\nThe canonical paragraph.\n';
const outsideA = '# Topic A\n\nThe outside paragraph.\n';
const keptBothA = '# Topic A\n\nThe canonical paragraph.\n\nThe outside paragraph.\n';
const revisedA = '# Topic A\n\nA later revision.\n';
const baseB = '# Topic B\n\nHealthy base.\n';
const canonicalB = '# Topic B\n\nHealthy queued revision.\n';
const revisedB = '# Topic B\n\nA later revision.\n';
const outsideB = '# Topic B\n\nAn outside paragraph.\n';

function refuseSymlink(path: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('Fixture writes refuse symlinks');
  }
}

async function fixture(
  outsideSave:
    | 'before-intake'
    | 'before-projection'
    | 'before-every-projection'
    | 'during-replace'
    | 'marked-after-replace'
    | 'reverted-after-replace'
    | 'reverted-after-publish'
    | 'marked-on-republish',
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-filesync-isolation-')));
  const resources: {
    db?: NodeProjectDb;
    importer?: LocalBrainImport;
    storage?: ProjectStorageBundle;
    lease?: Awaited<ReturnType<ProjectStorageBundle['lease']['acquire']>>;
    sync?: LocalFileSync;
  } = {};
  onTestFinished(async () => {
    try {
      await resources.sync?.close();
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
  const databasePath = join(root, 'project.sqlite');
  refuseSymlink(databasePath);
  const db = openNodeSqliteDb(databasePath);
  resources.db = db;
  await applyLocalProjectMigrations(db);
  const brainId = randomUUID();
  const bindingId = randomUUID();
  const generation = randomUUID();
  for (const [name, content] of [
    ['a.md', baseA],
    ['b.md', baseB],
  ] as const) {
    const path = join(folder, name);
    refuseSymlink(path);
    await writeFile(path, content, { flag: 'wx', flush: true });
  }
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
  const a = rows.find((row) => row.name === 'a.md');
  const b = rows.find((row) => row.name === 'b.md');
  if (!a || !b) throw new Error('Missing imported fixture documents');
  const updates = [
    { row: a, content: canonicalA, bytes: stageFileContent(a.update_bytes, canonicalA) },
    { row: b, content: canonicalB, bytes: stageFileContent(b.update_bytes, canonicalB) },
  ];
  await storage.transactCanonical((tx) => {
    for (const { row, bytes } of updates) {
      appendLogUpdate(tx, {
        docId: parseDocId(row.doc_id),
        epoch: row.current_epoch,
        bytes,
        principal: 'user',
        session: 'editor',
        brainId,
        actorTimestamp: Date.now(),
      });
    }
  });
  const tickets = await LocalProjectionJournal.pending(db, bindingId);
  expect(new Set(tickets.map((ticket) => ticket.docId))).toEqual(new Set([a.doc_id, b.doc_id]));
  for (const { row, content } of updates) {
    const ticket = tickets.find((entry) => entry.docId === row.doc_id);
    if (!ticket) throw new Error('Missing queued fixture revision');
    expect(Buffer.from(await LocalProjectionJournal.readBytes(db, ticket)).toString('utf8')).toBe(
      content,
    );
  }
  let outsideSaves = 0;
  const saveOutsideA = async (): Promise<void> => {
    const path = join(folder, 'a.md');
    refuseSymlink(path);
    outsideSaves++;
    const content =
      outsideSaves === 1 ? outsideA : outsideA.replace('outside', `outside ${outsideSaves}`);
    await writeFile(path, content, { flush: true });
    expect(await readFile(path, 'utf8')).toBe(content);
  };
  if (outsideSave === 'before-intake') await saveOutsideA();
  let pendingOutsideSave =
    outsideSave === 'before-projection' || outsideSave === 'before-every-projection';
  let pendingReplaceSave = outsideSave === 'during-replace';
  let pendingAfterReplace =
    outsideSave === 'marked-after-replace' || outsideSave === 'reverted-after-replace';
  let pendingAfterPublish = outsideSave === 'reverted-after-publish';
  let pendingRepublishMark = false;
  const touchedAt = Math.floor(Date.now() / 1000) + 60;
  const projector = new LocalProjector({
    db,
    folder,
    bindingId,
    transactCanonical: storage.transactCanonical,
    ...(outsideSave === 'during-replace'
      ? {
          fsAdapter: {
            ...daemonFsAdapter,
            rename: async (from: string, to: string) => {
              if (pendingReplaceSave && from === join(folder, 'a.md')) {
                pendingReplaceSave = false;
                await saveOutsideA();
              }
              await rename(from, to);
            },
          },
        }
      : pendingAfterReplace
        ? {
            fsAdapter: {
              ...daemonFsAdapter,
              sync: async (path: string) => {
                if (pendingAfterReplace && path === join(folder, 'a.md')) {
                  pendingAfterReplace = false;
                  if (outsideSave === 'reverted-after-replace')
                    await writeFile(path, baseA, { flush: true });
                  else await utimes(path, touchedAt, touchedAt);
                }
                syncFileAndParents(path);
              },
            },
          }
        : pendingAfterPublish
          ? {
              fsAdapter: {
                ...daemonFsAdapter,
                publish: async (from: string, to: string) => {
                  publishFile(from, to, false);
                  if (pendingAfterPublish && to === join(folder, 'a.md')) {
                    pendingAfterPublish = false;
                    await writeFile(to, baseA, { flush: true });
                  }
                },
              },
            }
          : outsideSave === 'marked-on-republish'
            ? {
                keepsBaseline: (relPath: string) => {
                  if (pendingRepublishMark && relPath === 'b.md') {
                    pendingRepublishMark = false;
                    utimesSync(join(folder, 'b.md'), touchedAt, touchedAt);
                  }
                  return false;
                },
              }
            : {}),
  });
  const projectionPasses: ProjectionPass[] = [];
  const drainScopes: string[] = [];
  const hooks: { beforeDrain?: (scope: string) => Promise<void> } = {};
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
      drain: async (options) => {
        const scope = options?.scope ?? 'folder';
        drainScopes.push(scope);
        if (pendingOutsideSave) {
          pendingOutsideSave = outsideSave === 'before-every-projection';
          await saveOutsideA();
        }
        await hooks.beforeDrain?.(scope);
        const pass = await projector.drain(options);
        projectionPasses.push(pass);
        return pass;
      },
    },
    publishResident: async () => undefined,
  });
  resources.sync = sync;
  const updateB = updates.find((entry) => entry.row.doc_id === b.doc_id);
  if (!updateB) throw new Error('Missing canonical fixture update');
  const latest = new Map(updates.map(({ row, bytes }) => [row.doc_id, bytes]));
  const workspaceId = `${bindingId}:${generation}:1`;
  return {
    root,
    sync,
    a: a.doc_id,
    b: b.doc_id,
    projectionPasses,
    drainScopes,
    hooks,
    edit: async (docId: string, content: string): Promise<void> => {
      const row = rows.find((entry) => entry.doc_id === docId);
      const previous = latest.get(docId);
      if (!row || !previous) throw new Error('Missing fixture document');
      const bytes = stageFileContent(previous, content);
      latest.set(docId, bytes);
      await storage.transactCanonical((tx) =>
        appendLogUpdate(tx, {
          docId: parseDocId(docId),
          epoch: row.current_epoch,
          bytes,
          principal: 'user',
          session: 'editor',
          brainId,
          actorTimestamp: Date.now(),
        }),
      );
    },
    saveOutside: async (name: string, content: string): Promise<void> => {
      const path = join(folder, `${name}.md`);
      refuseSymlink(path);
      await writeFile(path, content, { flush: true });
    },
    recordConflict: (docId: string, raised?: { readonly reason: string; readonly seq: number }) =>
      storage.transactCanonical((tx) =>
        CustodyStore.fromTransaction(tx).recordConflict(
          { workspaceId, docId },
          {
            reason: raised?.reason ?? 'disk-changed-before-publication',
            base: baseB,
            ours: outsideB,
            theirs: canonicalB,
          },
          raised?.seq,
        ),
      ),
    publication: (docId: string) =>
      storage.transactCanonical((tx) =>
        CustodyStore.fromTransaction(tx).readPublication({ workspaceId, docId }),
      ),
    expectedVectorB: Y.encodeStateVectorFromUpdate(updateB.bytes),
    openConflicts: async (docId: string) =>
      (
        await db.query<{ reason: string }>(
          'SELECT reason FROM conflict_record WHERE workspace_id = ? AND doc_id = ? AND resolved_at IS NULL',
          [workspaceId, docId],
        )
      ).rows.map(({ reason }) => reason),
    rename: (docId: string, name: string) =>
      db.query('UPDATE docs SET name = ? WHERE doc_id = ?', [name, docId]),
    status: (id: string) => LocalProjectionJournal.status(db, bindingId, id),
    disk: (name: string) => readFile(join(folder, `${name}.md`), 'utf8'),
    pages: async () => (await readdir(folder)).filter((name) => name.endsWith('.md')).sort(),
    asides: async (name: string) => {
      const prefixes = (['capture', 'aside'] as const).map((source) =>
        publicationArtifactPrefix(`${name}.md`, source),
      );
      const asides = (await readdir(folder)).filter((entry) =>
        prefixes.some((prefix) => entry.startsWith(prefix)),
      );
      return Promise.all(asides.map((entry) => readFile(join(folder, entry), 'utf8')));
    },
    touchedAt,
    markOnRepublish: () => {
      pendingRepublishMark = true;
    },
    touchedSeconds: async (name: string) =>
      Math.round((await stat(join(folder, `${name}.md`))).mtimeMs / 1000),
  };
}

test('an overlapping outside save keeps both versions and projects beside a healthy document', async () => {
  const f = await fixture('before-intake');
  const pass = await f.sync.reconcile();
  expect(pass.conflicts).toEqual([]);
  expect(
    {
      a: { disk: await f.disk('a'), status: (await f.status(f.a)).state },
      b: { disk: await f.disk('b'), status: (await f.status(f.b)).state },
    },
    JSON.stringify({ root: f.root, pass, projectionPasses: f.projectionPasses }),
  ).toEqual({
    a: { disk: keptBothA, status: 'settled' },
    b: { disk: canonicalB, status: 'settled' },
  });
});

test('a document held at publication does not block another, and settles with both versions on the next pass', async () => {
  const f = await fixture('before-projection');
  const outcome = await f.sync.flushDocuments([f.b]).then(
    () => ({ kind: 'flushed' }),
    (error: unknown) => ({ kind: 'refused', message: String(error) }),
  );
  expect(f.projectionPasses[0]).toEqual({ settled: 1, conflicts: [f.a] });
  expect((await f.status(f.a)).state).toBe('conflict');
  expect((await f.status(f.b)).state).toBe('settled');
  expect(await f.disk('b')).toBe(canonicalB);
  expect(outcome, JSON.stringify({ root: f.root, projectionPasses: f.projectionPasses })).toEqual({
    kind: 'flushed',
  });
  await f.sync.flushDocuments([f.a]);
  expect((await f.status(f.a)).state).toBe('settled');
  expect(await f.disk('a')).toBe(keptBothA);
});

test('flushing a document that is still held at publication is refused', async () => {
  const f = await fixture('before-every-projection');
  await f.sync.flushDocuments([f.b]);
  const refusal = await f.sync.flushDocuments([f.a]).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(Error);
  expect((refusal as Error).message).toMatch(/^Local document a\.md is held \(conflicting docs: /);
  expect((await f.status(f.b)).state).toBe('settled');
});

test('restoring disk acknowledgements emits only settled healthy documents beside a conflict', async () => {
  const f = await fixture('before-projection');
  const acknowledgements: { name: DocumentPath; stateVector: Uint8Array }[] = [];
  await f.sync.restoreDiskAcks((name, stateVector) => {
    acknowledgements.push({ name, stateVector });
  });
  expect(f.projectionPasses[0]).toEqual({ settled: 1, conflicts: [f.a] });
  expect((await f.status(f.a)).state).toBe('conflict');
  expect((await f.status(f.b)).state).toBe('settled');
  expect(await f.disk('b')).toBe(canonicalB);
  expect(
    acknowledgements,
    JSON.stringify({ root: f.root, projectionPasses: f.projectionPasses }),
  ).toEqual([{ name: 'b.md', stateVector: f.expectedVectorB }]);
});

test('a commit on another page is projected without a full pass while a page stays held at publication, and the held page keeps its outside save', async () => {
  const f = await fixture('during-replace');
  const first = await f.sync.reconcile();
  expect(first.projection.conflicts).toEqual([f.a]);
  expect(await f.publication(f.a)).toMatchObject({ phase: 'held' });
  await f.edit(f.b, revisedB);
  const drainsBefore = f.drainScopes.length;

  const pass = await f.sync.project();

  expect(
    {
      drains: f.drainScopes.slice(drainsBefore),
      conflicts: pass.projection.conflicts,
      a: { disk: await f.disk('a'), status: (await f.status(f.a)).state },
      b: { disk: await f.disk('b'), status: (await f.status(f.b)).state },
    },
    JSON.stringify({ root: f.root, projectionPasses: f.projectionPasses }),
  ).toEqual({
    drains: ['commits'],
    conflicts: [f.a],
    a: { disk: outsideA, status: 'conflict' },
    b: { disk: revisedB, status: 'settled' },
  });
  expect(await f.publication(f.a)).toMatchObject({ phase: 'held' });
});

test('an outside save to another page that no folder event has reported still runs the full pass while a page stays held at publication', async () => {
  const f = await fixture('during-replace');
  await f.sync.reconcile();
  expect(await f.publication(f.a)).toMatchObject({ phase: 'held' });
  await f.saveOutside('b', outsideB);
  await f.edit(f.b, revisedB);
  const drainsBefore = f.drainScopes.length;

  await f.sync.project();

  expect(f.drainScopes.slice(drainsBefore)).toEqual(['folder']);
  expect(await f.disk('b')).toContain('An outside paragraph.');
});

test('a commit projection that meets a new conflict runs the full pass while a page stays held at publication', async () => {
  const f = await fixture('during-replace');
  await f.sync.reconcile();
  expect(await f.publication(f.a)).toMatchObject({ phase: 'held' });
  await f.edit(f.b, revisedB);
  f.hooks.beforeDrain = async (scope) => {
    if (scope === 'commits') await f.saveOutside('b', outsideB);
  };
  const drainsBefore = f.drainScopes.length;

  await f.sync.project();

  expect(f.drainScopes.slice(drainsBefore)).toEqual(['commits', 'folder']);
  expect(await f.disk('b')).toContain('An outside paragraph.');
});

test('a conflict that no held publication keeps still runs the full pass for a commit on another page', async () => {
  const f = await fixture('before-intake');
  await f.sync.reconcile();
  await f.recordConflict(f.b);
  await f.edit(f.b, revisedB);
  const held = await f.sync.reconcile();
  expect(held.projection.conflicts).toEqual([f.b]);
  expect(await f.publication(f.b)).toBeNull();
  await f.edit(f.a, revisedA);
  const drainsBefore = f.drainScopes.length;

  await f.sync.project();

  expect(f.drainScopes.slice(drainsBefore)).toEqual(['folder']);
});

test('a page whose file is marked right after OpenKnowledge writes it settles without a hold', async () => {
  const f = await fixture('marked-after-replace');

  const pass = await f.sync.reconcile();

  expect(
    {
      touched: await f.touchedSeconds('a'),
      conflicts: pass.projection.conflicts,
      open: await f.openConflicts(f.a),
      status: (await f.status(f.a)).state,
      disk: await f.disk('a'),
    },
    JSON.stringify({ root: f.root, projectionPasses: f.projectionPasses }),
  ).toEqual({
    touched: f.touchedAt,
    conflicts: [],
    open: [],
    status: 'settled',
    disk: canonicalA,
  });
});

test('a page whose file is marked while OpenKnowledge finds it already holds the page text settles without a hold', async () => {
  const f = await fixture('marked-on-republish');
  await f.sync.reconcile();
  await f.saveOutside('b', outsideB);
  f.markOnRepublish();

  const pass = await f.sync.reconcile();

  expect(
    {
      touched: await f.touchedSeconds('b'),
      conflicts: pass.projection.conflicts,
      open: await f.openConflicts(f.b),
      status: (await f.status(f.b)).state,
      disk: await f.disk('b'),
    },
    JSON.stringify({ root: f.root, projectionPasses: f.projectionPasses }),
  ).toEqual({
    touched: f.touchedAt,
    conflicts: [],
    open: [],
    status: 'settled',
    disk: outsideB,
  });
});

test('a page an earlier build left held at its own file takes app edits again once its file holds the saved text', async () => {
  const f = await fixture('before-intake');
  await f.sync.reconcile();
  await f.edit(f.b, revisedB);
  const { revision } = await f.status(f.b);
  if (revision === null) throw new Error('Missing queued revision');
  await f.recordConflict(f.b, { reason: 'changed-during-publication', seq: revision.operationId });
  expect(await f.disk('b')).toBe(canonicalB);

  await f.sync.reconcile();

  expect(
    {
      open: await f.openConflicts(f.b),
      status: (await f.status(f.b)).state,
      disk: await f.disk('b'),
    },
    JSON.stringify({ root: f.root, projectionPasses: f.projectionPasses }),
  ).toEqual({ open: [], status: 'settled', disk: revisedB });
});

test('a page an earlier build left held at its own file and then renamed takes app edits again at its new name', async () => {
  const f = await fixture('before-intake');
  await f.sync.reconcile();
  await f.edit(f.b, revisedB);
  const { revision } = await f.status(f.b);
  if (revision === null) throw new Error('Missing queued revision');
  await f.recordConflict(f.b, { reason: 'changed-during-publication', seq: revision.operationId });
  await f.rename(f.b, 'renamed.md');
  expect(await f.disk('b')).toBe(canonicalB);

  await f.sync.reconcile();

  expect(
    {
      open: await f.openConflicts(f.b),
      status: (await f.status(f.b)).state,
      pages: await f.pages(),
      disk: await f.disk('renamed').catch(() => null),
    },
    JSON.stringify({ root: f.root, projectionPasses: f.projectionPasses }),
  ).toEqual({ open: [], status: 'settled', pages: ['a.md', 'renamed.md'], disk: revisedB });
});

test('a page whose file goes back to its earlier text while OpenKnowledge records its write takes app edits again on the next pass', async () => {
  const f = await fixture('reverted-after-replace');
  const collided = await f.sync.reconcile();
  expect(
    {
      conflicts: collided.projection.conflicts,
      open: await f.openConflicts(f.a),
      staged: (await f.publication(f.a)) !== null,
      disk: await f.disk('a'),
    },
    JSON.stringify({ root: f.root, projectionPasses: f.projectionPasses }),
  ).toEqual({
    conflicts: [f.a],
    open: ['changed-during-publication'],
    staged: true,
    disk: baseA,
  });

  const released = await f.sync.reconcile();

  expect(
    {
      conflicts: released.projection.conflicts,
      open: await f.openConflicts(f.a),
      publication: await f.publication(f.a),
      status: (await f.status(f.a)).state,
      disk: await f.disk('a'),
    },
    JSON.stringify({ root: f.root, projectionPasses: f.projectionPasses }),
  ).toEqual({
    conflicts: [],
    open: [],
    publication: null,
    status: 'settled',
    disk: canonicalA,
  });
  await f.edit(f.a, revisedA);
  await f.sync.reconcile();
  expect(await f.disk('a')).toBe(revisedA);
});

test('a page held by an outside save that lands while OpenKnowledge sets the old file aside takes app edits again once its file goes back to the earlier text', async () => {
  const f = await fixture('during-replace');
  await f.sync.reconcile();
  expect({
    open: await f.openConflicts(f.a),
    staged: (await f.publication(f.a)) !== null,
    disk: await f.disk('a'),
  }).toEqual({ open: ['unaccounted-file'], staged: true, disk: outsideA });
  await f.saveOutside('a', baseA);

  const released = await f.sync.reconcile();

  expect(
    {
      conflicts: released.projection.conflicts,
      open: await f.openConflicts(f.a),
      publication: await f.publication(f.a),
      status: (await f.status(f.a)).state,
      disk: await f.disk('a'),
    },
    JSON.stringify({ root: f.root, projectionPasses: f.projectionPasses }),
  ).toEqual({
    conflicts: [],
    open: [],
    publication: null,
    status: 'settled',
    disk: canonicalA,
  });
  await f.edit(f.a, revisedA);
  await f.sync.reconcile();
  expect(await f.disk('a')).toBe(revisedA);
});

test('a page whose file goes back to its earlier text just after OpenKnowledge writes it, before the set-aside copy is removed, takes app edits again on the next pass', async () => {
  const f = await fixture('reverted-after-publish');
  const collided = await f.sync.reconcile();
  expect(
    {
      conflicts: collided.projection.conflicts,
      open: await f.openConflicts(f.a),
      publication: await f.publication(f.a),
      asides: await f.asides('a'),
      disk: await f.disk('a'),
    },
    JSON.stringify({ root: f.root, projectionPasses: f.projectionPasses }),
  ).toMatchObject({
    conflicts: [f.a],
    open: ['destination-recreated'],
    publication: { phase: 'held', holdReason: 'destination-recreated', publicationSucceeded: true },
    asides: [baseA],
    disk: baseA,
  });

  const released = await f.sync.reconcile();

  expect(
    {
      conflicts: released.projection.conflicts,
      open: await f.openConflicts(f.a),
      publication: await f.publication(f.a),
      asides: await f.asides('a'),
      status: (await f.status(f.a)).state,
      disk: await f.disk('a'),
    },
    JSON.stringify({ root: f.root, projectionPasses: f.projectionPasses }),
  ).toEqual({
    conflicts: [],
    open: [],
    publication: null,
    asides: [],
    status: 'settled',
    disk: canonicalA,
  });
  await f.edit(f.a, revisedA);
  await f.sync.reconcile();
  expect(await f.disk('a')).toBe(revisedA);
});
