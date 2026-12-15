import { randomBytes } from 'node:crypto';
import type * as Y from 'yjs';

const liveAgentClientIds = new WeakMap<Y.Doc, number>();

function liveAgentClientId(doc: Y.Doc): number {
  const known = liveAgentClientIds.get(doc);
  if (known !== undefined) return known;
  const minted = randomBytes(6).readUIntBE(0, 6) + 2 ** 48;
  liveAgentClientIds.set(doc, minted);
  return minted;
}

export function withLiveAgentClientId<T>(doc: Y.Doc, mutate: () => T): T {
  const ownClientId = doc.clientID;
  doc.clientID = liveAgentClientId(doc);
  try {
    return mutate();
  } finally {
    doc.clientID = ownClientId;
  }
}
