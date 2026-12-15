import { type BrainReadStore, createBrainReadService } from '../../brain-reads/index.ts';
import { createBrainReadRouterClient } from '../../brain-reads/rpc.ts';
import type { memoryStore } from '../crdt-fs.test-helper.ts';

export function readsOver(
  store: ReturnType<typeof memoryStore>,
  candidates: BrainReadStore['candidates'] = async ({ revision, documentIds }) => ({
    revision,
    documentIds,
  }),
) {
  const entries = store.registry.catalogSnapshot();
  const backend: BrainReadStore = {
    async catalog() {
      return {
        revision: 'one',
        entries: entries.map((entry) => ({
          kind: 'document' as const,
          documentId: entry.id,
          path: entry.canonicalPath,
        })),
      };
    },
    async read(request) {
      const entry = entries.find((candidate) => candidate.id === request.documentId);
      if (!entry) return { status: 'not-found' };
      if (request.source === 'mirror') {
        const mirrored = await store.corpus.readMirroredHead(entry.name);
        return mirrored.ok
          ? { status: 'ok', text: mirrored.content, version: mirrored.version }
          : { status: 'mirror-unavailable' };
      }
      if (request.version !== undefined) {
        const at = await store.ledger.readStoredTextAt(entry.name, request.version);
        if (at.ok) return { status: 'ok', text: at.content, version: at.version };
      }
      const row = await store.ledger.readStoredHead(entry.name);
      if (!row.ok || row.version === undefined) return { status: 'not-found' };
      return { status: 'ok', text: row.content, version: row.version };
    },
    async metadata(documentIds) {
      return Promise.all(
        documentIds.map(async (documentId) => {
          const entry = entries.find((candidate) => candidate.id === documentId);
          const row =
            entry === undefined ? undefined : await store.ledger.readStoredHead(entry.name);
          return entry === undefined || row === undefined || !row.ok || row.version === undefined
            ? { status: 'not-found' as const, documentId }
            : {
                status: 'ok' as const,
                documentId,
                path: entry.canonicalPath,
                persistedVersion: row.version,
                mirror: null,
              };
        }),
      );
    },
    candidates,
  };
  return createBrainReadRouterClient(
    createBrainReadService(backend, { authorize: async () => {} }).service,
  );
}
