import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import {
  earlierSpelledFolderSyncOperation,
  earlierSpelledFolderSyncOperationKind,
  earlierSpelledFolderSyncReceipt,
  type FolderSyncOperation,
  type FolderSyncOperationKind,
  type FolderSyncOperationRefusalReason,
  type FolderSyncReceipt,
  FolderSyncStoredOperationSchema,
  FolderSyncStoredReceiptSchema,
  folderSyncOperationKindOf,
  type OpenEnum,
} from '@inkeep/openknowledge-core/public-api';
import { type CloudEtag, cloudEquivalent, parseCloudEtag } from '../asset-model.ts';
import type { HeldConflictStore } from '../binding-safety/held-conflict-store.ts';
import type { FolderSyncBindingIdentity } from './identity.ts';

const RETAINED_ACKNOWLEDGED_BATCHES = 100;

export type BatchOrigin = 'approved' | 'automatic';

type BatchState = 'intent' | 'open' | 'terminal' | 'acknowledged';

type RemoteState = 'unsent' | 'sent' | 'applied' | 'refused';

export type LocalPhase = 'pending' | 'done' | 'retained' | 'not-required';

export interface StoredFolderSyncBinding {
  readonly clientBindingId: string;
  readonly identity: FolderSyncBindingIdentity | null;
  readonly replaces: PendingReplacement | null;
}

export interface PendingReplacement {
  readonly bindingId: string;
  readonly incarnationId: string;
  readonly stateDir: string;
  readonly workspaceId: string;
}

interface JournalOperationInput {
  readonly operation: FolderSyncOperation;
  readonly operationHash: string;
  readonly sourcePath: string | null;
}

export interface JournalBatchInput {
  readonly origin: BatchOrigin;
  readonly reviewId: string;
  readonly reviewRevision: number;
  readonly safetyGeneration: number;
  readonly policyVersion: number;
  readonly identity: FolderSyncBindingIdentity;
  readonly manifestHash: string;
  readonly operations: readonly JournalOperationInput[];
}

export interface OperationAttempt {
  readonly batchKey: string;
  readonly operationId: string;
}

export interface JournalOperation {
  readonly position: number;
  readonly operationId: string;
  readonly kind: FolderSyncOperationKind;
  readonly operation: FolderSyncOperation;
  readonly operationHash: string;
  readonly sourcePath: string | null;
  readonly remote: RemoteState;
  readonly attempted: boolean;
  readonly receipt: FolderSyncReceipt | null;
  readonly refusalReason: ReportedRefusalReason | null;
  readonly uploadId: string | null;
  readonly uploadParts: number | null;
  readonly uploadEtag: CloudEtag | null;
  readonly localPhase: LocalPhase;
}

export interface JournalBatch {
  readonly batchKey: string;
  readonly origin: BatchOrigin;
  readonly reviewId: string;
  readonly reviewRevision: number;
  readonly safetyGeneration: number;
  readonly policyVersion: number;
  readonly idempotencyKey: string;
  readonly identity: FolderSyncBindingIdentity;
  readonly manifestHash: string;
  readonly operationCount: number;
  readonly batchId: string | null;
  readonly sequence: number | null;
  readonly state: BatchState;
  readonly interrupted: boolean;
  readonly summaryDigest: string | null;
  readonly createdMs: number;
  readonly operations: readonly JournalOperation[];
}

export type ReportedRefusalReason = OpenEnum<FolderSyncOperationRefusalReason>;

export type RemoteOutcome =
  | { readonly state: 'applied'; readonly receipt: FolderSyncReceipt }
  | { readonly state: 'refused'; readonly reason: ReportedRefusalReason };

export interface OutcomeCounts {
  readonly applied: number;
  readonly refused: number;
  readonly checking: number;
  readonly notAttempted: number;
}

export interface JournalStatus {
  readonly pendingOutcomeCount: number;
  readonly latest:
    | (OutcomeCounts & { readonly batchKey: string; readonly interrupted: boolean })
    | null;
}

class FolderSyncJournalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FolderSyncJournalError';
  }
}

function text(value: SQLOutputValue | undefined, column: string): string {
  if (typeof value !== 'string' || value === '')
    throw new FolderSyncJournalError(`folder sync journal column ${column} is not text`);
  return value;
}

function reported(value: SQLOutputValue, column: string): string {
  if (typeof value !== 'string')
    throw new FolderSyncJournalError(`folder sync journal column ${column} is not text`);
  return value;
}

function optionalText(value: SQLOutputValue | undefined): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function count(value: SQLOutputValue | undefined, column: string): number {
  const number = typeof value === 'bigint' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 0)
    throw new FolderSyncJournalError(`folder sync journal column ${column} is not a count`);
  return number;
}

function optionalEtag(value: SQLOutputValue | undefined): CloudEtag | null {
  const text = optionalText(value);
  if (text === null) return null;
  const etag = parseCloudEtag(text);
  if (etag === null)
    throw new FolderSyncJournalError('folder sync journal column upload_etag is not an etag');
  return etag;
}

function optionalCount(value: SQLOutputValue | undefined, column: string): number | null {
  return value === null || value === undefined ? null : count(value, column);
}

function oneOf<T extends string>(value: SQLOutputValue | undefined, options: readonly T[]): T {
  const match = options.find((option) => option === value);
  if (match === undefined)
    throw new FolderSyncJournalError(`folder sync journal value ${String(value)} is unknown`);
  return match;
}

function operationKind(value: SQLOutputValue | undefined): FolderSyncOperationKind {
  const kind = folderSyncOperationKindOf(value);
  if (kind === undefined)
    throw new FolderSyncJournalError(`folder sync journal value ${String(value)} is unknown`);
  return kind;
}

function parseJson<T>(value: SQLOutputValue | undefined, column: string): T {
  try {
    return JSON.parse(text(value, column)) as T;
  } catch (error) {
    if (error instanceof FolderSyncJournalError) throw error;
    throw new FolderSyncJournalError(`folder sync journal column ${column} is not JSON`);
  }
}

function validatedJson<T>(
  value: SQLOutputValue | undefined,
  column: string,
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
): T {
  const result = schema.safeParse(parseJson<unknown>(value, column));
  if (!result.success)
    throw new FolderSyncJournalError(`folder sync journal column ${column} is malformed`);
  return result.data;
}

function parseReplacement(value: SQLOutputValue | undefined): PendingReplacement | null {
  if (value === null || value === undefined) return null;
  const parsed = parseJson<Record<string, unknown>>(value, 'replaces');
  const { bindingId, incarnationId, stateDir, workspaceId } = parsed;
  if (
    typeof bindingId !== 'string' ||
    typeof incarnationId !== 'string' ||
    typeof stateDir !== 'string' ||
    typeof workspaceId !== 'string'
  )
    throw new FolderSyncJournalError('folder sync journal replacement is malformed');
  return { bindingId, incarnationId, stateDir, workspaceId };
}

function categorize(operation: JournalOperation): keyof OutcomeCounts {
  switch (operation.remote) {
    case 'applied':
      return 'applied';
    case 'sent':
      return 'checking';
    case 'unsent':
      return 'notAttempted';
    case 'refused':
      return operation.refusalReason === 'batch_sealed' && !operation.attempted
        ? 'notAttempted'
        : 'refused';
  }
}

export function countOutcomes(operations: readonly JournalOperation[]): OutcomeCounts {
  const counts = { applied: 0, refused: 0, checking: 0, notAttempted: 0 };
  for (const operation of operations) counts[categorize(operation)] += 1;
  return counts;
}

export class FolderSyncJournal {
  readonly #db: DatabaseSync;
  readonly #workspaceId: string;
  readonly #now: () => number;
  readonly #localSteps: Pick<HeldConflictStore, 'recoverableReviewIds'>;
  readonly #settleRefusedModeAttempt: (attempt: OperationAttempt) => void;

  constructor(
    db: DatabaseSync,
    workspaceId: string,
    localSteps: Pick<HeldConflictStore, 'recoverableReviewIds'>,
    settleRefusedModeAttempt: (attempt: OperationAttempt) => void,
    now: () => number = Date.now,
  ) {
    this.#db = db;
    this.#workspaceId = workspaceId;
    this.#now = now;
    this.#localSteps = localSteps;
    this.#settleRefusedModeAttempt = settleRefusedModeAttempt;
  }

  readBinding(): StoredFolderSyncBinding | null {
    const row = this.#db
      .prepare(
        `SELECT client_binding_id, binding_id, incarnation_id, replaces
           FROM folder_sync_binding WHERE workspace_id = ?`,
      )
      .get(this.#workspaceId);
    if (row === undefined) return null;
    const bindingId = optionalText(row.binding_id);
    const incarnationId = optionalText(row.incarnation_id);
    return {
      clientBindingId: text(row.client_binding_id, 'client_binding_id'),
      identity: bindingId === null || incarnationId === null ? null : { bindingId, incarnationId },
      replaces: parseReplacement(row.replaces),
    };
  }

  ensureClientBindingId(): string {
    const existing = this.readBinding();
    if (existing !== null) return existing.clientBindingId;
    const clientBindingId = `ok-daemon-${randomUUID()}`;
    this.#db
      .prepare(
        `INSERT INTO folder_sync_binding (workspace_id, client_binding_id, updated_at)
         VALUES (?, ?, ?) ON CONFLICT(workspace_id) DO NOTHING`,
      )
      .run(this.#workspaceId, clientBindingId, this.#now());
    const stored = this.readBinding();
    if (stored === null) throw new FolderSyncJournalError('the folder sync binding vanished');
    return stored.clientBindingId;
  }

  writeIdentity(identity: FolderSyncBindingIdentity): void {
    this.#updateBinding(
      'binding_id = ?, incarnation_id = ?, replaces = NULL',
      identity.bindingId,
      identity.incarnationId,
    );
  }

  writeReplacement(replaces: PendingReplacement): void {
    this.ensureClientBindingId();
    this.#updateBinding('replaces = ?', JSON.stringify(replaces));
  }

  forgetIdentity(): void {
    const clientBindingId = `ok-daemon-${randomUUID()}`;
    this.ensureClientBindingId();
    this.#updateBinding(
      'client_binding_id = ?, binding_id = NULL, incarnation_id = NULL',
      clientBindingId,
    );
  }

  createBatch(input: JournalBatchInput): JournalBatch {
    const batchKey = randomUUID();
    const now = this.#now();
    this.#transaction(() => {
      this.#db
        .prepare(
          `INSERT INTO folder_sync_batch
             (workspace_id, batch_key, origin, review_id, review_revision, safety_generation,
              policy_version, idempotency_key, binding_id, incarnation_id, manifest_hash,
              operation_count, state, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'intent', ?, ?)`,
        )
        .run(
          this.#workspaceId,
          batchKey,
          input.origin,
          input.reviewId,
          input.reviewRevision,
          input.safetyGeneration,
          input.policyVersion,
          `ok-batch-${batchKey}`,
          input.identity.bindingId,
          input.identity.incarnationId,
          input.manifestHash,
          input.operations.length,
          now,
          now,
        );
      const insert = this.#db.prepare(
        `INSERT INTO folder_sync_operation
           (workspace_id, batch_key, position, operation_id, kind, descriptor, operation_hash,
            source_path, local_phase, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      );
      input.operations.forEach((entry, position) => {
        insert.run(
          this.#workspaceId,
          batchKey,
          position,
          entry.operation.operationId,
          earlierSpelledFolderSyncOperationKind(entry.operation.kind),
          JSON.stringify(earlierSpelledFolderSyncOperation(entry.operation)),
          entry.operationHash,
          entry.sourcePath,
          now,
        );
      });
    });
    const batch = this.readBatch(batchKey);
    if (batch === null) throw new FolderSyncJournalError('the folder sync batch vanished');
    return batch;
  }

  readBatch(batchKey: string): JournalBatch | null {
    const row = this.#db
      .prepare('SELECT * FROM folder_sync_batch WHERE workspace_id = ? AND batch_key = ?')
      .get(this.#workspaceId, batchKey);
    if (row === undefined) return null;
    const operations = this.#db
      .prepare(
        `SELECT * FROM folder_sync_operation WHERE workspace_id = ? AND batch_key = ?
         ORDER BY position`,
      )
      .all(this.#workspaceId, batchKey)
      .map((op) => this.#operationOf(op));
    return {
      batchKey,
      origin: oneOf(row.origin, ['approved', 'automatic'] as const),
      reviewId: text(row.review_id, 'review_id'),
      reviewRevision: count(row.review_revision, 'review_revision'),
      safetyGeneration: count(row.safety_generation, 'safety_generation'),
      policyVersion: count(row.policy_version, 'policy_version'),
      idempotencyKey: text(row.idempotency_key, 'idempotency_key'),
      identity: {
        bindingId: text(row.binding_id, 'binding_id'),
        incarnationId: text(row.incarnation_id, 'incarnation_id'),
      },
      manifestHash: text(row.manifest_hash, 'manifest_hash'),
      operationCount: count(row.operation_count, 'operation_count'),
      batchId: optionalText(row.batch_id),
      sequence: optionalCount(row.sequence, 'sequence'),
      state: oneOf(row.state, ['intent', 'open', 'terminal', 'acknowledged'] as const),
      interrupted: count(row.interrupted, 'interrupted') === 1,
      summaryDigest: optionalText(row.summary_digest),
      createdMs: count(row.created_at, 'created_at'),
      operations,
    };
  }

  batches(): JournalBatch[] {
    return this.#db
      .prepare(
        `SELECT batch_key FROM folder_sync_batch WHERE workspace_id = ?
          ORDER BY created_at, batch_key`,
      )
      .all(this.#workspaceId)
      .map((row) => this.readBatch(text(row.batch_key, 'batch_key')))
      .filter((batch): batch is JournalBatch => batch !== null);
  }

  automaticCreation(path: string): 'not-applied' | 'unknown' | { itemId: string } {
    if (this.readBinding()?.identity == null) return 'unknown';
    const batches = this.#db
      .prepare(
        `SELECT batch_key, state FROM folder_sync_batch
          WHERE workspace_id = ? AND origin = 'automatic'`,
      )
      .all(this.#workspaceId);
    const acknowledged = batches.filter((row) => row.state === 'acknowledged');
    if (acknowledged.length >= RETAINED_ACKNOWLEDGED_BATCHES) return 'unknown';
    let applied: { itemId: string } | undefined;
    for (const row of batches) {
      const batch = this.readBatch(text(row.batch_key, 'batch_key'));
      if (batch === null) return 'unknown';
      for (const { operation, remote, receipt } of batch.operations) {
        if (operation.kind !== 'document_create' || !cloudEquivalent(operation.path, path))
          continue;
        if (remote === 'refused' || remote === 'unsent') continue;
        if (applied || remote !== 'applied' || receipt?.item.kind !== 'document') return 'unknown';
        applied = { itemId: receipt.item.itemId };
      }
    }
    return applied ?? 'not-applied';
  }

  unacknowledged(): JournalBatch[] {
    return this.#db
      .prepare(
        `SELECT batch_key FROM folder_sync_batch
          WHERE workspace_id = ? AND state <> 'acknowledged' ORDER BY created_at, batch_key`,
      )
      .all(this.#workspaceId)
      .map((row) => this.readBatch(text(row.batch_key, 'batch_key')))
      .filter((batch): batch is JournalBatch => batch !== null);
  }

  findByUpload(uploadId: string): { batch: JournalBatch; operation: JournalOperation } | null {
    const row = this.#db
      .prepare(
        `SELECT batch_key, position FROM folder_sync_operation
          WHERE workspace_id = ? AND upload_id = ? ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(this.#workspaceId, uploadId);
    if (row === undefined) return null;
    const batch = this.readBatch(text(row.batch_key, 'batch_key'));
    const position = count(row.position, 'position');
    const operation = batch?.operations.find((op) => op.position === position);
    return batch === null || operation === undefined ? null : { batch, operation };
  }

  markRegistered(batchKey: string, batchId: string, sequence: number): void {
    this.#updateBatch(batchKey, "batch_id = ?, sequence = ?, state = 'open'", batchId, sequence);
  }

  markSent(batchKey: string, position: number): void {
    this.#updateOperation(
      batchKey,
      position,
      "remote = 'sent', attempted = 1",
      "remote IN ('unsent', 'sent')",
    );
  }

  markUnsent(batchKey: string, position: number): void {
    this.#updateOperation(
      batchKey,
      position,
      "remote = 'unsent', attempted = 0",
      "remote = 'sent'",
    );
  }

  attachUpload(batchKey: string, position: number, uploadId: string, parts: number): void {
    this.#updateOperation(
      batchKey,
      position,
      'upload_id = ?, upload_parts = ?',
      null,
      uploadId,
      parts,
    );
  }

  attachUploadEtag(batchKey: string, position: number, etag: CloudEtag): void {
    this.#updateOperation(batchKey, position, 'upload_etag = ?', null, etag);
  }

  recordOutcome(batchKey: string, position: number, outcome: RemoteOutcome): void {
    if (outcome.state === 'applied')
      this.#updateOperation(
        batchKey,
        position,
        "remote = 'applied', receipt = ?, refusal_reason = NULL",
        "remote <> 'refused'",
        JSON.stringify(earlierSpelledFolderSyncReceipt(outcome.receipt)),
      );
    else
      this.#transaction(() => {
        const refused = this.#db
          .prepare(
            `UPDATE folder_sync_operation
                SET remote = 'refused', refusal_reason = ?, receipt = NULL,
                    local_phase = 'not-required', updated_at = ?
              WHERE workspace_id = ? AND batch_key = ? AND position = ? AND remote <> 'applied'
          RETURNING kind, operation_id`,
          )
          .get(outcome.reason, this.#now(), this.#workspaceId, batchKey, position);
        if (refused !== undefined && refused.kind === 'document_mode')
          this.#settleRefusedModeAttempt({
            batchKey,
            operationId: text(refused.operation_id, 'operation_id'),
          });
      });
  }

  markInterrupted(batchKey: string): void {
    this.#updateBatch(batchKey, 'interrupted = 1');
  }

  markTerminal(batchKey: string, summaryDigest: string): void {
    this.#updateBatch(batchKey, "state = 'terminal', summary_digest = ?", summaryDigest);
  }

  markLocalPhase(batchKey: string, position: number, phase: LocalPhase): void {
    this.#updateOperation(batchKey, position, 'local_phase = ?', "local_phase = 'pending'", phase);
  }

  markDelivered(batchKey: string, positions: readonly number[]): void {
    this.#transaction(() => {
      for (const position of positions) this.markLocalPhase(batchKey, position, 'not-required');
    });
  }

  markAcknowledged(batchKey: string): void {
    this.#updateBatch(batchKey, "state = 'acknowledged'");
    this.#pruneAcknowledged();
  }

  status(): JournalStatus {
    const pending = this.#db
      .prepare(
        `SELECT COUNT(*) AS n FROM folder_sync_operation o
           JOIN folder_sync_batch b ON b.workspace_id = o.workspace_id AND b.batch_key = o.batch_key
          WHERE o.workspace_id = ? AND o.remote = 'sent' AND b.state <> 'acknowledged'`,
      )
      .get(this.#workspaceId);
    const latest = this.#db
      .prepare(
        `SELECT batch_key, interrupted FROM folder_sync_batch WHERE workspace_id = ? AND origin = 'approved'
          ORDER BY created_at DESC, batch_key DESC LIMIT 1`,
      )
      .get(this.#workspaceId);
    const batchKey = latest === undefined ? null : text(latest.batch_key, 'batch_key');
    return {
      pendingOutcomeCount: count(pending?.n, 'n'),
      latest:
        latest === undefined || batchKey === null
          ? null
          : {
              batchKey,
              interrupted: count(latest.interrupted, 'interrupted') === 1,
              ...this.#outcomes(batchKey),
            },
    };
  }

  #outcomes(batchKey: string): OutcomeCounts {
    const row = this.#db
      .prepare(`SELECT
      COALESCE(SUM(remote = 'applied'), 0) AS applied,
      COALESCE(SUM(remote = 'sent'), 0) AS checking,
      COALESCE(SUM(remote = 'unsent' OR (remote = 'refused' AND refusal_reason = 'batch_sealed' AND attempted = 0)), 0) AS not_attempted,
      COALESCE(SUM(remote = 'refused' AND NOT (refusal_reason = 'batch_sealed' AND attempted = 0)), 0) AS refused
      FROM folder_sync_operation WHERE workspace_id = ? AND batch_key = ?`)
      .get(this.#workspaceId, batchKey);
    return {
      applied: count(row?.applied, 'applied'),
      checking: count(row?.checking, 'checking'),
      refused: count(row?.refused, 'refused'),
      notAttempted: count(row?.not_attempted, 'not_attempted'),
    };
  }

  #operationOf(row: Record<string, SQLOutputValue>): JournalOperation {
    const remote = oneOf(row.remote, ['unsent', 'sent', 'applied', 'refused'] as const);
    const kind = operationKind(row.kind);
    const operation = validatedJson(row.descriptor, 'descriptor', FolderSyncStoredOperationSchema);
    if (operation.kind !== kind || operation.operationId !== row.operation_id)
      throw new FolderSyncJournalError(
        'folder sync journal descriptor identity does not match its row',
      );
    return {
      position: count(row.position, 'position'),
      operationId: text(row.operation_id, 'operation_id'),
      kind,
      operation,
      operationHash: text(row.operation_hash, 'operation_hash'),
      sourcePath: optionalText(row.source_path),
      remote,
      attempted: count(row.attempted, 'attempted') === 1,
      receipt:
        row.receipt === null || row.receipt === undefined
          ? null
          : validatedJson(row.receipt, 'receipt', FolderSyncStoredReceiptSchema),
      refusalReason:
        row.refusal_reason == null ? null : reported(row.refusal_reason, 'refusal_reason'),
      uploadId: optionalText(row.upload_id),
      uploadParts: optionalCount(row.upload_parts, 'upload_parts'),
      uploadEtag: optionalEtag(row.upload_etag),
      localPhase: oneOf(row.local_phase, ['pending', 'done', 'retained', 'not-required'] as const),
    };
  }

  #pruneAcknowledged(): void {
    this.#transaction(() => {
      const protectedReviews = this.#localSteps.recoverableReviewIds();
      for (const origin of ['automatic', 'approved']) {
        const stale = this.#db
          .prepare(
            `SELECT batch_key, review_id FROM folder_sync_batch
            WHERE workspace_id = ? AND origin = ? AND state = 'acknowledged'
            ORDER BY created_at DESC, batch_key DESC LIMIT -1 OFFSET ?`,
          )
          .all(this.#workspaceId, origin, RETAINED_ACKNOWLEDGED_BATCHES);
        for (const row of stale) {
          if (origin === 'approved' && protectedReviews.has(text(row.review_id, 'review_id')))
            continue;
          const batchKey = text(row.batch_key, 'batch_key');
          this.#db
            .prepare('DELETE FROM folder_sync_operation WHERE workspace_id = ? AND batch_key = ?')
            .run(this.#workspaceId, batchKey);
          this.#db
            .prepare('DELETE FROM folder_sync_batch WHERE workspace_id = ? AND batch_key = ?')
            .run(this.#workspaceId, batchKey);
        }
      }
    });
  }

  #updateBinding(assignments: string, ...values: (string | number | null)[]): void {
    const result = this.#db
      .prepare(
        `UPDATE folder_sync_binding SET ${assignments}, updated_at = ? WHERE workspace_id = ?`,
      )
      .run(...values, this.#now(), this.#workspaceId);
    if (Number(result.changes) !== 1)
      throw new FolderSyncJournalError('the folder sync binding record is missing');
  }

  #updateBatch(batchKey: string, assignments: string, ...values: (string | number)[]): void {
    const result = this.#db
      .prepare(
        `UPDATE folder_sync_batch SET ${assignments}, updated_at = ?
          WHERE workspace_id = ? AND batch_key = ? AND state <> 'acknowledged'`,
      )
      .run(...values, this.#now(), this.#workspaceId, batchKey);
    if (Number(result.changes) !== 1 && this.readBatch(batchKey) === null)
      throw new FolderSyncJournalError('the folder sync batch record is missing');
  }

  #updateOperation(
    batchKey: string,
    position: number,
    assignments: string,
    guard: string | null,
    ...values: (string | number)[]
  ): void {
    this.#db
      .prepare(
        `UPDATE folder_sync_operation SET ${assignments}, updated_at = ?
          WHERE workspace_id = ? AND batch_key = ? AND position = ?${guard === null ? '' : ` AND ${guard}`}`,
      )
      .run(...values, this.#now(), this.#workspaceId, batchKey, position);
  }

  #transaction(body: () => void): void {
    if (this.#db.isTransaction) {
      body();
      return;
    }
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      body();
      this.#db.exec('COMMIT');
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw error;
    }
  }
}
