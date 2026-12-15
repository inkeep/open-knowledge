import { randomUUID } from 'node:crypto';
import type { BrainTransaction } from '../db/contract.ts';

export function readArchiveTimeline(tx: BrainTransaction, brainId: string): string | undefined {
  return tx.query<{ timeline: string }>(
    'SELECT timeline FROM archive_timelines WHERE brain_id = ?',
    [brainId],
  ).rows[0]?.timeline;
}

export function mintArchiveTimeline(tx: BrainTransaction, brainId: string, now: number): string {
  tx.query(
    'INSERT INTO archive_timelines (brain_id, timeline, created_at) VALUES (?, ?, ?) ON CONFLICT (brain_id) DO NOTHING',
    [brainId, randomUUID(), now],
  );
  const timeline = readArchiveTimeline(tx, brainId);
  if (timeline === undefined) throw new Error('archive timeline was not persisted');
  return timeline;
}
