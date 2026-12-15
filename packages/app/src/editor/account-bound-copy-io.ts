import * as Y from 'yjs';
import { type AccountBoundCopy, createClientPersistence } from './client-persistence';
import { readStoredDocument } from './recovered-edits';

export async function withAccountBoundCopy<T>(
  copy: AccountBoundCopy,
  read: (doc: Y.Doc) => T,
): Promise<T | null> {
  const stored = await readStoredDocument({ ...copy, serverInstanceId: '' });
  if (stored === null) return null;
  try {
    return read(stored.document);
  } finally {
    stored.document.destroy();
  }
}

export function readAccountBoundState(copy: AccountBoundCopy): Promise<Uint8Array | null> {
  return withAccountBoundCopy(copy, (doc) => Y.encodeStateAsUpdate(doc));
}

export async function writeAccountBoundCopy(
  copy: AccountBoundCopy,
  state: Uint8Array,
): Promise<void> {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, state);
    const persistence = createClientPersistence({ ...copy, serverInstanceId: '', doc });
    await persistence.whenSynced;
    await persistence.flushFullState();
    await persistence.destroy();
  } finally {
    doc.destroy();
  }
}

export async function clearAccountBoundCopy(copy: AccountBoundCopy): Promise<void> {
  const doc = new Y.Doc();
  try {
    const persistence = createClientPersistence({ ...copy, serverInstanceId: '', doc });
    await persistence.whenSynced;
    await persistence.clearData();
  } finally {
    doc.destroy();
  }
}
