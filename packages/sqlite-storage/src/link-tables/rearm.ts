import type { BrainTransaction } from '../db/contract.ts';
import { rearmParkedBackfillPages } from './backfill.ts';
import { rearmParkedLinkWork } from './queue.ts';

export function rearmParkedLinkTables(tx: BrainTransaction, now: number): number {
  return rearmParkedLinkWork(tx, now) + rearmParkedBackfillPages(tx, now);
}
