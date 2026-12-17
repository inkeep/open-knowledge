import { SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core/constants/cc1';

export function isSystemDoc(documentPath: string): boolean {
  return documentPath === SYSTEM_DOC_NAME;
}
