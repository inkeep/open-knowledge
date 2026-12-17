import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { queryOptions, useQueries, useQuery } from '@tanstack/react-query';
import { useRouterState } from '@tanstack/react-router';
import { useEffect } from 'react';
import { routeOfBrainAddress } from '@/lib/app-route';
import { accountQueryPrefix, queryClient } from '@/lib/data/query-client';
import { isSameHash } from '@/lib/doc-hash';
import type { SharedFileTarget } from './shared-file-target';
import { shellQueries } from './shell-data';
import type { ShellWorkspace } from './shell-lists';
import { shellBrainPath } from './shell-paths';

export type SharedFile = Awaited<
  ReturnType<PublicApiClient['me']['sharedDocuments']['list']>
>['items'][number];

export interface GuestWorkspace {
  readonly workspaceId: string;
  readonly alias: string;
  readonly name: string;
  readonly files: readonly SharedFile[];
}

export type GuestWorkspaceAnswer =
  | { readonly kind: 'pending' }
  | { readonly kind: 'failed'; readonly retry: () => void }
  | { readonly kind: 'none' }
  | { readonly kind: 'guest'; readonly workspace: GuestWorkspace };

type SeenGuestWorkspace = Omit<GuestWorkspace, 'files'>;

export function filesInWorkspace(
  files: readonly SharedFile[],
  workspaceId: string,
): readonly SharedFile[] {
  return files.filter((file) => file.workspace.workspaceId === workspaceId);
}

export function guestWorkspaces(
  files: readonly SharedFile[],
  memberships: readonly ShellWorkspace[],
): readonly GuestWorkspace[] {
  const member = new Set(memberships.map((workspace) => workspace.workspaceId));
  const grouped = new Map<string, GuestWorkspace>();
  for (const file of files) {
    const { workspaceId, alias, name } = file.workspace;
    if (member.has(workspaceId)) continue;
    const known = grouped.get(workspaceId);
    grouped.set(workspaceId, {
      workspaceId,
      alias,
      name,
      files: known === undefined ? [file] : [...known.files, file],
    });
  }
  return [...grouped.values()];
}

function seenGuestWorkspacesOptions(accountId: string | null) {
  return queryOptions({
    queryKey: [
      accountId === null ? null : accountQueryPrefix(accountId),
      'seen-guest-workspaces',
    ] as const,
    queryFn: (): readonly SeenGuestWorkspace[] => [],
    initialData: (): readonly SeenGuestWorkspace[] => [],
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
  });
}

export function forgetGuestWorkspace(accountId: string, workspaceId: string): void {
  queryClient.setQueryData(seenGuestWorkspacesOptions(accountId).queryKey, (seen) =>
    seen?.filter((workspace) => workspace.workspaceId !== workspaceId),
  );
}

export function useSharedFiles(accountId: string | null): {
  readonly files: readonly SharedFile[];
  readonly status: 'pending' | 'failed' | 'ready';
  readonly retry: () => void;
} {
  const query = useQueries({
    queries: (accountId === null ? [] : [accountId]).map((id) => shellQueries(id).sharedFiles()),
  }).at(0);
  if (query === undefined) return { files: [], status: 'pending', retry: () => {} };
  return {
    files: query.data?.items ?? [],
    status: query.data !== undefined ? 'ready' : query.isError ? 'failed' : 'pending',
    retry: () => void query.refetch(),
  };
}

export function useGuestWorkspaces(
  accountId: string | null,
  memberships: readonly ShellWorkspace[] | null,
): readonly GuestWorkspace[] {
  const { files } = useSharedFiles(accountId);
  const guests = memberships === null ? [] : guestWorkspaces(files, memberships);
  const seenJson = JSON.stringify(
    guests.map(({ workspaceId, alias, name }) => ({ workspaceId, alias, name })),
  );
  useEffect(() => {
    const seen: readonly SeenGuestWorkspace[] = JSON.parse(seenJson);
    if (accountId === null || seen.length === 0) return;
    queryClient.setQueryData(seenGuestWorkspacesOptions(accountId).queryKey, (known = []) => {
      const merged = [
        ...known.filter(
          (workspace) => !seen.some((current) => current.workspaceId === workspace.workspaceId),
        ),
        ...seen,
      ];
      return JSON.stringify(merged) === JSON.stringify(known) ? known : merged;
    });
  }, [accountId, seenJson]);
  return guests;
}

export function useGuestWorkspace(
  accountId: string | null,
  alias: string | null,
  memberships: readonly ShellWorkspace[] | null,
): GuestWorkspaceAnswer {
  const shared = useSharedFiles(accountId);
  const guests = useGuestWorkspaces(accountId, memberships);
  const seen = useQuery({
    ...seenGuestWorkspacesOptions(accountId),
    enabled: accountId !== null,
  }).data;
  if (alias === null || accountId === null) return { kind: 'none' };
  if (memberships === null) return { kind: 'pending' };
  if (memberships.some((workspace) => workspace.alias === alias)) return { kind: 'none' };
  const current = guests.find((workspace) => workspace.alias === alias);
  if (current !== undefined) return { kind: 'guest', workspace: current };
  if (shared.status === 'pending') return { kind: 'pending' };
  if (shared.status === 'failed') return { kind: 'failed', retry: shared.retry };
  const remembered = seen.find((workspace) => workspace.alias === alias);
  return remembered === undefined
    ? { kind: 'none' }
    : { kind: 'guest', workspace: { ...remembered, files: [] } };
}

export function useIsSharedFileOpen(): (target: SharedFileTarget) => boolean {
  const href = useRouterState({ select: (state) => state.location.href });
  return (target) =>
    isSameHash(
      routeOfBrainAddress(
        shellBrainPath(target.workspace, target.brain),
        new URL(href, window.location.origin),
      ),
      `#${target.hash.replace(/^#/, '')}`,
    );
}
