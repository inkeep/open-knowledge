import { parseManagedArtifactName } from '@inkeep/openknowledge-core/constants/cc1';
import { APP_HEADER_HEIGHT } from '@inkeep/openknowledge-core/constants/chrome';
import { useLingui } from '@lingui/react/macro';
import {
  type ReactNode,
  Suspense,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createPortal } from 'react-dom';
import { ErrorBoundary } from 'react-error-boundary';
import { AccountMenu, AccountSignOutHandoff } from '@/components/AccountMenu';
import { AppHeaderHostContext, type AppHeaderSlots } from '@/components/app-header-host';
import { shouldShowAppMenubar } from '@/components/app-menubar-gate';
import { CloudFolderBadge } from '@/components/CloudFolderBadge';
import { takeAddToCloudResume } from '@/components/cloud/add-to-cloud-resume';
import { CloudFolderBranchRequestHost } from '@/components/cloud/CloudFolderBranchDialog';
import { LazyAddToCloudDialog } from '@/components/cloud/LazyAddToCloudDialog';
import { LocalBrainChip } from '@/components/cloud/LocalBrainChip';
import { FolderSyncPopover } from '@/components/folder-sync/FolderSyncPopover';
import {
  HEADER_OVERFLOW_SLACK_PX,
  HeaderOverflowActions,
} from '@/components/HeaderOverflowActions';
import { HeaderPaneButtons, useHeaderPaneButtonSet } from '@/components/HeaderPaneButtons';
import { HeaderSearchBar, onPillRenderError } from '@/components/HeaderSearchBar';
import { HelpPopover } from '@/components/HelpPopover';
import { InstanceBadge } from '@/components/InstanceBadge';
import { LazyOverlay } from '@/components/LazySurface';
import { NavigationHistoryControls } from '@/components/NavigationHistoryControls';
import { SettingsButton } from '@/components/SettingsButton';
import { SyncStatusDot } from '@/components/SyncStatusDot';
import { useDocumentContext } from '@/editor/DocumentContext';
import { useTrailingOverflow } from '@/hooks/use-trailing-overflow';
import { brainCapabilities, useServerServesSearch } from '@/lib/brain-capabilities';
import { useShownBrain } from '@/lib/brain-scope';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { extractFolderBasename } from '@/lib/path-utils';
import { useShowReportableDocument } from '@/lib/reportable-document';
import { useShownBrainName, useShownLocalBrainFolder } from '@/lib/shown-brain-listing';
import { useSingleFileMode } from '@/lib/single-file-mode';
import { useBrain } from '@/lib/use-brain';
import { cn } from '@/lib/utils';
import {
  readWindowControlsReserve,
  subscribeWindowControlsReserve,
} from '@/lib/window-controls-reserve';
import { NotificationBell } from '@/notifications/NotificationBell';
import { useHostedWorkspaceInbox } from '@/notifications/use-hosted-notifications';
import { PresenceBar } from '@/presence/PresenceBar';
import { usePresence } from '@/presence/use-presence';
import { openBrainSettingsPanel } from '@/settings/today/brain-settings-panel-store';

const AppMenubar = lazyWithPreload(() =>
  import('@/components/AppMenubar').then((m) => ({ default: m.AppMenubar })),
);

function preloadAddToCloudDialog(): void {
  void LazyAddToCloudDialog.preload();
}

const OpenInDesktopButton = lazyWithPreload(() =>
  import('@/components/OpenInDesktopButton').then((module) => ({
    default: module.OpenInDesktopButton,
  })),
);

const BackgroundHostBadge = lazyWithPreload(() =>
  import('@/components/BackgroundHostBadge').then((module) => ({
    default: module.BackgroundHostBadge,
  })),
);

export { APP_HEADER_HEIGHT };

const HEADER_FOCUSABLE_SELECTOR =
  'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])';

function hiddenInstanceBadgeLabelWidth(leading: HTMLElement): number {
  const label = leading.querySelector<HTMLElement>('[data-instance-badge-label]');
  const badge = label?.parentElement;
  if (!label || !badge) return 0;
  const maxWidth = Number.parseFloat(getComputedStyle(label).maxWidth);
  const natural = Number.isFinite(maxWidth)
    ? Math.min(label.scrollWidth, maxWidth)
    : label.scrollWidth;
  return natural + (Number.parseFloat(getComputedStyle(badge).columnGap) || 0);
}

function leadingBadgesWidth(leading: HTMLElement): number | null {
  const badges = leading.querySelector<HTMLElement>('[data-app-header-badges]');
  if (!badges) return null;
  if (badges.offsetWidth <= 0) return 0;
  return badges.offsetWidth + (Number.parseFloat(getComputedStyle(leading).columnGap) || 0);
}

function AppHeaderBadges({
  compact,
  isElectronHost,
}: {
  compact: boolean;
  isElectronHost: boolean;
}) {
  return (
    <div data-app-header-badges="" className="flex items-center gap-1 empty:hidden">
      <InstanceBadge
        compact={compact}
        className={cn(isElectronHost && '[-webkit-app-region:no-drag]')}
      />
    </div>
  );
}

function laidOutChildren(element: Element): Element[] {
  return Array.from(element.children).flatMap((child) =>
    getComputedStyle(child).display === 'contents' ? laidOutChildren(child) : [child],
  );
}

function trailingWidth(elements: { readonly trailing: HTMLElement }): number {
  return (
    elements.trailing.offsetWidth +
    (Number.parseFloat(getComputedStyle(elements.trailing).marginInlineEnd) || 0)
  );
}

function centreFloorWidth(centre: HTMLElement): number {
  return laidOutChildren(centre).reduce(
    (width, child) =>
      width +
      (Number.parseFloat(getComputedStyle(child).minWidth) || child.getBoundingClientRect().width),
    0,
  );
}

interface AppHeaderProps {
  onOpenSearch: () => void;
  onSearchIntent: () => void;
}

export function AppHeader({ onOpenSearch, onSearchIntent }: AppHeaderProps) {
  const host = use(AppHeaderHostContext);
  if (host === null)
    return (
      <AppHeaderBar
        onOpenSearch={onOpenSearch}
        onSearchIntent={onSearchIntent}
        slots={null}
        hostBrainName={null}
        hostJoinAction={null}
        hostActions={null}
        hostActionsUnread={0}
      />
    );
  if (host.slots === null) return null;
  return (
    <>
      <AppHeaderBar
        onOpenSearch={onOpenSearch}
        onSearchIntent={onSearchIntent}
        slots={host.slots}
        hostBrainName={host.brainName}
        hostJoinAction={host.joinAction}
        hostActions={host.actions}
        hostActionsUnread={host.actionsUnread}
      />
      <HostActionsClaim claim={host.claimActions} />
      <AccountSignOutHandoff onSignOutChange={host.onAccountSignOutChange} />
    </>
  );
}

function HostActionsClaim({ claim }: { claim: () => () => void }) {
  useLayoutEffect(claim, [claim]);
  return null;
}

function AppHeaderBar({
  onOpenSearch,
  onSearchIntent,
  slots,
  hostBrainName,
  hostJoinAction,
  hostActions,
  hostActionsUnread,
}: AppHeaderProps & {
  slots: AppHeaderSlots | null;
  hostBrainName: string | null;
  hostJoinAction: ReactNode;
  hostActions: ReactNode;
  hostActionsUnread: number;
}) {
  const { t, i18n } = useLingui();
  const singleFile = useSingleFileMode();
  const searchAvailable = useServerServesSearch();
  const { cloudFolderMirror } = brainCapabilities();
  const { activeDocName, activeProvider, systemProvider } = useDocumentContext();
  const presence = usePresence(activeProvider, systemProvider, activeDocName);
  useShowReportableDocument(activeProvider);
  const managedArtifact = activeDocName ? parseManagedArtifactName(activeDocName) : null;
  const desktopBridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  const isElectronHost = desktopBridge != null;
  const foldsBadges = isElectronHost && desktopBridge.platform !== 'darwin';
  const shownBrain = useShownBrain();
  const shownFolder = useShownLocalBrainFolder();
  const shownBrainName = useShownBrainName();
  const project = useBrain();
  const brainName =
    hostBrainName ??
    shownBrainName ??
    (project === null ? null : extractFolderBasename(project.contentDir) || null);
  const [syncDotShown, setSyncDotShown] = useState(false);
  const canStartSync =
    desktopBridge !== undefined &&
    desktopBridge.config.cloudServer !== null &&
    shownBrain?.kind === 'local';
  const [syncToCloudOpen, setSyncToCloudOpen] = useState(false);
  const [syncResumedAfterSignIn, setSyncResumedAfterSignIn] = useState(false);
  useEffect(() => {
    if (!canStartSync || !takeAddToCloudResume()) return;
    setSyncResumedAfterSignIn(true);
    setSyncToCloudOpen(true);
  }, [canStartSync]);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [badgeCompact, setBadgeCompact] = useState(false);
  const badgeCompactRef = useRef(false);
  const [searchIconOnly, setSearchIconOnly] = useState(false);
  const searchIconOnlyRef = useRef(false);
  const searchBarFloorRef = useRef(0);
  const leadingBadgesRef = useRef({ width: 0, labelWidth: 0, hasLabel: false });
  const [ownHeader, setHeader] = useState<HTMLElement | null>(null);
  const [ownLeading, setLeading] = useState<HTMLDivElement | null>(null);
  const [ownTrailing, setTrailing] = useState<HTMLDivElement | null>(null);
  const [ownCentre, setCentre] = useState<HTMLDivElement | null>(null);
  const header = slots?.header ?? ownHeader;
  const leading = slots?.leading ?? ownLeading;
  const trailing = slots?.trailing ?? ownTrailing;
  const centre = slots?.centre ?? ownCentre;
  const overflowTriggerRef = useRef<HTMLButtonElement>(null);
  const overflowFocusRemovedRef = useRef(false);

  const hostedInbox = useHostedWorkspaceInbox();
  const unreadNotifications = slots === null ? (hostedInbox?.unread ?? 0) : hostActionsUnread;
  const paneButtonSet = useHeaderPaneButtonSet();
  const controlsReserve = useSyncExternalStore(
    subscribeWindowControlsReserve,
    readWindowControlsReserve,
    readWindowControlsReserve,
  );
  const trailingContentSignature = [
    String(canStartSync),
    String(cloudFolderMirror),
    String(managedArtifact != null),
    String(unreadNotifications > 0),
    String(hostJoinAction != null),
    paneButtonSet.join(','),
    String(syncDotShown),
    i18n.locale,
    presence.current.length,
    presence.crossDoc.length,
    controlsReserve,
  ].join('|');

  const { overflowed: actionsOverflowed, remeasuring: actionsRemeasuring } = useTrailingOverflow({
    header,
    leading,
    trailing,
    centre,
    signature: trailingContentSignature,
    deferRemeasure: overflowOpen,
    slack: HEADER_OVERFLOW_SLACK_PX,
    measureTrailingWidth: trailingWidth,
    measureAvailableWidth: (elements, latchedTrailingWidth) => {
      const headerWidth = elements.header.offsetWidth;
      if (centre === null || laidOutChildren(centre).length === 0) searchBarFloorRef.current = 0;
      else if (!searchIconOnlyRef.current) searchBarFloorRef.current = centreFloorWidth(centre);
      const centreFloor = searchBarFloorRef.current;
      const badgesWidth = leadingBadgesWidth(elements.leading);
      if (badgesWidth !== null) {
        const labelWidth = hiddenInstanceBadgeLabelWidth(elements.leading);
        leadingBadgesRef.current = {
          width: badgesWidth + (badgeCompactRef.current ? labelWidth : 0),
          labelWidth,
          hasLabel: elements.leading.querySelector('[data-instance-badge-label]') != null,
        };
      }
      const badges = leadingBadgesRef.current;
      const leadingWidth =
        elements.leading.offsetWidth +
        (Number.parseFloat(getComputedStyle(elements.leading).marginInlineStart) || 0);
      const leadingExpandedWidth =
        badgesWidth === null
          ? leadingWidth + badges.width
          : leadingWidth + (badgeCompactRef.current ? badges.labelWidth : 0);
      const compact =
        centre != null &&
        badges.hasLabel &&
        leadingExpandedWidth + centreFloor + latchedTrailingWidth + HEADER_OVERFLOW_SLACK_PX >
          headerWidth;
      badgeCompactRef.current = compact;
      setBadgeCompact(compact);
      const leadingSettledWidth = compact
        ? leadingExpandedWidth - badges.labelWidth
        : leadingExpandedWidth;
      const leadingOccupiedWidth = badgesWidth === null ? leadingWidth : leadingSettledWidth;
      const iconOnly =
        actionsOverflowed &&
        centreFloor > 0 &&
        leadingOccupiedWidth + centreFloor + trailingWidth(elements) + HEADER_OVERFLOW_SLACK_PX >
          headerWidth;
      searchIconOnlyRef.current = iconOnly;
      setSearchIconOnly(iconOnly);
      return headerWidth - leadingSettledWidth - centreFloor;
    },
  });
  useLayoutEffect(() => {
    if (!actionsOverflowed) setOverflowOpen(false);
  }, [actionsOverflowed]);
  useLayoutEffect(() => {
    if (actionsRemeasuring || !overflowFocusRemovedRef.current || !trailing) return;
    overflowFocusRemovedRef.current = false;
    const ownerDocument = trailing.ownerDocument;
    if (
      ownerDocument.activeElement !== null &&
      ownerDocument.activeElement !== ownerDocument.body
    ) {
      return;
    }
    if (actionsOverflowed) {
      overflowTriggerRef.current?.focus();
      return;
    }
    for (const control of trailing.querySelectorAll<HTMLElement>(HEADER_FOCUSABLE_SELECTOR)) {
      control.focus();
      if (ownerDocument.activeElement === control) return;
    }
  });
  const badgesFolded = (foldsBadges || singleFile) && actionsOverflowed;

  const trailingActions = (
    <>
      <PresenceBar {...presence} />
      {hostJoinAction}
      {!managedArtifact && (
        <Suspense fallback={null}>
          <OpenInDesktopButton doc={activeDocName} />
        </Suspense>
      )}
      {canStartSync && desktopBridge !== undefined ? (
        <LocalBrainChip
          bridge={desktopBridge}
          folder={shownFolder ?? ''}
          dialogOpen={syncToCloudOpen}
          onStartSync={() => {
            setSyncResumedAfterSignIn(false);
            setSyncToCloudOpen(true);
          }}
          onStartSyncIntent={preloadAddToCloudDialog}
        />
      ) : cloudFolderMirror ? (
        <CloudFolderBadge />
      ) : null}
      {cloudFolderMirror && (
        <Suspense fallback={null}>
          <BackgroundHostBadge />
        </Suspense>
      )}
      {cloudFolderMirror ? <CloudFolderBranchRequestHost /> : null}
      {actionsOverflowed ? null : <FolderSyncPopover />}
      {slots === null && <NotificationBell inbox={hostedInbox} />}
      {slots === null && <AccountMenu />}
      {!singleFile && slots === null && <SettingsButton onOpen={() => openBrainSettingsPanel()} />}
      {slots === null && <HelpPopover />}
      {hostActions}
    </>
  );

  const leadingControls = (
    <>
      {shouldShowAppMenubar() && (
        <Suspense fallback={null}>
          <AppMenubar className={slots === null ? 'ms-0.5' : '-ms-0.5'} />
        </Suspense>
      )}
      {isElectronHost && !singleFile && <NavigationHistoryControls />}
      {!badgesFolded && <AppHeaderBadges compact={badgeCompact} isElectronHost={isElectronHost} />}
    </>
  );

  const centreControls =
    !singleFile && searchAvailable ? (
      <ErrorBoundary
        fallbackRender={() => null}
        onError={onPillRenderError}
        resetKeys={[activeDocName]}
      >
        <HeaderSearchBar
          onClick={onOpenSearch}
          onIntent={onSearchIntent}
          brainName={brainName}
          iconOnly={searchIconOnly}
          compact={actionsOverflowed}
        />
      </ErrorBoundary>
    ) : null;

  const trailingControls = (
    <>
      {actionsOverflowed ? <FolderSyncPopover /> : null}
      <SyncStatusDot onShownChange={setSyncDotShown} />
      {actionsOverflowed ? (
        <HeaderOverflowActions
          unreadNotifications={unreadNotifications}
          triggerRef={overflowTriggerRef}
          open={overflowOpen}
          onOpenChange={setOverflowOpen}
          unmountedWhileFocusedRef={overflowFocusRemovedRef}
        >
          {badgesFolded && <AppHeaderBadges compact={false} isElectronHost={isElectronHost} />}
          {trailingActions}
        </HeaderOverflowActions>
      ) : (
        trailingActions
      )}
      <HeaderPaneButtons compact={actionsOverflowed} />
      {canStartSync && desktopBridge !== undefined ? (
        <LazyOverlay open={syncToCloudOpen} onDismiss={() => setSyncToCloudOpen(false)}>
          <LazyAddToCloudDialog
            open={syncToCloudOpen}
            onOpenChange={setSyncToCloudOpen}
            bridge={desktopBridge}
            signInOnOpen={!syncResumedAfterSignIn}
          />
        </LazyOverlay>
      ) : null}
    </>
  );

  if (slots !== null) {
    return (
      <>
        {createPortal(leadingControls, slots.leadingSlot)}
        {createPortal(centreControls, slots.centreSlot)}
        {createPortal(trailingControls, slots.trailingSlot)}
      </>
    );
  }

  return (
    // biome-ignore lint/a11y/useAriaPropsSupportedByRole: App mounts this header outside main, article and section, where it is the banner landmark and takes a name; the rule reads every header as generic.
    <header
      ref={setHeader}
      aria-label={t`Application`}
      data-app-header=""
      data-electron-drag={isElectronHost ? '' : undefined}
      className={cn(
        'grid h-[var(--ok-app-header-height,2.75rem)] w-full shrink-0 items-center',
        'grid-cols-[minmax(max-content,1fr)_minmax(0,auto)_minmax(max-content,1fr)] grid-rows-1',
        'max-md:pointer-coarse:grid-cols-[max-content_minmax(0,auto)_minmax(max-content,1fr)]',
        'bg-desk',
        isElectronHost &&
          '[-webkit-app-region:drag] [&_a]:[-webkit-app-region:no-drag] [&_button]:[-webkit-app-region:no-drag]',
      )}
    >
      <div
        ref={setLeading}
        data-app-header-leading=""
        className="flex min-w-0 items-center gap-1 justify-self-start ps-[calc(var(--ok-titlebar-reserve-left,0px)+0.625rem)] rtl:ps-[calc(var(--ok-titlebar-reserve-right,0px)+0.625rem)]"
      >
        {leadingControls}
      </div>
      <div
        ref={setCentre}
        data-app-header-center=""
        className="flex min-w-0 items-center justify-center"
      >
        {centreControls}
      </div>
      <div
        ref={setTrailing}
        data-app-header-trailing=""
        className={cn(
          'flex min-w-0 items-center justify-end gap-1 justify-self-end pe-2.5',
          '[&_[data-slot=presence-bar]]:px-0',
          isElectronHost &&
            'me-[var(--ok-titlebar-reserve-right,0px)] rtl:me-[var(--ok-titlebar-reserve-left,0px)]',
        )}
      >
        {trailingControls}
      </div>
    </header>
  );
}
