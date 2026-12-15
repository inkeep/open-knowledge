import {
  appliedUpdateStateGrowthBound,
  MAX_DOCUMENT_STATE_BYTES,
} from '@inkeep/openknowledge-server/storage-runtime';
import type * as Y from 'yjs';

export interface StateCeiling {
  admitsGrowth(stateGrowth: number): boolean;
}

const ceilings = new WeakMap<Y.Doc, { bytes: number }>();

export function recordMeasuredState(doc: Y.Doc, bytes: number): void {
  const known = ceilings.get(doc);
  if (known) {
    known.bytes = bytes;
    return;
  }
  const ceiling = { bytes };
  ceilings.set(doc, ceiling);
  const grow = (update: Uint8Array): void => {
    ceiling.bytes += appliedUpdateStateGrowthBound(update);
  };
  doc.on('update', grow);
  doc.once('destroy', () => {
    doc.off('update', grow);
    ceilings.delete(doc);
  });
}

export function stateCeiling(doc: Y.Doc): StateCeiling | undefined {
  const ceiling = ceilings.get(doc);
  if (ceiling === undefined) return undefined;
  return {
    admitsGrowth: (stateGrowth) => ceiling.bytes + stateGrowth <= MAX_DOCUMENT_STATE_BYTES,
  };
}
