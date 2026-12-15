import type { BrainTransaction } from '../db/contract.ts';

export const STORED_OBJECT_DELETE_DUE_AT_SQL =
  'SELECT MIN(retry_at) AS due FROM stored_object_deletes';

export type StoredKeyClaim = 'adopted' | 'held' | 'free';

export interface DueObjectDelete {
  readonly storedKey: string;
  readonly attempts: number;
  readonly createdAt: number;
}

export interface FailedObjectDelete {
  readonly attempts: number;
  readonly retryAt: number;
}

export function queueObjectDelete(
  tx: BrainTransaction,
  brainId: string,
  storedKey: string,
  byteLength: number,
  dueAt: number,
): void {
  tx.query(
    `INSERT INTO stored_object_deletes (brain_id, stored_key, byte_length, created_at, retry_at)
     VALUES ($1, $2, $3, $4, $4)
     ON CONFLICT (brain_id, stored_key) DO UPDATE SET byte_length = excluded.byte_length,
       created_at = excluded.created_at, retry_at = excluded.retry_at, attempts = 0,
       last_error = NULL`,
    [brainId, storedKey, byteLength, dueAt],
  );
}

export function queueObjectDeleteUnlessQueued(
  tx: BrainTransaction,
  brainId: string,
  storedKey: string,
  byteLength: number,
  dueAt: number,
): void {
  tx.query(
    `INSERT INTO stored_object_deletes (brain_id, stored_key, byte_length, created_at, retry_at)
     VALUES ($1, $2, $3, $4, $4)
     ON CONFLICT (brain_id, stored_key) DO UPDATE SET
       byte_length = MAX(stored_object_deletes.byte_length, excluded.byte_length)`,
    [brainId, storedKey, byteLength, dueAt],
  );
}

export function dueObjectDeleteExists(tx: BrainTransaction, now: number): boolean {
  return (
    tx.query('SELECT 1 FROM stored_object_deletes WHERE retry_at <= ? LIMIT 1', [now]).rows.length >
    0
  );
}

export function dueObjectDeletes(
  tx: BrainTransaction,
  brainId: string,
  now: number,
  limit: number,
): DueObjectDelete[] {
  return tx
    .query<{ stored_key: string; attempts: number; created_at: number }>(
      `SELECT stored_key, attempts, created_at FROM stored_object_deletes
        WHERE brain_id = $1 AND retry_at <= $2 ORDER BY retry_at, attempts, stored_key LIMIT $3`,
      [brainId, now, limit],
    )
    .rows.map((row) => ({
      storedKey: row.stored_key,
      attempts: Number(row.attempts),
      createdAt: Number(row.created_at),
    }));
}

export function storedKeyClaim(
  tx: BrainTransaction,
  brainId: string,
  storedKey: string,
): StoredKeyClaim {
  const row = tx.query<{ adopted: number; held: number }>(
    `SELECT EXISTS (SELECT 1 FROM stored_objects WHERE brain_id = $1 AND stored_key = $2) AS adopted,
            EXISTS (SELECT 1 FROM uploads WHERE brain_id = $1 AND stored_key = $2
                     AND state IN ('uploading', 'unfinished')) AS held`,
    [brainId, storedKey],
  ).rows[0];
  if (Number(row?.adopted) === 1) return 'adopted';
  if (Number(row?.held) === 1) return 'held';
  return 'free';
}

export function dropObjectDelete(tx: BrainTransaction, brainId: string, storedKey: string): void {
  tx.query('DELETE FROM stored_object_deletes WHERE brain_id = $1 AND stored_key = $2', [
    brainId,
    storedKey,
  ]);
}

export function deferObjectDelete(
  tx: BrainTransaction,
  brainId: string,
  storedKey: string,
  retryAt: number,
): void {
  tx.query(
    'UPDATE stored_object_deletes SET retry_at = $3 WHERE brain_id = $1 AND stored_key = $2',
    [brainId, storedKey, retryAt],
  );
}

export function failObjectDelete(
  tx: BrainTransaction,
  brainId: string,
  storedKey: string,
  failed: FailedObjectDelete & { readonly cause: string },
): void {
  tx.query(
    `UPDATE stored_object_deletes SET attempts = $3, last_error = $4, retry_at = $5
      WHERE brain_id = $1 AND stored_key = $2`,
    [brainId, storedKey, failed.attempts, failed.cause, failed.retryAt],
  );
}

export function paceDueObjectDeletes(
  tx: BrainTransaction,
  brainId: string,
  now: number,
  retryAt: number,
): void {
  tx.query(
    'UPDATE stored_object_deletes SET retry_at = $3 WHERE brain_id = $1 AND retry_at <= $2',
    [brainId, now, retryAt],
  );
}
