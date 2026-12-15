import type { BrainTransaction } from '../db/contract.ts';
import { PAYLOAD_CHUNK_BYTES } from '../db/storage-limits.ts';
import {
  type BinaryKind,
  type BinaryParentRow,
  binaryTables,
  type PayloadKey,
  StoredPayloadIntegrityError,
  validateBinaryParent,
} from '../persistence/payloads.ts';

export const PAYLOAD_SLICE_BYTES = PAYLOAD_CHUNK_BYTES;

export interface PayloadSliceCount {
  readonly slices: number;
  readonly totalBytes: number;
}

function readParent(tx: BrainTransaction, kind: BinaryKind, key: PayloadKey): BinaryParentRow {
  const table = binaryTables[kind];
  const parent = tx.query<BinaryParentRow>(
    `SELECT bytes0,total_bytes,chunk_count FROM ${table.parent} WHERE doc_id=? AND epoch=? AND ${table.sequence}=?`,
    [key.docId, key.epoch, key.seq],
  ).rows[0];
  if (!parent) throw new StoredPayloadIntegrityError('Stored payload parent is missing');
  validateBinaryParent(parent);
  return parent;
}

export function payloadSliceCount(
  tx: BrainTransaction,
  kind: BinaryKind,
  key: PayloadKey,
): PayloadSliceCount {
  const parent = readParent(tx, kind, key);
  return { slices: Number(parent.chunk_count), totalBytes: Number(parent.total_bytes) };
}

export function readPayloadSlice(
  tx: BrainTransaction,
  kind: BinaryKind,
  key: PayloadKey,
  index: number,
): Uint8Array {
  if (index === 0) {
    const parent = readParent(tx, kind, key);
    if (parent.bytes0.byteLength !== Math.min(PAYLOAD_SLICE_BYTES, Number(parent.total_bytes))) {
      throw new StoredPayloadIntegrityError('Invalid binary chunk length');
    }
    return parent.bytes0;
  }
  const table = binaryTables[kind];
  const parent = tx.query<{ total_bytes: number; chunk_count: number }>(
    `SELECT total_bytes,chunk_count FROM ${table.parent} WHERE doc_id=? AND epoch=? AND ${table.sequence}=?`,
    [key.docId, key.epoch, key.seq],
  ).rows[0];
  if (!parent) throw new StoredPayloadIntegrityError('Stored payload parent is missing');
  if (!Number.isSafeInteger(index) || index < 0 || index >= Number(parent.chunk_count)) {
    throw new RangeError(`slice ${index} is outside a payload of ${parent.chunk_count} slices`);
  }
  const row = tx.query<{ bytes: Uint8Array }>(
    `SELECT bytes FROM ${table.child} WHERE doc_id=? AND epoch=? AND ${table.sequence}=? AND chunk_index=?`,
    [key.docId, key.epoch, key.seq, index],
  ).rows[0];
  if (!row) throw new StoredPayloadIntegrityError('Stored payload chunk is missing');
  const expected = Math.min(
    PAYLOAD_SLICE_BYTES,
    Number(parent.total_bytes) - index * PAYLOAD_SLICE_BYTES,
  );
  if (row.bytes.byteLength !== expected) {
    throw new StoredPayloadIntegrityError('Invalid binary chunk length');
  }
  return row.bytes;
}

export interface MeteredHold {
  resize(bytes: number): void;
  release(): void;
}

export class BufferMeter {
  private liveBytes = 0;
  private peakBytes = 0;

  get live(): number {
    return this.liveBytes;
  }

  get peak(): number {
    return this.peakBytes;
  }

  hold(bytes: number): MeteredHold {
    let held = 0;
    let released = false;
    const resize = (next: number) => {
      if (released) return;
      this.liveBytes += next - held;
      held = next;
      this.peakBytes = Math.max(this.peakBytes, this.liveBytes);
    };
    resize(bytes);
    return {
      resize,
      release: () => {
        if (released) return;
        resize(0);
        released = true;
      },
    };
  }
}
