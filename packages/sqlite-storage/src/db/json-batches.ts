import { Buffer } from 'node:buffer';
import { JSON_ROW_BATCH_BYTES } from './storage-limits.ts';

function encodeBatchValue(value: unknown): string {
  return JSON.stringify(value);
}

export function boundBatchBytes(value: unknown): number {
  return Buffer.byteLength(`[${encodeBatchValue(value)}]`);
}

export function* jsonArrayBatches(
  values: Iterable<unknown>,
  maxBytes: number = JSON_ROW_BATCH_BYTES,
): Generator<string> {
  let batch: string[] = [];
  let bytes = 2;
  for (const value of values) {
    const encoded = encodeBatchValue(value);
    const size = Buffer.byteLength(encoded) + 1;
    if (batch.length > 0 && bytes + size > maxBytes) {
      yield `[${batch.join(',')}]`;
      batch = [];
      bytes = 2;
    }
    batch.push(encoded);
    bytes += size;
  }
  if (batch.length > 0) yield `[${batch.join(',')}]`;
}
