import { parseBrainSkillBundleDoc } from '@inkeep/openknowledge-core';
import { isSystemDoc } from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from './db/contract.ts';
import { docFileSuffix } from './registry/catalog/names.ts';

export function textDocumentCounts(path: string): boolean {
  return !isSystemDoc(path) && parseBrainSkillBundleDoc(path)?.kind !== 'skill';
}

export function documentStorageCounts(path: string): boolean {
  return docFileSuffix(path) !== '' || textDocumentCounts(path);
}

export const LIVE_FOLDER_PATHS = `folder_paths(folder_id, path) AS (
    SELECT folder_id, name FROM folders
      WHERE brain_id = $1 AND parent_folder_id IS NULL AND deleted_at IS NULL
    UNION ALL
    SELECT f.folder_id, p.path || '/' || f.name
      FROM folders f JOIN folder_paths p ON f.parent_folder_id = p.folder_id
      WHERE f.brain_id = $1 AND f.deleted_at IS NULL
  )`;

const COUNTED_BREAKDOWN_SQL = `WITH doc_storage(trashed, bytes, history_bytes) AS (
    SELECT d.deleted_at IS NOT NULL,
      COALESCE(h.total_bytes, 0),
      COALESCE(s.live_bytes, 0) + COALESCE(
        (SELECT SUM(k.total_bytes) FROM doc_keyframes k
          WHERE k.doc_id = d.doc_id AND k.epoch = d.current_epoch), 0)
      FROM docs d
      LEFT JOIN doc_md_heads h ON h.doc_id = d.doc_id
      LEFT JOIN doc_log_state s ON s.doc_id = d.doc_id AND s.epoch = d.current_epoch
      WHERE d.brain_id = $1
  )
  SELECT
    COALESCE(SUM(CASE WHEN NOT trashed THEN history_bytes END), 0) AS history_bytes,
    COALESCE(SUM(CASE WHEN trashed THEN bytes + history_bytes END), 0) AS trash_bytes
  FROM doc_storage`;

interface BreakdownRow {
  readonly history_bytes: number;
  readonly trash_bytes: number;
}

export interface BrainCountedBreakdown {
  readonly historyBytes: number;
  readonly trashBytes: number;
}

export function readCountedBreakdown(tx: BrainTransaction, brainId: string): BrainCountedBreakdown {
  const [row] = tx.query<BreakdownRow>(COUNTED_BREAKDOWN_SQL, [brainId]).rows;
  return {
    historyBytes: Number(row.history_bytes),
    trashBytes: Number(row.trash_bytes),
  };
}
