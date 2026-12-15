import type { BrainTransaction } from '../db/contract.ts';
import {
  CHILDLESS_DELETED_FOLDER_SQL,
  eraseFinishedUploads,
  FOLDER_DUE_AT_SQL,
} from './cleanup-purged.ts';
import type { ErasedItemRecorder } from './erased-items.ts';

const FOLDERS_PER_PASS = 200;

function eraseFolder(tx: BrainTransaction, folderId: string): void {
  tx.query(
    'DELETE FROM catalog_events WHERE folder_id = ? AND doc_id IS NULL AND asset_id IS NULL',
    [folderId],
  );
  tx.query('UPDATE catalog_events SET folder_id = NULL WHERE folder_id = ?', [folderId]);
  eraseFinishedUploads(tx, 'parent_folder_id', [folderId]);
  tx.query(
    `DELETE FROM catalog_events WHERE symlink_id IN (
       SELECT symlink_id FROM symlinks WHERE parent_folder_id = ? AND deleted_at IS NOT NULL)`,
    [folderId],
  );
  tx.query('DELETE FROM symlinks WHERE parent_folder_id = ? AND deleted_at IS NOT NULL', [
    folderId,
  ]);
  tx.query('DELETE FROM folders WHERE folder_id = ?', [folderId]);
}

export function dueFolderExists(tx: BrainTransaction, now: number): boolean {
  return (
    tx.query(
      `SELECT 1 FROM folders f WHERE ${CHILDLESS_DELETED_FOLDER_SQL} AND ${FOLDER_DUE_AT_SQL} <= ? LIMIT 1`,
      [now],
    ).rows.length > 0
  );
}

export function eraseDueFolders(
  tx: BrainTransaction,
  now: number,
  recorder: ErasedItemRecorder | undefined,
): number {
  let erased = 0;
  while (erased < FOLDERS_PER_PASS) {
    const due = tx.query<{ folder_id: string }>(
      `SELECT f.folder_id FROM folders f WHERE ${CHILDLESS_DELETED_FOLDER_SQL} AND ${FOLDER_DUE_AT_SQL} <= ?
        ORDER BY f.deleted_at, f.folder_id LIMIT ?`,
      [now, FOLDERS_PER_PASS - erased],
    ).rows;
    if (due.length === 0) break;
    for (const { folder_id } of due) {
      recorder?.record('folder', folder_id);
      eraseFolder(tx, folder_id);
    }
    erased += due.length;
  }
  if (erased > 0) tx.wrote('folder');
  return erased;
}
