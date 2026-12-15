import * as Y from 'yjs';

export interface StoredDocumentCopy {
  readonly name: string;
  readonly editorText: string;
  readonly sourceText: string;
}

export interface StoredUpdates {
  readonly name: string;
  readonly updates: readonly (readonly number[])[];
}

export interface StoredCopiesPage {
  evaluate(
    pageFunction: () => Promise<readonly StoredUpdates[]>,
  ): Promise<readonly StoredUpdates[]>;
}

type EditorNode = Y.XmlFragment | Y.XmlText | Y.XmlHook;

function textOf(node: EditorNode): string {
  if (node instanceof Y.XmlText) {
    return node
      .toDelta()
      .map((op: { readonly insert?: unknown }) => (typeof op.insert === 'string' ? op.insert : ''))
      .join('');
  }
  if (node instanceof Y.XmlFragment) return node.toArray().map(textOf).join('\n');
  return '';
}

function decodeCopy({ name, updates }: StoredUpdates): StoredDocumentCopy {
  const doc = new Y.Doc();
  try {
    for (const update of updates) Y.applyUpdate(doc, Uint8Array.from(update));
    return {
      name,
      editorText: textOf(doc.getXmlFragment('default')),
      sourceText: doc.getText('source').toString(),
    };
  } finally {
    doc.destroy();
  }
}

export async function readStoredDocumentCopies(
  page: StoredCopiesPage,
): Promise<StoredDocumentCopy[]> {
  const stored = await page.evaluate(async () => {
    const openExisting = (name: string) =>
      new Promise<IDBDatabase | null>((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onupgradeneeded = () => request.transaction?.abort();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => {
          if (request.error?.name === 'AbortError') resolve(null);
          else reject(request.error);
        };
      });
    const updatesOf = (db: IDBDatabase) =>
      new Promise<number[][]>((resolve, reject) => {
        const request = db.transaction('updates', 'readonly').objectStore('updates').getAll();
        request.onsuccess = () =>
          resolve(request.result.map((update: Uint8Array) => Array.from(update)));
        request.onerror = () => reject(request.error);
      });
    const copies: StoredUpdates[] = [];
    for (const { name } of await indexedDB.databases()) {
      if (name === undefined) continue;
      const db = await openExisting(name);
      if (db === null) continue;
      try {
        if (db.objectStoreNames.contains('updates') && db.objectStoreNames.contains('custom')) {
          copies.push({ name, updates: await updatesOf(db) });
        }
      } finally {
        db.close();
      }
    }
    return copies;
  });
  return stored.map(decodeCopy);
}
