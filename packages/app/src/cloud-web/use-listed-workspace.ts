import { useQuery } from '@tanstack/react-query';
import { catalogWorkspace } from '@/lib/cloud-brain-catalog';
import { shellQueries } from './shell-data';

export function useListedWorkspace(accountId: string, workspaceId: string) {
  const workspaces = useQuery(shellQueries(accountId).workspaces());
  const listed = workspaces.data?.items.find((item) => item.id === workspaceId);
  return listed === undefined ? null : { ...catalogWorkspace(listed), lastOpenedAt: null };
}
