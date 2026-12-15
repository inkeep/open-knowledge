import type { Extension, Hocuspocus } from '@hocuspocus/server';
import {
  documentSavesRefusalClearedNotice,
  documentSavesRefusedNotice,
} from '@inkeep/openknowledge-core/document-save-notices';
import type { DocumentAdmission } from './document-admission.ts';
import type {
  CollaborationPersistence,
  DocRegistry,
  DocumentLineage,
} from './storage/providers.ts';

export interface DocumentSaveNoticesOptions {
  readonly hocuspocus: Pick<Hocuspocus, 'documents'>;
  readonly admission: Pick<DocumentAdmission, 'residentLineage'>;
  readonly registry: Pick<DocRegistry, 'pathForId'>;
  readonly persistence: Pick<CollaborationPersistence, 'onWriteRefusal' | 'segmentRefusalCause'>;
}

export interface DocumentSaveNotices {
  readonly extension: Extension;
  destroy(): void;
}

function lineageKey(lineage: DocumentLineage): string {
  return `${lineage.id}\u0000${lineage.epoch}`;
}

export function createDocumentSaveNotices(
  options: DocumentSaveNoticesOptions,
): DocumentSaveNotices {
  const { hocuspocus, admission, registry, persistence } = options;
  const refused = new Set<string>();
  const told = new Set<string>();

  const heldForStorage = (lineage: DocumentLineage): boolean =>
    persistence.segmentRefusalCause?.(lineage) === 'capacity';

  const broadcast = (lineage: DocumentLineage, notice: string): void => {
    const name = registry.pathForId(lineage.id);
    const document = name === undefined ? undefined : hocuspocus.documents.get(name);
    const resident = document === undefined ? undefined : admission.residentLineage(document);
    if (resident?.id === lineage.id && resident.epoch === lineage.epoch)
      document?.broadcastStateless(notice);
  };

  const detach = persistence.onWriteRefusal?.((lineage, event) => {
    const key = lineageKey(lineage);
    if (event.kind === 'refused' && event.cause === 'capacity') {
      if (refused.has(key)) return;
      refused.add(key);
      told.add(key);
      broadcast(lineage, documentSavesRefusedNotice('storage-full'));
      return;
    }
    if (refused.delete(key)) broadcast(lineage, documentSavesRefusalClearedNotice());
  });

  return {
    extension: {
      async connected({ connection }) {
        const lineage = admission.residentLineage(connection.document);
        if (lineage === undefined) return;
        const key = lineageKey(lineage);
        if (heldForStorage(lineage)) {
          refused.add(key);
          told.add(key);
          connection.sendStateless(documentSavesRefusedNotice('storage-full'));
        } else if (told.has(key) && !refused.has(key)) {
          connection.sendStateless(documentSavesRefusalClearedNotice());
        }
      },
      async beforeUnloadDocument({ document }) {
        const lineage = admission.residentLineage(document);
        if (lineage === undefined) return;
        const key = lineageKey(lineage);
        refused.delete(key);
        told.delete(key);
      },
    },
    destroy() {
      detach?.();
      refused.clear();
      told.clear();
    },
  };
}
