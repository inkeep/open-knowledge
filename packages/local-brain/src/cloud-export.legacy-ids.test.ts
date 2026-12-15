import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseResourceId, resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { commentThreadMarkKey } from '@inkeep/openknowledge-server/comments-api';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import {
  createBrainStorageProviders as createProjectStorageProviders,
  type BrainStorageBundle as ProjectStorageBundle,
} from '@inkeep/openknowledge-sqlite-storage';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import {
  applyBrainImportBatch as applyProjectImportBatch,
  computeBrainImportReceipt as computeProjectImportReceipt,
  decodeImportValue,
  diffBrainImportReceipts as diffProjectImportReceipts,
  normalizeOwnerLocalIds,
  type BrainImportBatch as ProjectImportBatch,
  type BrainImportManifest as ProjectImportManifest,
  sealBrainImport as sealProjectImport,
} from '@inkeep/openknowledge-sqlite-storage/brain-import';
import { computeExpectedImportReceipt } from '@inkeep/openknowledge-sqlite-storage/brain-import/expected-receipt';
import { ImportBatchCodec } from '@inkeep/openknowledge-sqlite-storage/brain-import/records';
import { createCommentsService } from '@inkeep/openknowledge-sqlite-storage/comments-service';
import { applyLocalBrainMigrations as applyLocalProjectMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import {
  type NodeBrainDb as NodeProjectDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/db/open';
import { ROOT_PARENT_SENTINEL } from '@inkeep/openknowledge-sqlite-storage/db/schema';
import { PAYLOAD_CHUNK_BYTES } from '@inkeep/openknowledge-sqlite-storage/db/storage-limits';
import { LOCAL_HISTORY_LINEAGE } from '@inkeep/openknowledge-sqlite-storage/history/lineage-policy';
import { replayDocStateInTransaction } from '@inkeep/openknowledge-sqlite-storage/persistence/replay';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { type CloudExportSeed, exportLocalBrainForCloud } from './cloud-export.ts';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';
import { brainDatabasePath } from './state-root.ts';

const minting = vi.hoisted(() => ({ value: 'legacy' as 'legacy' | 'prefixed' }));

vi.mock('../../core/src/resource-id-minting.ts', () => ({
  get RESOURCE_ID_MINTING() {
    return minting.value;
  },
}));

const OWNER = 'local-11111111-1111-4111-8111-111111111111';
const OWNER_SUBJECT = 'CloudOwner000000000000000000AbCd';
const ANCHOR = 'launch date';
const YJS_UPDATE = 2;

type Persistence = ProjectStorageBundle['collaborationPersistence'];
type LoadPayload = Parameters<NonNullable<Persistence['extension']['onLoadDocument']>>[0];
type SyncPayload = Parameters<NonNullable<Persistence['extension']['beforeSync']>>[0];

const ID_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  folders: ['folder_id', 'parent_folder_id', 'brain_id'],
  directory_revisions: ['parent_folder_key'],
  docs: ['doc_id', 'parent_folder_id', 'brain_id'],
  symlinks: ['symlink_id', 'parent_folder_id', 'brain_id'],
  catalog_events: ['event_id', 'doc_id', 'folder_id', 'symlink_id', 'brain_id'],
  doc_updates: ['doc_id', 'brain_id'],
  doc_update_chunks: ['doc_id'],
  comment_threads: ['thread_id', 'doc_id'],
  comment_messages: ['message_id', 'thread_id'],
  skill_imports: ['brain_id'],
  skill_baselines: ['capture_id', 'brain_id'],
  skill_baseline_chunks: ['capture_id'],
};

let base: string;
let folder: string;
let stateRoot: string;
let runtime: LocalBrainRuntime | undefined;

beforeEach(async () => {
  minting.value = 'legacy';
  base = await realpath(await mkdtemp(join(tmpdir(), 'ok-legacy-ids-')));
  folder = join(base, 'handbook');
  stateRoot = join(base, 'state');
  await mkdir(stateRoot);
  await mkdir(join(folder, 'guides'), { recursive: true });
  await mkdir(join(folder, '.agents/skills/pdf'), { recursive: true });
  await writeFile(join(folder, 'note.md'), '# Note\n');
  await writeFile(join(folder, 'guides/setup.md'), '# Setup\n');
  await writeFile(
    join(folder, '.agents/skills/pdf/SKILL.md'),
    '---\nname: pdf\ndescription: Reads PDFs.\n---\n\n# PDF\n',
  );
});

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  await rm(base, { recursive: true, force: true });
});

async function startRuntime(): Promise<LocalBrainRuntime> {
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => {
      throw error;
    },
  });
  return runtime;
}

async function stopRuntime(): Promise<void> {
  await runtime?.close();
  runtime = undefined;
}

function idForm(value: unknown): string {
  if (typeof value !== 'string') return 'absent';
  return parseResourceId(value)?.form ?? 'unknown';
}

async function editPage(
  storage: ProjectStorageBundle,
  name: string,
  change: (doc: Y.Doc) => void,
  sent: 'the change' | 'the whole state' = 'the change',
): Promise<void> {
  const persistence = storage.collaborationPersistence;
  const resident = new Y.Doc();
  const typist = new Y.Doc();
  try {
    await persistence.extension.onLoadDocument?.({
      document: resident,
      documentName: name,
    } as unknown as LoadPayload);
    Y.applyUpdate(typist, Y.encodeStateAsUpdate(resident));
    change(typist);
    await persistence.extension.beforeSync?.({
      type: YJS_UPDATE,
      payload:
        sent === 'the whole state'
          ? Y.encodeStateAsUpdate(typist)
          : Y.encodeStateAsUpdate(typist, Y.encodeStateVector(resident)),
      documentName: name,
      document: resident,
      context: undefined,
      connection: { readOnly: false },
    } as unknown as SyncPayload);
    await persistence.drain?.(5000);
  } finally {
    typist.destroy();
    resident.destroy();
  }
}

function markPassage(threadId: string): (doc: Y.Doc) => void {
  return (doc) => {
    const paragraph = new Y.XmlElement('paragraph');
    const body = new Y.XmlText();
    paragraph.insert(0, [body]);
    doc.getXmlFragment('default').push([paragraph]);
    body.insert(0, `The ${ANCHOR} is Friday.`);
    body.format(4, ANCHOR.length, { [commentThreadMarkKey({ threadId })]: { threadId } });
    doc.getMap('padding').set('bulk', 'p'.repeat(PAYLOAD_CHUNK_BYTES + 4096));
    const source = doc.getText('source');
    source.insert(source.length, `\nThe ${ANCHOR} is Friday.\n`);
  };
}

function markImage(threadId: string, src = 'diagram.png'): (doc: Y.Doc) => void {
  return (doc) => {
    const image = new Y.XmlElement('image');
    image.setAttribute('src', src);
    image.setAttribute(`ymark:${commentThreadMarkKey({ threadId })}`, { threadId } as never);
    doc.getXmlFragment('default').push([image]);
  };
}

function unmarkImage(threadId: string): (doc: Y.Doc) => void {
  const attribute = `ymark:${commentThreadMarkKey({ threadId })}`;
  return (doc) => {
    for (const child of doc.getXmlFragment('default').toArray())
      if (child instanceof Y.XmlElement && child.getAttribute(attribute) !== undefined)
        child.removeAttribute(attribute);
  };
}

function seedReplica(seeds: readonly CloudExportSeed[], docName: string): Y.Doc {
  const seed = seeds.find((entry) => entry.docName === docName);
  if (seed === undefined) throw new Error(`The export has no folder-copy seed for ${docName}`);
  const replica = new Y.Doc();
  onTestFinished(() => replica.destroy());
  Y.applyUpdate(replica, seed.replicaUpdate);
  return replica;
}

function threadIdOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || !('threadId' in value)) return undefined;
  return typeof value.threadId === 'string' ? value.threadId : undefined;
}

function textMarkKeys(doc: Y.Doc): [string, string][] {
  const found: [string, string][] = [];
  for (const child of doc.getXmlFragment('default').toArray())
    if (child instanceof Y.XmlElement)
      for (const text of child.toArray())
        if (text instanceof Y.XmlText)
          for (const op of text.toDelta() as { attributes?: Record<string, unknown> }[])
            for (const [key, value] of Object.entries(op.attributes ?? {})) {
              const threadId = threadIdOf(value);
              if (threadId !== undefined) found.push([key, threadId]);
            }
  return found;
}

function markedThreadIds(doc: Y.Doc): string[] {
  const found = new Set<string>();
  const visit = (node: Y.XmlFragment | Y.XmlElement): void => {
    for (const child of node.toArray()) {
      if (child instanceof Y.XmlText) {
        for (const op of child.toDelta() as { attributes?: Record<string, unknown> }[])
          for (const value of Object.values(op.attributes ?? {})) {
            const threadId = threadIdOf(value);
            if (threadId !== undefined) found.add(threadId);
          }
      } else if (child instanceof Y.XmlElement) {
        for (const [key, value] of Object.entries(child.getAttributes())) {
          const threadId = key.startsWith('ymark:') ? threadIdOf(value) : undefined;
          if (threadId !== undefined) found.add(threadId);
        }
        visit(child);
      }
    }
  };
  visit(doc.getXmlFragment('default'));
  return [...found].sort();
}

interface SourceBrain {
  readonly brainId: string;
  readonly noteId: string;
  readonly textThreadId: string;
  readonly imageThreadId: string;
  readonly laterThreadId: string;
  readonly laterDocId: string;
  readonly baselineRef: string;
  readonly ids: readonly string[];
}

async function buildSourceBrain(laterMinting: 'legacy' | 'prefixed'): Promise<SourceBrain> {
  const active = await startRuntime();
  const db = active.project.db;
  const brainId = active.project.projectId;
  await db.query(
    "INSERT OR IGNORE INTO principals (principal_id, display_name, display_email, source) VALUES (?, 'Me', NULL, 'git-config')",
    [OWNER],
  );
  const noteId = active.storage.docRegistry.idForName('note');
  if (noteId === undefined) throw new Error('note was not imported');
  const comments = createCommentsService({ db, workspaceId: brainId });
  const thread = async (body: string, kind: 'text' | 'document') => {
    const created = await comments.create(OWNER, {
      documentId: noteId,
      target: kind === 'text' ? { kind: 'text', quote: ANCHOR } : { kind: 'document' },
      visibility: 'shared',
      body,
    });
    if (!created.ok) throw new Error(created.reason);
    return created.thread.id;
  };
  const textThreadId = await thread('Is Friday right?', 'text');
  const replied = await comments.reply(OWNER, { threadId: textThreadId, body: 'Yes.' });
  if (!replied.ok) throw new Error(replied.reason);
  const imageThreadId = await thread('Which diagram?', 'document');
  await editPage(active.storage, 'note', markPassage(textThreadId));
  await editPage(active.storage, 'note', (doc) => {
    markImage(imageThreadId)(doc);
    doc.getMap('padding').delete('bulk');
  });
  const renamed = await active.storage.docRegistry.rename({
    scope: 'doc',
    from: 'guides/setup',
    to: 'guides/install',
    attribution: { actor: OWNER, session: 'rename', summary: undefined },
  });
  if (!renamed.ok) throw new Error('guides/setup was not renamed');
  const recorded = await active.storage.historyStore.recordArtifactVersion({
    subjectKey: 'skill-baseline:.agents/skills/pdf',
    path: '.agents/skills/pdf',
    createdBy: OWNER,
    files: [{ path: 'SKILL.md', bytes: new TextEncoder().encode('# PDF\n') }],
  });
  if (!recorded.ok) throw new Error('the skill baseline was not recorded');
  await active.storage.skillImports.change(
    () => ({
      pdf: {
        source: 'acme/skills',
        skill: 'pdf',
        contentHash: 'c'.repeat(64),
        importedAt: '2026-11-01T00:00:00.000Z',
        importedBy: OWNER,
        baselineRef: recorded.version,
      },
    }),
    undefined,
  );
  minting.value = laterMinting;
  await writeFile(join(folder, 'later.md'), '# Later\n');
  await active.files.reconcile();
  const laterDocId = active.storage.docRegistry.idForName('later');
  if (laterDocId === undefined) throw new Error('later was not imported');
  const laterThreadId = await thread('Added after the upgrade.', 'document');
  await editPage(active.storage, 'note', markImage(laterThreadId));
  const ids = new Set<string>();
  for (const [table, columns] of Object.entries(ID_COLUMNS)) {
    const rows = (await db.query<Record<string, unknown>>(`SELECT * FROM ${table}`)).rows;
    for (const row of rows)
      for (const column of columns) {
        const value = row[column];
        if (typeof value === 'string' && column !== 'parent_folder_key') ids.add(value);
      }
  }
  await stopRuntime();
  return {
    brainId,
    noteId,
    textThreadId,
    imageThreadId,
    laterThreadId,
    laterDocId,
    baselineRef: recorded.version,
    ids: [...ids],
  };
}

function exportMoving(include: { history: boolean; comments: boolean }) {
  return exportLocalBrainForCloud({
    contentDir: folder,
    projectDir: folder,
    stateRoot,
    ownerLocalIds: [OWNER],
    include: { ...include, attachments: false, settings: false },
  });
}

function batchIdForms(batches: readonly ProjectImportBatch[]): Map<string, number> {
  const forms = new Map<string, number>();
  for (const batch of batches)
    for (const row of batch.rows)
      for (const column of ID_COLUMNS[batch.table] ?? []) {
        if (!(column in row) || row[column] === null) continue;
        if (column === 'parent_folder_key' && row[column] === ROOT_PARENT_SENTINEL) continue;
        const form = `${batch.table}.${column}:${idForm(row[column])}`;
        forms.set(form, (forms.get(form) ?? 0) + 1);
      }
  return forms;
}

async function importIntoCloud(
  manifest: ProjectImportManifest,
  batches: readonly ProjectImportBatch[],
) {
  const cloud: NodeProjectDb = openNodeSqliteDb(':memory:');
  onTestFinished(() => cloud.close());
  await applyLocalProjectMigrations(cloud);
  const cloudBrainId = resourceIdFromUuid('brain', randomUUID());
  await cloud.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [cloudBrainId, 'cloud']);
  await cloud.query(
    "INSERT INTO principals (principal_id, display_name, display_email, source) VALUES (?, NULL, NULL, 'okcloud')",
    [OWNER_SUBJECT],
  );
  const context = {
    brainId: cloudBrainId,
    principals: {
      ownerSubject: OWNER_SUBJECT,
      ownerLocalIds: normalizeOwnerLocalIds(manifest.ownerLocalIds),
    },
  };
  for (const batch of batches) {
    const sent: unknown = JSON.parse(JSON.stringify(ImportBatchCodec.encode(batch)));
    const received = ImportBatchCodec.parse(sent);
    await cloud.transaction((tx) => applyProjectImportBatch(tx, received, context));
  }
  await cloud.transaction(
    (tx) => sealProjectImport(tx, { brainId: cloudBrainId, now: Date.now() }),
    {
      alarmScheduling: true,
    },
  );
  const storage = await createProjectStorageProviders({
    archive: ARCHIVE_OFF,
    db: cloud,
    brainId: cloudBrainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
    historyLineage: LOCAL_HISTORY_LINEAGE,
  });
  const lease = await storage.lease.acquire();
  onTestFinished(async () => {
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
  });
  return { cloud, storage };
}

async function headOf(db: NodeProjectDb, docId: string): Promise<Y.Doc> {
  const epoch = (
    await db.query<{ current_epoch: string }>('SELECT current_epoch FROM docs WHERE doc_id = ?', [
      docId,
    ])
  ).rows[0]?.current_epoch;
  if (epoch === undefined) throw new Error(`document ${docId} is not in the brain`);
  const doc = new Y.Doc();
  onTestFinished(() => doc.destroy());
  await db.transaction((tx) => replayDocStateInTransaction(tx, doc, parseDocId(docId), epoch));
  return doc;
}

test('moving a brain made before prefixed IDs gives the Cloud brain only prefixed IDs, and its comments, history and skill baseline still read', async () => {
  const source = await buildSourceBrain('prefixed');
  const legacyIds = source.ids.filter((id) => idForm(id) === 'legacy');
  expect(idForm(source.brainId)).toBe('legacy');
  expect(idForm(source.noteId)).toBe('legacy');
  expect(idForm(source.textThreadId)).toBe('legacy');
  expect(idForm(source.baselineRef.slice('a.'.length))).toBe('legacy');
  expect(idForm(source.laterDocId)).toBe('prefixed');
  expect(idForm(source.laterThreadId)).toBe('prefixed');

  const exported = await exportMoving({ history: true, comments: true });

  const wire = JSON.stringify(exported.batches);
  expect(legacyIds.length).toBeGreaterThan(5);
  expect(legacyIds.filter((id) => id !== source.brainId && wire.includes(id))).toEqual([]);
  expect(
    [...batchIdForms(exported.batches).keys()].filter((form) => !form.endsWith(':prefixed')),
  ).toEqual([]);
  expect(wire).toContain(source.laterDocId);
  expect(wire).toContain(source.laterThreadId);
  expect(
    exported.batches.some((batch) => batch.table === 'doc_update_chunks' && batch.rows.length > 0),
  ).toBe(true);

  const { cloud, storage } = await importIntoCloud(exported.manifest, exported.batches);
  const receipt = await cloud.transaction((tx) => computeProjectImportReceipt(tx));
  const expected = await computeExpectedImportReceipt(exported.manifest, exported.batches, {
    ownerSubject: OWNER_SUBJECT,
  });
  expect(diffProjectImportReceipts(expected, receipt)).toEqual([]);

  const noteId = resourceIdFromUuid('document', source.noteId);
  const textThreadId = resourceIdFromUuid('commentThread', source.textThreadId);
  const imageThreadId = resourceIdFromUuid('commentThread', source.imageThreadId);
  const threads = (
    await cloud.query<{ thread_id: string; doc_id: string }>(
      'SELECT thread_id, doc_id FROM comment_threads ORDER BY thread_id',
    )
  ).rows;
  expect(threads).toEqual(
    [
      { thread_id: textThreadId, doc_id: noteId },
      { thread_id: imageThreadId, doc_id: noteId },
      { thread_id: source.laterThreadId, doc_id: noteId },
    ].sort((a, b) => (a.thread_id < b.thread_id ? -1 : 1)),
  );
  const replies = (
    await cloud.query<{ message_id: string; thread_id: string }>(
      'SELECT message_id, thread_id FROM comment_messages WHERE thread_id = ?',
      [textThreadId],
    )
  ).rows;
  expect(replies.map((row) => idForm(row.message_id))).toEqual(['prefixed', 'prefixed']);
  expect(markedThreadIds(await headOf(cloud, noteId))).toEqual(
    [imageThreadId, textThreadId, source.laterThreadId].sort(),
  );

  const { entries } = await storage.historyStore.listHistory({ doc: 'note', limit: 50, offset: 0 });
  expect(entries.length).toBeGreaterThan(0);
  for (const entry of entries) {
    const read = await storage.historyStore.readVersionContent({
      doc: 'note',
      version: entry.version,
    });
    expect(read).toMatchObject({ ok: true });
  }
  const renameHistory = await storage.historyStore.listHistory({
    doc: 'guides/install',
    limit: 50,
    offset: 0,
  });
  const renameVersions = renameHistory.entries
    .map((entry) => entry.version)
    .filter((version) => version.startsWith('r.'));
  expect(renameVersions.map((version) => idForm(version.slice('r.'.length)))).toEqual(['prefixed']);
  expect(
    await storage.historyStore.readVersionContent({
      doc: 'guides/install',
      version: renameVersions[0] ?? '',
    }),
  ).toMatchObject({ ok: true, content: '# Setup\n' });

  const skills = (
    await cloud.query<{ entry_json: string }>('SELECT entry_json FROM skill_imports')
  ).rows.map((row) => JSON.parse(row.entry_json) as { baselineRef: string });
  const baselineRef = `a.${resourceIdFromUuid('historyCapture', source.baselineRef.slice('a.'.length))}`;
  expect(skills).toEqual([expect.objectContaining({ baselineRef })]);
  expect(
    await storage.historyStore.readArtifactVersionById({ version: baselineRef }),
  ).toBeDefined();
  expect(await storage.historyStore.revertableSkills([{ name: 'pdf', baselineRef }])).toEqual(
    new Set(['pdf']),
  );
});

test('a move without history re-keys the comment marks in the one update each page carries and in the folder copy it seeds', async () => {
  const source = await buildSourceBrain('legacy');

  const exported = await exportMoving({ history: false, comments: true });

  expect(
    [...batchIdForms(exported.batches).keys()].filter((form) => !form.endsWith(':prefixed')),
  ).toEqual([]);
  const { cloud } = await importIntoCloud(exported.manifest, exported.batches);
  const noteId = resourceIdFromUuid('document', source.noteId);
  const marked = [
    resourceIdFromUuid('commentThread', source.textThreadId),
    resourceIdFromUuid('commentThread', source.imageThreadId),
    resourceIdFromUuid('commentThread', source.laterThreadId),
  ].sort();
  expect(markedThreadIds(await headOf(cloud, noteId))).toEqual(marked);
  const replica = seedReplica(exported.seeds, 'note');
  expect(markedThreadIds(replica)).toEqual(marked);
});

test('a page whose comment on an image was deleted still moves, with its live comment marks re-keyed in the update it carries and in the folder copy it seeds', async () => {
  const source = await buildSourceBrain('prefixed');
  const active = await startRuntime();
  const comments = createCommentsService({ db: active.project.db, workspaceId: source.brainId });
  const created = await comments.create(OWNER, {
    documentId: source.noteId,
    target: { kind: 'document' },
    visibility: 'shared',
    body: 'Which version of the diagram?',
  });
  if (!created.ok) throw new Error(created.reason);
  const deletedThreadId = created.thread.id;
  await editPage(active.storage, 'note', markImage(deletedThreadId));
  const deleted = await comments.deleteThread(OWNER, { threadId: deletedThreadId });
  if (!deleted.ok) throw new Error(deleted.reason);
  await editPage(active.storage, 'note', unmarkImage(deletedThreadId));
  await stopRuntime();
  const sourceDb = openNodeSqliteDb(brainDatabasePath(stateRoot, source.brainId));
  try {
    expect(markedThreadIds(await headOf(sourceDb, source.noteId))).toEqual(
      [source.textThreadId, source.imageThreadId, source.laterThreadId].sort(),
    );
  } finally {
    sourceDb.close();
  }

  const exported = await exportMoving({ history: false, comments: true });

  const marked = [
    resourceIdFromUuid('commentThread', source.textThreadId),
    resourceIdFromUuid('commentThread', source.imageThreadId),
    source.laterThreadId,
  ].sort();
  const { cloud } = await importIntoCloud(exported.manifest, exported.batches);
  expect(
    markedThreadIds(await headOf(cloud, resourceIdFromUuid('document', source.noteId))),
  ).toEqual(marked);
  const replica = seedReplica(exported.seeds, 'note');
  expect(markedThreadIds(replica)).toEqual(marked);
});

function keptImageOf(doc: Y.Doc): Y.XmlElement {
  const image = doc
    .getXmlFragment('default')
    .toArray()
    .find(
      (child): child is Y.XmlElement =>
        child instanceof Y.XmlElement && child.getAttribute('src') === 'kept-diagram.png',
    );
  if (image === undefined) throw new Error('the kept image is not in the document');
  return image;
}

test.each([true, false])(
  'a kept comment whose image mark was removed, re-attached in Cloud after a move (history %s), lands under the same mark attribute in Cloud and in the folder copy',
  async (history) => {
    const source = await buildSourceBrain('legacy');
    const active = await startRuntime();
    const comments = createCommentsService({ db: active.project.db, workspaceId: source.brainId });
    const created = await comments.create(OWNER, {
      documentId: source.noteId,
      target: { kind: 'document' },
      visibility: 'shared',
      body: 'Is this still the right diagram?',
    });
    if (!created.ok) throw new Error(created.reason);
    const keptThreadId = created.thread.id;
    expect(idForm(keptThreadId)).toBe('legacy');
    await editPage(active.storage, 'note', markImage(keptThreadId, 'kept-diagram.png'));
    await editPage(active.storage, 'note', unmarkImage(keptThreadId));
    await stopRuntime();

    const exported = await exportMoving({ history, comments: true });

    const { cloud } = await importIntoCloud(exported.manifest, exported.batches);
    const cloudHead = await headOf(cloud, resourceIdFromUuid('document', source.noteId));
    const replica = seedReplica(exported.seeds, 'note');
    const movedThreadId = resourceIdFromUuid('commentThread', keptThreadId);
    const attribute = `ymark:${commentThreadMarkKey({ threadId: movedThreadId })}`;
    expect(keptImageOf(cloudHead).getAttribute(attribute)).toBeUndefined();
    expect(keptImageOf(replica).getAttribute(attribute)).toBeUndefined();

    const before = Y.encodeStateVector(cloudHead);
    keptImageOf(cloudHead).setAttribute(attribute, { threadId: movedThreadId } as never);
    Y.applyUpdate(replica, Y.encodeStateAsUpdate(cloudHead, before));

    expect(keptImageOf(cloudHead).getAttribute(attribute)).toEqual({ threadId: movedThreadId });
    expect(keptImageOf(replica).getAttribute(attribute)).toEqual({ threadId: movedThreadId });
  },
);

function markPassageUnderKey(key: string, threadId: string): (doc: Y.Doc) => void {
  return (doc) => {
    const paragraph = new Y.XmlElement('paragraph');
    const body = new Y.XmlText();
    paragraph.insert(0, [body]);
    doc.getXmlFragment('default').push([paragraph]);
    body.insert(0, 'A passage marked under another key.');
    body.format(2, 7, { [key]: { threadId } });
  };
}

test('a page holding a live comment mark whose key does not match its thread refuses the move, naming that key', async () => {
  const source = await buildSourceBrain('legacy');
  const strayKey = commentThreadMarkKey({ threadId: randomUUID() });
  const active = await startRuntime();
  await editPage(active.storage, 'note', markPassageUnderKey(strayKey, source.textThreadId));
  await stopRuntime();

  const refusal = await exportMoving({ history: false, comments: true }).then(
    () => {
      throw new Error('the move exported');
    },
    (error: unknown) => error,
  );

  expect(refusal).toMatchObject({
    code: 'unknown-thread-mark',
    message: expect.stringContaining(strayKey),
  });
});

test('a page with a live comment mark whose key does not match its prefixed thread still moves, carrying that mark as it is beside the re-keyed ones', async () => {
  const source = await buildSourceBrain('legacy');
  const strayThreadId = resourceIdFromUuid('commentThread', randomUUID());
  const strayKey = commentThreadMarkKey({
    threadId: resourceIdFromUuid('commentThread', randomUUID()),
  });
  const active = await startRuntime();
  await editPage(active.storage, 'note', markPassageUnderKey(strayKey, strayThreadId));
  await stopRuntime();

  const exported = await exportMoving({ history: true, comments: true });

  const { cloud } = await importIntoCloud(exported.manifest, exported.batches);
  const head = await headOf(cloud, resourceIdFromUuid('document', source.noteId));
  expect(markedThreadIds(head)).toEqual(
    [
      resourceIdFromUuid('commentThread', source.textThreadId),
      resourceIdFromUuid('commentThread', source.imageThreadId),
      resourceIdFromUuid('commentThread', source.laterThreadId),
      strayThreadId,
    ].sort(),
  );
  expect(textMarkKeys(head)).toContainEqual([strayKey, strayThreadId]);
});

test('a skill whose saved baseline is no longer in the history moves with its baseline reference in the prefixed form', async () => {
  await buildSourceBrain('legacy');
  const gone = randomUUID();
  const active = await startRuntime();
  await active.storage.skillImports.change(
    () => ({
      pdf: {
        source: 'acme/skills',
        skill: 'pdf',
        contentHash: 'c'.repeat(64),
        importedAt: '2026-11-01T00:00:00.000Z',
        importedBy: OWNER,
        baselineRef: `a.${gone}`,
      },
    }),
    undefined,
  );
  await stopRuntime();

  const exported = await exportMoving({ history: true, comments: true });

  const records = exported.batches
    .filter((batch) => batch.table === 'skill_imports')
    .flatMap((batch) => batch.rows)
    .map((row) => JSON.parse(String(row.entry_json)) as unknown);
  expect(records).toEqual([
    expect.objectContaining({
      baselineRef: `a.${resourceIdFromUuid('historyCapture', gone)}`,
    }),
  ]);
});

test.each([true, false])(
  'a page whose stored history holds its lineage stamp moves (history %s) stamped with its Cloud document ID, in Cloud and in the folder copy, and Cloud takes its next edit',
  async (history) => {
    const active = await startRuntime();
    const brainId = active.project.projectId;
    const noteId = active.storage.docRegistry.idForName('note');
    if (noteId === undefined) throw new Error('note was not imported');
    expect(idForm(noteId)).toBe('legacy');
    await editPage(
      active.storage,
      'note',
      (doc) => doc.getText('source').insert(0, 'Draft. '),
      'the whole state',
    );
    await stopRuntime();
    const sourceDb = openNodeSqliteDb(brainDatabasePath(stateRoot, brainId));
    try {
      expect((await headOf(sourceDb, noteId)).getMap('lifecycle').get('docId')).toBe(noteId);
    } finally {
      sourceDb.close();
    }

    const exported = await exportMoving({ history, comments: false });

    const moved = resourceIdFromUuid('document', noteId);
    const { cloud, storage } = await importIntoCloud(exported.manifest, exported.batches);
    expect((await headOf(cloud, moved)).getMap('lifecycle').get('docId')).toBe(moved);
    expect(seedReplica(exported.seeds, 'note').getMap('lifecycle').get('docId')).toBe(moved);
    await editPage(storage, 'note', (doc) => doc.getText('source').insert(0, 'Moved. '));
    expect((await headOf(cloud, moved)).getText('source').toString()).toMatch(/^Moved\. Draft\. /);
  },
);

test('a brain made before prefixed IDs exports each link inside a folder at that folder path', async () => {
  await mkdir(join(folder, '.claude'));
  await symlink('../.agents/skills', join(folder, '.claude/skills'));
  await symlink('guides', join(folder, 'setup-guides'));
  const active = await startRuntime();
  const liveLinks = async () =>
    (
      await active.project.db.query<{ name: string; parent_folder_id: string | null }>(
        'SELECT name, parent_folder_id FROM symlinks WHERE deleted_at IS NULL ORDER BY name',
      )
    ).rows;
  await expect
    .poll(async () => (await liveLinks()).map((row) => row.name), { timeout: 20_000 })
    .toEqual(['setup-guides', 'skills']);
  expect((await liveLinks()).map((row) => idForm(row.parent_folder_id))).toEqual([
    'absent',
    'legacy',
  ]);
  await stopRuntime();

  const exported = await exportMoving({ history: false, comments: false });

  expect(exported.links).toEqual([
    { relPath: '.claude/skills', target: '../.agents/skills' },
    { relPath: 'setup-guides', target: 'guides' },
  ]);
});

test('a brain whose IDs are all prefixed moves with every ID and every stored update unchanged', async () => {
  minting.value = 'prefixed';
  const source = await buildSourceBrain('prefixed');
  expect(source.ids.filter((id) => idForm(id) !== 'prefixed')).toEqual([]);
  const key = (row: Readonly<Record<string, unknown>>) =>
    `${String(row.doc_id)}\u0000${String(row.epoch)}\u0000${String(row.seq)}`;
  const sourceDb = openNodeSqliteDb(brainDatabasePath(stateRoot, source.brainId));
  const stored = new Map<string, Buffer>();
  const storedChunks: string[] = [];
  try {
    const chunks = (
      await sourceDb.query<{
        doc_id: string;
        epoch: string;
        seq: number;
        chunk_index: number;
        bytes: Uint8Array;
      }>(
        'SELECT doc_id, epoch, seq, chunk_index, bytes FROM doc_update_chunks ORDER BY doc_id, epoch, seq, chunk_index',
      )
    ).rows;
    for (const chunk of chunks) storedChunks.push(`${key(chunk)}\u0000${chunk.chunk_index}`);
    for (const row of (
      await sourceDb.query<{ doc_id: string; epoch: string; seq: number; bytes0: Uint8Array }>(
        'SELECT doc_id, epoch, seq, bytes0 FROM doc_updates',
      )
    ).rows)
      stored.set(
        key(row),
        Buffer.concat([
          row.bytes0,
          ...chunks.filter((chunk) => key(chunk) === key(row)).map((chunk) => chunk.bytes),
        ]),
      );
  } finally {
    sourceDb.close();
  }

  const exported = await exportMoving({ history: true, comments: true });

  const wire = JSON.stringify(exported.batches);
  expect(source.ids.filter((id) => !wire.includes(id))).toEqual([]);
  const rowsOf = (table: string) =>
    exported.batches.filter((batch) => batch.table === table).flatMap((batch) => batch.rows);
  const binary = (value: Parameters<typeof decodeImportValue>[0] | undefined) => {
    const decoded = decodeImportValue(value ?? null);
    if (!Buffer.isBuffer(decoded)) throw new Error('an exported payload is not binary');
    return decoded;
  };
  const exportedChunks = rowsOf('doc_update_chunks').sort(
    (a, b) => Number(a.chunk_index) - Number(b.chunk_index),
  );
  const exportedUpdates = new Map(
    rowsOf('doc_updates').map((row) => [
      key(row),
      Buffer.concat([
        binary(row.bytes0),
        ...exportedChunks
          .filter((chunk) => key(chunk) === key(row))
          .map((chunk) => binary(chunk.bytes)),
      ]),
    ]),
  );
  const exportedDocs = new Set(rowsOf('docs').map((row) => String(row.doc_id)));
  const retained = [...stored].filter(([at]) => exportedDocs.has(at.split('\u0000')[0] ?? ''));
  expect(exportedChunks.length).toBeGreaterThan(0);
  expect(retained.length).toBeGreaterThan(3);
  expect([...exportedUpdates.keys()].sort()).toEqual(retained.map(([at]) => at).sort());
  expect(retained.filter(([at, bytes]) => exportedUpdates.get(at)?.equals(bytes) !== true)).toEqual(
    [],
  );
  expect(
    exportedChunks.map((chunk) => `${key(chunk)}\u0000${String(chunk.chunk_index)}`).sort(),
  ).toEqual(storedChunks.filter((at) => exportedDocs.has(at.split('\u0000')[0] ?? '')).sort());
});
