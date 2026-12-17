import { APP_HEADER_HEIGHT } from '@inkeep/openknowledge-core/constants/chrome';
import { Trans, useLingui } from '@lingui/react/macro';
import { useRouter, useRouterState } from '@tanstack/react-router';
import { type CSSProperties, useEffect, useEffectEvent, useReducer, useRef, useState } from 'react';
import { AppUpdateRequiredBanner } from '@/components/AppUpdateRequiredBanner';
import { type AppHeaderHost, AppHeaderHostContext } from '@/components/app-header-host';
import { CornerCardStack } from '@/components/CornerCardStack';
import { FilesToolbarActionContext } from '@/components/files-toolbar-action';
import { HeaderBannerArea } from '@/components/HeaderBanner';
import { PaletteBrainSwitchContext } from '@/components/palette-brain-switch';
import { PaletteSettingsContext } from '@/components/palette-settings';
import { SettingsShortcutHandler } from '@/components/SettingsShortcutHandler';
import { StaleTabReloadBanner } from '@/components/StaleTabReloadBanner';
import { SettingsPageOpenerContext } from '@/components/settings/settings-page-opener';
import { UpdateNoticeToasts } from '@/components/UpdateNoticeToasts';
import { Button } from '@/components/ui/base-button';
import { SidebarMenuSkeleton } from '@/components/ui/base-sidebar';
import {
  ShellSidebar,
  ShellSidebarInset,
  ShellSidebarProvider,
  useShellSidebar,
} from '@/components/ui/shell-sidebar';
import { Skeleton } from '@/components/ui/skeleton';
import { useProactiveCardsCoordinator } from '@/hooks/use-proactive-cards';
import { useAppUpdateRequired } from '@/lib/app-update-required';
import { useAccountSessionEnded } from '@/lib/brain-session-ended';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { cn } from '@/lib/utils';
import { useNotificationsLive } from '@/notifications/notification-queries';
import { SettingsSearchProvider } from '@/settings/search/settings-search';
import { useOpenSettingsPage } from './account-settings-opener';
import { BrainScopeOutlet } from './BrainScopeOutlet';
import { BrainSettingsToolbarLink } from './BrainSettingsToolbarLink';
import { BrainLayoutSkeleton, SKELETON_DELAYED_FADE_CLASS } from './BrainSkeleton';
import { BrainSwitchFailureToast } from './BrainSwitchFailureToast';
import { preserveCurrentFocus } from './brain-switch';
import {
  PageSaysBackgroundProcessNeedsYou,
  useBackgroundProcessNeedsYou,
} from './desktop-window/background-process-message';
import { TerminalAccountNotice } from './desktop-window/terminal-account-notice';
import { UnsavedSignInBanner } from './desktop-window/UnsavedSignInBanner';
import { windowBridge } from './desktop-window/window-bridge';
import { setLeavingKeyGate } from './leaving-key-gate';
import { PendingBrainFollowers } from './PendingBrainFollowers';
import { rememberedLandingBrain } from './remembered-landing';
import { SettingsSearchShortcut } from './SettingsSearch';
import { ShellCachedLanguage } from './ShellCachedLanguage';
import { ShellDirection } from './ShellDirection';
import { ShellDocumentTitle } from './ShellDocumentTitle';
import {
  ShellJoinWorkspaceButton,
  useTopBarJoinFailureToast,
  useTopBarJoinOffer,
} from './ShellJoinWorkspaceButton';
import { ShellNotificationToasts } from './ShellNotificationToasts';
import { SHELL_PAGE_CARD_CLASS, ShellPageFrame } from './ShellPage';
import { ShellSearchPalette } from './ShellSearchPalette';
import { ShellSidebarLoadingFooter, ShellSidebarNav } from './ShellSidebarNav';
import { ShellSwitchStatus, SwitchUploadsPrompt, UploadsStoppedToast } from './ShellSwitchFeedback';
import { ShellTopBar, ShellTopBarActions } from './ShellTopBar';
import { ShellActionsHoldContext, useShellBell } from './ShellWorkspaceBell';
import { shellNotificationsSource } from './shell-data';
import { useShellPaletteBrainSwitch } from './shell-palette-brains';
import type { ShellPlace } from './shell-place-state';
import { setShellSidebarSavedOpen, useShellSidebarSavedOpen } from './shell-sidebar-preference';
import {
  brainSidebarPlaceEvent,
  deriveShellSidebar,
  initialBrainSidebar,
  shellSidebarChange,
  shellSidebarOpen,
  transitionBrainSidebar,
} from './shell-sidebar-state';
import { usePresentedRoute, useShellLeaving, useShellLocation } from './use-shell-location';

const PaletteSettings = lazyWithPreload(
  () => import('./palette-settings').then((module) => ({ default: module.PaletteSettings })),
  { savedForOffline: true },
);

const SHELL_STYLE = { '--ok-app-header-height': APP_HEADER_HEIGHT } as CSSProperties;

const OUTLINE_SIDEBAR_ROWS = 4;

function OutlineSidebarFooter() {
  const { narrow } = useShellSidebar();
  return narrow ? null : <ShellSidebarLoadingFooter />;
}

export function ShellDoorwayOutline() {
  const [landingBrain] = useState(rememberedLandingBrain);
  return <ShellFrameOutline landingBrain={landingBrain} />;
}

export function ShellFrameOutline({ landingBrain = null }: { landingBrain?: string | null }) {
  const { t } = useLingui();
  const savedOpen = useShellSidebarSavedOpen();
  const sidebarOpen = landingBrain === null && savedOpen;
  return (
    <>
      <span className="sr-only">
        <Trans>Loading</Trans>
      </span>
      <ShellSidebarProvider
        data-slot="shell-frame-outline"
        className="flex-col"
        style={SHELL_STYLE}
        open={sidebarOpen}
      >
        <div
          aria-hidden="true"
          className={cn(
            'flex h-(--ok-app-header-height) w-full shrink-0 items-center justify-between px-2.5',
            SKELETON_DELAYED_FADE_CLASS,
          )}
        >
          <Skeleton className="h-6 w-32" />
          <Skeleton className="size-6 rounded-full" />
        </div>
        <div className="flex min-h-0 w-full flex-1">
          <ShellSidebar aria-label={t`Workspace`}>
            <div
              aria-hidden="true"
              className={cn('flex flex-col gap-1 p-2', SKELETON_DELAYED_FADE_CLASS)}
            >
              {Array.from({ length: OUTLINE_SIDEBAR_ROWS }, (_, index) =>
                sidebarOpen ? (
                  // biome-ignore lint/suspicious/noArrayIndexKey: placeholder rows have no identity
                  <SidebarMenuSkeleton key={index} showIcon />
                ) : (
                  // biome-ignore lint/suspicious/noArrayIndexKey: placeholder rows have no identity
                  <Skeleton key={index} className="m-2 size-4 rounded-md" />
                ),
              )}
            </div>
            <OutlineSidebarFooter />
          </ShellSidebar>
          <ShellSidebarInset>
            {landingBrain === null ? (
              <ShellPageFrame aria-hidden="true">
                <div className={SHELL_PAGE_CARD_CLASS} />
              </ShellPageFrame>
            ) : (
              <BrainLayoutSkeleton brainPath={landingBrain} />
            )}
          </ShellSidebarInset>
        </div>
      </ShellSidebarProvider>
    </>
  );
}

function ShellWindowBanners({ desktopWindow }: { desktopWindow: boolean }) {
  if (window.okDesktop?.config?.cloudServer === null) return null;
  return desktopWindow ? <UnsavedSignInBanner /> : <StaleTabReloadBanner />;
}

function FramelessLayout({ desktopWindow }: { desktopWindow: boolean }) {
  return (
    <HeaderBannerArea>
      <ShellWindowBanners desktopWindow={desktopWindow} />
      <BrainScopeOutlet />
    </HeaderBannerArea>
  );
}

function isBrainPlace(place: ShellPlace): boolean {
  return place.kind === 'project' || place.kind === 'local-brain';
}

function cardsCanShowAt(place: ShellPlace): boolean {
  return place.kind !== 'frameless' && place.kind !== 'cloud-brain-by-identity';
}

export function ShellFrame({ desktopWindow = false }: { desktopWindow?: boolean }) {
  const { place } = usePresentedRoute();
  useProactiveCardsCoordinator({
    brainOpen: isBrainPlace(place),
    cardsCanShow: cardsCanShowAt(place),
  });
  if (place.kind === 'frameless') return <FramelessLayout desktopWindow={desktopWindow} />;
  return <ShellLayout desktopWindow={desktopWindow} />;
}

function ThisMacHomeSaysBackgroundProcessNeedsYou() {
  return useBackgroundProcessNeedsYou() ? <PageSaysBackgroundProcessNeedsYou /> : null;
}

function HomeMenuActions() {
  const { history } = useRouter();
  const { open, toggleSidebar } = useShellSidebar();
  const toggleHomeSidebar = useEffectEvent(() => toggleSidebar());

  useEffect(
    () =>
      subscribeLocalMenuAction(
        ['toggle-sidebar', 'navigate-back', 'navigate-forward'],
        (action) => {
          switch (action) {
            case 'toggle-sidebar':
              toggleHomeSidebar();
              break;
            case 'navigate-back':
              history.back();
              break;
            case 'navigate-forward':
              history.forward();
              break;
          }
        },
      ),
    [history],
  );

  useEffect(() => {
    windowBridge().editor.notifyViewMenuStateChanged({ sidebarVisible: open });
  }, [open]);

  return null;
}

function ShellLayout({ desktopWindow }: { desktopWindow: boolean }) {
  const presented = usePresentedRoute();
  const locationHref = useRouterState({ select: (state) => state.location.href });
  const shownHref = useRouterState({ select: (state) => state.resolvedLocation?.href ?? null });
  const inSettings = presented.settingsView !== null;
  const brainOpen = presented.place.kind === 'project' || presented.place.kind === 'local-brain';
  const content = useRef<HTMLDivElement>(null);
  const focusContent = () => {
    const heading = content.current?.querySelector<HTMLElement>('[data-slot="arrival-heading"]');
    (heading ?? content.current)?.focus({ preventScroll: true });
  };
  const [settingsReturn, setSettingsReturn] = useState<string | null>(null);
  const shownAddress = brainOpen ? shownHref : presented.pagePath;
  if (!inSettings && settingsReturn !== shownAddress) setSettingsReturn(shownAddress);
  const leaving = useShellLeaving();
  const [header, setHeader] = useState<HTMLElement | null>(null);
  const [leading, setLeading] = useState<HTMLElement | null>(null);
  const [leadingSlot, setLeadingSlot] = useState<HTMLElement | null>(null);
  const [centre, setCentre] = useState<HTMLElement | null>(null);
  const [centreSlot, setCentreSlot] = useState<HTMLElement | null>(null);
  const [trailing, setTrailing] = useState<HTMLElement | null>(null);
  const [trailingSlot, setTrailingSlot] = useState<HTMLElement | null>(null);
  const [paneSlot, setPaneSlot] = useState<HTMLElement | null>(null);
  const [brainSignOut, setBrainSignOut] = useState<(() => void) | null>(null);
  const [onAccountSignOutChange] = useState(
    () => (next: (() => void) | null) => setBrainSignOut(() => next),
  );
  const [actionClaims, setActionClaims] = useState(0);
  const [actionHolds, setActionHolds] = useState(0);
  const [actionsInPage, setActionsInPage] = useState(false);
  if (actionHolds === 0 && actionsInPage !== actionClaims > 0) setActionsInPage(actionClaims > 0);
  const bell = useShellBell();
  useNotificationsLive(bell === null ? null : shellNotificationsSource(bell.accountId));
  const [claimActions] = useState(() => () => {
    setActionClaims((claims) => claims + 1);
    return () => setActionClaims((claims) => claims - 1);
  });
  const [holdActions] = useState(() => () => {
    setActionHolds((holds) => holds + 1);
    return () => setActionHolds((holds) => holds - 1);
  });
  const savedOpen = useShellSidebarSavedOpen();
  const [brainSidebar, dispatchBrainSidebar] = useReducer(
    transitionBrainSidebar,
    brainOpen,
    initialBrainSidebar,
  );
  const placeEvent = brainSidebarPlaceEvent(brainSidebar, brainOpen);
  if (placeEvent !== null) dispatchBrainSidebar(placeEvent);
  const paletteBrainSwitch = useShellPaletteBrainSwitch();
  const openSettingsPage = useOpenSettingsPage();
  const accountEnded = useAccountSessionEnded();
  const updateRequired = useAppUpdateRequired();
  const sidebar = deriveShellSidebar({
    brain: brainSidebar,
    savedOpen,
    accountEnded: accountEnded && !desktopWindow,
  });
  const changeSidebar = (open: boolean) => {
    const change = shellSidebarChange(sidebar, open);
    if (change.kind === 'save-preference') setShellSidebarSavedOpen(change.open);
    else if (change.kind === 'brain-sidebar') dispatchBrainSidebar(change.event);
  };
  const { brainName } = useShellLocation();
  const joinOffered = useTopBarJoinOffer() !== null;
  useTopBarJoinFailureToast();
  const host: AppHeaderHost = {
    slots:
      header &&
      leading &&
      leadingSlot &&
      centre &&
      centreSlot &&
      trailing &&
      trailingSlot &&
      paneSlot
        ? { header, leading, leadingSlot, centre, centreSlot, trailing, trailingSlot, paneSlot }
        : null,
    brainName: brainName,
    onAccountSignOutChange,
    joinAction: actionsInPage && joinOffered ? <ShellJoinWorkspaceButton /> : null,
    actions: actionsInPage ? <ShellTopBarActions /> : null,
    actionsUnread: bell?.unread ?? 0,
    claimActions,
  };

  useEffect(() => {
    if (!leaving) return;
    const brainOwned = [content.current, leadingSlot, trailingSlot, paneSlot];
    setLeavingKeyGate(
      ({ target, metaKey, ctrlKey }) =>
        metaKey ||
        ctrlKey ||
        target === document.body ||
        target === document.documentElement ||
        (target instanceof Node && brainOwned.some((owner) => owner?.contains(target) === true)),
    );
    return () => setLeavingKeyGate(null);
  }, [leaving, leadingSlot, trailingSlot, paneSlot]);
  const layout = (
    <SettingsPageOpenerContext value={openSettingsPage}>
      {!brainOpen && <SettingsShortcutHandler />}
      <ShellDirection>
        <ShellSidebarProvider
          className="flex-col"
          style={SHELL_STYLE}
          open={shellSidebarOpen(sidebar)}
          openLocked={sidebar.kind === 'signed-out'}
          onOpenChange={changeSidebar}
          drawerCloseKey={locationHref}
          onKeyDownCapture={() => preserveCurrentFocus(presented.pagePath)}
          onPointerDownCapture={() => preserveCurrentFocus(presented.pagePath)}
        >
          {desktopWindow &&
          (presented.place.kind === 'home' || presented.place.kind === 'this-computer-home') ? (
            <HomeMenuActions />
          ) : null}
          {presented.place.kind === 'this-computer-home' ? (
            <ThisMacHomeSaysBackgroundProcessNeedsYou />
          ) : null}
          <Button
            variant="outline"
            className="sr-only focus-visible:not-sr-only focus-visible:absolute focus-visible:start-2 focus-visible:top-2 focus-visible:z-50"
            onClick={() => content.current?.focus()}
          >
            <Trans>Skip to content</Trans>
          </Button>
          <ShellTopBar
            brainInert={leaving}
            actionsClaimed={actionsInPage}
            search={
              brainOpen || accountEnded ? null : (
                <PaletteBrainSwitchContext value={paletteBrainSwitch}>
                  <ShellSearchPalette />
                </PaletteBrainSwitchContext>
              )
            }
            slotSetters={{
              header: setHeader,
              leading: setLeading,
              leadingSlot: setLeadingSlot,
              centre: setCentre,
              centreSlot: setCentreSlot,
              trailing: setTrailing,
              trailingSlot: setTrailingSlot,
              paneSlot: setPaneSlot,
            }}
          />
          <SettingsSearchProvider active={inSettings}>
            {inSettings ? <SettingsSearchShortcut /> : null}
            <div className="flex min-h-0 w-full flex-1">
              <ShellSidebarNav
                brainSignOut={brainSignOut}
                settingsReturn={inSettings ? settingsReturn : null}
              />
              <ShellSidebarInset
                ref={content}
                tabIndex={-1}
                data-slot="shell-content"
                inert={leaving}
              >
                <BrainSwitchFailureToast onFocusLost={focusContent} />
                <UploadsStoppedToast />
                <HeaderBannerArea onFocusLost={focusContent}>
                  {updateRequired && (inSettings || !brainOpen) ? (
                    <AppUpdateRequiredBanner />
                  ) : null}
                  <ShellWindowBanners desktopWindow={desktopWindow} />
                  {desktopWindow ? <TerminalAccountNotice /> : null}
                  <AppHeaderHostContext value={host}>
                    <PaletteBrainSwitchContext value={paletteBrainSwitch}>
                      <PaletteSettingsContext value={PaletteSettings}>
                        <FilesToolbarActionContext value={<BrainSettingsToolbarLink />}>
                          <ShellDocumentTitle desktopWindow={desktopWindow}>
                            <BrainScopeOutlet />
                          </ShellDocumentTitle>
                        </FilesToolbarActionContext>
                      </PaletteSettingsContext>
                    </PaletteBrainSwitchContext>
                  </AppHeaderHostContext>
                </HeaderBannerArea>
              </ShellSidebarInset>
            </div>
          </SettingsSearchProvider>
          {presented.brainPath === null ? <ShellCachedLanguage /> : null}
          {desktopWindow ? null : <ShellNotificationToasts />}
          <PendingBrainFollowers />
          <CornerCardStack hidden={!cardsCanShowAt(presented.place)} onFocusLost={focusContent} />
          <UpdateNoticeToasts />
          <ShellSwitchStatus />
          <SwitchUploadsPrompt />
        </ShellSidebarProvider>
      </ShellDirection>
    </SettingsPageOpenerContext>
  );
  return <ShellActionsHoldContext value={holdActions}>{layout}</ShellActionsHoldContext>;
}
