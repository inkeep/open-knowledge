import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { isSystemDoc } from '../cc1-broadcast.ts';

export type AdmitPathResult =
  | { readonly ok: true; readonly documentPath: DocumentPath }
  | { readonly ok: false; readonly reason: 'invalid-name' | 'reserved-name' };

export { isAdmissibleDocumentName } from '@inkeep/openknowledge-core/route-admit';

export interface AdmitPathDeps {
  readonly isSafePath: (raw: string) => boolean;
}

export function createAdmitPath(deps: AdmitPathDeps): (raw: string) => AdmitPathResult {
  const { isSafePath } = deps;
  return (raw: string): AdmitPathResult => {
    if (!isSafePath(raw)) return { ok: false, reason: 'invalid-name' };
    if (isSystemDoc(raw)) return { ok: false, reason: 'reserved-name' };
    return { ok: true, documentPath: storedDocumentPath(raw) };
  };
}
