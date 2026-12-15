import type { beforeSyncPayload, Document, Hocuspocus } from '@hocuspocus/server';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { DocumentClosingError } from './agent-sessions.ts';
import { HocuspocusAuthRejection } from './auth-token-schema.ts';
import { BrainOperationError } from './brain-operation-error.ts';
import { documentSettlingProblem } from './brain-responses.ts';
import { isSystemDoc } from './cc1-broadcast.ts';
import { refuseForeignFrame, refuseStaleResidentFrame } from './doc-lineage-guard.ts';
import { DocumentAdmissionRefusedError } from './document-admission.ts';
import { documentPathOfRoom } from './room-name.ts';
import { isForeignLineageRefusal } from './storage/first-edit-pages.ts';
import {
  assertNeverResidentBinding,
  type CollaborationPersistence,
  type ResidentLifetimes,
  StaleResidentEditError,
} from './storage/providers.ts';

export function residentAttachable(
  hocuspocus: Pick<Hocuspocus, 'documents'>,
  lifetimes: Pick<ResidentLifetimes, 'binding'>,
  document: Document,
  name: string,
): boolean {
  if (document.isDestroyed || hocuspocus.documents.get(name) !== document) return false;
  const binding = lifetimes.binding(document, name);
  switch (binding.kind) {
    case 'current':
    case 'first-edit':
      return true;
    case 'ended':
    case 'invalid':
      return false;
    default:
      return assertNeverResidentBinding(binding);
  }
}

export type ResidentReadSelection = 'resident' | 'stored' | 'unavailable';

export function residentReadSelection(
  lifetimes: Pick<ResidentLifetimes, 'binding'> | undefined,
  document: Document,
  name: DocumentPath,
  registered: boolean,
): ResidentReadSelection {
  if (lifetimes === undefined) return 'resident';
  if (document.isDestroyed) return 'unavailable';
  const binding = lifetimes.binding(document, name);
  switch (binding.kind) {
    case 'current':
      return 'resident';
    case 'invalid':
      return 'unavailable';
    case 'ended':
    case 'first-edit':
      return registered ? 'stored' : 'resident';
    default:
      return assertNeverResidentBinding(binding);
  }
}

export function endedResident(
  lifetimes: Pick<ResidentLifetimes, 'binding' | 'isRetired'>,
): (document: Document, name: DocumentPath) => boolean {
  return (document, name) => {
    if (lifetimes.isRetired(document)) return true;
    const binding = lifetimes.binding(document, name);
    switch (binding.kind) {
      case 'ended':
        return true;
      case 'current':
      case 'first-edit':
      case 'invalid':
        return false;
      default:
        return assertNeverResidentBinding(binding);
    }
  };
}

export function residentAdmission(
  hocuspocus: Pick<Hocuspocus, 'documents'>,
  lifetimes: Pick<ResidentLifetimes, 'binding'>,
  isHostOwned: (name: string) => boolean,
): (document: Document, name: string) => boolean {
  return (document, name) =>
    isSystemDoc(name) ||
    isHostOwned(name) ||
    residentAttachable(hocuspocus, lifetimes, document, name);
}

export function bindResidentDocuments(
  hocuspocus: Hocuspocus,
  lifetimes: Pick<ResidentLifetimes, 'binding'>,
  isHostOwned: (name: string) => boolean,
  published?: (path: DocumentPath) => boolean,
): (document: Document, name: string) => boolean {
  const admits = residentAdmission(hocuspocus, lifetimes, isHostOwned);
  const binds = (document: Document, name: string) => {
    const path = documentPathOfRoom(name);
    return (
      (published === undefined || path === undefined || published(path)) && admits(document, name)
    );
  };
  hocuspocus.configuration.bindDocument = ({ document, documentName, transport }) => {
    if (binds(document, documentName)) return;
    if (transport === 'direct') throw new DocumentClosingError(documentName);
    throw new HocuspocusAuthRejection(
      COLLABORATION_REJECTION.temporarilyUnavailable,
      `${documentName} is being renamed, deleted or replaced`,
    );
  };
  return binds;
}

export function settlingRefusedDirectLoads(hocuspocus: Hocuspocus): (error: unknown) => void {
  const refused = new WeakSet<DocumentAdmissionRefusedError>();
  const open = hocuspocus.openDirectConnection.bind(hocuspocus);
  hocuspocus.openDirectConnection = (name, context) =>
    open(name, context).catch((error: unknown) => {
      if (!(error instanceof DocumentAdmissionRefusedError)) throw error;
      if (refused.has(error))
        throw new BrainOperationError(documentSettlingProblem(), { cause: error });
      throw new Error(`Loading ${name} was refused after its loader started`, { cause: error });
    });
  return (error) => {
    if (error instanceof DocumentAdmissionRefusedError) refused.add(error);
  };
}

export function refusingStaleResidentFrames(
  persistence: Pick<CollaborationPersistence, 'extension'>,
): Pick<CollaborationPersistence, 'extension'> {
  const { extension } = persistence;
  const { beforeSync } = extension;
  if (beforeSync === undefined) return persistence;
  return {
    extension: {
      ...extension,
      async beforeSync(payload: beforeSyncPayload) {
        try {
          return await beforeSync.call(extension, payload);
        } catch (error) {
          const { documentName, connection, type } = payload;
          if (error instanceof StaleResidentEditError && error.documentName === documentName)
            refuseStaleResidentFrame(documentName, connection, type, payload.payload);
          if (isForeignLineageRefusal(error))
            refuseForeignFrame(documentName, connection, type, payload.payload);
          throw error;
        }
      },
    },
  };
}
