import { createHash } from 'node:crypto';
import { folderSyncCanonicalJson } from '@inkeep/openknowledge-core/public-api';
import {
  BrainStorageFullError,
  type FolderSyncRegisteredOperation,
  type FolderSyncStore,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, expect, test } from 'vitest';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type BrainDb, openNodeSqliteDb } from '../db/open.ts';
import { createSqliteFolderSyncStore } from './store.ts';

const BRAIN = '12345678-1234-4234-8234-123456789012';
const ITEM = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a01';
const HASH = (seed: string) => `sha256:${seed.repeat(64).slice(0, 64)}`;
const opened: BrainDb[] = [];

afterEach(() => {
  for (const db of opened.splice(0)) db.close();
});

async function storeOn(capacityLimitBytes?: number) {
  const db = openNodeSqliteDb(
    ':memory:',
    capacityLimitBytes === undefined ? {} : { capacityLimitBytes },
  );
  opened.push(db);
  await applyLocalBrainMigrations(db);
  await db.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [BRAIN, 'Project']);
  const store = createSqliteFolderSyncStore(db, BRAIN, { assertFenceTokenSync: () => undefined });
  return { db, store };
}

const operation: FolderSyncRegisteredOperation = {
  operationId: 'delete',
  kind: 'document_delete',
  operationHash: HASH('1'),
  descriptor: JSON.stringify({ item: { resource: { kind: 'document', itemId: ITEM } } }),
  dependencies: [],
  produced: [`document:${ITEM}`, 'path:a.md'],
};

async function openBatch(store: FolderSyncStore, idempotencyKey = 'key') {
  const binding = await store.registerBinding({
    principalId: 'owner',
    clientBindingId: 'client',
    protocol: 1,
  });
  if (!binding.ok) throw new Error(binding.reason);
  const { bindingId, incarnationId } = binding.binding;
  const registered = await store.registerBatch({
    principalId: 'owner',
    bindingId,
    incarnationId,
    reviewId: 'review',
    reviewRevision: 1,
    safetyGeneration: 1,
    policyVersion: 1,
    idempotencyKey,
    registrationHash: HASH('2'),
    manifestHash: HASH('3'),
    operations: [operation],
  });
  return { bindingId, incarnationId, registered };
}

test('a brain out of storage refuses a new batch and keeps nothing of it', async () => {
  const { db, store } = await storeOn(1);
  await expect(openBatch(store)).rejects.toBeInstanceOf(BrainStorageFullError);
  expect((await db.query('SELECT COUNT(*) AS count FROM sync_batches')).rows).toEqual([
    { count: 0 },
  ]);
  expect((await db.query('SELECT COUNT(*) AS count FROM sync_operations')).rows).toEqual([
    { count: 0 },
  ]);
  const roomy = await storeOn();
  const { registered } = await openBatch(roomy.store);
  expect(registered).toMatchObject({ ok: true, batch: { status: 'open', sequence: 1 } });
});

test('the database itself refuses a second open batch for one binding', async () => {
  const { db, store } = await storeOn();
  const { bindingId, incarnationId, registered } = await openBatch(store);
  expect(registered.ok).toBe(true);
  await expect(
    db.query(
      `INSERT INTO sync_batches (batch_id, binding_id, incarnation_id, sequence, review_id,
         review_revision, safety_generation, policy_version, idempotency_key, registration_hash,
         manifest_hash, operation_count, status, execution_generation, created_at)
       VALUES (?, ?, ?, 2, 'r', 1, 1, 1, 'other', ?, ?, 1, 'open', 1, 0)`,
      ['0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a09', bindingId, incarnationId, HASH('4'), HASH('5')],
    ),
  ).rejects.toThrow(/UNIQUE/);
});

test('a receipt queued before the seal stays applied and one queued after it is refused', async () => {
  for (const commitFirst of [true, false]) {
    const { db, store } = await storeOn();
    const { bindingId, incarnationId, registered } = await openBatch(store);
    if (!registered.ok || registered.batch.compacted) throw new Error('expected an open batch');
    const ref = {
      bindingId,
      incarnationId,
      batchId: registered.batch.batchId,
      operationId: 'delete',
      operationHash: operation.operationHash,
    };
    const receipt = {
      item: { kind: 'document' as const, itemId: ITEM },
      result: { state: 'tombstone' as const, path: 'a.md', version: 'gone' },
      produced: [
        { resource: { kind: 'document' as const, itemId: ITEM }, version: 'gone' },
        {
          resource: { kind: 'path' as const, path: 'a.md', parent: { kind: 'root' as const } },
          version: 'absent',
        },
      ],
      commitId: 'commit',
    };
    const commit = () =>
      db.transaction((tx) => {
        store.fence.recordOperationReceipt(tx, { ref, receipt, cleanup: 'complete' });
      });
    const seal = () =>
      store.sealBatch({
        principalId: 'owner',
        bindingId,
        batchId: ref.batchId,
        incarnationId,
        manifestHash: HASH('3'),
      });
    const [committed, sealed] = commitFirst
      ? await Promise.allSettled([commit(), seal()])
      : await Promise.allSettled([seal(), commit()]).then(
          ([first, second]) => [second, first] as const,
        );
    if (
      sealed.status !== 'fulfilled' ||
      !sealed.value.ok ||
      sealed.value.batch.compacted ||
      sealed.value.batch.status === 'staging'
    )
      throw new Error('the seal must succeed');
    const [outcome] = sealed.value.batch.operations;
    if (commitFirst) {
      expect(committed?.status).toBe('fulfilled');
      expect(outcome).toMatchObject({ state: 'applied', receipt });
    } else {
      expect(committed).toMatchObject({ status: 'rejected', reason: { reason: 'batch-closed' } });
      expect(outcome).toMatchObject({ state: 'refused', reason: 'batch_sealed' });
    }
  }
});

test('fence calls refuse anything but the active transaction', async () => {
  const { store } = await storeOn();
  expect(() =>
    store.fence.assertOperationExecutable(
      {},
      {
        bindingId: ITEM,
        incarnationId: ITEM,
        batchId: ITEM,
        operationId: 'delete',
        operationHash: HASH('1'),
      },
    ),
  ).toThrow(TypeError);
});

test('operation rows and receipts are stored in the hyphenated spellings earlier builds read, read back as published and seal to the digest those builds computed', async () => {
  const { db, store } = await storeOn();
  const binding = await store.registerBinding({
    principalId: 'owner',
    clientBindingId: 'client',
    protocol: 1,
  });
  if (!binding.ok) throw new Error(binding.reason);
  const { bindingId, incarnationId } = binding.binding;
  const later: FolderSyncRegisteredOperation = { ...operation, operationId: 'later' };
  const registered = await store.registerBatch({
    principalId: 'owner',
    bindingId,
    incarnationId,
    reviewId: 'review',
    reviewRevision: 1,
    safetyGeneration: 1,
    policyVersion: 1,
    idempotencyKey: 'key',
    registrationHash: HASH('2'),
    manifestHash: HASH('3'),
    operations: [operation, later],
  });
  if (!registered.ok || registered.batch.compacted) throw new Error('expected an open batch');
  const batchId = registered.batch.batchId;
  const receipt = <Parent extends string>(parent: Parent) => ({
    item: { kind: 'document' as const, itemId: ITEM },
    result: { state: 'tombstone' as const, path: 'new/a.md', version: 'gone' },
    produced: [
      { resource: { kind: 'document' as const, itemId: ITEM }, version: 'gone' },
      {
        resource: { kind: 'path' as const, path: 'a.md', parent: { kind: parent, path: 'new' } },
        version: 'absent',
      },
    ],
    commitId: 'commit',
  });
  await db.transaction((tx) => {
    store.fence.recordOperationReceipt(tx, {
      ref: { bindingId, incarnationId, batchId, operationId: 'delete', operationHash: HASH('1') },
      receipt: receipt('new_folder'),
      cleanup: 'complete',
    });
  });
  const stored = await db.query<{ operation_id: string; kind: string; receipt: string | null }>(
    'SELECT operation_id, kind, receipt FROM sync_operations WHERE batch_id = ? ORDER BY ordinal',
    [batchId],
  );
  expect(
    stored.rows.map((row) => ({
      operationId: row.operation_id,
      kind: row.kind,
      receipt: row.receipt === null ? null : JSON.parse(row.receipt),
    })),
  ).toEqual([
    { operationId: 'delete', kind: 'document-delete', receipt: receipt('new-folder') },
    { operationId: 'later', kind: 'document-delete', receipt: null },
  ]);

  expect(
    await store.readOperation({
      principalId: 'owner',
      bindingId,
      incarnationId,
      batchId,
      operationId: 'later',
    }),
  ).toMatchObject({ ok: true, kind: 'document_delete', state: 'pending' });
  expect(await store.readBatch({ principalId: 'owner', bindingId, batchId })).toMatchObject({
    ok: true,
    batch: {
      operations: [
        { operationId: 'delete', kind: 'document_delete', receipt: receipt('new_folder') },
        { operationId: 'later', kind: 'document_delete', state: 'pending' },
      ],
    },
  });

  const sealed = await store.sealBatch({
    principalId: 'owner',
    bindingId,
    batchId,
    incarnationId,
    manifestHash: HASH('3'),
  });
  if (!sealed.ok || sealed.batch.compacted || sealed.batch.status === 'staging')
    throw new Error('the seal must succeed');
  const summary = {
    batchId,
    bindingId,
    incarnationId,
    sequence: 1,
    manifestHash: HASH('3'),
    operations: [
      {
        operationId: 'delete',
        operationHash: HASH('1'),
        state: 'applied',
        receipt: receipt('new-folder'),
      },
      { operationId: 'later', operationHash: HASH('1'), state: 'refused', reason: 'batch_sealed' },
    ],
  };
  expect(sealed.batch.summaryDigest).toBe(
    `sha256:${createHash('sha256')
      .update(folderSyncCanonicalJson({ protocol: 1, summary }))
      .digest('hex')}`,
  );
});

async function stagedBatch(store: FolderSyncStore, operationCount: number) {
  const binding = await store.registerBinding({
    principalId: 'owner',
    clientBindingId: 'client',
    protocol: 1,
  });
  if (!binding.ok) throw new Error(binding.reason);
  const { bindingId, incarnationId } = binding.binding;
  const staged = await store.stageBatch({
    principalId: 'owner',
    bindingId,
    incarnationId,
    reviewId: 'review',
    reviewRevision: 1,
    safetyGeneration: 1,
    policyVersion: 1,
    idempotencyKey: 'staged',
    registrationHash: HASH('2'),
    manifestHash: HASH('3'),
    operationCount,
  });
  if (!staged.ok) throw new Error(staged.reason);
  const lookup = { principalId: 'owner', bindingId, batchId: staged.batch.batchId, incarnationId };
  const page = async (index: number, operationIds: readonly string[]) => {
    const stored = await store.putBatchPage({
      ...lookup,
      page: index,
      pageHash: HASH(String(index + 4)),
      operationCount: operationIds.length,
      operations: JSON.stringify(operationIds),
      maxManifestBytes: 1024 * 1024,
    });
    if (!stored.ok) throw new Error(stored.reason);
  };
  return { lookup, page };
}

test('the finalize head names the received pages of a staged batch and loads them only for the snapshot it saw', async () => {
  const { store } = await storeOn();
  const { lookup, page } = await stagedBatch(store, 3);
  await page(0, ['a', 'b']);
  const head = await store.readFinalizeHead(lookup);
  expect(head).toEqual({
    ok: true,
    manifestHash: HASH('3'),
    compacted: false,
    staging: true,
    operationCount: 3,
    pagesReceived: 1,
  });
  expect(await store.readFinalizeHead({ ...lookup, principalId: 'other' })).toEqual({
    ok: false,
    reason: 'binding-not-found',
  });
  expect(
    await store.readFinalizeHead({
      ...lookup,
      incarnationId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a0f',
    }),
  ).toEqual({ ok: false, reason: 'stale-incarnation', incarnationId: lookup.incarnationId });
  expect(await store.readStagedPages({ ...lookup, pagesReceived: 1 })).toEqual({
    state: 'incomplete',
  });
  await page(1, ['c']);
  expect(await store.readStagedPages({ ...lookup, pagesReceived: 1 })).toEqual({
    state: 'incomplete',
  });
  expect(await store.readStagedPages({ ...lookup, pagesReceived: 2 })).toEqual({
    state: 'complete',
    pages: ['["a","b"]', '["c"]'],
  });
  const opened = await store.finalizeBatch({
    ...lookup,
    manifestHash: HASH('3'),
    pages: 2,
    operations: ['a', 'b', 'c'].map((operationId) => ({ ...operation, operationId })),
  });
  expect(opened).toMatchObject({ ok: true, batch: { status: 'open' } });
  expect(await store.readFinalizeHead(lookup)).toMatchObject({
    ok: true,
    staging: false,
    pagesReceived: 0,
  });
  expect(await store.readStagedPages({ ...lookup, pagesReceived: 2 })).toEqual({
    state: 'changed',
  });
});

test.for(['seal', 'replace', 'seal then acknowledge'] as const)(
  'after a %s the finalize head reports the batch past staging',
  async (transition) => {
    const { store } = await storeOn();
    const { lookup, page } = await stagedBatch(store, 1);
    await page(0, ['a']);
    if (transition === 'replace') {
      const replaced = await store.replaceBinding({
        principalId: 'owner',
        bindingId: lookup.bindingId,
        expectedIncarnationId: lookup.incarnationId,
        clientBindingId: 'replacement',
      });
      expect(replaced.ok).toBe(true);
    } else {
      const sealed = await store.sealBatch({ ...lookup, manifestHash: HASH('3') });
      if (!sealed.ok || sealed.batch.compacted || sealed.batch.status === 'staging')
        throw new Error('the seal must succeed');
      if (transition === 'seal then acknowledge') {
        const acknowledged = await store.acknowledgeBatch({
          ...lookup,
          manifestHash: HASH('3'),
          summaryDigest: sealed.batch.summaryDigest ?? '',
        });
        expect(acknowledged.ok).toBe(true);
      }
    }
    expect(await store.readFinalizeHead(lookup)).toEqual({
      ok: true,
      manifestHash: HASH('3'),
      compacted: transition === 'seal then acknowledge',
      staging: false,
      operationCount: 1,
      pagesReceived: 0,
    });
    expect(await store.readStagedPages({ ...lookup, pagesReceived: 1 })).toEqual({
      state: 'changed',
    });
  },
);
