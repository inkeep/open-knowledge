import { resolveName } from '@inkeep/openknowledge-core/utils/target-namespace';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { fetchBrainSearchEntries } from '@/components/command-palette-search';
import { useServerServesSearch } from '@/lib/brain-capabilities';
import { type BrainReadScope, brainReadKey, useBrainReadScope } from '@/lib/data/brain-read-scope';
import { channelReadPolicy, queryClient } from '@/lib/data/query-client';

const MIRROR_SOURCE_TAG = 'MirrorSource';
const MIRROR_SOURCE_PAGES_SOUGHT = 100;
const MIRROR_SOURCE_REFRESH_MS = 5_000;

const MIRROR_SOURCE_SEARCH = {
  query: MIRROR_SOURCE_TAG,
  limit: MIRROR_SOURCE_PAGES_SOUGHT,
  scopes: ['content'],
  ranking: 'relevance',
} as const;

export function mirrorSourceFilesReadOptions(scope: BrainReadScope) {
  return queryOptions({
    ...channelReadPolicy(['files'], { diagnostic: 'mirror-source-files' }),
    queryKey: brainReadKey(scope, ['brains', 'search'], {
      brainId: scope.brainId,
      ...MIRROR_SOURCE_SEARCH,
    }),
    queryFn: async ({ signal }): Promise<readonly string[] | null> => {
      const { query, ...options } = MIRROR_SOURCE_SEARCH;
      const found = await fetchBrainSearchEntries(query, { ...options, signal });
      return found.rows < MIRROR_SOURCE_PAGES_SOUGHT ? found.pageFiles : null;
    },
    refetchInterval: MIRROR_SOURCE_REFRESH_MS,
  });
}

export function useMirrorSourceFiles(): ReadonlySet<string> | null {
  const scope = useBrainReadScope();
  const served = useServerServesSearch();
  const { data, isError } = useQuery(
    { ...mirrorSourceFilesReadOptions(scope), enabled: served },
    queryClient,
  );
  return served && !isError && data ? new Set(data) : null;
}

export function mirrorSourcePath(
  src: string,
  pages: ReadonlySet<string> | undefined,
): string | undefined {
  return src === '' || pages === undefined ? undefined : resolveName(pages, src);
}
