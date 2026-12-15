import { useQuery } from '@tanstack/react-query';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import { queryClient } from '@/lib/data/query-client';
import { shellQueries } from './shell-data';

export function useListedCloudBrainName(brain: CloudBrainRef): string | undefined {
  return useQuery(
    {
      ...shellQueries(brain.account.accountId).brains(brain.workspaceId),
      enabled: false,
      select: (page) => page.items.find((item) => item.id === brain.brainId)?.name,
    },
    queryClient,
  ).data;
}
