import { portableNameKey } from '@inkeep/openknowledge-core/case-fold';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { pendingPageRefusal, pendingPageTakenRefusal } from '@/lib/create-page-request';
import { pendingPageName } from '@/lib/pending-brain-pages';
import { isSystemDoc } from './is-system-doc';

type PendingAddressRefusal = ReturnType<typeof pendingPageRefusal>;

export function pendingAddressRefusal(
  path: DocumentPath,
  listed: Iterable<string>,
): PendingAddressRefusal | null {
  const name = pendingPageName(path);
  if (name.kind === 'refused') return pendingPageRefusal(path, name.reason);
  if (isSystemDoc(name.docName)) return pendingPageRefusal(path, 'reserved');
  const key = portableNameKey(name.docName);
  for (const page of listed) {
    if (page === name.docName || page.includes('/')) continue;
    if (portableNameKey(page) === key) return pendingPageTakenRefusal(path, name.docName, page);
  }
  return null;
}
