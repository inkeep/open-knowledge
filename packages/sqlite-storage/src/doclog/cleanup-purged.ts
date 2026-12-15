import type { BrainTransaction } from '../db/contract.ts';

export const UNPICKED_TOMBSTONE_SQL = `d.deleted_at IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM doc_cleanup job WHERE job.doc_id = d.doc_id)`;

function eraseDueAtSql(alias: string): string {
  return `COALESCE(${alias}.restorable_until, ${alias}.deleted_at)`;
}

export const TOMBSTONE_DUE_AT_SQL = eraseDueAtSql('d');

export const FOLDER_DUE_AT_SQL = eraseDueAtSql('f');

export const ASSET_DUE_AT_SQL = eraseDueAtSql('a');

export const FINISHED_UPLOAD_SQL = `state IN ('complete', 'discarded') AND abort_after IS NULL`;

export const CHILDLESS_DELETED_FOLDER_SQL = `f.deleted_at IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM folders WHERE parent_folder_id = f.folder_id)
  AND NOT EXISTS (SELECT 1 FROM docs WHERE parent_folder_id = f.folder_id)
  AND NOT EXISTS (SELECT 1 FROM assets WHERE parent_folder_id = f.folder_id)
  AND NOT EXISTS (SELECT 1 FROM symlinks WHERE parent_folder_id = f.folder_id AND deleted_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM uploads WHERE parent_folder_id = f.folder_id AND NOT (${FINISHED_UPLOAD_SQL}))`;

export function eraseFinishedUploads(
  tx: BrainTransaction,
  column: 'parent_folder_id' | 'asset_id',
  ids: readonly string[],
): void {
  if (ids.length === 0) return;
  tx.wrote('upload');
  const finished = `${column} IN (SELECT value FROM json_each($1)) AND ${FINISHED_UPLOAD_SQL}`;
  const json = JSON.stringify(ids);
  tx.query(
    `DELETE FROM upload_parts WHERE upload_id IN (SELECT upload_id FROM uploads WHERE ${finished})`,
    [json],
  );
  tx.query(`DELETE FROM uploads WHERE ${finished}`, [json]);
}

export function eraseDueAt(row: {
  readonly deletedAt: number;
  readonly restorableUntil: number | null;
}): number {
  return row.restorableUntil ?? row.deletedAt;
}

export const DUE_TOMBSTONE_SQL = `${UNPICKED_TOMBSTONE_SQL} AND ${TOMBSTONE_DUE_AT_SQL} <= ?`;

export function dueTombstoneParams(now: number): readonly [number] {
  return [now];
}

export function lowerEraseSchedule(
  conn: BrainTransaction,
  brainId: string,
  row: { readonly deletedAt: number; readonly restorableUntil: number | null },
): void {
  conn.query(
    `UPDATE doc_cleanup_schedule SET due_at = $1
      WHERE brain_id = $2 AND (due_at IS NULL OR due_at > $1)`,
    [eraseDueAt(row), brainId],
  );
}
