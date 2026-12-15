import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { useQuery } from '@tanstack/react-query';
import { usePageList } from '@/components/PageListContext';
import { accountQueryPrefix, queryClient } from '@/lib/data/query-client';
import { documentPathsOfNames, isDocumentRefusal, readFirstDocument } from '@/lib/document-by-name';
import { useFileAccess } from './file-access';

export type FileLinkAccess =
  | { readonly kind: 'checking' }
  | { readonly kind: 'no-access' }
  | { readonly kind: 'could-not-check'; readonly retry: () => void }
  | { readonly kind: 'open'; readonly path: DocumentPath | null };

async function lookUpLinkedDocument(
  {
    principalId,
    brainId,
    names,
  }: { principalId: string; brainId: string; names: readonly string[] },
  signal: AbortSignal,
) {
  const { accountApiOf } = await import('./shell-data');
  const documents = accountApiOf(principalId).brains.documents;
  try {
    const document = await readFirstDocument(documentPathsOfNames(names), (path) =>
      documents.lookup({ brainId, path }, { signal }),
    );
    return { shared: true, path: storedDocumentPath(document.path) } as const;
  } catch (error) {
    if (isDocumentRefusal(error)) return { shared: false } as const;
    throw error;
  }
}

export function useFileLinkAccess(names: readonly string[] | null): FileLinkAccess | null {
  const access = useFileAccess();
  const { documentIndex } = usePageList();
  const linksItself = access !== null && names !== null && names[0] === access.docName;
  const lookup =
    access === null || names === null || linksItself
      ? null
      : { principalId: access.principalId, brainId: access.brainId, names };
  const linked = useQuery(
    {
      queryKey:
        lookup === null
          ? ['file-link']
          : [accountQueryPrefix(lookup.principalId), 'file-link', lookup.brainId, ...lookup.names],
      enabled: lookup !== null,
      retry: false,
      staleTime: 30_000,
      queryFn: async ({ signal }) => {
        if (lookup === null) throw new Error('File link target is required');
        return lookUpLinkedDocument(lookup, signal);
      },
    },
    queryClient,
  );
  if (access === null || names === null) return null;
  if (linksItself) return { kind: 'open', path: documentIndex.pathOf(access.docName) ?? null };
  if (linked.data !== undefined)
    return linked.data.shared ? { kind: 'open', path: linked.data.path } : { kind: 'no-access' };
  if (linked.isError) return { kind: 'could-not-check', retry: () => void linked.refetch() };
  return { kind: 'checking' };
}
