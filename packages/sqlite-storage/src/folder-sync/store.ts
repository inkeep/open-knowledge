import { randomUUID } from 'node:crypto';
import { earlierSpelledFolderSyncOperationKind } from '@inkeep/openknowledge-core/public-api';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import {
  assertBrainMutationAuthority,
  type BrainActionAuthority,
  type FolderSyncBatchAcknowledgmentResult,
  type FolderSyncBatchFinalizationResult,
  type FolderSyncBatchPageResult,
  type FolderSyncBatchReadResult,
  type FolderSyncBatchRegistrationResult,
  type FolderSyncBatchSealResult,
  type FolderSyncBatchStagingResult,
  type FolderSyncBindingResult,
  type FolderSyncCatalog,
  type FolderSyncFence,
  type FolderSyncFinalizeHeadResult,
  type FolderSyncOperationReadResult,
  type FolderSyncRegisteredOperation,
  type FolderSyncReplacementResult,
  type FolderSyncStagedPagesResult,
  type FolderSyncStore,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction, Synchronous } from '../db/contract.ts';
import type { BrainDb } from '../db/open.ts';
import type { FenceGuard } from '../persistence/append.ts';
import {
  assertOperationExecutable,
  batchRecord,
  bindingRecord,
  completeOperationCleanup,
  isStagingBatch,
  readBatchRow,
  readBindingRow,
  readClientBindingRow,
  readIdempotentBatchRow,
  readOpenBatchRow,
  readOperationOutcome,
  readPredecessorPostState,
  readStagedPageTotals,
  recordOperationReceipt,
  recordOperationRefusal,
  type SyncBatchRow,
  type SyncBindingRow,
  sealOpenBatch,
  storedOperationKind,
} from './fence.ts';
import {
  folderSyncFolderHolds,
  observeFolderSyncAncestors,
  observeFolderSyncAsset,
  observeFolderSyncDocument,
  observeFolderSyncPath,
} from './observe.ts';

const utf8 = new TextEncoder();

function utf8Length(text: string): number {
  return utf8.encode(text).byteLength;
}

function asTransaction(transaction: unknown): BrainTransaction {
  if (
    typeof transaction !== 'object' ||
    transaction === null ||
    typeof (transaction as Partial<BrainTransaction>).query !== 'function' ||
    typeof (transaction as Partial<BrainTransaction>).wrote !== 'function' ||
    typeof (transaction as Partial<BrainTransaction>).nested !== 'function'
  )
    throw new TypeError('Folder sync fence calls need the active brain transaction');
  return transaction as BrainTransaction;
}

function insertBinding(
  tx: BrainTransaction,
  brainId: string,
  principalId: string,
  clientBindingId: string,
  now: number,
): SyncBindingRow {
  const bindingId = generateResourceId('folderSyncBinding');
  tx.query(
    `INSERT INTO sync_bindings (binding_id, brain_id, principal_id, client_binding_id, incarnation_id,
       protocol, status, next_sequence, closed_sequence, created_at)
     VALUES (?, ?, ?, ?, ?, 1, 'active', 1, 0, ?)`,
    [bindingId, brainId, principalId, clientBindingId, randomUUID(), now],
  );
  const row = readBindingRow(tx, brainId, bindingId);
  if (row === undefined) throw new Error('The folder sync binding insert did not persist');
  return row;
}

interface BatchHeader {
  readonly reviewId: string;
  readonly reviewRevision: number;
  readonly safetyGeneration: number;
  readonly policyVersion: number;
  readonly idempotencyKey: string;
  readonly registrationHash: string;
  readonly manifestHash: string;
  readonly operationCount: number;
}

function insertBatch(
  tx: BrainTransaction,
  binding: SyncBindingRow,
  header: BatchHeader,
  staged: boolean,
  now: number,
): string {
  const batchId = generateResourceId('folderSyncBatch');
  const sequence = binding.next_sequence;
  tx.query(
    `INSERT INTO sync_batches (batch_id, binding_id, incarnation_id, sequence, review_id,
       review_revision, safety_generation, policy_version, idempotency_key, registration_hash,
       manifest_hash, operation_count, status, execution_generation, created_at, staged)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', 1, ?, ?)`,
    [
      batchId,
      binding.binding_id,
      binding.incarnation_id,
      sequence,
      header.reviewId,
      header.reviewRevision,
      header.safetyGeneration,
      header.policyVersion,
      header.idempotencyKey,
      header.registrationHash,
      header.manifestHash,
      header.operationCount,
      now,
      staged ? 1 : 0,
    ],
  );
  tx.query('UPDATE sync_bindings SET next_sequence = ? WHERE binding_id = ?', [
    sequence + 1,
    binding.binding_id,
  ]);
  return batchId;
}

function insertOperations(
  tx: BrainTransaction,
  batchId: string,
  incarnationId: string,
  operations: readonly FolderSyncRegisteredOperation[],
): void {
  operations.forEach((operation, ordinal) => {
    tx.query(
      `INSERT INTO sync_operations (batch_id, incarnation_id, operation_id, ordinal, kind,
         descriptor, operation_hash, dependencies, produced, state, cleanup)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'none')`,
      [
        batchId,
        incarnationId,
        operation.operationId,
        ordinal,
        earlierSpelledFolderSyncOperationKind(operation.kind),
        operation.descriptor,
        operation.operationHash,
        JSON.stringify(operation.dependencies),
        JSON.stringify(operation.produced),
      ],
    );
  });
}

function readPageHash(tx: BrainTransaction, batchId: string, page: number): string | undefined {
  return tx.query<{ page_hash: string }>(
    'SELECT page_hash FROM sync_batch_pages WHERE batch_id = ? AND page_index = ?',
    [batchId, page],
  ).rows[0]?.page_hash;
}

function receivedPageCount(tx: BrainTransaction, batchId: string): number {
  const last = tx.query<{ page_index: number }>(
    'SELECT page_index FROM sync_batch_pages WHERE batch_id = ? ORDER BY page_index DESC LIMIT 1',
    [batchId],
  ).rows[0]?.page_index;
  return last === undefined ? 0 : Number(last) + 1;
}

function ownedBatch(
  tx: BrainTransaction,
  brainId: string,
  lookup: { readonly principalId: string; readonly bindingId: string; readonly batchId: string },
):
  | { readonly ok: true; readonly binding: SyncBindingRow; readonly batch: SyncBatchRow }
  | { readonly ok: false; readonly reason: 'binding-not-found' | 'batch-not-found' } {
  const binding = ownedBinding(tx, brainId, lookup.principalId, lookup.bindingId);
  if (binding === undefined) return { ok: false, reason: 'binding-not-found' };
  const batch = readBatchRow(tx, binding.binding_id, lookup.batchId);
  if (batch === undefined) return { ok: false, reason: 'batch-not-found' };
  return { ok: true, binding, batch };
}

function ownedBinding(
  tx: BrainTransaction,
  brainId: string,
  principalId: string,
  bindingId: string,
): SyncBindingRow | undefined {
  const row = readBindingRow(tx, brainId, bindingId);
  return row?.principal_id === principalId ? row : undefined;
}

export function createSqliteFolderSyncStore(
  db: BrainDb,
  brainId: string,
  fence: FenceGuard,
): FolderSyncStore {
  const write = <T>(
    authority: BrainActionAuthority | undefined,
    body: (tx: BrainTransaction) => Synchronous<T>,
  ): Promise<T> =>
    db.transaction((tx) => {
      fence.assertFenceTokenSync(tx);
      assertBrainMutationAuthority(authority);
      return body(tx);
    });

  const folderSyncFence: FolderSyncFence = {
    assertOperationExecutable: (transaction, ref) =>
      assertOperationExecutable(asTransaction(transaction), brainId, ref),
    recordOperationReceipt: (transaction, record) =>
      recordOperationReceipt(asTransaction(transaction), brainId, record, db.now()),
    recordOperationRefusal: (transaction, record) =>
      recordOperationRefusal(asTransaction(transaction), brainId, record, db.now()),
    readPredecessorPostState: (transaction, lookup) =>
      readPredecessorPostState(asTransaction(transaction), brainId, lookup),
    readOperationOutcome: (transaction, lookup) =>
      readOperationOutcome(asTransaction(transaction), brainId, lookup),
    completeOperationCleanup: (transaction, lookup) =>
      completeOperationCleanup(asTransaction(transaction), brainId, lookup),
  };

  const catalog: FolderSyncCatalog = {
    document: (transaction, docId) =>
      observeFolderSyncDocument(asTransaction(transaction), brainId, docId),
    asset: (transaction, assetId) =>
      observeFolderSyncAsset(asTransaction(transaction), brainId, assetId),
    path: (transaction, path) => observeFolderSyncPath(asTransaction(transaction), brainId, path),
    ancestors: (transaction, path) =>
      observeFolderSyncAncestors(asTransaction(transaction), brainId, path),
    folderHolds: (transaction, folderId) =>
      folderSyncFolderHolds(asTransaction(transaction), brainId, folderId),
  };

  return {
    fence: folderSyncFence,
    catalog,

    readBinding: ({ principalId, bindingId }) =>
      db.transaction(
        (tx) => {
          const row = ownedBinding(tx, brainId, principalId, bindingId);
          return row === undefined ? undefined : bindingRecord(row);
        },
        { mode: 'deferred' },
      ),

    observe: <T>(read: (transaction: unknown) => T) =>
      db.transaction((tx) => read(tx) as Synchronous<T>, { mode: 'deferred' }),

    write: <T>(authority: BrainActionAuthority | undefined, body: (transaction: unknown) => T) =>
      write(authority, (tx) => body(tx) as Synchronous<T>),

    registerBinding: ({ principalId, clientBindingId, authority }) =>
      write(authority, (tx): FolderSyncBindingResult => {
        const existing = readClientBindingRow(tx, brainId, principalId, clientBindingId);
        if (existing?.status === 'revoked') return { ok: false, reason: 'binding-revoked' };
        return {
          ok: true,
          created: existing === undefined,
          binding: bindingRecord(
            existing ?? insertBinding(tx, brainId, principalId, clientBindingId, db.now()),
          ),
        };
      }),

    replaceBinding: ({
      principalId,
      bindingId,
      expectedIncarnationId,
      clientBindingId,
      authority,
    }) =>
      write(authority, (tx): FolderSyncReplacementResult => {
        const old = ownedBinding(tx, brainId, principalId, bindingId);
        if (old === undefined) return { ok: false, reason: 'binding-not-found' };
        if (old.incarnation_id !== expectedIncarnationId)
          return { ok: false, reason: 'stale-incarnation', incarnationId: old.incarnation_id };
        if (old.status === 'revoked') {
          const replacement =
            old.replaced_by === null ? undefined : readBindingRow(tx, brainId, old.replaced_by);
          if (replacement?.client_binding_id !== clientBindingId)
            return { ok: false, reason: 'replacement-conflict' };
          const sealed =
            old.replacement_sealed_batch_id === null
              ? undefined
              : readBatchRow(tx, old.binding_id, old.replacement_sealed_batch_id);
          return {
            ok: true,
            replaced: bindingRecord(old),
            ...(sealed === undefined ? {} : { sealedBatch: batchRecord(tx, old, sealed) }),
            binding: bindingRecord(replacement),
          };
        }
        if (readClientBindingRow(tx, brainId, principalId, clientBindingId) !== undefined)
          return { ok: false, reason: 'replacement-conflict' };
        const now = db.now();
        const open = readOpenBatchRow(tx, old.binding_id);
        if (open !== undefined) sealOpenBatch(tx, open, now);
        const replacement = insertBinding(tx, brainId, principalId, clientBindingId, now);
        tx.query(
          `UPDATE sync_bindings SET status = 'revoked', revoked_at = ?, replaced_by = ?,
             replacement_sealed_batch_id = ?
           WHERE binding_id = ? AND status = 'active'`,
          [now, replacement.binding_id, open?.batch_id ?? null, old.binding_id],
        );
        const revoked = readBindingRow(tx, brainId, old.binding_id);
        if (revoked === undefined) throw new Error('The replaced folder sync binding vanished');
        const sealed = open && readBatchRow(tx, old.binding_id, open.batch_id);
        return {
          ok: true,
          replaced: bindingRecord(revoked),
          ...(sealed === undefined ? {} : { sealedBatch: batchRecord(tx, revoked, sealed) }),
          binding: bindingRecord(replacement),
        };
      }),

    registerBatch: (registration) =>
      write(registration.authority, (tx): FolderSyncBatchRegistrationResult => {
        const binding = ownedBinding(tx, brainId, registration.principalId, registration.bindingId);
        if (binding === undefined) return { ok: false, reason: 'binding-not-found' };
        const repeated = readIdempotentBatchRow(
          tx,
          binding.binding_id,
          registration.idempotencyKey,
        );
        if (repeated !== undefined)
          return repeated.registration_hash === registration.registrationHash
            ? { ok: true, batch: batchRecord(tx, binding, repeated) }
            : { ok: false, reason: 'idempotency-conflict' };
        if (binding.status !== 'active') return { ok: false, reason: 'binding-revoked' };
        if (binding.incarnation_id !== registration.incarnationId)
          return { ok: false, reason: 'stale-incarnation', incarnationId: binding.incarnation_id };
        const open = readOpenBatchRow(tx, binding.binding_id);
        if (open !== undefined)
          return { ok: false, reason: 'batch-active', activeBatchId: open.batch_id };
        db.capacity.assertGrowthAllowed('sync-batch');
        const batchId = insertBatch(
          tx,
          binding,
          { ...registration, operationCount: registration.operations.length },
          false,
          db.now(),
        );
        insertOperations(tx, batchId, binding.incarnation_id, registration.operations);
        const batch = readBatchRow(tx, binding.binding_id, batchId);
        if (batch === undefined) throw new Error('The folder sync batch insert did not persist');
        return { ok: true, batch: batchRecord(tx, binding, batch) };
      }),

    stageBatch: (staging) =>
      write(staging.authority, (tx): FolderSyncBatchStagingResult => {
        const binding = ownedBinding(tx, brainId, staging.principalId, staging.bindingId);
        if (binding === undefined) return { ok: false, reason: 'binding-not-found' };
        const repeated = readIdempotentBatchRow(tx, binding.binding_id, staging.idempotencyKey);
        if (repeated !== undefined)
          return repeated.registration_hash === staging.registrationHash
            ? { ok: true, batch: batchRecord(tx, binding, repeated) }
            : { ok: false, reason: 'idempotency-conflict' };
        if (binding.status !== 'active') return { ok: false, reason: 'binding-revoked' };
        if (binding.incarnation_id !== staging.incarnationId)
          return { ok: false, reason: 'stale-incarnation', incarnationId: binding.incarnation_id };
        const open = readOpenBatchRow(tx, binding.binding_id);
        if (open !== undefined)
          return { ok: false, reason: 'batch-active', activeBatchId: open.batch_id };
        db.capacity.assertGrowthAllowed('sync-batch');
        const batchId = insertBatch(tx, binding, staging, true, db.now());
        const batch = readBatchRow(tx, binding.binding_id, batchId);
        if (batch === undefined) throw new Error('The staged folder sync batch did not persist');
        return { ok: true, batch: batchRecord(tx, binding, batch) };
      }),

    putBatchPage: (page) =>
      write(page.authority, (tx): FolderSyncBatchPageResult => {
        const owned = ownedBatch(tx, brainId, page);
        if (!owned.ok) return owned;
        const { binding, batch } = owned;
        if (batch.incarnation_id !== page.incarnationId)
          return { ok: false, reason: 'stale-incarnation', incarnationId: batch.incarnation_id };
        const stored = readPageHash(tx, batch.batch_id, page.page);
        if (stored !== undefined)
          return stored === page.pageHash
            ? { ok: true, batch: batchRecord(tx, binding, batch) }
            : { ok: false, reason: 'page-conflict' };
        if (batch.status !== 'open') return { ok: false, reason: 'batch-closed' };
        if (!isStagingBatch(batch)) return { ok: false, reason: 'page-out-of-order' };
        if (binding.status !== 'active') return { ok: false, reason: 'binding-revoked' };
        if (binding.incarnation_id !== batch.incarnation_id)
          return { ok: false, reason: 'stale-incarnation', incarnationId: binding.incarnation_id };
        const totals = readStagedPageTotals(tx, batch.batch_id);
        if (
          page.page !== totals.pages ||
          totals.operations + page.operationCount > Number(batch.operation_count)
        )
          return { ok: false, reason: 'page-out-of-order' };
        if (totals.bytes + utf8Length(page.operations) > page.maxManifestBytes)
          return { ok: false, reason: 'manifest-too-large' };
        db.capacity.assertGrowthAllowed('sync-batch');
        tx.query(
          `INSERT INTO sync_batch_pages (batch_id, page_index, operation_count, page_hash, operations)
           VALUES (?, ?, ?, ?, ?)`,
          [batch.batch_id, page.page, page.operationCount, page.pageHash, page.operations],
        );
        return { ok: true, batch: batchRecord(tx, binding, batch) };
      }),

    readFinalizeHead: (lookup) =>
      db.transaction(
        (tx): FolderSyncFinalizeHeadResult => {
          const owned = ownedBatch(tx, brainId, lookup);
          if (!owned.ok) return owned;
          const { batch } = owned;
          if (batch.incarnation_id !== lookup.incarnationId)
            return { ok: false, reason: 'stale-incarnation', incarnationId: batch.incarnation_id };
          const staging = isStagingBatch(batch);
          return {
            ok: true,
            manifestHash: batch.manifest_hash,
            compacted: batch.status === 'compacted',
            staging,
            operationCount: Number(batch.operation_count),
            pagesReceived: staging ? receivedPageCount(tx, batch.batch_id) : 0,
          };
        },
        { mode: 'deferred' },
      ),

    readStagedPages: (lookup) =>
      db.transaction(
        (tx): FolderSyncStagedPagesResult => {
          const owned = ownedBatch(tx, brainId, lookup);
          if (
            !owned.ok ||
            owned.batch.incarnation_id !== lookup.incarnationId ||
            !isStagingBatch(owned.batch)
          )
            return { state: 'changed' };
          const { batch } = owned;
          const received = tx.query<{ pages: number; operations: number }>(
            'SELECT COUNT(*) AS pages, COALESCE(SUM(operation_count), 0) AS operations FROM sync_batch_pages WHERE batch_id = ?',
            [batch.batch_id],
          ).rows[0];
          if (
            Number(received?.pages ?? 0) !== lookup.pagesReceived ||
            Number(received?.operations ?? 0) !== Number(batch.operation_count)
          )
            return { state: 'incomplete' };
          const pages = tx
            .query<{ operations: string }>(
              'SELECT operations FROM sync_batch_pages WHERE batch_id = ? ORDER BY page_index',
              [batch.batch_id],
            )
            .rows.map((row) => row.operations);
          return { state: 'complete', pages };
        },
        { mode: 'deferred' },
      ),

    finalizeBatch: (finalization) =>
      write(finalization.authority, (tx): FolderSyncBatchFinalizationResult => {
        const owned = ownedBatch(tx, brainId, finalization);
        if (!owned.ok) return owned;
        const { binding, batch } = owned;
        if (batch.incarnation_id !== finalization.incarnationId)
          return { ok: false, reason: 'stale-incarnation', incarnationId: batch.incarnation_id };
        if (batch.manifest_hash !== finalization.manifestHash)
          return { ok: false, reason: 'manifest-mismatch' };
        if (!isStagingBatch(batch))
          return Number(batch.staged) === 1
            ? { ok: false, reason: 'batch-closed' }
            : { ok: true, batch: batchRecord(tx, binding, batch) };
        if (binding.status !== 'active') return { ok: false, reason: 'binding-revoked' };
        if (binding.incarnation_id !== batch.incarnation_id)
          return { ok: false, reason: 'stale-incarnation', incarnationId: binding.incarnation_id };
        const totals = readStagedPageTotals(tx, batch.batch_id);
        if (
          totals.pages !== finalization.pages ||
          totals.operations !== Number(batch.operation_count) ||
          finalization.operations.length !== Number(batch.operation_count)
        )
          return { ok: false, reason: 'manifest-incomplete' };
        insertOperations(tx, batch.batch_id, batch.incarnation_id, finalization.operations);
        tx.query('UPDATE sync_batches SET staged = 0 WHERE batch_id = ?', [batch.batch_id]);
        const finalized = readBatchRow(tx, binding.binding_id, batch.batch_id) ?? batch;
        return { ok: true, batch: batchRecord(tx, binding, finalized) };
      }),

    readBatch: ({ principalId, bindingId, batchId }) =>
      db.transaction(
        (tx): FolderSyncBatchReadResult => {
          const binding = ownedBinding(tx, brainId, principalId, bindingId);
          if (binding === undefined) return { ok: false, reason: 'binding-not-found' };
          const batch = readBatchRow(tx, binding.binding_id, batchId);
          if (batch === undefined) return { ok: false, reason: 'batch-not-found' };
          return { ok: true, batch: batchRecord(tx, binding, batch) };
        },
        { mode: 'deferred' },
      ),

    readOperation: (lookup) =>
      db.transaction(
        (tx): FolderSyncOperationReadResult => {
          const owned = ownedBatch(tx, brainId, lookup);
          if (!owned.ok) return owned;
          const { binding, batch } = owned;
          if (binding.status !== 'active') return { ok: false, reason: 'binding-revoked' };
          if (binding.incarnation_id !== lookup.incarnationId)
            return {
              ok: false,
              reason: 'stale-incarnation',
              incarnationId: binding.incarnation_id,
            };
          if (batch.incarnation_id !== lookup.incarnationId)
            return { ok: false, reason: 'batch-not-found' };
          if (batch.status !== 'open') return { ok: false, reason: 'batch-closed' };
          if (isStagingBatch(batch)) return { ok: false, reason: 'batch-staging' };
          const row = tx.query<{
            kind: string;
            operation_hash: string;
            descriptor: string;
            state: 'pending' | 'applied' | 'refused';
          }>(
            'SELECT kind, operation_hash, descriptor, state FROM sync_operations WHERE batch_id = ? AND operation_id = ?',
            [batch.batch_id, lookup.operationId],
          ).rows[0];
          if (row === undefined) return { ok: false, reason: 'operation-not-found' };
          return {
            ok: true,
            kind: storedOperationKind(row.kind),
            operationHash: row.operation_hash,
            descriptor: row.descriptor,
            state: row.state,
          };
        },
        { mode: 'deferred' },
      ),

    sealBatch: (seal) =>
      write(seal.authority, (tx): FolderSyncBatchSealResult => {
        const binding = ownedBinding(tx, brainId, seal.principalId, seal.bindingId);
        if (binding === undefined) return { ok: false, reason: 'binding-not-found' };
        const batch = readBatchRow(tx, binding.binding_id, seal.batchId);
        if (batch === undefined) return { ok: false, reason: 'batch-not-found' };
        if (batch.incarnation_id !== seal.incarnationId)
          return { ok: false, reason: 'stale-incarnation', incarnationId: batch.incarnation_id };
        if (batch.manifest_hash !== seal.manifestHash)
          return { ok: false, reason: 'manifest-mismatch' };
        sealOpenBatch(tx, batch, db.now());
        const sealed = readBatchRow(tx, binding.binding_id, batch.batch_id) ?? batch;
        const current = readBindingRow(tx, brainId, binding.binding_id) ?? binding;
        return { ok: true, batch: batchRecord(tx, current, sealed) };
      }),

    acknowledgeBatch: (acknowledgment) =>
      write(acknowledgment.authority, (tx): FolderSyncBatchAcknowledgmentResult => {
        const binding = ownedBinding(
          tx,
          brainId,
          acknowledgment.principalId,
          acknowledgment.bindingId,
        );
        if (binding === undefined) return { ok: false, reason: 'binding-not-found' };
        const batch = readBatchRow(tx, binding.binding_id, acknowledgment.batchId);
        if (batch === undefined) return { ok: false, reason: 'batch-not-found' };
        if (batch.incarnation_id !== acknowledgment.incarnationId)
          return { ok: false, reason: 'stale-incarnation', incarnationId: batch.incarnation_id };
        if (batch.manifest_hash !== acknowledgment.manifestHash)
          return { ok: false, reason: 'manifest-mismatch' };
        if (isStagingBatch(batch)) return { ok: false, reason: 'batch-staging' };
        if (batch.status === 'open') return { ok: false, reason: 'batch-not-terminal' };
        if (batch.summary_digest !== acknowledgment.summaryDigest)
          return { ok: false, reason: 'summary-mismatch' };
        if (batch.status !== 'compacted') {
          tx.query(
            "UPDATE sync_batches SET status = 'compacted', acknowledged_at = ? WHERE batch_id = ?",
            [db.now(), batch.batch_id],
          );
          tx.query("DELETE FROM sync_operations WHERE batch_id = ? AND cleanup <> 'pending'", [
            batch.batch_id,
          ]);
          tx.query('DELETE FROM sync_batch_pages WHERE batch_id = ?', [batch.batch_id]);
        }
        const compacted = readBatchRow(tx, binding.binding_id, batch.batch_id) ?? batch;
        return { ok: true, batch: batchRecord(tx, binding, compacted) };
      }),

    refuseOperation: ({ authority, ...record }) =>
      write(authority, (tx) => {
        recordOperationRefusal(tx, brainId, record, db.now());
      }),
  };
}
