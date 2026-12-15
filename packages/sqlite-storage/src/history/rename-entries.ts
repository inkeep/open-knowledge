import type { BrainTransaction } from '../db/contract.ts';
import { EMPTY_LOG_HEAD } from '../doclog/log-state.ts';
import { type RecordedWrite, recordedWriteOf } from './timeline-grouping.ts';

export interface DocumentRenameRow {
  readonly insertionRow: string;
  readonly eventId: string;
  readonly from: string;
  readonly to: string;
  readonly written: RecordedWrite | null;
  readonly summary: string | null;
  readonly timestamp: number;
  readonly atSeq: number;
}

interface StoredRename {
  readonly insertion_row: string;
  readonly event_id: string;
  readonly from_name: string;
  readonly to_name: string;
  readonly principal_id: string | null;
  readonly actor_client_id: string | null;
  readonly actor_connection_type: string | null;
  readonly actor_session_id: string | null;
  readonly actor_session_name: string | null;
  readonly summary: string | null;
  readonly actor_timestamp: number;
  readonly doc_log_seq: number | null;
}

const RENAMES = `SELECT CAST(rowid AS TEXT) AS insertion_row, event_id, from_name, to_name, summary, actor_timestamp,
       doc_log_seq, principal_id, actor_client_id, actor_connection_type, actor_session_id,
       actor_session_name
  FROM catalog_events
 WHERE doc_id = $1 AND op = 'rename'
   AND from_name IS NOT NULL AND to_name IS NOT NULL AND from_name <> to_name`;

function logSeqAt(tx: BrainTransaction, docId: string, epoch: string, at: number): number {
  const [row] = tx.query<{ seq: number; actor_timestamp: number }>(
    `SELECT seq, actor_timestamp FROM doc_updates
      WHERE doc_id = $1 AND epoch = $2 AND actor_timestamp <= $3
      ORDER BY seq DESC LIMIT 1`,
    [docId, epoch, at],
  ).rows;
  if (row !== undefined) return Number(row.seq);
  const [cut] = tx.query<{ truncated_through: number }>(
    `SELECT truncated_through FROM doc_log_state
      WHERE doc_id = $1 AND epoch = $2 AND truncated_actor_timestamp <= $3`,
    [docId, epoch, at],
  ).rows;
  return cut === undefined ? EMPTY_LOG_HEAD : Number(cut.truncated_through);
}

function renameRow(
  tx: BrainTransaction,
  docId: string,
  epoch: string,
  row: StoredRename,
): DocumentRenameRow {
  const timestamp = Number(row.actor_timestamp);
  return {
    insertionRow: row.insertion_row,
    eventId: row.event_id,
    from: row.from_name,
    to: row.to_name,
    written: recordedWriteOf({
      principalId: row.principal_id,
      actorClientId: row.actor_client_id,
      actorConnectionType: row.actor_connection_type,
      actorSessionId: row.actor_session_id,
      actorSessionName: row.actor_session_name,
    }),
    summary: row.summary,
    timestamp,
    atSeq:
      row.doc_log_seq === null ? logSeqAt(tx, docId, epoch, timestamp) : Number(row.doc_log_seq),
  };
}

export function listDocumentRenames(
  tx: BrainTransaction,
  docId: string,
  epoch: string,
): DocumentRenameRow[] {
  return tx
    .query<StoredRename>(`${RENAMES} ORDER BY actor_timestamp DESC, rowid DESC`, [docId])
    .rows.map((row) => renameRow(tx, docId, epoch, row))
    .sort((a, b) => b.atSeq - a.atSeq);
}

export function readDocumentRename(
  tx: BrainTransaction,
  eventId: string,
  docId: string,
  epoch: string,
): DocumentRenameRow | undefined {
  const [row] = tx.query<StoredRename>(`${RENAMES} AND event_id = $2`, [docId, eventId]).rows;
  return row === undefined ? undefined : renameRow(tx, docId, epoch, row);
}
