import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { isSystemDoc } from '../cc1-broadcast.ts';

export type AdmitDocNameResult =
  | { readonly ok: true; readonly docName: DocumentPath }
  | { readonly ok: false; readonly reason: 'invalid-name' | 'reserved-name' };

export { isAdmissibleDocumentName } from '@inkeep/openknowledge-core/route-admit';

export interface AdmitDocNameDeps {
  readonly isSafeDocName: (raw: string) => boolean;
}

export function createAdmitDocName(deps: AdmitDocNameDeps): (raw: string) => AdmitDocNameResult {
  const { isSafeDocName } = deps;
  return (raw: string): AdmitDocNameResult => {
    if (!isSafeDocName(raw)) return { ok: false, reason: 'invalid-name' };
    if (isSystemDoc(raw)) return { ok: false, reason: 'reserved-name' };
    return { ok: true, docName: storedDocumentPath(raw) };
  };
}
