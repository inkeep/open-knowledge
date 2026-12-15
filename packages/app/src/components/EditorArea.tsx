import { parseExternalSkillDocName } from '@inkeep/openknowledge-core/constants/cc1';
import { detectEmbeddedHostFromBrowser } from '@inkeep/openknowledge-core/constants/embedded-host';
import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronLeft } from 'lucide-react';
import {
  type ReactNode,
  type Ref,
  Suspense,
  use,
  useDeferredValue,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createPortal } from 'react-dom';
import { useGroupRef, usePanelRef } from 'react-resizable-panels';
import { CommentOutboxCoordinator } from '@/comments/CommentOutboxCoordinator';
import { CommentsAwaitingDocumentSender } from '@/comments/CommentsAwaitingDocumentSender';
import { AssetPreview } from '@/components/AssetPreview';
import { BrainOpenStatus } from '@/components/BrainOpenStatus';
import { OkBlobRunnerPage } from '@/components/blob-run/OkBlobRunnerPage';
import { DocChangeNotice } from '@/components/DocChangeNotice';
import { DockWorkspace } from '@/components/DockWorkspace';
import { DocPanel, type PanelTab } from '@/components/DocPanel';
import { DocPanelToggle } from '@/components/DocPanelToggle';
import {
  consumePendingDocPanelTabRequest,
  subscribeToDocPanelTabRequests,
} from '@/components/doc-panel-events';
import { EditorSkeleton } from '@/components/EditorSkeleton';
import { EditorToolbar } from '@/components/EditorToolbar';
import { EmptyEditorState } from '@/components/EmptyEditorState';
import { useAttachFileListHost, useFileListHost } from '@/components/FileListHost';
import { FilePanel } from '@/components/FilePanel';
import { useFileSidebar } from '@/components/FileSidebarProvider';
import { FileVersionPreviewHost } from '@/components/FileVersionPreviewHost';
import { FolderOverview } from '@/components/FolderOverview';
import { LargeFileView } from '@/components/LargeFileEditorState';
import { LazyPanel } from '@/components/LazySurface';
import { MountStalledAffordance } from '@/components/MountStalledAffordance';
import type { SkillFileView } from '@/components/navigation-targets';
import { PageAddressAwaitingListing } from '@/components/PageAddressAwaitingListing';
import { PageAddressNotFound } from '@/components/PageAddressNotFound';
import { PropertyProvider } from '@/components/PropertyContext';
import { PANE_LABEL } from '@/components/pane-icons';
import { ShareReceiveMissPanel } from '@/components/ShareReceiveMissPanel';
import type { SkillFileDraft } from '@/components/SkillFileViewer';
import { Button } from '@/components/ui/base-button';
import {
  PANE_CARD_GAP_PX,
  PaneCard,
  SECONDARY_PANEL_SURFACE_CLASS,
} from '@/components/ui/pane-card';
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from '@/components/ui/resizable';
import { useDocumentEditorKind } from '@/components/use-document-editor-kind';
import {
  isBlobRunnerNewTabId,
  useDocumentContext,
  useDocumentTransition,
} from '@/editor/DocumentContext';
import { savedSessionOpensDocument } from '@/editor/editor-tabs';
import {
  FindReplaceController,
  type FindReplaceHandle,
} from '@/editor/find-replace/FindReplaceController';
import { InitialDocumentSelectionPendingContext } from '@/editor/initial-document-selection';
import { mountPromiseHasResolved } from '@/editor/mount-promise';
import { PendingBrainPresence } from '@/editor/PendingBrainPresence';
import { currentDocumentIndex } from '@/editor/page-list-cache';
import { syncPromiseHasResolved } from '@/editor/sync-promise';
import { useEditingSurface } from '@/editor/use-editing-surface';
import { useDocConflict } from '@/hooks/use-conflicts';
import { useDocumentStats } from '@/hooks/use-document-stats';
import { useNarrowViewport } from '@/hooks/use-narrow-viewport';
import { usePhoneLayout } from '@/hooks/use-phone-layout';
import { useSelectionStats } from '@/hooks/use-selection-stats';
import { useHostsAgentChats } from '@/lib/acp/agent-host';
import { useOffersAgentSetup } from '@/lib/acp/agent-setup';
import { currentRoute, pushRoute, useCurrentRoute } from '@/lib/app-route';
import { isCloudHost } from '@/lib/brain-capabilities';
import { DOCUMENT_MIN_WIDTH_PX, fileSidebarWidthPx, readSidePanelOpen } from '@/lib/brain-layout';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import {
  docNameFromHash,
  hashFromListedDoc,
  hashNamesDocumentOrFolder,
  isSameHash,
} from '@/lib/doc-hash';
import { getInitialDocPanelWidth, writeDocPanelWidth } from '@/lib/doc-panel-width-store';
import { dockTerminalPlacement } from '@/lib/dock-arrangement-store';
import { type DockLayout, dockPaneMinExtent, EMPTY_DOCK_LAYOUT } from '@/lib/dock-layout';
import type { DockNode } from '@/lib/dock-tree';
import { EMPTY_STATS } from '@/lib/document-stats';
import { focusAwayFromHiddenEditor, focusWaitsForEditor } from '@/lib/editor-hidden-focus';
import { type EditorSidebar, resolveEditorSidebarFit } from '@/lib/editor-sidebar-fit';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { isNoteWindow } from '@/lib/note-window-mode';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import type { PaneId } from '@/lib/pane-visibility-store';
import { usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import { ProfilerBoundary } from '@/lib/perf';
import { moveHostPreservingScroll, observeHostScrollRestore } from '@/lib/preserve-subtree-scroll';
import { revealEditor, revealEditorBeforeActing } from '@/lib/reveal-editor';
import {
  matchesShareReceiveMiss,
  pendingReceiveNavStore,
} from '@/lib/share/pending-receive-nav-store';
import { RIGHT_COLLAPSE_THRESHOLD, resolvePartition } from '@/lib/sidebar-partition';
import {
  applyToggleAtEveryWidth,
  openIntentAfterPartitionChange,
  readPins,
} from '@/lib/sidebar-pin-store';
import { documentPanelSide, useFileSidebarSide } from '@/lib/sidebar-side-store';
import { useSingleFileMode } from '@/lib/single-file-mode';
import { brainStorageScope } from '@/lib/storage-scope';
import { closeTimelineDiff, useTimelineDiffView } from '@/lib/timeline-diff-store';
import { toast } from '@/lib/toast';
import { useUnresolvedPageAddress } from '@/lib/unresolved-page-address';
import { EditorContentOnScreenContext } from '@/lib/use-editor-pane-on-screen';
import { cn } from '@/lib/utils';
import { setViewMenuState } from '@/lib/view-menu-state-store';
import { withViewTransition } from '@/lib/view-transition';
import { FollowFrame } from '@/presence/FollowFrame';
import { AgentSetupCard } from './AgentSetupCard';
import { AgentsPanelMount } from './AgentsPanel';
import { BottomComposer } from './BottomComposer';
import { EditorActivityPool } from './EditorActivityPool';
import { EditorFooter } from './EditorFooter';
import type { EditorMode } from './EditorPane';
import {
  EditorWorkspace,
  type EditorWorkspaceActivityBindings,
  type EditorWorkspacePaneRenderContext,
} from './EditorWorkspace';
import { shouldPaintOverlay } from './editor-area-overlay';
import {
  type RailPanelSpaceRefusal,
  reportUnexpectedPanelGroupFailure,
  resolveRailPanelSpace,
  resolveRailPanelSpacePx,
} from './editor-area-panel-space';
import { DOC_PANEL_ID, findResidualPanelId } from './editor-area-rail-registry';
import { computeStickyRepinLayout } from './editor-area-sticky-repin';
import { focusDestinationEditor, onDestinationFocusAbandoned } from './editor-destination-focus';
import { BeginPageActionContext, usePageActionLayout } from './page-action-interaction';
import { TerminalPaneMount } from './TerminalPaneMount';

const BLOCKED_RAIL_LAYOUT_RETRY_DEADLINE_MS = 60_000;

function measureSidebarUnitWidth(element: HTMLElement | null, fallbackWidthPx: number | null) {
  const width = element?.getBoundingClientRect().width;
  return width != null && width > 0 ? width : fallbackWidthPx;
}

type SidebarFitContext = {
  widthPx: number | null;
  filesDockWidth: string;
  filesPresent: boolean;
  informationWidthPx: number;
  filesIntentOpen: boolean;
  informationIntentOpen: boolean;
  preferredSidebar: EditorSidebar | null;
};

function sidebarFitWidthBucket(context: SidebarFitContext, widthPx: number | null): string {
  const availablePx = widthPx == null ? Infinity : widthPx - DOCUMENT_MIN_WIDTH_PX;
  const filesPx = context.filesPresent ? fileSidebarWidthPx(context.filesDockWidth) : 0;
  const informationPx = context.informationWidthPx + 1;
  return [0, filesPx, informationPx, filesPx + informationPx]
    .map((thresholdPx) => (availablePx >= thresholdPx ? '1' : '0'))
    .join('');
}

function docPanelDockReadyFor(innerWidthPx: number | null, docPanelWidthPx: number): boolean {
  return innerWidthPx == null || innerWidthPx >= docPanelWidthPx + DOCUMENT_MIN_WIDTH_PX + 1;
}

function resolveCurrentEditorSidebarFit(
  context: SidebarFitContext,
  informationPresent: boolean,
  filesOpen = context.filesIntentOpen,
  informationOpen = context.informationIntentOpen,
  preferred = context.preferredSidebar,
  widthPx = context.widthPx,
) {
  const filesWidthPx = fileSidebarWidthPx(context.filesDockWidth);
  return resolveEditorSidebarFit({
    widthPx,
    filesWidthPx: context.filesPresent ? filesWidthPx : null,
    informationWidthPx: informationPresent ? context.informationWidthPx : null,
    documentMinimumPx: DOCUMENT_MIN_WIDTH_PX,
    filesOpen,
    informationOpen,
    preferred,
  });
}

type FilesRequestCoordinatorInputs = {
  fit: SidebarFitContext;
  editorCardRef: { current: HTMLDivElement | null };
  docSlotPresent: boolean;
  setPreferredSidebar: (preferred: EditorSidebar | null) => void;
  setDocPanelCover: (open: boolean) => void;
  setPendingDocPanelDestination: (destination: null) => void;
  setFilesCanDock: (canDock: boolean) => void;
};

function useFilesRequestCoordinator(inputs: FilesRequestCoordinatorInputs) {
  const current = useRef(inputs);
  useLayoutEffect(() => {
    current.current = inputs;
  });
  const [coordinate] = useState(() => (open: boolean) => {
    const {
      fit,
      editorCardRef,
      docSlotPresent,
      setPreferredSidebar,
      setDocPanelCover,
      setPendingDocPanelDestination,
      setFilesCanDock,
    } = current.current;
    if (!fit.filesPresent) return null;
    const result = resolveCurrentEditorSidebarFit(
      fit,
      docSlotPresent,
      open,
      fit.informationIntentOpen,
      'files',
      measureSidebarUnitWidth(editorCardRef.current, fit.widthPx),
    );
    if (open) {
      setPreferredSidebar(result.mode === 'both' ? null : 'files');
      setDocPanelCover(false);
      setPendingDocPanelDestination(null);
    } else if (fit.preferredSidebar === 'files') {
      setPreferredSidebar(null);
    }
    setFilesCanDock(result.filesDocked);
    return result.filesDocked;
  });
  return coordinate;
}

type RailLayoutRetryContext = {
  readonly decision: 'sync-doc-presence' | 'show-editor' | 'observed-doc-width';
  readonly targetWidthPx: number;
};

type RailLayoutRetryOutcome = 'applied' | 'blocked' | 'failed';

type DocPanelPinMiss =
  | { readonly cause: 'dragging' | 'group-missing' | 'layout-without-doc-panel' }
  | { readonly cause: 'write-threw'; readonly writeError: string }
  | { readonly cause: 'panel-space-unresolved'; readonly refusal: RailPanelSpaceRefusal }
  | {
      readonly cause: 'width-missed';
      readonly pinnedWidthPx: number;
      readonly landedWidthPx: number;
    };

type RailLayoutRetryController = {
  frameId: number;
  deadlineTimer: ReturnType<typeof setTimeout> | null;
  context?: RailLayoutRetryContext;
};

type RailLayoutRetryControllerRef = {
  current: RailLayoutRetryController;
};

function cancelRailLayoutRetry(retryRef: RailLayoutRetryControllerRef) {
  if (retryRef.current.frameId !== 0) cancelAnimationFrame(retryRef.current.frameId);
  if (retryRef.current.deadlineTimer != null) clearTimeout(retryRef.current.deadlineTimer);
  retryRef.current.frameId = 0;
  retryRef.current.deadlineTimer = null;
  retryRef.current.context = undefined;
}

function runRailLayoutRetry({
  retryRef,
  attempt,
  context,
  describeMiss,
}: {
  retryRef: RailLayoutRetryControllerRef;
  attempt: () => RailLayoutRetryOutcome;
  context: RailLayoutRetryContext;
  describeMiss?: () => DocPanelPinMiss | null;
}) {
  cancelRailLayoutRetry(retryRef);
  retryRef.current.context = context;
  const deadlineTimestamp = performance.now() + BLOCKED_RAIL_LAYOUT_RETRY_DEADLINE_MS;
  const completeExhaustedRetry = () => {
    cancelRailLayoutRetry(retryRef);
    reportUnexpectedPanelGroupFailure(
      'rail-layout-retry-exhausted',
      new Error('Rail layout did not apply within the retry budget'),
      { ...context, ...describeMiss?.() },
    );
  };
  retryRef.current.deadlineTimer = setTimeout(
    completeExhaustedRetry,
    BLOCKED_RAIL_LAYOUT_RETRY_DEADLINE_MS,
  );
  const retry = (failuresLeft: number, frameTimestamp?: number) => {
    retryRef.current.frameId = 0;
    if (frameTimestamp != null && frameTimestamp >= deadlineTimestamp) {
      completeExhaustedRetry();
      return;
    }
    const outcome = attempt();
    switch (outcome) {
      case 'applied':
        cancelRailLayoutRetry(retryRef);
        return;
      case 'blocked':
        retryRef.current.frameId = requestAnimationFrame((timestamp) =>
          retry(failuresLeft, timestamp),
        );
        return;
      case 'failed':
        if (failuresLeft <= 0) {
          completeExhaustedRetry();
          return;
        }
        retryRef.current.frameId = requestAnimationFrame((timestamp) =>
          retry(failuresLeft - 1, timestamp),
        );
        return;
      default: {
        const exhaustiveOutcome: never = outcome;
        return exhaustiveOutcome;
      }
    }
  };
  retry(30);
}

const SkillPreviewTab = lazyWithPreload(
  async () => ({ default: (await import('@/components/SkillPreviewTab')).SkillPreviewTab }),
  { savedForOffline: true },
);

const SkillEditBanner = lazyWithPreload(async () => ({
  default: (await import('@/components/SkillEditBanner')).SkillEditBanner,
}));

const SkillFileViewer = lazyWithPreload(async () => ({
  default: (await import('@/components/SkillFileViewer')).SkillFileViewer,
}));

function ConfigEditorFallback() {
  return (
    <div
      role="status"
      aria-busy="true"
      className="flex h-full items-center justify-center text-sm text-muted-foreground"
    >
      <Trans>Loading editor</Trans>
    </div>
  );
}

const LazyTimelineDiffPane = lazyWithPreload(async () => {
  const mod = await import('@/components/TimelineDiffPane');
  return { default: mod.TimelineDiffPane };
});

const DOC_PANEL_MIN_WIDTH_PX = 300;
const DOC_PANEL_MIN_SIZE = `${DOC_PANEL_MIN_WIDTH_PX}px`;
const DOC_PANEL_MAX_SIZE = '600px';
interface SessionPanelPlacement {
  readonly container: HTMLElement | null;
  readonly isShowing: boolean;
}

export interface SessionPlacements {
  readonly terminal: SessionPanelPlacement;
  readonly agents: SessionPanelPlacement;
  readonly editorRegion: HTMLElement | null;
}

type PanesOnScreen = Readonly<Record<PaneId, boolean>>;

export interface EditorAreaHandle {
  panesOnScreen(): PanesOnScreen;
}

function hasExtent(element: HTMLElement | null): boolean {
  if (element == null) return false;
  const { width, height } = element.getBoundingClientRect();
  return width > 0 && height > 0;
}

export interface WorkspaceHeaderChrome {
  readonly leading: ReactNode;
  readonly trailing: ReactNode;
  readonly sidebarSwap: boolean;
  readonly fileActionsRef?: (host: HTMLDivElement | null) => void;
}

interface EditorAreaProps {
  ref?: Ref<EditorAreaHandle>;
  onPaneExtentChange?: () => void;
  editorMode: EditorMode;
  onModeChange: (mode: EditorMode) => void;
  activeTab: PanelTab;
  onActiveTabChange: (tab: PanelTab) => void;
  terminalBridge?: OkDesktopBridge | null;
  editorVisible?: boolean;
  terminalVisible?: boolean;
  agentsVisible?: boolean;
  agentsFocusRevealNonce?: number;
  dockTree: DockNode;
  onDockTreeChange: (update: (tree: DockNode) => DockNode) => void;
  onSessionPlacements?: (placements: SessionPlacements) => void;
  renderWorkspaceHeader?: (tabs: ReactNode, chrome: WorkspaceHeaderChrome) => ReactNode;
}

function renderTabsWithoutHeader(tabs: ReactNode, chrome: WorkspaceHeaderChrome): ReactNode {
  return (
    <>
      {chrome.leading}
      {tabs}
      {chrome.trailing}
    </>
  );
}

export function EditorArea(props: EditorAreaProps) {
  return (
    <ProfilerBoundary name="editor-area">
      <PropertyProvider>
        <EditorAreaInner {...props} />
      </PropertyProvider>
    </ProfilerBoundary>
  );
}

function useDocPanelHost() {
  const [host] = useState(() => {
    const element = document.createElement('div');
    element.className = 'flex h-full min-h-0 w-full flex-col';
    return element;
  });
  const dockTarget = useRef<HTMLDivElement | null>(null);
  const coverTarget = useRef<HTMLDivElement | null>(null);
  useEffect(() => observeHostScrollRestore(host, host), [host]);
  const [dockRef] = useState(() => (target: HTMLDivElement) => {
    dockTarget.current = target;
    if (coverTarget.current == null && host.parentNode !== target) {
      moveHostPreservingScroll(host, target);
    }
    return () => {
      if (dockTarget.current === target) dockTarget.current = null;
      if (host.parentNode === target) target.removeChild(host);
    };
  });
  const [coverRef] = useState(() => (target: HTMLDivElement) => {
    coverTarget.current = target;
    if (host.parentNode !== target) moveHostPreservingScroll(host, target);
    return () => {
      if (coverTarget.current === target) coverTarget.current = null;
      if (host.parentNode !== target) return;
      const dock = dockTarget.current;
      if (dock?.isConnected) moveHostPreservingScroll(host, dock);
      else target.removeChild(host);
    };
  });
  return { host, dockRef, coverRef };
}

function escapeBelongsToCover(
  event: KeyboardEvent,
  coverSelector: string,
  opener: HTMLElement | null,
): boolean {
  const target = event.target;
  if (!(target instanceof Element)) return true;
  const doc = target.ownerDocument;
  if (target === doc.body || target === doc.documentElement) return true;
  return target.closest(coverSelector) !== null || target === opener;
}

function useDocPanelDestinationCompletion(
  coverOpen: boolean,
  setPendingDestination: (destination: null) => void,
  setCoverOpen: (open: boolean) => void,
  setDestinationFocusDocName: (docName: string) => void,
) {
  const coverOpenRef = useRef(coverOpen);
  const destinationFocusTargetRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    coverOpenRef.current = coverOpen;
    if (coverOpen) {
      destinationFocusTargetRef.current = null;
      return;
    }
    const target = destinationFocusTargetRef.current;
    if (target === null) return;
    const abandon = () => {
      destinationFocusTargetRef.current = null;
      observer.disconnect();
      stopWaiting();
    };
    const focusDestination = () => {
      if (!target.isConnected) {
        abandon();
        return;
      }
      if (target.closest('[inert]') !== null || target.getClientRects().length === 0) return;
      target.focus({ preventScroll: true });
      if (target.ownerDocument.activeElement === target) abandon();
    };
    const observer = new MutationObserver(focusDestination);
    const stopWaiting = onDestinationFocusAbandoned(abandon);
    observer.observe(target.ownerDocument.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['inert', 'style', 'class', 'hidden', 'disabled'],
    });
    focusDestination();
    return abandon;
  }, [coverOpen]);
  const [complete] = useState(() => (target?: HTMLElement) => {
    if (!coverOpenRef.current) return;
    const editorDocName = target?.matches('.ProseMirror, .cm-content')
      ? target.closest<HTMLElement>('[data-ok-activity-host]')?.dataset.okActivityHost
      : undefined;
    destinationFocusTargetRef.current = editorDocName === undefined ? (target ?? null) : null;
    setPendingDestination(null);
    setCoverOpen(false);
    if (editorDocName !== undefined) {
      setDestinationFocusDocName(editorDocName);
    }
  });
  return { complete, coverOpenRef };
}

function EditorAreaInner({
  ref,
  onPaneExtentChange,
  editorMode,
  onModeChange,
  activeTab,
  onActiveTabChange,
  terminalBridge,
  editorVisible = true,
  terminalVisible = false,
  agentsVisible = false,
  agentsFocusRevealNonce = 0,
  dockTree,
  onDockTreeChange,
  onSessionPlacements,
  renderWorkspaceHeader = renderTabsWithoutHeader,
}: EditorAreaProps) {
  const offersAgentSetup = useOffersAgentSetup();
  const { t } = useLingui();
  const noteWindow = isNoteWindow();
  const singleFile = useSingleFileMode();
  const narrowViewport = useNarrowViewport();
  const stackedActions = narrowViewport && !singleFile && !noteWindow;
  const phone = usePhoneLayout();
  const phoneActions = phone && !singleFile && !noteWindow;
  const [fileActionsHost, setFileActionsHost] = useState<HTMLDivElement | null>(null);
  const cardLook = !noteWindow;
  const cardVariant = cardLook ? 'card' : 'flat';
  const terminalAvailable = terminalBridge != null;
  const initialSelectionPending = use(InitialDocumentSelectionPendingContext);
  const route = useCurrentRoute();
  const {
    activeDocName,
    activeProvider,
    activeTarget,
    activeNewTabId,
    focusedPaneId,
    recycleDocument,
  } = useDocumentContext();
  const { openDocumentTransition } = useDocumentTransition();
  const stats = useDocumentStats(activeProvider, activeDocName);
  const editingSurface = useEditingSurface(activeDocName, activeProvider, editorMode);
  const activeDocumentShowsSource = editingSurface === 'source';
  const findRef = useRef<FindReplaceHandle>(null);
  const selectionStats = useSelectionStats(activeDocName, editingSurface);
  const [everHadProvider, setEverHadProvider] = useState(false);
  const [skillDrafts, setSkillDrafts] = useState<
    Record<string, { draft: SkillFileDraft; views: Record<string, SkillFileView> }>
  >({});
  useEffect(() => {
    if (activeProvider != null && !everHadProvider) setEverHadProvider(true);
  }, [activeProvider, everHadProvider]);
  const deferredActiveDocName = useDeferredValue(activeDocName);
  const isSourceMode = editorMode === 'source';
  const isNewDoc = activeTarget?.kind === 'missing';
  const activeEditorKind = useDocumentEditorKind(activeDocName);
  const showStats =
    !!activeDocName && activeTarget?.kind !== 'folder' && activeEditorKind !== 'excalidraw';
  const pendingBrain = usePresentedPendingBrain();
  const editorPlaceholder = isNewDoc ? t`Start writing to create this page` : undefined;
  const timelineDiff = useTimelineDiffView();
  useEffect(() => {
    if (timelineDiff && timelineDiff.docName !== activeDocName) closeTimelineDiff();
  }, [activeDocName, timelineDiff]);
  const activeDocConflict = useDocConflict(activeDocName);
  const pendingReceiveNav = useSyncExternalStore(
    pendingReceiveNavStore.subscribe,
    pendingReceiveNavStore.getSnapshot,
    pendingReceiveNavStore.getSnapshot,
  );
  const shareReceiveMiss = matchesShareReceiveMiss(activeTarget, pendingReceiveNav);
  const unresolvedAddress = useUnresolvedPageAddress();

  const [embeddedHost] = useState(() => detectEmbeddedHostFromBrowser());
  const isEmbedded = embeddedHost !== null;
  const composerAllowed = useHostsAgentChats() && !isEmbedded;
  const panelRef = usePanelRef();
  const [initialRightCollapsed] = useState(
    () => !readSidePanelOpen('right', embeddedHost, window.innerWidth),
  );
  const [sessionOpensDocument] = useState(() => savedSessionOpensDocument(brainStorageScope()));
  const [isCollapsed, setIsCollapsed] = useState(initialRightCollapsed);
  const isCollapsedRef = useRef(isCollapsed);
  const decidedDocCollapsedRef = useRef(initialRightCollapsed);
  const [docPanelIntentOpen, setDocPanelIntentOpen] = useState(!initialRightCollapsed);
  useEffect(() => {
    const mql = window.matchMedia(`(min-width: ${RIGHT_COLLAPSE_THRESHOLD}px)`);
    const onChange = () => {
      const partition = resolvePartition(embeddedHost, window.innerWidth, 'right');
      const intent = openIntentAfterPartitionChange('right', partition, readPins());
      if (intent !== undefined) setDocPanelIntentOpen(intent);
    };
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, [embeddedHost]);
  const [docPanelCover, setDocPanelCover] = useState(false);
  const [pendingDocPanelDestination, setPendingDocPanelDestination] = useState<{
    docName: string;
    onReady?: () => void;
    completion: 'synced' | 'navigated';
  } | null>(null);
  const [destinationFocusDocName, setDestinationFocusDocName] = useState<string | null>(null);
  const [focusPageAfterAddressWait, setFocusPageAfterAddressWait] = useState(false);
  const pendingDocPanelDestinationRef = useRef(pendingDocPanelDestination);
  useLayoutEffect(() => {
    pendingDocPanelDestinationRef.current = pendingDocPanelDestination;
  }, [pendingDocPanelDestination]);
  const { complete: completeDocPanelDestination, coverOpenRef: docPanelCoverOpenRef } =
    useDocPanelDestinationCompletion(
      docPanelCover,
      setPendingDocPanelDestination,
      setDocPanelCover,
      setDestinationFocusDocName,
    );
  function reportCoveredDiffFailure() {
    if (docPanelCoverOpenRef.current) toast.show({ title: t`Diff unavailable`, tone: 'error' });
  }
  const [editorCardWidthPx, setEditorCardWidthPx] = useState<number | null>(null);
  const [innerWidthPx, setInnerWidthPx] = useState<number | null>(null);
  const liveEditorCardWidthPxRef = useRef<number | null>(null);
  const liveInnerWidthPxRef = useRef<number | null>(null);
  const [preferredSidebar, setPreferredSidebar] = useState<EditorSidebar | null>(null);
  const docPanelBackRef = useRef<HTMLButtonElement | null>(null);
  const docPanelDockFocusRef = useRef<HTMLElement | null>(null);
  const docPanelCoverOpenerRef = useRef<HTMLElement | null>(null);
  const [docPanelCoverFindHost, setDocPanelCoverFindHost] = useState<HTMLElement | null>(null);
  const [docPanelCoverFindRef] = useState(() => {
    const host = document.createElement('div');
    return (target: HTMLDivElement) => {
      target.appendChild(host);
      setDocPanelCoverFindHost(host);
      return () => {
        host.remove();
        setDocPanelCoverFindHost(null);
      };
    };
  });
  const {
    host: docPanelHost,
    dockRef: docPanelDockRef,
    coverRef: docPanelCoverRef,
  } = useDocPanelHost();
  useEffect(() => {
    const trackFocus = (event: FocusEvent) => {
      if (event.target === document.body) return;
      docPanelDockFocusRef.current =
        event.target instanceof HTMLElement && docPanelHost.contains(event.target)
          ? event.target
          : null;
    };
    document.addEventListener('focusin', trackFocus, true);
    return () => document.removeEventListener('focusin', trackFocus, true);
  }, [docPanelHost]);
  const {
    cover: filesCover,
    dismissCover: dismissFilesCover,
    setCanDock: setFilesCanDock,
    registerOpenRequestHandler: registerFilesOpenRequestHandler,
    registerCoverSelectionHandler: registerFilesCoverSelectionHandler,
    open: filesIntentOpen,
    width: filesDockWidth,
    showPushPulse,
    setShowPushPulse,
  } = useFileSidebar();
  const fileListHost = useFileListHost();
  const fileSidebarSide = useFileSidebarSide();
  const docPanelSide = fileListHost != null ? documentPanelSide(fileSidebarSide) : 'end';
  const [filesCoverTarget, setFilesCoverTarget] = useState<HTMLDivElement | null>(null);

  const [agentsContainer, setAgentsContainer] = useState<HTMLElement | null>(null);
  const [terminalContainer, setTerminalContainer] = useState<HTMLDivElement | null>(null);
  const [workspaceHeaderContainer, setWorkspaceHeaderContainer] = useState<HTMLDivElement | null>(
    null,
  );
  const [workspaceColumnEl, setWorkspaceColumnEl] = useState<HTMLElement | null>(null);
  const [terminalEditorRegion, setTerminalEditorRegion] = useState<HTMLDivElement | null>(null);

  const agentsUnitShown = !noteWindow && agentsVisible;
  const agentSetupHeadingRef = useRef<HTMLHeadingElement>(null);
  const agentSetupShown = offersAgentSetup && agentsUnitShown;
  const agentSetupWasShownRef = useRef(false);
  const handledAgentsFocusNonceRef = useRef(0);
  useEffect(() => {
    const asked = handledAgentsFocusNonceRef.current !== agentsFocusRevealNonce;
    const appeared = agentSetupShown && !agentSetupWasShownRef.current;
    handledAgentsFocusNonceRef.current = agentsFocusRevealNonce;
    agentSetupWasShownRef.current = agentSetupShown;
    const focusLost = document.activeElement === document.body;
    if (asked || (appeared && focusLost)) agentSetupHeadingRef.current?.focus();
  }, [agentsFocusRevealNonce, agentSetupShown]);
  const terminalUnitShown = !noteWindow && terminalAvailable && terminalVisible;
  const terminalPlacement = dockTerminalPlacement(dockTree);
  const [dockLayout, setDockLayout] = useState<DockLayout>(EMPTY_DOCK_LAYOUT);
  const editorVisibleRef = useRef(editorVisible);
  const editorCardRef = useRef<HTMLDivElement | null>(null);
  const editorVisibleBeforeRef = useRef(editorVisible);
  useLayoutEffect(() => {
    const wasVisible = editorVisibleBeforeRef.current;
    editorVisibleBeforeRef.current = editorVisible;
    editorVisibleRef.current = editorVisible;
    if (editorVisible) {
      if (!wasVisible && focusWaitsForEditor()) terminalEditorRegion?.focus();
      return;
    }
    const card = editorCardRef.current;
    if (card?.contains(document.activeElement)) focusAwayFromHiddenEditor();
  }, [editorVisible, terminalEditorRegion]);
  const terminalShowing =
    terminalUnitShown && terminalContainer != null && dockLayout.panes.has('terminal');
  const agentsShowing =
    agentsUnitShown && agentsContainer != null && dockLayout.panes.has('agents');
  useEffect(() => {
    onSessionPlacements?.({
      terminal: { container: terminalContainer, isShowing: terminalShowing },
      agents: { container: agentsContainer, isShowing: agentsShowing },
      editorRegion: terminalEditorRegion,
    });
  }, [
    onSessionPlacements,
    terminalContainer,
    terminalShowing,
    agentsContainer,
    agentsShowing,
    terminalEditorRegion,
  ]);

  const onPaneExtentChangeRef = useRef(onPaneExtentChange);
  useLayoutEffect(() => {
    onPaneExtentChangeRef.current = onPaneExtentChange;
  });
  const paneExtentObserverRef = useRef<ResizeObserver | null>(null);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => onPaneExtentChangeRef.current?.());
    paneExtentObserverRef.current = observer;
    return () => {
      observer.disconnect();
      paneExtentObserverRef.current = null;
    };
  }, []);
  useLayoutEffect(() => {
    const observer = paneExtentObserverRef.current;
    if (observer == null) return;
    const mounts = [agentsContainer, terminalContainer].filter((mount) => mount != null);
    for (const mount of mounts) observer.observe(mount);
    return () => {
      for (const mount of mounts) observer.unobserve(mount);
    };
  }, [agentsContainer, terminalContainer]);

  useEffect(() => {
    isCollapsedRef.current = isCollapsed;
  }, [isCollapsed]);
  const [isDraggingDocHandle, setIsDraggingDocHandle] = useState(false);
  const isDraggingDocHandleRef = useRef(false);

  const [initialDocPanelWidthPx] = useState(() => getInitialDocPanelWidth());
  const docPanelWidthPxRef = useRef(initialDocPanelWidthPx);
  const [preferredDocPanelWidthPx, setPreferredDocPanelWidthPx] = useState(initialDocPanelWidthPx);
  const [docPanelSeed, setDocPanelSeed] = useState(() => ({
    side: docPanelSide,
    collapsed: initialRightCollapsed,
    widthPx: initialDocPanelWidthPx,
  }));
  if (docPanelSeed.side !== docPanelSide) {
    setDocPanelSeed({
      side: docPanelSide,
      collapsed: isCollapsed,
      widthPx: preferredDocPanelWidthPx,
    });
  }
  const [docPanelEl, setDocPanelEl] = useState<HTMLElement | null>(null);
  const writeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  function debouncedWriteDocPanelWidth(px: number) {
    if (writeTimerRef.current != null) clearTimeout(writeTimerRef.current);
    writeTimerRef.current = setTimeout(() => {
      writeDocPanelWidth(px);
      writeTimerRef.current = null;
    }, 100);
  }

  useEffect(
    () => () => {
      if (writeTimerRef.current != null) clearTimeout(writeTimerRef.current);
    },
    [],
  );

  const [innerContainerEl, setInnerContainerEl] = useState<HTMLDivElement | null>(null);
  const innerContainerElRef = useRef<HTMLDivElement | null>(null);
  const [fileListSlotEl, setFileListSlotEl] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (docPanelCover || isCollapsed) return;
    const focusedPanelControl = docPanelDockFocusRef.current;
    if (focusedPanelControl == null) return;
    const frame = requestAnimationFrame(() => {
      if (
        docPanelDockFocusRef.current === focusedPanelControl &&
        focusedPanelControl.isConnected &&
        docPanelHost.contains(focusedPanelControl) &&
        docPanelHost.closest('#doc-panel') != null &&
        focusedPanelControl.closest('[inert]') == null &&
        focusedPanelControl.getClientRects().length > 0
      ) {
        focusedPanelControl.focus({ preventScroll: true });
        if (document.activeElement === focusedPanelControl) docPanelDockFocusRef.current = null;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [docPanelCover, isCollapsed, docPanelHost]);
  const prepareFileListMove = useAttachFileListHost(
    fileListHost,
    filesCover ? filesCoverTarget : fileListSlotEl,
  );
  const [fileListSlotRef] = useState(() => (target: HTMLDivElement) => {
    setFileListSlotEl(target);
    return () => {
      prepareFileListMove(target);
      setFileListSlotEl(null);
    };
  });
  const [filesCoverRef] = useState(() => (target: HTMLDivElement) => {
    setFilesCoverTarget(target);
    return () => {
      prepareFileListMove(target);
      setFilesCoverTarget(null);
    };
  });

  useLayoutEffect(() => {
    if (workspaceHeaderContainer == null || workspaceColumnEl == null) return;
    const updateTabsWidth = () => {
      workspaceHeaderContainer.style.setProperty(
        '--editor-header-tabs-width',
        `${workspaceColumnEl.getBoundingClientRect().width}px`,
      );
    };
    updateTabsWidth();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateTabsWidth);
    observer.observe(workspaceColumnEl);
    return () => observer.disconnect();
  }, [workspaceHeaderContainer, workspaceColumnEl]);

  const docSlotPresentRef = useRef(false);
  const docSlotHeldForLoadRef = useRef(false);
  const presenceRepinRetryRef = useRef<RailLayoutRetryController>({
    frameId: 0,
    deadlineTimer: null,
  });
  const observedDocWidthRetryRef = useRef<RailLayoutRetryController>({
    frameId: 0,
    deadlineTimer: null,
  });

  const innerGroupRef = useGroupRef();
  function resolveInnerGroupPxWidth(): number | null {
    return resolveRailPanelSpacePx(innerContainerElRef.current);
  }

  function attemptDocPanelPin(
    docCollapsed: boolean,
    recordMiss: (miss: DocPanelPinMiss) => void = () => {},
  ): RailLayoutRetryOutcome {
    const missDocPanelPin = (miss: DocPanelPinMiss, outcome: 'blocked' | 'failed') => {
      recordMiss(miss);
      return outcome;
    };
    isCollapsedRef.current = docCollapsed;
    decidedDocCollapsedRef.current = docCollapsed;
    if (!editorVisibleRef.current) return 'applied';
    if (isDraggingDocHandleRef.current) return missDocPanelPin({ cause: 'dragging' }, 'blocked');
    const group = innerGroupRef.current;
    if (group == null) return missDocPanelPin({ cause: 'group-missing' }, 'blocked');
    const space = resolveRailPanelSpace(innerContainerElRef.current);
    if (!space.ok) {
      return missDocPanelPin(
        { cause: 'panel-space-unresolved', refusal: space.refusal },
        'blocked',
      );
    }
    const innerPx = space.panelSpacePx;
    try {
      const layout = group.getLayout();
      const residualId = findResidualPanelId(Object.keys(layout));
      if (residualId == null || !(DOC_PANEL_ID in layout)) {
        return missDocPanelPin({ cause: 'layout-without-doc-panel' }, 'blocked');
      }
      const pinnedPx = docCollapsed || !docSlotPresentRef.current ? 0 : docPanelWidthPxRef.current;
      const next = computeStickyRepinLayout({
        currentLayout: layout,
        containerPx: innerPx,
        pinnedPx: { [DOC_PANEL_ID]: pinnedPx },
        residualId,
      });
      if (next === layout) return 'applied';
      group.setLayout(next);
      const landedPx = ((group.getLayout()[DOC_PANEL_ID] ?? 0) / 100) * innerPx;
      if (Math.abs(landedPx - pinnedPx) <= 1) return 'applied';
      return missDocPanelPin(
        { cause: 'width-missed', pinnedWidthPx: pinnedPx, landedWidthPx: landedPx },
        'failed',
      );
    } catch (error) {
      reportUnexpectedPanelGroupFailure('pin-doc-panel-failed', error);
      return missDocPanelPin(
        {
          cause: 'write-threw',
          writeError: error instanceof Error ? error.message : String(error),
        },
        'failed',
      );
    }
  }

  function pinDocPanel(docCollapsed: boolean): boolean {
    return attemptDocPanelPin(docCollapsed) !== 'failed';
  }

  const pinDocPanelRef = useRef(pinDocPanel);
  useEffect(() => {
    pinDocPanelRef.current = pinDocPanel;
  });

  function reclaimHiddenDocPanel(present: boolean, widthPx: number) {
    if (present || widthPx <= 0) return;
    queueMicrotask(() => {
      const group = innerGroupRef.current;
      if (group == null) return;
      let layout: Record<string, number>;
      let containerPx: number | null;
      try {
        layout = group.getLayout();
        containerPx = resolveInnerGroupPxWidth();
      } catch (error) {
        reportUnexpectedPanelGroupFailure('reclaim-hidden-rail-read-failed', error);
        return;
      }
      if (containerPx == null || !(DOC_PANEL_ID in layout) || layout[DOC_PANEL_ID] === 0) return;
      const residualId = findResidualPanelId(Object.keys(layout));
      if (residualId == null) return;
      const next = computeStickyRepinLayout({
        currentLayout: layout,
        containerPx,
        pinnedPx: { [DOC_PANEL_ID]: 0 },
        residualId,
      });
      if (next === layout) return;
      try {
        group.setLayout(next);
      } catch (error) {
        reportUnexpectedPanelGroupFailure('reclaim-hidden-rail-write-failed', error);
      }
    });
  }

  const endHandleDragRef = useRef<(() => void) | null>(null);
  function trackHandleDrag(
    pointerId: number | null,
    setDragging: (dragging: boolean) => void,
    draggingRef: { current: boolean },
    onCommit?: () => void,
    onDragEnd?: () => void,
  ) {
    endHandleDragRef.current?.();
    setDragging(true);
    draggingRef.current = true;
    function end() {
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      endHandleDragRef.current = null;
      setDragging(false);
      draggingRef.current = false;
      onDragEnd?.();
    }
    function onPointerUp(event: PointerEvent) {
      if (pointerId != null && event.pointerId !== pointerId) return;
      end();
      onCommit?.();
      pinDocPanelRef.current(isCollapsedRef.current);
    }
    function onPointerCancel(event: PointerEvent) {
      if (pointerId != null && event.pointerId !== pointerId) return;
      end();
      pinDocPanelRef.current(isCollapsedRef.current);
    }
    endHandleDragRef.current = end;
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
  }
  function beginDocHandleDrag(pointerId: number | null) {
    trackHandleDrag(
      pointerId,
      setIsDraggingDocHandle,
      isDraggingDocHandleRef,
      () => {
        if (panelRef.current?.isCollapsed()) writeDocPanelIntent(false);
      },
      () => setPreferredDocPanelWidthPx(docPanelWidthPxRef.current),
    );
  }
  function adoptLibraryDrag() {
    const active = innerContainerElRef.current?.querySelector(
      ':scope > [data-group] > [data-separator="active"]',
    );
    if (!(active instanceof HTMLElement)) return;
    if (active.hasAttribute('data-doc-panel-handle') && !isDraggingDocHandleRef.current) {
      beginDocHandleDrag(null);
    }
  }
  useEffect(() => () => endHandleDragRef.current?.(), []);

  useImperativeHandle(ref, () => ({
    panesOnScreen: () => ({
      editor: editorVisible && dockLayout.panes.has('editor'),
      agents: hasExtent(agentsContainer),
      terminal: hasExtent(terminalContainer),
    }),
  }));

  function docPanelToggleable(): boolean {
    return docSlotPresentRef.current && !docSlotHeldForLoadRef.current;
  }

  function writeDocPanelIntent(open: boolean) {
    if (!open && preferredSidebar === 'information') setPreferredSidebar(null);
    const next = open ? 'open' : 'collapsed';
    applyToggleAtEveryWidth('right', next);
    setDocPanelIntentOpen(open);
  }

  function returnFocusFromDocPanelCover() {
    const opener = docPanelCoverOpenerRef.current;
    requestAnimationFrame(() => {
      const focused = document.activeElement;
      if (focused !== null && focused !== document.body && focused.isConnected) return;
      const candidates = [
        opener,
        document.querySelector<HTMLElement>('[data-doc-panel-toggle]'),
        document.querySelector<HTMLElement>('[data-header-pane-button="editor"]'),
        terminalEditorRegion,
      ];
      for (const candidate of candidates) {
        if (
          candidate?.isConnected &&
          candidate !== document.body &&
          (candidate.tabIndex >= 0 || candidate === terminalEditorRegion) &&
          !candidate.matches(':disabled') &&
          candidate.closest('[inert]') == null &&
          candidate.getClientRects().length > 0 &&
          getComputedStyle(candidate).visibility === 'visible'
        ) {
          candidate.focus();
          if (document.activeElement === candidate) return;
        }
      }
    });
  }

  function closeDocPanelCover() {
    if (phone) togglePanel();
    else dismissDocPanelCover();
  }

  function dismissDocPanelCover() {
    setPendingDocPanelDestination(null);
    setDocPanelCover(false);
    returnFocusFromDocPanelCover();
  }

  function requestDocPanelDestination(
    docName: string,
    onReady?: () => void,
    completion: 'synced' | 'navigated' = 'synced',
  ) {
    if (docPanelCover) setPendingDocPanelDestination({ docName, onReady, completion });
    else onReady?.();
  }

  const sidebarFitContext: SidebarFitContext = {
    widthPx: editorCardWidthPx,
    filesDockWidth,
    filesPresent: fileListHost != null,
    informationWidthPx: preferredDocPanelWidthPx,
    filesIntentOpen,
    informationIntentOpen: docPanelIntentOpen,
    preferredSidebar,
  };
  function adoptDraggedDocPanelWidth(widthPx: number) {
    const liveCardPx = liveEditorCardWidthPxRef.current ?? editorCardWidthPx;
    const liveInnerPx = liveInnerWidthPxRef.current ?? innerWidthPx;
    const crossesThreshold =
      sidebarFitWidthBucket({ ...sidebarFitContext, informationWidthPx: widthPx }, liveCardPx) !==
        sidebarFitWidthBucket(sidebarFitContext, liveCardPx) ||
      docPanelDockReadyFor(liveInnerPx, widthPx) !==
        docPanelDockReadyFor(liveInnerPx, preferredDocPanelWidthPx);
    if (crossesThreshold) setPreferredDocPanelWidthPx(widthPx);
  }
  const syncMeasuredWidths = useEffectEvent(() => {
    const liveCardPx = liveEditorCardWidthPxRef.current;
    if (
      liveCardPx !== editorCardWidthPx &&
      sidebarFitWidthBucket(sidebarFitContext, liveCardPx) !==
        sidebarFitWidthBucket(sidebarFitContext, editorCardWidthPx)
    ) {
      setEditorCardWidthPx(liveCardPx);
    }
    const liveInnerPx = liveInnerWidthPxRef.current;
    if (
      liveInnerPx !== innerWidthPx &&
      docPanelDockReadyFor(liveInnerPx, preferredDocPanelWidthPx) !==
        docPanelDockReadyFor(innerWidthPx, preferredDocPanelWidthPx)
    ) {
      setInnerWidthPx(liveInnerPx);
    }
  });
  useLayoutEffect(() => {
    syncMeasuredWidths();
  });
  useLayoutEffect(() => {
    const card = editorCardRef.current;
    if (card == null || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const cardWidth = card.getBoundingClientRect().width;
      if (cardWidth <= 0) return;
      liveEditorCardWidthPxRef.current = cardWidth;
      syncMeasuredWidths();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(card);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (innerContainerEl == null || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const width = innerContainerEl.getBoundingClientRect().width;
      if (width <= 0) return;
      liveInnerWidthPxRef.current = width;
      syncMeasuredWidths();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(innerContainerEl);
    return () => observer.disconnect();
  }, [innerContainerEl]);

  function expandDocPanel(explicit = false) {
    if (!docPanelToggleable()) return;
    if (filesCover) dismissFilesCover(false);
    const fit = resolveCurrentEditorSidebarFit(
      sidebarFitContext,
      docSlotPresentRef.current,
      filesIntentOpen,
      true,
      'information',
      measureSidebarUnitWidth(editorCardRef.current, editorCardWidthPx),
    );
    setPreferredSidebar(fit.mode === 'both' ? null : 'information');
    setFilesCanDock(fit.filesDocked);
    if (explicit) writeDocPanelIntent(true);
    else setDocPanelIntentOpen(true);
    if (fit.mode !== 'cover') {
      setDocPanelCover(false);
      return;
    }
    docPanelCoverOpenerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    pinDocPanel(true);
    setDocPanelCover(true);
  }

  function togglePanel() {
    if (!docPanelToggleable()) return;
    revealEditorBeforeActing();
    if (docPanelCover || (!isCollapsedRef.current && docPanelIntentOpen)) {
      writeDocPanelIntent(false);
      pinDocPanel(true);
      if (docPanelCover) dismissDocPanelCover();
      return;
    }
    expandDocPanel(true);
  }

  const attemptObservedDocWidth = useEffectEvent((): RailLayoutRetryOutcome => {
    if (!editorVisibleRef.current) return 'applied';
    if (isDraggingDocHandleRef.current) return 'blocked';
    const innerPx = resolveInnerGroupPxWidth();
    if (innerPx == null) return 'blocked';
    const collapsed =
      !docSlotPresentRef.current ||
      !docPanelIntentOpen ||
      !resolveCurrentEditorSidebarFit(sidebarFitContext, docSlotPresentRef.current)
        .informationDocked ||
      innerPx < docPanelWidthPxRef.current + DOCUMENT_MIN_WIDTH_PX;
    const expectedDocWidth = collapsed ? 0 : docPanelWidthPxRef.current;
    const actualDocWidth = innerContainerElRef.current
      ?.querySelector<HTMLElement>(`#${DOC_PANEL_ID}`)
      ?.getBoundingClientRect().width;
    if (actualDocWidth != null && Math.abs(actualDocWidth - expectedDocWidth) <= 1)
      return 'applied';
    const group = innerGroupRef.current;
    if (group == null) return 'blocked';
    try {
      const layout = group.getLayout();
      const residualId = findResidualPanelId(Object.keys(layout));
      if (residualId == null || !(DOC_PANEL_ID in layout)) return 'blocked';
      isCollapsedRef.current = collapsed;
      decidedDocCollapsedRef.current = collapsed;
      group.setLayout(
        computeStickyRepinLayout({
          currentLayout: layout,
          containerPx: innerPx,
          pinnedPx: { [DOC_PANEL_ID]: expectedDocWidth },
          residualId,
        }),
      );
      return 'failed';
    } catch (error) {
      reportUnexpectedPanelGroupFailure('settle-observed-information-width-failed', error);
      return 'failed';
    }
  });
  const settleObservedDocWidth = useEffectEvent(() => {
    if (observedDocWidthRetryRef.current.context != null) return;
    runRailLayoutRetry({
      retryRef: observedDocWidthRetryRef,
      attempt: attemptObservedDocWidth,
      context: {
        decision: 'observed-doc-width',
        targetWidthPx: docPanelWidthPxRef.current,
      },
    });
  });

  const editorUnitWidthPx = dockLayout.panes.get('editor')?.width ?? null;
  const followEditorUnit = useEffectEvent(() => {
    attemptDocPanelPin(isCollapsedRef.current);
  });
  useLayoutEffect(() => {
    if (editorUnitWidthPx !== null) followEditorUnit();
  }, [editorUnitWidthPx]);

  useEffect(() => {
    if (innerContainerEl == null) return;
    if (isEmbedded) return;
    let docSettlementFrame = 0;
    const observer = new ResizeObserver(() => {
      if (docSettlementFrame !== 0) return;
      docSettlementFrame = requestAnimationFrame(() => {
        docSettlementFrame = 0;
        settleObservedDocWidth();
      });
    });
    observer.observe(innerContainerEl);
    if (docPanelEl != null) observer.observe(docPanelEl);
    return () => {
      observer.disconnect();
      if (docSettlementFrame !== 0) cancelAnimationFrame(docSettlementFrame);
      cancelRailLayoutRetry(observedDocWidthRetryRef);
    };
  }, [innerContainerEl, isEmbedded, docPanelEl]);

  const openRequestedDocPanelTab = useEffectEvent((tab: PanelTab) => {
    revealEditor();
    onActiveTabChange(tab);
    expandDocPanel();
  });

  useEffect(() => {
    const pendingTab = consumePendingDocPanelTabRequest();
    if (pendingTab) {
      openRequestedDocPanelTab(pendingTab);
    }

    return subscribeToDocPanelTabRequests((tab) => {
      consumePendingDocPanelTabRequest();
      openRequestedDocPanelTab(tab);
    });
  }, []);

  useLayoutEffect(() => {
    if (!isCollapsed || docPanelCover) return;
    const panelEl = document.getElementById(DOC_PANEL_ID);
    if (!panelEl?.contains(document.activeElement)) return;
    const toggle = document.querySelector<HTMLElement>('[data-doc-panel-toggle]');
    if (toggle) {
      toggle.focus();
      return;
    }
    document.querySelector<HTMLElement>('[data-sidebar="trigger"]')?.focus();
  }, [isCollapsed, docPanelCover]);

  useEffect(() => {
    setViewMenuState({ docPanelVisible: !isCollapsed || docPanelCover });
    window.okDesktop?.editor?.notifyViewMenuStateChanged?.({
      docPanelVisible: !isCollapsed || docPanelCover,
    });
  }, [isCollapsed, docPanelCover]);

  useEffect(() => {
    return subscribeLocalMenuAction(['toggle-doc-panel'], () => {
      togglePanel();
    });
  }, [
    // biome-ignore lint/correctness/useExhaustiveDependencies: togglePanel is render-bound; re-subscribing keeps the handler fresh (mirrors sidebar.tsx ⌥⌘S effect)
    togglePanel,
  ]);

  useEffect(() => {
    if (window.okDesktop != null) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!matchesKeyboardShortcut(event, 'toggle-document-panel')) return;
      if (isOverlayLayerOpen()) return;
      event.preventDefault();
      togglePanel();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    // biome-ignore lint/correctness/useExhaustiveDependencies: togglePanel is render-bound; re-subscribing keeps the handler fresh (mirrors sidebar.tsx ⌥⌘S effect)
    togglePanel,
  ]);

  const previousDocNameRef = useRef<string | null>(null);
  const [previousDocName, setPreviousDocName] = useState<string | null>(null);
  const [composerDismissed, setComposerDismissed] = useState(false);
  const [blobRunRevealedTabId, setBlobRunRevealedTabId] = useState<string | null>(null);
  const activeDocumentHistoryName =
    activeTarget?.kind === 'large-file' ? activeTarget.docName : activeDocName;
  useEffect(() => {
    if (activeDocumentHistoryName && activeDocumentHistoryName !== previousDocNameRef.current) {
      const prior = previousDocNameRef.current;
      previousDocNameRef.current = activeDocumentHistoryName;
      setPreviousDocName(prior);
    }
  }, [activeDocumentHistoryName]);

  function navigateBackToDoc(prev: string) {
    const nextHash = hashFromListedDoc(currentDocumentIndex(), prev);
    if (nextHash === null || isSameHash(currentRoute(), nextHash)) {
      openDocumentTransition(prev);
    } else {
      pushRoute(nextHash);
    }
  }

  function renderSkillFile(
    target: Extract<
      NonNullable<EditorWorkspacePaneRenderContext['pane']['activeTarget']>,
      { kind: 'skill-file' }
    >,
    paneId: string,
  ): ReactNode {
    const draftKey = JSON.stringify([target.scope, target.name, target.host ?? '', target.path]);
    return (
      <Suspense key={draftKey} fallback={<ConfigEditorFallback />}>
        <SkillFileViewer
          scope={target.scope}
          name={target.name}
          path={target.path}
          host={target.host}
          savedDraft={skillDrafts[draftKey]?.draft ?? null}
          initialView={skillDrafts[draftKey]?.views[paneId] ?? target.initialView}
          onViewChange={(view) =>
            setSkillDrafts((current) => {
              const work = current[draftKey];
              if (work === undefined || work.views[paneId] === view) return current;
              return {
                ...current,
                [draftKey]: { ...work, views: { ...work.views, [paneId]: view } },
              };
            })
          }
          onDraftChange={(value, view) =>
            setSkillDrafts((current) => {
              const previous = current[draftKey]?.draft ?? null;
              const next = typeof value === 'function' ? value(previous) : value;
              if (next === previous) return current;
              if (next === null) {
                const updated = { ...current };
                delete updated[draftKey];
                return updated;
              }
              return {
                ...current,
                [draftKey]: { draft: next, views: { ...current[draftKey]?.views, [paneId]: view } },
              };
            })
          }
        />
      </Suspense>
    );
  }

  const fileHistoryServed = isCloudHost();
  let fileHistoryShown = false;
  const renderFileHistorySlot = (path: string) => (
    <FilePanel
      key={path}
      path={path}
      isCollapsed={isCollapsed && !docPanelCover}
      onDestinationComplete={completeDocPanelDestination}
    />
  );
  let viewContent: ReactNode;
  let docSlotContent: ReactNode = null;
  let renderFocusedDocument: ((context: EditorWorkspacePaneRenderContext) => ReactNode) | null =
    null;
  let coveredDocName: string | null = null;
  let docSlotHeldForLoad = false;
  let skeletonReplacesWorkspace = false;

  if (unresolvedAddress === 'not-found') {
    viewContent = <PageAddressNotFound />;
  } else if (unresolvedAddress === 'awaiting-listing') {
    viewContent = <PageAddressAwaitingListing onLeaveFailure={setFocusPageAfterAddressWait} />;
  } else if (activeTarget?.kind === 'large-file') {
    viewContent = (
      <LargeFileView
        docName={activeTarget.docName}
        size={activeTarget.size}
        limit={activeTarget.limit}
        backNav={
          previousDocName ? { previousDocName, onNavigateBack: navigateBackToDoc } : undefined
        }
      />
    );
  } else if (activeTarget?.kind === 'folder') {
    viewContent = (
      <div className="relative flex h-full min-h-0 flex-col">
        <div className="relative flex min-h-0 flex-1 flex-col">
          <FolderOverview folderPath={activeTarget.folderPath} />
          {composerAllowed ? (
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-0 bottom-0 h-2 bg-linear-to-t from-background to-transparent"
            />
          ) : null}
        </div>
        {composerAllowed ? (
          <BottomComposer folderPath={activeTarget.folderPath} editorVisible={editorVisible} />
        ) : null}
      </div>
    );
  } else if (activeTarget?.kind === 'asset') {
    const assetPreview = (
      <AssetPreview
        key={activeTarget.assetPath}
        assetPath={activeTarget.assetPath}
        mediaKind={activeTarget.mediaKind}
      />
    );
    viewContent = fileHistoryServed ? (
      <FileVersionPreviewHost key={activeTarget.assetPath} path={activeTarget.assetPath}>
        {assetPreview}
      </FileVersionPreviewHost>
    ) : (
      assetPreview
    );
    if (fileHistoryServed) {
      docSlotContent = renderFileHistorySlot(activeTarget.assetPath);
      fileHistoryShown = true;
    }
  } else if (activeTarget?.kind === 'skill-file') {
    viewContent = renderSkillFile(activeTarget, focusedPaneId);
  } else if (activeTarget?.kind === 'skill-preview') {
    viewContent = (
      <LazyPanel>
        <SkillPreviewTab
          key={`${activeTarget.flavor}:${activeTarget.source}:${activeTarget.name}:${activeTarget.level ?? ''}`}
          flavor={activeTarget.flavor}
          source={activeTarget.source}
          name={activeTarget.name}
          subtitle={activeTarget.subtitle}
          level={activeTarget.level}
          path={activeTarget.path}
        />
      </LazyPanel>
    );
  } else if (shareReceiveMiss) {
    viewContent = <ShareReceiveMissPanel key={shareReceiveMiss.path} nav={shareReceiveMiss} />;
  } else if (!activeProvider || !activeDocName) {
    const routeNamesDocument = hashNamesDocumentOrFolder(route);
    if (
      routeNamesDocument ||
      (initialSelectionPending && route === '' && activeNewTabId === null && activeTarget === null)
    ) {
      viewContent = (
        <>
          <PendingBrainPresence />
          <EditorSkeleton />
        </>
      );
      if (routeNamesDocument || sessionOpensDocument) {
        docSlotContent = <div className="min-h-0 flex-1" />;
        docSlotHeldForLoad = true;
      }
      skeletonReplacesWorkspace =
        routeNamesDocument && (terminalBridge == null || !everHadProvider);
    } else if (isBlobRunnerNewTabId(activeNewTabId)) {
      viewContent = <OkBlobRunnerPage />;
    } else {
      viewContent =
        blobRunRevealedTabId !== null && blobRunRevealedTabId === activeNewTabId ? (
          <OkBlobRunnerPage autoStart />
        ) : (
          <EmptyEditorState
            agentsOpen={agentsVisible}
            onRageStreak={
              activeNewTabId
                ? () => withViewTransition(() => setBlobRunRevealedTabId(activeNewTabId))
                : undefined
            }
          />
        );
    }
  } else {
    const showTimelineDiff = timelineDiff && timelineDiff.docName === activeDocName;
    if (showTimelineDiff) coveredDocName = activeDocName;
    const showBottomComposer = composerAllowed && !showTimelineDiff;
    const externalSkillEdit = activeDocName ? parseExternalSkillDocName(activeDocName) : null;
    renderFocusedDocument = ({ activityMount, hostsPreviousDocument }) => {
      const showLoadOverlay = shouldPaintOverlay({
        activeDocName,
        deferredActiveDocName,
        mountResolved: mountPromiseHasResolved(activeDocName),
        syncResolved: syncPromiseHasResolved(activeDocName),
      });
      return (
        <div className="relative flex h-full flex-col">
          {externalSkillEdit ? (
            <Suspense fallback={null}>
              <SkillEditBanner name={externalSkillEdit.name} />
            </Suspense>
          ) : null}
          <DocChangeNotice docName={activeDocName} />
          <FindReplaceController
            ref={findRef}
            activeDocName={activeDocName}
            isSourceMode={activeDocumentShowsSource}
            cover={
              docPanelCover && docPanelCoverFindHost !== null
                ? {
                    host: docPanelCoverFindHost,
                    onPageMatch: closeDocPanelCover,
                    onFindClose: () => docPanelBackRef.current?.focus(),
                  }
                : null
            }
          />
          <div className="relative min-h-0 flex-1">
            <div className="relative h-full">
              {activityMount}
              {showLoadOverlay ? (
                <div className="absolute inset-0 z-10 bg-background">
                  <EditorSkeleton />
                  <MountStalledAffordance docName={activeDocName} />
                </div>
              ) : null}
              {showTimelineDiff ? (
                <Suspense fallback={null}>
                  <LazyTimelineDiffPane
                    view={timelineDiff}
                    onDestinationComplete={completeDocPanelDestination}
                    onDestinationFailed={reportCoveredDiffFailure}
                  />
                </Suspense>
              ) : null}
            </div>
            {showBottomComposer ? (
              <BottomComposer
                docName={activeDocName}
                surface={editingSurface}
                editorVisible={editorVisible}
                dismissed={composerDismissed}
                onDismiss={() => setComposerDismissed(true)}
                onReopen={() => setComposerDismissed(false)}
              />
            ) : null}
          </div>
          <EditorFooter
            stats={stats === 'pending' ? EMPTY_STATS : stats}
            selectionStats={selectionStats}
            showStats={showStats}
            noticeDocName={
              !noteWindow && activeDocConflict === null && !showTimelineDiff
                ? activeDocName
                : undefined
            }
            statsWithheld={
              (stats === 'pending' && selectionStats === null) ||
              pendingBrain !== null ||
              (hostsPreviousDocument && !showLoadOverlay && !showTimelineDiff)
            }
            composerBadge={
              showBottomComposer && composerDismissed
                ? { onReopen: () => setComposerDismissed(false) }
                : null
            }
          />
        </div>
      );
    };

    viewContent = null;
    docSlotContent = (
      <DocPanel
        docName={activeDocName}
        isSourceMode={activeDocumentShowsSource}
        activeTab={activeTab}
        onActiveTabChange={onActiveTabChange}
        isCollapsed={isCollapsed && !docPanelCover}
        inCover={docPanelCover}
        onDestinationComplete={completeDocPanelDestination}
        onDestinationRequested={requestDocPanelDestination}
      />
    );
  }

  if (noteWindow) docSlotContent = null;

  const eligiblePanelToggle =
    !noteWindow &&
    (renderFocusedDocument != null || fileHistoryShown) &&
    activeDocConflict === null;
  const actionLayout = usePageActionLayout(docSlotContent != null, eligiblePanelToggle);
  const docSlotPresent = docSlotContent != null && (actionLayout.held?.panelPresent ?? true);
  const sidebarFit = resolveCurrentEditorSidebarFit(sidebarFitContext, docSlotPresent);
  const docPanelCanDock = sidebarFit.informationDocked;
  const docPanelDockReady = docPanelDockReadyFor(innerWidthPx, preferredDocPanelWidthPx);
  const coordinateFilesRequest = useFilesRequestCoordinator({
    fit: sidebarFitContext,
    editorCardRef,
    docSlotPresent,
    setPreferredSidebar,
    setDocPanelCover,
    setPendingDocPanelDestination,
    setFilesCanDock,
  });
  useLayoutEffect(() => registerFilesOpenRequestHandler(coordinateFilesRequest));
  useLayoutEffect(() => registerFilesCoverSelectionHandler(setDestinationFocusDocName));
  useLayoutEffect(() => {
    setFilesCanDock(sidebarFit.filesDocked);
  }, [sidebarFit.filesDocked, setFilesCanDock]);
  const docPanelOnScreen = docPanelCover || !isCollapsed;
  useLayoutEffect(() => {
    if (sidebarFit.mode === 'both' && preferredSidebar != null) setPreferredSidebar(null);
  }, [sidebarFit.mode, preferredSidebar]);
  const showDocPanelToggle = eligiblePanelToggle && (actionLayout.held?.togglePresent ?? true);
  const docPanelToggle = showDocPanelToggle ? (
    <DocPanelToggle
      isPanelCollapsed={!docPanelOnScreen}
      onTogglePanel={togglePanel}
      panelId={docPanelCover ? 'doc-panel-cover' : DOC_PANEL_ID}
      side={docPanelSide}
    />
  ) : null;
  const workspaceHeaderChrome: WorkspaceHeaderChrome = {
    leading: !stackedActions && docPanelSide === 'start' ? docPanelToggle : null,
    trailing: !stackedActions && docPanelSide === 'end' ? docPanelToggle : null,
    sidebarSwap: fileListHost != null,
    fileActionsRef: singleFile && !noteWindow ? setFileActionsHost : undefined,
  };

  const returnFocusFromDocPanelCoverEvent = useEffectEvent(returnFocusFromDocPanelCover);
  useLayoutEffect(() => {
    if (filesCover && docPanelCover) setDocPanelCover(false);
  }, [filesCover, docPanelCover]);
  const dismissFilesCoverEvent = useEffectEvent(dismissFilesCover);
  useLayoutEffect(() => {
    if (!filesCover) return;
    if (fileListHost == null) {
      dismissFilesCoverEvent(false);
      return;
    }
    filesCoverTarget?.querySelector<HTMLElement>('[data-files-back]')?.focus();
  }, [filesCover, fileListHost, filesCoverTarget]);
  useEffect(() => {
    if (!filesCover) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.isComposing ||
        event.defaultPrevented ||
        isOverlayLayerOpen() ||
        !escapeBelongsToCover(event, '[data-files-cover]', null)
      )
        return;
      event.preventDefault();
      dismissFilesCoverEvent();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [filesCover]);
  useLayoutEffect(() => {
    if (!docSlotPresent) {
      if (docPanelCover) {
        setDocPanelCover(false);
        setPendingDocPanelDestination(null);
        returnFocusFromDocPanelCoverEvent();
      }
      return;
    }
    const collapsed = !docPanelIntentOpen || !docPanelCanDock || !docPanelDockReady;
    if (isCollapsedRef.current !== collapsed) pinDocPanelRef.current(collapsed);
    if (docPanelCover && docPanelCanDock && docPanelDockReady) {
      const pendingDestination = pendingDocPanelDestinationRef.current;
      if (pendingDestination !== null) {
        pendingDestination.onReady?.();
        if (pendingDestination.completion === 'synced') {
          setDestinationFocusDocName(pendingDestination.docName);
        }
      } else {
        if (document.activeElement === docPanelBackRef.current) returnFocusFromDocPanelCoverEvent();
        if (
          document.activeElement instanceof HTMLElement &&
          docPanelHost.contains(document.activeElement)
        ) {
          docPanelDockFocusRef.current = document.activeElement;
        }
      }
      setDocPanelCover(false);
    }
  }, [
    docSlotPresent,
    docPanelIntentOpen,
    docPanelCanDock,
    docPanelDockReady,
    docPanelCover,
    docPanelHost,
  ]);

  useLayoutEffect(() => {
    if (!docPanelCover) return;
    if (docPanelCoverOpenerRef.current?.closest('[data-find-overlay]')) return;
    docPanelBackRef.current?.focus();
  }, [docPanelCover]);

  const closeDocPanelCoverEvent = useEffectEvent(closeDocPanelCover);
  useEffect(() => {
    if (!docPanelCover) setPendingDocPanelDestination(null);
  }, [docPanelCover]);
  useEffect(() => {
    if (!docPanelCover || pendingDocPanelDestination?.docName !== activeDocName) return;
    const completeWhenSynced = () => {
      if (!activeProvider?.isSynced) return;
      pendingDocPanelDestination.onReady?.();
      setPendingDocPanelDestination(null);
      if (pendingDocPanelDestination.completion === 'navigated') return;
      setDocPanelCover(false);
      setDestinationFocusDocName(activeDocName);
    };
    completeWhenSynced();
    activeProvider?.on('synced', completeWhenSynced);
    return () => {
      activeProvider?.off('synced', completeWhenSynced);
    };
  }, [docPanelCover, pendingDocPanelDestination, activeDocName, activeProvider]);
  useEffect(() => {
    if (filesCover || docPanelCover) setDestinationFocusDocName(null);
  }, [filesCover, docPanelCover]);
  useEffect(() => {
    if (destinationFocusDocName === null) return;
    return onDestinationFocusAbandoned(() => setDestinationFocusDocName(null));
  }, [destinationFocusDocName]);
  useEffect(() => {
    if (!focusPageAfterAddressWait) return;
    return onDestinationFocusAbandoned(() => setFocusPageAfterAddressWait(false));
  }, [focusPageAfterAddressWait]);
  useEffect(() => {
    if (!focusPageAfterAddressWait || unresolvedAddress === 'awaiting-listing') return;
    if (unresolvedAddress === 'not-found') {
      setFocusPageAfterAddressWait(false);
      return;
    }
    if (
      terminalEditorRegion === null ||
      activeDocName === null ||
      activeDocName !== docNameFromHash(currentRoute(), currentDocumentIndex())
    )
      return;
    setFocusPageAfterAddressWait(false);
    terminalEditorRegion.focus({ preventScroll: true });
    setDestinationFocusDocName(activeDocName);
  }, [focusPageAfterAddressWait, unresolvedAddress, terminalEditorRegion, activeDocName]);
  useEffect(() => {
    if (
      filesCover ||
      docPanelCover ||
      destinationFocusDocName === null ||
      destinationFocusDocName !== activeDocName
    )
      return;
    const focusDestination = () => {
      const mount = Array.from(
        document.querySelectorAll<HTMLElement>('[data-editor-activity-mount]'),
      ).find(
        (element) =>
          element.dataset.editorActivityMount === focusedPaneId &&
          element.dataset.docName === destinationFocusDocName &&
          element.closest('[inert]') === null &&
          element.getClientRects().length > 0,
      );
      if (
        mount !== undefined &&
        focusDestinationEditor(
          mount,
          (editor) =>
            editor.closest('[data-ok-activity-host]')?.getAttribute('data-ok-activity-host') ===
            destinationFocusDocName,
        )
      )
        setDestinationFocusDocName(null);
    };
    const observer = new MutationObserver(focusDestination);
    observer.observe(document.getElementById('root') ?? document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['inert', 'style', 'contenteditable'],
    });
    focusDestination();
    return () => observer.disconnect();
  }, [filesCover, docPanelCover, destinationFocusDocName, activeDocName, focusedPaneId]);
  useEffect(() => {
    if (!docPanelCover) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.isComposing ||
        event.defaultPrevented ||
        isOverlayLayerOpen() ||
        !escapeBelongsToCover(event, '[data-doc-panel-cover]', docPanelCoverOpenerRef.current)
      )
        return;
      event.preventDefault();
      closeDocPanelCoverEvent();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [docPanelCover]);

  const editorVisibleAtPinRef = useRef(editorVisible);
  useLayoutEffect(() => {
    const docSlotPresenceChanged = docSlotPresentRef.current !== docSlotPresent;
    const editorShown = editorVisible && !editorVisibleAtPinRef.current;
    docSlotPresentRef.current = docSlotPresent;
    docSlotHeldForLoadRef.current = docSlotHeldForLoad;
    editorVisibleAtPinRef.current = editorVisible;
    if (!docSlotPresenceChanged && !editorShown) return;
    const docCollapsed = docSlotPresent ? decidedDocCollapsedRef.current : isCollapsedRef.current;
    let lastMiss: DocPanelPinMiss | null = null;
    runRailLayoutRetry({
      retryRef: presenceRepinRetryRef,
      attempt: () => {
        lastMiss = null;
        return attemptDocPanelPin(docCollapsed, (miss) => {
          lastMiss = miss;
        });
      },
      context: {
        decision: docSlotPresenceChanged ? 'sync-doc-presence' : 'show-editor',
        targetWidthPx: docPanelWidthPxRef.current,
      },
      describeMiss: () => lastMiss,
    });
  });
  useEffect(() => () => cancelRailLayoutRetry(presenceRepinRetryRef), []);

  function renderUnfocusedPane({
    activityMount,
    pane,
  }: EditorWorkspacePaneRenderContext): ReactNode {
    const target = pane.activeTarget;
    if (activityMount) return activityMount;
    if (target?.kind === 'large-file') {
      return <LargeFileView docName={target.docName} size={target.size} limit={target.limit} />;
    }
    if (target?.kind === 'folder') {
      return <FolderOverview folderPath={target.folderPath} />;
    }
    if (target?.kind === 'asset') {
      return (
        <AssetPreview
          key={target.assetPath}
          assetPath={target.assetPath}
          mediaKind={target.mediaKind}
        />
      );
    }
    if (target?.kind === 'skill-file') {
      return renderSkillFile(target, pane.id);
    }
    if (target?.kind === 'skill-preview') {
      return (
        <LazyPanel>
          <SkillPreviewTab
            key={`${target.flavor}:${target.source}:${target.name}:${target.level ?? ''}`}
            flavor={target.flavor}
            source={target.source}
            name={target.name}
            subtitle={target.subtitle}
            level={target.level}
            path={target.path}
          />
        </LazyPanel>
      );
    }
    return <EmptyEditorState />;
  }

  function renderWorkspacePane(context: EditorWorkspacePaneRenderContext): ReactNode {
    if (!context.isFocused) return renderUnfocusedPane(context);
    return renderFocusedDocument ? renderFocusedDocument(context) : viewContent;
  }

  function renderWorkspaceActivityPool({
    activityHosts,
    parkingHost,
    visibleDocNames,
    presentedDocNames,
    actionHosts,
  }: EditorWorkspaceActivityBindings): ReactNode {
    const showsFocusedDocument = renderFocusedDocument !== null;
    const renderableVisibleDocNames =
      !showsFocusedDocument && activeDocName
        ? new Set([...visibleDocNames].filter((docName) => docName !== activeDocName))
        : visibleDocNames;
    const focusedDocName =
      activeDocName && renderableVisibleDocNames.has(activeDocName) ? activeDocName : undefined;
    const deferredDocName =
      deferredActiveDocName && renderableVisibleDocNames.has(deferredActiveDocName)
        ? deferredActiveDocName
        : undefined;
    const poolActiveDocName = focusedDocName
      ? (deferredDocName ?? focusedDocName)
      : renderableVisibleDocNames.values().next().value;
    const focusedDocumentPending = showsFocusedDocument && focusedDocName === undefined;
    return (
      <>
        {focusedDocumentPending && <PendingBrainPresence />}
        {poolActiveDocName && (
          <EditorActivityPool
            activeDocName={poolActiveDocName}
            focusedDocName={focusedDocName}
            visibleDocNames={renderableVisibleDocNames}
            presentedDocNames={presentedDocNames}
            activityHosts={activityHosts}
            parkingHost={parkingHost}
            renderToolbar={(docName, provider) => {
              if (noteWindow || docName === coveredDocName) return null;
              const host = actionHosts.get(docName);
              if (!host) return null;
              const actions = (
                <EditorToolbar
                  docName={docName}
                  provider={provider}
                  isSourceMode={isSourceMode}
                  onModeChange={onModeChange}
                  host={host}
                  held={actionLayout.held?.hosts.has(host.element) ?? false}
                  onFind={() => findRef.current?.openFind(docName)}
                  phone={phoneActions}
                  panelToggle={phoneActions ? docPanelToggle : null}
                />
              );
              return createPortal(actions, host.element);
            }}
            isSourceMode={isSourceMode}
            editorPlaceholder={poolActiveDocName === activeDocName ? editorPlaceholder : undefined}
            previousDocName={previousDocName ?? undefined}
            onNavigateBack={navigateBackToDoc}
            onRecycle={recycleDocument}
          />
        )}
      </>
    );
  }

  const documentArea = (
    <div
      ref={setTerminalEditorRegion}
      tabIndex={-1}
      data-editor-region=""
      className="relative flex min-h-0 flex-1 flex-col outline-none"
    >
      {skeletonReplacesWorkspace ? (
        viewContent
      ) : (
        <EditorContentOnScreenContext value={!docPanelCover && !filesCover}>
          <BeginPageActionContext value={actionLayout.begin}>
            <EditorWorkspace
              stackedPanel={
                stackedActions
                  ? {
                      side: docPanelSide,
                      toggle: phoneActions ? null : docPanelToggle,
                      tabless: phoneActions,
                    }
                  : undefined
              }
              fileActionsHost={fileActionsHost}
              renderHeader={(tabs) =>
                workspaceHeaderContainer == null
                  ? null
                  : createPortal(
                      renderWorkspaceHeader(tabs, workspaceHeaderChrome),
                      workspaceHeaderContainer,
                    )
              }
              renderPane={renderWorkspacePane}
              renderActivityPool={renderWorkspaceActivityPool}
            />
          </BeginPageActionContext>
        </EditorContentOnScreenContext>
      )}
    </div>
  );

  const docHandle = (
    <ResizableHandle
      data-doc-panel-handle=""
      aria-controls={DOC_PANEL_ID}
      aria-label={t`Resize document panel`}
      withHandle={docSlotPresent && !isCollapsed && !docPanelCover}
      disabled={!docSlotPresent || isCollapsed || docPanelCover}
      className={docSlotPresent ? undefined : 'pointer-events-none'}
      style={docSlotPresent && !isCollapsed && !docPanelCover ? undefined : { display: 'none' }}
      onPointerDown={(event) => {
        beginDocHandleDrag(event.pointerId);
      }}
    />
  );
  const docPanelSlot = (
    <ResizablePanel
      id={DOC_PANEL_ID}
      role="region"
      aria-label={t`Document panel`}
      panelRef={panelRef}
      defaultSize={!docSlotPresent || docPanelSeed.collapsed ? 0 : `${docPanelSeed.widthPx}px`}
      elementRef={setDocPanelEl}
      minSize={DOC_PANEL_MIN_SIZE}
      maxSize={docSlotPresent ? DOC_PANEL_MAX_SIZE : '0px'}
      collapsible
      collapsedSize={0}
      onResize={(size) => {
        if (docSlotPresent) {
          setIsCollapsed(size.asPercentage === 0);
        }
        if (size.inPixels > 0 && isDraggingDocHandleRef.current) {
          docPanelWidthPxRef.current = size.inPixels;
          adoptDraggedDocPanelWidth(size.inPixels);
          debouncedWriteDocPanelWidth(size.inPixels);
        }
        reclaimHiddenDocPanel(docSlotPresent, size.inPixels);
      }}
      inert={!docSlotPresent || isCollapsed}
      className={cn('flex flex-col', SECONDARY_PANEL_SURFACE_CLASS)}
    >
      <div ref={docPanelDockRef} className="flex h-full min-h-0 w-full flex-col" />
    </ResizablePanel>
  );
  const docSlot =
    docPanelSide === 'start' ? (
      <>
        {docPanelSlot}
        {docHandle}
      </>
    ) : (
      <>
        {docHandle}
        {docPanelSlot}
      </>
    );

  const workspaceAbsorbsResidual = docSlotPresent && !initialRightCollapsed;
  const workspaceHeaderTarget = (
    <div
      ref={setWorkspaceHeaderContainer}
      data-editor-area-header=""
      className={cn('relative z-30 shrink-0', (filesCover || docPanelCover) && 'invisible')}
    />
  );

  const fileListSlot =
    fileListHost != null ? (
      <div
        data-editor-file-list-slot=""
        data-side={fileSidebarSide}
        inert={docPanelCover}
        className="relative flex shrink-0"
        ref={fileListSlotRef}
      />
    ) : null;

  const editorUnit = (
    <PaneCard
      ref={editorCardRef}
      pane="editor"
      variant={cardVariant}
      className="flex-row"
      inert={!editorVisible}
      data-editor-hidden={editorVisible ? undefined : ''}
    >
      <FollowFrame />
      {fileSidebarSide === 'start' ? fileListSlot : null}
      <div
        data-files-inset=""
        inert={docPanelCover || filesCover}
        data-push-pulse={showPushPulse ? '' : undefined}
        onAnimationEnd={(event) => {
          if (event.animationName === 'sidebar-push-pulse') setShowPushPulse(false);
        }}
        className="relative flex w-full min-w-0 flex-1 flex-col overflow-hidden bg-background"
      >
        <div
          data-editor-inner-panels=""
          className="relative flex min-h-0 flex-1 overflow-x-clip"
          ref={(el) => {
            setInnerContainerEl(el);
            innerContainerElRef.current = el;
          }}
        >
          <ResizablePanelGroup
            orientation="horizontal"
            groupRef={innerGroupRef}
            data-editor-row="inner"
            onLayoutChange={adoptLibraryDrag}
            data-dragging={isDraggingDocHandle || undefined}
          >
            {docPanelSide === 'start' ? docSlot : null}
            <ResizablePanel
              minSize={docSlotPresent && !isCollapsed ? `${DOCUMENT_MIN_WIDTH_PX}px` : '0%'}
              {...(workspaceAbsorbsResidual ? {} : { defaultSize: '100%' })}
            >
              <main
                ref={setWorkspaceColumnEl}
                data-editor-workspace-column=""
                className="flex h-full min-w-0 flex-col"
              >
                {noteWindow ? null : workspaceHeaderTarget}
                <BrainOpenStatus />
                {documentArea}
              </main>
            </ResizablePanel>
            {docPanelSide === 'end' ? docSlot : null}
          </ResizablePanelGroup>
        </div>
      </div>
      {fileSidebarSide === 'end' ? fileListSlot : null}
      {filesCover && fileListHost != null ? (
        <section
          aria-label={t`Files`}
          data-files-cover=""
          className={cn(
            'absolute inset-0 z-20 flex min-h-0 min-w-0 flex-col',
            SECONDARY_PANEL_SURFACE_CLASS,
          )}
        >
          <div ref={filesCoverRef} className="relative min-h-0 flex-1" />
        </section>
      ) : null}
      {docPanelCover && docSlotPresent ? (
        <section
          id="doc-panel-cover"
          aria-label={t`Document panel`}
          data-doc-panel-cover=""
          className={cn(
            'absolute inset-0 z-20 flex min-h-0 min-w-0 flex-col',
            SECONDARY_PANEL_SURFACE_CLASS,
          )}
        >
          <div className="flex h-11 shrink-0 items-center gap-1 px-2">
            <Button
              ref={docPanelBackRef}
              data-doc-panel-back=""
              variant="ghost"
              size="icon-sm"
              aria-label={t`Back to editor`}
              title={t`Back to editor`}
              onClick={closeDocPanelCover}
              onKeyDown={(event) => {
                if (event.key !== 'Escape' || isOverlayLayerOpen()) return;
                event.preventDefault();
                closeDocPanelCover();
              }}
            >
              <ChevronLeft aria-hidden="true" />
            </Button>
            <h2 className="min-w-0 flex-1 truncate font-mono text-xs font-normal uppercase tracking-wide text-muted-foreground">
              {activeDocName ?? t`Activity`}
            </h2>
            {phone ? null : (
              <DocPanelToggle
                data-doc-panel-hide=""
                isPanelCollapsed={false}
                onTogglePanel={togglePanel}
                panelId="doc-panel-cover"
                side={docPanelSide}
              />
            )}
          </div>
          <div ref={docPanelCoverFindRef} data-doc-panel-cover-find="" />
          <div ref={docPanelCoverRef} className="min-h-0 flex-1" />
        </section>
      ) : null}
    </PaneCard>
  );

  const agentsUnit = noteWindow ? null : (
    <AgentsPanelMount ref={setAgentsContainer} variant={cardVariant} shown={agentsUnitShown}>
      {agentSetupShown ? <AgentSetupCard headingRef={agentSetupHeadingRef} /> : null}
    </AgentsPanelMount>
  );

  const terminalUnit = terminalAvailable ? (
    <TerminalPaneMount
      ref={setTerminalContainer}
      variant={cardVariant}
      placement={terminalPlacement}
      shown={terminalUnitShown}
    />
  ) : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <CommentOutboxCoordinator />
      <CommentsAwaitingDocumentSender />
      {noteWindow ? workspaceHeaderTarget : null}
      <div data-editor-area-panels="" className="relative flex min-h-0 flex-1">
        <DockWorkspace
          tree={dockTree}
          visible={{ editor: editorVisible, agents: agentsUnitShown, terminal: terminalUnitShown }}
          units={{ editor: editorUnit, agents: agentsUnit, terminal: terminalUnit }}
          gap={cardLook ? PANE_CARD_GAP_PX : 0}
          minExtent={dockPaneMinExtent}
          paneLabel={(pane) => t(PANE_LABEL[pane])}
          onTreeChange={onDockTreeChange}
          onLayoutChange={setDockLayout}
          redockable={!noteWindow}
        />
      </div>
      {createPortal(docSlotContent, docPanelHost)}
    </div>
  );
}
