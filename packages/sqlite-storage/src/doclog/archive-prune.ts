import { traceOperation } from '@inkeep/openknowledge-server/operation-tracing';
import { type DocId, getLogger } from '@inkeep/openknowledge-server/storage-core';
import type { ArchiveStore } from '../archive/archive.ts';
import type { BrainDb, BrainTransaction } from '../db/contract.ts';
import {
  UNATTRIBUTED,
  WRITER_ATTRIBUTION_SQL_COLUMNS,
  type WriterAttributionRow,
  writerAttributionOf,
} from '../db/writer-attribution.ts';
import { copyAnchor, hasCommittedAnchor } from './archive-anchor.ts';
import {
  type ArchivePruneSettings,
  DEFAULT_ARCHIVE_PRUNE_SETTINGS,
} from './archive-prune-settings.ts';
import { mintArchiveTimeline } from './archive-timeline.ts';
import { verifyCoverage } from './archive-verify.ts';
import type { ArchiveWriterDeps } from './archive-writer.ts';
import { endAttempt, finishAttempt, interruptAttempt } from './attempts.ts';
import { reportLogBlocked } from './blocked.ts';
import { readFenceToken } from './fence.ts';
import { blockLog, holdLog, type LogBlockCause } from './log-state.ts';
import type { BufferMeter } from './payload-slices.ts';
import { chooseCut, readReplayBound } from './prune-cut.ts';
import { doclogSpanOutcome } from './span-outcome.ts';

const log = getLogger('sqlite-storage:prune');

export const ARCHIVE_PRUNE_EVENT = 'doclog.prune';

export type ArchivePruneMode = 'prune' | 'dry-run';

export type ArchivePruneParkCause = 'object-missing' | 'object-mismatch';

export type ArchivePruneStep = 'attempt-recorded' | 'anchored' | 'verified' | 'truncated';

export interface ArchivePruneAttempt {
  readonly brainId: string;
  readonly docId: DocId;
  readonly epoch: string;
  readonly archiveTimeline: string;
  readonly mode: ArchivePruneMode;
  readonly cut: number;
  readonly truncatedThrough: number;
  readonly plannedAt: number;
  readonly starts: number;
}

export type ArchivePruneStepObserver = (
  step: ArchivePruneStep,
  attempt: ArchivePruneAttempt,
) => void | Promise<void>;

export type ArchivePruneRefusal =
  | 'fence-token'
  | 'not-live'
  | 'positions-moved'
  | 'blocked'
  | 'cut-keyframe-missing'
  | 'anchor-missing'
  | 'replay-position'
  | 'stale';

export type ArchivePruneRun =
  | {
      readonly outcome: 'idle';
      readonly reason:
        | 'not-live'
        | 'blocked'
        | 'parked'
        | 'nothing-prunable'
        | 'waiting-for-keyframe';
    }
  | { readonly outcome: 'too-large'; readonly unfinishedStarts: number }
  | {
      readonly outcome: 'truncated';
      readonly attempt: ArchivePruneAttempt;
      readonly rows: number;
      readonly bytes: number;
      readonly keyframes: number;
    }
  | { readonly outcome: 'verified'; readonly attempt: ArchivePruneAttempt }
  | {
      readonly outcome: 'parked';
      readonly attempt: ArchivePruneAttempt;
      readonly cause: ArchivePruneParkCause;
    }
  | {
      readonly outcome: 'blocked';
      readonly attempt: ArchivePruneAttempt;
      readonly cause: Extract<LogBlockCause, 'verify-failed' | 'archive-conflict'>;
    }
  | { readonly outcome: 'unavailable'; readonly attempt: ArchivePruneAttempt }
  | {
      readonly outcome: 'refused';
      readonly attempt: ArchivePruneAttempt;
      readonly reason: ArchivePruneRefusal;
    };

export interface ArchivePruneOptions {
  readonly db: Pick<BrainDb, 'transaction' | 'now'>;
  readonly archive: ArchiveStore;
  readonly leaseKey: string;
  readonly docId: DocId;
  readonly epoch: string;
  readonly mode?: ArchivePruneMode;
  readonly overBudget?: boolean;
  readonly now?: () => number;
  readonly settings?: ArchivePruneSettings;
  readonly onStep?: ArchivePruneStepObserver;
  readonly deps?: ArchiveWriterDeps;
  readonly meter?: BufferMeter;
}

interface PruneState {
  readonly head_seq: number;
  readonly archived_through: number;
  readonly truncated_through: number;
  readonly verified_through: number;
  readonly log_bytes: number;
  readonly live_bytes: number;
  readonly block_cause: LogBlockCause | null;
  readonly prune_parked: string | null;
  readonly brain_id: string;
  readonly current_epoch: string;
  readonly deleted_at: number | null;
}

function readPruneState(
  tx: BrainTransaction,
  docId: string,
  epoch: string,
): PruneState | undefined {
  return tx.query<PruneState>(
    `SELECT s.head_seq, s.archived_through, s.truncated_through, s.verified_through, s.log_bytes,
            s.live_bytes, s.block_cause, s.prune_parked, d.brain_id, d.current_epoch, d.deleted_at
       FROM doc_log_state s JOIN docs d ON d.doc_id = s.doc_id
      WHERE s.doc_id = ? AND s.epoch = ?`,
    [docId, epoch],
  ).rows[0];
}

type PrunePlan =
  | {
      readonly planned: true;
      readonly attempt: ArchivePruneAttempt;
      readonly fenceToken: number | null;
    }
  | { readonly planned: false; readonly run: ArchivePruneRun };

function planArchivePrune(
  tx: BrainTransaction,
  options: ArchivePruneOptions,
  settings: ArchivePruneSettings,
  now: number,
): PrunePlan {
  const { docId, epoch } = options;
  const mode = options.mode ?? 'prune';
  const state = readPruneState(tx, docId, epoch);
  if (state === undefined || state.deleted_at !== null || state.current_epoch !== epoch) {
    return { planned: false, run: { outcome: 'idle', reason: 'not-live' } };
  }
  if (state.block_cause !== null)
    return { planned: false, run: { outcome: 'idle', reason: 'blocked' } };
  if (state.prune_parked !== null)
    return { planned: false, run: { outcome: 'idle', reason: 'parked' } };
  const choice = chooseCut(tx, docId, epoch, state, {
    overBudget: options.overBudget ?? false,
    window: settings.window,
  });
  if (!choice.found) return { planned: false, run: { outcome: 'idle', reason: choice.reason } };
  const recorded = tx.query<{ through_seq: number; unfinished_starts: number; started_at: number }>(
    'SELECT through_seq, unfinished_starts, started_at FROM doc_prune_attempts WHERE doc_id = ? AND epoch = ?',
    [docId, epoch],
  ).rows[0];
  const unfinishedStarts = Number(recorded?.unfinished_starts ?? 0);
  if (unfinishedStarts >= settings.maxUnfinishedStarts) {
    holdLog(tx, docId, epoch, 'too-large', now);
    reportLogBlocked({
      docId,
      epoch,
      cause: 'too-large',
      detail: 'prune attempts repeatedly ended before finishing',
      from: Number(state.truncated_through) + 1,
      through: choice.cut,
      unfinishedStarts,
    });
    return { planned: false, run: { outcome: 'too-large', unfinishedStarts } };
  }
  const plannedAt =
    recorded !== undefined && Number(recorded.through_seq) === choice.cut
      ? Number(recorded.started_at)
      : now;
  const row = tx.query<{ starts: number }>(
    `INSERT INTO doc_prune_attempts (doc_id, epoch, through_seq, starts, unfinished_starts, started_at)
     VALUES (?, ?, ?, 1, 1, ?)
     ON CONFLICT (doc_id, epoch) DO UPDATE SET through_seq = excluded.through_seq,
       starts = starts + 1, unfinished_starts = unfinished_starts + 1, started_at = excluded.started_at
     RETURNING starts`,
    [docId, epoch, choice.cut, plannedAt],
  ).rows[0];
  if (row === undefined) throw new Error('prune attempt upsert returned no starts');
  return {
    planned: true,
    fenceToken: readFenceToken(tx, options.leaseKey),
    attempt: {
      brainId: state.brain_id,
      docId,
      epoch,
      archiveTimeline: mintArchiveTimeline(tx, state.brain_id, now),
      mode,
      cut: choice.cut,
      truncatedThrough: Number(state.truncated_through),
      plannedAt,
      starts: Number(row.starts),
    },
  };
}

function hasKeyframe(tx: BrainTransaction, docId: DocId, epoch: string, seq: number): boolean {
  return (
    tx.query('SELECT 1 FROM doc_keyframes WHERE doc_id = ? AND epoch = ? AND upto_seq = ?', [
      docId,
      epoch,
      seq,
    ]).rows[0] !== undefined
  );
}

function commitRefusal(
  tx: BrainTransaction,
  leaseKey: string,
  fenceToken: number | null,
  attempt: ArchivePruneAttempt,
): ArchivePruneRefusal | undefined {
  const { docId, epoch, cut } = attempt;
  if (readFenceToken(tx, leaseKey) !== fenceToken) return 'fence-token';
  const state = readPruneState(tx, docId, epoch);
  if (state === undefined || state.deleted_at !== null || state.current_epoch !== epoch) {
    return 'not-live';
  }
  if (
    Number(state.truncated_through) !== attempt.truncatedThrough ||
    cut > Number(state.archived_through) ||
    cut > Number(state.verified_through)
  ) {
    return 'positions-moved';
  }
  if (state.block_cause !== null || state.prune_parked !== null) return 'blocked';
  const recorded = tx.query<{ through_seq: number; started_at: number }>(
    'SELECT through_seq, started_at FROM doc_prune_attempts WHERE doc_id = ? AND epoch = ?',
    [docId, epoch],
  ).rows[0];
  if (
    recorded === undefined ||
    Number(recorded.through_seq) !== cut ||
    Number(recorded.started_at) !== attempt.plannedAt
  ) {
    return 'stale';
  }
  if (!hasKeyframe(tx, docId, epoch, cut)) return 'cut-keyframe-missing';
  if (!hasCommittedAnchor(tx, docId, epoch, cut)) return 'anchor-missing';
  const bound = readReplayBound(tx, docId, epoch);
  if (bound !== null && bound < cut) return 'replay-position';
  return undefined;
}

type PruneCommit =
  | { readonly ok: true; readonly rows: number; readonly bytes: number; readonly keyframes: number }
  | { readonly ok: false; readonly reason: ArchivePruneRefusal };

function commitArchivePrune(
  tx: BrainTransaction,
  leaseKey: string,
  fenceToken: number | null,
  attempt: ArchivePruneAttempt,
): PruneCommit {
  const { docId, epoch, cut } = attempt;
  const refusal = commitRefusal(tx, leaseKey, fenceToken, attempt);
  if (refusal !== undefined) {
    interruptAttempt(tx, 'prune', docId, epoch);
    return { ok: false, reason: refusal };
  }
  tx.wrote('document-log');
  const position = [docId, epoch, cut];
  const totals = tx.query<{ row_count: number; byte_count: number }>(
    'SELECT COUNT(*) AS row_count, COALESCE(SUM(total_bytes), 0) AS byte_count FROM doc_updates WHERE doc_id = ? AND epoch = ? AND seq <= ?',
    position,
  ).rows[0];
  const last = tx.query<
    WriterAttributionRow & {
      session: string;
      actor_timestamp: number;
    }
  >(
    `SELECT session, actor_timestamp, ${WRITER_ATTRIBUTION_SQL_COLUMNS}
       FROM doc_updates WHERE doc_id = ? AND epoch = ? AND seq = ?`,
    position,
  ).rows[0];
  const boundary = last === undefined ? UNATTRIBUTED : writerAttributionOf(last);
  tx.query('DELETE FROM doc_update_chunks WHERE doc_id = ? AND epoch = ? AND seq <= ?', position);
  tx.query('DELETE FROM doc_updates WHERE doc_id = ? AND epoch = ? AND seq <= ?', position);
  tx.query(
    'DELETE FROM doc_keyframe_chunks WHERE doc_id = ? AND epoch = ? AND upto_seq < ?',
    position,
  );
  const keyframes = tx.query<{ upto_seq: number }>(
    'DELETE FROM doc_keyframes WHERE doc_id = ? AND epoch = ? AND upto_seq < ? RETURNING upto_seq',
    position,
  ).rows.length;
  const bytes = Number(totals?.byte_count ?? 0);
  tx.query(
    `UPDATE doc_log_state SET truncated_through = ?, live_bytes = live_bytes - ?,
       truncated_session = ?, truncated_actor_timestamp = ?,
       truncated_principal_id = ?, truncated_actor_client_id = ?, truncated_actor_connection_type = ?,
       truncated_actor_session_id = ?, truncated_actor_session_name = ?
     WHERE doc_id = ? AND epoch = ?`,
    [
      cut,
      bytes,
      last?.session ?? null,
      last === undefined ? null : Number(last.actor_timestamp),
      boundary.principalId,
      boundary.actorClientId,
      boundary.actorConnectionType,
      boundary.actorSessionId,
      boundary.actorSessionName,
      docId,
      epoch,
    ],
  );
  finishAttempt(tx, 'prune', docId, epoch);
  return { ok: true, rows: Number(totals?.row_count ?? 0), bytes, keyframes };
}

export async function pruneArchive(options: ArchivePruneOptions): Promise<ArchivePruneRun> {
  return traceOperation('doclog.prune', { doclog_mode: options.mode ?? 'prune' }, async (span) => {
    const result = await pruneArchiveInner(options);
    span.set({ doclog_result: result.outcome, outcome: doclogSpanOutcome(result.outcome) });
    if (result.outcome === 'truncated') span.set({ rows: result.rows, bytes: result.bytes });
    return result;
  });
}

async function pruneArchiveInner(options: ArchivePruneOptions): Promise<ArchivePruneRun> {
  const { db, archive, leaseKey, docId, epoch } = options;
  const now = options.now ?? db.now;
  const settings = options.settings ?? DEFAULT_ARCHIVE_PRUNE_SETTINGS;
  const startedAt = now();
  const plan = await db.transaction((tx) => planArchivePrune(tx, options, settings, startedAt), {
    mode: 'immediate',
  });
  if (!plan.planned) return plan.run;
  const { attempt, fenceToken } = plan;
  let checked: CheckedCoverage | undefined;
  const finish = <R extends ArchivePruneRun>(run: R, detail?: string): R => {
    reportPrune(run, attempt, Math.max(0, now() - startedAt), detail, checked);
    return run;
  };
  const end = (change?: (tx: BrainTransaction) => void) =>
    db.transaction(
      (tx) => {
        change?.(tx);
        endAttempt(tx, 'prune', docId, epoch);
      },
      { mode: 'immediate' },
    );
  const interrupt = () =>
    db.transaction((tx) => interruptAttempt(tx, 'prune', docId, epoch), { mode: 'immediate' });
  await options.onStep?.('attempt-recorded', attempt);
  const unanchored = await db.transaction(
    (tx) =>
      hasKeyframe(tx, docId, epoch, attempt.cut) &&
      !hasCommittedAnchor(tx, docId, epoch, attempt.cut),
    { mode: 'deferred' },
  );
  if (unanchored) {
    const copied = await copyAnchor({
      db,
      archive,
      attempt: { ...attempt, seq: attempt.cut },
      inFlight: settings.inFlight,
      writer: settings.writer,
      deps: options.deps,
      meter: options.meter,
    });
    if (!copied.ok) {
      switch (copied.outcome) {
        case 'backoff':
          await interrupt();
          return finish({ outcome: 'unavailable', attempt });
        case 'stale':
          await interrupt();
          return finish({ outcome: 'refused', attempt, reason: 'stale' });
        case 'verify-failed':
        case 'conflict': {
          const cause = copied.outcome === 'verify-failed' ? 'verify-failed' : 'archive-conflict';
          await end((tx) => blockLog(tx, docId, epoch, cause));
          reportLogBlocked({
            docId,
            epoch,
            cause,
            detail: copied.detail,
            from: attempt.cut,
            through: attempt.cut,
          });
          return finish({ outcome: 'blocked', attempt, cause }, copied.detail);
        }
      }
    }
  }
  await options.onStep?.('anchored', attempt);
  const coverage = await verifyCoverage(db, archive, {
    docId,
    epoch,
    through: attempt.cut,
    anchorSeq: attempt.cut,
  });
  if (!coverage.ok) {
    if (coverage.outcome === 'unavailable') {
      await interrupt();
      return finish({ outcome: 'unavailable', attempt });
    }
    const cause: ArchivePruneParkCause =
      coverage.outcome === 'missing' ? 'object-missing' : 'object-mismatch';
    await end((tx) =>
      tx.query(
        'UPDATE doc_log_state SET prune_parked = ? WHERE doc_id = ? AND epoch = ? AND prune_parked IS NULL',
        [cause, docId, epoch],
      ),
    );
    checked = { heads: coverage.heads };
    return finish({ outcome: 'parked', attempt, cause }, coverage.detail);
  }
  checked = { heads: coverage.heads, verifiedThrough: coverage.verifiedThrough };
  await options.onStep?.('verified', attempt);
  if (attempt.mode === 'dry-run') {
    await db.transaction((tx) => finishAttempt(tx, 'prune', docId, epoch), { mode: 'immediate' });
    return finish({ outcome: 'verified', attempt });
  }
  const pruned = await db.transaction(
    (tx) => commitArchivePrune(tx, leaseKey, fenceToken, attempt),
    {
      mode: 'immediate',
    },
  );
  if (!pruned.ok) return finish({ outcome: 'refused', attempt, reason: pruned.reason });
  await options.onStep?.('truncated', attempt);
  return finish({
    outcome: 'truncated',
    attempt,
    rows: pruned.rows,
    bytes: pruned.bytes,
    keyframes: pruned.keyframes,
  });
}

interface CheckedCoverage {
  readonly heads: number;
  readonly verifiedThrough?: number;
}

function reportPrune(
  run: ArchivePruneRun,
  attempt: ArchivePruneAttempt,
  durationMs: number,
  detail: string | undefined,
  checked: CheckedCoverage | undefined,
): void {
  const fields = {
    event: ARCHIVE_PRUNE_EVENT,
    outcome: run.outcome,
    docId: attempt.docId,
    epoch: attempt.epoch,
    mode: attempt.mode,
    from: attempt.truncatedThrough + 1,
    through: attempt.cut,
    starts: attempt.starts,
    ...('cause' in run ? { cause: run.cause } : {}),
    ...('reason' in run ? { reason: run.reason } : {}),
    ...(detail === undefined ? {} : { detail }),
    ...checked,
    rows: run.outcome === 'truncated' ? run.rows : 0,
    bytes: run.outcome === 'truncated' ? run.bytes : 0,
    keyframes: run.outcome === 'truncated' ? run.keyframes : 0,
    durationMs,
  };
  if (run.outcome === 'truncated') log.info(fields, 'document log truncated');
  else if (run.outcome === 'verified') log.info(fields, 'document prune verified as a dry run');
  else if (run.outcome === 'unavailable' || run.outcome === 'refused') {
    log.warn(fields, 'document prune did not truncate');
  } else log.error(fields, 'document prune was refused and parked');
}
