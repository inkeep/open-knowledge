import { queryOptions, useQuery } from '@tanstack/react-query';
import { accountQueryPrefix } from '@/lib/data/query-client';
import { landingWorkspaceOf } from './doorway-state';
import type { ShellWorkspace } from './shell-lists';
import { findLandingWorkspace } from './workspace-landing';

function landingWorkspaceQuery(accountId: string, workspaces: readonly ShellWorkspace[]) {
  return queryOptions({
    queryKey: [
      accountQueryPrefix(accountId),
      'landing-workspace',
      workspaces.map((workspace) => workspace.workspaceId),
    ],
    queryFn: () => findLandingWorkspace(accountId, workspaces),
    staleTime: 0,
  });
}

export function useLandingWorkspaceAnswer(
  accountId: string,
  workspaces: readonly ShellWorkspace[],
  enabled = true,
) {
  return useQuery({ ...landingWorkspaceQuery(accountId, workspaces), enabled });
}

export function useLandingWorkspace(
  accountId: string,
  workspaces: readonly ShellWorkspace[],
  enabled = true,
) {
  return useQuery({
    ...landingWorkspaceQuery(accountId, workspaces),
    enabled,
    select: landingWorkspaceOf,
  });
}
