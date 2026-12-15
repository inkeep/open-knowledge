import { DUE_TOMBSTONE_SQL, dueTombstoneParams } from './cleanup-purged.ts';

export const CLEANUP_COUNTS_FIELDS = [
  'cleanup_due',
  'cleanup_in_progress',
  'cleanup_parked_errors',
] as const;

export type CleanupCountsField = (typeof CLEANUP_COUNTS_FIELDS)[number];

export const CLEANUP_COUNTS_SQL = `SELECT
    (SELECT COUNT(*) FROM docs d WHERE ${DUE_TOMBSTONE_SQL}) AS cleanup_due,
    (SELECT COUNT(*) FROM doc_cleanup WHERE parked IS NULL) AS cleanup_in_progress,
    (SELECT COUNT(*) FROM doc_cleanup WHERE parked IS NOT NULL) AS cleanup_parked_errors`;

export function cleanupCountsParams(now: number): readonly [number] {
  return dueTombstoneParams(now);
}

export const OBJECT_DELETE_COUNTS_FIELDS = [
  'cleanup_object_deletes',
  'cleanup_object_deletes_failing',
  'cleanup_object_deletes_oldest_ms',
  'cleanup_object_deletes_bytes',
] as const;

export type ObjectDeleteCountsField = (typeof OBJECT_DELETE_COUNTS_FIELDS)[number];

export const OBJECT_DELETE_COUNTS_SQL = `SELECT
    COUNT(*) AS cleanup_object_deletes,
    COALESCE(SUM(attempts > 0), 0) AS cleanup_object_deletes_failing,
    COALESCE(MAX(0, ? - MIN(created_at)), 0) AS cleanup_object_deletes_oldest_ms,
    COALESCE(SUM(byte_length), 0) AS cleanup_object_deletes_bytes
  FROM stored_object_deletes`;

export function objectDeleteCountsParams(now: number): readonly [number] {
  return [now];
}
