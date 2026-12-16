import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { msg, plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { type RefObject, useId, useRef } from 'react';
import {
  type ConfirmationRequest,
  useConfirmationRequest,
} from '@/components/confirmation/confirmation-request';
import { EntityName, renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import { TableBody, TableCell, TableRow } from '@/components/ui/table';
import { sharesEveryBrain } from '@/lib/data/brain-sharing';
import { workspaceSettingsAccess } from '@/lib/data/settings-access';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import {
  brainInvitationsReadOptions,
  workspaceBrainsReadOptions,
  workspaceInvitationsReadOptions,
  workspaceListReadOptions,
  workspaceSentInvitationsReadOptions,
} from '@/lib/data/settings-reads';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import type { SentInvitationTarget } from '@/lib/data/workspace-actions';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { compareTimes } from '@/lib/time';
import { SettingsInvitationPersonCell } from '@/settings/kit/settings-invitation-person-cell';
import { SettingsMemberRole } from '@/settings/kit/settings-member-role';
import {
  SettingsMembersTable,
  SettingsMembersTableActionsHead,
  SettingsMembersTableNameHead,
  SettingsMembersTableRoleHead,
} from '@/settings/kit/settings-members-table';
import { SettingsTableHeader } from '@/settings/kit/settings-table';
import { useBrainRoleLabel } from '@/settings/kit/use-brain-role-label';
import { SettingsSearchBlock } from '@/settings/search/settings-search';
import {
  InvitationCancellation,
  InvitationRowActions,
  type InvitationRowChoices,
  offersInvitationAction,
} from './invitation-row-actions';

interface InvitationToCancel extends SentInvitationTarget {
  readonly brainIds: readonly string[] | null;
}

type ListedInvitation = PublicApiOutputs['workspaces']['invitations']['list']['items'][number];
type BrainInvitation = Extract<ListedInvitation, { readonly kind: 'workspace' }>;

const OPEN_STATUSES: readonly string[] = ['pending', 'expired'];

function isWorkspaceInvitation<T extends ListedInvitation>(
  invitation: T,
): invitation is Extract<T, { kind: 'workspace' }> {
  return invitation.kind === 'workspace';
}

export function BrainInvitedSection({
  host,
  scope,
  workspaceName,
  brainName,
  afterLastCancel,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'project'>;
  readonly workspaceName: string;
  readonly brainName: string;
  readonly afterLastCancel: RefObject<HTMLElement | null>;
}) {
  const { t } = useLingui();
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const roleLabel = useBrainRoleLabel();
  const cancellation = useConfirmationRequest<InvitationToCancel>();
  const workspaceScope = {
    layer: 'workspace',
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
  } as const;
  const invitations = useQuery(brainInvitationsReadOptions(host, scope));
  const workspaces = useQuery(workspaceListReadOptions(host, scope));
  const workspace = workspaces.data?.items.find((entry) => entry.id === scope.workspaceId);
  const access = workspace === undefined ? null : workspaceSettingsAccess(workspace);
  const canInvite =
    workspace?.kind === 'team' && access?.allowsAction('workspaces.invitations.create') === true;
  const canResend = access?.allowsAction('workspaces.invitations.resend') === true;
  const canRevoke = access?.allowsAction('workspaces.invitations.delete') === true;
  const shown = (invitations.data?.items ?? [])
    .filter(isWorkspaceInvitation)
    .filter((invitation) => OPEN_STATUSES.includes(invitation.status))
    .toSorted((a, b) => compareTimes(b.createdAt, a.createdAt));
  const listed = shown.length > 0;
  const sentByYou = useQuery({
    ...workspaceSentInvitationsReadOptions(host, workspaceScope),
    enabled: listed && canInvite && !canRevoke,
  });
  const selections = useQuery({
    ...workspaceInvitationsReadOptions(host, workspaceScope),
    enabled: listed && canRevoke,
  });
  const brains = useQuery({
    ...workspaceBrainsReadOptions(host, workspaceScope),
    enabled: listed && canInvite,
  });
  const caption = t`Invited`;
  if (invitations.data === undefined && invitations.isError)
    return (
      <section aria-labelledby={headingId} className="flex flex-col gap-4">
        <h2 id={headingId} className="text-sm font-medium text-foreground">
          {caption}
        </h2>
        <div role="alert" className="flex items-center gap-3 text-sm text-muted-foreground">
          <Trans>Couldn't load the invitations.</Trans>
          <Button variant="outline" size="sm" onClick={() => void invitations.refetch()}>
            <Trans>Try again</Trans>
          </Button>
        </div>
      </section>
    );
  const sentIds = new Set(
    (sentByYou.data?.items ?? []).filter(isWorkspaceInvitation).map((invitation) => invitation.id),
  );
  const fullSelection = (invitation: BrainInvitation): readonly string[] | null => {
    const found = [...(selections.data?.items ?? []), ...(sentByYou.data?.items ?? [])]
      .filter(isWorkspaceInvitation)
      .find((candidate) => candidate.id === invitation.id);
    return found === undefined ? null : found.brains.map((brain) => brain.brainId);
  };
  const choicesFor = (invitation: BrainInvitation): InvitationRowChoices => {
    const selection = fullSelection(invitation);
    return {
      copy: canInvite && invitation.status !== 'expired',
      resend: canResend && selection !== null && sharesEveryBrain(selection, brains.data?.items),
      cancel:
        canRevoke || sentIds.has(invitation.id)
          ? (trigger) =>
              cancellation.ask(
                {
                  invitationId: invitation.id,
                  email: invitation.email,
                  brainIds: selection,
                },
                trigger,
              )
          : null,
    };
  };
  const cancelDialog =
    cancellation.request === null ? null : (
      <CancelInvitation
        key={cancellation.request.attempt}
        host={host}
        scope={workspaceScope}
        request={cancellation.request}
        workspaceName={workspaceName}
        brainName={brainName}
        brainNames={new Map((brains.data?.items ?? []).map((brain) => [brain.id, brain.name]))}
        brainId={scope.brainId}
        fallbackFocus={() => heading.current ?? afterLastCancel.current}
        close={cancellation.close}
        settle={cancellation.settle}
      />
    );
  const withActions = shown.some((invitation) => offersInvitationAction(choicesFor(invitation)));
  const count = shown.length;
  return (
    <>
      {listed ? (
        <SettingsSearchBlock entry="brainPeople.invited">
          <section aria-labelledby={headingId} className="flex flex-col gap-4">
            <header className="flex flex-col gap-1">
              <h2
                ref={heading}
                id={headingId}
                tabIndex={-1}
                className="text-sm font-medium text-foreground outline-none"
              >
                {t`Invited · ${count}`}
              </h2>
              <p className="text-sm text-muted-foreground">
                <Trans>
                  They join {renderEntityName(workspaceName)} when they accept, and get their role
                  here.
                </Trans>
              </p>
            </header>
            <SettingsMembersTable caption={caption} accountId={scope.accountId}>
              <SettingsTableHeader>
                <SettingsMembersTableNameHead />
                <SettingsMembersTableRoleHead />
                {withActions ? <SettingsMembersTableActionsHead /> : null}
              </SettingsTableHeader>
              <TableBody>
                {shown.map((invitation) => {
                  const role = invitation.brains.find(
                    (brain) => brain.brainId === scope.brainId,
                  )?.role;
                  const roleName = role === undefined ? null : roleLabel(role);
                  const choices = choicesFor(invitation);
                  return (
                    <TableRow noHover key={invitation.id}>
                      <SettingsInvitationPersonCell
                        invitation={invitation}
                        person={undefined}
                        name={invitation.email}
                        now={invitations.dataUpdatedAt}
                      />
                      <TableCell>
                        {roleName === null ? null : <SettingsMemberRole label={roleName} />}
                      </TableCell>
                      {withActions ? (
                        <TableCell>
                          {offersInvitationAction(choices) ? (
                            <InvitationRowActions
                              host={host}
                              scope={workspaceScope}
                              invitation={{ invitationId: invitation.id, email: invitation.email }}
                              name={invitation.email}
                              choices={choices}
                            />
                          ) : null}
                        </TableCell>
                      ) : null}
                    </TableRow>
                  );
                })}
              </TableBody>
            </SettingsMembersTable>
          </section>
        </SettingsSearchBlock>
      ) : null}
      {cancelDialog}
    </>
  );
}

function CancelInvitation({
  host,
  scope,
  request,
  workspaceName,
  brainName,
  brainNames,
  brainId,
  fallbackFocus,
  close,
  settle,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'workspace'>;
  readonly request: ConfirmationRequest<InvitationToCancel>;
  readonly workspaceName: string;
  readonly brainName: string;
  readonly brainNames: ReadonlyMap<string, string>;
  readonly brainId: string;
  readonly fallbackFocus: () => HTMLElement | null;
  readonly close: () => void;
  readonly settle: () => void;
}) {
  const { t, i18n } = useLingui();
  const { email, brainIds: selection } = request.target;
  const otherIds = (selection ?? []).filter((id) => id !== brainId);
  const named = otherIds.flatMap((id) => {
    const name = brainNames.get(id);
    return name === undefined ? [] : [{ id, name }];
  });
  const unnamed = otherIds.length - named.length;
  const brainList = new Intl.ListFormat(i18n.locale, {
    style: 'long',
    type: 'disjunction',
  }).formatToParts([
    brainName,
    ...named.map(({ name }) => name),
    ...(selection === null
      ? [t`any other brain it gives`]
      : unnamed === 0
        ? []
        : [t`${plural(unnamed, { one: '# other brain', other: '# other brains' })}`]),
  ]);
  const namedIds = [brainId, ...named.map(({ id }) => id)].values();
  const brains = brainList.map(({ type, value }) => {
    if (type === 'literal') return value;
    const id = namedIds.next().value;
    return id === undefined ? value : <EntityName key={id}>{value}</EntityName>;
  });
  return (
    <InvitationCancellation
      host={host}
      scope={scope}
      request={request}
      title={t`Cancel ${email}’s invitation?`}
      description={renderLocalizedMessage(
        msg({
          message:
            'They won’t join {workspaceName}, and they won’t get {brains}. You can invite them again later.',
        }),
        { workspaceName: renderEntityName(workspaceName), brains },
      )}
      fallbackFocus={fallbackFocus}
      close={close}
      settle={settle}
    />
  );
}
