import { Trans } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { PlusIcon } from 'lucide-react';
import { useEffect } from 'react';
import { useFailureToast } from '@/components/failure-toast';
import { useJoinFailureText } from '@/components/setup/join-failure-text';
import { Button } from '@/components/ui/base-button';
import { Spinner } from '@/components/ui/spinner';
import { type JoinRow, rowWorkspaceId } from '@/lib/invitations-for-you';
import { useWorkspacesBeingJoined } from '@/lib/invitations-for-you-actions';
import { useGuestWorkspace } from './shared-files';
import { shellQueries, skippedAccountQuery, useSignedInAccount } from './shell-data';
import { shellWorkspaces } from './shell-lists';
import {
  acknowledgeTopBarJoinFailure,
  joinFromTopBar,
  useTopBarJoinFailure,
  useTopBarJoins,
} from './top-bar-join';
import { useJoinableWorkspaces } from './use-joinable-workspaces';
import { useShellListLocation } from './use-shell-location';

interface TopBarJoinOffer {
  readonly accountId: string;
  readonly row: JoinRow;
  readonly joining: boolean;
  readonly hasWorkspace: boolean;
}

export function useTopBarJoinOffer(): TopBarJoinOffer | null {
  const accountId = useSignedInAccount().data?.id ?? null;
  const { route } = useShellListLocation(accountId);
  const workspacesRead =
    accountId === null ? skippedAccountQuery : shellQueries(accountId).workspaces();
  const listed = useQuery({ ...workspacesRead, enabled: accountId !== null }).data;
  const workspaces = accountId === null || listed === undefined ? null : shellWorkspaces(listed);
  const invitationsJoining = useWorkspacesBeingJoined(accountId, workspacesRead.queryKey);
  const guest = useGuestWorkspace(accountId, route.workspaceAlias, workspaces);
  const joinable = useJoinableWorkspaces(accountId, invitationsJoining, workspaces);
  const joins = useTopBarJoins(accountId);
  if (accountId === null || workspaces === null) return null;
  const shownWorkspaceId =
    guest.kind === 'guest'
      ? guest.workspace.workspaceId
      : (workspaces.find((workspace) => workspace.alias === route.workspaceAlias)?.workspaceId ??
        null);
  const joiningHere = shownWorkspaceId === null ? null : (joins.get(shownWorkspaceId) ?? null);
  const offered =
    guest.kind === 'guest'
      ? joinable?.available.find((row) => rowWorkspaceId(row) === shownWorkspaceId)
      : undefined;
  const row = joiningHere ?? offered;
  if (row === undefined) return null;
  return { accountId, row, joining: joiningHere !== null, hasWorkspace: workspaces.length > 0 };
}

export function useTopBarJoinFailureToast(): void {
  const failure = useTopBarJoinFailure();
  useFailureToast(useJoinFailureText(failure), 'toast');
  useEffect(() => {
    if (failure !== null) acknowledgeTopBarJoinFailure(failure);
  }, [failure]);
}

export function ShellJoinWorkspaceButton() {
  const router = useRouter();
  const offer = useTopBarJoinOffer();
  if (offer === null) return null;
  const { accountId, row, joining, hasWorkspace } = offer;

  const join = () => {
    if (hasWorkspace) void joinFromTopBar(router, accountId, row);
    else void router.navigate({ to: '/setup', search: { join: rowWorkspaceId(row) } });
  };

  return (
    <Button
      type="button"
      size="sm"
      disabled={joining}
      focusableWhenDisabled
      aria-busy={joining}
      onClick={join}
      data-testid="top-bar-join-workspace"
      data-top-bar-join={rowWorkspaceId(row)}
    >
      {joining ? (
        <Spinner aria-hidden="true" data-icon="inline-start" />
      ) : (
        <PlusIcon aria-hidden="true" data-icon="inline-start" />
      )}
      <span>{joining ? <Trans>Joining</Trans> : <Trans>Join workspace</Trans>}</span>
    </Button>
  );
}
