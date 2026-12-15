import * as Y from 'yjs';

export function captureTransactionUpdate(doc: Y.Doc, transact: () => void): Uint8Array {
  const updates: Uint8Array[] = [];
  const collect = (update: Uint8Array): void => {
    updates.push(update);
  };
  doc.on('update', collect);
  try {
    transact();
  } finally {
    doc.off('update', collect);
  }
  return updates.length === 1 ? updates[0] : Y.mergeUpdates(updates);
}
