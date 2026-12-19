import { storedFilePathOfSession } from '@inkeep/openknowledge-core/constants/cc1';
import type { OkEditorActiveTargetSnapshot } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseDocRoute } from '@inkeep/openknowledge-core/doc-route';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  isUploadRequestPageHash,
  parseUploadRequestPageHash,
} from '@inkeep/openknowledge-core/uploads';
import {
  type CSSProperties,
  type ReactNode,
  Suspense,
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { type FileAccess, FileAccessContext, useFileAccess } from '@/cloud-web/file-access';
import { openThreadLink } from '@/comments/thread-link';
import { AppConnecting } from '@/components/AppConnecting';
import { APP_HEADER_HEIGHT, AppHeader } from '@/components/AppHeader';
import { AppHeaderHostContext } from '@/components/app-header-host';
import { BrainCapacityBanner } from '@/components/BrainCapacityBanner';
import { CloudVersionDriftBanner } from '@/components/CloudVersionDriftBanner';
import { ConnectingBanner } from '@/components/ConnectingBanner';
import { EditorPane } from '@/components/EditorPane';
import { FileListHostProvider } from '@/components/FileListHost';
import { FileSidebar } from '@/components/FileSidebar';
import { FileSidebarProvider } from '@/components/FileSidebarProvider';
import { FileTargetMenuActionHandler } from '@/components/FileTargetMenuActionHandler';
import { FolderSyncImportNotice } from '@/components/FolderSyncImportNotice';
import {
  holdPendingTreeCreate,
  releaseAfterFolderReread,
} from '@/components/file-tree-pending-creates';
import { useInsideHeaderBannerArea } from '@/components/HeaderBanner';
import { DesktopTerminalLaunchProvider } from '@/components/handoff/DesktopTerminalLaunchProvider';
import { ExternalHandoffGateProvider } from '@/components/handoff/ExternalHandoffGate';
import { LazyOverlay } from '@/components/LazySurface';
import { LegacyConflictNotice } from '@/components/LegacyConflictNotice';
import { LinkValidationVisibility } from '@/components/LinkValidationVisibility';
import {
  EarlierBrainsNotice,
  RebuiltBrainNotice,
  SetAsideBrainNotice,
} from '@/components/LocalHostUpgradeNotices';
import { isNewItemShortcut, NewItemDialog } from '@/components/NewItemDialog';
import { NoteWindowMainActionReceiver } from '@/components/NoteWindowMainActionReceiver';
import {
  assetNavigationTarget,
  createDirForNavigationTarget,
  docNavigationTarget,
  documentPathForNavigationTarget,
  type ResolvedNavigationTarget,
  resolveNavigationTarget,
  skillFileNavigationTarget,
  withLargeFileOpenGuard,
} from '@/components/navigation-targets';
import { PageListProvider, type PageMeta, usePageList } from '@/components/PageListContext';
import { type PageAddress, resolvePageAddress } from '@/components/page-address';
import { PublishSiteProvider } from '@/components/publish/PublishSite';
import { ServerRestartOfferBanner } from '@/components/ServerRestartOfferBanner';
import { SettingsShortcutHandler } from '@/components/SettingsShortcutHandler';
import { SetupWritingNotice } from '@/components/SetupWritingNotice';
import { StaleTabReloadBanner } from '@/components/StaleTabReloadBanner';
import { SystemDocSubscriber } from '@/components/SystemDocSubscriber';
import { WorkspaceAccessBanner } from '@/components/WorkspaceAccessBanner';
import { WorkspaceStorageBanner } from '@/components/WorkspaceStorageBanner';
import { BackgroundThrottleReporter } from '@/editor/BackgroundThrottleReporter';
import {
  DocumentProvider,
  useDocumentContext,
  useDocumentTransition,
} from '@/editor/DocumentContext';
import { useDocumentAccess } from '@/editor/document-access';
import { EditorLifecycleFlush } from '@/editor/EditorLifecycleFlush';
import type { EditorPaneState } from '@/editor/editor-panes';
import {
  assetTabId,
  docTabId,
  listedDocumentForFilePath,
  openedDocumentKind,
  storedFilePreviewForAddress,
  textDocumentListedAsFileAtAddress,
} from '@/editor/editor-tabs';
import { documentLineageId } from '@/editor/extensions/doc-context';
import {
  InitialDocumentSelectionPendingContext,
  recordAutomaticDocumentSelection,
} from '@/editor/initial-document-selection';
import { isAuthoritativeListing } from '@/editor/listed-file-targets';
import { OpenBrainSavedWorkSource } from '@/editor/OpenBrainSavedWorkSource';
import { notePageCreatedHere } from '@/editor/pages-created-here';
import { pendingAddressRefusal } from '@/editor/pending-page-address';
import { previewOpenDisposition } from '@/editor/preview-open-disposition';
import type { ProviderPool } from '@/editor/provider-pool';
import type { ReadOnlyDocument } from '@/editor/read-only-document';
import { getRenameFocusTarget } from '@/editor/rename-focus-intent';
import { StaleTabReloadPrompt } from '@/editor/StaleTabReloadPrompt';
import { ConflictsProvider } from '@/hooks/use-conflicts';
import { DocNoticesProvider } from '@/hooks/use-doc-notices';
import { OfflineStatusProvider } from '@/hooks/use-offline-status';
import { useReconcileSkillTabs } from '@/hooks/use-reconcile-skill-tabs';
import { prepareChatLaunch } from '@/lib/acp/chat-launch';
import { useAgentThreadClient } from '@/lib/acp/thread-client';
import { activeTargetSnapshot, sameActiveTargetSnapshot } from '@/lib/active-target-snapshot';
import {
  currentRoute,
  dropDialogRoute,
  pageRoutesInPath,
  pushRoute,
  replaceRoute,
  routeHref,
  routeOfLinkHref,
  subscribeRoute,
  useCurrentRoute,
} from '@/lib/app-route';
import {
  moveArrivalEditorFocus,
  nameArrivalPage,
  requestArrivalEditorFocus,
} from '@/lib/arrival-editor-focus';
import {
  boardAssetOpensAsDocument,
  brainCapabilities,
  getControlPlane,
  useHasLocalFs,
  useWorkspacePaletteMode,
} from '@/lib/brain-capabilities';
import { brainOpenAllowsEditing } from '@/lib/brain-open-store';
import { getBrainScope, getBrainScopeGeneration } from '@/lib/brain-scope';
import { announceSearchOpen } from '@/lib/cloud-search-open';
import { subscribeToCreateUntitledFile } from '@/lib/create-file-events';
import {
  createPageErrorMessage,
  nextFreePagePath,
  nextUntitledPagePath,
  openCreatedPage,
  registerCreatedPage,
  showCreatePageError,
  writeCreatedPageHash,
} from '@/lib/create-page';
import { createPageRequest } from '@/lib/create-page-request';
import { machineSkillsHidden } from '@/lib/device-skills';
import {
  assetPathFromHash,
  clearHashWithoutNavigation,
  hashAddressesPage,
  hashFromAssetPath,
  hashFromDocOrArtifactName,
  hashFromDocPath,
  isContentRootHash,
  isManagedHashHistoryState,
  markCurrentHashHistoryEntry,
  readManagedHashHistoryEntry,
  replaceHashWithCanonicalDocRoute,
  replaceHashWithoutNavigation,
  skillFileFromHash,
  skillPreviewFromHash,
  skillsFromHash,
  studioPathFromHash,
  subscribeHashWrites,
  threadIdFromHash,
  urlNamesAnotherBrain,
} from '@/lib/doc-hash';
import { useStoreOwnsDocIdentity } from '@/lib/doc-identity-capability-store';
import { resolveActiveTargetSyncedItem } from '@/lib/file-menu-target-resolvers';
import { useFileOpsCapabilities } from '@/lib/file-ops-capability-store';
import {
  holdsAddressAwaitingListing,
  holdsAddressOfFollowedRename,
} from '@/lib/followed-rename-address';
import { ASK_HASH, homeAskAgent, peekHomeAsk, queueHomeArrival } from '@/lib/home-ask';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { pageExtensionOf, pageLabelOf } from '@/lib/listed-entry';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { installMenuActionShortcuts } from '@/lib/menu-action-shortcuts';
import { isExplicitInitialDocumentNavigation } from '@/lib/narrow-workspace-session';
import { NEW_DOC_HASH, takeNewDocumentIntent } from '@/lib/new-doc-intent';
import {
  createKeyStillRemembered,
  createNewPage,
  NEW_PAGE_CREATE_ATTEMPT_MS,
  type NewPageCreateHost,
  type NewPageCreateKey,
  waitToResendCreate,
} from '@/lib/new-page-create';
import { isNoteWindow } from '@/lib/note-window-mode';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { notePageCreateRefused, notePageCreateSettled } from '@/lib/page-create-refusals';
import { presentedPendingBrain } from '@/lib/pending-brain-presentation';
import { mark, ProfilerBoundary } from '@/lib/perf';
import { takeBrainRequestScope } from '@/lib/public-api-client';
import { revealEditor } from '@/lib/reveal-editor';
import { SingleFileModeProvider, useSingleFileMode } from '@/lib/single-file-mode';
import { revealSyncedItem, useSyncedFolderActive } from '@/lib/synced-folder';
import { consumeHashNavigationSuppression } from '@/lib/tab-session-restore-suppression';
import { toast, toastId } from '@/lib/toast';
import {
  clearUnresolvedPageAddress,
  markPageAddressAwaitingListing,
  markPageAddressNotFound,
} from '@/lib/unresolved-page-address';
import { useServerKeepalive } from '@/lib/use-server-keepalive';
import { cn } from '@/lib/utils';
import { useReportEditorMenuPresence } from '@/lib/view-menu-state-store';
import { consumeWorkspaceHashWrite } from '@/lib/workspace-hash-writes';
import { storageLimitRefusing } from '@/lib/workspace-storage-refusal';
import { AgentFollowHost } from '@/presence/AgentFollowHost';
import { HiddenFilesMenuState } from '@/settings/root/HiddenFilesMenuState';
import { useSettingValue } from '@/settings/root/use-setting';
import { TodaySettingsHost } from '@/settings/today/TodaySettingsHost';

const CommandPalette = lazyWithPreload(
  () => import('@/components/CommandPalette').then((m) => ({ default: m.CommandPalette })),
  { savedForOffline: true },
);

function preloadCommandPalette(): void {
  void CommandPalette.preload();
}

const UploadRequestDialog = lazyWithPreload(() =>
  import('@/components/upload-request/UploadRequestDialog').then((m) => ({
    default: m.UploadRequestDialog,
  })),
);

function isAuxiliaryDialogHash(hash: string): boolean {
  return hash === NEW_DOC_HASH || hash === ASK_HASH || isUploadRequestPageHash(hash);
}

function knownTargetsSignature(
  pages: ReadonlySet<string>,
  folderPaths: ReadonlySet<string>,
  assetPaths: ReadonlySet<string>,
  filePaths: ReadonlySet<string>,
  pageExtensions: ReadonlyMap<string, string>,
): string {
  const extensions = [...pageExtensions].map(
    ([documentPath, extension]) => `${documentPath}\u0002${extension}`,
  );
  return [[...pages], [...folderPaths], [...assetPaths], [...filePaths], extensions]
    .map((values) => values.sort().join('\u0000'))
    .join('\u0001');
}

function rootLandingPath(pages: ReadonlySet<string>): string | null {
  const candidates = [...pages]
    .filter((path) => /^(readme|index)\.md$/i.test(path))
    .sort((a, b) => a.localeCompare(b));
  return candidates.find((path) => /^readme\.md$/i.test(path)) ?? candidates[0] ?? null;
}

type ShownPageListing =
  | { readonly kind: 'not-shown' }
  | { readonly kind: 'unconfirmed' }
  | { readonly kind: 'listed'; readonly documentPath: string }
  | { readonly kind: 'unlisted' };

function NavigationHandler({
  onInitialSelectionSettled,
}: {
  onInitialSelectionSettled: () => void;
}) {
  const cloudBrain = getControlPlane().kind === 'cloud';
  const {
    activeNewTabId,
    activeTabId,
    activeTarget,
    clearTarget,
    hasCommittedTab,
    openTabs,
    providerPool,
    syncOpenTabsWithKnownTargets,
    tabSessionLoaded,
  } = useDocumentContext();
  const { openTargetTransition } = useDocumentTransition();
  const tabIsCommitted = useEffectEvent((tabId: string) => hasCommittedTab(tabId));
  const pageAwaitingCreateAt = useEffectEvent((path: DocumentPath) =>
    providerPool?.documentPathsAwaitingCreate().find((awaited) => awaited === path),
  );
  const shownPageListing = useEffectEvent(
    (documentPath: string, pageMeta: ReadonlyMap<string, PageMeta>): ShownPageListing => {
      if (activeTarget?.kind !== 'doc' || activeTarget.documentPath !== documentPath) {
        return { kind: 'not-shown' };
      }
      const entry = providerPool?.getActive();
      if (entry?.kind !== 'active' || entry.documentPath !== documentPath || !entry.hasSynced) {
        return { kind: 'unconfirmed' };
      }
      const docId = documentLineageId(entry.provider.document);
      if (docId === null) return { kind: 'unconfirmed' };
      for (const [listedName, page] of pageMeta) {
        if (page.docId === docId) return { kind: 'listed', documentPath: listedName };
      }
      return { kind: 'unlisted' };
    },
  );
  useReconcileSkillTabs();
  const {
    assetClasses,
    assetPaths,
    documentIndex,
    error: pageListError,
    filePaths,
    folderPaths,
    loading,
    savedListing,
    pageMeta,
    pages,
    pagesBySlug,
    pagesByBasename,
  } = usePageList();
  const { canEdit } = useDocumentAccess();
  const previewTabsEnabled = useSettingValue('editor.previewTabs');
  const { tabItems } = documentIndex;
  const lastSyncedItems = useRef<typeof tabItems>(undefined);
  const lastSyncedTargetsSignatureRef = useRef<string | null>(null);
  const historyTraversalUrlRef = useRef<string | null>(null);
  const deliberateRouteUrlRef = useRef<string | null>(null);
  const pendingRouteRewriteRef = useRef<{
    route: string;
    url: string;
    sidebarDeliberate: boolean;
  } | null>(null);
  const [mountedBrainPath] = useState(() => getBrainScope().brainPath);
  const initialDocumentNavigationRef = useRef(isExplicitInitialDocumentNavigation());
  const lastResolvedSurfaceHashRef = useRef<string | null>(null);
  const openedDocAddressRef = useRef<{ documentPath: string; path: DocumentPath } | null>(null);
  const routedHashRef = useRef<string | null>(null);
  const landingCheckedRef = useRef(false);
  const settleInitialSelection = useEffectEvent(onInitialSelectionSettled);
  const pageExtensions = new Map(
    [...pageMeta].map(([path, meta]) => [path, meta.docExt ?? pageExtensionOf(path)]),
  );
  const targetsSignature = knownTargetsSignature(
    pages,
    folderPaths,
    assetPaths,
    filePaths,
    pageExtensions,
  );
  const listingAuthoritative = isAuthoritativeListing({
    loading,
    error: pageListError,
    savedListing,
  });

  useEffect(() => {
    function followDocumentLink(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      if (!(event.target instanceof Element)) return;
      const anchor = event.target.closest('a[href]');
      if (!(anchor instanceof HTMLAnchorElement)) return;
      if ((anchor.target !== '' && anchor.target !== '_self') || anchor.hasAttribute('download')) {
        return;
      }
      const route = routeOfLinkHref(anchor.getAttribute('href') ?? '');
      if (route === null) return;
      revealEditor();
      if (!pageRoutesInPath()) return;
      event.preventDefault();
      pushRoute(route);
    }
    document.addEventListener('click', followDocumentLink);
    return () => document.removeEventListener('click', followDocumentLink);
  }, []);

  useEffect(
    () =>
      subscribeLocalMenuAction(['navigate-back', 'navigate-forward'], (action) => {
        if (action === 'navigate-back') window.history.back();
        if (action === 'navigate-forward') window.history.forward();
      }),
    [],
  );

  useEffect(() => {
    if (
      !listingAuthoritative ||
      !tabSessionLoaded ||
      (lastSyncedTargetsSignatureRef.current === targetsSignature &&
        lastSyncedItems.current === tabItems)
    ) {
      return;
    }
    lastSyncedTargetsSignatureRef.current = targetsSignature;
    lastSyncedItems.current = tabItems;
    syncOpenTabsWithKnownTargets({
      index: documentIndex,
      pages,
      folderPaths,
      assetPaths,
      filePaths,
      pageExtensions,
    });
  }, [
    assetPaths,
    filePaths,
    folderPaths,
    listingAuthoritative,
    pageExtensions,
    pages,
    syncOpenTabsWithKnownTargets,
    tabSessionLoaded,
    documentIndex,
    tabItems,
    targetsSignature,
  ]);

  useEffect(() => {
    if (!consumeHashNavigationSuppression()) return;
    landingCheckedRef.current = true;
    settleInitialSelection();
    if (currentRoute() !== '' && !isAuxiliaryDialogHash(currentRoute())) {
      clearHashWithoutNavigation();
    }
  }, []);

  useEffect(() => {
    if (!tabSessionLoaded) return;
    if (initialDocumentNavigationRef.current) {
      initialDocumentNavigationRef.current = false;
      revealEditor();
    }
    syncTargetFromHash(historyTraversalUrlRef.current, false);

    function onPopState(event: PopStateEvent) {
      historyTraversalUrlRef.current = isManagedHashHistoryState(event.state)
        ? window.location.href
        : null;
    }

    function forgetTraversalOnceAddressLeavesIt() {
      if (historyTraversalUrlRef.current !== window.location.href) {
        historyTraversalUrlRef.current = null;
      }
    }

    function onRouteChange(previousHash: string) {
      forgetTraversalOnceAddressLeavesIt();
      const traversedUrl = historyTraversalUrlRef.current;
      const route = currentRoute();
      const rewrittenSidebarDeliberate = sidebarDeliberateForRewrite(route);
      pendingRouteRewriteRef.current = null;
      const workspaceWrote = consumeWorkspaceHashWrite(route);
      const returnedFromDialog =
        isAuxiliaryDialogHash(previousHash) && traversedUrl === window.location.href;
      const deliberate = !workspaceWrote && !returnedFromDialog;
      const sidebarDeliberate = deliberate && (rewrittenSidebarDeliberate ?? true);
      deliberateRouteUrlRef.current = sidebarDeliberate ? window.location.href : null;
      syncTargetFromHash(traversedUrl, deliberate, sidebarDeliberate);
    }

    function sidebarDeliberateForRewrite(route: string) {
      const rewrite = pendingRouteRewriteRef.current;
      return rewrite?.route === route && rewrite.url === window.location.href
        ? rewrite.sidebarDeliberate
        : undefined;
    }

    function syncTargetFromHash(
      traversedUrl: string | null,
      deliberate: boolean,
      deliveredSidebarDeliberate?: boolean,
    ) {
      if (urlNamesAnotherBrain(mountedBrainPath)) return;
      if (holdsAddressAwaitingListing(currentRoute())) return;
      const isHistoryTraversal = traversedUrl === window.location.href;
      markCurrentHashHistoryEntry();
      const route = currentRoute();
      const sidebarDeliberate =
        deliveredSidebarDeliberate ??
        sidebarDeliberateForRewrite(route) ??
        (deliberate || deliberateRouteUrlRef.current === window.location.href);
      const sidebarActivation = sidebarDeliberate ? 'deliberate' : 'automatic';
      const sidebarOptions =
        sidebarDeliberate === deliberate ? {} : ({ sidebarActivation } as const);
      const rewriteRoute = (nextRoute: string) => {
        pendingRouteRewriteRef.current = {
          route: nextRoute,
          url: new URL(routeHref(nextRoute), window.location.href).href,
          sidebarDeliberate,
        };
        replaceRoute(nextRoute);
      };
      const isSurfaceHashRepeat = lastResolvedSurfaceHashRef.current === route;
      const latchSurfaceHash = () => {
        lastResolvedSurfaceHashRef.current = route;
      };
      const clearSurfaceHash = () => {
        lastResolvedSurfaceHashRef.current = null;
      };
      const showAddressNotFound = (documentPath: string | null) => {
        mark('ok/nav/hash-change', { documentPath, kind: 'not-found' });
        markPageAddressNotFound(currentRoute());
      };
      const openHashTarget = (target: ResolvedNavigationTarget) => {
        clearUnresolvedPageAddress();
        clearSurfaceHash();
        openTargetTransition(target, {
          deliberate,
          ...sidebarOptions,
          preserveActiveTarget: true,
          disposition:
            isHistoryTraversal || !previewTabsEnabled
              ? previewOpenDisposition(previewTabsEnabled)
              : (readManagedHashHistoryEntry(window.history.state)?.disposition ?? 'permanent'),
          consumeActiveNewTab: true,
        });
      };

      if (isAuxiliaryDialogHash(route)) {
        return;
      }
      if (threadIdFromHash(route) !== null) {
        if (deliveredSidebarDeliberate === undefined && routedHashRef.current !== null) return;
        mark('ok/nav/hash-change', { documentPath: null, kind: 'thread' });
        openThreadLink(route, routedHashRef.current, rewriteRoute);
        return;
      }
      routedHashRef.current = route;
      const assetPath = assetPathFromHash(route);
      if (assetPath) {
        if (boardAssetOpensAsDocument(assetPath)) {
          rewriteRoute(hashFromDocPath(storedDocumentPath(assetPath)));
          return;
        }
        const listedPath = listingAuthoritative
          ? listedDocumentForFilePath(assetPath, { pages, assetPaths, filePaths })
          : undefined;
        const listingPredatesTakeover =
          listedPath !== undefined &&
          openedDocumentKind(
            listedPath,
            pageMeta.get(listedPath)?.docExt ?? pageExtensionOf(listedPath),
          ) === 'text' &&
          tabIsCommitted(assetTabId(assetPath));
        const listedDocHash =
          listedPath === undefined || listingPredatesTakeover
            ? null
            : hashFromDocOrArtifactName(listedPath);
        if (listedDocHash !== null) {
          rewriteRoute(listedDocHash);
          return;
        }
        mark('ok/nav/hash-change', { documentPath: null, kind: 'asset' });
        openHashTarget(assetNavigationTarget(assetPath, assetClasses.get(assetPath)));
        return;
      }
      const skillFile = skillFileFromHash(route);
      if (skillFile) {
        if (skillFile.scope === 'global' && machineSkillsHidden()) {
          showAddressNotFound(null);
          return;
        }
        mark('ok/nav/hash-change', { documentPath: null, kind: 'skill-file' });
        openHashTarget(skillFileNavigationTarget(skillFile));
        return;
      }
      const studioPath = studioPathFromHash(route);
      if (studioPath !== null) {
        if (!pages.has(studioPath) && !openTabs.includes(docTabId(studioPath))) {
          if (!listingAuthoritative) {
            mark('ok/nav/hash-change', { documentPath: studioPath, kind: 'deferred-listing' });
            markPageAddressAwaitingListing(route);
            return;
          }
          showAddressNotFound(studioPath);
          return;
        }
        const studio = docNavigationTarget(studioPath, 'studio');
        if (studio.view !== 'studio') {
          rewriteRoute(hashFromDocOrArtifactName(studioPath));
          return;
        }
        const target = withLargeFileOpenGuard(studio, pageMeta);
        mark('ok/nav/hash-change', { documentPath: studioPath, kind: target.kind });
        openHashTarget(target);
        return;
      }
      if (skillsFromHash(route)) {
        if (activeNewTabId !== null) {
          latchSurfaceHash();
          return;
        }
        if (isSurfaceHashRepeat) return;
        mark('ok/nav/hash-change', { documentPath: null, kind: 'skills' });
        openTargetTransition(
          { kind: 'skills', target: 'skills' },
          { deliberate, ...sidebarOptions },
        );
        return;
      }
      const skillPreview = skillPreviewFromHash(route);
      if (skillPreview) {
        mark('ok/nav/hash-change', { documentPath: null, kind: 'skill-preview' });
        openHashTarget({
          kind: 'skill-preview',
          target: `${skillPreview.flavor}/${skillPreview.source}/${skillPreview.name}`,
          flavor: skillPreview.flavor,
          source: skillPreview.source,
          name: skillPreview.name,
          subtitle: skillPreview.subtitle,
          level: skillPreview.level,
          path: skillPreview.path,
        });
        return;
      }
      if (isContentRootHash(route)) {
        mark('ok/nav/hash-change', { documentPath: null, kind: 'folder' });
        openHashTarget({ kind: 'folder', target: '', folderPath: '' });
        return;
      }
      const address = parseDocRoute(route);
      if (address?.kind !== 'doc' && address?.kind !== 'folder' && address?.kind !== 'artifact') {
        if (hashAddressesPage(route)) {
          showAddressNotFound(null);
          return;
        }
        if (activeNewTabId !== null) {
          latchSurfaceHash();
          return;
        }
        if (isSurfaceHashRepeat) return;
        mark('ok/nav/hash-change', { documentPath: null, kind: 'clear' });
        clearTarget(sidebarActivation);
        return;
      }
      const addressName =
        address.kind === 'doc'
          ? address.path
          : address.kind === 'folder'
            ? address.folderPath
            : address.documentPath;
      const awaitingCreate =
        address.kind === 'doc' ? pageAwaitingCreateAt(address.path) : undefined;
      if (loading) {
        if (awaitingCreate !== undefined) {
          mark('ok/nav/hash-change', { documentPath: awaitingCreate, kind: 'doc' });
          openHashTarget({ kind: 'doc', target: awaitingCreate, documentPath: awaitingCreate });
          return;
        }
        mark('ok/nav/hash-change', { documentPath: addressName, kind: 'deferred-loading' });
        return;
      }
      const lookup = { pages, folderPaths, pagesBySlug, pagesByBasename };
      let resolved: ResolvedNavigationTarget;
      if (address.kind === 'artifact') {
        resolved = resolveNavigationTarget(address.documentPath, lookup);
      } else {
        let movedOpenPage: { documentPath: string; path: DocumentPath } | undefined;
        if (address.kind === 'doc') {
          const { path } = address;
          const opened = openedDocAddressRef.current;
          if (
            !deliberate &&
            opened?.path === path &&
            documentIndex.listedPath(path) === undefined
          ) {
            const shown = shownPageListing(opened.documentPath, pageMeta);
            if (
              !savedListing &&
              shown.kind === 'listed' &&
              shown.documentPath !== opened.documentPath
            ) {
              const destination = documentIndex.listedPath(shown.documentPath);
              if (destination === undefined || pageLabelOf(destination) !== pageLabelOf(path)) {
                clearUnresolvedPageAddress();
                mark('ok/nav/hash-change', {
                  documentPath: opened.documentPath,
                  kind: 'retained-open-page',
                });
                return;
              }
              movedOpenPage = { documentPath: shown.documentPath, path: destination };
            }
          }
          const sessionFilePath =
            brainCapabilities().textDocuments === 'catalog'
              ? storedFilePathOfSession(path)
              : undefined;
          const storedFilePath =
            sessionFilePath ??
            storedFilePreviewForAddress(path, {
              index: documentIndex,
              pages,
              assetPaths,
              filePaths,
            });
          if (storedFilePath !== undefined) {
            mark('ok/nav/hash-change', { documentPath: path, kind: 'stored-file' });
            rewriteRoute(hashFromAssetPath(storedFilePath));
            return;
          }
          if (documentIndex.listedPath(path) === undefined && presentedPendingBrain() !== null) {
            const refusal = pendingAddressRefusal(path, pages);
            if (refusal !== null) {
              toast.show({
                title: refusal.noticeTitle ?? refusal.title,
                tone: 'error',
                id: toastId(`pending-address-refused:${path}`),
              });
              showAddressNotFound(path);
              return;
            }
          }
        }
        if (
          holdsAddressOfFollowedRename(route) ||
          (address.kind === 'doc' &&
            address.path === getRenameFocusTarget() &&
            documentIndex.listedPath(address.path) === undefined)
        ) {
          mark('ok/nav/hash-change', {
            documentPath: addressName,
            kind: 'deferred-following-rename',
          });
          return;
        }
        if (address.kind === 'doc' && movedOpenPage !== undefined) {
          mark('ok/nav/hash-change', {
            documentPath: movedOpenPage.documentPath,
            kind: 'moved-file',
          });
          rewriteRoute(hashFromDocPath(movedOpenPage.path, address.anchor));
          return;
        }
        const textDocument =
          address.kind === 'doc'
            ? textDocumentListedAsFileAtAddress(address.path, {
                index: documentIndex,
                pages,
                assetPaths,
                filePaths,
              })
            : undefined;
        const listedAddress: PageAddress =
          textDocument === undefined
            ? resolvePageAddress(
                address,
                { index: documentIndex, ...lookup },
                { canCreate: canEdit, listingAuthoritative },
              )
            : {
                kind: 'open',
                target: { kind: 'doc', target: textDocument, documentPath: textDocument },
              };
        const pageAddress: PageAddress =
          listedAddress.kind === 'not-found' && awaitingCreate !== undefined
            ? {
                kind: 'open',
                target: { kind: 'doc', target: awaitingCreate, documentPath: awaitingCreate },
              }
            : listedAddress;
        if (pageAddress.kind === 'awaiting-listing') {
          mark('ok/nav/hash-change', { documentPath: addressName, kind: 'deferred-listing' });
          markPageAddressAwaitingListing(route);
          return;
        }
        if (pageAddress.kind === 'not-found') {
          showAddressNotFound(addressName);
          return;
        }
        replaceHashWithCanonicalDocRoute();
        if (sidebarDeliberate) deliberateRouteUrlRef.current = window.location.href;
        openedDocAddressRef.current =
          address.kind === 'doc' && pageAddress.kind === 'open' && pageAddress.target.kind === 'doc'
            ? { documentPath: pageAddress.target.documentPath, path: address.path }
            : null;
        resolved =
          pageAddress.kind === 'create'
            ? { kind: 'missing', target: pageAddress.path }
            : pageAddress.target;
      }
      const documentPath = documentPathForNavigationTarget(resolved) ?? addressName;
      const target = withLargeFileOpenGuard(resolved, pageMeta);
      mark('ok/nav/hash-change', { documentPath, kind: target.kind });
      openHashTarget(target);
    }
    window.addEventListener('popstate', onPopState);
    const unsubscribeRoute = subscribeRoute(onRouteChange);
    const unsubscribeHashWrites = subscribeHashWrites(forgetTraversalOnceAddressLeavesIt);
    return () => {
      window.removeEventListener('popstate', onPopState);
      unsubscribeRoute();
      unsubscribeHashWrites();
    };
  }, [
    activeNewTabId,
    assetClasses,
    assetPaths,
    canEdit,
    clearTarget,
    filePaths,
    folderPaths,
    listingAuthoritative,
    loading,
    mountedBrainPath,
    openTargetTransition,
    openTabs,
    documentIndex,
    pageMeta,
    pages,
    pagesBySlug,
    pagesByBasename,
    previewTabsEnabled,
    savedListing,
    tabSessionLoaded,
  ]);

  useEffect(() => {
    if (pageListError) {
      settleInitialSelection();
      return;
    }
    if (!cloudBrain || loading || !tabSessionLoaded || landingCheckedRef.current) {
      return;
    }
    landingCheckedRef.current = true;
    settleInitialSelection();
    if (
      currentRoute() !== '' ||
      activeTabId !== null ||
      activeNewTabId !== null ||
      activeTarget !== null
    ) {
      return;
    }
    const documentPath = rootLandingPath(pages);
    if (documentPath === null) return;
    const landingHash = hashFromDocOrArtifactName(documentPath);
    const target = withLargeFileOpenGuard(
      { kind: 'doc', target: documentPath, documentPath },
      pageMeta,
    );
    recordAutomaticDocumentSelection(() => replaceHashWithoutNavigation(landingHash, 'permanent'));
    openTargetTransition(target, {
      disposition: 'permanent',
      consumeActiveNewTab: true,
      sidebarActivation: 'automatic',
    });
  }, [
    activeNewTabId,
    activeTabId,
    activeTarget,
    loading,
    openTargetTransition,
    pageMeta,
    pageListError,
    pages,
    cloudBrain,
    tabSessionLoaded,
  ]);

  return null;
}

export function UploadRequestTrigger() {
  const hash = useCurrentRoute();
  const [closed, setClosed] = useState<string | null>(null);
  if (closed !== null && closed !== hash) setClosed(null);

  if (!isUploadRequestPageHash(hash) || closed === hash) return null;

  function handleClose() {
    if (isUploadRequestPageHash(currentRoute())) clearHashWithoutNavigation();
    setClosed(hash);
  }

  return (
    <Suspense fallback={null}>
      <UploadRequestDialog
        key={hash}
        page={parseUploadRequestPageHash(hash)}
        onClose={handleClose}
      />
    </Suspense>
  );
}

function MenuActionShortcutHandler() {
  useEffect(() => installMenuActionShortcuts(window), []);
  return null;
}

function ActiveTargetBridgePush() {
  const { activeTarget } = useDocumentContext();
  const { documentIndex } = usePageList();
  const bridge = typeof window !== 'undefined' ? (window.okDesktop ?? null) : null;
  const snapshot = activeTargetSnapshot(activeTarget, documentIndex);
  const notifiedRef = useRef<OkEditorActiveTargetSnapshot | null>(null);

  useEffect(() => {
    const notify = bridge?.editor?.notifyActiveTargetChanged;
    if (typeof notify !== 'function') return;
    if (notifiedRef.current !== null && sameActiveTargetSnapshot(notifiedRef.current, snapshot))
      return;
    notifiedRef.current = snapshot;
    notify(snapshot);
  }, [bridge, snapshot]);

  return null;
}

function NoteWindowSyncedRevealHandler() {
  const { activeTarget } = useDocumentContext();
  const offersSyncedReveal = useSyncedFolderActive();
  const revealActiveTarget = useEffectEvent(() => {
    if (!offersSyncedReveal) return;
    void revealSyncedItem(resolveActiveTargetSyncedItem(activeTarget));
  });

  useEffect(
    () =>
      subscribeLocalMenuAction(['reveal-in-finder'], () => {
        revealActiveTarget();
      }),
    [],
  );

  return null;
}

function ServerCapabilitiesBridgePush() {
  const storeOwnsDocIdentity = useStoreOwnsDocIdentity();
  const fileOps = useFileOpsCapabilities();
  const { canEdit } = useDocumentAccess();
  const bridge = typeof window !== 'undefined' ? (window.okDesktop ?? null) : null;

  useEffect(() => {
    const notify = bridge?.editor?.notifyServerCapabilitiesChanged;
    if (typeof notify !== 'function') return;
    notify({ storeOwnsDocIdentity, fileOps, canEdit });
  }, [bridge, storeOwnsDocIdentity, fileOps, canEdit]);

  return null;
}

function HomeAskArrivalHandler() {
  const { openNewTab } = useDocumentContext();
  const { loading: pagesLoading } = usePageList();
  const consumedRef = useRef(false);
  const threadClient = useAgentThreadClient();

  useEffect(() => {
    if (currentRoute() !== ASK_HASH) return;
    const ask = peekHomeAsk(window.location.pathname);
    const agent = ask === null || ask.files.length !== ask.fileCount ? null : homeAskAgent(ask);
    if (agent !== null) prepareChatLaunch(agent, threadClient);
  }, [threadClient]);

  useEffect(() => {
    if (consumedRef.current || currentRoute() !== ASK_HASH || pagesLoading) return;
    consumedRef.current = true;
    dropDialogRoute();
    if (peekHomeAsk(window.location.pathname) === null) return;
    queueHomeArrival();
    openNewTab();
  }, [pagesLoading, openNewTab]);

  return null;
}

function documentPathDir(documentPath: string): string {
  const slash = documentPath.lastIndexOf('/');
  return slash < 0 ? '' : documentPath.slice(0, slash);
}

function NewItemShortcutHandler() {
  const { activeTarget, panes, focusPane, providerPool, remapTabIds } = useDocumentContext();
  const { pages, addPage, loading: pagesLoading } = usePageList();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogName, setDialogName] = useState<string | undefined>();
  const initialDir = createDirForNavigationTarget(activeTarget);
  const createInFlightRef = useRef(false);
  const newDocIntentConsumedRef = useRef(false);
  const pagesRef = useRef(pages);
  useEffect(() => {
    pagesRef.current = pages;
  }, [pages]);

  const createAfterAnswer = (
    dir: string,
    pane: EditorPaneState | undefined,
    fileName: string | undefined,
  ) => {
    if (createInFlightRef.current) return;
    createInFlightRef.current = true;
    const treePath = nextFreePagePath(dir, pages, fileName);
    const triedName = fileName === undefined ? undefined : treePath.slice(dir ? dir.length + 1 : 0);
    const row = holdPendingTreeCreate('file', treePath);
    const createStartedInScopeGeneration = getBrainScopeGeneration();
    void createPageRequest({ path: treePath })
      .then((result) => {
        if (!result.ok && result.error.kind === 'http') row.release();
        else void releaseAfterFolderReread(row, treePath);
        if (!result.ok) {
          showCreatePageError(result.error);
          if (
            result.error.kind !== 'unconfirmed' &&
            !(
              result.error.kind === 'http' &&
              (result.error.brainOpenFailed === true || result.error.outOfStorage === true)
            )
          ) {
            setDialogName(triedName);
            setDialogOpen(true);
          }
          return;
        }
        if (pane !== undefined && getBrainScopeGeneration() === createStartedInScopeGeneration)
          focusPane(pane.id);
        nameArrivalPage(getBrainScope().brainPath, result.path);
        openCreatedPage(result.path, addPage, createStartedInScopeGeneration);
      })
      .catch((err: unknown) => {
        row.release();
        console.warn('[NewItemShortcutHandler] create tail failed:', err);
        setDialogName(triedName);
        setDialogOpen(true);
      })
      .finally(() => {
        createInFlightRef.current = false;
      });
  };

  const takenNames = (pool: ProviderPool, tried: ReadonlySet<string> = new Set()) =>
    new Set([
      ...pagesRef.current,
      ...pool.openPaths(),
      ...pool.documentPathsAwaitingCreate(),
      ...tried,
    ]);

  const driveHeldCreate = (
    documentPath: DocumentPath,
    pool: ProviderPool,
    createKey: NewPageCreateKey,
    fileName?: string,
  ) => {
    const brainPath = getBrainScope().brainPath;
    const dir = documentPathDir(documentPath);
    const holdRow = (name: string) => holdPendingTreeCreate('file', name, { awaitingCreate: true });
    let row = holdRow(documentPath);
    const moveHeldPage = (
      fromDocumentPath: DocumentPath,
      toDocumentPath: DocumentPath,
    ): boolean => {
      const moved = pool.moveAwaitingCreate(fromDocumentPath, toDocumentPath, (fromShown) => {
        moveArrivalEditorFocus(brainPath, fromDocumentPath, toDocumentPath, fromShown);
        notePageCreatedHere(toDocumentPath);
        remapTabIds(
          (tabId) => (tabId === docTabId(fromDocumentPath) ? docTabId(toDocumentPath) : tabId),
          {
            routeWrite: 'replace-or-keep',
          },
        );
      });
      if (!moved) return false;
      notePageCreateSettled(fromDocumentPath);
      row.moveTo(toDocumentPath);
      return true;
    };
    const poolDisposed = new AbortController();
    pool.addDisposeListener(() => {
      poolDisposed.abort();
      row.release();
    });
    const refuseHeld: NewPageCreateHost['refused'] = (refusedPath, error, retry) => {
      console.warn('[NewItemShortcutHandler] could not confirm a new page', {
        documentPath: refusedPath,
        status: error.kind === 'http' ? error.status : null,
        title: error.kind === 'http' ? (error.title ?? null) : null,
      });
      row.release();
      if (retry === undefined) {
        pool.noteCreateRefused(refusedPath, {
          committed: error.kind === 'unconfirmed' && error.committed === true,
        });
        showCreatePageError(error);
        return;
      }
      if (error.kind === 'http' && (error.brainOpenFailed === true || error.outOfStorage === true))
        showCreatePageError(error);
      if (pool.noteCreateRefused(refusedPath) === 'abandoned') return;
      notePageCreateRefused(
        refusedPath,
        () => {
          if (!pool.beginCreateRetry(refusedPath)) return Promise.resolve(false);
          row = holdRow(refusedPath);
          return retry();
        },
        createPageErrorMessage(error),
        'window',
      );
    };
    const requestScope = takeBrainRequestScope();
    const signal = AbortSignal.any([requestScope.signal, poolDisposed.signal]);
    const host: NewPageCreateHost = {
      signal,
      send: async (name, key, recovering) => {
        await pool.noteCreateKey(name, key);
        if (signal.aborted) return { ok: false, error: { kind: 'network', notSent: true } };
        return createPageRequest({ path: name }, requestScope, {
          callerManagedKey: key,
          recovering,
          signal: AbortSignal.timeout(NEW_PAGE_CREATE_ATTEMPT_MS),
        });
      },
      freeName: (tried) => nextFreePagePath(dir, takenNames(pool, tried), fileName),
      rename: moveHeldPage,
      created: (sentPath, createdPath, documentId) => {
        if (createdPath !== sentPath && !moveHeldPage(sentPath, createdPath)) return false;
        notePageCreateSettled(createdPath);
        pool.releaseCreated(createdPath, documentId);
        registerCreatedPage(createdPath, addPage);
        void releaseAfterFolderReread(row, createdPath);
        return true;
      },
      refused: refuseHeld,
      waitToResend: waitToResendCreate,
    };
    void createNewPage(documentPath, host, createKey).catch((err: unknown) =>
      console.warn('[NewItemShortcutHandler] create failed:', err),
    );
  };

  const openBeforeCreate = (dir: string, pool: ProviderPool, fileName: string | undefined) => {
    const brainPath = getBrainScope().brainPath;
    const documentPath = nextFreePagePath(dir, takenNames(pool), fileName);
    if (!pool.holdUntilCreated(documentPath)) return;
    const generation = getBrainScopeGeneration();
    notePageCreatedHere(documentPath);
    requestArrivalEditorFocus(brainPath, documentPath);
    if (!writeCreatedPageHash(documentPath, generation)) {
      pool.releaseCreated(documentPath);
      return;
    }
    driveHeldCreate(documentPath, pool, { kind: 'new' }, fileName);
  };

  const resumeHeldCreate = useEffectEvent(
    (documentPath: DocumentPath, pool: ProviderPool, createKey: NewPageCreateKey) => {
      notePageCreatedHere(documentPath);
      driveHeldCreate(documentPath, pool, createKey);
    },
  );

  const freeNameBeside = useEffectEvent((documentPath: string, pool: ProviderPool) =>
    nextUntitledPagePath(documentPathDir(documentPath), takenNames(pool, new Set([documentPath]))),
  );

  useEffect(() => {
    if (!providerPool || presentedPendingBrain() !== null) return;
    return providerPool.resumeHeldPages({
      freeName: (documentPath) => freeNameBeside(documentPath, providerPool),
      keyStillRemembered: (keyFirstSentAt) => createKeyStillRemembered(keyFirstSentAt),
      resumed: ({ documentPath, createKey }) =>
        resumeHeldCreate(documentPath, providerPool, createKey),
    });
  }, [providerPool]);

  const createUntitledOrPrompt = useEffectEvent((paneId?: string, fileName?: string) => {
    const pane = paneId === undefined ? undefined : panes.find((each) => each.id === paneId);
    if (pane !== undefined) focusPane(pane.id);
    const dir = pane === undefined ? initialDir : createDirForNavigationTarget(pane.activeTarget);
    if (
      !providerPool ||
      presentedPendingBrain() !== null ||
      !brainOpenAllowsEditing() ||
      storageLimitRefusing('createDocuments') !== null
    )
      createAfterAnswer(dir, pane, fileName);
    else openBeforeCreate(dir, providerPool, fileName);
  });

  useEffect(() => {
    if (newDocIntentConsumedRef.current || currentRoute() !== NEW_DOC_HASH) return;
    if (pagesLoading) return;
    newDocIntentConsumedRef.current = true;
    dropDialogRoute();
    const intent = takeNewDocumentIntent(window.location.pathname);
    if (intent !== null) createUntitledOrPrompt(undefined, intent.fileName);
  }, [pagesLoading]);

  useEffect(
    () => subscribeToCreateUntitledFile((request) => createUntitledOrPrompt(request.paneId)),
    [],
  );

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const target = e.target as { tagName?: string; isContentEditable?: boolean } | null;
      if (
        !isNewItemShortcut({
          target,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
          key: e.key,
          code: e.code,
        })
      ) {
        return;
      }
      if (isOverlayLayerOpen()) return;
      e.preventDefault();
      createUntitledOrPrompt();
    }

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <NewItemDialog
      open={dialogOpen}
      onOpenChange={setDialogOpen}
      kind="file"
      initialDir={initialDir}
      suggestedName={dialogName}
    />
  );
}

const APP_CONNECTING = <AppConnecting />;

function EditorSessionHost({
  children,
  connecting = APP_CONNECTING,
}: {
  children: ReactNode;
  connecting?: ReactNode;
}) {
  const { collabUrl, collaborationSession } = useDocumentContext();
  const fileAccess = useFileAccess();
  const localFolder = useHasLocalFs();
  useServerKeepalive(localFolder ? collabUrl : null);
  if (fileAccess !== null)
    return <ExternalHandoffGateProvider>{children}</ExternalHandoffGateProvider>;
  if (collabUrl === null || collaborationSession === null) return connecting;
  return (
    <>
      <EditorLifecycleFlush />
      {localFolder && <BackgroundThrottleReporter />}
      {localFolder ? <StaleTabReloadPrompt /> : <OpenBrainSavedWorkSource />}
      <ExternalHandoffGateProvider>{children}</ExternalHandoffGateProvider>
    </>
  );
}

function PreviewTabsSettingsBridge({ children }: { children: ReactNode }) {
  const previewTabsEnabled = useSettingValue('editor.previewTabs');
  const { promoteAllPreviewTabs } = useDocumentContext();

  useEffect(() => {
    if (!previewTabsEnabled) promoteAllPreviewTabs();
  }, [previewTabsEnabled, promoteAllPreviewTabs]);

  return children;
}

export function App() {
  return (
    <BrainProviders>
      <TodaySettingsHost>
        <AppBody />
        <NoteWindowMainActionReceiver editorShown />
      </TodaySettingsHost>
    </BrainProviders>
  );
}

export function BrainProviders({
  children,
  connecting,
  file,
}: {
  children: ReactNode;
  connecting?: ReactNode;
  file?: FileAccess & ReadOnlyDocument;
}) {
  return (
    <FileAccessContext value={file ?? null}>
      <ProfilerBoundary name="app">
        <DocumentProvider readOnlyDocument={file}>
          <EditorSessionHost connecting={connecting}>
            <ConflictsProvider enabled={file === undefined}>
              <OfflineStatusProvider>
                <DocNoticesProvider enabled={file === undefined}>
                  <PreviewTabsSettingsBridge>
                    <SingleFileModeProvider>
                      {file === undefined && !isNoteWindow() && <SystemDocSubscriber />}
                      {children}
                    </SingleFileModeProvider>
                  </PreviewTabsSettingsBridge>
                </DocNoticesProvider>
              </OfflineStatusProvider>
            </ConflictsProvider>
          </EditorSessionHost>
        </DocumentProvider>
      </ProfilerBoundary>
    </FileAccessContext>
  );
}

export function AppBody() {
  useReportEditorMenuPresence();
  const fileAccess = useFileAccess();
  const brainAccess = fileAccess === null;
  const [initialSelectionPending, setInitialSelectionPending] = useState(
    () => brainAccess && getControlPlane().kind === 'cloud',
  );
  const { canEdit } = useDocumentAccess();
  const brainEdit = brainAccess && canEdit;
  const workspacePaletteMode = useWorkspacePaletteMode();
  const desktopBridge = typeof window !== 'undefined' ? (window.okDesktop ?? null) : null;
  const isElectronHost = typeof window !== 'undefined' && window.okDesktop != null;
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const singleFile = useSingleFileMode();
  const noteWindow = isNoteWindow();

  const showAppHeader = !noteWindow;
  const inShell = use(AppHeaderHostContext) !== null;
  const fillsCloudFrame = inShell && !isElectronHost;
  const outerBannerArea = useInsideHeaderBannerArea();
  const appShellStyle = (
    showAppHeader ? { '--ok-app-header-height': APP_HEADER_HEIGHT } : {}
  ) as CSSProperties;

  const paletteMode = brainAccess && !noteWindow ? workspacePaletteMode : 'unavailable';
  const [filesPaletteActivated, setFilesPaletteActivated] = useState(false);
  const canActivateFilesPalette = paletteMode === 'pending' || paletteMode === 'files';
  const mountCommandPalette =
    paletteMode !== 'unavailable' && (paletteMode !== 'files' || filesPaletteActivated);
  const commandPaletteOpenRef = useRef(false);
  function changeCommandPaletteOpen(next: boolean): void {
    if (next && paletteMode === 'unavailable') return;
    if (next && canActivateFilesPalette) setFilesPaletteActivated(true);
    if (next && !commandPaletteOpenRef.current) announceSearchOpen('command-palette');
    commandPaletteOpenRef.current = next;
    setCommandPaletteOpen(next);
  }
  const openCommandPaletteFromShortcut = useEffectEvent(() => changeCommandPaletteOpen(true));

  useLayoutEffect(() => {
    if (!canActivateFilesPalette) setFilesPaletteActivated(false);
    if (mountCommandPalette) return;
    commandPaletteOpenRef.current = false;
    setCommandPaletteOpen(false);
  }, [mountCommandPalette, canActivateFilesPalette]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!matchesKeyboardShortcut(event, 'command-palette') || isOverlayLayerOpen()) return;
      event.preventDefault();
      openCommandPaletteFromShortcut();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div data-app-shell="" className="contents" style={appShellStyle}>
      <PageListProvider enabled={brainAccess}>
        {brainAccess && <LinkValidationVisibility />}
        {brainAccess && (
          <NavigationHandler onInitialSelectionSettled={() => setInitialSelectionPending(false)} />
        )}
        <ActiveTargetBridgePush />
        {noteWindow && <NoteWindowSyncedRevealHandler />}
        <ServerCapabilitiesBridgePush />
        {brainEdit && <NewItemShortcutHandler />}
        <HiddenFilesMenuState hasTree={brainAccess && showAppHeader && !singleFile} />
        {brainEdit && <HomeAskArrivalHandler />}
        {brainAccess && <MenuActionShortcutHandler />}
        {(brainAccess || singleFile || noteWindow) && <SettingsShortcutHandler />}
        {brainEdit && brainCapabilities().cloudAssetUploads ? <UploadRequestTrigger /> : null}
        {mountCommandPalette && (
          <LazyOverlay open={commandPaletteOpen} onDismiss={() => changeCommandPaletteOpen(false)}>
            <CommandPalette
              bridge={desktopBridge}
              open={commandPaletteOpen}
              onOpenChange={changeCommandPaletteOpen}
            />
          </LazyOverlay>
        )}
        {isElectronHost && !showAppHeader && (
          <div
            aria-hidden="true"
            data-testid="editor-window-chrome-drag-strip"
            data-electron-drag=""
            className="pointer-events-none fixed inset-x-0 top-0 z-50 h-2 [-webkit-app-region:drag]"
          />
        )}
        <DesktopTerminalLaunchProvider bridge={desktopBridge}>
          {brainAccess && !noteWindow && <FileTargetMenuActionHandler />}
          {brainAccess && !noteWindow && <AgentFollowHost />}
          {showAppHeader && (
            <AppHeader
              onOpenSearch={() => changeCommandPaletteOpen(true)}
              onSearchIntent={preloadCommandPalette}
            />
          )}
          {brainAccess ? (
            <>
              {showAppHeader ? null : <ConnectingBanner />}
              <CloudVersionDriftBanner />
              <BrainCapacityBanner />
              <FolderSyncImportNotice />
              <LegacyConflictNotice />
              <RebuiltBrainNotice />
              <SetAsideBrainNotice />
              <EarlierBrainsNotice />
              <SetupWritingNotice />
              <WorkspaceStorageBanner />
              <WorkspaceAccessBanner />
              <ServerRestartOfferBanner />
              {outerBannerArea ? null : <StaleTabReloadBanner />}
            </>
          ) : null}
          <FileSidebarProvider className="h-[calc(100vh-var(--ok-app-header-height,0px))] min-h-[calc(100svh-var(--ok-app-header-height,0px))]">
            <FileListHostProvider
              enabled={brainAccess && showAppHeader && !singleFile}
              fileList={<FileSidebar />}
            >
              <div
                data-app-main=""
                className={cn(
                  'relative flex w-full flex-1 flex-col',
                  showAppHeader
                    ? 'pb-2 max-sm:pointer-coarse:p-0'
                    : 'h-screen overflow-hidden bg-background',
                  showAppHeader && !inShell && 'ps-2 pe-2',
                  showAppHeader &&
                    !fillsCloudFrame &&
                    'h-[calc(100vh-var(--ok-app-header-height,0px))]',
                )}
              >
                <PublishSiteProvider>
                  <InitialDocumentSelectionPendingContext value={initialSelectionPending}>
                    <EditorPane />
                  </InitialDocumentSelectionPendingContext>
                </PublishSiteProvider>
              </div>
            </FileListHostProvider>
          </FileSidebarProvider>
        </DesktopTerminalLaunchProvider>
      </PageListProvider>
    </div>
  );
}
