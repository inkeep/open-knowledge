import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { generateResourceId, parseResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ARCHIVE_OFF } from './archive/archive-mode.ts';
import { parseBrainId } from './brain-id.ts';
import { type BrainStorageBundle, createBrainStorageProviders } from './brain-storage.ts';
import { createCommentsService } from './comments-service.ts';
import { applyLocalBrainMigrations } from './db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './db/open.ts';
import { SOCKET_EDITOR_CONTEXT } from './persistence/socket-context.test-helper.ts';
import { appendAssetVersion } from './registry/catalog/asset-versions.ts';

type Persistence = BrainStorageBundle['collaborationPersistence'];
type LoadPayload = Parameters<NonNullable<Persistence['extension']['onLoadDocument']>>[0];
type SyncPayload = Parameters<NonNullable<Persistence['extension']['beforeSync']>>[0];

const YJS_UPDATE = 2;
const opened: Array<{
  db: NodeBrainDb;
  storage: BrainStorageBundle;
  release: () => Promise<void>;
}> = [];
const documents: Y.Doc[] = [];

afterEach(async () => {
  for (const document of documents.splice(0)) document.destroy();
  for (const { db, storage, release } of opened.splice(0)) {
    await storage.collaborationPersistence.drain?.(5000);
    await release();
    db.close();
  }
});

async function openPrefixedBrain() {
  const db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  const brainId = parseBrainId(generateResourceId('brain'));
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: crypto.randomUUID(),
    headMirrorTrailingMs: 1,
  });
  const lease = await storage.lease.acquire();
  opened.push({ db, storage, release: () => lease.release() });
  return { db, storage, projectId: brainId };
}

async function load(persistence: Persistence, name: string): Promise<Y.Doc> {
  const document = new Y.Doc();
  documents.push(document);
  await persistence.extension.onLoadDocument?.({
    document,
    documentName: name,
  } as unknown as LoadPayload);
  return document;
}

function kindOf(id: string | undefined) {
  return id === undefined ? undefined : parseResourceId(id);
}

test('a brn_ brain mints prefixed rows and its documents load, edit and reload under their doc_ id', async () => {
  const { db, storage, projectId: brainId } = await openPrefixedBrain();
  expect(kindOf(brainId)).toBe('brain');

  const created = await storage.docRegistry.create(storedDocumentPath('notes/plan.md'));
  if (!created.ok) throw new Error('could not create notes/plan');
  const docId = storage.docRegistry.idForPath(storedDocumentPath('notes/plan.md'));
  expect(kindOf(docId)).toBe('document');

  const persistence = storage.collaborationPersistence;
  const resident = await load(persistence, 'notes/plan.md');
  expect(resident.getMap('lifecycle').get(LINEAGE_DOC_ID_KEY)).toBe(docId);

  const typist = new Y.Doc();
  documents.push(typist);
  Y.applyUpdate(typist, Y.encodeStateAsUpdate(resident));
  typist.getText('source').insert(0, 'launch date');
  await persistence.extension.beforeSync?.({
    type: YJS_UPDATE,
    payload: Y.encodeStateAsUpdate(typist, Y.encodeStateVector(resident)),
    documentName: 'notes/plan.md',
    document: resident,
    context: SOCKET_EDITOR_CONTEXT,
    connection: { readOnly: false },
  } as unknown as SyncPayload);
  await persistence.drain?.(5000);

  const reloaded = await load(persistence, 'notes/plan.md');
  expect(reloaded.getText('source').toString()).toBe('launch date');
  expect(reloaded.getMap('lifecycle').get(LINEAGE_DOC_ID_KEY)).toBe(docId);

  const appended = await db.query<{ doc_id: string }>('SELECT doc_id FROM doc_updates');
  expect(appended.rows.map((row) => row.doc_id)).toContain(docId);
  const folders = await db.query<{ folder_id: string; brain_id: string }>(
    'SELECT folder_id, brain_id FROM folders',
  );
  expect(folders.rows.map((row) => [kindOf(row.folder_id), row.brain_id])).toEqual([
    ['folder', brainId],
  ]);

  const renamed = await storage.docRegistry.rename({
    scope: 'doc',
    from: storedDocumentPath('notes/plan.md'),
    to: storedDocumentPath('notes/roadmap.md'),
    attribution: { actor: 'agent-test', session: 'session-test', summary: undefined },
  });
  if (!renamed.ok) throw new Error('could not rename notes/plan');
  const events = await db.query<{ event_id: string; doc_id: string }>(
    "SELECT event_id, doc_id FROM catalog_events WHERE op = 'rename'",
  );
  expect(events.rows.map((row) => [kindOf(row.event_id), row.doc_id])).toEqual([
    ['catalogEvent', docId],
  ]);
});

test('a new file, its folder and its first version get ast_, fld_ and aver_ ids', async () => {
  const { db, storage } = await openPrefixedBrain();
  const created = await storage.docRegistry.createAsset({
    folder: 'media',
    filename: 'logo',
    ext: 'png',
    sha256: 'aa'.repeat(32),
    byteLength: 3,
    contentType: 'image/png',
    uploadedBy: 'member-1',
    uploadedVia: 'prefixed-test',
    now: new Date(10),
  });
  if (!created.ok) throw new Error('could not create media/logo.png');
  expect(kindOf(created.record.assetId)).toBe('asset');

  const appended = await db.transaction((tx) =>
    appendAssetVersion(tx, {
      assetId: created.record.assetId,
      sha256: 'aa'.repeat(32),
      digestKind: 'sha256',
      partSize: null,
      storedKey: `assets/sha256-${'aa'.repeat(32)}.png`,
      ext: 'png',
      contentType: 'image/png',
      byteLength: 3,
      name: 'logo.png',
      executable: false,
      scanVerdict: 'not-scanned',
      source: 'upload',
      session: 'session-1',
      writer: undefined,
      createdAt: 100,
    }),
  );
  expect(kindOf(appended.versionId)).toBe('assetVersion');
  const folders = await db.query<{ folder_id: string }>('SELECT folder_id FROM folders');
  expect(folders.rows.map((row) => kindOf(row.folder_id))).toEqual(['folder']);
});

test('a new comment thread and its first message get thr_ and cmt_ ids', async () => {
  const { db, storage, projectId: brainId } = await openPrefixedBrain();
  const doc = await storage.docRegistry.create(storedDocumentPath('notes.md'));
  if (!doc.ok) throw new Error('could not create notes');
  await db.query('INSERT INTO principals(principal_id, source) VALUES(?, ?)', ['member-1', 'test']);
  const store = createCommentsService({ db, workspaceId: brainId });

  const created = await store.create('member-1', {
    documentId: doc.id,
    target: { kind: 'document' },
    visibility: 'shared',
    body: 'Is this the launch date?',
  });
  if (!created.ok) throw new Error(created.reason);

  expect(kindOf(created.thread.id)).toBe('commentThread');
  expect(created.thread.messages.map((message) => kindOf(message.id))).toEqual(['commentMessage']);
});
