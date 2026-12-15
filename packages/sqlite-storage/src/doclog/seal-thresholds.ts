import type { BrainTransaction } from '../db/contract.ts';
import type { SealThresholds } from './archive-settings.ts';

interface StoredThresholds {
  readonly pending_bytes: number;
  readonly idle_ms: number;
  readonly idle_min_bytes: number;
  readonly max_wait_ms: number;
}

function matches(stored: StoredThresholds | undefined, thresholds: SealThresholds): boolean {
  return (
    stored !== undefined &&
    Number(stored.pending_bytes) === thresholds.pendingBytes &&
    Number(stored.idle_ms) === thresholds.idleMs &&
    Number(stored.idle_min_bytes) === thresholds.idleMinBytes &&
    Number(stored.max_wait_ms) === thresholds.maxWaitMs
  );
}

export function sealThresholdsApplied(tx: BrainTransaction, thresholds: SealThresholds): boolean {
  return matches(
    tx.query<StoredThresholds>(
      'SELECT pending_bytes, idle_ms, idle_min_bytes, max_wait_ms FROM seal_thresholds WHERE id = 1',
    ).rows[0],
    thresholds,
  );
}

export function applySealThresholds(tx: BrainTransaction, thresholds: SealThresholds): void {
  if (sealThresholdsApplied(tx, thresholds)) return;
  tx.query(
    `INSERT INTO seal_thresholds (id, pending_bytes, idle_ms, idle_min_bytes, max_wait_ms)
     VALUES (1, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET pending_bytes = excluded.pending_bytes, idle_ms = excluded.idle_ms,
       idle_min_bytes = excluded.idle_min_bytes, max_wait_ms = excluded.max_wait_ms`,
    [thresholds.pendingBytes, thresholds.idleMs, thresholds.idleMinBytes, thresholds.maxWaitMs],
  );
  tx.query(
    'UPDATE doc_log_state SET seal_retry_at = seal_retry_at WHERE pending_since IS NOT NULL AND block_cause IS NULL',
  );
}
