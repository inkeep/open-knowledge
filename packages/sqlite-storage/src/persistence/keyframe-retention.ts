import type { DocId } from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb, BrainTransaction } from '../db/contract.ts';
import { historyWindow, KEYFRAME_BLOCK_SEQS } from '../doclog/history-window.ts';

const KEEP_NEWEST_KEYFRAMES = 2;
const MAX_BATCH_KEYFRAMES = 16;
const MAX_BATCH_KEYFRAME_BYTES = 8 * 1024 * 1024;
const TRUNCATED_THROUGH =
  'SELECT COALESCE(MAX(truncated_through), 0) FROM doc_log_state WHERE doc_id = $1 AND epoch = $2';

const DELETE_KEYFRAME_BATCH = `DELETE FROM doc_keyframes
 WHERE doc_id = $1 AND epoch = $2 AND upto_seq IN (
   SELECT upto_seq FROM (
     SELECT candidate.upto_seq,
            row_number() OVER (ORDER BY candidate.upto_seq) AS position,
            sum(candidate.total_bytes) OVER (ORDER BY candidate.upto_seq) AS through_bytes
       FROM (
         SELECT k.upto_seq, k.total_bytes FROM doc_keyframes k
          WHERE k.doc_id = $1 AND k.epoch = $2
            AND k.upto_seq < (
                SELECT newer.upto_seq FROM doc_keyframes newer
                 WHERE newer.doc_id = k.doc_id AND newer.epoch = k.epoch
                 ORDER BY newer.upto_seq DESC
                 LIMIT 1 OFFSET ${KEEP_NEWEST_KEYFRAMES - 1})
            AND EXISTS (
                SELECT 1 FROM doc_keyframes earlier
                 WHERE earlier.doc_id = k.doc_id AND earlier.epoch = k.epoch
                   AND earlier.upto_seq >= k.upto_seq / ${KEYFRAME_BLOCK_SEQS} * ${KEYFRAME_BLOCK_SEQS}
                   AND earlier.upto_seq < k.upto_seq)
            AND k.upto_seq <> (${TRUNCATED_THROUGH})
            AND NOT EXISTS (
                SELECT 1 FROM doc_prune_attempts cutting
                  JOIN doc_log_state lineage
                    ON lineage.doc_id = cutting.doc_id AND lineage.epoch = cutting.epoch
                 WHERE cutting.doc_id = k.doc_id AND cutting.epoch = k.epoch
                   AND cutting.through_seq = k.upto_seq AND lineage.block_cause IS NULL)
            AND NOT (
                k.log_bytes >= $4
                AND NOT EXISTS (
                    SELECT 1 FROM doc_keyframes block
                     WHERE block.doc_id = k.doc_id AND block.epoch = k.epoch
                       AND CAST(block.log_bytes / $3 AS INTEGER) = CAST(k.log_bytes / $3 AS INTEGER)
                       AND block.upto_seq < k.upto_seq))
          ORDER BY k.upto_seq
          LIMIT ${MAX_BATCH_KEYFRAMES}
       ) candidate
   )
    WHERE position = 1 OR through_bytes <= ${MAX_BATCH_KEYFRAME_BYTES}
 )
 RETURNING total_bytes`;

const DELETE_ORPHAN_KEYFRAME_CHUNKS = `DELETE FROM doc_keyframe_chunks
 WHERE doc_id = $1 AND epoch = $2
   AND NOT EXISTS (
     SELECT 1 FROM doc_keyframes parent
      WHERE parent.doc_id = doc_keyframe_chunks.doc_id
        AND parent.epoch = doc_keyframe_chunks.epoch
        AND parent.upto_seq = doc_keyframe_chunks.upto_seq)`;

export interface KeyframeSegment {
  readonly docId: DocId;
  readonly epoch: string;
}

export interface KeyframePruneResult {
  readonly deletedKeyframes: number;
  readonly deletedBytes: number;
}

function readBlockWindow(
  tx: BrainTransaction,
  segment: KeyframeSegment,
): { readonly blockBytes: number; readonly windowStart: number } {
  const row = tx.query<{ state_bytes: number | null; log_bytes: number | null }>(
    `SELECT (SELECT total_bytes FROM doc_keyframes WHERE doc_id = $1 AND epoch = $2
              ORDER BY upto_seq DESC LIMIT 1) AS state_bytes,
            (SELECT log_bytes FROM doc_log_state WHERE doc_id = $1 AND epoch = $2) AS log_bytes`,
    [segment.docId, segment.epoch],
  ).rows[0];
  const window = historyWindow(Number(row?.state_bytes ?? 0));
  return {
    blockBytes: window.blockBytes,
    windowStart: Number(row?.log_bytes ?? 0) - (2 * window.tailBytes + window.blockBytes),
  };
}

export function pruneKeyframeBatch(
  db: Pick<BrainDb, 'transaction'>,
  segment: KeyframeSegment,
): Promise<KeyframePruneResult> {
  return db.transaction((tx) => {
    const params = [segment.docId, segment.epoch];
    const block = readBlockWindow(tx, segment);
    const deleted = tx.query<{ total_bytes: number }>(DELETE_KEYFRAME_BATCH, [
      ...params,
      block.blockBytes,
      block.windowStart,
    ]).rows;
    if (deleted.length > 0) tx.query(DELETE_ORPHAN_KEYFRAME_CHUNKS, params);
    return {
      deletedKeyframes: deleted.length,
      deletedBytes: deleted.reduce((sum, row) => sum + Number(row.total_bytes), 0),
    };
  });
}
