import { createHash } from 'node:crypto';
import { LIFECYCLE_ROOT, LINEAGE_DOC_ID_KEY, LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import * as Y from 'yjs';

export function epochCarrierClientId(docId: string, epoch: string): number {
  return createHash('sha1').update(`${docId}:${epoch}`).digest().readUInt32BE(0);
}

export function encodeEpochCarrier(docId: string, epoch: string): Uint8Array {
  const carrier = new Y.Doc();
  carrier.clientID = epochCarrierClientId(docId, epoch);
  carrier.getMap(LIFECYCLE_ROOT).set(LINEAGE_EPOCH_KEY, epoch);
  carrier.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, docId);
  const update = Y.encodeStateAsUpdate(carrier);
  carrier.destroy();
  return update;
}
