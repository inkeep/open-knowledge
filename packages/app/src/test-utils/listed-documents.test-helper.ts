import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { documentIndexOf } from '@/editor/document-index';
import { pageListRefreshInFlightAttempt, setPageListCache } from '@/editor/page-list-cache';
import { brainDirectoryScope } from '@/lib/brain-directory-scope';

export function publishListedDocuments(
  paths: Readonly<Record<string, string>>,
  options: { readonly authoritative?: boolean; readonly pending?: readonly string[] } = {},
): void {
  const documentPaths = new Map(
    Object.entries(paths).map(([docName, path]) => [docName, storedDocumentPath(path)] as const),
  );
  const inFlight = pageListRefreshInFlightAttempt();
  setPageListCache(
    {
      pages: new Set([...documentPaths.keys(), ...(options.pending ?? [])]),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      documentIndex: documentIndexOf(documentPaths, options.authoritative ?? true),
      scope: brainDirectoryScope(),
    },
    inFlight === null ? [] : [inFlight],
  );
}
