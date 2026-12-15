import { SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core/constants/cc1';

export function isSystemDoc(docName: string): boolean {
  return docName === SYSTEM_DOC_NAME;
}
