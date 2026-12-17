import { portableNameKey } from '@inkeep/openknowledge-core/case-fold';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { pendingPageRefusal, pendingPageTakenRefusal } from '@/lib/create-page-request';
import { pendingPageName } from '@/lib/pending-brain-pages';

type PendingAddressRefusal = ReturnType<typeof pendingPageRefusal>;

export function pendingAddressRefusal(
  path: DocumentPath,
  listed: Iterable<string>,
): PendingAddressRefusal | null {
  const name = pendingPageName(path);
  if (name.kind === 'refused') return pendingPageRefusal(path, name.reason);
  const key = portableNameKey(name.documentPath);
  for (const page of listed) {
    if (page === name.documentPath || page.includes('/')) continue;
    if (portableNameKey(page) === key)
      return pendingPageTakenRefusal(path, name.documentPath, page);
  }
  return null;
}
