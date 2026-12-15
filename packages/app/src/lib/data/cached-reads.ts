import {
  type InfiniteData,
  type QueryClient,
  type QueryKey,
  replaceEqualDeep,
} from '@tanstack/react-query';

type CachedRead<TRead> = TRead | InfiniteData<TRead, unknown>;

function isPaged<TRead>(read: CachedRead<TRead>): read is InfiniteData<TRead, unknown> {
  return (
    typeof read === 'object' &&
    read !== null &&
    'pages' in read &&
    Array.isArray(read.pages) &&
    'pageParams' in read
  );
}

function patchedRead<TRead>(
  read: CachedRead<TRead>,
  patch: (read: TRead) => TRead,
): CachedRead<TRead> {
  return isPaged(read) ? { ...read, pages: read.pages.map(patch) } : patch(read);
}

export async function patchCachedReads<TRead>(
  client: QueryClient,
  queryKey: QueryKey,
  patch: (read: TRead) => TRead,
): Promise<void> {
  for (const [key, read] of client.getQueriesData<CachedRead<TRead>>({ queryKey })) {
    if (read === undefined || replaceEqualDeep(read, patchedRead(read, patch)) === read) continue;
    await client.cancelQueries({ queryKey: key, exact: true });
    client.setQueryData<CachedRead<TRead>>(key, (current) =>
      current === undefined ? current : patchedRead(current, patch),
    );
  }
}
