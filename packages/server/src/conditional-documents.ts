import type { Document, Hocuspocus } from '@hocuspocus/server';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type AdmissionKey,
  type AdmissionOwner,
  type AdmissionRefusalReason,
  type DocumentAdmission,
  DocumentAdmissionRefusedError,
  type DocumentWitnessResult,
  namespaceAdmissionKey,
} from './document-admission.ts';
import { forceUnloadCurrentDocument } from './forced-unload.ts';
import type { DocId } from './storage/doc-id.ts';

export interface ConditionalDocumentsRequest {
  readonly docs: readonly { readonly id: DocId; readonly name?: DocumentPath }[];
  readonly namespaces?: readonly string[];
  readonly deadlineMs?: number;
  readonly exclude?: AdmissionOwner;
}

export interface OwnedConditionalDocuments {
  readonly owner: AdmissionOwner;
  witness(docId: DocId): DocumentWitnessResult;
  resident(docId: DocId): Document | undefined;
  unload(docId: DocId): Promise<void>;
}

export type ConditionalDocumentsResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: AdmissionRefusalReason; readonly docId?: DocId };

export interface ConditionalDocumentsHost {
  readonly admission: DocumentAdmission;
  readonly hocuspocus: Pick<
    Hocuspocus,
    | 'documents'
    | 'loadingDocuments'
    | 'unloadingDocuments'
    | 'closeConnections'
    | 'shouldUnloadDocument'
    | 'unloadDocument'
  >;
  readonly closeSessions: (name: string) => Promise<void>;
}

const OWNED_UNLOAD_ATTEMPTS = 3;

class ResidentChanged extends Error {
  readonly docId: DocId;

  constructor(docId: DocId) {
    super('The resident document changed while conditional ownership was acquired.');
    this.docId = docId;
  }
}

export async function withConditionalDocuments<T>(
  host: ConditionalDocumentsHost,
  request: ConditionalDocumentsRequest,
  work: (owned: OwnedConditionalDocuments) => Promise<T>,
): Promise<ConditionalDocumentsResult<T>> {
  const { admission, hocuspocus } = host;
  for (const target of request.docs) {
    const loading =
      target.name === undefined ? undefined : hocuspocus.loadingDocuments.get(target.name);
    if (loading) await loading.catch(() => undefined);
  }
  const joined = new Map<DocId, number | undefined>(
    request.docs.map((target) => [target.id, admission.residentRecord(target.id)?.instanceId]),
  );
  const keys: AdmissionKey[] = [
    ...request.docs.flatMap((target) => admission.keysForDocument(target.id, target.name)),
    ...(request.namespaces ?? []).map(namespaceAdmissionKey),
  ];
  const residentOf = (docId: DocId): Document | undefined => {
    if (!joined.has(docId)) throw new Error('This document is not part of the conditional set.');
    const record = admission.residentRecord(docId);
    if (record?.instanceId !== joined.get(docId)) throw new ResidentChanged(docId);
    return record?.document as Document | undefined;
  };
  try {
    const value = await admission.exclusive(
      keys,
      async (owner) => {
        for (const target of request.docs) {
          const resident = residentOf(target.id);
          const name = resident?.name ?? target.name;
          if (name === undefined) continue;
          if (hocuspocus.unloadingDocuments.has(name)) throw new ResidentChanged(target.id);
          if (resident && hocuspocus.documents.get(name) !== resident)
            throw new ResidentChanged(target.id);
        }
        for (const target of request.docs) await admission.settleUnderOwnership(owner, target.id);
        return work({
          owner,
          witness: (docId) => {
            residentOf(docId);
            return admission.inspect(docId);
          },
          resident: residentOf,
          unload: async (docId) => {
            const resident = residentOf(docId);
            if (!resident) return;
            for (let attempt = 0; hocuspocus.documents.get(resident.name) === resident; attempt++) {
              if (attempt === OWNED_UNLOAD_ATTEMPTS)
                throw new DocumentAdmissionRefusedError(
                  'busy',
                  'The document stayed resident after its owned unload.',
                );
              await admission.withOwnedUnload(resident, owner, async () => {
                await host.closeSessions(resident.name);
                hocuspocus.closeConnections(resident.name);
                await forceUnloadCurrentDocument(hocuspocus, resident);
              });
            }
            joined.set(docId, admission.residentRecord(docId)?.instanceId);
          },
        });
      },
      {
        ...(request.deadlineMs === undefined ? {} : { deadlineMs: request.deadlineMs }),
        ...(request.exclude === undefined ? {} : { exclude: request.exclude }),
      },
    );
    return { ok: true, value };
  } catch (error) {
    if (error instanceof DocumentAdmissionRefusedError) return { ok: false, reason: error.reason };
    if (error instanceof ResidentChanged)
      return { ok: false, reason: 'resident-changed', docId: error.docId };
    throw error;
  }
}
