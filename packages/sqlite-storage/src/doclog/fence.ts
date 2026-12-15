import type { BrainTransaction } from '../db/contract.ts';

export function readFenceToken(tx: BrainTransaction, leaseKey: string): number | null {
  const row = tx.query<{ fence_token: number }>(
    'SELECT fence_token FROM leases WHERE lease_key = ?',
    [leaseKey],
  ).rows[0];
  return row === undefined ? null : Number(row.fence_token);
}
