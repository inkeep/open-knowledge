import { MessageType } from '@hocuspocus/provider';
import {
  LIFECYCLE_ROOT,
  LINEAGE_EPOCH_KEY,
} from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { createDecoder, readVarString, readVarUint, readVarUint8Array } from 'lib0/decoding';
import {
  createEncoder,
  toUint8Array,
  writeVarString,
  writeVarUint,
  writeVarUint8Array,
} from 'lib0/encoding';
import { messageYjsSyncStep1, messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';

function readSyncFrame(
  data: Uint8Array,
): { kind: 'snapshot' | 'update'; update: Uint8Array } | null {
  try {
    const decoder = createDecoder(data);
    readVarString(decoder);
    if (readVarUint(decoder) !== MessageType.Sync) return null;
    const kind = readVarUint(decoder);
    if (kind !== messageYjsSyncStep2 && kind !== messageYjsUpdate) return null;
    const update = readVarUint8Array(decoder);
    if (decoder.pos !== data.length) return null;
    return { kind: kind === messageYjsSyncStep2 ? 'snapshot' : 'update', update };
  } catch {
    return null;
  }
}

export function encodeSyncStep2Frame(documentAddress: string, update: Uint8Array): Uint8Array {
  const frame = createEncoder();
  writeVarString(frame, documentAddress);
  writeVarUint(frame, MessageType.Sync);
  writeVarUint(frame, messageYjsSyncStep2);
  writeVarUint8Array(frame, update);
  return toUint8Array(frame);
}

export function readServerSyncUpdate(data: Uint8Array): {
  kind: 'snapshot' | 'update';
  update: Uint8Array;
  decoded: ReturnType<typeof Y.decodeUpdate>;
} | null {
  const frame = readSyncFrame(data);
  if (frame === null) return null;
  try {
    return { ...frame, decoded: Y.decodeUpdate(frame.update) };
  } catch {
    return null;
  }
}

export function readServerStateVector(data: Uint8Array): Map<number, number> | null {
  try {
    const decoder = createDecoder(data);
    readVarString(decoder);
    if (readVarUint(decoder) !== MessageType.Sync) return null;
    if (readVarUint(decoder) !== messageYjsSyncStep1) return null;
    const vector = Y.decodeStateVector(readVarUint8Array(decoder));
    return decoder.pos === data.length ? vector : null;
  } catch {
    return null;
  }
}

export function readServerSnapshot(data: Uint8Array): Uint8Array | null {
  const frame = readSyncFrame(data);
  return frame?.kind === 'snapshot' ? frame.update : null;
}

export function lineageEpochEntries(
  update: Uint8Array,
): { readonly epoch: string; readonly id: Y.ID }[] {
  return Y.decodeUpdate(update).structs.flatMap((struct) => {
    if (!(struct instanceof Y.Item) || struct.parentSub !== LINEAGE_EPOCH_KEY) return [];
    const parent: unknown = struct.parent;
    const [value] = struct.content.getContent();
    return parent === LIFECYCLE_ROOT && typeof value === 'string'
      ? [{ epoch: value, id: struct.id }]
      : [];
  });
}

export function carriesOtherLineageEpoch(update: Uint8Array, epoch: string): boolean {
  let entries: { readonly epoch: string }[];
  try {
    entries = lineageEpochEntries(update);
  } catch {
    return false;
  }
  return entries.some((entry) => entry.epoch !== epoch);
}
