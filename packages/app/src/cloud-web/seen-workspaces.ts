import { queryOptions, useQuery } from '@tanstack/react-query';
import { accountQueryPrefix, queryClient } from '@/lib/data/query-client';

function seenWorkspacesOptions(accountId: string) {
  return queryOptions({
    queryKey: [accountQueryPrefix(accountId), 'seen-workspaces'] as const,
    queryFn: (): readonly string[] => [],
    initialData: (): readonly string[] => [],
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
  });
}

export function useSeenWorkspace(accountId: string, alias: string): boolean {
  return useQuery(seenWorkspacesOptions(accountId)).data.includes(alias);
}

export function noteSeenWorkspace(accountId: string, alias: string): void {
  queryClient.setQueryData(seenWorkspacesOptions(accountId).queryKey, (seen = []) =>
    seen.includes(alias) ? seen : [...seen, alias],
  );
}
