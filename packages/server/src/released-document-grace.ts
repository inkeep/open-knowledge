import type { Document, Extension, Hocuspocus } from '@hocuspocus/server';

export interface ReleasedDocumentGraceOptions {
  readonly graceMs: number;
  readonly maxHeld: number;
  readonly retains: (documentName: string) => boolean;
  readonly onUnloadFailed: (documentName: string, error: unknown) => void;
}

interface Hold {
  readonly document: Document;
  readonly releasedAt: number;
}

const DIRECT_CONNECTION_SOCKET_ID = 'server';

export function createReleasedDocumentGrace(
  hocuspocus: Hocuspocus,
  options: ReleasedDocumentGraceOptions,
) {
  if (!Number.isSafeInteger(options.graceMs) || options.graceMs < 1)
    throw new Error('graceMs must be a positive safe integer.');
  if (!Number.isSafeInteger(options.maxHeld) || options.maxHeld < 1)
    throw new Error('maxHeld must be a positive safe integer.');
  const held = new Map<string, Hold>();
  const retired = new WeakSet<Document>();
  let destroyed = false;

  const release = (name: string): Document | undefined => {
    const hold = held.get(name);
    if (hold === undefined) return undefined;
    held.delete(name);
    hold.document.removeDirectConnection();
    return hold.document;
  };

  const expire = (name: string): void => {
    const document = release(name);
    if (document === undefined || hocuspocus.documents.get(name) !== document) return;
    hocuspocus
      .unloadDocument(document)
      .catch((error: unknown) => options.onUnloadFailed(name, error));
  };

  const recordRelease = (name: string, document: Document): void => {
    held.delete(name);
    held.set(name, { document, releasedAt: Date.now() });
  };

  const sweep = (): void => {
    const cutoff = Date.now() - options.graceMs;
    for (const [name, hold] of held) {
      if (hold.releasedAt > cutoff) return;
      expire(name);
    }
  };

  const unloadDocument = hocuspocus.unloadDocument.bind(hocuspocus);
  hocuspocus.unloadDocument = (document) => {
    release(document.name);
    if (document.getConnectionsCount() === 0) retired.add(document);
    return unloadDocument(document);
  };

  const extension: Extension = {
    async afterLoadDocument() {
      sweep();
    },
    async connected({ documentName }) {
      const document = hocuspocus.documents.get(documentName);
      if (document !== undefined) retired.delete(document);
    },
    async onDisconnect({ document, documentName, socketId }) {
      if (destroyed || socketId === DIRECT_CONNECTION_SOCKET_ID) return;
      const existing = held.get(documentName);
      if (existing !== undefined) {
        recordRelease(documentName, existing.document);
        sweep();
        return;
      }
      sweep();
      if (!options.retains(documentName)) return;
      if (retired.has(document) || document.getConnectionsCount() > 0) return;
      if (hocuspocus.documents.get(documentName) !== document) return;
      while (held.size >= options.maxHeld) {
        const oldest = held.keys().next().value;
        if (oldest === undefined) break;
        expire(oldest);
      }
      document.addDirectConnection();
      recordRelease(documentName, document);
    },
  };

  return {
    extension,
    heldDocuments: (): readonly string[] => [...held.keys()],
    async releaseUntil(
      satisfied: () => boolean,
      keep: (documentName: string) => boolean,
      mapUnloadFailure: (error: unknown) => unknown = (error) => error,
    ): Promise<boolean> {
      if (satisfied()) return true;
      const snapshot = [...held];
      for (const [name, hold] of snapshot) {
        if (held.get(name) !== hold || keep(name)) continue;
        const document = release(name);
        if (document !== undefined && hocuspocus.documents.get(name) === document) {
          try {
            await hocuspocus.unloadDocument(document);
          } catch (error) {
            options.onUnloadFailed(name, error);
            throw mapUnloadFailure(error);
          }
        }
        if (satisfied()) return true;
      }
      return satisfied();
    },
    destroy(): void {
      destroyed = true;
      for (const name of held.keys()) release(name);
    },
  };
}
