import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import * as Y from 'yjs';
import type { CollaborationPersistence, StoredHeadVersion, StoredTextAt } from './providers.ts';

export function storedTextReader(
  replay: Required<CollaborationPersistence>['replayStoredState'],
): (name: DocumentPath, at?: StoredHeadVersion) => Promise<StoredTextAt> {
  return async (name, at) => {
    const doc = new Y.Doc();
    try {
      const replayed = await replay(name, doc, at);
      return replayed.ok
        ? { ok: true, content: doc.getText('source').toString(), version: replayed.version }
        : replayed;
    } finally {
      doc.destroy();
    }
  };
}
