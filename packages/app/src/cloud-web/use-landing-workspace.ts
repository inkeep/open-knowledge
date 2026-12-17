import { queryOptions, skipToken, useQuery } from '@tanstack/react-query';
import { accountQueryPrefix } from '@/lib/data/query-client';
import { landingWorkspaceOf } from './doorway-state';
import type { ShellWorkspace } from './shell-lists';
import { findLandingWorkspace } from './workspace-landing';

function landingWorkspaceQuery(accountId: string | null, workspaces: readonly ShellWorkspace[]) {
  return queryOptions({
    queryKey: [
      accountId === null ? null : accountQueryPrefix(accountId),
      'landing-workspace',
      workspaces.map((workspace) => workspace.workspaceId),
    ],
    queryFn: accountId === null ? skipToken : () => findLandingWorkspace(accountId, workspaces),
    staleTime: 0,
  });
}

export function useLandingWorkspaceAnswer(
  accountId: string | null,
  workspaces: readonly ShellWorkspace[],
  enabled = true,
) {
  return useQuery({ ...landingWorkspaceQuery(accountId, workspaces), enabled });
}

export function useLandingWorkspace(
  accountId: string | null,
  workspaces: readonly ShellWorkspace[],
  enabled = true,
) {
  return useQuery({
    ...landingWorkspaceQuery(accountId, workspaces),
    enabled,
    select: landingWorkspaceOf,
  });
}
