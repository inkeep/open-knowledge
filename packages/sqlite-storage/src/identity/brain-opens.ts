import type { BrainDb } from '../db/contract.ts';

interface BrainOpen {
  readonly brainId: string;
  readonly principalId: string;
}

const RECORD_BRAIN_OPEN = `INSERT INTO brain_opens (brain_id, principal_id, opened_at)
  VALUES (?, ?, ?)
  ON CONFLICT (brain_id, principal_id) DO UPDATE
    SET opened_at = max(brain_opens.opened_at, excluded.opened_at)
  RETURNING opened_at`;

export function recordBrainOpen(db: BrainDb, open: BrainOpen): Promise<number> {
  return db.transaction(
    (tx) =>
      tx.query<{ opened_at: number }>(RECORD_BRAIN_OPEN, [open.brainId, open.principalId, db.now()])
        .rows[0].opened_at,
  );
}
