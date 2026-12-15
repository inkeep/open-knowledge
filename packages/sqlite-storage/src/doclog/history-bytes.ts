import type { BrainTransaction } from '../db/contract.ts';

export const HISTORY_BYTES_FIELDS = [
  'live_history_bytes',
  'sealed_live_history_bytes',
  'deleted_history_bytes',
  'archived_history_bytes',
  'archive_object_rows',
  'archive_receipt_bytes',
] as const;

export type HistoryBytesField = (typeof HISTORY_BYTES_FIELDS)[number];

type LineageHistoryBytes = Readonly<Record<'live_history_bytes' | 'deleted_history_bytes', number>>;

const LINEAGE_HISTORY_BYTES_SQL = `SELECT
    COALESCE(SUM(CASE WHEN d.deleted_at IS NULL THEN s.live_bytes END), 0) AS live_history_bytes,
    COALESCE(SUM(CASE WHEN d.deleted_at IS NOT NULL THEN s.live_bytes END), 0) AS deleted_history_bytes
  FROM doc_log_state s JOIN docs d ON d.doc_id = s.doc_id AND d.current_epoch = s.epoch`;

export const HISTORY_BYTES_SQL = `SELECT ${HISTORY_BYTES_FIELDS.join(', ')} FROM
  (${LINEAGE_HISTORY_BYTES_SQL}),
  (SELECT COALESCE(SUM(u.total_bytes), 0) AS sealed_live_history_bytes
     FROM doc_updates u
     JOIN doc_log_state s ON s.doc_id = u.doc_id AND s.epoch = u.epoch
     JOIN docs d ON d.doc_id = s.doc_id AND d.current_epoch = s.epoch AND d.deleted_at IS NULL
    WHERE u.seq > s.truncated_through AND u.seq <= s.archived_through),
  (SELECT COALESCE(SUM(uncompressed_bytes), 0) AS archived_history_bytes,
          COUNT(*) AS archive_object_rows,
          COALESCE(SUM(length(doc_id) + length(epoch) + length(archive_timeline)
            + length(object_key) + length(kind) + COALESCE(length(payload_type), 0)
            + length(sha256) + length(content_sha256)), 0) AS archive_receipt_bytes
     FROM doc_archive_objects WHERE committed_at IS NOT NULL)`;

export function readLineageHistoryBytes(tx: BrainTransaction): LineageHistoryBytes {
  const row = tx.query<LineageHistoryBytes>(LINEAGE_HISTORY_BYTES_SQL).rows[0];
  return {
    live_history_bytes: Number(row?.live_history_bytes ?? 0),
    deleted_history_bytes: Number(row?.deleted_history_bytes ?? 0),
  };
}
