import {
  assignableRolesOf,
  can,
  classifyPublicApiError,
  decodeRefusal,
  // oxlint-disable-next-line ok/no-workspace-role-parse -- removal notice: your own highest role decides whether you take over a removed Owner's brains
  highestWorkspaceRole,
  type OpenEnum,
  type PublicApiOutputs,
  // oxlint-disable-next-line ok/no-workspace-role-parse -- removal notice: your own highest role decides whether you take over a removed Owner's brains
  parseWorkspaceRoles,
  readMemberCapabilities,
  whyNot,
} from '@inkeep/openknowledge-core/public-api';
import { WORKSPACE_ROLES } from '@inkeep/openknowledge-core/public-api-values';
import { msg, plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { hashKey, useIsMutating, useMutation, useQuery } from '@tanstack/react-query';
import { MoreHorizontalIcon } from 'lucide-react';
import { type ReactNode, type Ref, type RefObject, useRef, useState } from 'react';
import { SETTING_UP_POLL_MS, settingUpPollInterval } from '@/cloud-web/workspace-home-state';
import {
  Confirmation,
  type ConfirmationCopy,
  ConfirmationDialog,
  ConfirmationDialogContent,
} from '@/components/confirmation/confirmation';
import {
  type ConfirmationRequest,
  confirmationReturnFocus,
  useConfirmationRequest,
} from '@/components/confirmation/confirmation-request';
import { renderEntityName, renderEntityNameList } from '@/components/entity-name';
import { MembershipPendingNotice } from '@/components/MembershipPendingNotice';
import {
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { Button } from '@/components/ui/base-button';
import { Dialog } from '@/components/ui/base-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { TableBody, TableCell, TableRow } from '@/components/ui/table';
import { useNarrowViewport } from '@/hooks/use-narrow-viewport';
import { sharesEveryBrain } from '@/lib/data/brain-sharing';
import { offersCompanyAccess, workspaceSettingsAccess } from '@/lib/data/settings-access';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import {
  workspaceActiveMembersReadOptions,
  workspaceBrainsReadOptions,
  workspaceCompanyDomainsReadOptions,
  workspaceInvitationsReadOptions,
  workspaceRosterReadOptions,
  workspaceSentInvitationsReadOptions,
} from '@/lib/data/settings-reads';
import {
  type SettingsConfirmation,
  type SettingsWriteHost,
  workspaceMemberRolePath,
  workspaceMemberRoleWrite,
} from '@/lib/data/settings-write';
import { useCommittedSetting } from '@/lib/data/use-settings-write';
import {
  invitationCreation,
  memberRemoval,
  type SentInvitationTarget,
  WorkspaceActionError,
  workspaceActionKey,
  workspaceActionOptions,
} from '@/lib/data/workspace-actions';
import {
  classifyRoleChange,
  holdsOtherWorkspaceRoles,
  memberWorkspaceRole,
  type RoleChangeCopy,
} from '@/lib/data/workspace-role';
import { namedMessage, type ProseMessage } from '@/lib/named-message';
import { REASON_COPY } from '@/lib/reason-copy';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { compareTimes } from '@/lib/time';
import { toast } from '@/lib/toast';
import {
  CompactWorkspaceInvitationCells,
  SettingsInvitationPersonCell,
} from '@/settings/kit/settings-invitation-person-cell';
import {
  SettingsListFinder,
  SettingsListFinderBar,
  SettingsListFinderResults,
  SettingsListFinderSearch,
  useSettingsListFinderMatch,
} from '@/settings/kit/settings-list-finder';
import { SettingsMemberRole } from '@/settings/kit/settings-member-role';
import {
  SettingsMembersTable,
  SettingsMembersTableActionsHead,
  SettingsMembersTableNameHead,
  SettingsMembersTablePerson,
  SettingsMembersTableRoleHead,
  selfFirstThenName,
} from '@/settings/kit/settings-members-table';
import { SettingsSavedCheck, SettingsStatusLine } from '@/settings/kit/settings-row';
import { useSettingsSavedWrite } from '@/settings/kit/settings-row-write';
import {
  SettingsSectionLayout,
  SettingsSectionStack,
} from '@/settings/kit/settings-section-layout';
import { SettingsTableHeader, SettingsTableSkeleton } from '@/settings/kit/settings-table';
import { SettingsSearchLoading } from '@/settings/search/settings-search';
import type { SettingsSectionProblem } from './BrainGeneralSection';
import { InvitationCancellation, InvitationRowActions } from './invitation-row-actions';
import { WorkspaceCompanyAccess } from './WorkspaceCompanyAccess';
import { type InviteRoster, unreadRoster, WorkspaceInviteForm } from './WorkspaceInviteDialog';
import { WorkspaceLeaveFlow } from './WorkspaceLeaveFlow';

type WorkspaceEntry = PublicApiOutputs['workspaces']['list']['items'][number];
type WorkspaceMember = PublicApiOutputs['workspaces']['members']['list']['items'][number];
type ListedPerson = WorkspaceMember['user'];
type ListedInvitation = PublicApiOutputs['workspaces']['invitations']['list']['items'][number];
type WorkspaceInvitation = Extract<ListedInvitation, { readonly kind: 'workspace' }>;
type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

const OPEN_INVITATION_STATUSES: readonly string[] = ['pending', 'expired'];

export interface WorkspaceMembersSectionProps {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'workspace'>;
  readonly entry: WorkspaceEntry;
  readonly location: string;
  readonly open: () => void;
  readonly unavailable: (problem: SettingsSectionProblem) => ReactNode;
  readonly companyDomain: string | null;
  readonly left: (remaining: readonly WorkspaceEntry[]) => void;
}

function isWorkspaceInvitation(invitation: ListedInvitation): invitation is WorkspaceInvitation {
  return invitation.kind === 'workspace';
}

function workspaceMemberOrder(accountId: string) {
  const comparePeople = selfFirstThenName(accountId);
  return (a: WorkspaceMember, b: WorkspaceMember) => comparePeople(a.user, b.user);
}

function membersMembershipPending(members: readonly WorkspaceMember[] | undefined): boolean {
  return (
    members?.some((member) => {
      const capabilities = readMemberCapabilities(member.capabilities);
      return (
        whyNot(capabilities, 'changeRole').includes('membership_pending') ||
        whyNot(capabilities, 'remove').includes('membership_pending')
      );
    }) ?? false
  );
}

export function WorkspaceMembersPlaceholder() {
  return (
    <SettingsSearchLoading>
      <div aria-busy="true" className="flex flex-col gap-6">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <Skeleton className="h-8 w-full" />
        <SettingsTableSkeleton avatars />
      </div>
    </SettingsSearchLoading>
  );
}

export function WorkspaceMembersSection({
  host,
  scope,
  entry,
  location,
  open,
  unavailable,
  companyDomain,
  left,
}: WorkspaceMembersSectionProps) {
  const searchBox = useRef<HTMLInputElement>(null);
  const invitation = useConfirmationRequest<WorkspaceMember | null>();
  const removal = useConfirmationRequest<WorkspaceMember>();
  const leaving = useConfirmationRequest<null>();
  const roleChange = useConfirmationRequest<RoleChangeRequest>();
  const cancellation = useConfirmationRequest<SentInvitationTarget>();
  const members = useQuery({
    ...workspaceRosterReadOptions(host, scope),
    refetchInterval: ({ state }) =>
      membersMembershipPending(state.data?.items)
        ? settingUpPollInterval(state.status === 'error')
        : false,
  });
  const invitations = useQuery(workspaceInvitationsReadOptions(host, scope));
  const access = workspaceSettingsAccess(entry);
  const canManageCompanyAccess = offersCompanyAccess(entry);
  const domains = useQuery({
    ...workspaceCompanyDomainsReadOptions(host, scope),
    enabled: canManageCompanyAccess,
  });
  const brains = useQuery({
    ...workspaceBrainsReadOptions(host, scope),
    enabled: access.allowsAction('workspaces.invitations.resend'),
  });
  if (members.data === undefined || invitations.data === undefined)
    return members.isError || invitations.isError ? (
      unavailable({
        retry: () => {
          void members.refetch();
          void invitations.refetch();
        },
      })
    ) : (
      <WorkspaceMembersPlaceholder />
    );
  if (canManageCompanyAccess && !domains.isFetched) return <WorkspaceMembersPlaceholder />;
  const roster = members.data.items;
  const canInvite = access.allowsAction('workspaces.invitations.create');
  const canResend = access.allowsAction('workspaces.invitations.resend');
  const canRevoke = access.allowsAction('workspaces.invitations.delete');
  const controls: MemberControls = {
    host,
    scope,
    location,
    open,
    remove: removal.ask,
    confirmRole: roleChange.ask,
    inviteAgain: canInvite ? invitation.ask : null,
    leave: entry.kind === 'team' ? (trigger) => leaving.ask(null, trigger) : null,
    invitationActions:
      canResend || canRevoke
        ? (invitation, name) => (
            <InvitationRowActions
              host={host}
              scope={scope}
              invitation={{ invitationId: invitation.id, email: invitation.email }}
              name={name}
              choices={{
                copy: invitation.status !== 'expired',
                resend:
                  canResend &&
                  sharesEveryBrain(
                    invitation.brains.map((brain) => brain.brainId),
                    brains.data?.items,
                  ),
                cancel: canRevoke
                  ? (trigger) =>
                      cancellation.ask(
                        { invitationId: invitation.id, email: invitation.email },
                        trigger,
                      )
                  : null,
              }}
            />
          )
        : null,
  };
  return (
    <SettingsSectionStack>
      {canManageCompanyAccess ? (
        <WorkspaceCompanyAccess
          host={host}
          scope={scope}
          domains={domains}
          companyDomain={companyDomain}
          fallbackFocus={searchBox}
        />
      ) : null}
      <SettingsSectionLayout entry="members.people" searchUnit="whole" hideTitle>
        <SettingsListFinder>
          <SettingsListFinderBar>
            <MemberSearch ref={searchBox} />
            {canInvite ? (
              <Button onClick={(event) => invitation.ask(null, event.currentTarget)}>
                <Trans>Invite</Trans>
              </Button>
            ) : null}
          </SettingsListFinderBar>
          {membersMembershipPending(roster) ? <MembershipPendingNotice /> : null}
          <MembersTable
            accountId={scope.accountId}
            members={roster}
            invitations={invitations.data.items}
            now={invitations.dataUpdatedAt}
            controls={controls}
          />
        </SettingsListFinder>
      </SettingsSectionLayout>
      {invitation.request === null ? null : (
        <InviteMember
          key={invitation.request.attempt}
          host={host}
          scope={scope}
          workspace={entry}
          searchBox={searchBox}
          roster={{
            kind: 'ready',
            members: roster.filter((member) => member.status === 'active'),
            invitations: invitations.data.items,
          }}
          ownEmail={
            roster.find((member) => member.user.userId === scope.accountId)?.user.email ?? null
          }
          request={invitation.request}
          close={invitation.close}
          settle={invitation.settle}
        />
      )}
      {roleChange.request === null ? null : (
        <RoleChangeConfirmation
          key={roleChange.request.attempt}
          request={roleChange.request}
          workspaceName={entry.name}
          afterGone={searchBox}
          close={roleChange.close}
        />
      )}
      {cancellation.request === null ? null : (
        <InvitationCancellationConfirmation
          key={cancellation.request.attempt}
          host={host}
          scope={scope}
          request={cancellation.request}
          afterCancel={searchBox}
          close={cancellation.close}
          settle={cancellation.settle}
        />
      )}
      {removal.request === null ? null : (
        <MemberRemovalConfirmation
          key={removal.request.attempt}
          host={host}
          scope={scope}
          request={removal.request}
          workspaceName={entry.name}
          takesOverBrains={highestWorkspaceRole(parseWorkspaceRoles(entry.role)) === 'owner'}
          afterRemoval={searchBox}
          close={removal.close}
          settle={removal.settle}
        />
      )}
      <WorkspaceLeaveFlow
        host={host}
        accountId={scope.accountId}
        entry={entry}
        request={leaving.request}
        close={leaving.close}
        left={left}
        fallbackFocus={searchBox}
      />
    </SettingsSectionStack>
  );
}

export interface WorkspaceMemberDirectorySectionProps {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'workspace'>;
  readonly entry: WorkspaceEntry;
  readonly unavailable: (problem: SettingsSectionProblem) => ReactNode;
  readonly left: (remaining: readonly WorkspaceEntry[]) => void;
}

function directoryMembershipPending(error: Error | null): boolean {
  if (error === null) return false;
  const failure = classifyPublicApiError(error);
  return (
    failure.source === 'api' &&
    failure.kind === 'unavailable' &&
    decodeRefusal(failure.data).reason === 'membership_pending'
  );
}

export function WorkspaceMemberDirectorySection({
  host,
  scope,
  entry,
  unavailable,
  left,
}: WorkspaceMemberDirectorySectionProps) {
  const searchBox = useRef<HTMLInputElement>(null);
  const leaving = useConfirmationRequest<null>();
  const invitation = useConfirmationRequest<null>();
  const options = workspaceActiveMembersReadOptions(async () => host, scope);
  const directory = useQuery({
    ...options,
    refetchInterval: ({ state }) =>
      directoryMembershipPending(state.error) ? SETTING_UP_POLL_MS : false,
  });
  const key = hashKey(options.queryKey);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const refused = directoryMembershipPending(directory.failureReason ?? directory.error);
  const pending = refused || (pendingKey === key && directory.isFetching);
  const nextPendingKey = pending ? key : null;
  if (nextPendingKey !== pendingKey) setPendingKey(nextPendingKey);
  const sentInvitations = useQuery({
    ...workspaceSentInvitationsReadOptions(host, scope),
    enabled: invitation.request !== null,
  });
  if (directory.data === undefined)
    return pending ? (
      <MembershipPendingNotice />
    ) : directory.isError ? (
      unavailable({ retry: () => void directory.refetch() })
    ) : (
      <WorkspaceMembersPlaceholder />
    );
  const canInvite =
    entry.kind === 'team' &&
    workspaceSettingsAccess(entry).allowsAction('workspaces.invitations.create');
  return (
    <SettingsSectionStack>
      <SettingsSectionLayout entry="members.people" searchUnit="whole" hideTitle>
        <SettingsListFinder>
          <SettingsListFinderBar>
            <MemberSearch ref={searchBox} />
            {canInvite ? (
              <Button onClick={(event) => invitation.ask(null, event.currentTarget)}>
                <Trans>Invite</Trans>
              </Button>
            ) : null}
          </SettingsListFinderBar>
          {pending ? <MembershipPendingNotice /> : null}
          <MemberDirectoryTable
            people={directory.data.items}
            accountId={scope.accountId}
            leave={entry.kind === 'team' ? (trigger) => leaving.ask(null, trigger) : null}
          />
        </SettingsListFinder>
      </SettingsSectionLayout>
      {invitation.request === null ? null : (
        <InviteMember
          key={invitation.request.attempt}
          host={host}
          scope={scope}
          workspace={entry}
          searchBox={searchBox}
          roster={
            sentInvitations.data === undefined
              ? unreadRoster([sentInvitations])
              : {
                  kind: 'ready',
                  members: directory.data.items,
                  invitations: sentInvitations.data.items,
                }
          }
          ownEmail={
            directory.data.items.find((person) => person.user.userId === scope.accountId)?.user
              .email ?? null
          }
          request={invitation.request}
          close={invitation.close}
          settle={invitation.settle}
        />
      )}
      <WorkspaceLeaveFlow
        host={host}
        accountId={scope.accountId}
        entry={entry}
        request={leaving.request}
        close={leaving.close}
        left={left}
        fallbackFocus={searchBox}
      />
    </SettingsSectionStack>
  );
}

interface RoleChangeRequest {
  readonly name: string;
  readonly role: WorkspaceRole;
  readonly from: WorkspaceRole | null;
  readonly copy: RoleChangeCopy;
  readonly confirm: () => void;
}

interface MemberControls {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'workspace'>;
  readonly location: string;
  readonly open: () => void;
  readonly remove: (member: WorkspaceMember, trigger: HTMLElement | null) => void;
  readonly confirmRole: (request: RoleChangeRequest, trigger: HTMLElement | null) => void;
  readonly leave: ((trigger: HTMLElement | null) => void) | null;
  readonly inviteAgain: ((member: WorkspaceMember, trigger: HTMLElement | null) => void) | null;
  readonly invitationActions: ((invitation: WorkspaceInvitation, name: string) => ReactNode) | null;
}

function useRoleLabel(): (role: OpenEnum<WorkspaceRole> | null) => string {
  const { t } = useLingui();
  return (role) => {
    switch (WORKSPACE_ROLES.find((known) => known === role)) {
      case 'owner':
        return t`Owner`;
      case 'admin':
        return t`Admin`;
      case 'member':
        return t`Member`;
      case undefined:
        return '';
    }
  };
}

function MemberSearch({ ref }: { readonly ref?: Ref<HTMLInputElement> }) {
  const { t } = useLingui();
  return <SettingsListFinderSearch ref={ref} label={t`Find a member`} />;
}

function MemberResults({
  found,
  children,
}: {
  readonly found: boolean;
  readonly children: ReactNode;
}) {
  const { t } = useLingui();
  return (
    <SettingsListFinderResults found={found} emptyLabel={t`No matching members`}>
      {children}
    </SettingsListFinderResults>
  );
}

function MembersTable({
  accountId,
  members,
  invitations,
  now,
  controls,
}: {
  readonly accountId: string;
  readonly members: readonly WorkspaceMember[];
  readonly invitations: readonly ListedInvitation[];
  readonly now: number;
  readonly controls: MemberControls;
}) {
  const matches = useSettingsListFinderMatch();
  const roleLabel = useRoleLabel();
  const narrow = useNarrowViewport();
  const shownMembers = members
    .filter((member) => member.status === 'active' && matches(member.user.name, member.user.email))
    .sort(workspaceMemberOrder(accountId));
  const removedMembers = new Map(
    members
      .filter((member) => member.status === 'removed')
      .map(({ user }) => [user.email.toLowerCase(), user]),
  );
  const openInvitations = invitations
    .filter(isWorkspaceInvitation)
    .filter((invitation) => OPEN_INVITATION_STATUSES.includes(invitation.status));
  const invitedEmails = new Set(
    openInvitations.map((invitation) => invitation.email.toLowerCase()),
  );
  const shownInvitations = openInvitations
    .filter((invitation) =>
      matches(invitation.email, removedMembers.get(invitation.email.toLowerCase())?.name ?? ''),
    )
    .sort((a, b) => compareTimes(b.createdAt, a.createdAt));
  const shownDeactivated = members
    .filter(
      (member) =>
        member.status === 'removed' &&
        !invitedEmails.has(member.user.email.toLowerCase()) &&
        matches(member.user.name, member.user.email),
    )
    .sort(workspaceMemberOrder(accountId));
  const shownUnclassified = members
    .filter(
      (member) =>
        member.status !== 'active' &&
        member.status !== 'removed' &&
        matches(member.user.name, member.user.email),
    )
    .sort(workspaceMemberOrder(accountId));
  return (
    <MemberResults
      found={
        shownMembers.length > 0 ||
        shownInvitations.length > 0 ||
        shownDeactivated.length > 0 ||
        shownUnclassified.length > 0
      }
    >
      <SettingsMembersTable caption={<Trans>Members</Trans>} accountId={accountId}>
        <SettingsTableHeader>
          <SettingsMembersTableNameHead />
          <SettingsMembersTableRoleHead />
          <SettingsMembersTableActionsHead />
        </SettingsTableHeader>
        <TableBody>
          {shownMembers.map((member) => (
            <ManagedMemberRow
              key={member.user.userId}
              member={member}
              accountId={accountId}
              controls={controls}
            />
          ))}
          {shownInvitations.map((invitation) => {
            const member = removedMembers.get(invitation.email.toLowerCase());
            const name = member?.name || invitation.email;
            return (
              <TableRow noHover key={invitation.id}>
                {narrow ? (
                  <CompactWorkspaceInvitationCells
                    invitation={invitation}
                    person={member}
                    name={name}
                    now={now}
                    roleLabel={roleLabel(invitation.workspaceRole)}
                  />
                ) : (
                  <>
                    <SettingsInvitationPersonCell
                      invitation={invitation}
                      person={member}
                      name={name}
                      now={now}
                    />
                    <TableCell>
                      <SettingsMemberRole label={roleLabel(invitation.workspaceRole)} />
                    </TableCell>
                  </>
                )}
                <TableCell>{controls.invitationActions?.(invitation, name)}</TableCell>
              </TableRow>
            );
          })}
          {shownUnclassified.map((member) => (
            <MemberRow
              key={member.user.userId}
              member={member.user}
              role={roleLabel(member.role)}
              actionsColumn
              leave={null}
            />
          ))}
          {shownDeactivated.map((member) => (
            <DeactivatedMemberRow
              key={member.user.userId}
              member={member}
              inviteAgain={controls.inviteAgain}
            />
          ))}
        </TableBody>
      </SettingsMembersTable>
    </MemberResults>
  );
}

function DeactivatedMemberRow({
  member,
  inviteAgain,
}: {
  readonly member: WorkspaceMember;
  readonly inviteAgain: MemberControls['inviteAgain'];
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <TableRow noHover>
      <SettingsMembersTablePerson member={member.user} deactivated />
      <TableCell />
      <TableCell>
        <MemberActions
          name={member.user.name || member.user.email}
          trigger={trigger}
          remove={null}
          leave={null}
          inviteAgain={inviteAgain === null ? null : () => inviteAgain(member, trigger.current)}
        />
      </TableCell>
    </TableRow>
  );
}

function MemberDirectoryTable({
  people,
  accountId,
  leave,
}: {
  readonly people: readonly WorkspaceMember[];
  readonly accountId: string;
  readonly leave: ((trigger: HTMLElement | null) => void) | null;
}) {
  const matches = useSettingsListFinderMatch();
  const roleLabel = useRoleLabel();
  const shown = people
    .filter((person) => matches(person.user.name, person.user.email))
    .sort(workspaceMemberOrder(accountId));
  return (
    <MemberResults found={shown.length > 0}>
      <SettingsMembersTable caption={<Trans>Members</Trans>} accountId={accountId}>
        <SettingsTableHeader>
          <SettingsMembersTableNameHead />
          <SettingsMembersTableRoleHead />
          {leave === null ? null : <SettingsMembersTableActionsHead />}
        </SettingsTableHeader>
        <TableBody>
          {shown.map((person) => (
            <MemberRow
              key={person.user.userId}
              member={person.user}
              role={roleLabel(person.role)}
              actionsColumn={leave !== null}
              leave={person.user.userId === accountId ? leave : null}
            />
          ))}
        </TableBody>
      </SettingsMembersTable>
    </MemberResults>
  );
}

function MemberRow({
  member,
  role,
  actionsColumn,
  leave,
}: {
  readonly member: ListedPerson;
  readonly role: string;
  readonly actionsColumn: boolean;
  readonly leave: ((trigger: HTMLElement | null) => void) | null;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const name = member.name || member.email;
  return (
    <TableRow noHover>
      <SettingsMembersTablePerson member={member} />
      <TableCell>
        <SettingsMemberRole label={role} />
      </TableCell>
      {actionsColumn ? (
        <TableCell>
          {leave === null ? null : (
            <MemberActions
              inviteAgain={null}
              name={name}
              trigger={trigger}
              remove={null}
              leave={() => leave(trigger.current)}
            />
          )}
        </TableCell>
      ) : null}
    </TableRow>
  );
}

function useRoleChangedMessage(): (
  name: string,
  role: WorkspaceRole,
  self: boolean,
) => SettingsConfirmation {
  const { t } = useLingui();
  return (name, role, self) => {
    switch (role) {
      case 'owner':
        return renderLocalizedMessage(msg({ message: '{name} is now an Owner' }), {
          name: renderEntityName(name),
        });
      case 'admin':
        return self
          ? t`You're now an Admin`
          : renderLocalizedMessage(msg({ message: '{name} is now an Admin' }), {
              name: renderEntityName(name),
            });
      case 'member':
        return self
          ? t`You're now a Member`
          : renderLocalizedMessage(msg({ message: '{name} is now a Member' }), {
              name: renderEntityName(name),
            });
    }
  };
}

function ManagedMemberRow({
  member,
  accountId,
  controls,
}: {
  readonly member: WorkspaceMember;
  readonly accountId: string;
  readonly controls: MemberControls;
}) {
  const { t } = useLingui();
  const roleChanged = useRoleChangedMessage();
  const trigger = useRef<HTMLButtonElement>(null);
  const actionsTrigger = useRef<HTMLButtonElement>(null);
  const name = member.user.name || member.user.email;
  const self = member.user.userId === accountId;
  const leave = controls.leave;
  const workspaceName = controls.location;
  const write = useSettingsSavedWrite(controls.host, workspaceMemberRoleWrite, controls.scope, {
    setting: t`Role of ${name}`,
    location: workspaceName,
    open: controls.open,
    describeFailure: (failure) => {
      if (failure.kind !== 'declined') return undefined;
      switch (failure.refusal.reason) {
        case 'last_owner':
          return t(REASON_COPY.last_owner());
        case 'member_removed':
          return t(REASON_COPY.member_removed(name));
        default:
          return undefined;
      }
    },
  });
  const committed = useCommittedSetting(
    workspaceMemberRoleWrite,
    controls.scope,
    workspaceMemberRolePath(member.user.userId),
  );
  const heldRole = memberWorkspaceRole(member.role);
  const shown = WORKSPACE_ROLES.find((role) => role === committed) ?? heldRole;
  const capabilities = readMemberCapabilities(member.capabilities);
  const holdsOtherRoles = holdsOtherWorkspaceRoles(member);
  const offered = can(capabilities, 'changeRole')
    ? WORKSPACE_ROLES.filter(
        (role) => role === heldRole || assignableRolesOf(member.capabilities).includes(role),
      )
    : [];
  const roles = offered.some((role) => role !== heldRole) ? offered : [];
  const changeRole = (role: WorkspaceRole) => {
    const change = classifyRoleChange({ self, from: shown, holdsOtherRoles, to: role });
    const intent = { userId: member.user.userId, role };
    const confirmation = roleChanged(name, role, self);
    switch (change.kind) {
      case 'unchanged':
        return;
      case 'apply':
        write.commit(intent, { confirmation });
        return;
      case 'confirm':
        controls.confirmRole(
          {
            name,
            role,
            from: shown,
            copy: change.copy,
            confirm: () => write.commit(intent, { confirmation }),
          },
          trigger.current,
        );
    }
  };
  return (
    <TableRow noHover>
      <SettingsMembersTablePerson member={member.user} />
      <TableCell>
        <span className="flex flex-col gap-0.5">
          <span className="flex items-center gap-1.5">
            <MemberRoleMenu
              name={name}
              trigger={trigger}
              roles={roles}
              current={shown}
              checked={holdsOtherRoles ? null : shown}
              busy={write.saving}
              changeRole={changeRole}
            />
            <SettingsSavedCheck status={write.status} />
          </span>
          <SettingsStatusLine status={write.status} />
        </span>
      </TableCell>
      <TableCell>
        <MemberActions
          inviteAgain={null}
          name={name}
          trigger={actionsTrigger}
          remove={
            can(capabilities, 'remove')
              ? () => controls.remove(member, actionsTrigger.current)
              : null
          }
          leave={self && leave !== null ? () => leave(actionsTrigger.current) : null}
        />
      </TableCell>
    </TableRow>
  );
}

function InviteMember({
  host,
  scope,
  workspace,
  searchBox,
  roster,
  ownEmail,
  request,
  close,
  settle,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'workspace'>;
  readonly workspace: Pick<WorkspaceEntry, 'name' | 'billing' | 'plan' | 'trial' | 'capabilities'>;
  readonly searchBox: RefObject<HTMLInputElement | null>;
  readonly roster: InviteRoster;
  readonly ownEmail: string | null;
  readonly request: ConfirmationRequest<WorkspaceMember | null>;
  readonly close: () => void;
  readonly settle: () => void;
}) {
  const sending = useIsMutating({ mutationKey: workspaceActionKey(invitationCreation, scope) }) > 0;
  return (
    <Dialog
      open={request.open}
      onOpenChange={(next) => {
        if (!next && !sending) close();
      }}
    >
      <WorkspaceInviteForm
        host={host}
        scope={scope}
        workspace={workspace}
        roster={roster}
        ownEmail={ownEmail}
        returningEmail={request.target?.user.email ?? null}
        finalFocus={() => confirmationReturnFocus(request, searchBox.current)}
        sent={request.target === null ? close : settle}
        failed={settle}
      />
    </Dialog>
  );
}

function InvitationCancellationConfirmation({
  host,
  scope,
  request,
  afterCancel,
  close,
  settle,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'workspace'>;
  readonly request: ConfirmationRequest<SentInvitationTarget>;
  readonly afterCancel: RefObject<HTMLInputElement | null>;
  readonly close: () => void;
  readonly settle: () => void;
}) {
  const { t } = useLingui();
  const { email } = request.target;
  return (
    <InvitationCancellation
      host={host}
      scope={scope}
      request={request}
      title={t`Cancel the invitation for ${email}?`}
      description={t`The invitation link stops working.`}
      fallbackFocus={() => afterCancel.current}
      close={close}
      settle={settle}
    />
  );
}

function MemberRoleMenu({
  name,
  trigger,
  roles,
  current,
  checked,
  busy,
  changeRole,
}: {
  readonly name: string;
  readonly trigger: RefObject<HTMLButtonElement | null>;
  readonly roles: readonly WorkspaceRole[];
  readonly current: WorkspaceRole | null;
  readonly checked: WorkspaceRole | null;
  readonly busy: boolean;
  readonly changeRole: (role: WorkspaceRole) => void;
}) {
  const { t } = useLingui();
  const roleLabel = useRoleLabel();
  const roleName = roleLabel(current);
  if (roles.length === 0) return <SettingsMemberRole label={roleName} />;
  return (
    <SettingsMemberRole
      label={roleName}
      ref={trigger}
      menu={{
        triggerLabel: roleName === '' ? t`Role for ${name}` : t`${roleName}, role for ${name}`,
        busy,
        content: (
          <DropdownMenuContent align="end" className="min-w-44">
            <DropdownMenuRadioGroup
              aria-label={t`Role`}
              value={checked}
              onValueChange={(next) => {
                const role = WORKSPACE_ROLES.find((candidate) => candidate === next);
                if (role !== undefined) changeRole(role);
              }}
            >
              {roles.map((role) => (
                <DropdownMenuRadioItem key={role} value={role} closeOnClick>
                  {roleLabel(role)}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        ),
      }}
    />
  );
}

function MemberActions({
  inviteAgain,
  name,
  trigger,
  remove,
  leave,
}: {
  readonly inviteAgain: (() => void) | null;
  readonly name: string;
  readonly trigger: RefObject<HTMLButtonElement | null>;
  readonly remove: (() => void) | null;
  readonly leave: (() => void) | null;
}) {
  const { t } = useLingui();
  if (remove === null && leave === null && inviteAgain === null) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            ref={trigger}
            variant="ghost"
            size="icon-sm"
            aria-label={t`More actions for ${name}`}
          />
        }
      >
        <MoreHorizontalIcon aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-44">
        <DropdownMenuGroup>
          {inviteAgain === null ? null : (
            <DropdownMenuItem onClick={inviteAgain}>
              <Trans>Invite again</Trans>
            </DropdownMenuItem>
          )}
          {remove === null ? null : (
            <DropdownMenuItem variant="destructive" onClick={remove}>
              <Trans>Remove from workspace</Trans>
            </DropdownMenuItem>
          )}
          {leave === null ? null : (
            <DropdownMenuItem variant="destructive" onClick={leave}>
              <Trans>Leave workspace</Trans>
            </DropdownMenuItem>
          )}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function useRoleChangeCopy(): (
  request: RoleChangeRequest,
  workspaceName: string,
) => ConfirmationCopy {
  const { t } = useLingui();
  const roleLabel = useRoleLabel();
  const selfDescription = (request: RoleChangeRequest): string => {
    if (request.from === 'owner')
      return request.role === 'member'
        ? t`Only an Owner can make you an Owner again. You'll also stop managing members and workspace settings. Invitations you sent that a member couldn't send are canceled.`
        : t`Only an Owner can make you an Owner again.`;
    return t`You'll stop managing members and workspace settings. Invitations you sent that a member couldn't send are canceled. Only an Owner or Admin can make you an Admin again.`;
  };
  return (request, workspaceName) => {
    const { name } = request;
    switch (request.copy) {
      case 'promote-owner':
        return {
          title: renderLocalizedMessage(msg({ message: 'Make {name} an Owner?' }), {
            name: renderEntityName(name),
          }),
          description: (
            <Trans>
              As an Owner, {renderEntityName(name)} can manage billing, delete{' '}
              {renderEntityName(workspaceName)}, and change or remove any Owner, including you.
            </Trans>
          ),
          action: t`Make Owner`,
          destructive: false,
        };
      case 'demote-owner':
        return {
          title: renderLocalizedMessage(msg({ message: 'Make {name} an Admin?' }), {
            name: renderEntityName(name),
          }),
          description: renderLocalizedMessage(
            msg({
              message:
                '{name} will no longer be an Owner. Only an Owner can make them an Owner again.',
            }),
            { name: renderEntityName(name) },
          ),
          action: t`Make Admin`,
          destructive: true,
        };
      case 'demote-owner-to-member':
        return {
          title: renderLocalizedMessage(msg({ message: 'Make {name} a Member?' }), {
            name: renderEntityName(name),
          }),
          description: renderLocalizedMessage(
            msg({
              message:
                "{name} will no longer be an Owner or manage members and workspace settings. Invitations they sent that a member couldn't send are canceled. Only an Owner can make them an Owner again.",
            }),
            { name: renderEntityName(name) },
          ),
          action: t`Make Member`,
          destructive: true,
        };
      case 'demote-admin':
        return {
          title: renderLocalizedMessage(msg({ message: 'Make {name} a Member?' }), {
            name: renderEntityName(name),
          }),
          description: renderLocalizedMessage(
            msg({
              message:
                "{name} will stop managing members and workspace settings. Invitations they sent that a member couldn't send are canceled.",
            }),
            { name: renderEntityName(name) },
          ),
          action: t`Make Member`,
          destructive: true,
        };
      case 'self': {
        const role = roleLabel(request.role);
        return {
          title: t`Change your role to ${role}?`,
          description: selfDescription(request),
          action: t`Change role`,
          destructive: true,
        };
      }
    }
  };
}

function RoleChangeConfirmation({
  request,
  workspaceName,
  afterGone,
  close,
}: {
  readonly request: ConfirmationRequest<RoleChangeRequest>;
  readonly workspaceName: string;
  readonly afterGone: RefObject<HTMLInputElement | null>;
  readonly close: () => void;
}) {
  const copy = useRoleChangeCopy()(request.target, workspaceName);
  return (
    <ConfirmationDialog
      {...copy}
      open={request.open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      onConfirm={() => {
        request.target.confirm();
        close();
      }}
      finalFocus={() => confirmationReturnFocus(request, afterGone.current)}
    />
  );
}

function MemberRemovalConfirmation({
  host,
  scope,
  request,
  workspaceName,
  takesOverBrains,
  afterRemoval,
  close,
  settle,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'workspace'>;
  readonly request: ConfirmationRequest<WorkspaceMember>;
  readonly workspaceName: string;
  readonly takesOverBrains: boolean;
  readonly afterRemoval: RefObject<HTMLInputElement | null>;
  readonly close: () => void;
  readonly settle: () => void;
}) {
  const { t, i18n } = useLingui();
  const name = request.target.user.name || request.target.user.email;
  const removal = useMutation({
    ...workspaceActionOptions(host, memberRemoval, scope),
    onSuccess: (takenOver) => {
      const collator = new Intl.Collator(i18n.locale);
      const brains = renderEntityNameList(
        takenOver.map((brain) => brain.name).toSorted(collator.compare),
        i18n.locale,
      );
      toast.show({
        title:
          takenOver.length === 0
            ? renderLocalizedMessage(msg({ message: '{name} removed' }), {
                name: renderEntityName(name),
              })
            : renderLocalizedMessage(
                msg({ message: "{name} removed. You're now an Owner of {brains}." }),
                {
                  name: renderEntityName(name),
                  brains,
                },
              ),
        tone: 'success',
      });
      settle();
    },
    onError: (error) => {
      if (!(error instanceof WorkspaceActionError)) return;
      const { failure } = error;
      if (failure.kind !== 'gone') return;
      toast.show({
        title: renderLocalizedMessage(REASON_COPY.member_removed(name), {
          name: renderEntityName(name),
        }),
        tone: 'info',
      });
      settle();
    },
  });
  const failure = (): ProseMessage | null => {
    if (!removal.isError) return null;
    const refused =
      removal.error instanceof WorkspaceActionError
        ? removal.error.failure
        : ({ kind: 'failed' } as const);
    switch (refused.kind) {
      case 'superseded':
      case 'gone':
        return null;
      case 'sole-brain-owner':
        return null;
      case 'refused':
        return namedMessage(msg({ message: "You can't remove {name}." }), { name });
      case 'workspace-unavailable':
        return namedMessage(msg({ message: 'This workspace is no longer available.' }), {});
      case 'unanswered':
        return namedMessage(
          msg({ message: "It isn't clear whether {name} was removed. Reload the page to check." }),
          { name },
        );
      case 'brain-access-blocked':
        return namedMessage(
          msg({
            message:
              "Couldn't remove {name}: access to one of their brains can't change until we fix a problem with it.",
          }),
          { name },
        );
      default:
        return namedMessage(msg({ message: "Couldn't remove {name}. Try again." }), { name });
    }
  };
  const finalFocus = () => confirmationReturnFocus(request, afterRemoval.current);
  const onOpenChange = (next: boolean) => {
    if (!next) close();
  };
  const count =
    removal.error instanceof WorkspaceActionError &&
    removal.error.failure.kind === 'sole-brain-owner'
      ? removal.error.failure.count
      : null;
  return (
    <Confirmation open={request.open} onOpenChange={onOpenChange} pending={removal.isPending}>
      {count === null ? (
        <ConfirmationDialogContent
          pending={removal.isPending}
          title={renderLocalizedMessage(msg({ message: 'Remove {name} from {workspaceName}?' }), {
            name: renderEntityName(name),
            workspaceName: renderEntityName(workspaceName),
          })}
          description={
            <>
              <Trans>
                They'll lose access to {renderEntityName(workspaceName)} and its brains.
              </Trans>
              {takesOverBrains ? (
                <span>
                  {' '}
                  {renderLocalizedMessage(
                    msg({ message: 'Any brains {name} owns alone will move to you.' }),
                    { name: renderEntityName(name) },
                  )}
                </span>
              ) : null}
            </>
          }
          action={t`Remove`}
          pendingAction={t`Removing`}
          destructive
          failure={failure()}
          onConfirm={() => removal.mutate({ userId: request.target.user.userId, name })}
          finalFocus={finalFocus}
        />
      ) : (
        <AlertDialogContent finalFocus={finalFocus}>
          <AlertDialogHeader>
            <AlertDialogTitle multiline>
              {renderLocalizedMessage(msg({ message: "You can't remove {name}" }), {
                name: renderEntityName(name),
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {plural(count, {
                one: `They're the only Owner of # brain. Ask a workspace Owner to remove ${name}.`,
                other: `They're the only Owner of # brains. Ask a workspace Owner to remove ${name}.`,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              <Trans>Got it</Trans>
            </AlertDialogCancel>
          </AlertDialogFooter>
        </AlertDialogContent>
      )}
    </Confirmation>
  );
}
