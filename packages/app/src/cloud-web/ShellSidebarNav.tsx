import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Link, useRouter } from '@tanstack/react-router';
import { type ReactNode, useEffect, useLayoutEffect, useRef } from 'react';
import {
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuItem,
  SidebarMenuSkeleton,
} from '@/components/ui/base-sidebar';
import {
  ShellSidebar,
  ShellSidebarRailSeparator,
  useShellSidebar,
} from '@/components/ui/shell-sidebar';
import { Skeleton } from '@/components/ui/skeleton';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { useAccountSessionEnded } from '@/lib/brain-session-ended';
import { containsComposed, deepActiveElement } from '@/lib/focus-return';
import { useWorkspacesBeingJoined } from '@/lib/invitations-for-you-actions';
import { rememberThisComputerAsLastPlace } from '@/lib/last-open-brain';
import { cn } from '@/lib/utils';
import { AccountSettingsNav } from './AccountSettingsNav';
import { isPlainActivation, openShellPage } from './brain-switch';
import {
  SignedOutDesktopSidebar,
  ThisComputerBrainList,
  ThisComputerPlaceLinks,
  thisComputerHomeLink,
  useThisComputerPlace,
} from './desktop-window/ThisComputerSidebar';
import { landingWorkspaceOf } from './doorway-state';
import { openWorkspaceSettings } from './open-workspace-settings';
import { ReportBugSidebarItem } from './ReportBugSidebarItem';
import { type ShellAccount, ShellAccountMenu } from './ShellAccountMenu';
import { ShellBrainList } from './ShellBrainList';
import { ShellLoadErrorToast } from './ShellLoadErrorToast';
import { ThisDeviceOnboardingCard, WorkspaceOnboardingCard } from './ShellOnboardingCard';
import { ShellPlaceLinks } from './ShellPlaceLinks';
import { ShellPlanCard } from './ShellPlanCard';
import { ShellSettingsNav } from './ShellSettingsNav';
import { ShellSharedFileList } from './ShellSharedFileList';
import { ShellSignedOutNotice } from './ShellSignedOutNotice';
import {
  memberSettingsAccess,
  SETTINGS_GENERAL_SECTION,
  SETTINGS_MEMBERS_SECTION,
  workspaceSettingsLanding,
} from './settings-sections';
import {
  filesInWorkspace,
  useGuestWorkspace,
  useGuestWorkspaces,
  useSharedFiles,
} from './shared-files';
import { shellQueries, useSignedInAccount } from './shell-data';
import { deriveShellListLoad } from './shell-list-load-state';
import { shellWorkspaces } from './shell-lists';
import { workspaceHomePath } from './shell-paths';
import type { ThisComputerPlace } from './ThisComputerGroup';
import { useLandingWorkspaceAnswer } from './use-landing-workspace';
import { usePresentedRoute, useShellListLocation } from './use-shell-location';
import { WorkspaceSwitcher } from './WorkspaceSwitcher';
import { useWorkspaceListGuidance } from './workspace-list-guidance';

export function ShellSidebarNav({
  brainSignOut,
  settingsReturn,
}: {
  brainSignOut: (() => void) | null;
  settingsReturn: string | null;
}) {
  const { t } = useLingui();
  const account = useSignedInAccount();
  const accountLoad = deriveShellListLoad(account);
  const accountEnded = useAccountSessionEnded();
  const { place } = usePresentedRoute();
  const thisComputer = useThisComputerPlace(place);
  const deviceChecklist = thisComputer?.current === true ? <ThisDeviceOnboardingCard /> : null;
  return (
    <ShellSidebar aria-label={t`Workspace`}>
      {accountEnded || window.okDesktop?.config?.cloudServer === null ? (
        thisComputer === undefined ? (
          <ShellSignedOutNotice />
        ) : (
          <>
            <SignedOutDesktopSidebar place={place} thisComputer={thisComputer} />
            <SidebarFooter>
              {deviceChecklist}
              <SidebarMenu>
                <ReportBugSidebarItem />
              </SidebarMenu>
            </SidebarFooter>
          </>
        )
      ) : accountLoad.kind === 'ready' ? (
        <SignedInSidebar
          accountId={accountLoad.data.id}
          account={accountLoad.data}
          brainSignOut={brainSignOut}
          settingsReturn={settingsReturn}
          thisComputer={thisComputer}
        />
      ) : accountLoad.kind === 'loading' ? (
        <>
          <SidebarHeader>
            <span className="sr-only">
              <Trans>Loading</Trans>
            </span>
            <SidebarMenuSkeleton showIcon className="h-9" />
          </SidebarHeader>
          <ShellSidebarLoadingFooter>{deviceChecklist}</ShellSidebarLoadingFooter>
        </>
      ) : (
        <>
          <ShellLoadErrorToast
            message={t`Couldn't load account details.`}
            onRetry={() => account.refetch()}
          />
          <SidebarFooter className="mt-auto">{deviceChecklist}</SidebarFooter>
        </>
      )}
    </ShellSidebar>
  );
}

export function ShellSidebarLoadingFooter({ children }: { children?: ReactNode }) {
  const { railed } = useShellSidebar();
  return (
    <SidebarFooter className="mt-auto">
      {children}
      <SidebarMenu>
        <ReportBugSidebarItem />
        <SidebarMenuItem aria-hidden="true">
          {railed ? (
            <div className="flex h-10 items-center justify-center">
              <Skeleton className="size-6 rounded-full" />
            </div>
          ) : (
            <SidebarMenuSkeleton showIcon className="h-10" />
          )}
        </SidebarMenuItem>
      </SidebarMenu>
    </SidebarFooter>
  );
}

function preserveSidebarFocusOnResize(layout: HTMLDivElement, content: HTMLDivElement) {
  const short = window.matchMedia('(max-height: 32rem)');
  const selectViewport = () => {
    layout.toggleAttribute('data-short', short.matches);
    return short.matches ? layout : content;
  };
  let viewport = selectViewport();
  let windowHeight = window.innerHeight;
  let viewportHeight = viewport.clientHeight;

  function visibleFocus() {
    const focused = deepActiveElement();
    if (focused === null || !containsComposed(layout, focused)) return null;
    const { top, bottom } = focused.getBoundingClientRect();
    if (!containsComposed(viewport, focused)) {
      return top >= 0 && bottom <= windowHeight ? focused : null;
    }
    const visibleTop = viewport.getBoundingClientRect().top + viewport.clientTop;
    return top >= visibleTop && bottom <= visibleTop + viewportHeight ? focused : null;
  }

  function reveal(focused: HTMLElement | null) {
    if (focused === null || !containsComposed(viewport, focused)) return;
    const visibleTop = viewport.getBoundingClientRect().top + viewport.clientTop;
    const visibleBottom = visibleTop + viewport.clientHeight;
    const { top, bottom } = focused.getBoundingClientRect();
    const { scrollMarginTop, scrollMarginBottom } = getComputedStyle(focused);
    const above = top - Number.parseFloat(scrollMarginTop) - visibleTop;
    const below = bottom + Number.parseFloat(scrollMarginBottom) - visibleBottom;
    if (above < 0) viewport.scrollTop += Math.floor(above);
    else if (below > 0) viewport.scrollTop += Math.ceil(below);
  }

  function switchViewport() {
    const focused = visibleFocus();
    const offset = viewport.scrollTop;
    viewport = selectViewport();
    viewport.scrollTop = offset;
    reveal(focused);
    windowHeight = window.innerHeight;
    viewportHeight = viewport.clientHeight;
  }

  const resize = new ResizeObserver(() => {
    if (short.matches !== layout.hasAttribute('data-short')) return;
    if (window.innerHeight !== windowHeight) reveal(visibleFocus());
    windowHeight = window.innerHeight;
    viewportHeight = viewport.clientHeight;
  });

  short.addEventListener('change', switchViewport);
  resize.observe(layout);
  resize.observe(content);
  return () => {
    short.removeEventListener('change', switchViewport);
    resize.disconnect();
    layout.removeAttribute('data-short');
  };
}

function SignedInSidebar({
  accountId,
  account,
  brainSignOut,
  settingsReturn,
  thisComputer,
}: {
  accountId: string;
  account: ShellAccount;
  brainSignOut: (() => void) | null;
  settingsReturn: string | null;
  thisComputer: ThisComputerPlace | undefined;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const { narrow, open, state } = useShellSidebar();
  const { route, cloud, brain } = useShellListLocation(accountId);
  const { place, workspaceAlias } = route;
  const queries = shellQueries(accountId);
  const workspacesRead = queries.workspaces();
  const workspacesQuery = useQuery(workspacesRead);
  const joining = useWorkspacesBeingJoined(accountId, workspacesRead.queryKey);
  const workspacesGuidance = useWorkspaceListGuidance(workspacesRead.queryKey, workspacesQuery);
  const workspacesLoad = deriveShellListLoad(workspacesQuery);
  const workspaces = workspacesLoad.kind === 'ready' ? shellWorkspaces(workspacesLoad.data) : null;
  const workspacesFailed = workspacesLoad.kind === 'failed' || workspacesLoad.kind === 'retrying';
  const current =
    cloud === null
      ? (workspaces?.find((workspace) => workspace.alias === workspaceAlias) ?? null)
      : (cloud.workspace ?? null);
  const currentWorkspaceAlias = current?.alias ?? workspaceAlias;
  const settingsLanding =
    current === null
      ? SETTINGS_GENERAL_SECTION
      : workspaceSettingsLanding(memberSettingsAccess(current), brainCapabilities());
  const inCurrentWorkspace = workspaces === null || current !== null;
  const shared = useSharedFiles(accountId);
  const guests = useGuestWorkspaces(accountId, workspaces);
  const guestAnswer = useGuestWorkspace(accountId, currentWorkspaceAlias, workspaces);
  const currentGuest = guestAnswer.kind === 'guest' ? guestAnswer.workspace : null;
  const outsideListedWorkspace =
    workspaceAlias !== null && !inCurrentWorkspace && currentGuest === null;
  const unreadScope =
    current?.workspaceId ??
    currentGuest?.workspaceId ??
    (workspaceAlias === null || (outsideListedWorkspace && guestAnswer.kind !== 'pending')
      ? null
      : undefined);
  const unread = useQuery({
    ...queries.unreadCounts(unreadScope ?? null),
    enabled: unreadScope !== undefined,
  }).data;
  const othersUnread = unread !== undefined && unread.total > unread.workspace;
  const landingAnswer = useLandingWorkspaceAnswer(
    accountId,
    workspaces ?? [],
    outsideListedWorkspace,
  ).data;
  const landing = landingAnswer === undefined ? null : landingWorkspaceOf(landingAnswer);
  const homeAlias =
    inCurrentWorkspace || currentGuest !== null ? currentWorkspaceAlias : (landing?.alias ?? null);
  const homeName = current?.name ?? currentGuest?.name ?? landing?.name ?? homeAlias;
  const thisComputerHome =
    outsideListedWorkspace && landingAnswer?.kind === 'this-computer' ? thisComputer : undefined;
  const workspaceHome =
    homeAlias !== null ? (
      <Link
        to="/$workspace"
        params={{ workspace: homeAlias }}
        activeOptions={{ exact: true }}
        onClick={(event) => {
          if (!isPlainActivation(event)) return;
          event.preventDefault();
          void openShellPage(router, {
            name: homeName ?? homeAlias,
            arrivalPath: workspaceHomePath(homeAlias),
            focus: 'stay',
            navigate: () =>
              router.navigate({ to: '/$workspace', params: { workspace: homeAlias } }),
          });
        }}
      />
    ) : thisComputerHome !== undefined ? (
      thisComputerHomeLink(thisComputerHome)
    ) : null;
  const sharedHere =
    current !== null
      ? filesInWorkspace(shared.files, current.workspaceId)
      : (currentGuest?.files ?? []);

  const onThisComputer = thisComputer?.current === true;
  const workspaceChecklist =
    onThisComputer || current === null || place.kind === 'workspace-settings' ? null : (
      <WorkspaceOnboardingCard
        key={`${accountId}:${current.workspaceId}`}
        accountId={accountId}
        workspaceId={current.workspaceId}
      />
    );
  const compactWorkspaceLayout =
    workspaceChecklist !== null &&
    place.kind !== 'account-settings' &&
    !narrow &&
    state === 'expanded';
  const workspaceLayout = useRef<HTMLDivElement>(null);
  const workspaceContent = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const layout = workspaceLayout.current;
    const content = workspaceContent.current;
    if (compactWorkspaceLayout && layout !== null && content !== null) {
      return preserveSidebarFocusOnResize(layout, content);
    }
  }, [compactWorkspaceLayout]);

  useEffect(() => {
    if (onThisComputer) rememberThisComputerAsLastPlace(accountId);
  }, [accountId, onThisComputer]);

  return (
    <>
      {place.kind === 'account-settings' ? (
        <>
          <AccountSettingsNav
            accountId={accountId}
            workspaces={workspaces}
            workspacesFailed={workspacesFailed}
          />
          {workspacesFailed ? (
            <ShellLoadErrorToast
              message={t`Couldn't load workspaces.`}
              description={workspacesGuidance}
              onRetry={() => workspacesQuery.refetch()}
            />
          ) : null}
        </>
      ) : place.kind === 'workspace-settings' ? (
        <ShellSettingsNav
          view="workspace"
          workspaceAlias={place.workspace}
          returnPath={settingsReturn}
        />
      ) : (
        <>
          <SidebarHeader>
            <SidebarMenu>
              <SidebarMenuItem>
                <WorkspaceSwitcher
                  accountId={accountId}
                  query={workspacesQuery}
                  workspaces={workspaces}
                  joining={joining}
                  current={current}
                  guests={guests}
                  currentGuest={currentGuest}
                  othersUnread={othersUnread}
                  {...(thisComputer === undefined ? {} : { thisComputer })}
                />
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarHeader>
          <div
            ref={workspaceLayout}
            className={cn(
              'group/workspace-sidebar contents',
              compactWorkspaceLayout &&
                'scroll-fade-mask subtle-scrollbar min-h-0 flex-1 flex-col data-short:relative data-short:flex data-short:overflow-y-auto data-short:pb-4',
            )}
          >
            <SidebarContent
              ref={workspaceContent}
              className={cn(
                'scroll-fade-mask mb-3',
                compactWorkspaceLayout && 'group-data-short/workspace-sidebar:contents',
              )}
            >
              <ShellSidebarRailSeparator />
              {thisComputer?.current === true ? (
                <ThisComputerPlaceLinks thisComputer={thisComputer} />
              ) : workspaceAlias !== null && workspaceHome !== null ? (
                <ShellPlaceLinks
                  home={workspaceHome}
                  members={
                    current?.canManageMembers ? (
                      <Link
                        to="/$workspace/~/settings/$"
                        params={{ workspace: current.alias, _splat: SETTINGS_MEMBERS_SECTION }}
                        onClick={(event) => {
                          if (!isPlainActivation(event)) return;
                          event.preventDefault();
                          void openWorkspaceSettings(router, {
                            workspace: current.alias,
                            section: SETTINGS_MEMBERS_SECTION,
                          });
                        }}
                      />
                    ) : null
                  }
                  settings={
                    inCurrentWorkspace ? (
                      <Link
                        to="/$workspace/~/settings/$"
                        params={{
                          workspace: current?.alias ?? workspaceAlias,
                          _splat: settingsLanding,
                        }}
                        disabled={current === null}
                        tabIndex={0}
                        onClick={(event) => {
                          if (current === null || !isPlainActivation(event)) return;
                          event.preventDefault();
                          void openWorkspaceSettings(router, {
                            workspace: current.alias,
                            section: settingsLanding,
                          });
                        }}
                      />
                    ) : null
                  }
                />
              ) : null}
              {thisComputer?.current === true ? (
                <ThisComputerBrainList place={place} />
              ) : current !== null ? (
                <ShellBrainList
                  key={current.workspaceId}
                  accountId={accountId}
                  queries={queries}
                  workspace={current}
                  currentBrain={brain}
                />
              ) : workspaceAlias === null || workspaces !== null ? null : workspacesFailed ? (
                <ShellLoadErrorToast
                  message={t`Couldn't load workspaces.`}
                  description={workspacesGuidance}
                  onRetry={() => workspacesQuery.refetch()}
                />
              ) : (
                <SidebarGroup>
                  <span className="sr-only">
                    <Trans>Loading</Trans>
                  </span>
                  <SidebarMenuSkeleton showIcon />
                  <SidebarMenuSkeleton showIcon />
                </SidebarGroup>
              )}
              <ShellSharedFileList files={sharedHere} />
            </SidebarContent>
            {workspaceChecklist === null ? null : (
              <SidebarFooter
                className={cn(
                  '-mb-2 shrink-0 empty:hidden',
                  compactWorkspaceLayout && 'group-data-short/workspace-sidebar:mt-3',
                  open &&
                    compactWorkspaceLayout &&
                    'group-data-short/workspace-sidebar:[&>div>section[aria-labelledby]]:min-w-0',
                )}
              >
                {workspaceChecklist}
              </SidebarFooter>
            )}
          </div>
        </>
      )}
      <SidebarFooter>
        {onThisComputer ? <ThisDeviceOnboardingCard /> : null}
        {place.kind === 'account-settings' ? workspaceChecklist : null}
        <SidebarMenu>
          <ReportBugSidebarItem />
          {current === null ? null : <ShellPlanCard workspace={current} />}
          <SidebarMenuItem>
            <ShellAccountMenu accountId={accountId} account={account} brainSignOut={brainSignOut} />
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </>
  );
}
