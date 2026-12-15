import { randomUUID } from 'node:crypto';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core/constants/document-open';
import {
  type LeaseHandle,
  MAX_DOCUMENT_STATE_BYTES,
  parseDocId,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { ARCHIVE_OFF } from '../archive/archive-mode.ts';
import { type BrainStorageBundle, createBrainStorageProviders } from '../brain-storage.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { insertUpdateFixture } from '../doclog/append.test-helper.ts';
import { eraseDeletedPage } from '../doclog/erase-leftovers.test-helper.ts';
import { highestLogSeqs, storedLogHeads } from '../doclog/log-heads.test-helper.ts';
import { replayDocStateInTransaction } from '../persistence/replay.ts';
import {
  applyBrainImportBatch,
  assertBrainImportManifest,
  assertBrainImportTargetEmpty,
  type ImportedContentRules,
  sealBrainImport,
  wipeBrainImport,
  writeImportedHeadKeyframes,
} from './apply.ts';
import { computeExpectedImportReceipt } from './expected-receipt.ts';
import { buildBrainImportManifest } from './export.ts';
import {
  type BrainImportBatch,
  BrainImportBatchSchema,
  BrainImportManifestSchema,
  BrainImportRefusedError,
} from './format.ts';
import {
  type ImportPrincipalMode,
  importedContributorId,
  normalizeOwnerLocalIds,
} from './principals.ts';
import {
  computeBrainImportReceipt,
  type DocumentReceiptPreparation,
  diffBrainImportReceipts,
  prepareDocumentReceipts,
} from './receipt.ts';
import {
  buildLinkedImportSource,
  expectLinksImported,
  type ImportLinkRow,
} from './symlinks-import-scenario.test-helper.ts';

const OWNER_LOCAL = 'local-11111111-1111-4111-8111-111111111111';
const OTHER_LOCAL = 'local-22222222-2222-4222-8222-222222222222';
const OWNER_SUBJECT = 'CloudOwner000000000000000000AbCd';

let source: NodeBrainDb;
let sourceStorage: BrainStorageBundle;
let sourceLease: LeaseHandle | undefined;
let sourceBrainId: string;
const opened: NodeBrainDb[] = [];

async function freshDb(): Promise<NodeBrainDb> {
  const db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  opened.push(db);
  return db;
}

function updateFor(text: string, base?: Y.Doc): { bytes: Uint8Array; doc: Y.Doc } {
  const doc = base ?? new Y.Doc();
  const before = Y.encodeStateVector(doc);
  doc.getText('source').insert(doc.getText('source').length, text);
  return { bytes: Y.encodeStateAsUpdate(doc, before), doc };
}

async function appendUpdate(
  docId: string,
  epoch: string,
  seq: number,
  bytes: Uint8Array,
  principal: string,
  via: 'person' | 'agent' = 'person',
): Promise<void> {
  await sourceStorage.transactCanonical((tx) =>
    insertUpdateFixture(tx, {
      docId,
      epoch,
      seq,
      bytes,
      principal,
      session: `s-${seq}`,
      brainId: sourceBrainId,
      attribution: {
        principalId: principal,
        actorClientId: null,
        actorConnectionType: via === 'agent' ? 'desktop_acp_mcp' : 'desktop',
        actorSessionId: null,
        actorSessionName: via === 'agent' ? 'Claude Code' : null,
      },
      actorTimestamp: 1_700_000_000_000 + seq,
      summary: seq === 2 ? 'second edit' : null,
    }),
  );
}

beforeEach(async () => {
  source = await freshDb();
  sourceBrainId = randomUUID();
  sourceStorage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db: source,
    brainId: sourceBrainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
  });
  sourceLease = await sourceStorage.lease.acquire();
});

afterEach(async () => {
  await sourceStorage.collaborationPersistence.drain?.(5000);
  await sourceLease?.release();
  sourceLease = undefined;
  for (const db of opened.splice(0)) db.close();
});

async function seedSource(): Promise<{
  notesId: string;
  nestedId: string;
  texts: Map<string, string>;
}> {
  const notes = await sourceStorage.docRegistry.create('notes');
  const nested = await sourceStorage.docRegistry.create('guides/setup/install', '.mdx');
  if (!notes.ok || !nested.ok) throw new Error('fixture create failed');
  const notesEpoch = sourceStorage.docRegistry.currentEpochForName('notes');
  const nestedEpoch = sourceStorage.docRegistry.currentEpochForName('guides/setup/install');
  if (!notesEpoch || !nestedEpoch) throw new Error('fixture epoch missing');
  const first = updateFor('# Notes\n');
  await appendUpdate(notes.id, notesEpoch, 1, first.bytes, OWNER_LOCAL);
  const second = updateFor('Agent paragraph.\n', first.doc);
  await appendUpdate(notes.id, notesEpoch, 2, second.bytes, OWNER_LOCAL, 'agent');
  const third = updateFor('From a teammate.\n', second.doc);
  await appendUpdate(notes.id, notesEpoch, 3, third.bytes, OTHER_LOCAL);
  const notesText = third.doc.getText('source').toString();
  third.doc.destroy();
  const big = new Y.Doc();
  big.getText('source').insert(0, `${'x'.repeat(500 * 1024)}\n`);
  big.getMap('metadata').set('payload', 'y'.repeat(200 * 1024));
  await appendUpdate(nested.id, nestedEpoch, 1, Y.encodeStateAsUpdate(big), 'file-system');
  const nestedText = big.getText('source').toString();
  big.destroy();
  await source.query(
    "INSERT INTO principals (principal_id, display_name, display_email, source) VALUES (?, 'Me', 'me@example.com', 'git-config'), (?, 'Teammate', 'them@example.com', 'git-config'), ('agent-claude', 'Claude', NULL, 'mcp-agent')",
    [OWNER_LOCAL, OTHER_LOCAL],
  );
  await source.query(
    `INSERT INTO comment_threads (thread_id, doc_id, target, visibility, created_by, status, created_at, updated_at)
     VALUES ('t-shared', ?, '{"kind":"document"}', 'shared', ?, 'open', 10, NULL),
            ('t-private-other', ?, '{"kind":"document"}', 'private', ?, 'resolved', 11, 12)`,
    [notes.id, OWNER_LOCAL, notes.id, OTHER_LOCAL],
  );
  await source.query(
    `INSERT INTO comment_messages (message_id, thread_id, created_by, body, created_at, updated_at)
     VALUES ('m1', 't-shared', ?, 'Looks good', 10, NULL),
            ('m2', 't-shared', ?, 'Agreed', 13, NULL),
            ('m0', 't-shared', ?, 'Same millisecond, written after Agreed', 13, NULL),
            ('m3', 't-private-other', ?, 'Private note', 11, 12)`,
    [OWNER_LOCAL, OTHER_LOCAL, OWNER_LOCAL, OTHER_LOCAL],
  );
  return {
    notesId: notes.id,
    nestedId: nested.id,
    texts: new Map([
      [notes.id, notesText],
      [nested.id, nestedText],
    ]),
  };
}

async function importInto(
  target: NodeBrainDb,
  brainId: string,
  batches: readonly BrainImportBatch[],
  contentRules?: ImportedContentRules,
  mode?: ImportPrincipalMode,
  seal = true,
): Promise<void> {
  await target.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'Cloud']);
  await target.query(
    "INSERT INTO principals (principal_id, display_name, display_email, source) VALUES (?, 'Owner', 'owner@example.com', 'okcloud')",
    [OWNER_SUBJECT],
  );
  await target.transaction((tx) => assertBrainImportTargetEmpty(tx));
  const context = {
    brainId,
    principals: {
      ownerSubject: OWNER_SUBJECT,
      ownerLocalIds: normalizeOwnerLocalIds([OWNER_LOCAL]),
      ...(mode === undefined ? {} : { mode }),
    },
    ...(contentRules === undefined ? {} : { contentRules }),
  };
  for (const batch of batches) {
    const wire = BrainImportBatchSchema.parse(JSON.parse(JSON.stringify(batch)));
    await target.transaction((tx) => applyBrainImportBatch(tx, wire, context));
  }
  if (!seal) return;
  await target.transaction(
    (tx) =>
      sealBrainImport(tx, {
        brainId,
        now: 1_700_000_100_000,
        ...(contentRules === undefined ? {} : { contentRules }),
      }),
    { alarmScheduling: true },
  );
}

test('a local brain round-trips into an empty brain with matching receipts and mapped authors', async () => {
  const { notesId, nestedId, texts } = await seedSource();

  const { manifest, batches } = await buildBrainImportManifest(source, {
    ownerLocalIds: [OWNER_LOCAL],
    batchBytes: 256 * 1024,
  });
  BrainImportManifestSchema.parse(JSON.parse(JSON.stringify(manifest)));
  assertBrainImportManifest(manifest);
  expect(batches.length).toBe(manifest.batches);
  expect(manifest.counts.doc_update_chunks).toBeGreaterThan(0);
  expect(JSON.stringify(batches)).not.toContain('cat secrets.env');

  const cloud = await freshDb();
  const scratch = await freshDb();
  const cloudBrainId = randomUUID();
  await importInto(cloud, cloudBrainId, batches);
  await importInto(scratch, cloudBrainId, batches);
  const sourceHeads = await storedLogHeads(source);
  expect(sourceHeads.map(({ doc, head }) => [doc, head]).sort()).toEqual(
    [
      [notesId, 3],
      [nestedId, 1],
    ].sort(),
  );
  expect(sourceHeads).toEqual(await highestLogSeqs(source));
  expect(await storedLogHeads(cloud)).toEqual(sourceHeads);
  expect(await storedLogHeads(scratch)).toEqual(sourceHeads);

  const cloudReceipt = await cloud.transaction((tx) => computeBrainImportReceipt(tx));
  const scratchReceipt = await scratch.transaction((tx) => computeBrainImportReceipt(tx));
  expect(diffBrainImportReceipts(scratchReceipt, cloudReceipt)).toEqual([]);
  const expected = await computeExpectedImportReceipt(
    manifest,
    batches.map((batch) => BrainImportBatchSchema.parse(JSON.parse(JSON.stringify(batch)))),
    { ownerSubject: OWNER_SUBJECT, now: 1_700_000_100_000 },
  );
  expect(diffBrainImportReceipts(expected, cloudReceipt)).toEqual([]);
  expect(cloudReceipt.counts).toMatchObject({
    docs: 2,
    folders: 2,
    updates: 4,
    threads: 2,
    messages: 4,
  });

  const cloudStorage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db: cloud,
    brainId: cloudBrainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
  });
  const cloudLease = await cloudStorage.lease.acquire();
  try {
    expect(cloudStorage.docRegistry.idForName('notes')).toBe(notesId);
    expect(cloudStorage.docRegistry.idForName('guides/setup/install')).toBe(nestedId);
    for (const [docId, text] of texts) {
      const doc = new Y.Doc();
      const epoch = (
        await cloud.query<{ current_epoch: string }>(
          'SELECT current_epoch FROM docs WHERE doc_id = ?',
          [docId],
        )
      ).rows[0]?.current_epoch;
      if (!epoch) throw new Error('missing epoch');
      await cloud.transaction((tx) => {
        replayDocStateInTransaction(tx, doc, parseDocId(docId), epoch);
      });
      expect(doc.getText('source').toString()).toBe(text);
      doc.destroy();
    }
    const principals = (
      await cloud.query<{
        principal_id: string | null;
        actor_connection_type: string | null;
      }>(
        'SELECT principal_id, actor_connection_type FROM doc_updates WHERE doc_id = ? ORDER BY seq',
        [notesId],
      )
    ).rows;
    expect(principals).toEqual([
      { principal_id: OWNER_SUBJECT, actor_connection_type: 'desktop' },
      { principal_id: OWNER_SUBJECT, actor_connection_type: 'desktop_acp_mcp' },
      { principal_id: importedContributorId(OTHER_LOCAL), actor_connection_type: 'desktop' },
    ]);
    const threads = (
      await cloud.query<{ thread_id: string; created_by: string; visibility: string }>(
        'SELECT thread_id, created_by, visibility FROM comment_threads ORDER BY thread_id',
      )
    ).rows;
    expect(threads).toEqual([
      { thread_id: 't-private-other', created_by: OWNER_SUBJECT, visibility: 'private' },
      { thread_id: 't-shared', created_by: OWNER_SUBJECT, visibility: 'shared' },
    ]);
    const sharedOrder = (db: NodeBrainDb) =>
      db
        .query<{ message_id: string; created_at: number }>(
          "SELECT message_id, created_at FROM comment_messages WHERE thread_id = 't-shared' ORDER BY created_at, rowid",
        )
        .then(({ rows }) => rows);
    expect(await sharedOrder(source)).toEqual([
      { message_id: 'm1', created_at: 10 },
      { message_id: 'm2', created_at: 13 },
      { message_id: 'm0', created_at: 13 },
    ]);
    expect(await sharedOrder(cloud)).toEqual(await sharedOrder(source));
    expect(
      (
        await cloud.query(
          "SELECT principal_id FROM principals WHERE principal_id GLOB 'agent-*' OR source = 'mcp-agent'",
        )
      ).rows,
    ).toEqual([]);
    const contributor = (
      await cloud.query<{ display_name: string; display_email: string | null }>(
        'SELECT display_name, display_email FROM principals WHERE principal_id = ?',
        [importedContributorId(OTHER_LOCAL)],
      )
    ).rows[0];
    expect(contributor).toEqual({ display_name: 'Imported contributor', display_email: null });
    expect(
      (await cloud.query<{ count: number }>('SELECT COUNT(*) AS count FROM search_jobs')).rows[0]
        ?.count,
    ).toBe(2);
  } finally {
    await cloudStorage.collaborationPersistence.drain?.(5000);
    await cloudLease.release();
  }

  await cloud.transaction((tx) => wipeBrainImport(tx, { brainId: cloudBrainId }));
  await cloud.transaction((tx) => assertBrainImportTargetEmpty(tx));
  expect(await storedLogHeads(cloud)).toEqual([]);
});

test.each([
  ['a local import', 'local'],
  ['a verbatim copy', 'verbatim'],
] as const)(
  '%s leaves out agent threads and messages, replies in those threads included, and records no agent principal',
  async (_case, mode) => {
    const { notesId } = await seedSource();
    await source.query(
      "INSERT INTO principals (principal_id, display_name, display_email, source) VALUES ('agent-cursor', 'Cursor', NULL, 'mcp-agent')",
    );
    await source.query(
      `INSERT INTO comment_threads (thread_id, doc_id, target, visibility, created_by, status, created_at, updated_at)
       VALUES ('t-agent-shared', ?, '{"kind":"document"}', 'shared', 'agent-cursor', 'open', 20, NULL),
              ('t-agent-private', ?, '{"kind":"document"}', 'private', 'agent-cursor', 'open', 21, NULL)`,
      [notesId, notesId],
    );
    await source.query(
      `INSERT INTO comment_messages (message_id, thread_id, created_by, body, created_at, updated_at, principal_id, actor_connection_type, actor_session_name)
       VALUES ('m-agent-shared', 't-agent-shared', 'agent-cursor', 'From an agent', 20, NULL, NULL, NULL, NULL),
              ('m-person-in-agent-thread', 't-agent-shared', ?, 'Thanks', 22, NULL, NULL, NULL, NULL),
              ('m-agent-private', 't-agent-private', 'agent-cursor', 'Agent notes', 21, NULL, NULL, NULL, NULL),
              ('m-agent-reply', 't-shared', 'agent-cursor', 'Done', 23, NULL, NULL, NULL, NULL),
              ('m-writer-agent-reply', 't-shared', ?, 'Checked', 24, NULL, ?, 'cloud_mcp', 'Claude Code')`,
      [OWNER_LOCAL, OWNER_LOCAL, OWNER_LOCAL],
    );
    const { manifest, batches } = await buildBrainImportManifest(source, {
      ownerLocalIds: [OWNER_LOCAL],
    });
    const cloud = await freshDb();

    await importInto(cloud, randomUUID(), batches, undefined, mode);

    const expected = await computeExpectedImportReceipt(
      manifest,
      batches.map((batch) => BrainImportBatchSchema.parse(JSON.parse(JSON.stringify(batch)))),
      { ownerSubject: OWNER_SUBJECT, principalMode: mode, now: 1_700_000_100_000 },
    );
    const received = await cloud.transaction((tx) => computeBrainImportReceipt(tx));
    expect(diffBrainImportReceipts(expected, received)).toEqual([]);
    const unsealed = await freshDb();
    await importInto(unsealed, randomUUID(), batches, undefined, mode, false);
    expect(
      (
        await unsealed.query(
          'SELECT COUNT(*) AS n FROM comment_threads WHERE deleted_at IS NOT NULL',
        )
      ).rows,
    ).toEqual([{ n: 2 }]);
    const beforeSeal = await unsealed.transaction((tx) => computeBrainImportReceipt(tx));
    expect(diffBrainImportReceipts(expected, beforeSeal)).toEqual([]);
    expect(received.counts).toMatchObject({ threads: 2, messages: 5 });
    expect(
      (await cloud.query('SELECT thread_id FROM comment_threads ORDER BY thread_id')).rows,
    ).toEqual([{ thread_id: 't-private-other' }, { thread_id: 't-shared' }]);
    expect(
      (
        await cloud.query(
          'SELECT message_id, actor_session_name FROM comment_messages ORDER BY message_id',
        )
      ).rows,
    ).toEqual([
      { message_id: 'm-writer-agent-reply', actor_session_name: 'Claude Code' },
      { message_id: 'm0', actor_session_name: null },
      { message_id: 'm1', actor_session_name: null },
      { message_id: 'm2', actor_session_name: null },
      { message_id: 'm3', actor_session_name: null },
    ]);
    expect(
      (
        await cloud.query(
          "SELECT DISTINCT created_by FROM comment_messages WHERE message_id IN ('m1', 'm-writer-agent-reply')",
        )
      ).rows,
    ).toHaveLength(1);
    expect(
      (
        await cloud.query(
          "SELECT principal_id FROM principals WHERE principal_id GLOB 'agent-*' OR source = 'mcp-agent'",
        )
      ).rows,
    ).toEqual([]);
    expect((await cloud.query('PRAGMA foreign_key_check')).rows).toEqual([]);
  },
);

test('a comment message whose thread the import never supplied is refused at its record', async () => {
  await seedSource();
  const { batches } = await buildBrainImportManifest(source, { ownerLocalIds: [OWNER_LOCAL] });
  const withoutSharedThread = batches.map((batch) =>
    batch.table === 'comment_threads'
      ? { ...batch, rows: batch.rows.filter((row) => !JSON.stringify(row).includes('t-shared')) }
      : batch,
  );

  await expect(
    importInto(await freshDb(), randomUUID(), withoutSharedThread),
  ).rejects.toMatchObject({
    code: 'batch-rejected',
    message: 'This record names a record the import has not supplied',
  });
});

test('an agent comment message whose thread the import never supplied is refused at its record too', async () => {
  const { notesId } = await seedSource();
  await source.query(
    `INSERT INTO comment_threads (thread_id, doc_id, target, visibility, created_by, status, created_at, updated_at)
     VALUES ('t-unsupplied', ?, '{"kind":"document"}', 'shared', ?, 'open', 30, NULL)`,
    [notesId, OWNER_LOCAL],
  );
  await source.query(
    "INSERT INTO principals (principal_id, display_name, display_email, source) VALUES ('agent-cursor', 'Cursor', NULL, 'mcp-agent')",
  );
  await source.query(
    `INSERT INTO comment_messages (message_id, thread_id, created_by, body, created_at, updated_at)
     VALUES ('m-agent-unsupplied', 't-unsupplied', 'agent-cursor', 'Done', 30, NULL)`,
  );
  const { batches } = await buildBrainImportManifest(source, { ownerLocalIds: [OWNER_LOCAL] });
  const withoutThread = batches.map((batch) =>
    batch.table === 'comment_threads'
      ? {
          ...batch,
          rows: batch.rows.filter((row) => !JSON.stringify(row).includes('t-unsupplied')),
        }
      : batch,
  );

  await expect(importInto(await freshDb(), randomUUID(), withoutThread)).rejects.toMatchObject({
    code: 'batch-rejected',
    message: 'This record names a record the import has not supplied',
  });
});

const ACCENTED_TEXT = 'Café ✓ 日本\n';

async function seedSteppedSource(): Promise<Map<string, string>> {
  const { texts } = await seedSource();
  const accented = await sourceStorage.docRegistry.create('accented');
  const epoch = sourceStorage.docRegistry.currentEpochForName('accented');
  if (!accented.ok || !epoch) throw new Error('fixture create failed');
  const doc = new Y.Doc();
  doc.getText('source').insert(0, ACCENTED_TEXT);
  doc.getMap('metadata').set('payload', 'y'.repeat(600 * 1024));
  await appendUpdate(accented.id, epoch, 1, Y.encodeStateAsUpdate(doc), OWNER_LOCAL);
  doc.destroy();
  texts.set(accented.id, ACCENTED_TEXT);
  return texts;
}

async function importedSteppedSources(count: number): Promise<NodeBrainDb[]> {
  const { batches } = await buildBrainImportManifest(source, {
    ownerLocalIds: [OWNER_LOCAL],
    batchBytes: 256 * 1024,
  });
  const brainId = randomUUID();
  const dbs: NodeBrainDb[] = [];
  for (let index = 0; index < count; index++) {
    const db = await freshDb();
    await importInto(db, brainId, batches);
    dbs.push(db);
  }
  return dbs;
}

async function prepareInSteps(
  db: NodeBrainDb,
  budget: { readonly maxBytes: number; readonly maxDocuments: number },
  afterStep: (step: DocumentReceiptPreparation) => Promise<void> = async () => {},
): Promise<DocumentReceiptPreparation[]> {
  const steps: DocumentReceiptPreparation[] = [];
  let after = '';
  for (let done = false; !done; ) {
    const step = await db.transaction((tx) => prepareDocumentReceipts(tx, { after, ...budget }), {
      alarmScheduling: true,
    });
    steps.push(step);
    await afterStep(step);
    after = step.through ?? after;
    done = step.done;
  }
  return steps;
}

async function keyframedDocuments(db: NodeBrainDb): Promise<string[]> {
  const keyframed = await db.query<{ doc_id: string }>(
    'SELECT DISTINCT doc_id FROM doc_keyframes ORDER BY doc_id',
  );
  return keyframed.rows.map((row) => row.doc_id);
}

test('a receipt prepared one document per step, keyframes included, equals the receipt computed at once', async () => {
  const texts = await seedSteppedSource();
  const [whole, stepped] = await importedSteppedSources(2);
  const expected = await whole.transaction(
    (tx) => {
      writeImportedHeadKeyframes(tx);
      return computeBrainImportReceipt(tx);
    },
    { alarmScheduling: true },
  );
  const steps = await prepareInSteps(stepped, { maxBytes: 1, maxDocuments: 1_000 });
  const prepared = new Map(
    steps.flatMap((step) => step.documents).map((doc) => [doc.documentId, doc] as const),
  );
  expect(steps).toHaveLength(expected.counts.docs);
  expect(prepared.size).toBe(expected.counts.docs);
  const pageBytes: number[] = [];
  const actual = await stepped.transaction(
    (tx) => {
      writeImportedHeadKeyframes(tx);
      return computeBrainImportReceipt(tx, {
        prepared,
        onPageBytes: (bytes) => pageBytes.push(bytes),
      });
    },
    { alarmScheduling: true },
  );
  expect(actual).toEqual(expected);
  const sourceIds = [...texts.keys()].sort();
  expect(pageBytes).toEqual(
    sourceIds.map((sourceId) => new TextEncoder().encode(texts.get(sourceId)).byteLength),
  );
});

test('a seal step takes the next documents while their history fits its byte budget, up to its document count', async () => {
  await seedSteppedSource();
  const [stepped] = await importedSteppedSources(1);
  const histories = await stepped.query<{ doc_id: string; bytes: number }>(
    'SELECT doc_id, SUM(total_bytes) AS bytes FROM doc_updates GROUP BY doc_id',
  );
  const history: Record<string, number> = Object.fromEntries(
    histories.rows.map((row) => [row.doc_id, Number(row.bytes)]),
  );
  const historyOf = (step: DocumentReceiptPreparation) =>
    step.documents.reduce((sum, doc) => sum + history[doc.documentId], 0);
  const maxBytes = Math.max(...Object.values(history));
  const byBytes = await prepareInSteps(stepped, { maxBytes, maxDocuments: 1_000 });
  const preparedIds = byBytes.flatMap((step) => step.documents.map((doc) => doc.documentId));
  expect(preparedIds).toEqual(Object.keys(history).sort());
  expect(byBytes.length).toBeGreaterThan(1);
  const over = byBytes.filter((step) => step.documents.length > 1 && historyOf(step) > maxBytes);
  expect(over).toEqual([]);
  const byCount = await prepareInSteps(stepped, {
    maxBytes: Number.MAX_SAFE_INTEGER,
    maxDocuments: 2,
  });
  expect(byCount.map((step) => step.documents.length)).toEqual([2, 1]);
});

test('a seal step writes the head keyframes of its own documents, and the steps leave none due', async () => {
  await seedSteppedSource();
  const [whole, stepped] = await importedSteppedSources(2);
  await whole.transaction((tx) => writeImportedHeadKeyframes(tx), { alarmScheduling: true });
  const due = await keyframedDocuments(whole);
  expect(due.length).toBeGreaterThan(1);
  expect(await keyframedDocuments(stepped)).toEqual([]);
  const beyond: string[] = [];
  await prepareInSteps(stepped, { maxBytes: 1, maxDocuments: 1_000 }, async (step) => {
    for (const documentId of await keyframedDocuments(stepped))
      if (step.through === null || documentId > step.through) beyond.push(documentId);
  });
  expect(beyond).toEqual([]);
  expect(await keyframedDocuments(stepped)).toEqual(due);
  const charges: number[] = [];
  await stepped.transaction(
    (tx) => writeImportedHeadKeyframes(tx, (bytes) => charges.push(bytes)),
    { alarmScheduling: true },
  );
  expect(charges).toEqual([]);
});

test("an imported page's history names a teammate's edits as an imported contributor", async () => {
  await seedSource();
  const { batches } = await buildBrainImportManifest(source, {
    ownerLocalIds: [OWNER_LOCAL],
    batchBytes: 256 * 1024,
  });
  const cloud = await freshDb();
  const cloudBrainId = randomUUID();
  await importInto(cloud, cloudBrainId, batches);
  const cloudStorage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db: cloud,
    brainId: cloudBrainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
  });
  onTestFinished(async () => {
    await cloudStorage.collaborationPersistence.drain?.(5000);
  });
  const teammate = importedContributorId(OTHER_LOCAL);

  const { entries } = await cloudStorage.historyStore.listHistory({
    doc: 'notes',
    limit: 50,
    offset: 0,
  });

  const credited = entries.flatMap((entry) =>
    entry.contributors.filter((contributor) => contributor.createdBy?.userId === teammate),
  );
  expect(credited.length).toBeGreaterThan(0);
  expect(credited.map((contributor) => contributor.createdBy?.name)).toEqual(
    credited.map(() => 'Imported contributor'),
  );
});

test('an erased imported page keeps the contributor Sync to cloud registered as its creator', async () => {
  const { notesId } = await seedSource();
  const brainId = (await source.query<{ brain_id: string }>('SELECT brain_id FROM brains')).rows[0]
    ?.brain_id;
  await source.query(
    `INSERT INTO catalog_events
       (event_id, brain_id, doc_id, op, from_name, to_name, session, actor_timestamp,
        principal_id, actor_connection_type)
     VALUES (?, ?, ?, 'create', NULL, 'notes', 'local', 1, ?, 'desktop')`,
    [randomUUID(), brainId, notesId, OTHER_LOCAL],
  );
  const { batches } = await buildBrainImportManifest(source, {
    ownerLocalIds: [OWNER_LOCAL],
    batchBytes: 256 * 1024,
  });
  const cloud = await freshDb();
  const cloudBrainId = randomUUID();
  await importInto(cloud, cloudBrainId, batches);
  const contributor = importedContributorId(OTHER_LOCAL);
  expect(
    (
      await cloud.query<{ source: string }>(
        'SELECT source FROM principals WHERE principal_id = ?',
        [contributor],
      )
    ).rows,
  ).toEqual([{ source: 'local-import' }]);

  expect(await eraseDeletedPage(cloud, notesId, cloudBrainId)).toBe('erased');

  expect(
    (
      await cloud.query<{ created_by: string | null }>(
        'SELECT created_by FROM erased_items WHERE item_id = ?',
        [notesId],
      )
    ).rows,
  ).toEqual([{ created_by: contributor }]);
});

test('wiping an aborted import keeps the stored assets and the running storage total', async () => {
  const db = await freshDb();
  const brainId = randomUUID();
  await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'project']);
  await db.query(
    "INSERT INTO folders (folder_id, brain_id, parent_folder_id, name, name_fold) VALUES ('f', ?, NULL, 'notes', 'notes')",
    [brainId],
  );
  await db.query(
    "INSERT INTO docs (doc_id, brain_id, parent_folder_id, name, current_epoch, created_at) VALUES ('d', ?, 'f', 'pricing', 'e', 1)",
    [brainId],
  );
  const sha = 'a'.repeat(64);
  await db.query(
    `INSERT INTO assets (asset_id, brain_id, parent_folder_id, name, name_fold, ext, sha256,
       stored_key, byte_length, content_type, uploaded_by)
     VALUES ('a', ?, NULL, 'photo.png', 'photo.png', 'png', ?, ?, 7, 'image/png', 'principal')`,
    [brainId, sha, `assets/sha256-${sha}.png`],
  );
  await db.query(
    'INSERT INTO stored_objects (brain_id, stored_key, byte_length) VALUES (?, ?, 7)',
    [brainId, `assets/sha256-${sha}.png`],
  );
  await db.query('UPDATE brains SET committed_asset_bytes = 7 WHERE brain_id = ?', [brainId]);

  await db.transaction((tx) => wipeBrainImport(tx, { brainId }));

  expect((await db.query('SELECT count(*) AS n FROM docs')).rows).toEqual([{ n: 0 }]);
  expect((await db.query('SELECT asset_id FROM assets')).rows).toEqual([{ asset_id: 'a' }]);
  expect((await db.query('SELECT stored_key, byte_length FROM stored_objects')).rows).toEqual([
    { stored_key: `assets/sha256-${sha}.png`, byte_length: 7 },
  ]);
  expect((await db.query('SELECT committed_asset_bytes FROM brains')).rows).toEqual([
    { committed_asset_bytes: 7 },
  ]);
});

test('an import is refused into a brain that already has documents', async () => {
  await seedSource();
  await expect(source.transaction((tx) => assertBrainImportTargetEmpty(tx))).rejects.toBeInstanceOf(
    BrainImportRefusedError,
  );
});

test('a tampered update fails receipt comparison', async () => {
  await seedSource();
  const { batches } = await buildBrainImportManifest(source, { ownerLocalIds: [OWNER_LOCAL] });
  const cloud = await freshDb();
  const scratch = await freshDb();
  const brainId = randomUUID();
  await importInto(scratch, brainId, batches);
  const tampered = batches.map((batch) =>
    batch.table === 'doc_updates'
      ? { ...batch, rows: batch.rows.map((row) => ({ ...row, session: 'tampered' })) }
      : batch,
  );
  await importInto(cloud, brainId, tampered);
  const expected = await scratch.transaction((tx) => computeBrainImportReceipt(tx));
  const actual = await cloud.transaction((tx) => computeBrainImportReceipt(tx));
  expect(diffBrainImportReceipts(expected, actual).length).toBeGreaterThan(0);
});

test('an import refuses a document log that starts above seq 1 or skips a seq', async () => {
  const { notesId } = await seedSource();
  const { manifest, batches } = await buildBrainImportManifest(source, {
    ownerLocalIds: [OWNER_LOCAL],
  });
  const withoutNotesRow = (seq: number) =>
    batches.map((batch) =>
      batch.table === 'doc_updates'
        ? { ...batch, rows: batch.rows.filter((row) => row.doc_id !== notesId || row.seq !== seq) }
        : batch,
    );
  for (const missing of [1, 2]) {
    const refused = {
      name: 'ProjectImportRefusedError',
      code: 'invalid-record',
      details: { field: 'sequence' },
    };
    await expect(
      computeExpectedImportReceipt(manifest, withoutNotesRow(missing), {
        ownerSubject: OWNER_SUBJECT,
      }),
    ).rejects.toMatchObject(refused);
    await expect(
      importInto(await freshDb(), randomUUID(), withoutNotesRow(missing)),
    ).rejects.toMatchObject(refused);
  }
});

test('an import refuses a document update whose bytes are longer than its byteLength as a broken rule of the brain’s data, naming the record', async () => {
  await seedSource();
  const { batches } = await buildBrainImportManifest(source, { ownerLocalIds: [OWNER_LOCAL] });
  const oversized = batches.map((batch) =>
    batch.table === 'doc_updates'
      ? {
          ...batch,
          rows: batch.rows.map((row, index) => (index === 1 ? { ...row, total_bytes: 1 } : row)),
        }
      : batch,
  );
  const refused = await importInto(await freshDb(), randomUUID(), oversized).catch(
    (error: unknown) => error,
  );
  expect(refused).toMatchObject({
    code: 'batch-rejected',
    message: expect.stringContaining("breaks a rule of the brain's data"),
  });
  expect((refused as { details?: unknown }).details).toEqual({ recordIndex: 1 });
});

test('an export carries only live comments and an import refuses a comment row marked deleted', async () => {
  await seedSource();
  await source.query(
    "UPDATE comment_messages SET deleted_at = 20, deleted_by = ? WHERE message_id = 'm2'",
    [OWNER_LOCAL],
  );
  await source.query(
    "UPDATE comment_threads SET deleted_at = 21, deleted_by = ? WHERE thread_id = 't-private-other'",
    [OTHER_LOCAL],
  );
  const { batches } = await buildBrainImportManifest(source, { ownerLocalIds: [OWNER_LOCAL] });
  const exported = (table: string, column: string) =>
    batches
      .filter((batch) => batch.table === table)
      .flatMap((batch) => batch.rows.map((row) => row[column]))
      .sort();
  expect(exported('comment_threads', 'thread_id')).toEqual(['t-shared']);
  expect(exported('comment_messages', 'message_id')).toEqual(['m0', 'm1']);

  for (const [table, column, value] of [
    ['comment_threads', 'deleted_at', 30],
    ['comment_messages', 'deleted_by', OWNER_LOCAL],
  ] as const) {
    const marked = batches.map((batch) =>
      batch.table === table
        ? { ...batch, rows: batch.rows.map((row) => ({ ...row, [column]: value })) }
        : batch,
    );
    await expect(importInto(await freshDb(), randomUUID(), marked)).rejects.toMatchObject({
      name: 'ProjectImportRefusedError',
      code: 'invalid-record',
      details: { recordIndex: 0 },
    });
  }
});

test('import maps the member an agent wrote a catalog event for', async () => {
  const { notesId } = await seedSource();
  const brainId = (await source.query<{ brain_id: string }>('SELECT brain_id FROM brains')).rows[0]
    ?.brain_id;
  const events = new Map([
    ['owner', { eventId: randomUUID(), principalId: OWNER_LOCAL }],
    ['other', { eventId: randomUUID(), principalId: OTHER_LOCAL }],
    ['none', { eventId: randomUUID(), principalId: null }],
  ]);
  for (const { eventId, principalId } of events.values())
    await source.query(
      `INSERT INTO catalog_events
         (event_id, brain_id, doc_id, op, from_name, to_name, session, actor_timestamp,
          principal_id, actor_connection_type, actor_session_name)
       VALUES (?, ?, ?, 'rename', 'draft', 'notes', 'run', 1, ?, 'desktop_acp_mcp', 'Claude Code')`,
      [eventId, brainId, notesId, principalId],
    );
  const { batches } = await buildBrainImportManifest(source, {
    ownerLocalIds: [OWNER_LOCAL],
    batchBytes: 256 * 1024,
  });
  const cloud = await freshDb();
  await importInto(cloud, randomUUID(), batches);

  const imported = async (label: string) =>
    (
      await cloud.query<{ principal_id: string | null; actor_session_name: string | null }>(
        'SELECT principal_id, actor_session_name FROM catalog_events WHERE event_id = ?',
        [events.get(label)?.eventId],
      )
    ).rows;
  expect(await imported('owner')).toEqual([
    { principal_id: OWNER_SUBJECT, actor_session_name: 'Claude Code' },
  ]);
  expect(await imported('other')).toEqual([
    { principal_id: importedContributorId(OTHER_LOCAL), actor_session_name: 'Claude Code' },
  ]);
  expect(await imported('none')).toEqual([
    { principal_id: null, actor_session_name: 'Claude Code' },
  ]);
});

test.each([
  {
    page: 'whose current text is one byte over the page line',
    write: (doc: Y.Doc) =>
      doc.getText('source').insert(0, 'x'.repeat(DOCUMENT_OPEN_BYTE_LIMIT + 1)),
    refused: 'page limit',
  },
  {
    page: 'whose text fits but whose encoded history is over the document state limit',
    write: (doc: Y.Doc) => {
      doc.getText('source').insert(0, '# Heavy\n');
      doc.getMap('metadata').set('payload', 'x'.repeat(MAX_DOCUMENT_STATE_BYTES));
    },
    refused: 'document state limit',
  },
  {
    page: 'whose current text is exactly the page line',
    write: (doc: Y.Doc) => doc.getText('source').insert(0, 'x'.repeat(DOCUMENT_OPEN_BYTE_LIMIT)),
    refused: null,
  },
])(
  'an import of a page $page is refused by name only when it cannot stay a page',
  async ({ write, refused }) => {
    const created = await sourceStorage.docRegistry.create('guides/large');
    const epoch = sourceStorage.docRegistry.currentEpochForName('guides/large');
    if (!created.ok || !epoch) throw new Error('fixture create failed');
    const doc = new Y.Doc();
    write(doc);
    await appendUpdate(created.id, epoch, 1, Y.encodeStateAsUpdate(doc), OWNER_LOCAL);
    doc.destroy();
    const { manifest, batches } = await buildBrainImportManifest(source, {
      ownerLocalIds: [OWNER_LOCAL],
    });

    const cloud = await freshDb();
    await importInto(cloud, randomUUID(), batches);
    const receipt = cloud.transaction((tx) => computeBrainImportReceipt(tx));
    const expected = computeExpectedImportReceipt(manifest, batches, {
      ownerSubject: OWNER_SUBJECT,
    });

    if (refused === null) {
      await expect(receipt).resolves.toMatchObject({ counts: { docs: 1 } });
      await expect(expected).resolves.toMatchObject({ counts: { docs: 1 } });
      return;
    }
    const refusal = {
      name: 'ProjectImportRefusedError',
      code: 'document-too-large',
      message: expect.stringContaining(refused),
      details: { path: 'guides/large.md' },
    };
    await expect(receipt).rejects.toMatchObject(refusal);
    await expect(expected).rejects.toMatchObject(refusal);
  },
);

test('export then import keeps every link and its catalog events, and the receipt covers the links', async () => {
  const linked = await buildLinkedImportSource();
  const exportedEvents = linked.batches
    .filter((batch) => batch.table === 'catalog_events')
    .flatMap((batch) => batch.rows)
    .filter((row) => row.symlink_id !== null && row.symlink_id !== undefined);
  expect(exportedEvents).toHaveLength(linked.liveLinkEvents.length);
  expect(exportedEvents.every((row) => row.doc_id === null && row.folder_id === null)).toBe(true);
  expect(exportedEvents.map((row) => row.symlink_id)).not.toContain(linked.removedSymlinkId);
  expect(linked.manifest.counts.symlinks).toBe(6);

  const cloud = await freshDb();
  const brainId = randomUUID();
  await importInto(cloud, brainId, linked.batches);
  await expectLinksImported(linked, async (sql) => (await cloud.query<ImportLinkRow>(sql)).rows);

  const receipt = await cloud.transaction((tx) => computeBrainImportReceipt(tx));
  expect(receipt.counts.symlinks).toBe(6);
  const expected = await computeExpectedImportReceipt(linked.manifest, linked.batches, {
    ownerSubject: OWNER_SUBJECT,
    now: 1_700_000_100_000,
  });
  expect(diffBrainImportReceipts(expected, receipt)).toEqual([]);
  await cloud.query("UPDATE symlinks SET target = 'elsewhere' WHERE name = 'notes'");
  const changed = await cloud.transaction((tx) => computeBrainImportReceipt(tx));
  expect(changed.digest).not.toBe(receipt.digest);

  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db: cloud,
    brainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
  });
  const lease = await storage.lease.acquire();
  try {
    expect(storage.docRegistry.resolveLinkedPath('.claude/skills/s/SKILL')).toBe(
      '.agents/skills/s/SKILL',
    );
  } finally {
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
  }
});

test.each([
  ['into a reserved folder', '.openknowledge', 'reserved-path'],
  ['out of the project', '../elsewhere', 'invalid-record'],
  ['with a backslash', 'notes\\x', 'invalid-record'],
])('an import refuses a link whose target points %s', async (_label, target, code) => {
  const linked = await buildLinkedImportSource();
  const batches = linked.batches.map((batch) =>
    batch.table === 'symlinks'
      ? {
          ...batch,
          rows: batch.rows.map((row) => (row.name === 'notes' ? { ...row, target } : row)),
        }
      : batch,
  );

  await expect(importInto(await freshDb(), randomUUID(), batches)).rejects.toMatchObject({
    name: 'ProjectImportRefusedError',
    code,
  });
});

async function exportedDocumentWithId(docId: string): Promise<readonly BrainImportBatch[]> {
  const created = await sourceStorage.docRegistry.create('draft');
  if (!created.ok) throw new Error('fixture create failed');
  const { batches } = await buildBrainImportManifest(source, { ownerLocalIds: [OWNER_LOCAL] });
  return batches.map((batch) => ({
    ...batch,
    rows: batch.rows.map((row) => (row.doc_id === created.id ? { ...row, doc_id: docId } : row)),
  }));
}

test('public import refuses a new document ID that is not a safe key segment, and copy can carry it', async () => {
  const docId = '.';
  const batches = await exportedDocumentWithId(docId);
  const target = await freshDb();

  await expect(importInto(target, randomUUID(), batches)).rejects.toMatchObject({
    code: 'invalid-record',
    details: { field: 'id' },
    message: expect.stringContaining('one safe archive key segment'),
  });
  expect((await target.query('SELECT doc_id FROM docs')).rows).toEqual([]);

  const copy = await freshDb();
  await importInto(copy, randomUUID(), batches, 'carry');
  expect((await copy.query('SELECT doc_id FROM docs')).rows).toEqual([{ doc_id: docId }]);
});

test('internal copy preserves a stored document ID above the new public import limit', async () => {
  const docId = '🧭'.repeat(513);
  const batches = await exportedDocumentWithId(docId);
  const target = await freshDb();
  await importInto(target, randomUUID(), batches, 'carry');
  expect((await target.query('SELECT doc_id FROM docs')).rows).toEqual([{ doc_id: docId }]);
});

test('an import refuses a brain holding two pages that a Mac folds onto one name, as Straße and strasse', async () => {
  const kept = await sourceStorage.docRegistry.create('strasse');
  const renamed = await sourceStorage.docRegistry.create('draft');
  if (!kept.ok || !renamed.ok) throw new Error('fixture create failed');
  await source.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['Straße.md', renamed.id]);
  const { batches } = await buildBrainImportManifest(source, { ownerLocalIds: [OWNER_LOCAL] });

  await expect(importInto(await freshDb(), randomUUID(), batches)).rejects.toMatchObject({
    name: 'ProjectImportRefusedError',
    code: 'invalid-record',
    message: expect.stringMatching(
      /^(Straße\.md differs from strasse\.md|strasse\.md differs from Straße\.md) only in letter case or Unicode form, so the two can't share a folder$/,
    ),
    details: { reason: 'case-clash' },
  });
});

test.each([
  ['notes.md', 'notes.mdx'],
  ['README', 'README.md'],
])(
  'an import refuses two documents in one folder, %s and %s, that share a name apart from the extension',
  async (first, second) => {
    const kept = await sourceStorage.docRegistry.create('kept');
    const renamed = await sourceStorage.docRegistry.create('renamed');
    if (!kept.ok || !renamed.ok) throw new Error('fixture create failed');
    await source.query('UPDATE docs SET name = ? WHERE doc_id = ?', [first, kept.id]);
    await source.query('UPDATE docs SET name = ? WHERE doc_id = ?', [second, renamed.id]);
    const { batches } = await buildBrainImportManifest(source, { ownerLocalIds: [OWNER_LOCAL] });

    await expect(importInto(await freshDb(), randomUUID(), batches)).rejects.toMatchObject({
      name: 'ProjectImportRefusedError',
      code: 'invalid-record',
      message: expect.stringMatching(
        new RegExp(
          `^(${RegExp.escape(second)} and ${RegExp.escape(first)}|${RegExp.escape(first)} and ${RegExp.escape(second)}) have the same name apart from the extension, so the two documents can't share a folder$`,
        ),
      ),
      details: {
        reason: 'name-collision',
        path: expect.stringMatching(
          new RegExp(`^(${RegExp.escape(first)}|${RegExp.escape(second)})$`),
        ),
      },
    });
  },
);

test('an import keeps Notes.md beside notes.mdx, two pages the catalog creates side by side', async () => {
  const upper = await sourceStorage.docRegistry.create('Notes');
  const lower = await sourceStorage.docRegistry.create('notes', '.mdx');
  if (!upper.ok || !lower.ok) throw new Error('fixture create failed');
  const { batches } = await buildBrainImportManifest(source, { ownerLocalIds: [OWNER_LOCAL] });
  const target = await freshDb();

  await importInto(target, randomUUID(), batches);

  const names = await target.query<{ name: string }>(
    'SELECT name FROM docs WHERE deleted_at IS NULL ORDER BY name',
  );
  expect(names.rows.map((row) => row.name)).toEqual(['Notes.md', 'notes.mdx']);
});

test('an import keeps a page and a text file in one folder whose names differ apart from the extension', async () => {
  const page = await sourceStorage.docRegistry.create('notes');
  const text = await sourceStorage.docRegistry.create('readme');
  if (!page.ok || !text.ok) throw new Error('fixture create failed');
  await source.query('UPDATE docs SET name = ? WHERE doc_id = ?', ['README', text.id]);
  const { batches } = await buildBrainImportManifest(source, { ownerLocalIds: [OWNER_LOCAL] });
  const target = await freshDb();

  await importInto(target, randomUUID(), batches);

  const names = await target.query<{ name: string }>(
    'SELECT name FROM docs WHERE deleted_at IS NULL ORDER BY name',
  );
  expect(names.rows.map((row) => row.name)).toEqual(['README', 'notes.md']);
});

test.each(['.md', '.mdx'])(
  'an import refuses a page named only its extension, %s, naming the path',
  async (name) => {
    const created = await sourceStorage.docRegistry.create('draft');
    if (!created.ok) throw new Error('fixture create failed');
    await source.query('UPDATE docs SET name = ? WHERE doc_id = ?', [name, created.id]);
    const { batches } = await buildBrainImportManifest(source, { ownerLocalIds: [OWNER_LOCAL] });

    await expect(importInto(await freshDb(), randomUUID(), batches)).rejects.toMatchObject({
      name: 'ProjectImportRefusedError',
      code: 'invalid-record',
      message: notOneName(name),
      details: invalidName(name),
    });
  },
);

const notOneName = (path: string) =>
  `${path} can't be imported: a page, folder or link name can't be empty, . or .. (not counting a page's extension) or contain a slash, backslash or NUL character. Rename it and try again.`;
const reservedName = (path: string) =>
  `${path} uses a name OpenKnowledge reserves, so it can't be imported. Rename it and try again.`;
const insideReservedFolder = (path: string, folder: string) =>
  `${path} is inside ${folder}, a root folder reserved for the app, so it can't be imported. Rename that folder and try again.`;
const credentialsName = (path: string) =>
  `${path} has a credentials name, which stays on the computer it came from`;
const invalidName = (path: string) => ({ path, reason: 'invalid-path', field: 'name' });

test.each([
  [
    'a page named __system__',
    'docs',
    '__system__',
    'reserved-path',
    { path: '__system__.md' },
    reservedName('__system__.md'),
  ],
  [
    'a folder named .openknowledge',
    'folders',
    '.openknowledge',
    'reserved-path',
    { path: '.openknowledge' },
    reservedName('.openknowledge'),
  ],
  [
    'a folder named .openknowledge followed by a bidi override',
    'folders',
    '.openknowledge\u202E',
    'reserved-path',
    { path: '.openknowledge\u202E' },
    reservedName('.openknowledge\\u202e'),
  ],
  [
    'a page inside a folder named __skill__',
    'folders',
    '__skill__',
    'reserved-path',
    { path: '__skill__/draft.md' },
    insideReservedFolder('__skill__/draft.md', '__skill__/'),
  ],
  [
    'a folder named .git',
    'folders',
    '.git',
    'reserved-path',
    { path: '.git' },
    reservedName('.git'),
  ],
  [
    'a page named .env',
    'docs',
    '.env',
    'secret-path',
    { path: '.env.md' },
    credentialsName('.env.md'),
  ],
  [
    'a page whose credentials name holds a bidi override',
    'docs',
    '.env.\u202E',
    'secret-path',
    { path: '.env.\u202E.md' },
    credentialsName('.env.\\u202e.md'),
  ],
  ['a page named ..', 'docs', '..', 'invalid-record', invalidName('...md'), notOneName('...md')],
  ['a page named .', 'docs', '.', 'invalid-record', invalidName('..md'), notOneName('..md')],
  ['a folder named ..', 'folders', '..', 'invalid-record', invalidName('..'), notOneName('..')],
  [
    'a page whose name holds a backslash',
    'docs',
    'notes\\x',
    'invalid-record',
    invalidName('notes\\x.md'),
    notOneName('notes\\x.md'),
  ],
  [
    'a page whose name holds a slash',
    'docs',
    'a/b',
    'invalid-record',
    invalidName('a/b.md'),
    notOneName('a/b.md'),
  ],
  [
    'a page whose name holds a NUL',
    'docs',
    'a\0b',
    'invalid-record',
    invalidName('a\0b.md'),
    notOneName('a\\u0000b.md'),
  ],
  [
    'a page whose name holds a C1 control and a bidi override',
    'docs',
    'a\u0085\u202E/b',
    'invalid-record',
    invalidName('a\u0085\u202E/b.md'),
    notOneName('a\\u0085\\u202e/b.md'),
  ],
] as const)(
  'an import refuses %s while applying its rows, naming the path',
  async (_label, table, name, code, details, message) => {
    const created = await sourceStorage.docRegistry.create(
      table === 'docs' ? 'draft' : 'guides/draft',
    );
    if (!created.ok) throw new Error('fixture create failed');
    if (table === 'docs')
      await source.query('UPDATE docs SET name = ? WHERE doc_id = ?', [`${name}.md`, created.id]);
    else await source.query("UPDATE folders SET name = ? WHERE name = 'guides'", [name]);
    const { batches } = await buildBrainImportManifest(source, {
      ownerLocalIds: [OWNER_LOCAL],
    });

    await expect(importInto(await freshDb(), randomUUID(), batches)).rejects.toMatchObject({
      name: 'ProjectImportRefusedError',
      code,
      message,
      details,
    });
  },
);

test('an import refuses a link whose name holds a slash, naming the link', async () => {
  const linked = await buildLinkedImportSource();
  const batches = linked.batches.map((batch) =>
    batch.table === 'symlinks'
      ? {
          ...batch,
          rows: batch.rows.map((row) => (row.name === 'notes' ? { ...row, name: 'a/b' } : row)),
        }
      : batch,
  );

  await expect(importInto(await freshDb(), randomUUID(), batches)).rejects.toMatchObject({
    name: 'ProjectImportRefusedError',
    code: 'invalid-record',
    message: notOneName('a/b'),
    details: invalidName('a/b'),
  });
});

test.each([
  ['in its name', 'symlinks', 'notes'],
  ['in a folder above it', 'folders', '.claude'],
] as const)('an import refuses a link whose path holds .. %s', async (_label, table, renamed) => {
  const linked = await buildLinkedImportSource();
  const batches = linked.batches.map((batch) =>
    batch.table === table
      ? {
          ...batch,
          rows: batch.rows.map((row) => (row.name === renamed ? { ...row, name: 'v1..2' } : row)),
        }
      : batch,
  );

  await expect(importInto(await freshDb(), randomUUID(), batches)).rejects.toMatchObject({
    name: 'ProjectImportRefusedError',
    code: 'invalid-record',
    message: 'An imported link is refused (invalid-path)',
  });
});

async function sourceBatches(): Promise<BrainImportBatch[]> {
  return (await buildBrainImportManifest(source, { ownerLocalIds: [OWNER_LOCAL] })).batches;
}

async function renamedInSource(table: 'folders' | 'docs', from: string, to: string) {
  await source.query(`UPDATE ${table} SET name = ?, name_fold = ? WHERE name = ?`, [
    to,
    to.normalize('NFC'),
    from,
  ]);
}

async function createdInSource(...names: string[]): Promise<void> {
  for (const name of names) {
    const created = await sourceStorage.docRegistry.create(name);
    if (!created.ok) throw new Error(`fixture create of ${name} failed`);
  }
}

const CATALOG_ROWS = {
  folders:
    'SELECT folder_id, parent_folder_id, name, name_fold, created_at FROM folders ORDER BY folder_id',
  docs: 'SELECT doc_id, parent_folder_id, name, name_fold, created_at FROM docs ORDER BY doc_id',
  symlinks:
    'SELECT symlink_id, parent_folder_id, name, target, created_at FROM symlinks ORDER BY symlink_id',
} as const;

async function catalogRows(db: NodeBrainDb): Promise<Record<string, unknown[]>> {
  const rows: Record<string, unknown[]> = {};
  for (const [table, sql] of Object.entries(CATALOG_ROWS)) rows[table] = (await db.query(sql)).rows;
  return rows;
}

function relinked(batches: readonly BrainImportBatch[], name: string, target: string) {
  return batches.map((batch) =>
    batch.table === 'symlinks'
      ? { ...batch, rows: batch.rows.map((row) => (row.name === name ? { ...row, target } : row)) }
      : batch,
  );
}

test.each([
  {
    kept: 'a folder named .ok that holds a template page',
    refused: 'reserved-path',
    batches: async () => {
      await createdInSource('legacy/templates/meeting');
      await renamedInSource('folders', 'legacy', '.ok');
      return sourceBatches();
    },
  },
  {
    kept: 'a page whose name starts like a key file',
    refused: 'secret-path',
    batches: async () => {
      await createdInSource('ops/rotation');
      await renamedInSource('docs', 'rotation.md', 'id_rsa rotation.md');
      return sourceBatches();
    },
  },
  {
    kept: 'two pages a Mac folds onto one name, as Straße and strasse',
    refused: 'invalid-record',
    batches: async () => {
      await createdInSource('strasse', 'draft');
      await renamedInSource('docs', 'draft.md', 'Straße.md');
      return sourceBatches();
    },
  },
  {
    kept: 'a page whose name holds a backslash',
    refused: 'invalid-record',
    batches: async () => {
      await createdInSource('notes/draft');
      await renamedInSource('docs', 'draft.md', 'a\\b.md');
      return sourceBatches();
    },
  },
  {
    kept: 'a page created at a fraction of a millisecond',
    refused: 'invalid-record',
    batches: async () => {
      await createdInSource('notes/draft');
      await source.query("UPDATE docs SET created_at = 1.5 WHERE name = 'draft.md'");
      return sourceBatches();
    },
  },
  {
    kept: 'a link into a folder named git~1',
    refused: 'reserved-path',
    batches: async () => relinked((await buildLinkedImportSource()).batches, 'notes', 'git~1'),
  },
] as const)(
  'a user import refuses $kept, and a brain copy carries it as its source holds it',
  async ({ batches: build, refused }) => {
    const batches = await build();
    const linked = batches.some((batch) => batch.table === 'symlinks');
    const kept = linked ? undefined : await catalogRows(source);

    await expect(importInto(await freshDb(), randomUUID(), batches)).rejects.toMatchObject({
      name: 'ProjectImportRefusedError',
      code: refused,
    });
    const copy = await freshDb();
    await importInto(copy, randomUUID(), batches, 'carry');

    const carried = await catalogRows(copy);
    if (kept !== undefined) expect(carried).toEqual(kept);
    else
      expect(carried.symlinks).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: 'notes', target: 'git~1' })]),
      );
  },
);

test('an import refuses an archive whose pages still carry the extension column', async () => {
  const created = await sourceStorage.docRegistry.create('draft');
  if (!created.ok) throw new Error('fixture create failed');
  const built = await buildBrainImportManifest(source, { ownerLocalIds: [OWNER_LOCAL] });
  const batches = built.batches.map((batch) =>
    batch.table === 'docs'
      ? { ...batch, rows: batch.rows.map((row) => ({ ...row, extension: null })) }
      : batch,
  );

  await expect(importInto(await freshDb(), randomUUID(), batches)).rejects.toMatchObject({
    name: 'ProjectImportRefusedError',
    code: 'invalid-record',
    message: expect.stringMatching(/^document record \d+: extension is not part of this record$/),
  });
});

async function applyFolders(rows: BrainImportBatch['rows']): Promise<NodeBrainDb> {
  const cloud = await freshDb();
  const brainId = randomUUID();
  await cloud.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [brainId, 'Cloud']);
  const context = {
    brainId,
    principals: { ownerSubject: OWNER_SUBJECT, ownerLocalIds: normalizeOwnerLocalIds([]) },
  };
  await cloud.transaction((tx) =>
    applyBrainImportBatch(tx, { formatVersion: 1, table: 'folders', rows }, context),
  );
  return cloud;
}

function folderRow(folderId: string, name: string): BrainImportBatch['rows'][number] {
  return {
    folder_id: folderId,
    parent_folder_id: null,
    name,
    name_fold: name.toLowerCase(),
    content_modified_at: 1,
    created_at: 1,
    updated_at: 1,
  };
}

test('an import refuses a record that repeats an ID the batch already holds, naming the record, and applies none of the batch', async () => {
  const folderId = randomUUID();
  const refused = applyFolders([folderRow(folderId, 'Plans'), folderRow(folderId, 'Notes')]);
  await expect(refused).rejects.toMatchObject({
    code: 'batch-rejected',
    message:
      'This record repeats one the import already supplied: the same ID, or the same name in its folder',
    details: { recordIndex: 1 },
  });
  const cloud = opened.at(-1);
  expect((await cloud?.query('SELECT count(*) AS n FROM folders'))?.rows).toEqual([{ n: 0 }]);
});

test('an import refuses a folder that repeats a name its parent already holds under another ID, naming the record', async () => {
  const refused = applyFolders([
    folderRow(randomUUID(), 'Plans'),
    folderRow(randomUUID(), 'Plans'),
  ]);
  await expect(refused).rejects.toMatchObject({
    code: 'batch-rejected',
    message:
      'This record repeats one the import already supplied: the same ID, or the same name in its folder',
    details: { recordIndex: 1 },
  });
});

test('an import refuses a folder whose name differs from a sibling only in letter case when both share a nameFold, with batch-rejected naming the record', async () => {
  const refused = applyFolders([
    { ...folderRow(randomUUID(), 'Plans'), name_fold: 'plans' },
    { ...folderRow(randomUUID(), 'plans'), name_fold: 'plans' },
  ]);
  await expect(refused).rejects.toMatchObject({
    code: 'batch-rejected',
    details: { recordIndex: 1 },
  });
});

test('an import refuses a value no column of the record holds, naming the record and the value but no record field', async () => {
  const refused = await applyFolders([
    folderRow(randomUUID(), 'Plans'),
    { ...folderRow(randomUUID(), 'Notes'), colour: 'blue' },
  ]).catch((error: unknown) => error);
  expect(refused).toMatchObject({
    code: 'invalid-record',
    message: 'folder record 1: colour is not part of this record',
  });
  expect((refused as { details?: unknown }).details).toEqual({ recordIndex: 1 });
});

const AFTER_9999 = Date.parse('9999-12-31T23:59:59.999Z') + 1;
const BEFORE_0000 = Date.parse('0000-01-01T00:00:00.000Z') - 1;

function withCreatedAt(
  batches: readonly BrainImportBatch[],
  table: 'docs' | 'folders' | 'symlinks',
  createdAt: number | null | 'absent',
): BrainImportBatch[] {
  return batches.map((batch) =>
    batch.table === table
      ? {
          ...batch,
          rows: batch.rows.map(({ created_at: _createdAt, ...row }) =>
            createdAt === 'absent' ? row : { ...row, created_at: createdAt },
          ),
        }
      : batch,
  );
}

test.each([
  ['a page created after 9999', 'docs', AFTER_9999, 'notes/draft.md'],
  ['a page created before the year 0000', 'docs', BEFORE_0000, 'notes/draft.md'],
  ['a page with no creation time', 'docs', 'absent', 'notes/draft.md'],
  ['a page whose creation time is null', 'docs', null, 'notes/draft.md'],
  ['a page created at a fraction of a millisecond', 'docs', 1.5, 'notes/draft.md'],
  ['a folder created after 9999', 'folders', AFTER_9999, 'notes'],
] as const)(
  'an import refuses %s, naming it, since no listing can answer its time',
  async (_label, table, createdAt, path) => {
    const created = await sourceStorage.docRegistry.create('notes/draft');
    if (!created.ok) throw new Error('fixture create failed');
    const { batches } = await buildBrainImportManifest(source, { ownerLocalIds: [OWNER_LOCAL] });

    await expect(
      importInto(await freshDb(), randomUUID(), withCreatedAt(batches, table, createdAt)),
    ).rejects.toMatchObject({
      code: 'invalid-record',
      message: expect.stringContaining('creation time'),
      details: { path, reason: 'invalid-created-at', field: 'createdAt' },
    });
  },
);

test('an import refuses a link created after 9999, naming it', async () => {
  const linked = await buildLinkedImportSource();
  const batches = linked.batches.map((batch) =>
    batch.table === 'symlinks'
      ? {
          ...batch,
          rows: batch.rows.map((row) =>
            row.name === 'b.md' ? { ...row, created_at: AFTER_9999 } : row,
          ),
        }
      : batch,
  );

  await expect(importInto(await freshDb(), randomUUID(), batches)).rejects.toMatchObject({
    code: 'invalid-record',
    message: expect.stringContaining('creation time'),
    details: { path: 'docs/b.md', reason: 'invalid-created-at', field: 'createdAt' },
  });
});

test('an import keeps a creation time before 1970 that a listing can answer', async () => {
  const created = await sourceStorage.docRegistry.create('notes/draft');
  if (!created.ok) throw new Error('fixture create failed');
  const { batches } = await buildBrainImportManifest(source, { ownerLocalIds: [OWNER_LOCAL] });
  const cloud = await freshDb();

  await importInto(cloud, randomUUID(), withCreatedAt(batches, 'docs', -1));

  const { rows } = await cloud.query<{ created_at: number }>('SELECT created_at FROM docs');
  expect(rows).toEqual([{ created_at: -1 }]);
});

test('an import admits a page and a folder whose names hold .. inside a longer name', async () => {
  const created = await sourceStorage.docRegistry.create('a..b/v1..2');
  if (!created.ok) throw new Error('fixture create failed');
  const { batches } = await buildBrainImportManifest(source, { ownerLocalIds: [OWNER_LOCAL] });
  const cloud = await freshDb();
  const brainId = randomUUID();

  await importInto(cloud, brainId, batches);

  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db: cloud,
    brainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
  });
  onTestFinished(async () => {
    await storage.collaborationPersistence.drain?.(5000);
  });
  expect(storage.docRegistry.idForName('a..b/v1..2')).toBe(created.id);
});

async function seedImportedSkill(): Promise<{
  readonly baselineRef: string;
  readonly files: readonly { readonly path: string; readonly bytes: Uint8Array }[];
}> {
  const files = [
    { path: 'SKILL.md', bytes: new TextEncoder().encode('---\nname: pdf\n---\n# PDF\n') },
    { path: 'assets/logo.bin', bytes: new Uint8Array(600 * 1024).map((_, i) => i % 251) },
  ];
  const recorded = await sourceStorage.historyStore.recordArtifactVersion({
    subjectKey: 'skill-baseline:.agents/skills/pdf',
    path: '.agents/skills/pdf',
    createdBy: OWNER_LOCAL,
    files,
  });
  if (!recorded.ok) throw new Error('fixture baseline failed');
  await sourceStorage.skillImports.change(
    () => ({
      pdf: {
        source: 'acme/skills',
        skill: 'pdf',
        contentHash: 'c'.repeat(64),
        importedAt: '2026-11-01T00:00:00.000Z',
        importedBy: OWNER_LOCAL,
        baselineRef: recorded.version,
      },
    }),
    undefined,
  );
  return { baselineRef: recorded.version, files };
}

test('export then import carries an imported skill record and its installed version, which reads back by the record in the new brain', async () => {
  const { baselineRef, files } = await seedImportedSkill();
  const { manifest, batches } = await buildBrainImportManifest(source, {
    ownerLocalIds: [OWNER_LOCAL],
  });
  expect(manifest.counts.skill_imports).toBe(1);
  expect(manifest.counts.skill_baselines).toBe(1);
  expect(manifest.counts.skill_baseline_chunks).toBe(1);

  const cloud = await freshDb();
  const brainId = randomUUID();
  await importInto(cloud, brainId, batches);
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db: cloud,
    brainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
  });
  const records = await storage.skillImports.read();
  expect(records).toEqual({
    pdf: {
      source: 'acme/skills',
      skill: 'pdf',
      contentHash: 'c'.repeat(64),
      importedAt: '2026-11-01T00:00:00.000Z',
      importedBy: OWNER_SUBJECT,
      baselineRef,
    },
  });
  const baseline = await storage.historyStore.readArtifactVersionById({
    version: records.pdf?.baselineRef ?? '',
  });
  expect(baseline?.files).toEqual(files);
  expect(await storage.historyStore.revertableSkills([{ name: 'pdf', baselineRef }])).toEqual(
    new Set(['pdf']),
  );

  await cloud.transaction((tx) => wipeBrainImport(tx, { brainId }));
  expect((await cloud.query('SELECT count(*) AS n FROM skill_imports')).rows).toEqual([{ n: 0 }]);
  expect((await cloud.query('SELECT count(*) AS n FROM skill_baseline_chunks')).rows).toEqual([
    { n: 0 },
  ]);
  await cloud.transaction((tx) => assertBrainImportTargetEmpty(tx));
  const context = {
    brainId,
    principals: {
      ownerSubject: OWNER_SUBJECT,
      ownerLocalIds: normalizeOwnerLocalIds([OWNER_LOCAL]),
    },
  };
  for (const batch of batches)
    await cloud.transaction((tx) => applyBrainImportBatch(tx, batch, context));
  expect(Object.keys(await storage.skillImports.read())).toEqual(['pdf']);
});

test.each([
  [
    'a skill record that is not a valid record',
    'skill_imports',
    { entry_json: '{"source":1}' },
    'An imported skill record is not valid',
  ],
] as const)('an import refuses %s', async (_label, table, change, message) => {
  await seedImportedSkill();
  const { batches } = await buildBrainImportManifest(source, { ownerLocalIds: [OWNER_LOCAL] });
  const tampered = batches.map((batch) =>
    batch.table === table
      ? { ...batch, rows: batch.rows.map((row) => ({ ...row, ...change })) }
      : batch,
  );

  await expect(importInto(await freshDb(), randomUUID(), tampered)).rejects.toMatchObject({
    name: 'ProjectImportRefusedError',
    code: 'invalid-record',
    message,
  });
});
