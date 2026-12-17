import type { Document, Hocuspocus } from '@hocuspocus/server';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { type BrainBusyError, documentSettlingRefusal } from './brain-work-budget.ts';
import {
  type AdmissionKey,
  type AdmissionOwner,
  type DocumentAdmission,
  DocumentAdmissionRefusedError,
  isDocumentSettlingLoadError,
} from './document-admission.ts';
import { DocumentClosingError } from './storage/providers.ts';

export function admissionRefusalOf(error: unknown): BrainBusyError | undefined {
  return error instanceof DocumentAdmissionRefusedError || isDocumentSettlingLoadError(error)
    ? documentSettlingRefusal()
    : undefined;
}

export function documentNameKeys(admission: DocumentAdmission, name: DocumentPath): AdmissionKey[] {
  return admission.keysForName(name);
}

export async function acquireDocumentAdmission(
  admission: DocumentAdmission,
  owner: AdmissionOwner | undefined,
  keys: Iterable<AdmissionKey>,
  purpose: 'load' | 'mutation' = 'mutation',
): Promise<AdmissionOwner> {
  try {
    return await admission.acquire(owner, keys, purpose);
  } catch (error) {
    throw admissionRefusalOf(error) ?? error;
  }
}

export async function withDocumentAdmission<T>(
  admission: DocumentAdmission | undefined,
  owner: AdmissionOwner | undefined,
  keys: () => Iterable<AdmissionKey>,
  work: (owner: AdmissionOwner | undefined) => Promise<T>,
): Promise<T> {
  if (admission === undefined) return work(owner);
  const held = await acquireDocumentAdmission(admission, owner, keys());
  try {
    return await work(held);
  } finally {
    await held.finish();
  }
}

function assertLiveResident(
  admission: DocumentAdmission,
  hocuspocus: Pick<Hocuspocus, 'documents'>,
  name: string,
  document: Document,
): void {
  if (hocuspocus.documents.get(name) !== document || !admission.residentMatchesName(document, name))
    throw documentSettlingRefusal();
}

export async function admitResidentDocument(
  admission: DocumentAdmission,
  hocuspocus: Pick<Hocuspocus, 'documents'>,
  name: DocumentPath,
  document: Document,
  retireStaleResident: (name: DocumentPath, document: Document) => Promise<void>,
  owner?: AdmissionOwner,
  ended?: (document: Document, name: DocumentPath) => boolean,
): Promise<AdmissionOwner> {
  const held = await acquireDocumentAdmission(
    admission,
    owner,
    admission.keysForResident(document, name),
  );
  try {
    if (ended?.(document, name) === true) throw new DocumentClosingError(name);
    assertLiveResident(admission, hocuspocus, name, document);
  } catch (error) {
    await held.finish();
    await retireStaleResident(name, document);
    throw error;
  }
  return held;
}
