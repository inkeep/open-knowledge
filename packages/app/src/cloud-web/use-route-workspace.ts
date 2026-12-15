import { readWorkspaceCapabilities } from '@inkeep/openknowledge-core/public-api';
import { queryOptions, useQueries } from '@tanstack/react-query';
import { shellQueries, useSignedInAccount } from './shell-data';
import {
  pendingGeneralAccess,
  type ShellBrain,
  type ShellWorkspace,
  shellBrains,
  shellWorkspaces,
} from './shell-lists';
import { useAwaitedBrainList } from './use-reopening-brains';
import { settingUpPollInterval } from './workspace-home-state';

export interface RouteWorkspace {
  readonly workspace: ShellWorkspace | null;
  readonly brains: readonly ShellBrain[] | null;
  readonly refetchBrains: () => void;
  readonly retryFailedList: (() => void) | null;
}

export function workspaceMembershipRead(
  queries: ReturnType<typeof shellQueries>,
  watchAlias: string | null,
) {
  const options = queries.workspaces();
  if (watchAlias === null) return options;
  return queryOptions({
    ...options,
    refetchInterval: ({ state }) => {
      const entry = state.data?.items.find((item) => item.alias === watchAlias);
      return entry !== undefined &&
        pendingGeneralAccess(readWorkspaceCapabilities(entry.capabilities)) !== null
        ? settingUpPollInterval(state.status === 'error')
        : false;
    },
  });
}

export function useRouteWorkspace(
  workspaceAlias: string | null,
  watchMembership = false,
): RouteWorkspace {
  const account = useSignedInAccount();
  const accountQueries = account.data === undefined ? [] : [shellQueries(account.data.userId)];
  const workspaces = useQueries({
    queries:
      workspaceAlias === null
        ? []
        : accountQueries.map((queries) =>
            workspaceMembershipRead(queries, watchMembership ? workspaceAlias : null),
          ),
  }).at(0);
  const workspace =
    workspaces?.data === undefined || workspaceAlias === null
      ? null
      : (shellWorkspaces(workspaces.data).find((entry) => entry.alias === workspaceAlias) ?? null);
  const brains = useQueries({
    queries:
      workspace === null
        ? []
        : accountQueries.map((queries) => queries.brains(workspace.workspaceId)),
  }).at(0);
  useAwaitedBrainList(
    account.data?.userId ?? null,
    workspace === null
      ? undefined
      : workspaces?.data?.items.find((item) => item.id === workspace.workspaceId),
    workspaces?.isSuccess ?? false,
  );
  return {
    workspace,
    brains: brains?.data === undefined ? null : shellBrains(brains.data),
    refetchBrains: () => void brains?.refetch(),
    retryFailedList: workspaces?.isLoadingError
      ? () => void workspaces.refetch()
      : brains?.isLoadingError
        ? () => void brains.refetch()
        : null,
  };
}
