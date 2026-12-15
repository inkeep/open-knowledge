import type { BrainQueryResult, BrainTransaction } from '../db/contract.ts';

export function writeLinkIndex<R = Record<string, unknown>>(
  tx: BrainTransaction,
  text: string,
  params: readonly unknown[] = [],
): BrainQueryResult<R> {
  const result = tx.query<R>(text, params);
  if (result.rowCount > 0) tx.wrote('link-index');
  return result;
}
