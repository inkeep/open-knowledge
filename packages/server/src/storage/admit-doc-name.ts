import { isSystemDoc } from '../cc1-broadcast.ts';
import type { DocName } from './providers.ts';

export type AdmitDocNameResult =
  | { readonly ok: true; readonly docName: DocName }
  | { readonly ok: false; readonly reason: 'invalid-name' | 'reserved-name' };

export { isAdmissibleDocumentName } from '@inkeep/openknowledge-core/route-admit';

export interface AdmitDocNameDeps {
  readonly isSafeDocName: (raw: string) => boolean;
  readonly resolveAlias: (raw: string) => string;
}

export function createAdmitDocName(deps: AdmitDocNameDeps): (raw: string) => AdmitDocNameResult {
  const { isSafeDocName, resolveAlias } = deps;
  return (raw: string): AdmitDocNameResult => {
    if (!isSafeDocName(raw)) return { ok: false, reason: 'invalid-name' };
    const docName = resolveAlias(raw);
    if (isSystemDoc(docName)) {
      return { ok: false, reason: 'reserved-name' };
    }
    return { ok: true, docName };
  };
}
