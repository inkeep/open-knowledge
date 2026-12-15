import type { BrainTransaction } from '../db/contract.ts';
import {
  DEFAULT_HISTORY_WINDOW,
  type HistoryWindowSettings,
  historyWindow,
} from './history-window.ts';

interface CutState {
  readonly head_seq: number;
  readonly archived_through: number;
  readonly truncated_through: number;
  readonly log_bytes: number;
  readonly live_bytes: number;
}

export function readReplayBound(tx: BrainTransaction, docId: string, epoch: string): number | null {
  const bound = tx.query<{ bound: number | null }>(
    'SELECT MIN(through_seq) AS bound FROM search_jobs WHERE doc_id = ? AND epoch = ?',
    [docId, epoch],
  ).rows[0]?.bound;
  return bound === null || bound === undefined ? null : Number(bound);
}

export function readHistoryWindow(
  tx: BrainTransaction,
  docId: string,
  epoch: string,
  settings: HistoryWindowSettings = DEFAULT_HISTORY_WINDOW,
) {
  const newest = tx.query<{ total_bytes: number }>(
    'SELECT total_bytes FROM doc_keyframes WHERE doc_id = ? AND epoch = ? ORDER BY upto_seq DESC LIMIT 1',
    [docId, epoch],
  ).rows[0];
  return historyWindow(Number(newest?.total_bytes ?? 0), settings);
}

export type CutChoice =
  | { readonly found: true; readonly cut: number }
  | { readonly found: false; readonly reason: 'nothing-prunable' | 'waiting-for-keyframe' };

export function chooseCut(
  tx: BrainTransaction,
  docId: string,
  epoch: string,
  state: CutState,
  options: { readonly overBudget: boolean; readonly window: HistoryWindowSettings },
): CutChoice {
  const window = readHistoryWindow(tx, docId, epoch, options.window);
  const liveBytes = Number(state.live_bytes);
  const headSeq = Number(state.head_seq);
  const truncated = Number(state.truncated_through);
  if (
    !options.overBudget &&
    liveBytes <= window.tailBytes + window.blockBytes &&
    headSeq - truncated <= window.tailRows + window.blockRows
  ) {
    return { found: false, reason: 'nothing-prunable' };
  }
  const head = Number(state.log_bytes);
  const base = head - liveBytes;
  const archived = Number(state.archived_through);
  const bound = readReplayBound(tx, docId, epoch);
  const candidates = tx.query<{ upto_seq: number; log_bytes: number }>(
    `SELECT upto_seq, log_bytes FROM doc_keyframes
      WHERE doc_id = ? AND epoch = ? AND upto_seq > ? AND upto_seq <= ?
        AND (? OR ? - log_bytes >= ? OR ? - upto_seq >= ?)
      ORDER BY upto_seq`,
    [
      docId,
      epoch,
      truncated,
      Math.min(archived, bound ?? archived),
      options.overBudget ? 1 : 0,
      head,
      window.tailBytes,
      headSeq,
      window.tailRows,
    ],
  ).rows;
  const oldest = candidates[0];
  if (oldest === undefined) return { found: false, reason: 'waiting-for-keyframe' };
  const withinBlock = candidates.filter(
    (candidate) =>
      Number(candidate.log_bytes) - base <= window.blockBytes &&
      Number(candidate.upto_seq) - truncated <= window.blockRows,
  );
  const chosen = withinBlock.at(-1) ?? oldest;
  return { found: true, cut: Number(chosen.upto_seq) };
}

const EARLIEST_ALARM_MS = 1;

const LIVE_LINEAGE =
  'JOIN docs d ON d.doc_id = s.doc_id AND d.current_epoch = s.epoch AND d.deleted_at IS NULL';

export function replanPruneDue(tx: BrainTransaction, docId: string, epoch: string): void {
  const state = tx.query<{
    brain_id: string;
    head_seq: number;
    archived_through: number;
    truncated_through: number;
    log_bytes: number;
    live_bytes: number;
    prune_retry_at: number | null;
  }>(
    `SELECT d.brain_id, s.head_seq, s.archived_through, s.truncated_through, s.log_bytes, s.live_bytes,
            s.prune_retry_at
       FROM doc_log_state s ${LIVE_LINEAGE}
      WHERE s.doc_id = ? AND s.epoch = ? AND s.block_cause IS NULL AND s.prune_parked IS NULL`,
    [docId, epoch],
  ).rows[0];
  if (state === undefined) return;
  const overBudget =
    tx.query<{ reported_at: number | null }>(
      'SELECT reported_at FROM archive_prune_state WHERE brain_id = ?',
      [state.brain_id],
    ).rows[0]?.reported_at != null;
  if (!chooseCut(tx, docId, epoch, state, { overBudget, window: DEFAULT_HISTORY_WINDOW }).found) {
    return;
  }
  const dueAt = Math.max(EARLIEST_ALARM_MS, Number(state.prune_retry_at ?? 0));
  tx.query(
    `INSERT INTO archive_prune_state (brain_id, due_at, reported_at) VALUES (?, ?, NULL)
     ON CONFLICT (brain_id) DO UPDATE SET due_at = MIN(COALESCE(due_at, excluded.due_at), excluded.due_at)`,
    [state.brain_id, dueAt],
  );
}
