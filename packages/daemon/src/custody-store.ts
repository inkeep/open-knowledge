import { rmSync } from 'node:fs';
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { withSpanSync } from '@inkeep/openknowledge-server/telemetry';
import { LEGACY_RECOVERY_EPISODES } from '@inkeep/openknowledge-sqlite-storage/local-projection/recovery-migration';
import {
  type RecoveryEpisode,
  RecoveryEpisodeSchema,
  type RecoveryEvidence,
  type RecoveryOperation,
  RecoveryOperationSchema,
} from '@inkeep/openknowledge-sqlite-storage/local-projection/recovery-state';
import * as Y from 'yjs';
import { AssetCustody, type SettlementInput as AssetSettlementInput } from './asset-custody.ts';
import { type AssetId, pathFold, sha256Bytes } from './asset-model.ts';
import { BranchLockStore } from './binding-safety/branch-lock-store.ts';
import { HeldConflictStore } from './binding-safety/held-conflict-store.ts';
import { BindingReviewStore } from './binding-safety/review-store.ts';
import { ROOT_HOLD_KINDS } from './binding-safety/safety-model.ts';
import { BindingSafetyStore } from './binding-safety/safety-store.ts';
import { UnackedPushStore } from './binding-safety/unacked-push-store.ts';
import { openCustodyDatabase } from './custody-migrations.ts';
import { type FileId, fileIdOfIdentity, fileIdsAsText, optFileId } from './file-id.ts';
import { FolderSyncJournal, type OperationAttempt } from './folder-sync/journal.ts';
import { birthsAgree } from './fs-identity.ts';
import { type DaemonLogger, getDaemonLogger } from './logger.ts';
import {
  ACKNOWLEDGED_FILE_OP_ID,
  type AcknowledgedFile,
  decodeFileObservation,
  decodePublication,
  encodeFileObservation,
  encodePublication,
  equalPublicationBytes,
  equalPublishedFiles,
  type FileObservation,
  PUBLICATION_OP_ID,
  type PublicationRecord,
} from './publication.ts';
import {
  decodePublicationAbsence,
  encodePublicationAbsence,
  PUBLICATION_ABSENCE_OP_ID,
  type PublicationAbsence,
} from './publication-absence.ts';
import { SymlinkCustody } from './symlink-custody.ts';

export type { AcknowledgedFile, FileObservation, PublicationRecord } from './publication.ts';

export interface DocKey {
  readonly workspaceId: string;
  readonly docId: string;
}

export interface OriginalOperationInput extends DocKey {
  readonly operationId: string;
  readonly incidentId: string;
  readonly accountId: string;
  readonly bindingId: string;
  readonly origin: string;
  readonly evidence: RecoveryEvidence;
  readonly startedAtMs: number;
  readonly deadlineAtMs: number;
  readonly maxAttempts: number;
}

const EPISODE_COLUMNS = `incident_id AS incidentId, workspace_id AS workspaceId, doc_id AS docId,
  account_id AS accountId, binding_id AS bindingId, evidence, origin, trigger, lifecycle, stage,
  attempts, started_at AS startedAtMs, deadline_at AS deadlineAtMs, next_due_at AS nextDueAtMs,
  replacement_id AS replacementId, outcome, checkpoint_refs AS checkpointRefs`;

const OPERATION_COLUMNS = `operation_id AS operationId, incident_id AS incidentId,
  workspace_id AS workspaceId, doc_id AS docId, account_id AS accountId, binding_id AS bindingId,
  origin, started_at AS startedAtMs, completed_at AS completedAtMs, outcome`;

const CHECKPOINT_ROLES = [
  'disk',
  'base',
  'replica',
  'replica-opaque',
  'live',
  'conflict-base',
  'conflict-ours',
  'conflict-theirs',
] as const;

type CheckpointRole = (typeof CHECKPOINT_ROLES)[number];

export interface CheckpointVersion {
  readonly role: CheckpointRole;
  readonly bytes: Uint8Array;
}

export interface RetainedCheckpointVersion extends CheckpointVersion {
  readonly relPath: string;
  readonly contentHash: string;
}

export interface CheckpointCapture {
  readonly key: DocKey;
  readonly incidentId: string;
  readonly checkpointId: string;
  readonly replacementId?: string;
  readonly relPath: string;
  readonly versions: readonly CheckpointVersion[];
}

const CHECKPOINT_REASON = /^checkpoint:([^:]+):(.+)$/;

export interface PendingOp {
  readonly opId: string;
  readonly payload: Uint8Array;
}

export interface DocMapping {
  readonly relPath: string;
  readonly fileIdentity?: string | null;
  readonly fileBirth?: string | null;
  readonly inode?: FileId | null;
  readonly size?: number | null;
  readonly mtimeMs?: number | null;
  readonly contentHash?: string | null;
  readonly remoteRevision?: string | null;
  readonly executable?: boolean;
}

export interface DocMappingWithId extends DocMapping {
  readonly docId: string;
}

export interface TombstoneRecord {
  readonly id: number;
  readonly docId: string;
  readonly relPath: string;
  readonly contentHash: string;
  readonly createdSeq: number;
}

export interface Settlement {
  readonly key: DocKey;
  readonly seq: number;
  readonly replicaUpdate: Uint8Array;
  readonly baseBytes: Uint8Array;
  readonly pendingOps?: readonly PendingOp[];
  readonly mapping?: DocMapping;
  readonly observedFile?: FileObservation;
}

export type OrderedCommitStep = 'replica' | 'pending' | 'mapping' | 'base';

export interface CommitOptions {
  readonly degraded?: boolean;
  readonly haltAfterStep?: OrderedCommitStep;
}

export interface ReplicaRecord {
  readonly seq: number;
  readonly updateBytes: Uint8Array;
}

export interface BaseRecord {
  readonly seq: number;
  readonly baseBytes: Uint8Array;
}

export interface CustodyInvariantState {
  readonly replicaSeq: number | null;
  readonly baseSeq: number | null;
  readonly baseAhead: boolean;
}

export interface ConflictInput {
  readonly reason: string;
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
}

export interface ConflictRow {
  readonly reason: string;
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
  readonly createdSeq: number | null;
}

export interface QuarantineRow {
  readonly reason: string;
}

export interface NoticeInput {
  readonly actor: string;
  readonly reason: string;
  readonly doc?: string | null;
  readonly detail?: string | null;
  readonly createdSeq?: number | null;
}

export interface NoticeRow {
  readonly id: number;
  readonly actor: string;
  readonly reason: string;
  readonly doc: string | null;
  readonly detail: string | null;
  readonly createdSeq: number | null;
}

export interface DocStatusRow {
  readonly docId: string;
  readonly incidentId: string;
  readonly relPath: string;
  readonly reason: string;
  readonly owner: string;
  readonly shape: string | null;
  readonly detail: string | null;
  readonly attempts: number;
  readonly firstSeenMs: number;
  readonly nextRetryAtMs: number | null;
  readonly origin?: 'excluded-download';
}

export interface IncidentInput {
  readonly incidentId: string;
  readonly docId: string;
  readonly relPath: string;
  readonly reason: string;
  readonly owner: string;
  readonly outcome: string;
  readonly firstSeenMs: number;
  readonly resolvedAtMs: number;
}

export interface IncidentRow extends IncidentInput {
  readonly id: number;
}

export interface StagingCopy {
  readonly relPath: string;
  readonly runId: string;
  readonly ino: FileId | null;
  readonly recordedMs: number;
}

export const EMPTY_REPLICA_UPDATE = Y.encodeStateAsUpdate(new Y.Doc());

export const CUSTODY_SIDE_FILE_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

export function discardCustody(custodyPath: string): void {
  for (const suffix of CUSTODY_SIDE_FILE_SUFFIXES)
    rmSync(`${custodyPath}${suffix}`, { force: true });
  rmSync(custodyPath, { force: true });
}

export const MAX_TOMBSTONES_PER_WORKSPACE = 100;
export const MAX_CONFLICTS_PER_DOC = 20;
export const MAX_NOTICES_PER_WORKSPACE = 500;
const MAX_INCIDENTS_PER_WORKSPACE = 200;
const OUTSTANDING_MODE_OP_ID = 'ok:outstanding-mode:v1';
const MAX_SETTLED_EPISODES_PER_WORKSPACE = 500;
const PRUNE_EVERY_ADMISSIONS = 64;
const PUBLICATION_OWNER_ONLY = new Uint8Array();

const MAPPING_COLUMNS = fileIdsAsText(
  'doc_id, rel_path, inode, size, file_modified_at, content_hash, remote_revision, file_identity, file_birth, executable',
);

export interface CustodyTransaction {
  query<R = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): { readonly rows: R[]; readonly rowCount: number };
}

interface CustodyStatement {
  get(...params: SQLInputValue[]): Record<string, SQLOutputValue> | undefined;
  all(...params: SQLInputValue[]): Record<string, SQLOutputValue>[];
  run(...params: SQLInputValue[]): { readonly changes: number | bigint };
}

interface CustodyDatabase {
  prepare(sql: string): CustodyStatement;
  exec(sql: string): void;
  close(): void;
}

export function syncCustodyMappingFolds(tx: CustodyTransaction): void {
  const rows = tx.query<{
    workspace_id: string;
    doc_id: string;
    rel_path: string;
    rel_path_fold: string | null;
  }>('SELECT workspace_id, doc_id, rel_path, rel_path_fold FROM doc_mapping').rows;
  for (const row of rows) {
    const fold = pathFold(row.rel_path);
    if (row.rel_path_fold === fold) continue;
    tx.query('UPDATE doc_mapping SET rel_path_fold = ? WHERE workspace_id = ? AND doc_id = ?', [
      fold,
      row.workspace_id,
      row.doc_id,
    ]);
  }
}

export interface CustodyOpenOptions {
  readonly logger?: DaemonLogger;
}

function withInitiatingCause(
  episode: RecoveryEpisode,
  initiatedBy: string | undefined,
): RecoveryEpisode {
  const { initiatedBy: _replaced, ...evidence } = episode.evidence;
  return {
    ...episode,
    evidence: initiatedBy === undefined ? evidence : { ...evidence, initiatedBy },
  };
}

export class CustodyStore {
  readonly #db: CustodyDatabase;
  readonly #borrowed: boolean;
  readonly #stmts = new Map<string, CustodyStatement>();
  readonly #assets: AssetCustody | undefined;
  #transactionDepth = 0;
  #admissionsSincePrune = PRUNE_EVERY_ADMISSIONS - 1;
  readonly #owned: DatabaseSync | undefined;

  private constructor(
    db: CustodyDatabase,
    borrowed = false,
    assets?: AssetCustody,
    owned?: DatabaseSync,
  ) {
    this.#db = db;
    this.#borrowed = borrowed;
    this.#assets = assets;
    this.#owned = owned;
  }

  get assets(): AssetCustody {
    if (this.#assets === undefined)
      throw new Error('Asset custody needs an owned custody database');
    return this.#assets;
  }

  get symlinks(): SymlinkCustody {
    return new SymlinkCustody((sql) => this.#prep(sql));
  }

  safetyFor(workspaceId: string): BindingSafetyStore {
    if (this.#owned === undefined)
      throw new Error('Binding safety needs an owned custody database');
    return new BindingSafetyStore(this.#owned, workspaceId);
  }

  unackedPushesFor(workspaceId: string): UnackedPushStore {
    if (this.#owned === undefined)
      throw new Error('Unacknowledged pushes need an owned custody database');
    return new UnackedPushStore(this.#owned, workspaceId);
  }

  branchLockFor(workspaceId: string): BranchLockStore {
    if (this.#owned === undefined)
      throw new Error('Git coverage policy needs an owned custody database');
    return new BranchLockStore(this.#owned, workspaceId);
  }

  reviewsFor(workspaceId: string): BindingReviewStore {
    if (this.#owned === undefined)
      throw new Error('Binding reviews need an owned custody database');
    return new BindingReviewStore(this.#owned, workspaceId);
  }

  heldConflictsFor(workspaceId: string): HeldConflictStore {
    if (this.#owned === undefined)
      throw new Error('Held conflict choices need an owned custody database');
    return new HeldConflictStore(this.#owned, workspaceId);
  }

  folderSyncJournalFor(workspaceId: string): FolderSyncJournal {
    if (this.#owned === undefined)
      throw new Error('The folder sync journal needs an owned custody database');
    return new FolderSyncJournal(
      this.#owned,
      workspaceId,
      this.heldConflictsFor(workspaceId),
      (attempt) => this.#settleRefusedModeAttempt(workspaceId, attempt),
    );
  }

  relocateRoot(input: {
    readonly workspaceId: string;
    readonly rootPath: string;
    readonly rootIdentity: string;
    readonly bindingDir: string;
  }): void {
    this.#transaction(() => {
      const safety = this.safetyFor(input.workspaceId);
      const stored = safety.read();
      if (stored === null) throw new Error('The folder sync state records no folder');
      safety.writeRoot(input.rootPath, input.rootIdentity);
      for (const kind of ROOT_HOLD_KINDS) safety.deleteHold(kind);
      safety.writeGeneration(stored.generation + 1);
      this.claimRecovery(input.workspaceId, input.bindingDir);
    });
  }

  claimRecovery(workspaceId: string, bindingDir: string): void {
    this.#transaction(() => {
      for (const table of ['recovery_episode', 'recovery_operation'])
        this.#prep(
          `UPDATE ${table} SET binding_id = ?
             WHERE workspace_id = ? AND binding_id IS NOT NULL AND binding_id <> ?`,
        ).run(bindingDir, workspaceId, bindingDir);
    });
  }

  static fromTransaction(tx: CustodyTransaction): CustodyStore {
    return new CustodyStore(
      {
        prepare: (sql) => ({
          get: (...params) => tx.query<Record<string, SQLOutputValue>>(sql, params).rows[0],
          all: (...params) => tx.query<Record<string, SQLOutputValue>>(sql, params).rows,
          run: (...params) => ({ changes: tx.query(sql, params).rowCount }),
        }),
        exec: (sql) => {
          tx.query(sql);
        },
        close: () => {
          throw new Error('Cannot close a borrowed custody connection');
        },
      },
      true,
    );
  }

  static open(path: string, options?: CustodyOpenOptions): CustodyStore {
    const db = openCustodyDatabase(path, options?.logger ?? getDaemonLogger('custody-store'));
    return new CustodyStore(db, false, new AssetCustody(db), db);
  }

  close(): void {
    this.#db.close();
  }

  readRecoveryEpisode(key: DocKey): RecoveryEpisode | null {
    return this.#decodeEpisode(
      this.#prep(`SELECT ${EPISODE_COLUMNS} FROM recovery_episode
      WHERE workspace_id = ? AND doc_id = ? AND lifecycle != 'completed'`).get(
        key.workspaceId,
        key.docId,
      ),
    );
  }

  recoverySubjectForFile(input: {
    readonly workspaceId: string;
    readonly accountId: string;
    readonly bindingId: string;
    readonly fileIdentity: string;
    readonly fileBirth: string | null;
  }): RecoveryEpisode | null {
    const rows = this.#prep(`SELECT ${EPISODE_COLUMNS} FROM recovery_episode
      WHERE workspace_id = ? AND account_id = ? AND binding_id = ?
        AND lifecycle != 'completed'
        AND ((json_extract(evidence, '$.local.kind') = 'present'
            AND json_extract(evidence, '$.local.identity') = ?)
          OR (json_extract(evidence, '$.local.kind') = 'absent'
            AND json_extract(evidence, '$.local.lastIdentity') = ?))`).all(
      input.workspaceId,
      input.accountId,
      input.bindingId,
      input.fileIdentity,
      input.fileIdentity,
    );
    const owners = rows.flatMap((row) => {
      const episode = this.#decodeEpisode(row);
      if (episode === null) return [];
      const { local } = episode.evidence;
      const recordedBirth =
        local.kind === 'present' ? local.birth : local.kind === 'absent' ? local.lastBirth : null;
      return birthsAgree(recordedBirth, input.fileBirth) ? [episode] : [];
    });
    if (owners.length > 1) throw new Error('Local file has ambiguous recovery ownership');
    return owners[0] ?? null;
  }

  adoptLegacyIncidents(): void {
    this.#transaction(() => this.#db.exec(LEGACY_RECOVERY_EPISODES));
  }

  latestRecoveryEpisode(key: DocKey): RecoveryEpisode | null {
    return this.#decodeEpisode(
      this.#prep(`SELECT ${EPISODE_COLUMNS} FROM recovery_episode
        WHERE workspace_id = ? AND doc_id = ? ORDER BY rowid DESC LIMIT 1`).get(
        key.workspaceId,
        key.docId,
      ),
    );
  }

  readRecoveryEpisodeById(incidentId: string): RecoveryEpisode | null {
    return this.#decodeEpisode(
      this.#prep(`SELECT ${EPISODE_COLUMNS} FROM recovery_episode WHERE incident_id = ?`).get(
        incidentId,
      ),
    );
  }

  readRecoveryOperation(operationId: string): RecoveryOperation | null {
    const row = this.#prep(
      `SELECT ${OPERATION_COLUMNS} FROM recovery_operation WHERE operation_id = ?`,
    ).get(operationId);
    return row === undefined ? null : RecoveryOperationSchema.parse(row);
  }

  firstRecoveryOperation(incidentId: string): RecoveryOperation | null {
    const row = this.#prep(
      `SELECT ${OPERATION_COLUMNS} FROM recovery_operation
       WHERE incident_id = ? ORDER BY rowid LIMIT 1`,
    ).get(incidentId);
    return row === undefined ? null : RecoveryOperationSchema.parse(row);
  }

  recoveryOperationsNewestFirst(incidentId: string): RecoveryOperation[] {
    return this.#prep(
      `SELECT ${OPERATION_COLUMNS} FROM recovery_operation
       WHERE incident_id = ? ORDER BY rowid DESC`,
    )
      .all(incidentId)
      .map((row) => RecoveryOperationSchema.parse(row));
  }

  unsettledRecoveryOperations(workspaceId: string): RecoveryOperation[] {
    return this.#prep(`SELECT ${OPERATION_COLUMNS} FROM recovery_operation
      WHERE workspace_id = ? AND incident_id IN
        (SELECT incident_id FROM recovery_episode WHERE lifecycle != 'completed')
      AND (completed_at IS NULL OR incident_id NOT IN (SELECT incident_id FROM doc_status))`)
      .all(workspaceId)
      .map((row) => RecoveryOperationSchema.parse(row));
  }

  prepareOriginalCreation(operationId: string, relPath: string, bytes: Uint8Array): void {
    if (this.#borrowed) throw new Error('Creation admission requires owned custody');
    this.#transaction(() => {
      const receipt = this.readRecoveryOperation(operationId);
      if (receipt === null || receipt.completedAtMs !== null)
        throw new Error('Creation requires an unsettled admitted operation');
      const episode = this.readRecoveryEpisodeById(receipt.incidentId);
      if (episode === null || episode.lifecycle !== 'running')
        throw new Error('Creation requires a running episode');
      this.captureFile(receipt, relPath, bytes, `original-creation:${operationId}`);
      this.#putRecoveryEpisode({ ...episode, outcome: 'identity-uncertain' });
    });
  }

  originalCreationPath(operationId: string): string | null {
    const row = this.#prep('SELECT rel_path FROM recovery_version WHERE reason = ? LIMIT 1').get(
      `original-creation:${operationId}`,
    );
    return row === undefined ? null : reqString(row.rel_path);
  }

  recordOriginalCreationResult(
    operationId: string,
    result:
      | { readonly kind: 'not-created' }
      | { readonly kind: 'bound'; readonly cloudIdentity: string | null },
  ): void {
    this.#transaction(() => {
      const receipt = this.readRecoveryOperation(operationId);
      if (receipt === null || receipt.completedAtMs !== null)
        throw new Error('Creation result requires an unsettled operation');
      const episode = this.readRecoveryEpisodeById(receipt.incidentId);
      if (episode === null || episode.lifecycle !== 'running')
        throw new Error('Creation result requires its running episode');
      this.#putRecoveryEpisode({
        ...episode,
        outcome: null,
        evidence:
          result.kind === 'bound'
            ? { ...episode.evidence, cloudIdentity: result.cloudIdentity }
            : episode.evidence,
      });
    });
  }

  completeBoundCreation(operationId: string, cloudIdentity: string, completedAtMs: number): void {
    this.#transaction(() => {
      this.recordOriginalCreationResult(operationId, { kind: 'bound', cloudIdentity });
      this.completeOriginalOperation(operationId, 'succeeded', completedAtMs);
    });
  }

  confirmInterruptedCreation(
    operationId: string,
    relPath: string,
    cloudIdentity: string | null,
  ): boolean {
    return this.#transaction(() => {
      const receipt = this.readRecoveryOperation(operationId);
      if (receipt === null) throw new Error('Interrupted creation has not been admitted');
      const episode = this.readRecoveryEpisodeById(receipt.incidentId);
      if (
        episode === null ||
        episode.lifecycle === 'completed' ||
        episode.outcome !== 'identity-uncertain'
      )
        throw new Error('Confirmation requires an open interrupted creation');
      if (this.originalCreationPath(operationId) !== relPath)
        throw new Error('Confirmation requires the creation captured for this path');
      if (
        cloudIdentity === null &&
        (receipt.outcome !== 'failed' ||
          episode.lifecycle !== 'blocked' ||
          this.folderSyncJournalFor(receipt.workspaceId).automaticCreation(relPath) !==
            'not-applied')
      )
        return false;
      this.#putRecoveryEpisode({
        ...episode,
        outcome: null,
        evidence: { ...episode.evidence, cloudIdentity },
      });
      return true;
    });
  }

  startOriginalOperation(input: OriginalOperationInput): {
    readonly receipt: RecoveryOperation;
    readonly started: boolean;
  } {
    if (this.#borrowed)
      throw new Error('Original admission requires an owned committed custody transaction');
    return this.#transaction(() => {
      const existing = this.readRecoveryOperation(input.operationId);
      if (existing !== null) {
        if (
          existing.workspaceId !== input.workspaceId ||
          existing.docId !== input.docId ||
          existing.accountId !== input.accountId ||
          existing.bindingId !== input.bindingId ||
          existing.incidentId !== input.incidentId ||
          existing.origin !== input.origin
        ) {
          throw new Error('Original operation identity belongs to different custody');
        }
        return { receipt: existing, started: false };
      }
      const active = this.readRecoveryEpisode(input);
      if (
        active !== null &&
        (active.incidentId !== input.incidentId ||
          !admitsScope(active, input) ||
          active.origin === 'legacy-unknown' ||
          active.outcome === 'identity-uncertain' ||
          active.lifecycle !== 'scheduled' ||
          active.nextDueAtMs === null ||
          input.startedAtMs < active.nextDueAtMs ||
          input.startedAtMs >= active.deadlineAtMs ||
          active.attempts >= input.maxAttempts)
      )
        throw new Error('Subject already has a recovery episode that cannot admit a new start');
      if (active === null && this.readRecoveryEpisodeById(input.incidentId) !== null)
        throw new Error('Incident identity has already been used');
      if (input.deadlineAtMs <= input.startedAtMs)
        throw new Error('Original operation deadline must follow its start');
      const receipt = RecoveryOperationSchema.parse({
        ...input,
        completedAtMs: null,
        outcome: null,
      });
      this.#putRecoveryEpisode(
        active === null
          ? {
              incidentId: input.incidentId,
              workspaceId: input.workspaceId,
              docId: input.docId,
              accountId: input.accountId,
              bindingId: input.bindingId,
              evidence: input.evidence,
              origin: 'original',
              trigger: input.origin,
              lifecycle: 'running',
              stage: 'ordinary',
              attempts: 1,
              startedAtMs: input.startedAtMs,
              deadlineAtMs: input.deadlineAtMs,
              nextDueAtMs: null,
              replacementId: null,
              outcome: null,
              checkpointRefs: [],
            }
          : {
              ...active,
              accountId: input.accountId,
              bindingId: input.bindingId,
              evidence: input.evidence,
              attempts: active.attempts + 1,
              lifecycle: 'running',
              nextDueAtMs: null,
            },
      );
      this.#prep(`INSERT INTO recovery_operation
        (operation_id, incident_id, workspace_id, doc_id, account_id, binding_id, origin, started_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        receipt.operationId,
        receipt.incidentId,
        receipt.workspaceId,
        receipt.docId,
        receipt.accountId,
        receipt.bindingId,
        receipt.origin,
        receipt.startedAtMs,
      );
      this.#pruneSupersededRecovery(receipt);
      return { receipt, started: true };
    });
  }

  #pruneSupersededRecovery(key: DocKey): void {
    this.#admissionsSincePrune += 1;
    if (this.#admissionsSincePrune < PRUNE_EVERY_ADMISSIONS) return;
    this.#admissionsSincePrune = 0;
    const cutoff = this.#prep(
      `SELECT rowid AS cutoff FROM recovery_episode WHERE workspace_id = ? AND lifecycle = 'completed'
        ORDER BY rowid DESC LIMIT 1 OFFSET ?`,
    ).get(key.workspaceId, MAX_SETTLED_EPISODES_PER_WORKSPACE - 1);
    if (cutoff === undefined) return;
    const prunable = `SELECT incident_id FROM recovery_episode
      WHERE workspace_id = ? AND lifecycle = 'completed' AND checkpoint_refs = '[]' AND rowid < ?
        AND rowid NOT IN (SELECT max(rowid) FROM recovery_episode WHERE workspace_id = ? GROUP BY doc_id)
        AND incident_id NOT IN (SELECT incident_id FROM doc_status WHERE workspace_id = ?)
        AND incident_id NOT IN (SELECT incident_id FROM recovery_operation
          WHERE workspace_id = ? AND completed_at IS NULL)`;
    const args = [
      key.workspaceId,
      reqNumber(cutoff.cutoff),
      key.workspaceId,
      key.workspaceId,
      key.workspaceId,
    ] as const;
    this.#prep(`DELETE FROM recovery_operation WHERE incident_id IN (${prunable})`).run(...args);
    this.#prep(`DELETE FROM recovery_episode WHERE incident_id IN (${prunable})`).run(...args);
  }

  closeOriginalOperation(operationId: string, completedAtMs: number): void {
    this.#transaction(() => {
      const receipt = this.readRecoveryOperation(operationId);
      if (receipt === null) throw new Error('Original operation has not been admitted');
      if (receipt.outcome !== null) return;
      if (this.readDocStatus(receipt) !== null)
        throw new Error('Visible incidents must resolve through the incident registry');
      const episode = this.readRecoveryEpisodeById(receipt.incidentId);
      if (episode === null) throw new Error('Original operation has no episode');
      if (episode.outcome === 'identity-uncertain')
        throw new Error('Interrupted creation requires verified Cloud identity');
      this.#putRecoveryEpisode({
        ...episode,
        lifecycle: 'completed',
        nextDueAtMs: null,
        outcome: 'prerequisite',
      });
      this.#dropCreationCopy(receipt);
      this.#prep(
        'UPDATE recovery_operation SET completed_at = ?, outcome = ? WHERE operation_id = ?',
      ).run(completedAtMs, 'failed', operationId);
    });
  }

  completeOriginalOperation(
    operationId: string,
    outcome: 'succeeded' | 'failed',
    completedAtMs: number,
  ): void {
    this.#transaction(() => {
      const receipt = this.readRecoveryOperation(operationId);
      if (receipt === null) throw new Error('Original operation has not been admitted');
      if (receipt.outcome !== null) {
        if (receipt.outcome !== outcome)
          throw new Error('Original operation already has a different outcome');
        return;
      }
      const episode = this.readRecoveryEpisodeById(receipt.incidentId);
      if (episode === null) throw new Error('Original operation has no episode');
      if (outcome === 'succeeded') {
        if (episode.outcome === 'identity-uncertain')
          throw new Error('Interrupted creation requires verified Cloud identity');
        if (this.readDocStatus(receipt) !== null)
          throw new Error('Visible incidents must resolve through the incident registry');
        this.#putRecoveryEpisode({
          ...episode,
          lifecycle: 'completed',
          nextDueAtMs: null,
          outcome,
        });
      } else if (episode.outcome !== 'identity-uncertain') this.#dropCreationCopy(receipt);
      this.#prep(
        'UPDATE recovery_operation SET completed_at = ?, outcome = ? WHERE operation_id = ?',
      ).run(completedAtMs, outcome, operationId);
    });
  }

  #dropCreationCopy(receipt: RecoveryOperation): void {
    this.#prep(
      'DELETE FROM recovery_version WHERE workspace_id = ? AND doc_id = ? AND reason = ?',
    ).run(receipt.workspaceId, receipt.docId, `original-creation:${receipt.operationId}`);
  }

  recordRecoveryIncident(
    workspaceId: string,
    row: DocStatusRow,
    episode: RecoveryEpisode,
    original?: {
      readonly operationId: string;
      readonly completedAtMs: number;
      readonly retireSettledAttempts?: boolean;
    },
  ): void {
    this.#transaction(() => {
      if (
        episode.workspaceId !== workspaceId ||
        episode.docId !== row.docId ||
        episode.incidentId !== row.incidentId
      ) {
        throw new Error('Incident and recovery episode identities differ');
      }
      if (original !== undefined) {
        const receipt = this.readRecoveryOperation(original.operationId);
        if (
          receipt === null ||
          receipt.incidentId !== episode.incidentId ||
          receipt.outcome === 'succeeded'
        ) {
          throw new Error('Failure does not belong to an admitted original operation');
        }
      }
      this.#putRecoveryEpisode(episode);
      this.upsertDocStatus(workspaceId, row);
      if (original === undefined) return;
      this.completeOriginalOperation(original.operationId, 'failed', original.completedAtMs);
      if (original.retireSettledAttempts === true)
        this.#retireSettledAttempts(episode.incidentId, original.operationId);
    });
  }

  #retireSettledAttempts(incidentId: string, latestOperationId: string): void {
    this.#prep(`DELETE FROM recovery_operation
      WHERE incident_id = ? AND operation_id <> ? AND completed_at IS NOT NULL
        AND rowid > (SELECT min(rowid) FROM recovery_operation WHERE incident_id = ?)`).run(
      incidentId,
      latestOperationId,
      incidentId,
    );
  }

  resolveRecoveryIncident(workspaceId: string, incident: IncidentInput): void {
    this.#transaction(() => {
      const key = { workspaceId, docId: incident.docId };
      const episode = this.readRecoveryEpisode(key);
      if (
        episode?.origin === 'legacy-unknown' &&
        (incident.outcome === 'retry' || incident.outcome === 'repair')
      )
        throw new Error('Legacy recovery hold requires verified evidence and current eligibility');
      if (episode?.outcome === 'identity-uncertain')
        throw new Error('Interrupted creation requires verified Cloud identity');
      if (episode !== null)
        this.#putRecoveryEpisode({
          ...episode,
          lifecycle: 'completed',
          nextDueAtMs: null,
          outcome: incident.outcome,
        });
      this.clearDocStatus(key);
      if (incident.reason === 'conflict') this.clearConflicts(key);
      if (incident.reason === 'cloud-conflict-markers') this.clearQuarantine(key);
      this.appendIncident(workspaceId, incident);
    });
  }

  retainRecoveryCheckpoint(
    incidentId: string,
    checkpointRef: string,
    replacementId?: string,
  ): void {
    this.#transaction(() => {
      const episode = this.readRecoveryEpisodeById(incidentId);
      if (episode === null) throw new Error('Checkpoint has no recovery episode');
      if (
        replacementId !== undefined &&
        episode.replacementId !== null &&
        episode.replacementId !== replacementId
      ) {
        throw new Error('Recovery episode already has a logical replacement');
      }
      this.#putRecoveryEpisode({
        ...episode,
        replacementId: replacementId ?? episode.replacementId,
        checkpointRefs: [...new Set([...episode.checkpointRefs, checkpointRef])],
      });
    });
  }

  captureRecoveryCheckpoint(capture: CheckpointCapture): void {
    this.#transaction(() => {
      for (const version of capture.versions) {
        this.captureFile(
          capture.key,
          capture.relPath,
          version.bytes,
          `checkpoint:${capture.checkpointId}:${version.role}`,
        );
      }
      const retained = this.readRecoveryCheckpoint(capture.key, capture.checkpointId);
      for (const version of capture.versions) {
        const digest = sha256Bytes(version.bytes);
        if (!retained.some((row) => row.role === version.role && row.contentHash === digest))
          throw new Error('A recovery checkpoint version could not be retained');
      }
      this.retainRecoveryCheckpoint(
        capture.incidentId,
        capture.checkpointId,
        capture.replacementId,
      );
    });
  }

  retainOpaqueReplica(
    key: DocKey,
    relPath: string,
    replica: { readonly seq: number; readonly updateBytes: Uint8Array },
  ): void {
    this.#transaction(() => {
      const reason = `opaque-replica:${replica.seq}`;
      this.captureFile(key, relPath, replica.updateBytes, reason);
      const digest = sha256Bytes(replica.updateBytes);
      const kept = this.#prep(`SELECT 1 FROM recovery_version
        WHERE workspace_id = ? AND doc_id = ? AND content_hash = ? AND reason = ?`).get(
        key.workspaceId,
        key.docId,
        digest,
        reason,
      );
      if (kept === undefined) throw new Error('The damaged saved copy was not retained');
    });
  }

  readRecoveryCheckpoint(key: DocKey, checkpointId: string): RetainedCheckpointVersion[] {
    return this.#prep(`SELECT rel_path, content_hash, bytes, reason FROM recovery_version
      WHERE workspace_id = ? AND doc_id = ? AND reason LIKE ? ORDER BY id`)
      .all(key.workspaceId, key.docId, `checkpoint:${checkpointId}:%`)
      .flatMap((row) => {
        const role = CHECKPOINT_REASON.exec(reqString(row.reason))?.[2];
        if (!isCheckpointRole(role)) return [];
        return [
          {
            role,
            relPath: reqString(row.rel_path),
            contentHash: reqString(row.content_hash),
            bytes: new Uint8Array(reqBytes(row.bytes)),
          },
        ];
      });
  }

  #decodeEpisode(row: Record<string, SQLOutputValue> | undefined): RecoveryEpisode | null {
    return row === undefined
      ? null
      : RecoveryEpisodeSchema.parse({
          ...row,
          evidence: JSON.parse(reqString(row.evidence)),
          checkpointRefs: JSON.parse(reqString(row.checkpointRefs)),
        });
  }

  #putRecoveryEpisode(input: RecoveryEpisode): void {
    const parsed = RecoveryEpisodeSchema.parse(input);
    const previous = this.readRecoveryEpisodeById(parsed.incidentId);
    const row = withInitiatingCause(
      parsed,
      previous === null ? (parsed.trigger ?? undefined) : previous.evidence.initiatedBy,
    );
    if (previous !== null) {
      if (
        previous.workspaceId !== row.workspaceId ||
        previous.docId !== row.docId ||
        !admitsScope(previous, row)
      )
        throw new Error('Recovery scope cannot change');
      if (previous.origin === 'legacy-unknown' && row.origin !== 'legacy-unknown')
        throw new Error('Legacy origin cannot be reconstructed');
      if (
        previous.origin === 'legacy-unknown' &&
        ((row.lifecycle !== 'blocked' && row.lifecycle !== 'completed') ||
          row.attempts !== previous.attempts ||
          row.startedAtMs !== previous.startedAtMs ||
          row.deadlineAtMs !== previous.deadlineAtMs ||
          JSON.stringify(row.evidence) !== JSON.stringify(previous.evidence))
      ) {
        throw new Error('Legacy recovery hold requires verified evidence and current eligibility');
      }
      if (previous.replacementId !== null && previous.replacementId !== row.replacementId)
        throw new Error('Recovery replacement cannot change');
      if (previous.checkpointRefs.some((ref) => !row.checkpointRefs.includes(ref)))
        throw new Error('Recovery checkpoints cannot be removed');
    }
    this.#prep(`INSERT INTO recovery_episode
      (incident_id, workspace_id, doc_id, account_id, binding_id, evidence, origin, trigger,
       lifecycle, stage, attempts, started_at, deadline_at, next_due_at, replacement_id, outcome, checkpoint_refs)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(incident_id) DO UPDATE SET account_id = excluded.account_id,
        binding_id = excluded.binding_id, evidence = excluded.evidence, origin = excluded.origin,
        trigger = excluded.trigger, lifecycle = excluded.lifecycle, stage = excluded.stage,
        attempts = excluded.attempts, started_at = excluded.started_at, deadline_at = excluded.deadline_at,
        next_due_at = excluded.next_due_at, replacement_id = excluded.replacement_id,
        outcome = excluded.outcome, checkpoint_refs = excluded.checkpoint_refs`).run(
      row.incidentId,
      row.workspaceId,
      row.docId,
      row.accountId,
      row.bindingId,
      JSON.stringify(row.evidence),
      row.origin,
      row.trigger,
      row.lifecycle,
      row.stage,
      row.attempts,
      row.startedAtMs,
      row.deadlineAtMs,
      row.nextDueAtMs,
      row.replacementId,
      row.outcome,
      JSON.stringify(row.checkpointRefs),
    );
  }

  captureFile(key: DocKey, relPath: string, bytes: Uint8Array, reason: string): void {
    this.#prep(`INSERT OR IGNORE INTO recovery_version
      (workspace_id, doc_id, rel_path, content_hash, bytes, reason, observed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      key.workspaceId,
      key.docId,
      relPath,
      sha256Bytes(bytes),
      bytes,
      reason,
      Date.now(),
    );
  }

  commit(settlement: Settlement, options?: CommitOptions): void {
    withSpanSync(
      'daemon.custody.commit',
      { attributes: { 'doc.name': settlement.key.docId, 'doc.seq': settlement.seq } },
      () => this.#commitGuarded(settlement, options),
    );
  }

  #commitGuarded(settlement: Settlement, options?: CommitOptions): void {
    const currentReplicaSeq = this.#replicaSeq(settlement.key);
    if (currentReplicaSeq !== null && settlement.seq < currentReplicaSeq) {
      return;
    }
    if (options?.degraded) {
      this.#commitOrdered(settlement, options.haltAfterStep);
    } else {
      this.#commitAtomic(settlement);
    }
  }

  commitReplicaPhase(settlement: Settlement): void {
    const currentReplicaSeq = this.#replicaSeq(settlement.key);
    if (currentReplicaSeq !== null && settlement.seq < currentReplicaSeq) return;
    this.#transaction(() => {
      this.#writeReplica(settlement);
      this.#writePending(settlement);
      this.#writeMapping(settlement);
      if (settlement.observedFile !== undefined)
        this.#putAcknowledgedFile(settlement.key, settlement.seq, settlement.observedFile);
    });
  }

  commitBase(
    key: DocKey,
    seq: number,
    baseBytes: Uint8Array,
    observedFile?: FileObservation,
  ): boolean {
    const replicaSeq = this.#replicaSeq(key);
    if (replicaSeq === null || seq > replicaSeq) return false;
    const currentBase = this.#prep(
      'SELECT seq FROM base_content WHERE workspace_id = ? AND doc_id = ?',
    ).get(key.workspaceId, key.docId);
    if (currentBase !== undefined && seq < reqNumber(currentBase.seq)) return false;
    this.#transaction(() => this.#putBase(key, seq, baseBytes, observedFile, true));
    return true;
  }

  readReplicaSeq(key: DocKey): number | null {
    return this.#replicaSeq(key);
  }

  readReplica(key: DocKey): ReplicaRecord | null {
    const row = this.#prep(
      'SELECT seq, update_bytes FROM replica WHERE workspace_id = ? AND doc_id = ?',
    ).get(key.workspaceId, key.docId);
    if (row === undefined) return null;
    return { seq: reqNumber(row.seq), updateBytes: reqBytes(row.update_bytes) };
  }

  readBase(key: DocKey): BaseRecord | null {
    const row = this.#prep(
      'SELECT seq, base_bytes FROM base_content WHERE workspace_id = ? AND doc_id = ?',
    ).get(key.workspaceId, key.docId);
    if (row === undefined) return null;
    return { seq: reqNumber(row.seq), baseBytes: reqBytes(row.base_bytes) };
  }

  hasBase(key: DocKey): boolean {
    return (
      this.#prep('SELECT 1 FROM base_content WHERE workspace_id = ? AND doc_id = ?').get(
        key.workspaceId,
        key.docId,
      ) !== undefined
    );
  }

  readAcknowledgedFile(key: DocKey): AcknowledgedFile | null {
    const row = this.#prep(
      `SELECT p.seq, p.payload FROM pending_op p
       JOIN base_content b ON b.workspace_id = p.workspace_id AND b.doc_id = p.doc_id AND b.seq = p.seq
       WHERE p.workspace_id = ? AND p.doc_id = ? AND p.op_id = ?`,
    ).get(key.workspaceId, key.docId, ACKNOWLEDGED_FILE_OP_ID);
    return row === undefined
      ? null
      : { seq: reqNumber(row.seq), ...decodeFileObservation(reqBytes(row.payload)) };
  }

  readPublication(key: DocKey): PublicationRecord | null {
    const row = this.#prep(
      'SELECT payload FROM pending_op WHERE workspace_id = ? AND doc_id = ? AND op_id = ?',
    ).get(key.workspaceId, key.docId, PUBLICATION_OP_ID);
    return row === undefined ? null : decodePublication(reqBytes(row.payload));
  }

  listPublications(workspaceId: string): { key: DocKey; record: PublicationRecord }[] {
    return this.#prep(
      'SELECT doc_id, payload FROM pending_op WHERE workspace_id = ? AND op_id = ? ORDER BY doc_id',
    )
      .all(workspaceId, PUBLICATION_OP_ID)
      .map((row) => {
        const docId = reqString(row.doc_id);
        try {
          return {
            key: { workspaceId, docId },
            record: decodePublication(reqBytes(row.payload)),
          };
        } catch (error) {
          throw new Error(`Cannot decode publication custody for document '${docId}'`, {
            cause: error,
          });
        }
      });
  }

  writePublication(key: DocKey, record: PublicationRecord): void {
    this.#transaction(() => {
      const current = this.readPublication(key);
      if (current !== null && current.id !== record.id)
        throw new Error('A different publication still owns this document');
      if (
        current?.publicationSucceeded &&
        (!record.publicationSucceeded ||
          record.seq !== current.seq ||
          record.relPath !== current.relPath ||
          record.stagedIdentity !== current.stagedIdentity ||
          !equalPublicationBytes(record.incomingBytes, current.incomingBytes))
      )
        throw new Error('Publication success receipt changed');
      const previousAcknowledgment = current?.acknowledgedDestination ?? null;
      const acknowledgment = record.acknowledgedDestination;
      if (previousAcknowledgment !== null) {
        if (
          acknowledgment === null ||
          acknowledgment.baseSeq !== previousAcknowledgment.baseSeq ||
          !equalPublishedFiles(acknowledgment.file, previousAcknowledgment.file)
        )
          throw new Error('Publication acknowledged destination is immutable');
      } else if (acknowledgment !== null) {
        const base = this.readBase(key);
        if (
          base === null ||
          base.seq !== acknowledgment.baseSeq ||
          base.seq > record.seq ||
          acknowledgment.file.fileIdentity !== record.stagedIdentity ||
          !Buffer.from(base.baseBytes).equals(acknowledgment.file.bytes) ||
          !Buffer.from(record.incomingBytes).equals(acknowledgment.file.bytes)
        )
          throw new Error('Publication acknowledged destination has no matching base');
      }
      if (current !== null) {
        const before = current.sourceRemoval;
        const after = record.sourceRemoval;
        if (
          (before === null) !== (after === null) ||
          (before !== null &&
            after !== null &&
            (before.relPath !== after.relPath ||
              !equalPublishedFiles(before.expected, after.expected) ||
              (before.completed && !after.completed)))
        )
          throw new Error('Publication source removal ownership changed');
      }
      this.#prep(
        `INSERT INTO pending_op (workspace_id, doc_id, op_id, seq, payload) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, doc_id, op_id)
         DO UPDATE SET seq = excluded.seq, payload = excluded.payload`,
      ).run(key.workspaceId, key.docId, PUBLICATION_OP_ID, record.seq, encodePublication(record));
      if (!this.#borrowed && current === null) {
        for (const operation of this.#openOriginalOperations(key)) {
          this.captureFile(
            key,
            record.relPath,
            PUBLICATION_OWNER_ONLY,
            `original-publication:${record.id}:${operation.operationId}`,
          );
        }
      }
    });
  }

  originalOperationForPublication(key: DocKey, publicationId: string): RecoveryOperation | null {
    const statement = this.#prep(
      'SELECT 1 FROM recovery_version WHERE workspace_id = ? AND doc_id = ? AND reason = ? LIMIT 1',
    );
    return (
      this.#openOriginalOperations(key).find(
        (operation) =>
          statement.get(
            key.workspaceId,
            key.docId,
            `original-publication:${publicationId}:${operation.operationId}`,
          ) !== undefined,
      ) ?? null
    );
  }

  #openOriginalOperations(key: DocKey): RecoveryOperation[] {
    return this.unsettledRecoveryOperations(key.workspaceId).filter(
      (operation) => operation.docId === key.docId && operation.completedAtMs === null,
    );
  }

  clearPublication(key: DocKey, publicationId: string): boolean {
    let removed = false;
    this.#transaction(() => {
      const current = this.readPublication(key);
      if (
        current === null ||
        current.id !== publicationId ||
        current.sourceRemoval?.completed === false
      )
        return;
      removed =
        this.#prep(
          'DELETE FROM pending_op WHERE workspace_id = ? AND doc_id = ? AND op_id = ?',
        ).run(key.workspaceId, key.docId, PUBLICATION_OP_ID).changes > 0;
    });
    return removed;
  }

  accountPublicationAbsence(key: DocKey, publicationId: string): boolean {
    let recorded = false;
    this.#transaction(() => {
      const publication = this.readPublication(key);
      const replica = this.readReplica(key);
      const base = this.readBase(key);
      const mapping = this.readMapping(key);
      if (
        publication === null ||
        publication.id !== publicationId ||
        !publication.publicationSucceeded ||
        publication.stagedIdentity === null ||
        publication.phase !== 'held' ||
        (publication.holdReason !== 'destination-recreated' &&
          publication.holdReason !== 'recovery-required') ||
        publication.localBytes !== null ||
        publication.sourceRemoval !== null ||
        !equalPublicationBytes(publication.displacedBytes, publication.accountedBytes) ||
        replica === null ||
        replica.seq < publication.seq ||
        (base !== null && base.seq > publication.seq) ||
        mapping === null ||
        pathFold(mapping.relPath) !== pathFold(publication.relPath) ||
        this.readConflicts(key).length > 0
      )
        return;
      const pending = this.readPublicationAbsence(key);
      if (pending !== null && pending.publicationId !== publicationId)
        throw new Error('A different publication absence still owns this document');
      this.#putBase(key, publication.seq, publication.incomingBytes);
      this.#putMapping(key, publication.seq, {
        relPath: mapping.relPath,
        fileIdentity: publication.stagedIdentity,
        inode: fileIdOfIdentity(publication.stagedIdentity),
        size: publication.incomingBytes.byteLength,
        contentHash: sha256Bytes(publication.incomingBytes),
      });
      this.#prep(
        `INSERT INTO pending_op (workspace_id, doc_id, op_id, seq, payload) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, doc_id, op_id)
         DO UPDATE SET seq = excluded.seq, payload = excluded.payload`,
      ).run(
        key.workspaceId,
        key.docId,
        PUBLICATION_ABSENCE_OP_ID,
        publication.seq,
        encodePublicationAbsence({ publicationId, relPath: mapping.relPath }),
      );
      recorded = true;
    });
    return recorded;
  }

  hasPublicationAbsence(key: DocKey): boolean {
    return (
      this.#prep(
        'SELECT 1 FROM pending_op WHERE workspace_id = ? AND doc_id = ? AND op_id = ?',
      ).get(key.workspaceId, key.docId, PUBLICATION_ABSENCE_OP_ID) !== undefined
    );
  }

  listPublicationAbsenceKeys(workspaceId: string): DocKey[] {
    return this.#prep(
      'SELECT doc_id FROM pending_op WHERE workspace_id = ? AND op_id = ? ORDER BY doc_id',
    )
      .all(workspaceId, PUBLICATION_ABSENCE_OP_ID)
      .map((row) => ({
        workspaceId,
        docId: reqString(row.doc_id),
      }));
  }

  readPublicationAbsence(key: DocKey): PublicationAbsence | null {
    const row = this.#prep(
      'SELECT payload FROM pending_op WHERE workspace_id = ? AND doc_id = ? AND op_id = ?',
    ).get(key.workspaceId, key.docId, PUBLICATION_ABSENCE_OP_ID);
    if (row === undefined) return null;
    try {
      return decodePublicationAbsence(reqBytes(row.payload));
    } catch (error) {
      throw new Error(`Cannot decode publication absence for document '${key.docId}'`, {
        cause: error,
      });
    }
  }

  clearPublicationAbsence(key: DocKey, publicationId: string): boolean {
    let removed = false;
    this.#transaction(() => {
      if (
        this.readPublication(key) !== null ||
        this.readPublicationAbsence(key)?.publicationId !== publicationId
      )
        return;
      removed =
        this.#prep(
          'DELETE FROM pending_op WHERE workspace_id = ? AND doc_id = ? AND op_id = ?',
        ).run(key.workspaceId, key.docId, PUBLICATION_ABSENCE_OP_ID).changes > 0;
    });
    return removed;
  }

  readPendingOps(key: DocKey): PendingOp[] {
    const rows = this.#prep(
      'SELECT op_id, payload FROM pending_op WHERE workspace_id = ? AND doc_id = ? AND op_id NOT IN (?, ?, ?, ?) ORDER BY op_id',
    ).all(
      key.workspaceId,
      key.docId,
      PUBLICATION_OP_ID,
      ACKNOWLEDGED_FILE_OP_ID,
      PUBLICATION_ABSENCE_OP_ID,
      OUTSTANDING_MODE_OP_ID,
    );
    return rows.map((row) => ({ opId: reqString(row.op_id), payload: reqBytes(row.payload) }));
  }

  recordConflict(key: DocKey, record: ConflictInput, createdSeq?: number): void {
    this.#transaction(() => this.#insertConflict(key, record, createdSeq));
  }

  recordCarriedHold(
    key: DocKey,
    record: ConflictInput,
    row: DocStatusRow,
    episode: RecoveryEpisode,
  ): void {
    this.#transaction(() => {
      this.clearConflicts(key);
      this.#insertConflict(key, record);
      this.recordRecoveryIncident(key.workspaceId, row, episode);
    });
  }

  adoptStoredFile(
    assetId: AssetId,
    settlement: Settlement & { readonly mapping: DocMapping },
    conflict?: ConflictInput,
  ): void {
    this.#transaction(() => {
      this.assets.forget(settlement.key.workspaceId, assetId);
      this.#writeReplica(settlement);
      this.#writeMapping(settlement);
      this.#writeBase(settlement);
      if (conflict !== undefined) this.#insertConflict(settlement.key, conflict, settlement.seq);
    });
  }

  #insertConflict(key: DocKey, record: ConflictInput, createdSeq?: number): void {
    const latest = this.#prep(
      `SELECT reason, base_text, ours_text, theirs_text FROM conflict_record
       WHERE workspace_id = ? AND doc_id = ? AND resolved_at IS NULL ORDER BY id DESC LIMIT 1`,
    ).get(key.workspaceId, key.docId);
    if (
      latest?.reason === record.reason &&
      latest.base_text === record.base &&
      latest.ours_text === record.ours &&
      latest.theirs_text === record.theirs
    )
      return;
    this.#prep(
      `INSERT INTO conflict_record (workspace_id, doc_id, reason, base_text, ours_text, theirs_text, created_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      key.workspaceId,
      key.docId,
      record.reason,
      record.base,
      record.ours,
      record.theirs,
      createdSeq ?? null,
    );
    if (this.#borrowed) return;
    this.#prep(
      `DELETE FROM conflict_record WHERE workspace_id = ? AND doc_id = ? AND id NOT IN (
         SELECT id FROM conflict_record WHERE workspace_id = ? AND doc_id = ?
         ORDER BY id DESC LIMIT ?
       )`,
    ).run(key.workspaceId, key.docId, key.workspaceId, key.docId, MAX_CONFLICTS_PER_DOC);
  }

  readConflicts(key: DocKey, includeResolved = false): ConflictRow[] {
    const rows = this.#prep(
      `SELECT reason, base_text, ours_text, theirs_text, created_seq FROM conflict_record
       WHERE workspace_id = ? AND doc_id = ? AND (? OR resolved_at IS NULL) ORDER BY id`,
    ).all(key.workspaceId, key.docId, includeResolved ? 1 : 0);
    return rows.map((row) => ({
      reason: reqString(row.reason),
      base: reqString(row.base_text),
      ours: reqString(row.ours_text),
      theirs: reqString(row.theirs_text),
      createdSeq: optNumber(row.created_seq),
    }));
  }

  clearConflicts(key: DocKey, reasonPrefix = ''): void {
    const matching = 'workspace_id = ? AND doc_id = ? AND substr(reason, 1, ?) = ?';
    const args = [key.workspaceId, key.docId, reasonPrefix.length, reasonPrefix] as const;
    if (this.#borrowed) {
      this.#prep(
        `UPDATE conflict_record SET resolved_at = ? WHERE ${matching} AND resolved_at IS NULL`,
      ).run(Date.now(), ...args);
      return;
    }
    this.#prep(`DELETE FROM conflict_record WHERE ${matching}`).run(...args);
  }

  docIdsWithConflicts(workspaceId: string): string[] {
    const rows = this.#prep(
      'SELECT DISTINCT doc_id FROM conflict_record WHERE workspace_id = ? AND resolved_at IS NULL ORDER BY doc_id',
    ).all(workspaceId);
    return rows.map((row) => reqString(row.doc_id));
  }

  docIdsWithQuarantine(workspaceId: string): string[] {
    const rows = this.#prep(
      'SELECT doc_id FROM quarantine WHERE workspace_id = ? ORDER BY doc_id',
    ).all(workspaceId);
    return rows.map((row) => reqString(row.doc_id));
  }

  upsertDocStatus(workspaceId: string, row: DocStatusRow): void {
    this.#prep(
      `INSERT INTO doc_status
         (workspace_id, doc_id, incident_id, rel_path, reason, owner, shape, detail, attempts,
          first_seen_at, next_retry_at, origin)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, doc_id)
       DO UPDATE SET incident_id = excluded.incident_id, rel_path = excluded.rel_path,
         reason = excluded.reason, owner = excluded.owner, shape = excluded.shape,
         detail = excluded.detail, attempts = excluded.attempts,
         first_seen_at = excluded.first_seen_at, next_retry_at = excluded.next_retry_at,
         origin = excluded.origin`,
    ).run(
      workspaceId,
      row.docId,
      row.incidentId,
      row.relPath,
      row.reason,
      row.owner,
      row.shape,
      row.detail,
      row.attempts,
      row.firstSeenMs,
      row.nextRetryAtMs,
      row.origin ?? null,
    );
  }

  readDocStatus(key: DocKey): DocStatusRow | null {
    const row = this.#prep(
      `SELECT doc_id, incident_id, rel_path, reason, owner, shape, detail, attempts,
              first_seen_at, next_retry_at, origin
       FROM doc_status WHERE workspace_id = ? AND doc_id = ?`,
    ).get(key.workspaceId, key.docId);
    return row === undefined ? null : toDocStatusRow(row);
  }

  allDocStatus(workspaceId: string): DocStatusRow[] {
    const rows = this.#prep(
      `SELECT doc_id, incident_id, rel_path, reason, owner, shape, detail, attempts,
              first_seen_at, next_retry_at, origin
       FROM doc_status WHERE workspace_id = ? ORDER BY first_seen_at, doc_id`,
    ).all(workspaceId);
    return rows.map(toDocStatusRow);
  }

  clearDocStatus(key: DocKey): void {
    this.#prep('DELETE FROM doc_status WHERE workspace_id = ? AND doc_id = ?').run(
      key.workspaceId,
      key.docId,
    );
  }

  appendIncident(workspaceId: string, incident: IncidentInput): void {
    this.#transaction(() => {
      this.#prep(
        `INSERT INTO incident_history
           (workspace_id, incident_id, doc_id, rel_path, reason, owner, outcome,
            first_seen_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        workspaceId,
        incident.incidentId,
        incident.docId,
        incident.relPath,
        incident.reason,
        incident.owner,
        incident.outcome,
        incident.firstSeenMs,
        incident.resolvedAtMs,
      );
      this.#prep(
        `DELETE FROM incident_history WHERE workspace_id = ? AND id NOT IN (
           SELECT id FROM incident_history WHERE workspace_id = ? ORDER BY id DESC LIMIT ?
         )`,
      ).run(workspaceId, workspaceId, MAX_INCIDENTS_PER_WORKSPACE);
    });
  }

  readIncidentHistory(workspaceId: string): IncidentRow[] {
    const rows = this.#prep(
      `SELECT id, incident_id, doc_id, rel_path, reason, owner, outcome, first_seen_at, resolved_at
       FROM incident_history WHERE workspace_id = ? ORDER BY id DESC`,
    ).all(workspaceId);
    return rows.map((row) => ({
      id: reqNumber(row.id),
      incidentId: reqString(row.incident_id),
      docId: reqString(row.doc_id),
      relPath: reqString(row.rel_path),
      reason: reqString(row.reason),
      owner: reqString(row.owner),
      outcome: reqString(row.outcome),
      firstSeenMs: reqNumber(row.first_seen_at),
      resolvedAtMs: reqNumber(row.resolved_at),
    }));
  }

  purgeDoc(key: DocKey): void {
    if (this.#borrowed) throw new Error('Local custody requires explicit verified deletion');
    this.#transaction(() => this.#purge(key));
  }

  #purge(key: DocKey): void {
    this.#clearDoc(key);
    this.#prep('DELETE FROM tombstone WHERE workspace_id = ? AND doc_id = ?').run(
      key.workspaceId,
      key.docId,
    );
    this.clearDocStatus(key);
  }

  replaceTextDocumentWithAssetAndPage(
    textKey: DocKey | null,
    textPath: string,
    asset: AssetSettlementInput,
    page: Settlement & { readonly mapping: DocMapping },
  ): void {
    if (this.#borrowed) throw new Error('Local custody requires explicit verified replacement');
    this.assets.atomically(() => {
      const workspaceId = page.key.workspaceId;
      if (textKey !== null && textKey.workspaceId !== workspaceId)
        throw new Error('Local custody changed before the text sibling transition settled');
      const current = textKey === null ? null : this.readMapping(textKey);
      const pathWinner = this.findMappingByPath(workspaceId, textPath);
      if (textKey !== null && current?.relPath === textPath) {
        const base = this.readBase(textKey);
        if (
          pathWinner?.docId !== textKey.docId ||
          current.contentHash !== asset.sha256 ||
          base === null ||
          sha256Bytes(base.baseBytes) !== asset.sha256
        )
          throw new Error('Local custody changed before the text sibling transition settled');
        this.#purge(textKey);
      } else if (textKey !== null && current !== null) {
        throw new Error('Local custody changed before the text sibling transition settled');
      } else {
        const settledAsset = this.assets.byAssetId(workspaceId, asset.assetId);
        const settledPage = this.readMapping(page.key);
        if (
          pathWinner !== null ||
          settledAsset?.relPath !== asset.relPath ||
          settledAsset.sha256 !== asset.sha256 ||
          settledAsset.byteLength !== asset.byteLength ||
          settledPage?.relPath !== page.mapping.relPath
        )
          throw new Error('Local custody changed before the text sibling transition settled');
        return;
      }
      this.assets.settle(workspaceId, asset);
      this.#writeReplica(page);
      this.#writePending(page);
      this.#writeMapping(page);
      this.#writeBase(page);
    });
  }

  recordQuarantine(key: DocKey, status: { reason: string }): void {
    this.#prep(
      `INSERT INTO quarantine (workspace_id, doc_id, reason) VALUES (?, ?, ?)
       ON CONFLICT(workspace_id, doc_id) DO UPDATE SET reason = excluded.reason`,
    ).run(key.workspaceId, key.docId, status.reason);
  }

  readQuarantine(key: DocKey): QuarantineRow | null {
    const row = this.#prep(
      'SELECT reason FROM quarantine WHERE workspace_id = ? AND doc_id = ?',
    ).get(key.workspaceId, key.docId);
    if (row === undefined) return null;
    return { reason: reqString(row.reason) };
  }

  clearQuarantine(key: DocKey): void {
    this.#prep('DELETE FROM quarantine WHERE workspace_id = ? AND doc_id = ?').run(
      key.workspaceId,
      key.docId,
    );
  }

  recordNotice(workspaceId: string, notice: NoticeInput): void {
    this.#transaction(() => {
      this.#prep(
        `INSERT INTO notice (workspace_id, doc_id, actor, reason, detail, created_seq)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        workspaceId,
        notice.doc ?? null,
        notice.actor,
        notice.reason,
        notice.detail ?? null,
        notice.createdSeq ?? null,
      );
      this.#prep(
        `DELETE FROM notice WHERE workspace_id = ? AND id NOT IN (
           SELECT id FROM notice WHERE workspace_id = ? ORDER BY id DESC LIMIT ?
         )`,
      ).run(workspaceId, workspaceId, MAX_NOTICES_PER_WORKSPACE);
    });
  }

  readNotices(workspaceId: string, opts?: { doc?: string }): NoticeRow[] {
    const rows =
      opts?.doc === undefined
        ? this.#prep(
            `SELECT id, actor, reason, doc_id, detail, created_seq FROM notice
             WHERE workspace_id = ? ORDER BY id`,
          ).all(workspaceId)
        : this.#prep(
            `SELECT id, actor, reason, doc_id, detail, created_seq FROM notice
             WHERE workspace_id = ? AND doc_id = ? ORDER BY id`,
          ).all(workspaceId, opts.doc);
    return rows.map((row) => ({
      id: reqNumber(row.id),
      actor: reqString(row.actor),
      reason: reqString(row.reason),
      doc: optString(row.doc_id),
      detail: optString(row.detail),
      createdSeq: optNumber(row.created_seq),
    }));
  }

  recordTombstone(
    key: DocKey,
    tombstone: { relPath: string; contentHash: string },
    createdSeq: number,
  ): void {
    this.#insertTombstone(key, tombstone, createdSeq);
  }

  findTombstoneByHash(workspaceId: string, contentHash: string): TombstoneRecord | null {
    const row = this.#prep(
      `SELECT id, doc_id, rel_path, content_hash, created_seq FROM tombstone
       WHERE workspace_id = ? AND content_hash = ? AND consumed_at IS NULL ORDER BY id DESC LIMIT 1`,
    ).get(workspaceId, contentHash);
    return row === undefined ? null : toTombstone(row);
  }

  latestTombstoneAt(key: DocKey, relPath: string): TombstoneRecord | null {
    const row = this.#prep(
      `SELECT id, doc_id, rel_path, content_hash, created_seq FROM tombstone
       WHERE workspace_id = ? AND doc_id = ? AND rel_path = ? AND consumed_at IS NULL
       ORDER BY id DESC LIMIT 1`,
    ).get(key.workspaceId, key.docId, relPath);
    return row === undefined ? null : toTombstone(row);
  }

  consumeTombstone(id: number): void {
    if (this.#borrowed) {
      this.#prep('UPDATE tombstone SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL').run(
        Date.now(),
        id,
      );
      return;
    }
    this.#prep('DELETE FROM tombstone WHERE id = ?').run(id);
  }

  pruneTombstones(workspaceId: string, olderThanSeq: number): void {
    if (this.#borrowed) return;
    this.#prep('DELETE FROM tombstone WHERE workspace_id = ? AND created_seq < ?').run(
      workspaceId,
      olderThanSeq,
    );
  }

  readMapping(key: DocKey): DocMapping | null {
    const row = this.#prep(
      `SELECT ${MAPPING_COLUMNS} FROM doc_mapping WHERE workspace_id = ? AND doc_id = ?`,
    ).get(key.workspaceId, key.docId);
    return row === undefined ? null : toMapping(row);
  }

  allMappings(workspaceId: string): DocMappingWithId[] {
    return this.#prep(
      `SELECT ${MAPPING_COLUMNS} FROM doc_mapping WHERE workspace_id = ? ORDER BY doc_id`,
    )
      .all(workspaceId)
      .map(toMappingWithId);
  }

  findMappingByPath(workspaceId: string, relPath: string): DocMappingWithId | null {
    const row = this.#prep(
      `SELECT ${MAPPING_COLUMNS} FROM doc_mapping
       WHERE workspace_id = ? AND rel_path_fold = ? ORDER BY seq DESC LIMIT 1`,
    ).get(workspaceId, pathFold(relPath));
    return row === undefined ? null : toMappingWithId(row);
  }

  findMappingsByPath(workspaceId: string, relPath: string): DocMappingWithId[] {
    return this.#prep(
      `SELECT ${MAPPING_COLUMNS} FROM doc_mapping
       WHERE workspace_id = ? AND rel_path_fold = ?`,
    )
      .all(workspaceId, pathFold(relPath))
      .map(toMappingWithId);
  }

  findMappingsByInode(workspaceId: string, inode: FileId): DocMappingWithId[] {
    return this.#prep(
      `SELECT ${MAPPING_COLUMNS} FROM doc_mapping
       WHERE workspace_id = ? AND inode = ?`,
    )
      .all(workspaceId, inode)
      .map(toMappingWithId);
  }

  findMappingsByContentHash(workspaceId: string, contentHash: string): DocMappingWithId[] {
    return this.#prep(
      `SELECT ${MAPPING_COLUMNS} FROM doc_mapping
       WHERE workspace_id = ? AND content_hash = ?`,
    )
      .all(workspaceId, contentHash)
      .map(toMappingWithId);
  }

  carryFolderMappings(workspaceId: string, fromFolder: string, toFolder: string): number {
    const prefix = `${fromFolder}/`;
    const rows = this.#prep(
      'SELECT doc_id, rel_path FROM doc_mapping WHERE workspace_id = ? AND substr(rel_path, 1, length(?)) = ?',
    ).all(workspaceId, prefix, prefix);
    for (const row of rows) {
      const relPath = `${toFolder}${reqString(row.rel_path).slice(fromFolder.length)}`;
      this.#prep(
        'UPDATE doc_mapping SET rel_path = ?, rel_path_fold = ? WHERE workspace_id = ? AND doc_id = ?',
      ).run(relPath, pathFold(relPath), workspaceId, reqString(row.doc_id));
    }
    return rows.length;
  }

  commitMapping(key: DocKey, seq: number, mapping: DocMapping): boolean {
    const current = this.#prep(
      'SELECT seq FROM doc_mapping WHERE workspace_id = ? AND doc_id = ?',
    ).get(key.workspaceId, key.docId);
    if (current !== undefined && seq < reqNumber(current.seq)) return false;
    this.#transaction(() => this.#putMapping(key, seq, mapping));
    return true;
  }

  updateMappingExecutable(key: DocKey, executable: boolean): boolean {
    return this.#transaction(() => {
      this.clearOutstandingMode(key);
      return (
        this.#prep(
          'UPDATE doc_mapping SET executable = ? WHERE workspace_id = ? AND doc_id = ?',
        ).run(Number(executable), key.workspaceId, key.docId).changes > 0
      );
    });
  }

  recordModeAttempt(key: DocKey, executable: boolean, attempt: OperationAttempt): void {
    const id = modeAttemptId(attempt);
    this.#transaction(() => {
      const current = this.#readOutstandingModeRecord(key);
      if (current?.attempt?.id === id) return;
      this.#writeOutstandingMode(
        key,
        encodeOutstandingMode(executable, { id, before: current?.executable }),
      );
    });
  }

  readOutstandingMode(key: DocKey): boolean | undefined {
    return this.#readOutstandingModeRecord(key)?.executable;
  }

  clearOutstandingMode(key: DocKey): void {
    this.#prep('DELETE FROM pending_op WHERE workspace_id = ? AND doc_id = ? AND op_id = ?').run(
      key.workspaceId,
      key.docId,
      OUTSTANDING_MODE_OP_ID,
    );
  }

  #readOutstandingModeRecord(key: DocKey): OutstandingMode | undefined {
    const row = this.#prep(
      'SELECT payload FROM pending_op WHERE workspace_id = ? AND doc_id = ? AND op_id = ?',
    ).get(key.workspaceId, key.docId, OUTSTANDING_MODE_OP_ID);
    return row === undefined ? undefined : decodeOutstandingMode(reqBytes(row.payload));
  }

  #writeOutstandingMode(key: DocKey, payload: Uint8Array): void {
    this.#prep(
      `INSERT INTO pending_op (workspace_id, doc_id, op_id, seq, payload) VALUES (?, ?, ?, 0, ?)
       ON CONFLICT(workspace_id, doc_id, op_id)
       DO UPDATE SET payload = excluded.payload`,
    ).run(key.workspaceId, key.docId, OUTSTANDING_MODE_OP_ID, payload);
  }

  #settleRefusedModeAttempt(workspaceId: string, refused: OperationAttempt): void {
    const id = modeAttemptId(refused);
    const rows = this.#prep(
      'SELECT doc_id, payload FROM pending_op WHERE workspace_id = ? AND op_id = ?',
    ).all(workspaceId, OUTSTANDING_MODE_OP_ID);
    for (const row of rows) {
      const { attempt } = decodeOutstandingMode(reqBytes(row.payload));
      if (attempt?.id !== id) continue;
      const key = { workspaceId, docId: reqString(row.doc_id) };
      if (attempt.before === undefined) this.clearOutstandingMode(key);
      else this.#writeOutstandingMode(key, encodeOutstandingMode(attempt.before));
    }
  }

  recordMappingBirths(
    workspaceId: string,
    births: readonly {
      readonly docId: string;
      readonly inode: FileId;
      readonly fileBirth: string;
    }[],
  ): number {
    const update = this.#prep(
      'UPDATE doc_mapping SET file_birth = ? WHERE workspace_id = ? AND doc_id = ? AND inode = ? AND file_birth IS NULL',
    );
    let recorded = 0;
    this.#transaction(() => {
      for (const { docId, inode, fileBirth } of births)
        recorded += Number(update.run(fileBirth, workspaceId, docId, inode).changes);
    });
    return recorded;
  }

  updateRemoteRevision(key: DocKey, revision: string | null): boolean {
    const result = this.#prep(
      'UPDATE doc_mapping SET remote_revision = ? WHERE workspace_id = ? AND doc_id = ?',
    ).run(revision, key.workspaceId, key.docId);
    return result.changes > 0;
  }

  commitDeletion(
    key: DocKey,
    tombstone: { relPath: string; contentHash: string },
    seq: number,
  ): void {
    this.#transaction(() => {
      this.#insertTombstone(key, tombstone, seq);
      if (!this.#borrowed)
        this.#prep(
          `DELETE FROM tombstone WHERE workspace_id = ? AND id NOT IN (
           SELECT id FROM tombstone WHERE workspace_id = ? ORDER BY id DESC LIMIT ?
         )`,
        ).run(key.workspaceId, key.workspaceId, MAX_TOMBSTONES_PER_WORKSPACE);
      this.#clearDoc(key);
    });
  }

  recordStagingCopy(workspaceId: string, copy: Omit<StagingCopy, 'ino'>): void {
    this.#prep(
      `INSERT INTO staging_copy (workspace_id, rel_path, run_id, inode, recorded_at)
       VALUES (?, ?, ?, NULL, ?)`,
    ).run(workspaceId, copy.relPath, copy.runId, copy.recordedMs);
  }

  identifyStagingCopy(workspaceId: string, relPath: string, ino: FileId): void {
    this.#prep('UPDATE staging_copy SET inode = ? WHERE workspace_id = ? AND rel_path = ?').run(
      ino,
      workspaceId,
      relPath,
    );
  }

  stagingCopies(workspaceId: string): StagingCopy[] {
    return this.#prep(
      `SELECT ${fileIdsAsText('rel_path, run_id, inode, recorded_at')} FROM staging_copy
       WHERE workspace_id = ? ORDER BY recorded_at, rel_path`,
    )
      .all(workspaceId)
      .map((row) => ({
        relPath: reqString(row.rel_path),
        runId: reqString(row.run_id),
        ino: optFileId(row.inode),
        recordedMs: reqNumber(row.recorded_at),
      }));
  }

  dropStagingCopy(workspaceId: string, relPath: string): void {
    this.#prep('DELETE FROM staging_copy WHERE workspace_id = ? AND rel_path = ?').run(
      workspaceId,
      relPath,
    );
  }

  hasRetainedDocumentArtifacts(key: DocKey): boolean {
    return (
      this.readMapping(key) !== null ||
      this.readReplica(key) !== null ||
      this.hasBase(key) ||
      this.readPendingOps(key).length > 0 ||
      this.readPublication(key) !== null ||
      this.hasPublicationAbsence(key) ||
      this.readConflicts(key, true).length > 0 ||
      this.readQuarantine(key) !== null
    );
  }

  hasExcludedDownloadRetirementObligation(key: DocKey): boolean {
    return (
      this.readConflicts(key, true).length > 0 ||
      this.readQuarantine(key) !== null ||
      this.readPendingOps(key).length > 0 ||
      this.readPublication(key) !== null ||
      this.hasPublicationAbsence(key) ||
      this.checkCustody(key).baseAhead
    );
  }

  checkCustody(key: DocKey): CustodyInvariantState {
    const replicaSeq = this.#replicaSeq(key);
    const baseRow = this.#prep(
      'SELECT seq FROM base_content WHERE workspace_id = ? AND doc_id = ?',
    ).get(key.workspaceId, key.docId);
    const baseSeq = baseRow === undefined ? null : reqNumber(baseRow.seq);
    const baseAhead = baseSeq !== null && (replicaSeq === null || baseSeq > replicaSeq);
    return { replicaSeq, baseSeq, baseAhead };
  }

  #commitAtomic(settlement: Settlement): void {
    this.#transaction(() => {
      this.#writeReplica(settlement);
      this.#writePending(settlement);
      this.#writeMapping(settlement);
      this.#writeBase(settlement);
    });
  }

  #commitOrdered(settlement: Settlement, haltAfterStep?: OrderedCommitStep): void {
    this.#transaction(() => this.#writeReplica(settlement));
    if (haltAfterStep === 'replica') return;
    this.#transaction(() => this.#writePending(settlement));
    if (haltAfterStep === 'pending') return;
    this.#transaction(() => this.#writeMapping(settlement));
    if (haltAfterStep === 'mapping') return;
    this.#transaction(() => this.#writeBase(settlement));
  }

  #transaction<T>(body: () => T): T {
    const owned = this.#owned;
    if (this.#borrowed || owned === undefined || this.#transactionDepth > 0) return body();
    this.#db.exec('BEGIN IMMEDIATE');
    this.#transactionDepth += 1;
    try {
      const result = body();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      if (owned.isTransaction) this.#db.exec('ROLLBACK');
      throw error;
    } finally {
      this.#transactionDepth -= 1;
    }
  }

  #writeReplica(s: Settlement): void {
    this.#prep(
      `INSERT INTO replica (workspace_id, doc_id, seq, update_bytes) VALUES (?, ?, ?, ?)
       ON CONFLICT(workspace_id, doc_id)
       DO UPDATE SET seq = excluded.seq, update_bytes = excluded.update_bytes`,
    ).run(s.key.workspaceId, s.key.docId, s.seq, s.replicaUpdate);
  }

  #writeBase(s: Settlement): void {
    this.#putBase(s.key, s.seq, s.baseBytes, s.observedFile);
  }

  #putBase(
    key: DocKey,
    seq: number,
    baseBytes: Uint8Array,
    observedFile?: FileObservation,
    preserveStagedObservation = false,
  ): void {
    this.#prep(
      `INSERT INTO base_content (workspace_id, doc_id, seq, base_bytes) VALUES (?, ?, ?, ?)
       ON CONFLICT(workspace_id, doc_id)
       DO UPDATE SET seq = excluded.seq, base_bytes = excluded.base_bytes`,
    ).run(key.workspaceId, key.docId, seq, baseBytes);
    if (observedFile === undefined) {
      this.#prep(
        `DELETE FROM pending_op
         WHERE workspace_id = ? AND doc_id = ? AND op_id = ?
         ${preserveStagedObservation ? 'AND seq <> ?' : ''}`,
      ).run(
        key.workspaceId,
        key.docId,
        ACKNOWLEDGED_FILE_OP_ID,
        ...(preserveStagedObservation ? [seq] : []),
      );
    } else {
      this.#putAcknowledgedFile(key, seq, observedFile);
    }
  }

  #putAcknowledgedFile(key: DocKey, seq: number, observedFile: FileObservation): void {
    this.#prep(
      `INSERT INTO pending_op (workspace_id, doc_id, op_id, seq, payload) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, doc_id, op_id)
       DO UPDATE SET seq = excluded.seq, payload = excluded.payload`,
    ).run(
      key.workspaceId,
      key.docId,
      ACKNOWLEDGED_FILE_OP_ID,
      seq,
      encodeFileObservation(observedFile),
    );
  }

  #writePending(s: Settlement): void {
    if (s.pendingOps === undefined) return;
    if (
      s.pendingOps.some(
        (op) =>
          op.opId === PUBLICATION_OP_ID ||
          op.opId === ACKNOWLEDGED_FILE_OP_ID ||
          op.opId === PUBLICATION_ABSENCE_OP_ID ||
          op.opId === OUTSTANDING_MODE_OP_ID,
      )
    )
      throw new Error('Pending operations cannot replace publication custody');
    this.#prep(
      'DELETE FROM pending_op WHERE workspace_id = ? AND doc_id = ? AND op_id NOT IN (?, ?, ?, ?)',
    ).run(
      s.key.workspaceId,
      s.key.docId,
      PUBLICATION_OP_ID,
      ACKNOWLEDGED_FILE_OP_ID,
      PUBLICATION_ABSENCE_OP_ID,
      OUTSTANDING_MODE_OP_ID,
    );
    const insert = this.#prep(
      'INSERT INTO pending_op (workspace_id, doc_id, op_id, seq, payload) VALUES (?, ?, ?, ?, ?)',
    );
    for (const op of s.pendingOps) {
      insert.run(s.key.workspaceId, s.key.docId, op.opId, s.seq, op.payload);
    }
  }

  #writeMapping(s: Settlement): void {
    if (s.mapping === undefined) return;
    this.#putMapping(s.key, s.seq, s.mapping);
  }

  #putMapping(key: DocKey, seq: number, mapping: DocMapping): void {
    this.#prep(
      `INSERT INTO doc_mapping
         (workspace_id, doc_id, rel_path, rel_path_fold, inode, size, file_modified_at, content_hash, remote_revision, seq, file_identity, file_birth, executable)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, coalesce(?, 0))
       ON CONFLICT(workspace_id, doc_id)
       DO UPDATE SET rel_path = CASE
             WHEN doc_mapping.rel_path_fold = excluded.rel_path_fold THEN doc_mapping.rel_path
             ELSE excluded.rel_path
           END,
         rel_path_fold = excluded.rel_path_fold,
         inode = excluded.inode, size = excluded.size, file_modified_at = excluded.file_modified_at,
         content_hash = excluded.content_hash,
         remote_revision = coalesce(excluded.remote_revision, doc_mapping.remote_revision),
         file_identity = excluded.file_identity,
         file_birth = excluded.file_birth,
         executable = coalesce(?, doc_mapping.executable),
         seq = excluded.seq`,
    ).run(
      key.workspaceId,
      key.docId,
      mapping.relPath,
      pathFold(mapping.relPath),
      mapping.inode ?? null,
      mapping.size ?? null,
      mapping.mtimeMs ?? null,
      mapping.contentHash ?? null,
      mapping.remoteRevision ?? null,
      seq,
      mapping.fileIdentity ?? null,
      mapping.fileBirth ?? null,
      mapping.executable === undefined ? null : Number(mapping.executable),
      mapping.executable === undefined ? null : Number(mapping.executable),
    );
  }

  #insertTombstone(
    key: DocKey,
    tombstone: { relPath: string; contentHash: string },
    createdSeq: number,
  ): void {
    this.#prep(
      `INSERT INTO tombstone (workspace_id, doc_id, rel_path, content_hash, created_seq)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(key.workspaceId, key.docId, tombstone.relPath, tombstone.contentHash, createdSeq);
  }

  #clearDoc(key: DocKey): void {
    if (this.readPublication(key) !== null)
      throw new Error('Cannot delete a document with an unresolved publication');
    this.readPublicationAbsence(key);
    this.#prep('DELETE FROM replica WHERE workspace_id = ? AND doc_id = ?').run(
      key.workspaceId,
      key.docId,
    );
    this.#prep('DELETE FROM base_content WHERE workspace_id = ? AND doc_id = ?').run(
      key.workspaceId,
      key.docId,
    );
    this.#prep('DELETE FROM pending_op WHERE workspace_id = ? AND doc_id = ?').run(
      key.workspaceId,
      key.docId,
    );
    this.#prep('DELETE FROM echo_marker WHERE workspace_id = ? AND doc_id = ?').run(
      key.workspaceId,
      key.docId,
    );
    this.#prep('DELETE FROM doc_mapping WHERE workspace_id = ? AND doc_id = ?').run(
      key.workspaceId,
      key.docId,
    );
    if (!this.#borrowed)
      this.#prep('DELETE FROM conflict_record WHERE workspace_id = ? AND doc_id = ?').run(
        key.workspaceId,
        key.docId,
      );
    this.#prep('DELETE FROM quarantine WHERE workspace_id = ? AND doc_id = ?').run(
      key.workspaceId,
      key.docId,
    );
  }

  #replicaSeq(key: DocKey): number | null {
    const row = this.#prep('SELECT seq FROM replica WHERE workspace_id = ? AND doc_id = ?').get(
      key.workspaceId,
      key.docId,
    );
    return row === undefined ? null : reqNumber(row.seq);
  }

  #prep(sql: string): CustodyStatement {
    let stmt = this.#stmts.get(sql);
    if (stmt === undefined) {
      stmt = this.#db.prepare(sql);
      this.#stmts.set(sql, stmt);
    }
    return stmt;
  }
}

function toMappingWithId(row: Record<string, SQLOutputValue>): DocMappingWithId {
  return { docId: reqString(row.doc_id), ...toMapping(row) };
}

function toMapping(row: Record<string, SQLOutputValue>): DocMapping {
  return {
    relPath: reqString(row.rel_path),
    ...(optString(row.file_identity) === null
      ? {}
      : { fileIdentity: optString(row.file_identity) }),
    ...(optString(row.file_birth) === null ? {} : { fileBirth: optString(row.file_birth) }),
    inode: optFileId(row.inode),
    size: optNumber(row.size),
    mtimeMs: optNumber(row.file_modified_at),
    contentHash: optString(row.content_hash),
    ...(optString(row.remote_revision) === null
      ? {}
      : { remoteRevision: optString(row.remote_revision) }),
    ...(optNumber(row.executable) === 1 ? { executable: true } : {}),
  };
}

function reqNumber(value: SQLOutputValue): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  throw new TypeError(`custody store: expected a numeric column, got ${typeof value}`);
}

function reqString(value: SQLOutputValue): string {
  if (typeof value === 'string') return value;
  throw new TypeError(`custody store: expected a text column, got ${typeof value}`);
}

function reqBytes(value: SQLOutputValue): Uint8Array {
  if (value instanceof Uint8Array) return value;
  throw new TypeError('custody store: expected a blob column');
}

interface ModeAttempt {
  readonly id: string;
  readonly before: boolean | undefined;
}

function modeAttemptId({ batchKey, operationId }: OperationAttempt): string {
  return JSON.stringify([batchKey, operationId]);
}

interface OutstandingMode {
  readonly executable: boolean;
  readonly attempt: ModeAttempt | undefined;
}

function encodeOutstandingMode(executable: boolean, attempt?: ModeAttempt): Uint8Array {
  const bit = Uint8Array.of(Number(executable));
  if (attempt === undefined) return bit;
  const before = attempt.before === undefined ? 0 : 1 + Number(attempt.before);
  return Buffer.concat([bit, Uint8Array.of(before), Buffer.from(attempt.id, 'utf8')]);
}

function decodeOutstandingMode(payload: Uint8Array): OutstandingMode {
  const executable = payload[0] === 1;
  if (payload.length === 1) return { executable, attempt: undefined };
  return {
    executable,
    attempt: {
      id: Buffer.from(payload.subarray(2)).toString('utf8'),
      before: payload[1] === 0 ? undefined : payload[1] === 2,
    },
  };
}

function optNumber(value: SQLOutputValue): number | null {
  return value === null ? null : reqNumber(value);
}

function optString(value: SQLOutputValue): string | null {
  return value === null ? null : reqString(value);
}

function toTombstone(row: Record<string, SQLOutputValue>): TombstoneRecord {
  return {
    id: reqNumber(row.id),
    docId: reqString(row.doc_id),
    relPath: reqString(row.rel_path),
    contentHash: reqString(row.content_hash),
    createdSeq: reqNumber(row.created_seq),
  };
}

function toDocStatusRow(row: Record<string, SQLOutputValue>): DocStatusRow {
  return {
    docId: reqString(row.doc_id),
    incidentId: reqString(row.incident_id),
    relPath: reqString(row.rel_path),
    reason: reqString(row.reason),
    owner: reqString(row.owner),
    shape: optString(row.shape),
    detail: optString(row.detail),
    attempts: reqNumber(row.attempts),
    firstSeenMs: reqNumber(row.first_seen_at),
    nextRetryAtMs: optNumber(row.next_retry_at),
    ...(row.origin === 'excluded-download' && { origin: 'excluded-download' }),
  };
}

type EpisodeScope = Pick<RecoveryEpisode, 'accountId' | 'bindingId'>;

function admitsScope(recorded: EpisodeScope, next: EpisodeScope): boolean {
  return (
    (recorded.accountId === null && recorded.bindingId === null) ||
    (recorded.accountId === next.accountId && recorded.bindingId === next.bindingId)
  );
}

function isCheckpointRole(role: string | undefined): role is CheckpointRole {
  return role !== undefined && (CHECKPOINT_ROLES as readonly string[]).includes(role);
}
