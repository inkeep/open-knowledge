import {
  classifyOperationError,
  type OperationWork,
  traceDeferredOperation,
} from '@inkeep/openknowledge-server/operation-tracing';
import { type DocId, getLogger, parseDocId } from '@inkeep/openknowledge-server/storage-core';
import type { ArchiveStore } from '../archive/archive.ts';
import type { BrainDb, BrainTransaction } from '../db/contract.ts';
import { dbErrorFields } from '../db/error-fields.ts';
import { hasCommittedAnchor } from './archive-anchor.ts';
import {
  type ArchivePruneRun,
  type ArchivePruneStepObserver,
  pruneArchive,
} from './archive-prune.ts';
import {
  type ArchivePrunePassSettings,
  DEFAULT_ARCHIVE_PRUNE_PASS_SETTINGS,
} from './archive-prune-settings.ts';
import {
  type ArchiveBackoff,
  type ArchiveBackoffSettings,
  DEFAULT_ARCHIVE_BACKOFF,
} from './archive-settings.ts';
import { verifyCoverage } from './archive-verify.ts';
import type { ArchiveWriterDeps } from './archive-writer.ts';
import {
  clearPassFailures,
  clearPassPacing,
  countsTowardGivingUp,
  deferAfterRefusal,
  endAttemptWithError,
  type PassError,
  pacedUntilOf,
  pacingLogFields,
  readPassPacing,
  recordPassError,
  recordPassOutage,
  reportedOutageFields,
} from './attempts.ts';
import { readLineageHistoryBytes } from './history-bytes.ts';
import { historyWindow } from './history-window.ts';
import { parkPruneUntilRetry, readNextHoldWake, wakeDueHolds } from './log-state.ts';
import { chooseCut } from './prune-cut.ts';
import { doclogSpanOutcome } from './span-outcome.ts';

const log = getLogger('sqlite-storage:prune');

export function pruneDueQuery() {
  return {
    tables: ['archive_prune_state'],
    due: 'SELECT MIN(due_at) AS due FROM archive_prune_state',
    params: [],
  } as const;
}

export const ARCHIVE_PRUNE_OVER_BUDGET_EVENT = 'doclog.prune-over-budget';
export const ARCHIVE_CHECK_EVENT = 'doclog.archive-check';
export const ARCHIVE_PRUNE_FAILED_EVENT = 'doclog.prune-failed';

export type ArchivePrunePassMode = 'seal-only' | 'seal-and-prune';

export interface ArchivePruneBudget {
  readonly liveBytes: number;
  readonly deletedBytes: number;
  readonly budgetBytes: number;
  readonly overBudget: boolean;
}

interface Lineage {
  readonly docId: DocId;
  readonly epoch: string;
}

export type ArchivePrunePassPrune =
  | { readonly outcome: 'idle' }
  | { readonly outcome: 'waiting'; readonly retryAt: number }
  | { readonly outcome: 'over-budget'; readonly reported: boolean }
  | (Lineage & {
      readonly outcome: 'ran';
      readonly run: Exclude<ArchivePruneRun, { readonly outcome: 'unavailable' }>;
    })
  | (Lineage & {
      readonly outcome: 'backed-off';
      readonly cause: 'archive-unavailable';
      readonly backoff: ArchiveBackoff;
    })
  | (Lineage & {
      readonly outcome: 'backed-off';
      readonly cause: 'prune-error';
      readonly errors: number;
      readonly backoff: ArchiveBackoff;
    })
  | (Lineage & {
      readonly outcome: 'gave-up';
      readonly cause: 'repeated-errors';
      readonly errors: number;
    });

export type ArchiveCheckRun = Lineage & { readonly through: number } & (
    | { readonly outcome: 'match'; readonly heads: number; readonly verifiedThrough: number }
    | { readonly outcome: 'missing' | 'mismatch'; readonly detail: string }
    | {
        readonly outcome: 'backed-off';
        readonly cause: 'archive-unavailable';
        readonly backoff: ArchiveBackoff;
      }
    | {
        readonly outcome: 'backed-off';
        readonly cause: 'check-error';
        readonly errors: number;
        readonly backoff: ArchiveBackoff;
      }
    | { readonly outcome: 'gave-up'; readonly cause: 'repeated-errors'; readonly errors: number }
  );

export interface ArchivePrunePass {
  readonly prune: ArchivePrunePassPrune;
  readonly check: ArchiveCheckRun | undefined;
  readonly budget: ArchivePruneBudget;
  readonly dueAt: number | null;
  readonly waitingForKeyframe: number;
}

export interface ArchivePrunePassOptions {
  readonly db: Pick<BrainDb, 'transaction' | 'now'>;
  readonly archive: ArchiveStore;
  readonly brainId: string;
  readonly leaseKey: string;
  readonly mode: ArchivePrunePassMode;
  readonly settings?: ArchivePrunePassSettings;
  readonly backoff?: ArchiveBackoffSettings;
  readonly now?: () => number;
  readonly onStep?: ArchivePruneStepObserver;
  readonly deps?: ArchiveWriterDeps;
}

interface Candidate extends Lineage {
  readonly retryAt: number;
}

interface Scan {
  readonly budget: ArchivePruneBudget;
  readonly candidate: Candidate | undefined;
  readonly unchecked: readonly (Candidate & { readonly through: number })[];
}

const LIVE_LINEAGE = `JOIN docs d ON d.doc_id = s.doc_id AND d.current_epoch = s.epoch AND d.deleted_at IS NULL`;

export function readArchivePruneBudget(
  tx: BrainTransaction,
  budgetBytes: number,
): ArchivePruneBudget {
  const totals = readLineageHistoryBytes(tx);
  return {
    liveBytes: totals.live_history_bytes,
    deletedBytes: totals.deleted_history_bytes,
    budgetBytes,
    overBudget: totals.live_history_bytes > budgetBytes,
  };
}

const NEWEST_STATE_BYTES = `COALESCE((
  SELECT k.total_bytes FROM doc_keyframes k
  WHERE k.doc_id = s.doc_id AND k.epoch = s.epoch ORDER BY k.upto_seq DESC LIMIT 1
), 0)`;

const REPLAY_BOUND = `MIN(s.archived_through, COALESCE((
  SELECT MIN(j.through_seq) FROM search_jobs j WHERE j.doc_id = s.doc_id AND j.epoch = s.epoch
), s.archived_through))`;

function countWaitingForKeyframe(
  tx: BrainTransaction,
  settings: ArchivePrunePassSettings,
  overBudget: boolean,
) {
  const { minTailBytes, tailRows } = settings.prune.window;
  let count = 0;
  let after = '';
  for (;;) {
    const rows = tx.query<{
      doc_id: string;
      live_bytes: number;
      live_rows: number;
      state_bytes: number;
      remaining_bytes: number | null;
    }>(
      `SELECT s.doc_id, s.live_bytes, s.head_seq - s.truncated_through AS live_rows,
              CASE WHEN $1 THEN 0 ELSE ${NEWEST_STATE_BYTES} END AS state_bytes,
              s.log_bytes - first.log_bytes AS remaining_bytes
         FROM doc_log_state s ${LIVE_LINEAGE}
         LEFT JOIN search_jobs j ON j.doc_id = s.doc_id AND j.epoch = s.epoch
         LEFT JOIN doc_keyframes first ON first.doc_id = s.doc_id AND first.epoch = s.epoch
           AND first.upto_seq = (
             SELECT MIN(k.upto_seq) FROM doc_keyframes k
              WHERE k.doc_id = s.doc_id AND k.epoch = s.epoch AND k.upto_seq > s.truncated_through
                AND k.upto_seq <= MIN(s.archived_through, COALESCE(j.through_seq, s.archived_through))
           )
        WHERE s.block_cause IS NULL AND s.prune_parked IS NULL AND s.doc_id > $2
          AND s.head_seq > s.truncated_through
          AND ($1 OR s.live_bytes * 2 > 3 * $3 OR s.head_seq - s.truncated_through > 2 * $4)
          AND (first.upto_seq IS NULL OR (NOT $1 AND s.head_seq - first.upto_seq < $4))
        ORDER BY s.doc_id LIMIT $5`,
      [overBudget ? 1 : 0, after, minTailBytes, tailRows, settings.scanLimit],
    ).rows;
    for (const row of rows) {
      after = row.doc_id;
      if (overBudget) {
        count++;
        continue;
      }
      const window = historyWindow(Number(row.state_bytes), settings.prune.window);
      const outsideWindow =
        row.live_bytes > window.tailBytes + window.blockBytes ||
        row.live_rows > window.tailRows + window.blockRows;
      if (
        outsideWindow &&
        (row.remaining_bytes === null || row.remaining_bytes < window.tailBytes)
      ) {
        count++;
      }
    }
    if (rows.length === 0 || rows.length < settings.scanLimit) return count;
  }
}

function dryRunDone(tx: BrainTransaction, docId: string, epoch: string, cut: number): boolean {
  const row = tx.query<{ verified_through: number; unverified: number }>(
    `SELECT s.verified_through,
            (SELECT COUNT(*) FROM doc_archive_objects o
              WHERE o.doc_id = s.doc_id AND o.epoch = s.epoch AND o.kind = 'fragment'
                AND o.payload_type = 'keyframe' AND o.from_seq = ? AND o.verified_at IS NULL) AS unverified
       FROM doc_log_state s WHERE s.doc_id = ? AND s.epoch = ?`,
    [cut, docId, epoch],
  ).rows[0];
  return (
    row !== undefined &&
    Number(row.verified_through) >= cut &&
    Number(row.unverified) === 0 &&
    hasCommittedAnchor(tx, docId, epoch, cut)
  );
}

interface ScanRow {
  doc_id: string;
  epoch: string;
  head_seq: number;
  archived_through: number;
  truncated_through: number;
  log_bytes: number;
  live_bytes: number;
  retry_at: number;
  backed_off: number;
  retry_order: number;
}

function* candidateRows(
  tx: BrainTransaction,
  settings: ArchivePrunePassSettings,
  overBudget: boolean,
  at: number,
) {
  const { minTailBytes, stateMultiple, tailRows } = settings.prune.window;
  let cursor: ScanRow | undefined;
  for (;;) {
    const rows: ScanRow[] = tx.query<ScanRow>(
      `SELECT s.doc_id, s.epoch, s.head_seq, s.archived_through, s.truncated_through, s.log_bytes,
              s.live_bytes, COALESCE(s.prune_retry_at, 0) AS retry_at,
              COALESCE(s.prune_retry_at, 0) > $1 AS backed_off,
              (COALESCE(s.prune_retry_at, 0) > $1) * COALESCE(s.prune_retry_at, 0) AS retry_order
         FROM doc_log_state s ${LIVE_LINEAGE}
        WHERE s.block_cause IS NULL AND s.prune_parked IS NULL
          AND (backed_off, retry_order, -s.live_bytes, s.doc_id) > ($2, $3, -$4, $5)
          AND ($6 OR s.head_seq - s.truncated_through > $7
            OR (2 * s.live_bytes > 3 * $8 AND 2 * s.live_bytes > 3 * ($9 * ${NEWEST_STATE_BYTES})))
          AND s.archived_through > s.truncated_through AND EXISTS (
            SELECT 1 FROM doc_keyframes k WHERE k.doc_id = s.doc_id AND k.epoch = s.epoch
              AND k.upto_seq > s.truncated_through AND k.upto_seq <= ${REPLAY_BOUND}
              AND ($6 OR s.log_bytes - k.log_bytes >= MAX($8, $9 * ${NEWEST_STATE_BYTES})
                OR s.head_seq - k.upto_seq >= $10)
          )
        ORDER BY backed_off, retry_order, s.live_bytes DESC, s.doc_id LIMIT $11`,
      [
        at,
        cursor?.backed_off ?? -1,
        cursor?.retry_order ?? 0,
        cursor?.live_bytes ?? 0,
        cursor?.doc_id ?? '',
        overBudget ? 1 : 0,
        2 * tailRows,
        minTailBytes,
        stateMultiple,
        tailRows,
        settings.scanLimit,
      ],
    ).rows;
    yield* rows;
    cursor = rows.at(-1);
    if (!cursor || rows.length < settings.scanLimit) return;
  }
}

function scan(
  tx: BrainTransaction,
  mode: ArchivePrunePassMode,
  settings: ArchivePrunePassSettings,
  at: number,
): Scan {
  const budget = readArchivePruneBudget(tx, settings.budgetBytes);
  let candidate: Candidate | undefined;
  for (const row of candidateRows(tx, settings, budget.overBudget, at)) {
    const choice = chooseCut(tx, row.doc_id, row.epoch, row, {
      overBudget: budget.overBudget,
      window: settings.prune.window,
    });
    if (!choice.found) continue;
    if (mode === 'seal-only' && dryRunDone(tx, row.doc_id, row.epoch, choice.cut)) continue;
    candidate = { docId: parseDocId(row.doc_id), epoch: row.epoch, retryAt: Number(row.retry_at) };
    break;
  }
  const unchecked =
    mode === 'seal-only'
      ? tx
          .query<{
            doc_id: string;
            epoch: string;
            archived_through: number;
            prune_retry_at: number | null;
          }>(
            `SELECT s.doc_id, s.epoch, s.archived_through, s.prune_retry_at
               FROM doc_log_state s ${LIVE_LINEAGE}
              WHERE s.block_cause IS NULL AND s.prune_parked IS NULL
                AND s.verified_through < s.archived_through
              ORDER BY COALESCE(s.prune_retry_at, 0), s.doc_id LIMIT ?`,
            [settings.scanLimit],
          )
          .rows.map((row) => ({
            docId: parseDocId(row.doc_id),
            epoch: row.epoch,
            through: Number(row.archived_through),
            retryAt: Number(row.prune_retry_at ?? 0),
          }))
      : [];
  return { budget, candidate, unchecked };
}

interface Schedule {
  readonly dueAt: number | null;
  readonly reportedAt: number | null;
}

function readSchedule(tx: BrainTransaction, brainId: string): Schedule {
  const row = tx.query<{ due_at: number | null; reported_at: number | null }>(
    'SELECT due_at, reported_at FROM archive_prune_state WHERE brain_id = ?',
    [brainId],
  ).rows[0];
  if (row === undefined) return { dueAt: null, reportedAt: null };
  return {
    dueAt: row.due_at === null ? null : Number(row.due_at),
    reportedAt: row.reported_at === null ? null : Number(row.reported_at),
  };
}

function planSchedule(
  tx: BrainTransaction,
  options: ArchivePrunePassOptions,
  settings: ArchivePrunePassSettings,
  at: number,
  reported: number | undefined,
  scanned?: Scan,
): Schedule & { readonly budget: ArchivePruneBudget; readonly changed: boolean } {
  const stored = readSchedule(tx, options.brainId);
  const found = scanned ?? scan(tx, options.mode, settings, at);
  const reportedAt = found.budget.overBudget ? (reported ?? stored.reportedAt) : null;
  const due = found.unchecked.map((item) => Math.max(at, item.retryAt));
  if (found.candidate) due.push(Math.max(at, found.candidate.retryAt));
  if (found.budget.overBudget && !found.candidate) {
    due.push(reportedAt === null ? at : reportedAt + settings.reportIntervalMs);
  }
  const wake = readNextHoldWake(tx);
  if (wake !== null) due.push(Math.max(at, wake));
  const earliest = due.length === 0 ? null : Math.min(...due);
  const pacedUntil = pacedUntilOf(readPassPacing(tx, options.brainId, 'prune'));
  const dueAt =
    earliest === null || pacedUntil === null ? earliest : Math.max(earliest, pacedUntil);
  return {
    budget: found.budget,
    dueAt,
    reportedAt,
    changed: dueAt !== stored.dueAt || reportedAt !== stored.reportedAt,
  };
}

function settleSchedule(
  options: ArchivePrunePassOptions,
  settings: ArchivePrunePassSettings,
  at: number,
  reported: number | undefined,
): Promise<{ readonly budget: ArchivePruneBudget; readonly dueAt: number | null }> {
  return options.db.transaction(
    (tx) => {
      const planned = planSchedule(tx, options, settings, at, reported);
      if (planned.changed) {
        tx.query(
          `INSERT INTO archive_prune_state (brain_id, due_at, reported_at) VALUES (?, ?, ?)
           ON CONFLICT (brain_id) DO UPDATE SET due_at = excluded.due_at, reported_at = excluded.reported_at`,
          [options.brainId, planned.dueAt, planned.reportedAt],
        );
      }
      return { budget: planned.budget, dueAt: planned.dueAt };
    },
    { mode: 'immediate', alarmScheduling: true },
  );
}

function passErrorOutcome<Cause extends 'prune-error' | 'check-error'>(
  failed: PassError,
  cause: Cause,
) {
  return failed.backoff === undefined
    ? ({ outcome: 'gave-up', cause: 'repeated-errors', errors: failed.errors } as const)
    : ({ outcome: 'backed-off', cause, errors: failed.errors, backoff: failed.backoff } as const);
}

async function containPassError(
  options: ArchivePrunePassOptions,
  step: 'prune' | 'check',
  lineage: Lineage,
  error: unknown,
  backoffSettings: ArchiveBackoffSettings,
  now: () => number,
): Promise<PassError> {
  const { docId, epoch } = lineage;
  const site = { brainId: options.brainId, pass: 'prune', docId, epoch } as const;
  const failed = await options.db
    .transaction(
      (tx): PassError => {
        const failure =
          step === 'prune'
            ? endAttemptWithError(tx, site, now(), backoffSettings)
            : recordPassError(tx, site, now(), backoffSettings);
        if (failure.backoff === undefined) {
          parkPruneUntilRetry(tx, docId, epoch, failure.pacing.failedAt);
        }
        return failure;
      },
      { mode: 'immediate' },
    )
    .catch((bookkeepingError: unknown) => {
      log.error(
        {
          event: ARCHIVE_PRUNE_FAILED_EVENT,
          step,
          mode: options.mode,
          docId,
          epoch,
          error_kind: classifyOperationError(error),
          err: dbErrorFields(error),
          bookkeepingErr: dbErrorFields(bookkeepingError),
        },
        'document prune failed, and recording the failure failed too',
      );
      throw bookkeepingError;
    });
  const fields = {
    event: ARCHIVE_PRUNE_FAILED_EVENT,
    step,
    mode: options.mode,
    docId,
    epoch,
    errors: failed.errors,
    ...pacingLogFields(failed.pacing, countsTowardGivingUp(failed.pacing)),
    error_kind: classifyOperationError(error),
    err: dbErrorFields(error),
  };
  if (failed.backoff === undefined) {
    log.error(
      { ...fields, parkCause: 'repeated-errors' },
      'document prune failed again, so pruning parks the document',
    );
  } else {
    log.error(
      { ...fields, failures: failed.backoff.failures, retryAt: failed.backoff.retryAt },
      'document prune failed, so pruning backs off',
    );
  }
  return failed;
}

async function recordOutage(
  options: ArchivePrunePassOptions,
  lineage: Lineage,
  step: 'prune' | 'check',
  backoffSettings: ArchiveBackoffSettings,
  now: () => number,
): Promise<ArchiveBackoff> {
  const recorded = await options.db.transaction(
    (tx) =>
      recordPassOutage(
        tx,
        { brainId: options.brainId, pass: 'prune', ...lineage },
        now(),
        backoffSettings,
      ),
    { mode: 'immediate' },
  );
  const outage = reportedOutageFields(recorded);
  if (outage !== null) {
    log.error(
      { event: ARCHIVE_PRUNE_FAILED_EVENT, step, mode: options.mode, ...lineage, ...outage },
      'the archive keeps answering unavailable, so pruning retries this document later',
    );
  }
  return recorded.backoff;
}

async function pruneCandidate(
  options: ArchivePrunePassOptions,
  candidate: Candidate,
  context: {
    readonly overBudget: boolean;
    readonly settings: ArchivePrunePassSettings;
    readonly backoff: ArchiveBackoffSettings;
    readonly now: () => number;
  },
): Promise<ArchivePrunePassPrune> {
  const { docId, epoch } = candidate;
  let run: ArchivePruneRun;
  try {
    run = await pruneArchive({
      db: options.db,
      archive: options.archive,
      leaseKey: options.leaseKey,
      docId,
      epoch,
      mode: options.mode === 'seal-only' ? 'dry-run' : 'prune',
      overBudget: context.overBudget,
      now: context.now,
      settings: context.settings.prune,
      onStep: options.onStep,
      deps: options.deps,
    });
  } catch (error) {
    const failed = await containPassError(
      options,
      'prune',
      candidate,
      error,
      context.backoff,
      context.now,
    );
    return { docId, epoch, ...passErrorOutcome(failed, 'prune-error') };
  }
  if (run.outcome === 'unavailable') {
    const backoff = await recordOutage(options, candidate, 'prune', context.backoff, context.now);
    return { outcome: 'backed-off', docId, epoch, cause: 'archive-unavailable', backoff };
  }
  if (run.outcome === 'refused') {
    const site = { brainId: options.brainId, pass: 'prune', docId, epoch } as const;
    await options.db.transaction(
      (tx) => deferAfterRefusal(tx, site, context.now(), context.backoff),
      { mode: 'immediate' },
    );
  }
  if (run.outcome === 'truncated' || run.outcome === 'verified') {
    await options.db.transaction((tx) => clearPassFailures(tx, 'prune', docId, epoch), {
      mode: 'immediate',
    });
  }
  return { outcome: 'ran', docId, epoch, run };
}

async function checkCandidate(
  options: ArchivePrunePassOptions,
  candidate: Candidate & { readonly through: number },
  context: { readonly backoff: ArchiveBackoffSettings; readonly now: () => number },
): Promise<ArchiveCheckRun> {
  const { docId, epoch, through } = candidate;
  const located = { docId, epoch, through };
  let coverage: Awaited<ReturnType<typeof verifyCoverage>>;
  try {
    coverage = await verifyCoverage(options.db, options.archive, { docId, epoch, through });
  } catch (error) {
    const failed = await containPassError(
      options,
      'check',
      candidate,
      error,
      context.backoff,
      context.now,
    );
    return { ...located, ...passErrorOutcome(failed, 'check-error') };
  }
  let check: ArchiveCheckRun;
  if (coverage.ok) {
    await options.db.transaction((tx) => clearPassFailures(tx, 'prune', docId, epoch), {
      mode: 'immediate',
    });
    check = {
      ...located,
      outcome: 'match',
      heads: coverage.heads,
      verifiedThrough: coverage.verifiedThrough,
    };
  } else if (coverage.outcome === 'unavailable') {
    const backoff = await recordOutage(options, candidate, 'check', context.backoff, context.now);
    check = { ...located, outcome: 'backed-off', cause: 'archive-unavailable', backoff };
  } else {
    const cause = coverage.outcome === 'missing' ? 'object-missing' : 'object-mismatch';
    await options.db.transaction(
      (tx) =>
        tx.query(
          'UPDATE doc_log_state SET prune_parked = ? WHERE doc_id = ? AND epoch = ? AND prune_parked IS NULL',
          [cause, docId, epoch],
        ),
      { mode: 'immediate' },
    );
    check = { ...located, outcome: coverage.outcome, detail: coverage.detail };
  }
  const fields = {
    event: ARCHIVE_CHECK_EVENT,
    outcome: check.outcome,
    docId,
    epoch,
    through,
    ...('heads' in check ? { heads: check.heads } : {}),
    ...('verifiedThrough' in check ? { verifiedThrough: check.verifiedThrough } : {}),
    ...('detail' in check ? { detail: check.detail } : {}),
  };
  if (check.outcome === 'match') log.info(fields, 'archived objects are present as uploaded');
  else if (check.outcome === 'missing' || check.outcome === 'mismatch') {
    log.error(fields, 'an archived object is not present as uploaded');
  } else log.warn(fields, 'archived objects could not be checked');
  return check;
}

export async function runArchivePrunePass(
  options: ArchivePrunePassOptions,
): Promise<ArchivePrunePass> {
  return traceDeferredOperation(
    'doclog.prune.pass',
    (work) => runArchivePrunePassInner(options, work),
    ({ prune }) => ({ doclog_result: prune.outcome, outcome: doclogSpanOutcome(prune.outcome) }),
  );
}

async function runArchivePrunePassInner(
  options: ArchivePrunePassOptions,
  work: OperationWork,
): Promise<ArchivePrunePass> {
  const { db, brainId } = options;
  const now = options.now ?? db.now;
  const settings = options.settings ?? DEFAULT_ARCHIVE_PRUNE_PASS_SETTINGS;
  const at = now();
  const read = () =>
    db.transaction(
      (tx) => {
        const scanned = scan(tx, options.mode, settings, at);
        return {
          scan: scanned,
          waitingForKeyframe: countWaitingForKeyframe(tx, settings, scanned.budget.overBudget),
          schedule: readSchedule(tx, brainId),
          pacing: readPassPacing(tx, brainId, 'prune'),
          planned: planSchedule(tx, options, settings, at, undefined, scanned),
          wake: readNextHoldWake(tx),
        };
      },
      { mode: 'deferred' },
    );
  const backoff = options.backoff ?? DEFAULT_ARCHIVE_BACKOFF;
  let found = await read();
  if (found.wake !== null && found.wake <= at) {
    await work(() => db.transaction((tx) => wakeDueHolds(tx, at), { mode: 'immediate' }));
    found = await read();
  }
  const { budget } = found.scan;
  const unchanged = { budget: found.planned.budget, dueAt: found.planned.dueAt };
  const pacedUntil = pacedUntilOf(found.pacing);
  if (pacedUntil !== null && pacedUntil > at) {
    return {
      prune: { outcome: 'waiting', retryAt: pacedUntil },
      check: undefined,
      waitingForKeyframe: found.waitingForKeyframe,
      ...(found.planned.changed
        ? await work(() => settleSchedule(options, settings, now(), undefined))
        : unchanged),
    };
  }
  const due = found.scan.candidate;
  let prune: ArchivePrunePassPrune = { outcome: 'idle' };
  let reported: number | undefined;
  if (due !== undefined && due.retryAt <= at) {
    prune = await work(() =>
      pruneCandidate(options, due, {
        overBudget: budget.overBudget,
        settings,
        backoff,
        now,
      }),
    );
  } else if (budget.overBudget && due === undefined) {
    const last = found.schedule.reportedAt;
    const reportDue = last === null || at >= last + settings.reportIntervalMs;
    if (reportDue) {
      reported = at;
      log.warn(
        {
          event: ARCHIVE_PRUNE_OVER_BUDGET_EVENT,
          mode: options.mode,
          liveBytes: budget.liveBytes,
          budgetBytes: budget.budgetBytes,
          deletedBytes: budget.deletedBytes,
          waitingForKeyframe: found.waitingForKeyframe,
        },
        'live history is over budget and nothing more is prunable',
      );
    }
    prune = { outcome: 'over-budget', reported: reportDue };
  }
  const failed = prune.outcome === 'backed-off' || prune.outcome === 'gave-up';
  if (!failed && found.pacing !== null && prune.outcome === 'ran') {
    await db.transaction((tx) => clearPassPacing(tx, brainId, 'prune'), { mode: 'immediate' });
  }
  let check: ArchiveCheckRun | undefined;
  const unchecked = found.scan.unchecked.find(
    (candidate) =>
      candidate.retryAt <= at &&
      !(
        failed &&
        'docId' in prune &&
        prune.docId === candidate.docId &&
        prune.epoch === candidate.epoch
      ),
  );
  if (unchecked !== undefined)
    check = await work(() => checkCandidate(options, unchecked, { backoff, now }));
  const quiet =
    check === undefined &&
    reported === undefined &&
    (prune.outcome === 'idle' || prune.outcome === 'over-budget') &&
    !found.planned.changed;
  const { waitingForKeyframe } = found;
  if (quiet) return { prune, check, waitingForKeyframe, ...unchanged };
  return {
    prune,
    check,
    waitingForKeyframe,
    ...(await work(() => settleSchedule(options, settings, now(), reported))),
  };
}
