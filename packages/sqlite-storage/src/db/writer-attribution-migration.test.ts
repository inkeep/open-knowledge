import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import type { LeaseHandle } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ARCHIVE_OFF } from '../archive/archive-mode.ts';
import {
  applyBrainImportBatch,
  assertBrainImportManifest,
  assertBrainImportTargetEmpty,
  sealBrainImport,
} from '../brain-import/apply.ts';
import { buildBrainImportManifest } from '../brain-import/export.ts';
import type { BrainImportBatch } from '../brain-import/format.ts';
import { importedContributorId, normalizeOwnerLocalIds } from '../brain-import/principals.ts';
import { computeBrainImportReceipt, diffBrainImportReceipts } from '../brain-import/receipt.ts';
import { ImportBatchCodec, ImportManifestCodec } from '../brain-import/records.ts';
import { createBrainStorageProviders } from '../brain-storage.ts';
import { insertUpdateFixture } from '../doclog/append.test-helper.ts';
import { applyLocalBrainMigrations } from './migrate.ts';
import { migrations } from './migrations.generated.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './open.ts';

const WRITER_COLUMNS = [
  'principal_id',
  'actor_client_id',
  'actor_connection_type',
  'actor_session_id',
  'actor_session_name',
];
const ATTRIBUTED_TABLES = [
  'doc_updates',
  'asset_versions',
  'catalog_events',
  'comment_threads',
  'comment_messages',
] as const;
const OWNER_LOCAL = 'local-11111111-1111-4111-8111-111111111111';
const OTHER_LOCAL = 'local-22222222-2222-4222-8222-222222222222';
const THIRD_LOCAL = 'local-33333333-3333-4333-8333-333333333333';
const OWNER_SUBJECT = 'CloudOwner000000000000000000AbCd';
const SHA = 'a'.repeat(64);
const THREAD = randomUUID();
const MESSAGES = [randomUUID(), randomUUID()] as const;

const dirs: string[] = [];
const handles: NodeBrainDb[] = [];
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const handle of handles.splice(0)) handle.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fileDb(): NodeBrainDb {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-writer-attribution-')));
  dirs.push(dir);
  const db = openNodeSqliteDb(join(dir, 'brain.sqlite'));
  handles.push(db);
  return db;
}

async function freshDb(): Promise<NodeBrainDb> {
  const db = openNodeSqliteDb(':memory:');
  handles.push(db);
  await applyLocalBrainMigrations(db);
  return db;
}

async function columnsOf(db: NodeBrainDb, table: string) {
  return (
    await db.query<{ name: string; type: string; notnull: number; dflt_value: unknown }>(
      `PRAGMA table_info(${table})`,
    )
  ).rows;
}

async function rowsOf(db: NodeBrainDb, table: string): Promise<Record<string, unknown>[]> {
  return (await db.query<Record<string, unknown>>(`SELECT * FROM ${table} ORDER BY rowid`)).rows;
}

async function openStorage(db: NodeBrainDb, brainId: string) {
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: `holder-${brainId}`,
    headMirrorTrailingMs: 1,
  });
  const lease: LeaseHandle = await storage.lease.acquire();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
  };
  cleanups.push(close);
  return { storage, close };
}

function textUpdate(text: string, base?: Y.Doc): { bytes: Uint8Array; doc: Y.Doc } {
  const doc = base ?? new Y.Doc();
  const before = Y.encodeStateVector(doc);
  doc.getText('source').insert(doc.getText('source').length, text);
  return { bytes: Y.encodeStateAsUpdate(doc, before), doc };
}

async function brainWithWriters(): Promise<{ db: NodeBrainDb; brainId: string }> {
  const db = fileDb();
  await applyLocalBrainMigrations(db);
  const brainId = randomUUID();
  const { storage, close } = await openStorage(db, brainId);
  const notes = await storage.docRegistry.create(storedDocumentPath('notes.md'));
  if (!notes.ok) throw new Error('fixture create failed');
  const epoch = storage.docRegistry.currentEpochForPath(storedDocumentPath('notes.md'));
  if (!epoch) throw new Error('fixture epoch missing');
  const first = textUpdate('# Notes\n');
  const second = textUpdate('From an agent.\n', first.doc);
  await storage.transactCanonical((tx) => {
    for (const [seq, bytes, principal] of [
      [1, first.bytes, OWNER_LOCAL],
      [2, second.bytes, OTHER_LOCAL],
    ] as const)
      insertUpdateFixture(tx, {
        docId: notes.id,
        epoch,
        seq,
        bytes,
        principal,
        session: `s-${seq}`,
        brainId,
        actorTimestamp: 1_700_000_000_000 + seq,
      });
  });
  second.doc.destroy();
  await close();

  await db.query(
    "INSERT INTO principals (principal_id, display_name, display_email, source) VALUES (?, 'Me', 'me@example.com', 'git-config'), (?, 'Teammate', NULL, 'git-config')",
    [OWNER_LOCAL, OTHER_LOCAL],
  );
  await db.query(
    `INSERT INTO comment_threads (thread_id, doc_id, target, visibility, created_by, status, created_at)
     VALUES (?, ?, '{"kind":"document"}', 'shared', ?, 'open', 10)`,
    [THREAD, notes.id, OWNER_LOCAL],
  );
  await db.query(
    `INSERT INTO comment_messages (message_id, thread_id, created_by, body, created_at)
     VALUES (?, ?, ?, 'Looks good', 10)`,
    [MESSAGES[0], THREAD, OWNER_LOCAL],
  );
  await db.query(
    `INSERT INTO assets (asset_id, brain_id, name, name_fold, ext, sha256, byte_length, content_type, uploaded_by)
     VALUES ('ast-logo', ?, 'logo.png', 'logo.png', 'png', ?, 3, 'image/png', ?)`,
    [brainId, SHA, OWNER_LOCAL],
  );
  await db.query(
    `INSERT INTO asset_versions (asset_id, seq, version_id, sha256, digest_kind, stored_key, ext,
       content_type, byte_length, name, executable, scan_verdict, source, principal_id, session, created_at)
     VALUES ('ast-logo', 1, 'version-logo-1', ?, 'sha256', ?, 'png', 'image/png', 3, 'logo.png', 0,
       'not-scanned', 'upload', ?, 's-upload', 20)`,
    [SHA, `assets/sha256-${SHA}.png`, OWNER_LOCAL],
  );
  await db.query(
    `INSERT INTO catalog_events (event_id, brain_id, asset_id, op, to_name, principal_id, session, actor_timestamp)
     VALUES ('event-logo', ?, 'ast-logo', 'create', 'logo.png', ?, 's-upload', 20)`,
    [brainId, OWNER_LOCAL],
  );
  for (const table of ATTRIBUTED_TABLES)
    expect((await rowsOf(db, table)).length, table).toBeGreaterThan(0);
  return { db, brainId };
}

test('a fresh brain has the five writer columns, empty by default, on each attributed table and none on uploads', async () => {
  const db = await freshDb();
  for (const table of ATTRIBUTED_TABLES)
    expect(
      (await columnsOf(db, table)).filter((column) => WRITER_COLUMNS.includes(column.name)),
      table,
    ).toEqual(
      WRITER_COLUMNS.map((name) =>
        expect.objectContaining({ name, type: 'TEXT', notnull: 0, dflt_value: null }),
      ),
    );
  const uploadColumns = (await columnsOf(db, 'uploads')).map((column) => column.name);
  expect(uploadColumns).toContain('uploaded_by');
  expect(uploadColumns.filter((name) => WRITER_COLUMNS.includes(name))).toEqual([]);
});

async function importInto(
  target: NodeBrainDb,
  brainId: string,
  batches: readonly BrainImportBatch[],
) {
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
    },
  };
  for (const batch of batches) {
    const received = ImportBatchCodec.parse(
      JSON.parse(JSON.stringify(ImportBatchCodec.encode(batch))),
    );
    await target.transaction((tx) => applyBrainImportBatch(tx, received, context));
  }
  await target.transaction((tx) => sealBrainImport(tx, { brainId, now: 1_700_000_100_000 }), {
    alarmScheduling: true,
  });
}

test('a brain import remaps writers, checks receipts and refuses older schemas', async () => {
  const { db } = await brainWithWriters();
  for (const table of ATTRIBUTED_TABLES)
    await db.query(
      `UPDATE ${table} SET principal_id = ?, actor_client_id = NULL, actor_connection_type = 'browser', actor_session_id = 'tab-1', actor_session_name = NULL`,
      [OWNER_LOCAL],
    );
  await db.query(
    `UPDATE doc_updates SET principal_id = ?, actor_client_id = 'client-claude', actor_connection_type = 'local_mcp',
       actor_session_id = 'chat-7', actor_session_name = 'Claude Code' WHERE seq = 2`,
    [OTHER_LOCAL],
  );
  await db.query(
    `INSERT INTO comment_messages (message_id, thread_id, created_by, body, created_at, principal_id,
       actor_client_id, actor_connection_type, actor_session_id, actor_session_name)
     VALUES (?, ?, ?, 'Agreed', 11, ?, 'client-claude', 'local_mcp', 'chat-8', 'Claude Code')`,
    [MESSAGES[1], THREAD, OWNER_LOCAL, OWNER_LOCAL],
  );

  const { manifest, batches } = await buildBrainImportManifest(db, {
    ownerLocalIds: [OWNER_LOCAL],
  });
  const received = ImportManifestCodec.parse(
    JSON.parse(JSON.stringify(ImportManifestCodec.encode(manifest))),
  );
  expect(received.migrationCount).toBe(migrations.length);
  assertBrainImportManifest(received);
  expect(manifest.counts).toMatchObject({
    doc_updates: 2,
    comment_threads: 1,
    comment_messages: 2,
  });

  const cloud = await freshDb();
  const scratch = await freshDb();
  const cloudBrainId = randomUUID();
  await importInto(cloud, cloudBrainId, batches);
  await importInto(scratch, cloudBrainId, batches);
  const cloudReceipt = await cloud.transaction((tx) => computeBrainImportReceipt(tx));
  const scratchReceipt = await scratch.transaction((tx) => computeBrainImportReceipt(tx));
  expect(diffBrainImportReceipts(scratchReceipt, cloudReceipt)).toEqual([]);
  expect(cloudReceipt.counts).toMatchObject({ updates: 2, threads: 1, messages: 2 });
  const direct = {
    principal_id: OWNER_SUBJECT,
    actor_client_id: null,
    actor_connection_type: 'browser',
    actor_session_id: 'tab-1',
    actor_session_name: null,
  };
  const writers = async (table: string, order: string) =>
    (
      await cloud.query<Record<string, unknown>>(
        `SELECT ${WRITER_COLUMNS.join(', ')} FROM ${table} ORDER BY ${order}`,
      )
    ).rows;
  expect(await writers('doc_updates', 'seq')).toEqual([
    direct,
    {
      principal_id: importedContributorId(OTHER_LOCAL),
      actor_client_id: 'client-claude',
      actor_connection_type: 'local_mcp',
      actor_session_id: 'chat-7',
      actor_session_name: 'Claude Code',
    },
  ]);
  expect(await writers('comment_threads', 'thread_id')).toEqual([direct]);
  expect(await writers('comment_messages', 'created_at')).toEqual([
    direct,
    {
      principal_id: OWNER_SUBJECT,
      actor_client_id: 'client-claude',
      actor_connection_type: 'local_mcp',
      actor_session_id: 'chat-8',
      actor_session_name: 'Claude Code',
    },
  ]);

  for (const [table, column] of [
    ['doc_updates', 'actor_session_name'],
    ['comment_threads', 'actor_session_id'],
    ['comment_messages', 'actor_client_id'],
  ] as const) {
    const lossy = await freshDb();
    await importInto(lossy, cloudBrainId, batches);
    await lossy.query(`UPDATE ${table} SET ${column} = 'dropped'`);
    const lossyReceipt = await lossy.transaction((tx) => computeBrainImportReceipt(tx));
    expect(diffBrainImportReceipts(scratchReceipt, lossyReceipt), table).not.toEqual([]);
  }

  const previous = migrations.at(-2);
  if (!previous) throw new Error('no previous migration');
  expect(() =>
    assertBrainImportManifest({
      ...received,
      migrationTag: previous.hash,
      migrationCount: migrations.length - 1,
    }),
  ).toThrow(expect.objectContaining({ code: 'source-schema-older' }));
});

test('an imported private thread another author opened, and a document event, keep their own writer apart from the thread owner', async () => {
  const { db, brainId } = await brainWithWriters();
  const [notes] = (await db.query<{ doc_id: string }>('SELECT doc_id FROM docs')).rows;
  if (notes === undefined) throw new Error('fixture has no document');
  const privateThread = randomUUID();
  await db.query(
    `INSERT INTO comment_threads (thread_id, doc_id, target, visibility, created_by, status, created_at, principal_id)
     VALUES (?, ?, '{"kind":"document"}', 'private', ?, 'open', 12, ?)`,
    [privateThread, notes.doc_id, OTHER_LOCAL, OTHER_LOCAL],
  );
  const eventId = generateResourceId('catalogEvent');
  await db.query(
    `INSERT INTO catalog_events (event_id, brain_id, doc_id, op, from_name, to_name, session,
       actor_timestamp, principal_id, actor_client_id, actor_connection_type, actor_session_id, actor_session_name)
     VALUES (?, ?, ?, 'rename', 'notes', 'plans', 's-rename', 30, ?, 'client-claude', 'local_mcp', 'chat-9', 'Claude Code')`,
    [eventId, brainId, notes.doc_id, THIRD_LOCAL],
  );

  const { batches } = await buildBrainImportManifest(db, { ownerLocalIds: [OWNER_LOCAL] });
  const cloud = await freshDb();
  await importInto(cloud, randomUUID(), batches);

  expect(
    (
      await cloud.query(
        'SELECT created_by, principal_id FROM comment_threads WHERE thread_id = ?',
        [privateThread],
      )
    ).rows,
  ).toEqual([{ created_by: OWNER_SUBJECT, principal_id: importedContributorId(OTHER_LOCAL) }]);
  expect(
    (
      await cloud.query(
        `SELECT ${WRITER_COLUMNS.join(', ')} FROM catalog_events WHERE event_id = ?`,
        [eventId],
      )
    ).rows,
  ).toEqual([
    {
      principal_id: importedContributorId(THIRD_LOCAL),
      actor_client_id: 'client-claude',
      actor_connection_type: 'local_mcp',
      actor_session_id: 'chat-9',
      actor_session_name: 'Claude Code',
    },
  ]);
});
