import { type QueryKey, queryOptions, useQuery } from '@tanstack/react-query';
import { retryTransientOnceWhileOnline } from '@/lib/data/resource-error';
import { deriveMembersScreen } from '@/lib/data/settings-access';
import { readKey } from '@/lib/data/settings-keys';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import { someoneInvited } from '@/lib/onboarding-checklist-rules';
import { shellQueries, shellSettingsWriteHost } from './shell-data';

export type InviteProgress = 'invited' | 'nobody' | 'reading' | 'unreadable';

type InvitationFilter = { readonly sender?: 'me' };

function firstPageOptions<TPage>(
  queryKey: QueryKey,
  read: (signal: AbortSignal) => Promise<TPage>,
) {
  return queryOptions({
    queryKey,
    queryFn: ({ signal }) => read(signal),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}

function anotherMemberOptions(host: SettingsWriteHost, accountId: string, workspaceId: string) {
  const input = { workspaceId, status: 'active', limit: 2 } as const;
  return firstPageOptions(readKey(accountId, ['workspaces', 'members', 'list'], input), (signal) =>
    host.accountApi.workspaces.members.list(input, { signal }),
  );
}

function pendingInvitationOptions(
  host: SettingsWriteHost,
  accountId: string,
  workspaceId: string,
  filter: InvitationFilter,
) {
  const input = { workspaceId, ...filter, status: 'pending', limit: 1 } as const;
  return firstPageOptions(
    readKey(accountId, ['workspaces', 'invitations', 'list'], input),
    (signal) => host.accountApi.workspaces.invitations.list(input, { signal }),
  );
}

export function useWorkspaceInviteProgress(
  accountId: string,
  workspaceId: string,
  enabled: boolean,
): InviteProgress {
  const host = shellSettingsWriteHost(accountId);
  const entry = useQuery(shellQueries(accountId).workspaces()).data?.items.find(
    (item) => item.id === workspaceId,
  );
  const reading = enabled && entry !== undefined;
  const managed = entry !== undefined && deriveMembersScreen(entry).kind === 'managed';
  const members = useQuery({
    ...anotherMemberOptions(host, accountId, workspaceId),
    enabled: reading,
  });
  const invitations = useQuery({
    ...pendingInvitationOptions(host, accountId, workspaceId, managed ? {} : { sender: 'me' }),
    enabled: reading,
  });
  const proven = someoneInvited({
    you: accountId,
    members: members.data?.items ?? [],
    invitations: invitations.data?.items ?? [],
  });
  if (proven) return 'invited';
  if (members.data !== undefined && invitations.data !== undefined) return 'nobody';
  if (members.isPending || invitations.isPending) return 'reading';
  return 'unreadable';
}
