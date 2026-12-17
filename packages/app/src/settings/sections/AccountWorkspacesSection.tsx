import { highestWorkspaceRole, parseWorkspaceRoles } from '@inkeep/openknowledge-core/public-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Building2Icon } from 'lucide-react';
import { useId, useRef } from 'react';
import { WorkspaceAvatar } from '@/cloud-web/ShellAvatar';
import { ShellLoadError } from '@/cloud-web/ShellLoadError';
import { type GuestWorkspace, useGuestWorkspaces } from '@/cloud-web/shared-files';
import { shellWorkspaces } from '@/cloud-web/shell-lists';
import { workspaceListGuidance } from '@/cloud-web/workspace-list-guidance';
import {
  confirmationReturnFocus,
  useConfirmationRequest,
} from '@/components/confirmation/confirmation-request';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { Spinner } from '@/components/ui/spinner';
import { type SettingsLayerScope, settingsKeys } from '@/lib/data/settings-keys';
import type { KnownWorkspace as WorkspaceEntry } from '@/lib/data/settings-reads';
import { workspaceListReadOptions } from '@/lib/data/settings-reads';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import { classifyLeave } from '@/lib/data/workspace-leave';
import {
  type JoinedInvitation,
  joinsNotYetListed,
  useWorkspacesBeingJoined,
} from '@/lib/invitations-for-you-actions';
import { unknownWorkspaceGuidance } from '@/lib/public-api-guidance';
import { REASON_COPY } from '@/lib/reason-copy';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsActionRowSkeleton,
  SettingsRowTruncatedText,
} from '@/settings/kit/settings-action-row';
import { SettingsEmpty } from '@/settings/kit/settings-empty';
import { SETTINGS_ROW_DESCRIPTION_CLASS } from '@/settings/kit/settings-row-classes';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import { SettingsSearchLoading } from '@/settings/search/settings-search';
import { WorkspaceLeaveConfirmation } from './WorkspaceLeaveConfirmation';
import { WorkspaceLeaveFlow } from './WorkspaceLeaveFlow';

interface AccountWorkspacesProps {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'account'>;
  readonly left: (entry: LeavingWorkspace, remaining: readonly WorkspaceEntry[]) => void;
}

type LeavingWorkspace =
  | (WorkspaceEntry & { readonly guest: false })
  | {
      readonly id: string;
      readonly name: string;
      readonly alias: string;
      readonly guest: true;
    };

export function AccountWorkspacesPlaceholder() {
  return (
    <SettingsSearchLoading>
      <div aria-busy="true">
        <span className="sr-only">
          <Trans>Loading</Trans>
        </span>
        <SettingsActionGroup>
          {['first', 'second', 'third'].map((row) => (
            <SettingsActionRowSkeleton key={row} value="short" />
          ))}
        </SettingsActionGroup>
      </div>
    </SettingsSearchLoading>
  );
}

export function AccountWorkspacesSection({ host, scope, left }: AccountWorkspacesProps) {
  const { t } = useLingui();
  const workspaces = useQuery(workspaceListReadOptions(host, scope));
  const list = useRef<HTMLFieldSetElement>(null);
  const leaving = useConfirmationRequest<LeavingWorkspace>();
  const request = leaving.request;
  const guests = useGuestWorkspaces(
    scope.accountId,
    workspaces.data === undefined ? null : shellWorkspaces(workspaces.data),
  );
  const failureGuidance = workspaceListGuidance(workspaces.error);
  const beingJoined = useWorkspacesBeingJoined(
    scope.accountId,
    settingsKeys(scope.accountId).workspaces(),
  );
  if (workspaces.data === undefined)
    return workspaces.isError ? (
      <ShellLoadError
        message={t`Couldn't load workspaces.`}
        description={failureGuidance}
        onRetry={() => void workspaces.refetch()}
      />
    ) : (
      <AccountWorkspacesPlaceholder />
    );
  const joining = joinsNotYetListed(
    beingJoined,
    workspaces.data.items.map((workspace) => workspace.id),
  );
  const guestsNotJoining = guests.filter(
    (guest) => !joining.some((join) => join.workspaceId === guest.workspaceId),
  );
  return (
    <SettingsSectionLayout entry="workspaces.list" searchUnit="whole" hideTitle>
      <fieldset
        ref={list}
        tabIndex={-1}
        aria-label={t`Your workspaces`}
        className="min-w-0 outline-none"
      >
        {workspaces.data.items.length === 0 &&
        !workspaces.data.otherWorkspaces?.length &&
        guestsNotJoining.length === 0 &&
        joining.length === 0 ? (
          <SettingsEmpty
            icon={Building2Icon}
            title={<Trans>No workspaces</Trans>}
            description={<Trans>Workspaces you create or join show up here.</Trans>}
          />
        ) : (
          <SettingsActionGroup>
            {workspaces.data.items.map((entry) => (
              <WorkspaceRow
                key={entry.id}
                entry={entry}
                leave={(trigger) => leaving.ask({ ...entry, guest: false }, trigger)}
              />
            ))}
            {workspaces.data.otherWorkspaces?.map(({ raw }) => (
              <SettingsActionRow key={JSON.stringify(raw)} entry={null} action={null}>
                <SettingsRowTruncatedText>
                  {typeof raw.name === 'string' ? raw.name : t`Unknown`}
                </SettingsRowTruncatedText>
                <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t(unknownWorkspaceGuidance())}</p>
              </SettingsActionRow>
            ))}
            {joining.map((join) => (
              <JoiningWorkspaceRow key={`joining:${join.workspaceId}`} join={join} />
            ))}
            {guestsNotJoining.map((guest) => (
              <GuestWorkspaceRow
                key={guest.workspaceId}
                guest={guest}
                leave={(trigger) =>
                  leaving.ask(
                    { id: guest.workspaceId, name: guest.name, alias: guest.alias, guest: true },
                    trigger,
                  )
                }
              />
            ))}
          </SettingsActionGroup>
        )}
      </fieldset>
      {request === null ? null : request.target.guest ? (
        <WorkspaceLeaveConfirmation
          key={request.attempt}
          host={host}
          accountId={scope.accountId}
          workspace={request.target}
          guest={request.target.guest}
          open={request.open}
          close={leaving.close}
          left={(remaining) => left(request.target, remaining)}
          finalFocus={() => confirmationReturnFocus(request, list.current)}
        />
      ) : (
        <WorkspaceLeaveFlow
          host={host}
          accountId={scope.accountId}
          entry={
            workspaces.data.items.find((entry) => entry.id === request.target.id) ?? request.target
          }
          request={request}
          close={leaving.close}
          left={(remaining) => left(request.target, remaining)}
          fallbackFocus={list}
        />
      )}
    </SettingsSectionLayout>
  );
}

function JoiningWorkspaceRow({ join }: { readonly join: JoinedInvitation }) {
  const nameId = useId();
  return (
    <fieldset aria-labelledby={nameId} className="min-w-0" data-testid="joining-workspace-row">
      <SettingsActionRow
        entry={null}
        action={
          <span className="flex shrink-0 items-center gap-2 text-sm text-muted-foreground">
            <Trans>Joining</Trans>
            <Spinner aria-hidden="true" />
          </span>
        }
      >
        <div className="flex min-w-0 items-center gap-3">
          <span aria-hidden="true">
            <WorkspaceAvatar seed={join.workspaceId} name={join.workspaceName} />
          </span>
          <span id={nameId} className="min-w-0 text-sm leading-snug font-medium">
            <SettingsRowTruncatedText>{join.workspaceName}</SettingsRowTruncatedText>
          </span>
        </div>
      </SettingsActionRow>
    </fieldset>
  );
}

function GuestWorkspaceRow({
  guest,
  leave,
}: {
  readonly guest: GuestWorkspace;
  readonly leave: (trigger: HTMLButtonElement) => void;
}) {
  const { t } = useLingui();
  const nameId = useId();
  const name = guest.name;
  return (
    <fieldset aria-labelledby={nameId} className="min-w-0">
      <SettingsActionRow
        entry={null}
        action={
          <div className="flex shrink-0 items-center gap-4">
            <span className="text-sm text-muted-foreground">
              <Trans>Guest</Trans>
            </span>
            <Button
              variant="outline-mono"
              size="sm"
              aria-label={t`Leave ${name}`}
              onClick={(event) => leave(event.currentTarget)}
            >
              <Trans>Leave</Trans>
            </Button>
          </div>
        }
      >
        <div className="flex min-w-0 items-center gap-3">
          <span aria-hidden="true">
            <WorkspaceAvatar seed={guest.workspaceId} name={guest.name} />
          </span>
          <span id={nameId} className="min-w-0 text-sm leading-snug font-medium">
            <SettingsRowTruncatedText>{guest.name}</SettingsRowTruncatedText>
          </span>
        </div>
      </SettingsActionRow>
    </fieldset>
  );
}

function useLeaveReason() {
  const { t } = useLingui();
  return (capabilities: WorkspaceEntry['capabilities']): string | null => {
    const standing = classifyLeave(capabilities, '', []);
    switch (standing.kind) {
      case 'allowed':
        return null;
      case 'last-owner':
        return t(REASON_COPY.last_owner());
      case 'last-brain-owner':
        return null;
      case 'brain-access-blocked':
      case 'unspecified':
        return t`You can't leave this workspace.`;
    }
  };
}

function WorkspaceRow({
  entry,
  leave,
}: {
  readonly entry: WorkspaceEntry;
  readonly leave: (trigger: HTMLButtonElement) => void;
}) {
  const { t } = useLingui();
  const nameId = useId();
  const descriptionId = useId();
  const reasonId = useId();
  const leaveReason = useLeaveReason();
  const name = entry.name;
  const role = highestWorkspaceRole(parseWorkspaceRoles(entry.role));
  const reason = entry.kind === 'personal' ? null : leaveReason(entry.capabilities);
  const label =
    entry.kind === 'personal'
      ? t`Personal`
      : role === 'owner'
        ? t`Owner`
        : role === 'admin'
          ? t`Admin`
          : t`Member`;
  return (
    <fieldset
      aria-labelledby={nameId}
      aria-describedby={entry.description === '' ? undefined : descriptionId}
      className="min-w-0"
    >
      <SettingsActionRow
        entry={null}
        action={
          <div className="flex shrink-0 items-center gap-4">
            <span className="text-sm text-muted-foreground">{label}</span>
            {entry.kind === 'personal' ? null : (
              <Tooltip disabled={reason === null}>
                <TooltipTrigger
                  aria-label={t`Leave ${name}`}
                  aria-describedby={reason === null ? undefined : reasonId}
                  render={
                    <Button
                      variant="outline-mono"
                      size="sm"
                      disabled={reason !== null}
                      focusableWhenDisabled
                      // oxlint-disable-next-line shadcn/no-restyle -- Focusable disabled Leave keeps outline-mono idle colors while its tooltip receives pointer events.
                      className="data-disabled:pointer-events-auto data-disabled:cursor-not-allowed data-disabled:hover:bg-background! data-disabled:hover:text-current! data-disabled:active:translate-y-0! data-disabled:active:transform-none! dark:data-disabled:hover:bg-input/30!"
                      onClick={(event) => leave(event.currentTarget)}
                    />
                  }
                >
                  <Trans>Leave</Trans>
                </TooltipTrigger>
                <TooltipContent>{reason}</TooltipContent>
              </Tooltip>
            )}
          </div>
        }
      >
        <div className="flex min-w-0 items-center gap-3">
          <span aria-hidden="true">
            <WorkspaceAvatar seed={entry.id} name={entry.name} />
          </span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <span id={nameId} className="min-w-0 text-sm leading-snug font-medium">
              <SettingsRowTruncatedText>{entry.name}</SettingsRowTruncatedText>
            </span>
            {entry.description === '' ? null : (
              <span
                id={descriptionId}
                dir="auto"
                className={`${SETTINGS_ROW_DESCRIPTION_CLASS} wrap-anywhere`}
              >
                {entry.description}
              </span>
            )}
          </div>
        </div>
      </SettingsActionRow>
      {reason === null ? null : (
        <span id={reasonId} className="sr-only">
          {reason}
        </span>
      )}
    </fieldset>
  );
}
