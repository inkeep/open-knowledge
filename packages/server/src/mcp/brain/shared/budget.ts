const RESPONSE_BYTE_BUDGET = 256 * 1024;

const ENRICHMENT_BYTE_BUDGET = 64 * 1024;
const ADVISORY_BYTE_BUDGET = 64 * 1024;

export interface BudgetedItems<T> {
  readonly kept: readonly T[];
  readonly omitted: number;
}

export function fitToByteBudget<T>(
  items: readonly T[],
  budgetBytes: number = RESPONSE_BYTE_BUDGET,
): BudgetedItems<T> {
  const kept: T[] = [];
  let spent = 0;
  for (const item of items) {
    spent += Buffer.byteLength(JSON.stringify(item), 'utf8') + (kept.length > 0 ? 1 : 0);
    if (spent > budgetBytes) return { kept, omitted: items.length - kept.length };
    kept.push(item);
  }
  return { kept, omitted: 0 };
}

export function clampText(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const buffer = Buffer.from(text, 'utf8').subarray(0, maxBytes);
  return new TextDecoder('utf-8').decode(buffer, { stream: true });
}

export { ADVISORY_BYTE_BUDGET, ENRICHMENT_BYTE_BUDGET, RESPONSE_BYTE_BUDGET };
