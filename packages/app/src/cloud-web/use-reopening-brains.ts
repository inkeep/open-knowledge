import {
  readWorkspaceCapabilities,
  type WorkspacePageSchema,
} from '@inkeep/openknowledge-core/public-api';
import { hashKey, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useSyncExternalStore } from 'react';
import type { z } from 'zod';
import { shellQueries } from './shell-data';
import { callerMembershipPending } from './shell-lists';
import { settingUpPollInterval, type WorkspaceBrainsWait } from './workspace-home-state';

type ListedWorkspace = z.output<typeof WorkspacePageSchema>['items'][number];

export function resetReopeningBrainsForTests(): void {
  awaitedBrainLists.clear();
}

// precedent #project-scope-as-one-unit app-wide: brain lists read while the caller's membership change in their workspace was pending, keyed by account and workspace; the first observer to find the change settled removes the entry and rereads the list.
const awaitedBrainLists = new Set<string>();

// precedent #project-scope-as-one-unit app-wide: brain lists being reread after the caller's membership change settled, keyed by account and workspace; each entry removes itself when its read settles.
const rereadingBrainLists = new Set<string>();
const rereadListeners = new Set<() => void>();

function subscribeRereads(listener: () => void): () => void {
  rereadListeners.add(listener);
  return () => {
    rereadListeners.delete(listener);
  };
}

function noteRereads(): void {
  for (const listener of rereadListeners) listener();
}

function rereadOnce(listKey: string, reread: () => Promise<void>): void {
  if (rereadingBrainLists.has(listKey)) return;
  rereadingBrainLists.add(listKey);
  noteRereads();
  void reread().finally(() => {
    rereadingBrainLists.delete(listKey);
    noteRereads();
  });
}

function membershipChangePending(entry: ListedWorkspace | undefined): boolean {
  return (
    entry !== undefined && callerMembershipPending(readWorkspaceCapabilities(entry.capabilities))
  );
}

export function useAwaitedBrainList(
  accountId: string | null,
  entry: ListedWorkspace | undefined,
  workspacesRead: boolean,
): void {
  const queryClient = useQueryClient();
  const pending = membershipChangePending(entry);
  const brains =
    accountId === null || entry === undefined ? null : shellQueries(accountId).brains(entry.id);
  useEffect(() => {
    if (brains === null) return;
    const { queryKey } = brains;
    const listKey = hashKey(queryKey);
    if (pending) {
      if (awaitedBrainLists.has(listKey)) return;
      awaitedBrainLists.add(listKey);
      noteRereads();
      return;
    }
    if (!workspacesRead || !awaitedBrainLists.has(listKey)) return;
    awaitedBrainLists.delete(listKey);
    noteRereads();
    const cached = queryClient.getQueryData(queryKey);
    const answered = (cached?.items.length ?? 0) > 0 || cached?.reopening === true;
    rereadOnce(listKey, () =>
      answered
        ? queryClient.invalidateQueries({ queryKey, exact: true })
        : queryClient.resetQueries({ queryKey, exact: true }),
    );
  });
}

export function useReopeningBrains(accountId: string, workspaceId: string): WorkspaceBrainsWait {
  const queries = shellQueries(accountId);
  const brainsQuery = queries.brains(workspaceId);
  const workspaces = useQuery({
    ...queries.workspaces(),
    refetchInterval: (read) => {
      const entry = read.state.data?.items.find((item) => item.id === workspaceId);
      return membershipChangePending(entry)
        ? settingUpPollInterval(read.state.status === 'error')
        : false;
    },
  });
  const entry = workspaces.data?.items.find((item) => item.id === workspaceId);
  const pending = membershipChangePending(entry);
  const listKey = hashKey(brainsQuery.queryKey);
  const rereading = useSyncExternalStore(subscribeRereads, () => rereadingBrainLists.has(listKey));
  const awaited = useSyncExternalStore(subscribeRereads, () => awaitedBrainLists.has(listKey));

  useAwaitedBrainList(accountId, entry, workspaces.isSuccess);

  const brains = useQuery(brainsQuery);
  if (pending || awaited || rereading) return 'membership';
  return brains.data?.reopening === true ? 'restoring' : null;
}
