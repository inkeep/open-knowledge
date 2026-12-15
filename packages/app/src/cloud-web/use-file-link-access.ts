import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { useQuery } from '@tanstack/react-query';
import { accountQueryPrefix, queryClient } from '@/lib/data/query-client';
import { nextPageQuery, readListPages } from '@/lib/list-pages';
import { type FileAccess, useFileAccess } from './file-access';

export type FileLinkAccess =
  | { readonly kind: 'checking' }
  | { readonly kind: 'no-access' }
  | { readonly kind: 'could-not-check'; readonly retry: () => void }
  | { readonly kind: 'open'; readonly path: DocumentPath };

export interface FileLink {
  readonly form: 'wiki' | 'markdown';
  readonly text: string;
}

function isDocumentRefusal(error: unknown): boolean {
  const { source, status } = classifyPublicApiError(error);
  return source === 'api' && (status === 401 || status === 403 || status === 404);
}

type SharedPage = Pick<FileAccess, 'principalId' | 'brainId' | 'path'>;

async function pagesLinkedFrom({ principalId, brainId, path }: SharedPage, signal: AbortSignal) {
  const { accountApiOf } = await import('./shell-data');
  const forward = accountApiOf(principalId).brains.links.forward;
  try {
    const { items } = await readListPages((cursor) =>
      forward.list(
        { brainId, path, includeSourceLinks: true, ...nextPageQuery(cursor) },
        { signal },
      ),
    );
    return items.flatMap((item) =>
      item.kind === 'document'
        ? [{ path: storedDocumentPath(item.path), references: item.sourceLinks ?? [] }]
        : [],
    );
  } catch (error) {
    if (isDocumentRefusal(error)) return [];
    throw error;
  }
}

async function openablePage(
  { principalId, brainId, path }: SharedPage,
  signal: AbortSignal,
): Promise<DocumentPath | null> {
  const { accountApiOf } = await import('./shell-data');
  try {
    const document = await accountApiOf(principalId).brains.documents.lookup(
      { brainId, path },
      { signal },
    );
    return storedDocumentPath(document.path);
  } catch (error) {
    if (isDocumentRefusal(error)) return null;
    throw error;
  }
}

export function useFileLinkAccess(link: FileLink | null): FileLinkAccess | null {
  const access = useFileAccess();
  const text = link?.text.trim() ?? '';
  const asks =
    access !== null &&
    link !== null &&
    text !== '' &&
    (link.form !== 'wiki' || text !== access.path);
  const links = useQuery(
    {
      queryKey:
        access === null
          ? ['file-links']
          : [accountQueryPrefix(access.principalId), 'file-links', access.brainId, access.path],
      enabled: asks,
      retry: false,
      staleTime: 30_000,
      queryFn: async ({ signal }) => {
        if (access === null) throw new Error('A shared page is required');
        return pagesLinkedFrom(access, signal);
      },
    },
    queryClient,
  );
  const target = asks
    ? links.data?.find(({ references }) =>
        references.some((reference) => reference.form === link.form && reference.text === text),
      )?.path
    : undefined;
  const opens = access !== null && target !== undefined && target !== access.path;
  const opened = useQuery(
    {
      queryKey: opens
        ? [accountQueryPrefix(access.principalId), 'file-link', access.brainId, target]
        : ['file-link'],
      enabled: opens,
      retry: false,
      staleTime: 30_000,
      queryFn: async ({ signal }) => {
        if (!opens) throw new Error('A linked page is required');
        return { path: await openablePage({ ...access, path: target }, signal) };
      },
    },
    queryClient,
  );
  if (access === null || link === null || text === '') return null;
  if (!asks) return { kind: 'open', path: access.path };
  if (links.data === undefined)
    return links.isError
      ? { kind: 'could-not-check', retry: () => void links.refetch() }
      : { kind: 'checking' };
  if (target === undefined) return { kind: 'no-access' };
  if (target === access.path) return { kind: 'open', path: access.path };
  if (opened.data !== undefined)
    return opened.data.path === null
      ? { kind: 'no-access' }
      : { kind: 'open', path: opened.data.path };
  if (opened.isError) return { kind: 'could-not-check', retry: () => void opened.refetch() };
  return { kind: 'checking' };
}
