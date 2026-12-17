import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_INTAKE_MAX_ASSET_BYTES, DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { MAX_DOCUMENT_STATE_BYTES } from '@inkeep/openknowledge-server/storage-runtime';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import {
  applyBrainImportBatch,
  assertBrainImportManifest,
  type BrainImportBatch,
  type BrainImportManifest,
  computeBrainImportReceipt,
  normalizeOwnerLocalIds,
  sealBrainImport,
} from '@inkeep/openknowledge-sqlite-storage/brain-import';
import { applyLocalBrainMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import { UNATTRIBUTED } from '@inkeep/openknowledge-sqlite-storage/db/writer-attribution';
import {
  highestLogSeqs,
  lowestLogSeqs,
  storedLogHeads,
} from '@inkeep/openknowledge-sqlite-storage/doclog/log-heads.test-helper';
import {
  createBrainStorageProviders,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { afterEach, beforeEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { insertUpdateFixture } from '../../sqlite-storage/src/doclog/append.test-helper.ts';
import {
  clearNamedBrainConversion,
  exportNamedBrainForCloud,
  inventoryNamedBrainForCloud,
  markNamedBrainConverted,
  markNamedBrainConverting,
  readNamedBrainOwnerLocalIdsForCloud,
} from './cloud-conversion.ts';
import {
  createNamedBrain,
  type NamedBrain,
  NamedBrainConvertedError,
  openNamedBrain,
  readNamedBrainConversion,
} from './named-brain.ts';

const OTHER = 'local-22222222-2222-4222-8222-222222222222';
const OWNER_SUBJECT = 'CloudOwner000000000000000000AbCd';
const target = {
  projectUrl: 'https://openknowledge.ai/p/acme/notes',
  cloudProjectId: 'cloud-1',
  attemptId: 'attempt-1',
};

let brainsRoot: string;
let brain: NamedBrain;

async function seed(): Promise<void> {
  const db = openNodeSqliteDb(brain.databasePath, { fileMustExist: true });
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId: brain.brainId,
    holderId: randomUUID(),
  });
  const lease = await storage.lease.acquire();
  try {
    const notes = await storage.docRegistry.create(storedDocumentPath('notes.md'));
    const guide = await storage.docRegistry.create(storedDocumentPath('guides/setup.mdx'));
    if (!notes.ok || !guide.ok) throw new Error('fixture create failed');
    const doc = new Y.Doc();
    const write = async (
      docId: string,
      name: DocumentPath,
      seq: number,
      text: string,
      principal: string,
    ) => {
      const before = Y.encodeStateVector(doc);
      doc.getText('source').insert(doc.getText('source').length, text);
      const epoch = storage.docRegistry.currentEpochForPath(name);
      if (!epoch) throw new Error('fixture epoch missing');
      await storage.transactCanonical((tx) => {
        insertUpdateFixture(tx, {
          docId,
          epoch,
          seq,
          bytes: Y.encodeStateAsUpdate(doc, before),
          principal,
          attribution: { ...UNATTRIBUTED, principalId: principal },
          session: `s-${seq}`,
          brainId: brain.brainId,
          actorTimestamp: 1_700_000_000_000 + seq,
        });
        tx.query(
          "UPDATE doc_updates SET principal_id = ?, actor_connection_type = 'desktop' WHERE doc_id = ? AND epoch = ? AND seq = ?",
          [principal, docId, epoch, seq],
        );
      });
    };
    await write(notes.id, storedDocumentPath('notes.md'), 1, '# Notes\n', brain.principal.id);
    await write(notes.id, storedDocumentPath('notes.md'), 2, 'From a teammate.\n', OTHER);
    const guideDoc = new Y.Doc();
    guideDoc.getText('source').insert(0, '# Setup\n');
    const epoch = storage.docRegistry.currentEpochForPath(storedDocumentPath('guides/setup.mdx'));
    if (!epoch) throw new Error('fixture epoch missing');
    await storage.transactCanonical((tx) =>
      insertUpdateFixture(tx, {
        docId: guide.id,
        epoch,
        seq: 1,
        bytes: Y.encodeStateAsUpdate(guideDoc),
        principal: brain.principal.id,
        session: 's-guide',
        brainId: brain.brainId,
        actorTimestamp: 1_700_000_000_100,
      }),
    );
    for (const principal of [brain.principal.id, OTHER])
      await db.query(
        "INSERT INTO principals (principal_id, display_name, display_email, source) VALUES (?, NULL, NULL, 'local') ON CONFLICT DO NOTHING",
        [principal],
      );
    for (const [visibility, createdBy] of [
      ['private', OTHER],
      ['shared', brain.principal.id],
    ] as const) {
      const threadId = generateResourceId('commentThread');
      await db.query(
        'INSERT INTO comment_threads (thread_id, doc_id, target, visibility, created_by, status, created_at) VALUES (?, ?, \'{"kind":"document"}\', ?, ?, \'open\', 1700000000000)',
        [threadId, notes.id, visibility, createdBy],
      );
      await db.query(
        'INSERT INTO comment_messages (message_id, thread_id, created_by, body, created_at) VALUES (?, ?, ?, ?, 1700000000000)',
        [generateResourceId('commentMessage'), threadId, createdBy, 'A comment'],
      );
    }
    for (const [name, value] of [
      ['validation.links', 'off'],
      ['content.attachmentFolderPath', './{{name}}.assets'],
    ])
      await db.query('INSERT INTO brain_settings (brain_id, name, value) VALUES (?, ?, ?)', [
        brain.brainId,
        name,
        JSON.stringify(value),
      ]);
    doc.destroy();
    guideDoc.destroy();
  } finally {
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
    db.close();
  }
}

async function applyIntoScratch(
  manifest: BrainImportManifest,
  batches: readonly BrainImportBatch[],
) {
  assertBrainImportManifest(manifest);
  const db = openNodeSqliteDb(':memory:');
  try {
    await applyLocalBrainMigrations(db);
    const brainId = randomUUID();
    await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'scratch']);
    await db.query(
      "INSERT INTO principals (principal_id, display_name, display_email, source) VALUES (?, NULL, NULL, 'okcloud')",
      [OWNER_SUBJECT],
    );
    const context = {
      brainId,
      principals: {
        ownerSubject: OWNER_SUBJECT,
        ownerLocalIds: normalizeOwnerLocalIds(manifest.ownerLocalIds),
      },
    };
    for (const batch of batches)
      await db.transaction((tx) => applyBrainImportBatch(tx, batch, context));
    await db.transaction((tx) => sealBrainImport(tx, { brainId, now: Date.now() }), {
      alarmScheduling: true,
    });
    const receipt = await db.transaction((tx) => computeBrainImportReceipt(tx));
    const highest = await highestLogSeqs(db);
    expect(await storedLogHeads(db)).toEqual(highest);
    return {
      receipt,
      highest,
      lowest: await lowestLogSeqs(db),
    };
  } finally {
    db.close();
  }
}

beforeEach(async () => {
  brainsRoot = join(await mkdtemp(join(tmpdir(), 'ok-named-cloud-')), 'projects');
  brain = await createNamedBrain('notes', { brainsRoot });
  await seed();
});

afterEach(async () => {
  await rm(join(brainsRoot, '..'), { recursive: true, force: true });
});

test('inventory of an app-only brain counts what moves and flags private comments by others', async () => {
  const before = await readFile(brain.databasePath);
  const inventory = await inventoryNamedBrainForCloud({ name: 'notes', brainsRoot });
  expect(await readFile(brain.databasePath)).toEqual(before);
  expect(inventory).toEqual({
    projectName: 'notes',
    projectDescription: '',
    kind: 'app-only',
    localBrainId: brain.brainId,
    counts: { documents: 2, historyEntries: 3, comments: 2, attachments: 0 },
    privateCommentsFromOthers: 1,
    readOnlyPages: { count: 0, examples: [] },
    staysLocal: [],
    blockers: [],
    settings: { 'validation.links': 'off' },
  });
  expect(await readNamedBrainOwnerLocalIdsForCloud({ name: 'notes', brainsRoot })).toEqual({
    ids: [brain.principal.id],
  });
});

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'ignore',
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
      ),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
}

test('the owner id is claimed only from a principal file git verifiably neither tracks nor shares', async () => {
  const ownerIds = () => readNamedBrainOwnerLocalIdsForCloud({ name: 'notes', brainsRoot });
  git(brain.directory, 'init', '-q');
  expect(await ownerIds()).toEqual({ ids: [] });

  await writeFile(join(brain.directory, '.gitignore'), 'principal.json\n');
  expect(await ownerIds()).toEqual({ ids: [brain.principal.id] });

  git(brain.directory, 'add', '-f', 'principal.json');
  expect(await ownerIds()).toEqual({ ids: [] });

  await writeFile(join(brain.directory, '.git', 'index'), 'not an index');
  expect(await ownerIds()).toEqual({ ids: [] });
});

test('the owner id is not claimed in a brain folder whose .git link git cannot follow', async () => {
  await symlink(join(brainsRoot, '..', 'missing-git-dir'), join(brain.directory, '.git'));

  expect(await readNamedBrainOwnerLocalIdsForCloud({ name: 'notes', brainsRoot })).toEqual({
    ids: [],
  });
});

test('a full export replays into a matching import and a latest-only export keeps one update per document', async () => {
  const full = await exportNamedBrainForCloud({
    name: 'notes',
    brainsRoot,
    ownerLocalIds: [brain.principal.id],
    include: { history: true, comments: true, attachments: false, settings: true },
  });
  expect(full.manifest.counts).toMatchObject({
    docs: 2,
    doc_updates: 3,
    comment_threads: 2,
    comment_messages: 2,
  });
  expect(full.settings).toEqual({ 'validation.links': 'off' });
  const fullImport = await applyIntoScratch(full.manifest, full.batches);
  expect(fullImport.receipt.counts).toMatchObject({
    docs: 2,
    updates: 3,
    threads: 2,
    messages: 2,
  });

  const latest = await exportNamedBrainForCloud({
    name: 'notes',
    brainsRoot,
    ownerLocalIds: [brain.principal.id],
    include: { history: false, comments: false, attachments: false, settings: false },
  });
  expect(latest.manifest.counts).toMatchObject({ docs: 2, doc_updates: 2 });
  expect(latest.manifest.counts.comment_threads).toBeUndefined();
  expect(latest.settings).toEqual({});
  const notes = latest.batches
    .flatMap((batch) => (batch.table === 'doc_updates' ? batch.rows : []))
    .find((row) => row.principal_id === OTHER);
  expect(notes).toMatchObject({ seq: 1, principal_id: OTHER, actor_connection_type: 'desktop' });
  expect(notes).not.toHaveProperty('principal');
  const imported = await applyIntoScratch(latest.manifest, latest.batches);
  expect(imported.receipt.counts).toMatchObject({ docs: 2, updates: 2, threads: 0 });
  expect(imported.lowest.map(({ head }) => head)).toEqual([1, 1]);
  expect(imported.highest.map(({ head }) => head)).toEqual([1, 1]);
});

test('conversion markers gate opening an app-only brain and the way back restores it', async () => {
  await markNamedBrainConverting('notes', { brainsRoot, ...target });
  await expect(openNamedBrain('notes', { brainsRoot })).rejects.toBeInstanceOf(
    NamedBrainConvertedError,
  );
  expect((await openNamedBrain('notes', { brainsRoot, allowConverting: true })).brainId).toBe(
    brain.brainId,
  );
  await markNamedBrainConverted('notes', { brainsRoot, ...target });
  expect(await readNamedBrainConversion('notes', { brainsRoot })).toMatchObject({
    state: 'converted',
    ...target,
  });
  await expect(
    exportNamedBrainForCloud({
      name: 'notes',
      brainsRoot,
      ownerLocalIds: [],
      include: { history: true, comments: true, attachments: false, settings: true },
    }),
  ).rejects.toMatchObject({ code: 'project-converted' });
  await expect(markNamedBrainConverting('notes', { brainsRoot, ...target })).rejects.toBeInstanceOf(
    NamedBrainConvertedError,
  );
  await clearNamedBrainConversion('notes', { brainsRoot });
  expect(await readNamedBrainConversion('notes', { brainsRoot })).toBeNull();
  expect((await openNamedBrain('notes', { brainsRoot })).brainId).toBe(brain.brainId);
});

async function writeDocument(
  name: DocumentPath,
  edits: readonly ((doc: Y.Doc) => void)[],
): Promise<string> {
  const db = openNodeSqliteDb(brain.databasePath, { fileMustExist: true });
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId: brain.brainId,
    holderId: randomUUID(),
  });
  const lease = await storage.lease.acquire();
  const doc = new Y.Doc();
  try {
    const created = await storage.docRegistry.create(name);
    const epoch = storage.docRegistry.currentEpochForPath(name);
    if (!created.ok || !epoch) throw new Error('fixture create failed');
    for (const [index, edit] of edits.entries()) {
      const before = Y.encodeStateVector(doc);
      edit(doc);
      const bytes = Y.encodeStateAsUpdate(doc, before);
      await storage.transactCanonical((tx) =>
        insertUpdateFixture(tx, {
          docId: created.id,
          epoch,
          seq: index + 1,
          bytes,
          principal: brain.principal.id,
          session: `${name}-session`,
          brainId: brain.brainId,
          actorTimestamp: 1_700_000_000_000 + index,
        }),
      );
    }
    return created.id;
  } finally {
    doc.destroy();
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
    db.close();
  }
}

function exportAll() {
  return exportNamedBrainForCloud({
    name: 'notes',
    brainsRoot,
    ownerLocalIds: [brain.principal.id],
    include: { history: true, comments: true, attachments: true, settings: false },
  });
}

function rowsFor(batches: readonly BrainImportBatch[], table: string, docId: string) {
  return batches.flatMap((batch) =>
    batch.table === table ? batch.rows.filter((row) => row.doc_id === docId) : [],
  );
}

test.each([
  { position: 'at', extra: '', readOnly: false },
  { position: 'over', extra: 'x', readOnly: true },
])(
  'an app-only page whose UTF-8 source is $position the page line exports as a page only when it fits',
  async ({ extra, readOnly }) => {
    const source = `${'é'.repeat(DOCUMENT_OPEN_BYTE_LIMIT / 2)}${extra}`;
    const docId = await writeDocument(storedDocumentPath('boundary.md'), [
      (doc) => doc.getText('source').insert(0, source),
    ]);

    const inventory = await inventoryNamedBrainForCloud({ name: 'notes', brainsRoot });
    expect(inventory).toMatchObject({
      counts: { documents: readOnly ? 2 : 3 },
      readOnlyPages: readOnly
        ? { count: 1, examples: ['boundary.md'] }
        : { count: 0, examples: [] },
      staysLocal: [],
      blockers: [],
    });
    const exported = await exportAll();

    const bytes = new TextEncoder().encode(source);
    expect(exported.attachments).toEqual(
      readOnly
        ? [
            {
              relPath: 'boundary.md',
              bytes,
              sha256: createHash('sha256').update(bytes).digest('hex'),
              contentType: 'text/markdown',
            },
          ]
        : [],
    );
    for (const table of ['docs', 'doc_updates'])
      expect(rowsFor(exported.batches, table, docId).length > 0, table).toBe(!readOnly);
    const imported = await applyIntoScratch(exported.manifest, exported.batches);
    expect(imported.receipt.counts.docs).toBe(readOnly ? 2 : 3);
  },
);

test('an app-only page whose encoded history is over the state limit exports its current text as a fresh page', async () => {
  const docId = await writeDocument(storedDocumentPath('heavy.md'), [
    (doc) => {
      doc.getText('source').insert(0, '# Heavy\n');
      doc.getMap('metadata').set('payload', 'x'.repeat(MAX_DOCUMENT_STATE_BYTES));
    },
    (doc) => doc.getText('source').insert(doc.getText('source').length, 'Still here.\n'),
  ]);

  const inventory = await inventoryNamedBrainForCloud({ name: 'notes', brainsRoot });
  expect(inventory).toMatchObject({
    counts: { documents: 3, historyEntries: 3 },
    readOnlyPages: { count: 0, examples: [] },
    staysLocal: [
      {
        kind: 'oversized-history',
        count: 1,
        examples: ['heavy.md'],
        folders: [{ folder: '', count: 1 }],
      },
    ],
    blockers: [],
  });
  const exported = await exportAll();

  const updates = rowsFor(exported.batches, 'doc_updates', docId);
  expect(updates).toEqual([expect.objectContaining({ seq: 1, chunk_count: 1 })]);
  expect(rowsFor(exported.batches, 'docs', docId)).toHaveLength(1);
  expect(exported.attachments).toEqual([]);
  const fresh = new Y.Doc();
  const head = updates[0]?.bytes0;
  if (typeof head !== 'object' || head === null) throw new Error('missing update bytes');
  Y.applyUpdate(fresh, Buffer.from(head.b64, 'base64'));
  expect(fresh.getText('source').toString()).toBe('# Heavy\nStill here.\n');
  expect(fresh.getMap('metadata').size).toBe(0);
  expect(Y.encodeStateAsUpdate(fresh).byteLength).toBeLessThan(64 * 1024);
  fresh.destroy();
  const imported = await applyIntoScratch(exported.manifest, exported.batches);
  expect(imported.receipt.counts).toMatchObject({ docs: 3 });
});

test('an app-only page over the page line and too large to move as a file stays on this computer', async () => {
  const docId = await writeDocument(storedDocumentPath('huge.md'), [
    (doc) => doc.getText('source').insert(0, 'x'.repeat(CLOUD_INTAKE_MAX_ASSET_BYTES + 1)),
  ]);

  const inventory = await inventoryNamedBrainForCloud({ name: 'notes', brainsRoot });
  expect(inventory).toMatchObject({
    counts: { documents: 2 },
    readOnlyPages: { count: 0, examples: [] },
    staysLocal: [
      {
        kind: 'too-large-file',
        limitBytes: CLOUD_INTAKE_MAX_ASSET_BYTES,
        count: 1,
        examples: ['huge.md'],
        folders: [{ folder: '', count: 1 }],
      },
    ],
    blockers: [],
  });
  const exported = await exportAll();
  expect(exported.attachments).toEqual([]);
  expect(rowsFor(exported.batches, 'docs', docId)).toEqual([]);
});
