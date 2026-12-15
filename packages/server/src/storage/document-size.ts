import * as Y from 'yjs';

export const MAX_DOCUMENT_STATE_BYTES = 24 * 1024 * 1024;

const SPLIT_ALLOWANCE_BYTES = 64;
const UPDATE_ALLOWANCE_BYTES = 64;
const INSERTED_STRUCT_ALLOWANCE_BYTES = 16;
const DELETED_ITEM_ALLOWANCE_BYTES = 32;
const INSERT_ALLOWANCE_BYTES = 1024;

export function appliedUpdateStateGrowthBound(update: Uint8Array): number {
  const { structs, ds } = Y.decodeUpdate(update);
  let deleteRanges = 0;
  for (const ranges of ds.clients.values()) deleteRanges += ranges.length;
  return (
    update.byteLength +
    UPDATE_ALLOWANCE_BYTES +
    SPLIT_ALLOWANCE_BYTES * (structs.length + 2 * deleteRanges)
  );
}

export interface MeasuredInsert {
  readonly structs: Uint8Array;
  readonly textBytes: number;
  readonly deletedItems: number;
}

export function measuredInsertStateGrowthBound(insert: MeasuredInsert): number {
  const structs = Y.decodeUpdate(insert.structs).structs.length + 1;
  return (
    insert.structs.byteLength +
    insert.textBytes +
    INSERTED_STRUCT_ALLOWANCE_BYTES * structs +
    DELETED_ITEM_ALLOWANCE_BYTES * insert.deletedItems +
    INSERT_ALLOWANCE_BYTES
  );
}
