import * as Y from 'yjs';
import type {
  CollaborationPersistence,
  DocName,
  StoredHeadVersion,
  StoredTextAt,
} from './providers.ts';

export function storedTextReader(
  replay: Required<CollaborationPersistence>['replayStoredState'],
): (name: DocName, at?: StoredHeadVersion) => Promise<StoredTextAt> {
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
