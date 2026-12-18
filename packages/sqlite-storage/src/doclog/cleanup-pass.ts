import {
  classifyOperationError,
  type OperationWork,
  traceDeferredOperation,
} from '@inkeep/openknowledge-server/operation-tracing';
import { type DocId, getLogger, parseDocId } from '@inkeep/openknowledge-server/storage-core';
import type { ArchivePrefixDelete } from '../archive/archive.ts';
import type { BrainDb, BrainTransaction } from '../db/contract.ts';
import { dbErrorFields } from '../db/error-fields.ts';
import {
  type ArchiveBackoff,
  type ArchiveBackoffSettings,
  DEFAULT_ARCHIVE_BACKOFF,
} from './archive-settings.ts';
import { backoffDelay } from './attempts.ts';
import {
  type CleanupRun,
  type CleanupSettings,
  type CleanupStepObserver,
  cleanupDocument,
  type PageEraseGate,
} from './cleanup.ts';
import {
  ASSET_DUE_AT_SQL,
  CHILDLESS_DELETED_FOLDER_SQL,
  DUE_TOMBSTONE_SQL,
  dueTombstoneParams,
  FOLDER_DUE_AT_SQL,
  TOMBSTONE_DUE_AT_SQL,
  UNPICKED_TOMBSTONE_SQL,
} from './cleanup-purged.ts';
import { dueAssetExists, eraseDueAssets, STORED_KEYS_PER_PASS } from './erase-assets.ts';
import { dueFolderExists, eraseDueFolders } from './erase-folders.ts';
import { erasedItemRecorder } from './erased-items.ts';
import { heldRetryAt } from './log-state.ts';
import {
  type DueObjectDelete,
  deferObjectDelete,
  dropObjectDelete,
  dueObjectDeleteExists,
  dueObjectDeletes,
  failObjectDelete,
  paceDueObjectDeletes,
  STORED_OBJECT_DELETE_DUE_AT_SQL,
  type StoredKeyClaim,
  storedKeyClaim,
} from './object-deletes.ts';
import { doclogSpanOutcome } from './span-outcome.ts';

const log = getLogger('sqlite-storage:cleanup');

export const CLEANUP_FAILED_EVENT = 'doclog.cleanup-failed';

const MAX_CONSECUTIVE_ERRORS = 3;

export const CLEANUP_DUE_NOW = 1;

interface CleanupDueQuery {
  readonly tables: readonly string[];
  readonly due: string;
  readonly params: readonly number[];
}

export const DERIVED_CLEANUP_DUE_SQL = `SELECT MIN(due) AS due FROM (
  SELECT MIN(${TOMBSTONE_DUE_AT_SQL}) AS due FROM docs d WHERE ${UNPICKED_TOMBSTONE_SQL}
  UNION ALL
  SELECT MIN(COALESCE(c.retry_at, ${CLEANUP_DUE_NOW})) FROM doc_cleanup c
  UNION ALL
  SELECT MIN(${FOLDER_DUE_AT_SQL}) FROM folders f WHERE ${CHILDLESS_DELETED_FOLDER_SQL}
  UNION ALL
  SELECT MIN(${ASSET_DUE_AT_SQL}) FROM assets a WHERE a.deleted_at IS NOT NULL
  UNION ALL
  ${STORED_OBJECT_DELETE_DUE_AT_SQL})`;

export function cleanupDueQuery(): CleanupDueQuery {
  return {
    tables: ['doc_cleanup_schedule', 'docs', 'doc_cleanup', 'stored_object_deletes'],
    due: `SELECT MIN(due) AS due FROM (
      SELECT MIN(due_at) AS due FROM doc_cleanup_schedule
      UNION ALL
      SELECT MIN(${TOMBSTONE_DUE_AT_SQL}) FROM docs d
       WHERE ${UNPICKED_TOMBSTONE_SQL}
         AND d.deleted_at >= COALESCE((SELECT MIN(computed_at) FROM doc_cleanup_schedule), 0)
      UNION ALL
      ${STORED_OBJECT_DELETE_DUE_AT_SQL})`,
    params: [],
  };
}

export function readCleanupDue(tx: BrainTransaction): number | null {
  const due = tx.query<{ due: number | null }>(DERIVED_CLEANUP_DUE_SQL).rows[0]?.due;
  return due === null || due === undefined ? null : Number(due);
}

function settleSchedule(tx: BrainTransaction, brainId: string, computedAt: number): number | null {
  const dueAt = readCleanupDue(tx);
  tx.query(
    `INSERT INTO doc_cleanup_schedule (brain_id, due_at, computed_at) VALUES (?, ?, ?)
     ON CONFLICT (brain_id) DO UPDATE SET due_at = excluded.due_at, computed_at = excluded.computed_at`,
    [brainId, dueAt, computedAt],
  );
  return dueAt;
}

function unchangedIdleSchedule(
  tx: BrainTransaction,
  brainId: string,
  at: number,
  gate: EraseGate | undefined,
): { readonly dueAt: number | null } | undefined {
  if (
    pickDuePage(tx, at, gate) !== undefined ||
    dueAssetExists(tx, at, gate?.asset.settledSql) ||
    dueFolderExists(tx, at) ||
    dueObjectDeleteExists(tx, at)
  )
    return undefined;
  const stored = tx.query<{ due_at: number | null }>(
    'SELECT due_at FROM doc_cleanup_schedule WHERE brain_id = ?',
    [brainId],
  ).rows[0];
  if (stored === undefined) return undefined;
  const dueAt = readCleanupDue(tx);
  const storedDueAt = stored.due_at === null ? null : Number(stored.due_at);
  return storedDueAt === dueAt ? { dueAt } : undefined;
}

interface Lineage {
  readonly docId: DocId;
}

export type CleanupPassRun =
  | { readonly outcome: 'idle' }
  | {
      readonly outcome: 'entries';
      readonly assets: number;
      readonly folders: number;
    }
  | (Lineage & {
      readonly outcome: 'ran';
      readonly run: Exclude<CleanupRun, { readonly outcome: 'unavailable' }>;
    })
  | (Lineage & {
      readonly outcome: 'backed-off';
      readonly cause: 'archive-unavailable' | CleanupErrorCause;
      readonly backoff: ArchiveBackoff;
    })
  | (Lineage & {
      readonly outcome: 'gave-up';
      readonly cause: 'repeated-errors';
      readonly errors: number;
    });

type CleanupErrorCause = 'cleanup-error';

export type ObjectDeleteOutcome =
  | Exclude<StoredKeyClaim, 'free'>
  | 'deleted'
  | 'failed'
  | 'timed-out';

export type ObjectDeletes = Readonly<Record<ObjectDeleteOutcome | 'unreached', number>>;

export interface CleanupPass {
  readonly run: CleanupPassRun;
  readonly dueAt: number | null;
  readonly objectDeletes?: ObjectDeletes;
}

export type StoredFileDeleteResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly cause: string; readonly timedOut: boolean };

export interface StoredFileDelete {
  deleteStoredFile(storedKey: string): Promise<StoredFileDeleteResult>;
}

export const OBJECT_DELETE_FAILED_EVENT = 'doclog.cleanup-object-delete-failed';

const OBJECT_DELETES_EVENT = 'doclog.cleanup-object-deletes';

const OBJECT_DELETE_SKIPPED_EVENT = 'doclog.cleanup-object-delete-skipped';

const ENTRIES_ERASED_EVENT = 'doclog.cleanup-entries-erased';

const OBJECT_DELETE_FAILURES_IN_A_ROW = 3;

type ObjectDeleteOptions = Pick<CleanupPassOptions, 'db' | 'files' | 'brainId'> & {
  readonly now: () => number;
  readonly backoff: ArchiveBackoffSettings;
};

function settleClaim(
  tx: BrainTransaction,
  options: ObjectDeleteOptions,
  storedKey: string,
): StoredKeyClaim {
  const claim = storedKeyClaim(tx, options.brainId, storedKey);
  switch (claim) {
    case 'adopted':
      dropObjectDelete(tx, options.brainId, storedKey);
      return claim;
    case 'held':
      deferObjectDelete(tx, options.brainId, storedKey, options.now() + options.backoff.maxMs);
      return claim;
    case 'free':
      return claim;
  }
}

async function attemptDelete(
  files: StoredFileDelete,
  storedKey: string,
): Promise<StoredFileDeleteResult> {
  try {
    return await files.deleteStoredFile(storedKey);
  } catch (error) {
    return {
      ok: false,
      cause: error instanceof Error ? error.message : String(error),
      timedOut: false,
    };
  }
}

interface SettledObjectDelete {
  readonly outcome: ObjectDeleteOutcome;
  readonly endsBatch: boolean;
}

async function settleObjectDelete(
  options: ObjectDeleteOptions,
  job: DueObjectDelete,
  failuresInARow: number,
): Promise<SettledObjectDelete> {
  const { db, brainId } = options;
  const { storedKey } = job;
  const claim = await db.transaction((tx) => settleClaim(tx, options, storedKey), {
    mode: 'immediate',
    alarmScheduling: true,
  });
  if (claim !== 'free') {
    log.info(
      { event: OBJECT_DELETE_SKIPPED_EVENT, storedKey, claim },
      'a stored file queued for delete is in use, so the cleanup does not delete it',
    );
    return { outcome: claim, endsBatch: false };
  }
  const result = await attemptDelete(options.files, storedKey);
  const settledAt = options.now();
  if (result.ok) {
    await db.transaction((tx) => dropObjectDelete(tx, brainId, storedKey), {
      mode: 'immediate',
      alarmScheduling: true,
    });
    return { outcome: 'deleted', endsBatch: false };
  }
  const attempts = job.attempts + 1;
  const retryAt = settledAt + backoffDelay(attempts, options.backoff);
  log.error(
    {
      event: OBJECT_DELETE_FAILED_EVENT,
      storedKey,
      cause: result.cause,
      attempts,
      ageMs: settledAt - job.createdAt,
      retryAt,
    },
    'a stored file queued for delete could not be deleted, so its delete job retries later',
  );
  const endsBatch = result.timedOut || failuresInARow + 1 >= OBJECT_DELETE_FAILURES_IN_A_ROW;
  await db.transaction(
    (tx) => {
      failObjectDelete(tx, brainId, storedKey, { attempts, retryAt, cause: result.cause });
      if (endsBatch) paceDueObjectDeletes(tx, brainId, settledAt, retryAt);
    },
    { mode: 'immediate', alarmScheduling: true },
  );
  return { outcome: result.timedOut ? 'timed-out' : 'failed', endsBatch };
}

async function deleteDueObjects(
  options: ObjectDeleteOptions,
  at: number,
): Promise<ObjectDeletes | undefined> {
  const due = await options.db.transaction(
    (tx) => dueObjectDeletes(tx, options.brainId, at, STORED_KEYS_PER_PASS),
    { mode: 'deferred' },
  );
  if (due.length === 0) return undefined;
  const deletes = { deleted: 0, adopted: 0, held: 0, failed: 0, 'timed-out': 0, unreached: 0 };
  let failuresInARow = 0;
  for (const [index, job] of due.entries()) {
    const settled = await settleObjectDelete(options, job, failuresInARow);
    deletes[settled.outcome] += 1;
    failuresInARow = settled.outcome === 'failed' ? failuresInARow + 1 : 0;
    if (settled.endsBatch) {
      deletes.unreached = due.length - index - 1;
      break;
    }
  }
  log.info(
    { event: OBJECT_DELETES_EVENT, due: due.length, ...deletes },
    'the cleanup worked through the stored-file deletes that were due',
  );
  return deletes;
}

export interface AssetEraseGate {
  readonly settledSql: string;
  readonly onErased: (tx: BrainTransaction, assetId: string) => void;
}

export interface EraseGate {
  readonly page: PageEraseGate;
  readonly asset: AssetEraseGate;
}

export interface CleanupPassOptions {
  readonly db: Pick<BrainDb, 'transaction' | 'now' | 'rebuildGuard'>;
  readonly archive: ArchivePrefixDelete;
  readonly files: StoredFileDelete;
  readonly brainId: string;
  readonly leaseKey: string;
  readonly settings?: CleanupSettings;
  readonly backoff?: ArchiveBackoffSettings;
  readonly now?: () => number;
  readonly onStep?: CleanupStepObserver;
  readonly eraseGate?: EraseGate;
  readonly recordsErasedItems?: boolean;
}

function pickDuePage(
  tx: BrainTransaction,
  now: number,
  gate: EraseGate | undefined,
): Lineage | undefined {
  const settled = gate === undefined ? '' : ` AND (${gate.page.settledSql})`;
  const row =
    tx.query<{ doc_id: string }>(
      `SELECT c.doc_id FROM doc_cleanup c WHERE c.retry_at IS NULL OR c.retry_at <= ?
        ORDER BY COALESCE(c.retry_at, 0), c.doc_id LIMIT 1`,
      [now],
    ).rows[0] ??
    tx.query<{ doc_id: string }>(
      `SELECT d.doc_id FROM docs d WHERE ${DUE_TOMBSTONE_SQL}${settled}
       ORDER BY d.deleted_at, d.doc_id LIMIT 1`,
      dueTombstoneParams(now),
    ).rows[0];
  return row === undefined ? undefined : { docId: parseDocId(row.doc_id) };
}

interface JobCounters {
  readonly failures: number;
  readonly errors: number;
}

function bumpJob(tx: BrainTransaction, docId: DocId, assignments: string): JobCounters {
  const row = tx.query<JobCounters>(
    `UPDATE doc_cleanup SET ${assignments} WHERE doc_id = ? RETURNING failures, errors`,
    [docId],
  ).rows[0];
  return { failures: Number(row?.failures ?? 1), errors: Number(row?.errors ?? 1) };
}

function scheduleRetry(
  tx: BrainTransaction,
  docId: DocId,
  retryAt: number,
  parked: 'repeated-errors' | null,
): void {
  tx.query('UPDATE doc_cleanup SET retry_at = ?, parked = COALESCE(?, parked) WHERE doc_id = ?', [
    retryAt,
    parked,
    docId,
  ]);
}

function settleRun(
  tx: BrainTransaction,
  lineage: Lineage,
  run: CleanupRun,
  at: number,
  backoff: ArchiveBackoffSettings,
): CleanupPassRun {
  const { docId } = lineage;
  switch (run.outcome) {
    case 'idle':
    case 'erased':
      return { ...lineage, outcome: 'ran', run };
    case 'progressed':
      tx.query(
        'UPDATE doc_cleanup SET failures = 0, errors = 0, retry_at = NULL WHERE doc_id = ?',
        [docId],
      );
      return { ...lineage, outcome: 'ran', run };
    case 'refused': {
      const counters = bumpJob(tx, docId, 'errors = 0, failures = failures + 1');
      scheduleRetry(tx, docId, at + backoffDelay(counters.failures, backoff), null);
      return { ...lineage, outcome: 'ran', run };
    }
    case 'unavailable': {
      const counters = bumpJob(tx, docId, 'failures = failures + 1');
      const retryAt = at + backoffDelay(counters.failures, backoff);
      scheduleRetry(tx, docId, retryAt, null);
      return {
        ...lineage,
        outcome: 'backed-off',
        cause: 'archive-unavailable',
        backoff: { failures: counters.failures, retryAt },
      };
    }
  }
}

function settleError(
  tx: BrainTransaction,
  lineage: Lineage,
  at: number,
  backoff: ArchiveBackoffSettings,
  cause: CleanupErrorCause,
): CleanupPassRun {
  const { docId } = lineage;
  const counters = bumpJob(tx, docId, 'errors = errors + 1, failures = failures + 1');
  if (counters.errors >= MAX_CONSECUTIVE_ERRORS) {
    scheduleRetry(tx, docId, heldRetryAt(at, counters.failures - 1), 'repeated-errors');
    return { ...lineage, outcome: 'gave-up', cause: 'repeated-errors', errors: counters.errors };
  }
  const retryAt = at + backoffDelay(counters.failures, backoff);
  scheduleRetry(tx, docId, retryAt, null);
  return {
    ...lineage,
    outcome: 'backed-off',
    cause,
    backoff: { failures: counters.failures, retryAt },
  };
}

export async function runCleanupPass(options: CleanupPassOptions): Promise<CleanupPass> {
  return traceDeferredOperation(
    'doclog.cleanup.pass',
    (work) => runCleanupPassInner(options, work),
    ({ run }) => ({ doclog_result: run.outcome, outcome: doclogSpanOutcome(run.outcome) }),
  );
}

async function runCleanupPassInner(
  options: CleanupPassOptions,
  work: OperationWork,
): Promise<CleanupPass> {
  const { db, brainId } = options;
  const now = options.now ?? db.now;
  const backoff = options.backoff ?? DEFAULT_ARCHIVE_BACKOFF;
  const at = now();
  const quiet = await db.transaction(
    (tx) => unchangedIdleSchedule(tx, brainId, at, options.eraseGate),
    { mode: 'deferred' },
  );
  if (quiet !== undefined) return { run: { outcome: 'idle' }, dueAt: quiet.dueAt };
  return work(async () => {
    const objectDeletes = await deleteDueObjects(
      { db, files: options.files, brainId, now, backoff },
      at,
    );
    const pass = await cleanupDueWork(options, now, backoff, at);
    return objectDeletes === undefined ? pass : { ...pass, objectDeletes };
  });
}

async function cleanupDueWork(
  options: CleanupPassOptions,
  now: () => number,
  backoff: ArchiveBackoffSettings,
  at: number,
): Promise<CleanupPass> {
  const { db, brainId } = options;
  const gate = options.eraseGate;
  const recordsErasedItems = options.recordsErasedItems ?? true;
  const picked = await db.transaction(
    (tx) => {
      const lineage = pickDuePage(tx, at, gate);
      if (lineage !== undefined) return { lineage };
      const recorder = recordsErasedItems ? erasedItemRecorder(tx, now()) : undefined;
      const assets = eraseDueAssets(tx, at, recorder, gate?.asset.settledSql, gate?.asset.onErased);
      const folders = eraseDueFolders(tx, at, recorder);
      return { lineage, assets, folders, dueAt: settleSchedule(tx, brainId, at) };
    },
    { mode: 'immediate', alarmScheduling: true },
  );
  if (picked.lineage === undefined) {
    if (picked.assets === 0 && picked.folders === 0)
      return { run: { outcome: 'idle' }, dueAt: picked.dueAt };
    const run = { outcome: 'entries', assets: picked.assets, folders: picked.folders } as const;
    log.info(
      { event: ENTRIES_ERASED_EVENT, ...run },
      'the erase removed deleted folders and attachments whose trash entries had ended',
    );
    return { run, dueAt: picked.dueAt };
  }
  const { lineage } = picked;
  let run: CleanupRun;
  try {
    run = await cleanupDocument({
      db,
      archive: options.archive,
      leaseKey: options.leaseKey,
      docId: lineage.docId,
      now,
      settings: options.settings,
      onStep: options.onStep,
      recordsErasedItems,
      ...(gate === undefined ? {} : { gate: gate.page }),
    });
  } catch (error) {
    const failedAt = now();
    const settled = await db
      .transaction(
        (tx) => ({
          run: settleError(tx, lineage, failedAt, backoff, 'cleanup-error'),
          dueAt: settleSchedule(tx, brainId, failedAt),
        }),
        { mode: 'immediate', alarmScheduling: true },
      )
      .catch((bookkeepingError: unknown) => {
        log.error(
          {
            event: CLEANUP_FAILED_EVENT,
            ...lineage,
            error_kind: classifyOperationError(error),
            err: dbErrorFields(error),
            bookkeepingErr: dbErrorFields(bookkeepingError),
          },
          'deleted document cleanup failed, and recording the failure failed too',
        );
        throw bookkeepingError;
      });
    const fields = {
      event: CLEANUP_FAILED_EVENT,
      ...lineage,
      error_kind: classifyOperationError(error),
      err: dbErrorFields(error),
    };
    if (settled.run.outcome === 'gave-up') {
      log.error(
        { ...fields, errors: settled.run.errors, parkCause: settled.run.cause },
        'deleted document cleanup failed again, so cleanup parks the document',
      );
    } else if (settled.run.outcome === 'backed-off') {
      log.error(
        { ...fields, failures: settled.run.backoff.failures, retryAt: settled.run.backoff.retryAt },
        'deleted document cleanup failed, so cleanup backs off',
      );
    }
    return settled;
  }
  const settledAt = now();
  return db.transaction(
    (tx) => ({
      run: settleRun(tx, lineage, run, settledAt, backoff),
      dueAt: settleSchedule(tx, brainId, settledAt),
    }),
    { mode: 'immediate', alarmScheduling: true },
  );
}
