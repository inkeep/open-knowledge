import { useQuery } from '@tanstack/react-query';
import { type JoinRow, rowWorkspaceId, splitInvitationsForYou } from '@/lib/invitations-for-you';
import type { JoinedInvitation } from '@/lib/invitations-for-you-actions';
import { shellQueries } from './shell-data';
import type { ShellWorkspace } from './shell-lists';

export interface JoinableWorkspaces {
  readonly offered: number;
  readonly available: readonly JoinRow[];
}

export function useJoinableWorkspaces(
  accountId: string | null,
  joining: readonly JoinedInvitation[],
  workspaces: readonly ShellWorkspace[] | null,
): JoinableWorkspaces | null {
  const queries = shellQueries(accountId ?? '');
  const signedIn = accountId !== null;
  const invitations = useQuery({ ...queries.invitationsForYou(), enabled: signedIn });
  const company = useQuery({ ...queries.companyWorkspaces(), enabled: signedIn });
  if (!signedIn || invitations.data === undefined || company.data === undefined) return null;
  const joinedOrJoining = new Set(
    [...joining, ...(workspaces ?? [])].map((workspace) => workspace.workspaceId),
  );
  const { joinRows } = splitInvitationsForYou(invitations.data.items, company.data.items);
  return {
    offered: joinRows.length,
    available: joinRows.filter((row) => !joinedOrJoining.has(rowWorkspaceId(row))),
  };
}
