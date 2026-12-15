import { type DocId, parseDocId } from '@inkeep/openknowledge-server/storage-core';
import type { BrainTransaction } from '../db/contract.ts';

export const EMPTY_LOG_HEAD = 0;

export function storedLogHeadSql(docIdExpression: string, epochExpression: string): string {
  return `(SELECT head_seq FROM doc_log_state WHERE doc_id = ${docIdExpression} AND epoch = ${epochExpression})`;
}

export function readLogHead(tx: BrainTransaction, doc: DocId, epoch: string): number {
  const row = tx.query<{ head_seq: number }>(
    'SELECT head_seq FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
    [doc, epoch],
  ).rows[0];
  return row === undefined ? EMPTY_LOG_HEAD : Number(row.head_seq);
}

export interface DocumentLogHead {
  readonly docId: DocId;
  readonly epoch: string;
  readonly headSeq: number;
}

export function readLiveDocumentLogHeads(tx: BrainTransaction): DocumentLogHead[] {
  return tx
    .query<{ doc_id: string; epoch: string; head_seq: number }>(
      `SELECT d.doc_id AS doc_id, d.current_epoch AS epoch, s.head_seq AS head_seq
         FROM docs d JOIN doc_log_state s ON s.doc_id = d.doc_id AND s.epoch = d.current_epoch
        WHERE d.deleted_at IS NULL ORDER BY d.doc_id`,
    )
    .rows.map((row) => ({
      docId: parseDocId(row.doc_id),
      epoch: row.epoch,
      headSeq: Number(row.head_seq),
    }));
}

export interface LoggedRow {
  readonly bytes: number;
  readonly at: number;
}

export interface AppendedLogRows {
  readonly count: number;
  readonly bytes: number;
  readonly oldestAt: number;
  readonly newestAt: number;
}

export function appendedLogRows(rows: readonly LoggedRow[]): AppendedLogRows {
  const times = rows.map((row) => row.at);
  return {
    count: rows.length,
    bytes: rows.reduce((sum, row) => sum + row.bytes, 0),
    oldestAt: Math.min(...times),
    newestAt: Math.max(...times),
  };
}

const ADD_ROWS = `live_bytes = live_bytes + excluded.live_bytes,
  log_bytes = log_bytes + excluded.log_bytes,
  pending_bytes = pending_bytes + excluded.pending_bytes,
  pending_since = MIN(COALESCE(pending_since, excluded.pending_since), excluded.pending_since),
  last_edit_at = MAX(COALESCE(last_edit_at, excluded.last_edit_at), excluded.last_edit_at)`;

const INSERT_STATE =
  'INSERT INTO doc_log_state (doc_id, epoch, head_seq, live_bytes, log_bytes, pending_bytes, pending_since, last_edit_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';

export function allocateLogSeqs(
  tx: BrainTransaction,
  doc: DocId,
  epoch: string,
  rows: AppendedLogRows,
): number {
  tx.wrote('document-log');
  const row = tx.query<{ head_seq: number }>(
    `${INSERT_STATE} ON CONFLICT (doc_id, epoch) DO UPDATE SET head_seq = head_seq + excluded.head_seq, ${ADD_ROWS} RETURNING head_seq`,
    [doc, epoch, rows.count, rows.bytes, rows.bytes, rows.bytes, rows.oldestAt, rows.newestAt],
  ).rows[0];
  if (row === undefined) throw new Error('doc_log_state upsert returned no head');
  return Number(row.head_seq) - rows.count + 1;
}

export function recordHeldLogRow(
  tx: BrainTransaction,
  doc: DocId,
  epoch: string,
  seq: number,
  bytes: number,
): void {
  tx.wrote('document-log');
  tx.query(
    `INSERT INTO doc_log_state (doc_id, epoch, head_seq, live_bytes, log_bytes) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (doc_id, epoch) DO UPDATE SET head_seq = MAX(head_seq, excluded.head_seq),
       live_bytes = live_bytes + excluded.live_bytes, log_bytes = log_bytes + excluded.log_bytes`,
    [doc, epoch, seq, bytes, bytes],
  );
}

export type IntegrityBlockCause = 'gap' | 'verify-failed' | 'archive-conflict';

export type TimedBlockCause = 'too-large' | 'repeated-errors';

export type LogBlockCause = IntegrityBlockCause | TimedBlockCause;

export const HOLD_RETRY_MS = 24 * 60 * 60 * 1000;

const MAX_HOLD_DOUBLINGS = 16;

export function heldRetryAt(at: number, repeats: number): number {
  return at + HOLD_RETRY_MS * 2 ** Math.min(repeats, MAX_HOLD_DOUBLINGS);
}

const TIMED_BLOCKS = `'too-large', 'repeated-errors'`;

export function readLogBlock(
  tx: BrainTransaction,
  doc: DocId,
  epoch: string,
): LogBlockCause | null {
  const row = tx.query<{ block_cause: LogBlockCause | null }>(
    'SELECT block_cause FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
    [doc, epoch],
  ).rows[0];
  return row?.block_cause ?? null;
}

export function blockLog(
  tx: BrainTransaction,
  doc: DocId,
  epoch: string,
  cause: IntegrityBlockCause,
): void {
  tx.query(
    'UPDATE doc_log_state SET block_cause = ? WHERE doc_id = ? AND epoch = ? AND block_cause IS NULL',
    [cause, doc, epoch],
  );
}

export function holdLog(
  tx: BrainTransaction,
  doc: DocId,
  epoch: string,
  cause: TimedBlockCause,
  at: number,
): void {
  tx.query(
    `UPDATE doc_log_state SET block_cause = ?,
       block_retry_at = ? + ? * (1 << MIN(block_repeats, ${MAX_HOLD_DOUBLINGS})),
       block_repeats = block_repeats + 1
     WHERE doc_id = ? AND epoch = ? AND block_cause IS NULL`,
    [cause, at, HOLD_RETRY_MS, doc, epoch],
  );
}

export function parkPruneUntilRetry(
  tx: BrainTransaction,
  doc: DocId,
  epoch: string,
  at: number,
): void {
  tx.query(
    `UPDATE doc_log_state SET prune_parked = 'repeated-errors',
       park_retry_at = ? + ? * (1 << MIN(park_repeats, ${MAX_HOLD_DOUBLINGS})),
       park_repeats = park_repeats + 1
     WHERE doc_id = ? AND epoch = ? AND prune_parked IS NULL`,
    [at, HOLD_RETRY_MS, doc, epoch],
  );
}

export const NEXT_HOLD_WAKE_SQL = `SELECT MIN(wake) AS wake FROM (
    SELECT MIN(block_retry_at) AS wake FROM doc_log_state
     WHERE block_cause IN (${TIMED_BLOCKS}) AND block_retry_at IS NOT NULL
    UNION ALL
    SELECT MIN(park_retry_at) FROM doc_log_state
     WHERE prune_parked = 'repeated-errors' AND park_retry_at IS NOT NULL)`;

export function readNextHoldWake(tx: BrainTransaction): number | null {
  const wake = tx.query<{ wake: number | null }>(NEXT_HOLD_WAKE_SQL).rows[0]?.wake;
  return wake === null || wake === undefined ? null : Number(wake);
}

export function wakeDueHolds(tx: BrainTransaction, at: number): void {
  for (const table of ['doc_seal_attempts', 'doc_prune_attempts']) {
    tx.query(
      `UPDATE ${table} SET unfinished_starts = 0
        WHERE unfinished_starts > 0 AND EXISTS (SELECT 1 FROM doc_log_state s
          WHERE s.doc_id = ${table}.doc_id AND s.epoch = ${table}.epoch
            AND s.block_cause = 'too-large' AND s.block_retry_at <= ?)`,
      [at],
    );
  }
  tx.query(
    `UPDATE doc_log_state SET block_cause = NULL
      WHERE block_cause IN (${TIMED_BLOCKS}) AND block_retry_at <= ?`,
    [at],
  );
  tx.query(
    `UPDATE doc_log_state SET prune_parked = NULL
      WHERE prune_parked = 'repeated-errors' AND park_retry_at <= ?`,
    [at],
  );
}

export function findLogGap(tx: BrainTransaction, doc: DocId, epoch: string): number | null {
  const state = tx.query<{ head_seq: number; truncated_through: number; live_rows: number }>(
    `SELECT s.head_seq AS head_seq, s.truncated_through AS truncated_through,
            (SELECT COUNT(*) FROM doc_updates u
              WHERE u.doc_id = s.doc_id AND u.epoch = s.epoch AND u.seq > s.truncated_through) AS live_rows
       FROM doc_log_state s WHERE s.doc_id = ? AND s.epoch = ?`,
    [doc, epoch],
  ).rows[0];
  if (state === undefined) return null;
  const from = Number(state.truncated_through);
  const liveRows = Number(state.live_rows);
  if (liveRows === Number(state.head_seq) - from) return null;
  const hole = tx.query<{ missing: number }>(
    `SELECT prev + 1 AS missing FROM (
       SELECT seq, LAG(seq, 1, ?) OVER (ORDER BY seq) AS prev FROM doc_updates
        WHERE doc_id = ? AND epoch = ? AND seq > ?)
      WHERE seq > prev + 1 ORDER BY seq LIMIT 1`,
    [from, doc, epoch, from],
  ).rows[0];
  return hole === undefined ? from + liveRows + 1 : Number(hole.missing);
}
