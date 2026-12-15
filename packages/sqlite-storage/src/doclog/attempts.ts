import type { DocId } from '@inkeep/openknowledge-server/storage-core';
import type { BrainTransaction } from '../db/contract.ts';
import type { ArchiveBackoff, ArchiveBackoffSettings } from './archive-settings.ts';

export type ArchivePass = 'seal' | 'prune';

const MAX_CONSECUTIVE_ERRORS = 3;

const REPORTED_OUTAGE_FAILURES = 3;

const ATTEMPT_TABLES = {
  seal: 'doc_seal_attempts',
  prune: 'doc_prune_attempts',
} as const satisfies Record<ArchivePass, string>;

const FAILURE_COLUMNS = {
  seal: {
    errors: 'seal_errors',
    failures: 'seal_failures',
    retryAt: 'seal_retry_at',
    failedAt: 'seal_failed_at',
  },
  prune: {
    errors: 'prune_errors',
    failures: 'prune_failures',
    retryAt: 'prune_retry_at',
    failedAt: 'prune_failed_at',
  },
} as const satisfies Record<
  ArchivePass,
  Record<'errors' | 'failures' | 'retryAt' | 'failedAt', string>
>;

const BLOCK_BACKOFF = {
  held: 'block_cause',
  repeats: 'block_repeats',
  retryAt: 'block_retry_at',
} as const;

const PARK_BACKOFF = {
  held: 'prune_parked',
  repeats: 'park_repeats',
  retryAt: 'park_retry_at',
} as const;

const HELD_BACKOFF_COLUMNS = {
  seal: [BLOCK_BACKOFF],
  prune: [BLOCK_BACKOFF, PARK_BACKOFF],
} as const satisfies Record<ArchivePass, readonly (typeof BLOCK_BACKOFF | typeof PARK_BACKOFF)[]>;

export interface PassFailureSite {
  readonly brainId: string;
  readonly pass: ArchivePass;
  readonly docId: DocId;
  readonly epoch: string;
}

export interface ArchivePacing {
  readonly failures: number;
  readonly documents: number;
  readonly pacedUntil: number | null;
  readonly startedAt: number;
  readonly failedAt: number;
}

export interface PassOutage {
  readonly backoff: ArchiveBackoff;
  readonly pacing: ArchivePacing;
}

export type PassError =
  | { readonly errors: number; readonly backoff: ArchiveBackoff; readonly pacing: ArchivePacing }
  | { readonly errors: number; readonly backoff: undefined; readonly pacing: ArchivePacing };

export function backoffDelay(failures: number, settings: ArchiveBackoffSettings): number {
  return Math.min(settings.initialMs * 2 ** Math.min(failures - 1, 30), settings.maxMs);
}

const SHARED_RUN_DOCUMENTS = 2;

const SHARED_RUN_COUNTS_AFTER_MS = 24 * 60 * 60 * 1000;

const RUN_DOCUMENT_CAN_FAIL = {
  seal: 's.block_cause IS NULL',
  prune: 's.block_cause IS NULL AND s.prune_parked IS NULL',
} as const satisfies Record<ArchivePass, string>;

function liveInBrainSql(brainIdExpression: string): string {
  return `EXISTS (SELECT 1 FROM docs d
     WHERE d.doc_id = s.doc_id AND d.current_epoch = s.epoch AND d.deleted_at IS NULL
       AND d.brain_id = ${brainIdExpression})`;
}

function runDocumentWhereSql(pass: ArchivePass): string {
  return `s.${FAILURE_COLUMNS[pass].failedAt} >= p.started_at
       AND ${RUN_DOCUMENT_CAN_FAIL[pass]} AND ${liveInBrainSql('p.brain_id')}`;
}

function runDocumentsSql(pass: ArchivePass): string {
  return `(SELECT COUNT(*) FROM doc_log_state s WHERE ${runDocumentWhereSql(pass)})`;
}

function runIsSharedSql(pass: ArchivePass): string {
  return `EXISTS (SELECT 1 FROM doc_log_state s WHERE ${runDocumentWhereSql(pass)}
     LIMIT 1 OFFSET ${SHARED_RUN_DOCUMENTS - 1})`;
}

export function pacedUntilSql(pass: ArchivePass): string {
  return `SELECT MAX(p.paced_until) FROM archive_pacing p
   WHERE p.pass = '${pass}' AND p.paced_until IS NOT NULL AND ${runIsSharedSql(pass)}`;
}

export const ARCHIVE_PACING_FIELDS = ['seal_paced_until', 'prune_paced_until'] as const;

export const ARCHIVE_PACING_SQL = `SELECT
    COALESCE((${pacedUntilSql('seal')}), 0) AS seal_paced_until,
    COALESCE((${pacedUntilSql('prune')}), 0) AS prune_paced_until`;

export function pacingLogFields(pacing: ArchivePacing, counted: boolean) {
  return {
    runFailures: pacing.failures,
    runDocuments: pacing.documents,
    pacedUntil: pacing.pacedUntil,
    counted,
  };
}

export function reportedOutageFields(outage: PassOutage) {
  const { backoff, pacing } = outage;
  if (Math.max(backoff.failures, pacing.failures) < REPORTED_OUTAGE_FAILURES) return null;
  return {
    cause: 'archive-unavailable' as const,
    failures: backoff.failures,
    retryAt: backoff.retryAt,
    ...pacingLogFields(pacing, false),
  };
}

function readPassRun(
  tx: BrainTransaction,
  brainId: string,
  pass: ArchivePass,
): ArchivePacing | null {
  const row = tx.query<{
    failures: number;
    started_at: number;
    failed_at: number;
    paced_until: number | null;
    documents: number;
  }>(
    `SELECT p.failures, p.started_at, p.failed_at, p.paced_until, ${runDocumentsSql(pass)} AS documents
       FROM archive_pacing p WHERE p.brain_id = ? AND p.pass = ?`,
    [brainId, pass],
  ).rows[0];
  if (row === undefined) return null;
  const documents = Number(row.documents);
  return {
    failures: Number(row.failures),
    documents,
    pacedUntil:
      documents >= SHARED_RUN_DOCUMENTS && row.paced_until !== null
        ? Number(row.paced_until)
        : null,
    startedAt: Number(row.started_at),
    failedAt: Number(row.failed_at),
  };
}

export function readPassPacing(
  tx: BrainTransaction,
  brainId: string,
  pass: ArchivePass,
): ArchivePacing | null {
  return readPassRun(tx, brainId, pass);
}

export function clearPassPacing(tx: BrainTransaction, brainId: string, pass: ArchivePass): void {
  tx.query('DELETE FROM archive_pacing WHERE brain_id = ? AND pass = ?', [brainId, pass]);
}

function recordPacedFailure(
  tx: BrainTransaction,
  site: PassFailureSite,
  failedAt: number,
  settings: ArchiveBackoffSettings,
): ArchivePacing {
  const run = readPassRun(tx, site.brainId, site.pass);
  const continues =
    run !== null && run.documents > 0 && failedAt <= run.failedAt + 2 * settings.maxMs;
  const startedAt = continues ? run.startedAt : failedAt;
  const failures = continues ? run.failures + 1 : 1;
  const others = tx.query<{ others: number }>(
    `SELECT COUNT(*) AS others FROM doc_log_state s
      WHERE s.${FAILURE_COLUMNS[site.pass].failedAt} >= ? AND ${RUN_DOCUMENT_CAN_FAIL[site.pass]}
        AND NOT (s.doc_id = ? AND s.epoch = ?) AND ${liveInBrainSql('?')}`,
    [startedAt, site.docId, site.epoch, site.brainId],
  ).rows[0]?.others;
  const documents = Number(others ?? 0) + 1;
  const pacedUntil =
    documents >= SHARED_RUN_DOCUMENTS ? failedAt + backoffDelay(failures - 1, settings) : null;
  tx.query(
    `INSERT INTO archive_pacing (brain_id, pass, failures, started_at, failed_at, paced_until)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (brain_id, pass) DO UPDATE SET failures = excluded.failures,
       started_at = excluded.started_at, failed_at = excluded.failed_at,
       paced_until = excluded.paced_until`,
    [site.brainId, site.pass, failures, startedAt, failedAt, pacedUntil],
  );
  return { failures, documents, pacedUntil, startedAt, failedAt };
}

export function pacedUntilOf(pacing: ArchivePacing | null): number | null {
  return pacing === null ? null : pacing.pacedUntil;
}

export function countsTowardGivingUp(pacing: ArchivePacing): boolean {
  return (
    pacing.documents < SHARED_RUN_DOCUMENTS ||
    pacing.failedAt - pacing.startedAt >= SHARED_RUN_COUNTS_AFTER_MS
  );
}

export function clearPassFailures(
  tx: BrainTransaction,
  pass: ArchivePass,
  docId: DocId,
  epoch: string,
): void {
  const { errors, failures, retryAt, failedAt } = FAILURE_COLUMNS[pass];
  tx.query(
    `UPDATE doc_log_state SET ${errors} = 0, ${failures} = 0, ${retryAt} = NULL, ${failedAt} = NULL
      WHERE doc_id = ? AND epoch = ?
        AND (${errors} > 0 OR ${failures} > 0 OR ${retryAt} IS NOT NULL OR ${failedAt} IS NOT NULL)`,
    [docId, epoch],
  );
}

function scheduleRetry(
  tx: BrainTransaction,
  site: PassFailureSite,
  failures: number,
  failedAt: number,
  settings: ArchiveBackoffSettings,
): ArchiveBackoff {
  const retryAt = failedAt + backoffDelay(failures, settings);
  tx.query(
    `UPDATE doc_log_state SET ${FAILURE_COLUMNS[site.pass].retryAt} = ? WHERE doc_id = ? AND epoch = ?`,
    [retryAt, site.docId, site.epoch],
  );
  return { failures, retryAt };
}

export function recordPassOutage(
  tx: BrainTransaction,
  site: PassFailureSite,
  failedAt: number,
  settings: ArchiveBackoffSettings,
): PassOutage {
  const pacing = recordPacedFailure(tx, site, failedAt, settings);
  const { failures, failedAt: failedAtColumn } = FAILURE_COLUMNS[site.pass];
  const row = tx.query<{ failures: number }>(
    `UPDATE doc_log_state SET ${failures} = ${failures} + 1, ${failedAtColumn} = ?
      WHERE doc_id = ? AND epoch = ?
     RETURNING ${failures} AS failures`,
    [failedAt, site.docId, site.epoch],
  ).rows[0];
  return {
    backoff: scheduleRetry(tx, site, Number(row?.failures ?? 1), failedAt, settings),
    pacing,
  };
}

export function deferAfterRefusal(
  tx: BrainTransaction,
  site: PassFailureSite,
  refusedAt: number,
  settings: ArchiveBackoffSettings,
): ArchiveBackoff {
  const { errors, failures, failedAt } = FAILURE_COLUMNS[site.pass];
  const row = tx.query<{ failures: number }>(
    `UPDATE doc_log_state SET ${errors} = 0, ${failures} = ${failures} + 1, ${failedAt} = ?
      WHERE doc_id = ? AND epoch = ?
     RETURNING ${failures} AS failures`,
    [refusedAt, site.docId, site.epoch],
  ).rows[0];
  return scheduleRetry(tx, site, Number(row?.failures ?? 1), refusedAt, settings);
}

export function recordPassError(
  tx: BrainTransaction,
  site: PassFailureSite,
  failedAt: number,
  settings: ArchiveBackoffSettings,
): PassError {
  const pacing = recordPacedFailure(tx, site, failedAt, settings);
  const counted = countsTowardGivingUp(pacing);
  const columns = FAILURE_COLUMNS[site.pass];
  const row = tx.query<{ errors: number; failures: number }>(
    `UPDATE doc_log_state SET ${columns.errors} = ${columns.errors} + ?,
       ${columns.failures} = ${columns.failures} + 1, ${columns.failedAt} = ?
     WHERE doc_id = ? AND epoch = ?
     RETURNING ${columns.errors} AS errors, ${columns.failures} AS failures`,
    [counted ? 1 : 0, failedAt, site.docId, site.epoch],
  ).rows[0];
  const errors = Number(row?.errors ?? 0);
  if (counted && errors >= MAX_CONSECUTIVE_ERRORS) return { errors, backoff: undefined, pacing };
  return {
    errors,
    backoff: scheduleRetry(tx, site, Number(row?.failures ?? 1), failedAt, settings),
    pacing,
  };
}

export function interruptAttempt(
  tx: BrainTransaction,
  pass: ArchivePass,
  docId: DocId,
  epoch: string,
): void {
  tx.query(
    `UPDATE ${ATTEMPT_TABLES[pass]} SET unfinished_starts = 0 WHERE doc_id = ? AND epoch = ?`,
    [docId, epoch],
  );
}

export function endAttempt(
  tx: BrainTransaction,
  pass: ArchivePass,
  docId: DocId,
  epoch: string,
): void {
  interruptAttempt(tx, pass, docId, epoch);
  clearPassFailures(tx, pass, docId, epoch);
}

export function endAttemptWithError(
  tx: BrainTransaction,
  site: PassFailureSite,
  failedAt: number,
  settings: ArchiveBackoffSettings,
): PassError {
  interruptAttempt(tx, site.pass, site.docId, site.epoch);
  return recordPassError(tx, site, failedAt, settings);
}

export function finishAttempt(
  tx: BrainTransaction,
  pass: ArchivePass,
  docId: DocId,
  epoch: string,
): void {
  tx.query(`DELETE FROM ${ATTEMPT_TABLES[pass]} WHERE doc_id = ? AND epoch = ?`, [docId, epoch]);
  const { errors, failures, retryAt, failedAt } = FAILURE_COLUMNS[pass];
  const holds = HELD_BACKOFF_COLUMNS[pass];
  const resets = holds.map(
    ({ held, repeats, retryAt: holdRetryAt }) =>
      `${repeats} = CASE WHEN ${held} IS NULL THEN 0 ELSE ${repeats} END,
       ${holdRetryAt} = CASE WHEN ${held} IS NULL THEN NULL ELSE ${holdRetryAt} END`,
  );
  const pending = holds.map(
    ({ held, repeats, retryAt: holdRetryAt }) =>
      `(${held} IS NULL AND (${repeats} > 0 OR ${holdRetryAt} IS NOT NULL))`,
  );
  tx.query(
    `UPDATE doc_log_state SET ${errors} = 0, ${failures} = 0, ${retryAt} = NULL, ${failedAt} = NULL,
       ${resets.join(', ')}
      WHERE doc_id = ? AND epoch = ?
        AND (${errors} > 0 OR ${failures} > 0 OR ${retryAt} IS NOT NULL OR ${failedAt} IS NOT NULL
          OR ${pending.join(' OR ')})`,
    [docId, epoch],
  );
}
