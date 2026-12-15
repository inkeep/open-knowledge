import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import type { BrainTransaction } from '../db/contract.ts';
import {
  binaryManifest,
  overflowChunks,
  StoredPayloadIntegrityError,
} from '../persistence/payloads.ts';

export interface HistoryCaptureInput {
  readonly subjectKey: string;
  readonly path: string;
  readonly metadata: string;
  readonly bytes: Uint8Array;
  readonly createdBy: string;
  readonly createdAt: number;
}

export function insertHistoryCapture(
  tx: BrainTransaction,
  brainId: string,
  input: HistoryCaptureInput,
): string {
  const captureId = generateResourceId('historyCapture');
  const manifest = binaryManifest(input.bytes);
  tx.query(
    `INSERT INTO skill_baselines (capture_id, brain_id, subject_key, path, metadata, bytes0, total_bytes, chunk_count, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      captureId,
      brainId,
      input.subjectKey,
      input.path,
      input.metadata,
      manifest.bytes0,
      manifest.totalBytes,
      manifest.chunkCount,
      input.createdBy,
      input.createdAt,
    ],
  );
  for (const chunk of overflowChunks(input.bytes)) {
    tx.query(
      'INSERT INTO skill_baseline_chunks (capture_id, chunk_index, bytes) VALUES (?, ?, ?)',
      [captureId, chunk.index, chunk.bytes],
    );
  }
  return captureId;
}

export interface CaptureRows {
  readonly rows: string;
  readonly parameters: readonly unknown[];
}

export function nextCaptureTime(tx: BrainTransaction, scope: CaptureRows, now: number): number {
  const newest = tx.query<{ newest: number | null }>(
    `SELECT MAX(created_at) AS newest FROM skill_baselines WHERE ${scope.rows}`,
    scope.parameters,
  ).rows[0]?.newest;
  return newest === null || newest === undefined ? now : Math.max(now, Number(newest) + 1);
}

export function pruneLiveCapturesBeyond(
  tx: BrainTransaction,
  scope: CaptureRows,
  input: { readonly keepCaptureId: string; readonly limit: number },
): number {
  const rows = tx.query<{ capture_id: string }>(
    `SELECT capture_id FROM skill_baselines
     WHERE ${scope.rows}
     ORDER BY created_at DESC, capture_id DESC`,
    scope.parameters,
  ).rows;
  const kept = new Set<string>([input.keepCaptureId]);
  for (const row of rows) {
    if (kept.size >= input.limit) break;
    kept.add(row.capture_id);
  }
  const expired = rows.filter((row) => !kept.has(row.capture_id));
  for (const row of expired) deleteCapture(tx, row.capture_id);
  return expired.length;
}

function deleteCapture(tx: BrainTransaction, captureId: string): void {
  tx.query('DELETE FROM skill_baseline_chunks WHERE capture_id = ?', [captureId]);
  tx.query('DELETE FROM skill_baselines WHERE capture_id = ?', [captureId]);
}

export function readCaptureChunks(
  tx: BrainTransaction,
  captureId: string,
  chunkCount: number,
): Uint8Array[] {
  const overflow: Uint8Array[] = [];
  for (let index = 1; index < chunkCount; index++) {
    const chunk = tx.query<{ bytes: Uint8Array }>(
      'SELECT bytes FROM skill_baseline_chunks WHERE capture_id = ? AND chunk_index = ?',
      [captureId, index],
    ).rows[0];
    if (chunk === undefined) {
      throw new StoredPayloadIntegrityError('Stored payload chunk is missing');
    }
    overflow.push(chunk.bytes);
  }
  return overflow;
}
