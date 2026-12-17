import { msg } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { type UseQueryResult, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { ChevronsUpDownIcon, PlusIcon } from 'lucide-react';
import { type ReactElement, useReducer, useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { useFailureToast } from '@/components/failure-toast';
import { Badge } from '@/components/ui/base-badge';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import {
  ShellSidebarMenuButton,
  ShellSidebarMenuIcon,
  useShellSidebar,
} from '@/components/ui/shell-sidebar';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import type { FileInvitationForYou } from '@/lib/invitations-for-you';
import {
  acceptFileInvitationForYou,
  type JoinedInvitation,
  joinsNotYetListed,
} from '@/lib/invitations-for-you-actions';
import { fileInvitationOpenMessage } from '@/lib/invitations-for-you-messages';
import { unknownWorkspaceGuidance } from '@/lib/public-api-guidance';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { cn } from '@/lib/utils';
import { initialWorkspaceUnreadCount } from '@/notifications/notification-queries';
import {
  switchToBrain,
  switchToWorkspace,
  takePlaceInNavigationOrder,
  useWorkspaceSwitchPending,
} from './brain-switch';
import {
  FILE_INVITATION_IDLE,
  fileInvitationFailure,
  openingInvitationId,
  transitionFileInvitationOpening,
} from './file-invitation-opening-state';
import { guestNameCollisions } from './guest-name-collisions';
import { openAcceptedFile } from './open-accepted-file';
import { ThisComputerAvatar, UnreadDot, WorkspaceAvatar } from './ShellAvatar';
import { ShellListStatus } from './ShellListStatus';
import { ShellMenuLoadError } from './ShellLoadError';
import { SwitcherLinkItem } from './SwitcherLinkItem';
import { sharedFileTarget } from './shared-file-target';
import type { GuestWorkspace } from './shared-files';
import { shellAccountApi, shellQueries } from './shell-data';
import { deriveShellListLoad } from './shell-list-load-state';
import type { ShellWorkspace } from './shell-lists';
import { ThisComputerGroup, type ThisComputerPlace } from './ThisComputerGroup';
import { useDelayedBusy } from './use-delayed-busy';
import { type JoinableWorkspaces, useJoinableWorkspaces } from './use-joinable-workspaces';
import { useStillLoadingNotices } from './use-still-loading-notices';
import { findWorkspaceLanding } from './workspace-landing';
import { workspaceListGuidance } from './workspace-list-guidance';

function WorkspaceName({
  workspace,
  emphasis = 'medium',
  wrapPlan = false,
}: {
  workspace: Pick<ShellWorkspace, 'name' | 'alias' | 'sharesName' | 'plan' | 'kind'>;
  emphasis?: 'medium' | 'semibold';
  wrapPlan?: boolean;
}) {
  return (
    <span className="flex min-w-0 grow items-center gap-1.5">
      <span className="flex min-w-0 flex-col leading-tight">
        <span className={cn('truncate', emphasis === 'semibold' ? 'font-semibold' : 'font-medium')}>
          {workspace.name}
        </span>
        {workspace.sharesName ? (
          <span className="truncate text-muted-foreground text-xs">{workspace.alias}</span>
        ) : null}
      </span>
      {workspace.plan !== undefined ? (
        <Badge
          size="sm"
          className={cn(
            'min-w-0',
            !wrapPlan && workspace.plan.name !== undefined
              ? 'basis-1/2 grow max-w-max'
              : 'max-w-1/2',
            wrapPlan && 'h-auto min-h-5 whitespace-normal',
          )}
          variant={
            workspace.kind === 'personal'
              ? 'workspace-personal'
              : workspace.kind === 'team'
                ? 'workspace-team'
                : 'gray'
          }
          aria-hidden="true"
        >
          <span className={cn('min-w-0', wrapPlan ? 'text-start wrap-anywhere' : 'truncate')}>
            {workspace.plan.name ?? workspace.plan.id}
          </span>
        </Badge>
      ) : null}
    </span>
  );
}

function GuestWorkspaceName({
  workspace,
  sharesName,
  emphasis = 'medium',
}: {
  workspace: GuestWorkspace;
  sharesName: boolean;
  emphasis?: 'medium' | 'semibold';
}) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <WorkspaceName
        workspace={{ name: workspace.name, alias: workspace.alias, sharesName }}
        emphasis={emphasis}
      />
      <Badge variant="gray" size="sm">
        <Trans>Guest</Trans>
      </Badge>
    </span>
  );
}

function CurrentPlaceAvatar({
  thisComputer,
  seed,
  name,
  unread,
}: {
  thisComputer: boolean;
  seed: string | null;
  name: string | null;
  unread: boolean;
}) {
  return thisComputer ? (
    <ThisComputerAvatar unread={unread} />
  ) : (
    <WorkspaceAvatar seed={seed} name={name} unread={unread} />
  );
}

function hasUnread(unread: ReadonlyMap<string, number>, workspace: ShellWorkspace): boolean {
  return (unread.get(workspace.workspaceId) ?? 0) > 0;
}

function onlySharedFile(workspace: GuestWorkspace) {
  const [only, ...others] = workspace.files;
  if (only === undefined || others.length > 0) return null;
  const target = sharedFileTarget(only.url);
  return target === null ? null : { target, title: only.title };
}

export function WorkspaceSwitcher({
  accountId,
  query,
  workspaces,
  joining,
  current,
  guests,
  currentGuest,
  thisComputer,
  othersUnread,
}: {
  accountId: string;
  query: UseQueryResult<unknown>;
  workspaces: readonly ShellWorkspace[] | null;
  joining: readonly JoinedInvitation[];
  current: ShellWorkspace | null;
  guests: readonly GuestWorkspace[];
  currentGuest: GuestWorkspace | null;
  thisComputer?: ThisComputerPlace;
  othersUnread: boolean;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const listLoad = deriveShellListLoad(query);
  const { narrow } = useShellSidebar();
  const [open, setOpen] = useState(false);
  const loadingShown = open && workspaces === null && listLoad.kind !== 'failed';
  const stillLoading = useStillLoadingNotices(loadingShown);
  const [picked, setPicked] = useState<string | null>(null);
  const busy = useDelayedBusy(useWorkspaceSwitchPending(picked ?? ''));
  const joinable = useJoinableWorkspaces(accountId, joining, workspaces);
  const canJoin = (joinable?.available.length ?? 0) > 0;
  const pendingFiles = useQuery(shellQueries(accountId).fileInvitationsForYou()).data?.items ?? [];
  const [opening, dispatchOpening] = useReducer(
    transitionFileInvitationOpening,
    FILE_INVITATION_IDLE,
  );
  const openingFile = openingInvitationId(opening);
  useFailureToast(fileInvitationFailure(opening), 'toast');
  const guestCollisions = guestNameCollisions(guests, currentGuest);
  const guestIdsWithSharedNames = guestCollisions.sharingIds;
  const currentWorkspace = current ?? currentGuest;
  const currentSharesName = current?.sharesName ?? guestCollisions.currentSharesName;
  const spoken = {
    name:
      currentWorkspace !== null && currentSharesName
        ? `${currentWorkspace.name} (${currentWorkspace.alias})`
        : currentWorkspace?.name,
  };
  const openPendingFile = async (invitation: FileInvitationForYou) => {
    if (opening.kind === 'opening') return;
    dispatchOpening({ kind: 'started', invitationId: invitation.id });
    const order = takePlaceInNavigationOrder(router);
    const result = await acceptFileInvitationForYou(
      shellAccountApi(accountId),
      accountId,
      invitation.id,
    );
    if (result.ok) {
      setOpen(false);
      await openAcceptedFile(router, accountId, result.address, invitation.documentTitle, order);
      dispatchOpening({ kind: 'opened' });
      return;
    }
    dispatchOpening({
      kind: 'failed',
      message: fileInvitationOpenMessage(invitation, result.reason),
    });
  };

  const joinOrCreate = () => {
    setOpen(false);
    void router.navigate({ to: '/setup' });
  };

  const pick = (workspace: ShellWorkspace) => {
    setOpen(false);
    if (workspace.workspaceId === current?.workspaceId) return;
    setPicked(workspace.alias);
    void switchToWorkspace(router, {
      workspace: workspace.alias,
      name: workspace.name,
      landing: () => findWorkspaceLanding(accountId, workspace, 'fresh'),
    });
  };

  const pickGuest = (workspace: GuestWorkspace) => {
    setOpen(false);
    const file = onlySharedFile(workspace);
    if (file !== null) {
      const { target } = file;
      void switchToBrain(router, {
        workspace: target.workspace,
        brain: target.brain,
        name: file.title,
        refreshBrains: () => undefined,
        focus: 'heading',
        hash: target.hash,
      });
      return;
    }
    void router.navigate({ to: '/$workspace', params: { workspace: workspace.alias } });
  };
  const label = thisComputer?.current ? thisComputer.label : null;
  const thisComputerName =
    label === null
      ? {}
      : {
          'aria-label':
            othersUnread && canJoin
              ? t`${label}. Other workspaces have unread notifications, and workspaces are available to join. Switch workspace`
              : othersUnread
                ? t`${label}. Other workspaces have unread notifications. Switch workspace`
                : canJoin
                  ? t`${label}. Workspaces are available to join. Switch workspace`
                  : t`${label}. Switch workspace`,
        };
  const localOnly =
    thisComputer === undefined ? null : (
      <ThisComputerGroup place={thisComputer} onChoose={() => setOpen(false)} />
    );
  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger
          render={
            <ShellSidebarMenuButton
              size={currentSharesName ? 'lg' : 'md'}
              aria-description={current?.plan?.name ?? current?.plan?.id}
              aria-label={
                current === null && currentGuest !== null
                  ? othersUnread && canJoin
                    ? t`Workspace: ${spoken.name}, as a guest. Other workspaces have unread notifications, and workspaces are available to join. Switch workspace`
                    : othersUnread
                      ? t`Workspace: ${spoken.name}, as a guest. Other workspaces have unread notifications. Switch workspace`
                      : canJoin
                        ? t`Workspace: ${spoken.name}, as a guest. Workspaces are available to join. Switch workspace`
                        : t`Workspace: ${spoken.name}, as a guest. Switch workspace`
                  : current === null
                    ? othersUnread && canJoin
                      ? t`Choose a workspace. Other workspaces have unread notifications, and workspaces are available to join`
                      : othersUnread
                        ? t`Choose a workspace. Other workspaces have unread notifications`
                        : canJoin
                          ? t`Choose a workspace. Workspaces are available to join`
                          : t`Choose a workspace`
                    : othersUnread && canJoin
                      ? t`Workspace: ${spoken.name}. Other workspaces have unread notifications, and workspaces are available to join. Switch workspace`
                      : othersUnread
                        ? t`Workspace: ${spoken.name}. Other workspaces have unread notifications. Switch workspace`
                        : canJoin
                          ? t`Workspace: ${spoken.name}. Workspaces are available to join. Switch workspace`
                          : t`Workspace: ${spoken.name}. Switch workspace`
              }
              {...thisComputerName}
            />
          }
        >
          <ShellSidebarMenuIcon>
            <CurrentPlaceAvatar
              thisComputer={label !== null}
              seed={current?.workspaceId ?? currentGuest?.workspaceId ?? null}
              name={current?.name ?? currentGuest?.name ?? null}
              unread={othersUnread || canJoin}
            />
          </ShellSidebarMenuIcon>
          {label !== null ? (
            <span className="min-w-0 truncate font-semibold">{label}</span>
          ) : current !== null ? (
            <WorkspaceName workspace={current} emphasis="semibold" />
          ) : currentGuest !== null ? (
            <GuestWorkspaceName
              workspace={currentGuest}
              sharesName={currentSharesName}
              emphasis="semibold"
            />
          ) : listLoad.kind === 'loading' || listLoad.kind === 'retrying' ? (
            <Skeleton className="h-4 flex-1" />
          ) : (
            <span className="truncate">
              <Trans>Choose a workspace</Trans>
            </span>
          )}
          {busy ? (
            <Spinner aria-hidden="true" className="ms-auto" />
          ) : (
            <ChevronsUpDownIcon aria-hidden="true" className="ms-auto text-muted-foreground" />
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side={narrow ? 'bottom' : 'inline-end'}
          align="start"
          className={cn(
            'flex max-h-[min(36rem,var(--available-height))] w-64 flex-col overflow-hidden',
            narrow && 'w-(--anchor-width)',
          )}
          aria-label={t`Switch workspace`}
          aria-busy={loadingShown && localOnly === null}
          onKeyDown={stillLoading.onKeyDown}
        >
          <WorkspaceSwitcherList
            accountId={accountId}
            query={query}
            localOnly={localOnly}
            workspaces={workspaces}
            joining={joining}
            current={current}
            guests={guests}
            currentGuest={currentGuest}
            guestIdsWithSharedNames={guestIdsWithSharedNames}
            onPick={pick}
            onPickGuest={pickGuest}
            onJoinOrCreate={joinOrCreate}
            joinableWorkspaces={joinable}
            pendingFiles={pendingFiles}
            openingFile={openingFile}
            onOpenPendingFile={(invitation) => void openPendingFile(invitation)}
          />
        </DropdownMenuContent>
      </DropdownMenu>
      <span role="status" className="sr-only">
        {!loadingShown ? null : stillLoading.notices === 0 ? (
          <span>
            <Trans>Loading</Trans>
          </span>
        ) : (
          <span key={stillLoading.notices}>
            <Trans>Still loading workspaces</Trans>
          </span>
        )}
      </span>
    </>
  );
}

function WorkspaceSwitcherList({
  accountId,
  query,
  localOnly,
  workspaces,
  joining,
  current,
  guests,
  currentGuest,
  guestIdsWithSharedNames,
  onPick,
  onPickGuest,
  onJoinOrCreate,
  joinableWorkspaces,
  pendingFiles,
  openingFile,
  onOpenPendingFile,
}: {
  accountId: string;
  query: UseQueryResult<unknown>;
  localOnly: ReactElement | null;
  workspaces: readonly ShellWorkspace[] | null;
  joining: readonly JoinedInvitation[];
  current: ShellWorkspace | null;
  guests: readonly GuestWorkspace[];
  currentGuest: GuestWorkspace | null;
  guestIdsWithSharedNames: ReadonlySet<string>;
  onPick: (workspace: ShellWorkspace) => void;
  onPickGuest: (workspace: GuestWorkspace) => void;
  onJoinOrCreate: () => void;
  joinableWorkspaces: JoinableWorkspaces | null;
  pendingFiles: readonly FileInvitationForYou[];
  openingFile: string | null;
  onOpenPendingFile: (invitation: FileInvitationForYou) => void;
}) {
  const { t } = useLingui();
  const load = deriveShellListLoad(query);
  const unreadCount = shellQueries(accountId).unreadCount;
  const initialCount = initialWorkspaceUnreadCount(
    useQueryClient(),
    accountId,
    current?.workspaceId ?? currentGuest?.workspaceId ?? null,
  );
  const unread = useQueries({
    queries: (workspaces ?? [])
      .filter(
        (workspace) =>
          workspace.kind !== undefined && workspace.workspaceId !== current?.workspaceId,
      )
      .map(({ workspaceId }) => ({
        ...unreadCount(workspaceId),
        ...initialCount,
        refetchInterval: false as const,
        select: (count: number) => [workspaceId, count] as const,
      })),
    combine: (results) =>
      new Map(results.flatMap(({ data }) => (data === undefined ? [] : [data]))),
  });
  if (load.kind === 'failed') {
    return (
      <div className="subtle-scrollbar min-h-0 overflow-y-auto overflow-x-hidden">
        <ShellMenuLoadError
          message={t`Couldn't load workspaces.`}
          description={workspaceListGuidance(query.error)}
          onRetry={() => void query.refetch()}
        />
        {localOnly}
      </div>
    );
  }
  const loading = (
    <div className="flex flex-col gap-2 p-3">
      <ShellListStatus refreshing={false} />
      <Skeleton className="h-4 w-3/4" />
      <Skeleton className="h-4 w-1/2" />
    </div>
  );
  return (
    <>
      {workspaces === null && localOnly !== null ? loading : null}
      <div className="subtle-scrollbar scroll-fade-mask min-h-0 scroll-py-4 overflow-y-auto overflow-x-hidden">
        {workspaces === null ? (
          localOnly
        ) : (
          <WorkspaceOptions
            workspaces={workspaces}
            joining={joinsNotYetListed(
              joining,
              workspaces.map((workspace) => workspace.workspaceId),
            )}
            localOnly={localOnly}
            current={current}
            guests={guests.filter(
              (guest) => !joining.some((join) => join.workspaceId === guest.workspaceId),
            )}
            currentGuest={currentGuest}
            guestIdsWithSharedNames={guestIdsWithSharedNames}
            unread={unread}
            onPick={onPick}
            onPickGuest={onPickGuest}
            pendingFiles={pendingFiles}
            openingFile={openingFile}
            onOpenPendingFile={onOpenPendingFile}
          />
        )}
      </div>
      {workspaces === null ? null : (
        <JoinOrCreateItem onJoinOrCreate={onJoinOrCreate} joinableWorkspaces={joinableWorkspaces} />
      )}
      {workspaces !== null ? (
        <ShellListStatus
          refreshing={load.kind === 'ready' && load.refreshing}
          className="-mx-1 -mb-1 mt-1 border-t px-3 py-2"
        />
      ) : localOnly === null ? (
        loading
      ) : null}
    </>
  );
}

function WorkspaceOptions({
  workspaces,
  joining,
  localOnly,
  current,
  guests,
  currentGuest,
  guestIdsWithSharedNames,
  unread,
  onPick,
  onPickGuest,
  pendingFiles,
  openingFile,
  onOpenPendingFile,
}: {
  workspaces: readonly ShellWorkspace[];
  joining: readonly JoinedInvitation[];
  localOnly: ReactElement | null;
  current: ShellWorkspace | null;
  guests: readonly GuestWorkspace[];
  currentGuest: GuestWorkspace | null;
  guestIdsWithSharedNames: ReadonlySet<string>;
  unread: ReadonlyMap<string, number>;
  onPick: (workspace: ShellWorkspace) => void;
  onPickGuest: (workspace: GuestWorkspace) => void;
  pendingFiles: readonly FileInvitationForYou[];
  openingFile: string | null;
  onOpenPendingFile: (invitation: FileInvitationForYou) => void;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const workspaceHref = (alias: string) =>
    router.buildLocation({ to: '/$workspace', params: { workspace: alias } }).href;
  const guestHref = (workspace: GuestWorkspace) => {
    const file = onlySharedFile(workspace);
    return file === null
      ? workspaceHref(workspace.alias)
      : router.buildLocation({
          to: '/$workspace/$brain/',
          params: { workspace: file.target.workspace, brain: file.target.brain },
          hash: file.target.hash,
        }).href;
  };
  return (
    <>
      {workspaces.length === 0 && joining.length === 0 ? null : (
        <DropdownMenuGroup>
          <DropdownMenuLabel variant="section">
            <Trans>Your workspaces</Trans>
          </DropdownMenuLabel>
          {workspaces.map((workspace) => {
            if (workspace.kind === undefined)
              return (
                <DropdownMenuItem size="list" key={workspace.workspaceId} disabled>
                  <WorkspaceAvatar
                    seed={workspace.workspaceId}
                    name={workspace.name}
                    surface="popover"
                  />
                  <span className="flex min-w-0 flex-col leading-tight">
                    <WorkspaceName workspace={workspace} wrapPlan />
                    <span className="text-muted-foreground text-xs">
                      {t(unknownWorkspaceGuidance())}
                    </span>
                  </span>
                </DropdownMenuItem>
              );
            const isCurrent = workspace.workspaceId === current?.workspaceId;
            const showUnread = !isCurrent && hasUnread(unread, workspace);
            return (
              <SwitcherLinkItem
                key={`${workspace.workspaceId}:${workspace.name}:${workspace.alias}`}
                href={workspaceHref(workspace.alias)}
                label={workspace.name}
                aria-description={workspace.plan?.name ?? workspace.plan?.id}
                onChoose={() => onPick(workspace)}
                isCurrent={isCurrent}
              >
                <WorkspaceAvatar
                  seed={workspace.workspaceId}
                  name={workspace.name}
                  unread={showUnread}
                  surface="popover"
                />
                <WorkspaceName workspace={workspace} wrapPlan />
                {showUnread ? (
                  <span className="sr-only">
                    <Trans>Unread notifications</Trans>
                  </span>
                ) : null}
                {isCurrent ? (
                  <span className="sr-only">
                    <Trans>Current workspace</Trans>
                  </span>
                ) : null}
              </SwitcherLinkItem>
            );
          })}
          {joining.map((join) => (
            <DropdownMenuItem
              size="list"
              key={`joining:${join.workspaceId}`}
              disabled
              data-testid="switcher-joining-workspace"
            >
              <WorkspaceAvatar
                seed={join.workspaceId}
                name={join.workspaceName}
                surface="popover"
              />
              <span className="flex min-w-0 flex-col leading-tight">
                <span className="truncate font-medium">{join.workspaceName}</span>
                <span className="truncate text-muted-foreground text-xs">
                  <Trans>Joining</Trans>
                </span>
              </span>
              <Spinner aria-hidden="true" className="ms-auto" />
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      )}
      {guests.length === 0 && pendingFiles.length === 0 ? null : (
        <DropdownMenuGroup>
          <DropdownMenuLabel variant="section">
            <Trans>Shared with you</Trans>
          </DropdownMenuLabel>
          {guests.map((workspace) => {
            const isCurrent = workspace.workspaceId === currentGuest?.workspaceId;
            return (
              <SwitcherLinkItem
                key={`guest:${workspace.workspaceId}:${workspace.name}:${workspace.alias}`}
                href={guestHref(workspace)}
                label={workspace.name}
                onChoose={() => onPickGuest(workspace)}
                isCurrent={isCurrent}
              >
                <WorkspaceAvatar
                  seed={workspace.workspaceId}
                  name={workspace.name}
                  surface="popover"
                />
                <GuestWorkspaceName
                  workspace={workspace}
                  sharesName={guestIdsWithSharedNames.has(workspace.workspaceId)}
                />
                {isCurrent ? (
                  <span className="sr-only">
                    <Trans>Current workspace</Trans>
                  </span>
                ) : null}
              </SwitcherLinkItem>
            );
          })}
          {pendingFiles.map((invitation) => {
            const file = invitation.documentTitle;
            const inviter = invitation.invitedBy.name;
            const workspace = invitation.workspaceName;
            const openingThis = openingFile === invitation.id;
            return (
              <DropdownMenuItem
                size="list"
                key={`file-invitation:${invitation.id}`}
                disabled={openingFile !== null}
                closeOnClick={false}
                onClick={() => onOpenPendingFile(invitation)}
                label={file}
                aria-label={
                  openingThis ? t`Opening ${file}` : t`Open ${file}, shared by ${inviter}`
                }
                data-testid="switcher-file-invitation"
              >
                <WorkspaceAvatar
                  seed={invitation.workspaceId}
                  name={invitation.workspaceName}
                  surface="popover"
                />
                <span className="flex min-w-0 flex-col leading-tight">
                  <span className="truncate font-medium">{file}</span>
                  <span className="truncate text-muted-foreground text-xs">
                    {renderLocalizedMessage(msg({ message: 'Shared by {inviter} · {workspace}' }), {
                      inviter: renderEntityName(inviter),
                      workspace: renderEntityName(workspace),
                    })}
                  </span>
                </span>
                {openingThis ? (
                  <Spinner aria-hidden="true" className="ms-auto" />
                ) : (
                  <Badge variant="gray" size="sm" className="ms-auto">
                    <Trans>Guest</Trans>
                  </Badge>
                )}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuGroup>
      )}
      {localOnly}
    </>
  );
}

function JoinOrCreateItem({
  onJoinOrCreate,
  joinableWorkspaces,
}: {
  onJoinOrCreate: () => void;
  joinableWorkspaces: JoinableWorkspaces | null;
}) {
  const router = useRouter();
  const joinable = joinableWorkspaces?.available.length ?? null;
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <SwitcherLinkItem
          href={router.buildLocation({ to: '/setup' }).href}
          onChoose={onJoinOrCreate}
          className="items-start"
        >
          <span className="relative mt-0.5 inline-flex">
            <PlusIcon aria-hidden="true" />
            {joinable !== null && joinable > 0 ? <UnreadDot surface="popover" /> : null}
          </span>
          <span className="flex min-w-0 flex-col leading-tight">
            {joinableWorkspaces?.offered === 0 ? (
              <Trans>Create workspace</Trans>
            ) : (
              <Trans>Join or create workspace</Trans>
            )}
            {joinable !== null && joinable > 0 ? (
              <span className="truncate text-muted-foreground text-xs">
                <Plural value={joinable} one="# available" other="# available" />
              </span>
            ) : null}
          </span>
        </SwitcherLinkItem>
      </DropdownMenuGroup>
    </>
  );
}
