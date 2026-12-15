import type { CommentOperation } from '@inkeep/openknowledge-core/comments-api';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, expect, test } from 'vitest';
import { ARCHIVE_OFF } from './archive/archive-mode.ts';
import { parseBrainId } from './brain-id.ts';
import { type BrainStorageBundle, createBrainStorageProviders } from './brain-storage.ts';
import { createCommentsService } from './comments-service.ts';
import { applyLocalBrainMigrations } from './db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from './db/open.ts';

const MEMBER = 'member-1';
const opened: Array<{
  db: NodeBrainDb;
  storage: BrainStorageBundle;
  release: () => Promise<void>;
}> = [];

afterEach(async () => {
  for (const { db, storage, release } of opened.splice(0)) {
    await storage.collaborationPersistence.drain?.(5000);
    await release();
    db.close();
  }
});

async function openBrain() {
  const db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  const brainId = parseBrainId(crypto.randomUUID());
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: crypto.randomUUID(),
    headMirrorTrailingMs: 1,
  });
  const lease = await storage.lease.acquire();
  opened.push({ db, storage, release: () => lease.release() });
  const doc = await storage.docRegistry.create(storedDocumentPath('notes.md'));
  if (!doc.ok) throw new Error('could not create notes');
  await db.query('INSERT INTO principals(principal_id, source) VALUES(?, ?)', [MEMBER, 'test']);
  const comments = createCommentsService({ db, workspaceId: brainId });
  const apply = comments.applyOperation;
  if (!apply) throw new Error('Comment operations are unavailable.');
  return { db, docId: doc.id, apply: (operation: CommentOperation) => apply(MEMBER, operation) };
}

async function count(db: NodeBrainDb, table: 'comment_threads' | 'comment_messages') {
  const result = await db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`);
  return Number(result.rows[0]?.n);
}

test('a create replayed makes one thread', async () => {
  const { db, docId, apply } = await openBrain();
  const operation: CommentOperation = {
    kind: 'create',
    operationId: crypto.randomUUID(),
    payload: {
      documentId: docId,
      target: { kind: 'document' },
      visibility: 'shared',
      body: 'once',
    },
  };

  const applied = await apply(operation);
  const replayed = await apply(operation);

  if (!('thread' in applied) || !('thread' in replayed)) throw new Error('not applied');
  expect(replayed.thread.id).toBe(applied.thread.id);
  expect(replayed.thread.messages.map((message) => message.id)).toEqual(
    applied.thread.messages.map((message) => message.id),
  );
  expect(await count(db, 'comment_threads')).toBe(1);
  expect(await count(db, 'comment_messages')).toBe(1);
});

test('a create replayed with another body is a conflict', async () => {
  const { db, docId, apply } = await openBrain();
  const operation: CommentOperation = {
    kind: 'create',
    operationId: crypto.randomUUID(),
    payload: {
      documentId: docId,
      target: { kind: 'document' },
      visibility: 'shared',
      body: 'once',
    },
  };

  await apply(operation);
  const replayed = await apply({
    ...operation,
    payload: { ...operation.payload, body: 'twice' },
  });

  expect(replayed).toEqual({ ok: false, reason: 'operation-conflict' });
  expect(await count(db, 'comment_threads')).toBe(1);
  expect(await count(db, 'comment_messages')).toBe(1);
});

test('a reply replayed makes one message', async () => {
  const { db, docId, apply } = await openBrain();
  const created = await apply({
    kind: 'create',
    operationId: crypto.randomUUID(),
    payload: {
      documentId: docId,
      target: { kind: 'document' },
      visibility: 'shared',
      body: 'open',
    },
  });
  if (!('thread' in created)) throw new Error('not created');
  const reply: CommentOperation = {
    kind: 'reply',
    operationId: crypto.randomUUID(),
    threadId: created.thread.id,
    payload: { body: 'one reply' },
  };

  const applied = await apply(reply);
  const replayed = await apply(reply);

  if (!('thread' in applied) || !('thread' in replayed)) throw new Error('not applied');
  expect(replayed.thread.messages.map((message) => message.id)).toEqual(
    applied.thread.messages.map((message) => message.id),
  );
  expect(await count(db, 'comment_messages')).toBe(2);
});

test('a reply reusing a create operation ID is a conflict', async () => {
  const { db, docId, apply } = await openBrain();
  const createId = crypto.randomUUID();
  const created = await apply({
    kind: 'create',
    operationId: createId,
    payload: {
      documentId: docId,
      target: { kind: 'document' },
      visibility: 'shared',
      body: 'open',
    },
  });
  if (!('thread' in created)) throw new Error('not created');

  expect(
    await apply({
      kind: 'reply',
      operationId: createId,
      threadId: created.thread.id,
      payload: { body: 'open' },
    }),
  ).toEqual({ ok: false, reason: 'operation-conflict' });
  expect(await count(db, 'comment_messages')).toBe(1);
});

test('a create names its thread and message by the prefixed operation ID', async () => {
  const { apply, docId } = await openBrain();
  const applied = await apply({
    kind: 'create',
    operationId: '11111111-2222-4333-8444-555555555555',
    payload: {
      documentId: docId,
      target: { kind: 'document' },
      visibility: 'shared',
      body: 'once',
    },
  });
  if (!('thread' in applied)) throw new Error('not applied');
  expect(applied.thread.id).toBe('thr_0h248h28h28csr8h2nanananan');
  expect(applied.thread.messages.map((message) => message.id)).toEqual([
    'cmt_0h248h28h28csr8h2nanananan',
  ]);
});
