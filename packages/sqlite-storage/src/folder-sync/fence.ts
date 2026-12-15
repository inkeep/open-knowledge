import {
  earlierSpelledFolderSyncReceipt,
  type FolderSyncOperationKind,
  type FolderSyncOperationRefusalReason,
  type FolderSyncReceipt,
  FolderSyncReceiptSchema,
  FolderSyncStoredReceiptSchema,
  folderSyncOperationKindOf,
} from '@inkeep/openknowledge-core/public-api';
import {
  type FolderSyncBatchRecord,
  type FolderSyncBindingRecord,
  type FolderSyncExecutableOperation,
  FolderSyncFenceError,
  type FolderSyncOperationLookup,
  type FolderSyncOperationRecord,
  type FolderSyncOperationRef,
  type FolderSyncPredecessorLookup,
  type FolderSyncReceiptRecord,
  type FolderSyncRefusalRecord,
  type FolderSyncTerminalOutcome,
  folderSyncResourceKey,
  folderSyncSummaryDigest,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../db/contract.ts';

export interface SyncBindingRow {
  readonly binding_id: string;
  readonly brain_id: string;
  readonly principal_id: string;
  readonly client_binding_id: string;
  readonly incarnation_id: string;
  readonly protocol: number;
  readonly status: 'active' | 'revoked';
  readonly next_sequence: number;
  readonly closed_sequence: number;
  readonly replaced_by: string | null;
  readonly replacement_sealed_batch_id: string | null;
}

export interface SyncBatchRow {
  readonly batch_id: string;
  readonly binding_id: string;
  readonly incarnation_id: string;
  readonly sequence: number;
  readonly review_id: string;
  readonly idempotency_key: string;
  readonly registration_hash: string;
  readonly manifest_hash: string;
  readonly status: 'open' | 'sealed' | 'completed' | 'compacted';
  readonly execution_generation: number;
  readonly summary_digest: string | null;
  readonly staged: number;
  readonly operation_count: number;
}

interface SyncOperationRow {
  readonly operation_id: string;
  readonly kind: string;
  readonly descriptor: string;
  readonly operation_hash: string;
  readonly dependencies: string;
  readonly produced: string;
  readonly state: 'pending' | 'applied' | 'refused';
  readonly receipt: string | null;
  readonly refusal_reason: FolderSyncOperationRefusalReason | null;
  readonly cleanup: 'none' | 'pending' | 'complete';
}

const BINDING_COLUMNS =
  'binding_id, brain_id, principal_id, client_binding_id, incarnation_id, protocol, status, next_sequence, closed_sequence, replaced_by, replacement_sealed_batch_id';

const BATCH_COLUMNS =
  'batch_id, binding_id, incarnation_id, sequence, review_id, idempotency_key, registration_hash, manifest_hash, status, execution_generation, summary_digest, staged, operation_count';

const OPERATION_COLUMNS =
  'operation_id, kind, descriptor, operation_hash, dependencies, produced, state, receipt, refusal_reason, cleanup';

export function readBindingRow(
  tx: BrainTransaction,
  brainId: string,
  bindingId: string,
): SyncBindingRow | undefined {
  return tx.query<SyncBindingRow>(
    `SELECT ${BINDING_COLUMNS} FROM sync_bindings WHERE brain_id = ? AND binding_id = ?`,
    [brainId, bindingId],
  ).rows[0];
}

export function readClientBindingRow(
  tx: BrainTransaction,
  brainId: string,
  principalId: string,
  clientBindingId: string,
): SyncBindingRow | undefined {
  return tx.query<SyncBindingRow>(
    `SELECT ${BINDING_COLUMNS} FROM sync_bindings WHERE brain_id = ? AND principal_id = ? AND client_binding_id = ?`,
    [brainId, principalId, clientBindingId],
  ).rows[0];
}

export function readBatchRow(
  tx: BrainTransaction,
  bindingId: string,
  batchId: string,
): SyncBatchRow | undefined {
  return tx.query<SyncBatchRow>(
    `SELECT ${BATCH_COLUMNS} FROM sync_batches WHERE binding_id = ? AND batch_id = ?`,
    [bindingId, batchId],
  ).rows[0];
}

export function readOpenBatchRow(
  tx: BrainTransaction,
  bindingId: string,
): SyncBatchRow | undefined {
  return tx.query<SyncBatchRow>(
    `SELECT ${BATCH_COLUMNS} FROM sync_batches WHERE binding_id = ? AND status = 'open'`,
    [bindingId],
  ).rows[0];
}

export function readIdempotentBatchRow(
  tx: BrainTransaction,
  bindingId: string,
  idempotencyKey: string,
): SyncBatchRow | undefined {
  return tx.query<SyncBatchRow>(
    `SELECT ${BATCH_COLUMNS} FROM sync_batches WHERE binding_id = ? AND idempotency_key = ?`,
    [bindingId, idempotencyKey],
  ).rows[0];
}

function readOperationRows(tx: BrainTransaction, batchId: string): SyncOperationRow[] {
  return tx.query<SyncOperationRow>(
    `SELECT ${OPERATION_COLUMNS} FROM sync_operations WHERE batch_id = ? ORDER BY ordinal`,
    [batchId],
  ).rows;
}

function readOperationRow(
  tx: BrainTransaction,
  batchId: string,
  operationId: string,
): SyncOperationRow | undefined {
  return tx.query<SyncOperationRow>(
    `SELECT ${OPERATION_COLUMNS} FROM sync_operations WHERE batch_id = ? AND operation_id = ?`,
    [batchId, operationId],
  ).rows[0];
}

export function bindingRecord(row: SyncBindingRow): FolderSyncBindingRecord {
  if (row.protocol !== 1) throw new Error(`Unsupported folder sync protocol ${row.protocol}`);
  return {
    bindingId: row.binding_id,
    clientBindingId: row.client_binding_id,
    incarnationId: row.incarnation_id,
    protocol: 1,
    status: row.status,
  };
}

export function storedOperationKind(kind: string): FolderSyncOperationKind {
  const known = folderSyncOperationKindOf(kind);
  if (known === undefined) throw new Error(`Unknown folder sync operation kind ${kind}`);
  return known;
}

function parsedReceipt(json: string): FolderSyncReceipt {
  return FolderSyncStoredReceiptSchema.parse(JSON.parse(json));
}

function operationRecord(row: SyncOperationRow): FolderSyncOperationRecord {
  const identity = {
    operationId: row.operation_id,
    kind: storedOperationKind(row.kind),
    operationHash: row.operation_hash,
  };
  if (row.state === 'applied' && row.receipt !== null && row.cleanup !== 'none')
    return {
      ...identity,
      state: 'applied',
      receipt: parsedReceipt(row.receipt),
      cleanup: row.cleanup,
    };
  if (row.state === 'refused' && row.refusal_reason !== null)
    return { ...identity, state: 'refused', reason: row.refusal_reason, cleanup: 'none' };
  if (row.state === 'pending') return { ...identity, state: 'pending', cleanup: 'none' };
  throw new Error(`Folder sync operation ${row.operation_id} has an inconsistent terminal record`);
}

export function isStagingBatch(batch: SyncBatchRow): boolean {
  return batch.status === 'open' && Number(batch.staged) === 1;
}

export function readStagedPageTotals(
  tx: BrainTransaction,
  batchId: string,
): { readonly pages: number; readonly operations: number; readonly bytes: number } {
  const row = tx.query<{ pages: number; operations: number; bytes: number }>(
    'SELECT COUNT(*) AS pages, COALESCE(SUM(operation_count), 0) AS operations, COALESCE(SUM(length(CAST(operations AS BLOB))), 0) AS bytes FROM sync_batch_pages WHERE batch_id = ?',
    [batchId],
  ).rows[0];
  return {
    pages: Number(row?.pages ?? 0),
    operations: Number(row?.operations ?? 0),
    bytes: Number(row?.bytes ?? 0),
  };
}

export function batchRecord(
  tx: BrainTransaction,
  binding: SyncBindingRow,
  batch: SyncBatchRow,
): FolderSyncBatchRecord {
  const identity = {
    batchId: batch.batch_id,
    bindingId: batch.binding_id,
    incarnationId: batch.incarnation_id,
    sequence: batch.sequence,
    manifestHash: batch.manifest_hash,
  };
  if (batch.status === 'compacted') {
    if (batch.summary_digest === null)
      throw new Error(`Compacted folder sync batch ${batch.batch_id} has no summary digest`);
    return {
      ...identity,
      compacted: true,
      summaryDigest: batch.summary_digest,
      closedSequence: binding.closed_sequence,
    };
  }
  if (isStagingBatch(batch)) {
    const totals = readStagedPageTotals(tx, batch.batch_id);
    return {
      ...identity,
      compacted: false,
      reviewId: batch.review_id,
      status: 'staging',
      operationCount: Number(batch.operation_count),
      pagesReceived: totals.pages,
      operationsReceived: totals.operations,
    };
  }
  return {
    ...identity,
    compacted: false,
    reviewId: batch.review_id,
    status: batch.status,
    executionGeneration: batch.execution_generation,
    ...(batch.summary_digest === null ? {} : { summaryDigest: batch.summary_digest }),
    operations: readOperationRows(tx, batch.batch_id).map(operationRecord),
  };
}

function terminalOutcome(row: SyncOperationRow): FolderSyncTerminalOutcome {
  const record = operationRecord(row);
  switch (record.state) {
    case 'applied':
      return {
        operationId: record.operationId,
        operationHash: record.operationHash,
        state: 'applied',
        receipt: record.receipt,
      };
    case 'refused':
      return {
        operationId: record.operationId,
        operationHash: record.operationHash,
        state: 'refused',
        reason: record.reason,
      };
    case 'pending':
      throw new Error(`Folder sync operation ${record.operationId} is not terminal`);
  }
}

function terminalDigest(tx: BrainTransaction, batch: SyncBatchRow): string {
  return folderSyncSummaryDigest({
    batchId: batch.batch_id,
    bindingId: batch.binding_id,
    incarnationId: batch.incarnation_id,
    sequence: batch.sequence,
    manifestHash: batch.manifest_hash,
    operations: readOperationRows(tx, batch.batch_id).map(terminalOutcome),
  });
}

function closeBatch(
  tx: BrainTransaction,
  batch: SyncBatchRow,
  status: 'sealed' | 'completed',
  now: number,
): void {
  const digest = terminalDigest(tx, batch);
  tx.query(
    `UPDATE sync_batches SET status = ?, closed_at = ?, summary_digest = ?,
       execution_generation = execution_generation + ?
     WHERE batch_id = ? AND status = 'open'`,
    [status, now, digest, status === 'sealed' ? 1 : 0, batch.batch_id],
  );
  tx.query(
    'UPDATE sync_bindings SET closed_sequence = MAX(closed_sequence, ?) WHERE binding_id = ?',
    [batch.sequence, batch.binding_id],
  );
}

export function sealOpenBatch(tx: BrainTransaction, batch: SyncBatchRow, now: number): void {
  if (batch.status !== 'open') return;
  if (isStagingBatch(batch))
    tx.query('DELETE FROM sync_batch_pages WHERE batch_id = ?', [batch.batch_id]);
  tx.query(
    `UPDATE sync_operations SET state = 'refused', refusal_reason = 'batch_sealed', terminal_at = ?
     WHERE batch_id = ? AND state = 'pending'`,
    [now, batch.batch_id],
  );
  closeBatch(tx, batch, 'sealed', now);
}

function completeIfTerminal(tx: BrainTransaction, batch: SyncBatchRow, now: number): void {
  const pending =
    tx.query<{ count: number }>(
      "SELECT COUNT(*) AS count FROM sync_operations WHERE batch_id = ? AND state = 'pending'",
      [batch.batch_id],
    ).rows[0]?.count ?? 0;
  if (pending === 0) closeBatch(tx, batch, 'completed', now);
}

function fenceError(reason: FolderSyncFenceError['reason'], subject: string): FolderSyncFenceError {
  return new FolderSyncFenceError(reason, `Folder sync ${subject}: ${reason}`);
}

interface OpenOperation {
  readonly binding: SyncBindingRow;
  readonly batch: SyncBatchRow;
  readonly operation: SyncOperationRow;
}

function openOperation(
  tx: BrainTransaction,
  brainId: string,
  ref: FolderSyncOperationRef,
): OpenOperation {
  const binding = readBindingRow(tx, brainId, ref.bindingId);
  if (binding === undefined) throw fenceError('binding-not-found', ref.bindingId);
  if (binding.status !== 'active') throw fenceError('binding-revoked', ref.bindingId);
  if (binding.incarnation_id !== ref.incarnationId)
    throw fenceError('stale-incarnation', ref.incarnationId);
  const batch = readBatchRow(tx, ref.bindingId, ref.batchId);
  if (batch === undefined || batch.incarnation_id !== ref.incarnationId)
    throw fenceError('batch-not-found', ref.batchId);
  if (batch.status !== 'open') throw fenceError('batch-closed', ref.batchId);
  if (isStagingBatch(batch)) throw fenceError('batch-staging', ref.batchId);
  const operation = readOperationRow(tx, ref.batchId, ref.operationId);
  if (operation === undefined) throw fenceError('operation-not-found', ref.operationId);
  if (operation.operation_hash !== ref.operationHash)
    throw fenceError('operation-hash-mismatch', ref.operationId);
  if (operation.state !== 'pending') throw fenceError('operation-terminal', ref.operationId);
  return { binding, batch, operation };
}

function stringArray(json: string): string[] {
  const parsed: unknown = JSON.parse(json);
  if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string'))
    throw new Error('Folder sync operation record holds a malformed list');
  return parsed;
}

function checkedExecutable(
  tx: BrainTransaction,
  brainId: string,
  ref: FolderSyncOperationRef,
): { readonly batch: SyncBatchRow; readonly executable: FolderSyncExecutableOperation } {
  const { batch, operation } = openOperation(tx, brainId, ref);
  const dependencies = stringArray(operation.dependencies);
  const predecessors = dependencies.map((dependency) => ({
    dependency,
    state: readOperationRow(tx, ref.batchId, dependency)?.state,
  }));
  const refused = predecessors.find(({ state }) => state === 'refused');
  if (refused !== undefined)
    throw fenceError('dependency-refused', `${ref.operationId} after ${refused.dependency}`);
  const waiting = predecessors.find(({ state }) => state !== 'applied');
  if (waiting !== undefined)
    throw fenceError('dependency-not-applied', `${ref.operationId} after ${waiting.dependency}`);
  return {
    batch,
    executable: {
      ref,
      kind: storedOperationKind(operation.kind),
      descriptor: operation.descriptor,
      sequence: batch.sequence,
      executionGeneration: batch.execution_generation,
      dependencies,
      produced: stringArray(operation.produced),
    },
  };
}

export function assertOperationExecutable(
  tx: BrainTransaction,
  brainId: string,
  ref: FolderSyncOperationRef,
): FolderSyncExecutableOperation {
  return checkedExecutable(tx, brainId, ref).executable;
}

function sameResourceKeys(expected: readonly string[], receipt: FolderSyncReceipt): boolean {
  const produced = receipt.produced.map(({ resource }) => folderSyncResourceKey(resource));
  const unique = new Set(produced);
  return (
    unique.size === produced.length &&
    unique.size === new Set(expected).size &&
    expected.every((key) => unique.has(key))
  );
}

function receiptNamesItem(descriptor: string, receipt: FolderSyncReceipt): boolean {
  const parsed = JSON.parse(descriptor) as {
    readonly item?: { readonly resource: { readonly kind: string; readonly itemId: string } };
  };
  if (parsed.item === undefined) return true;
  return (
    parsed.item.resource.kind === receipt.item.kind &&
    parsed.item.resource.itemId === receipt.item.itemId
  );
}

export function recordOperationReceipt(
  tx: BrainTransaction,
  brainId: string,
  record: FolderSyncReceiptRecord,
  now: number,
): void {
  const { batch, executable } = checkedExecutable(tx, brainId, record.ref);
  const parsed = FolderSyncReceiptSchema.safeParse(record.receipt);
  if (
    !parsed.success ||
    !sameResourceKeys(executable.produced, parsed.data) ||
    !receiptNamesItem(executable.descriptor, parsed.data)
  )
    throw fenceError('receipt-mismatch', record.ref.operationId);
  tx.query(
    `UPDATE sync_operations SET state = 'applied', receipt = ?, cleanup = ?, terminal_at = ?
     WHERE batch_id = ? AND operation_id = ? AND state = 'pending'`,
    [
      JSON.stringify(earlierSpelledFolderSyncReceipt(parsed.data)),
      record.cleanup,
      now,
      record.ref.batchId,
      record.ref.operationId,
    ],
  );
  completeIfTerminal(tx, batch, now);
}

export function recordOperationRefusal(
  tx: BrainTransaction,
  brainId: string,
  record: FolderSyncRefusalRecord,
  now: number,
): void {
  const { batch } = openOperation(tx, brainId, record.ref);
  tx.query(
    `UPDATE sync_operations SET state = 'refused', refusal_reason = ?, terminal_at = ?
     WHERE batch_id = ? AND operation_id = ? AND state = 'pending'`,
    [record.reason, now, record.ref.batchId, record.ref.operationId],
  );
  completeIfTerminal(tx, batch, now);
}

export function readPredecessorPostState(
  tx: BrainTransaction,
  brainId: string,
  lookup: FolderSyncPredecessorLookup,
): string {
  const subject = `${lookup.predecessorId} in ${lookup.batchId}`;
  const binding = readBindingRow(tx, brainId, lookup.bindingId);
  const batch = binding && readBatchRow(tx, lookup.bindingId, lookup.batchId);
  if (batch === undefined || batch.status === 'compacted')
    throw fenceError('predecessor-unavailable', subject);
  const predecessor = readOperationRow(tx, lookup.batchId, lookup.predecessorId);
  if (predecessor?.state !== 'applied' || predecessor.receipt === null)
    throw fenceError('predecessor-unavailable', subject);
  const key = folderSyncResourceKey(lookup.resource);
  const produced = parsedReceipt(predecessor.receipt).produced.find(
    ({ resource }) => folderSyncResourceKey(resource) === key,
  );
  if (produced === undefined) throw fenceError('predecessor-unavailable', subject);
  return produced.version;
}

export function readOperationOutcome(
  tx: BrainTransaction,
  brainId: string,
  lookup: FolderSyncOperationLookup,
): FolderSyncOperationRecord | undefined {
  const binding = readBindingRow(tx, brainId, lookup.bindingId);
  const batch = binding && readBatchRow(tx, lookup.bindingId, lookup.batchId);
  if (batch === undefined || batch.status === 'compacted') return undefined;
  const row = readOperationRow(tx, lookup.batchId, lookup.operationId);
  return row === undefined ? undefined : operationRecord(row);
}

export function completeOperationCleanup(
  tx: BrainTransaction,
  brainId: string,
  lookup: FolderSyncOperationLookup,
): void {
  const binding = readBindingRow(tx, brainId, lookup.bindingId);
  const batch = binding && readBatchRow(tx, lookup.bindingId, lookup.batchId);
  if (batch === undefined) throw fenceError('batch-not-found', lookup.batchId);
  if (batch.status === 'compacted')
    tx.query(
      "DELETE FROM sync_operations WHERE batch_id = ? AND operation_id = ? AND cleanup = 'pending'",
      [lookup.batchId, lookup.operationId],
    );
  else
    tx.query(
      `UPDATE sync_operations SET cleanup = 'complete'
       WHERE batch_id = ? AND operation_id = ? AND state = 'applied' AND cleanup = 'pending'`,
      [lookup.batchId, lookup.operationId],
    );
}
