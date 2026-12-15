import { type DocId, parseDocId } from '@inkeep/openknowledge-server/storage-core';
import type { BrainTransaction } from '../db/contract.ts';
import { jsonArrayBatches } from '../db/json-batches.ts';

export interface LogPending {
  readonly bytes: number;
  readonly since: number;
  readonly lastEditAt: number;
}

interface PendingColumns {
  readonly pending_bytes: number;
  readonly pending_since: number | null;
  readonly last_edit_at: number | null;
}

function pendingOf(row: PendingColumns): LogPending | null {
  if (row.pending_since === null || row.last_edit_at === null) return null;
  return {
    bytes: Number(row.pending_bytes),
    since: Number(row.pending_since),
    lastEditAt: Number(row.last_edit_at),
  };
}

export function readLogPending(tx: BrainTransaction, doc: DocId, epoch: string): LogPending | null {
  const row = tx.query<PendingColumns>(
    'SELECT pending_bytes, pending_since, last_edit_at FROM doc_log_state WHERE doc_id = ? AND epoch = ?',
    [doc, epoch],
  ).rows[0];
  return row === undefined ? null : pendingOf(row);
}

export function recomputeLogPending(tx: BrainTransaction, doc: DocId, epoch: string): void {
  tx.query(
    `UPDATE doc_log_state SET (pending_bytes, pending_since, last_edit_at) = (
       SELECT COALESCE(SUM(u.total_bytes), 0), MIN(u.actor_timestamp), MAX(u.actor_timestamp)
         FROM doc_updates u
        WHERE u.doc_id = doc_log_state.doc_id AND u.epoch = doc_log_state.epoch
          AND u.seq > doc_log_state.archived_through)
     WHERE doc_id = ? AND epoch = ?`,
    [doc, epoch],
  );
}

export interface PreparedLogPending {
  readonly docId: string;
  readonly epoch: string;
  readonly bytes: number;
  readonly since: number | null;
  readonly lastEditAt: number | null;
}

export function readLogPendingInRange(
  tx: BrainTransaction,
  range: { readonly after: string; readonly through: string },
): PreparedLogPending[] {
  return tx
    .query<{
      doc_id: string;
      epoch: string;
      bytes: number;
      since: number | null;
      last_edit_at: number | null;
    }>(
      `SELECT s.doc_id AS doc_id, s.epoch AS epoch, COALESCE(SUM(u.total_bytes), 0) AS bytes,
              MIN(u.actor_timestamp) AS since, MAX(u.actor_timestamp) AS last_edit_at
         FROM docs d
         JOIN doc_log_state s ON s.doc_id = d.doc_id AND s.epoch = d.current_epoch
         LEFT JOIN doc_updates u ON u.doc_id = s.doc_id AND u.epoch = s.epoch
          AND u.seq > s.archived_through
        WHERE d.deleted_at IS NULL AND d.doc_id > ? AND d.doc_id <= ?
        GROUP BY s.doc_id, s.epoch`,
      [range.after, range.through],
    )
    .rows.map((row) => ({
      docId: row.doc_id,
      epoch: row.epoch,
      bytes: Number(row.bytes),
      since: row.since === null ? null : Number(row.since),
      lastEditAt: row.last_edit_at === null ? null : Number(row.last_edit_at),
    }));
}

export function applyLogPending(
  tx: BrainTransaction,
  pending: readonly PreparedLogPending[],
): void {
  for (const batch of jsonArrayBatches(
    pending.map((entry) => [entry.docId, entry.epoch, entry.bytes, entry.since, entry.lastEditAt]),
  ))
    tx.query(
      `UPDATE doc_log_state
          SET pending_bytes = j.value ->> 2, pending_since = j.value ->> 3, last_edit_at = j.value ->> 4
         FROM json_each(?) j
        WHERE doc_log_state.doc_id = j.value ->> 0 AND doc_log_state.epoch = j.value ->> 1`,
      [batch],
    );
}

export function suspendLogPending(tx: BrainTransaction, doc: DocId): void {
  tx.query(
    'UPDATE doc_log_state SET pending_bytes = 0, pending_since = NULL, last_edit_at = NULL WHERE doc_id = ?',
    [doc],
  );
}

export interface DueLog {
  readonly docId: DocId;
  readonly epoch: string;
}

export function readDueLogs(tx: BrainTransaction, now: number, limit: number): DueLog[] {
  return tx
    .query<{ doc_id: string; epoch: string }>(
      `SELECT s.doc_id, s.epoch
         FROM doc_log_state s
        WHERE s.seal_due_at <= $1
        ORDER BY s.seal_failures > 0, MAX(s.pending_since, COALESCE(s.seal_retry_at, 0)), s.doc_id
        LIMIT $2`,
      [now, limit],
    )
    .rows.map((row) => ({ docId: parseDocId(row.doc_id), epoch: row.epoch }));
}
