import { useIsMutating, useQuery } from '@tanstack/react-query';
import type { RefObject } from 'react';
import { Dialog } from '@/components/ui/base-dialog';
import { deriveMembersScreen } from '@/lib/data/settings-access';
import {
  workspaceActiveMembersReadOptions,
  workspaceInvitationsReadOptions,
  workspaceSentInvitationsReadOptions,
} from '@/lib/data/settings-reads';
import { invitationCreation, workspaceActionKey } from '@/lib/data/workspace-actions';
import { triggerOrArrivalHeading } from '@/settings/kit/arrival-focus';
import {
  type InviteRoster,
  unreadRoster,
  WorkspaceInviteForm,
} from '@/settings/sections/WorkspaceInviteDialog';
import { shellQueries, shellSettingsWriteHost } from './shell-data';

export function ShellInviteDialog({
  accountId,
  accountEmail,
  workspaceId,
  open,
  onOpenChange,
  returnFocusRef,
}: {
  accountId: string;
  accountEmail: string;
  workspaceId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
}) {
  const host = shellSettingsWriteHost(accountId);
  const scope = { layer: 'workspace', accountId, workspaceId } as const;
  const workspaces = useQuery(shellQueries(accountId).workspaces());
  const entry = workspaces.data?.items.find((item) => item.id === workspaceId);
  const managed = entry !== undefined && deriveMembersScreen(entry).kind === 'managed';
  const members = useQuery({
    ...workspaceActiveMembersReadOptions(async () => host, scope),
    enabled: open && entry !== undefined,
  });
  const invitations = useQuery({
    ...workspaceInvitationsReadOptions(host, scope),
    enabled: open && managed,
  });
  const sentInvitations = useQuery({
    ...workspaceSentInvitationsReadOptions(host, scope),
    enabled: open && entry !== undefined && !managed,
  });
  const sending = useIsMutating({ mutationKey: workspaceActionKey(invitationCreation, scope) }) > 0;
  if (entry === undefined) return null;
  const close = () => onOpenChange(false);
  const reads = managed ? [members, invitations] : [members, sentInvitations];
  const roster: InviteRoster = managed
    ? members.data === undefined || invitations.data === undefined
      ? unreadRoster(reads)
      : {
          kind: 'ready',
          members: members.data.items,
          invitations: invitations.data.items,
        }
    : members.data === undefined || sentInvitations.data === undefined
      ? unreadRoster(reads)
      : {
          kind: 'ready',
          members: members.data.items,
          invitations: sentInvitations.data.items,
        };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && sending) return;
        onOpenChange(next);
      }}
    >
      <WorkspaceInviteForm
        host={host}
        scope={scope}
        workspace={entry}
        roster={roster}
        ownEmail={accountEmail}
        returningEmail={null}
        finalFocus={() => triggerOrArrivalHeading(returnFocusRef.current)}
        sent={close}
        failed={close}
      />
    </Dialog>
  );
}
