import type { HocuspocusProvider } from '@hocuspocus/provider';
import { COLLABORATION_CLOSE_REASON } from '@inkeep/openknowledge-core/cloud-request-headers';
import { parseDocRoute } from '@inkeep/openknowledge-core/doc-route';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { RenamedDocMapping } from '@inkeep/openknowledge-core/schemas/api';
import { t } from '@lingui/core/macro';
import {
  createContext,
  type ReactNode,
  use,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  guardCommentDraftNavigation,
  guardCommentDraftNavigationResult,
  hasCommentDraftFlushers,
  installCommentDraftUnloadHandler,
} from '@/comments/comment-draft-lifecycle';
import type { PrincipalState } from '@/comments/machines/principal-machine';
import type {
  DocNavigationTarget,
  DocumentView,
  ResolvedNavigationTarget,
} from '@/components/navigation-targets';
import {
  assetNavigationTarget,
  docNameForNavigationTarget,
  docNavigationTarget,
  documentViewOfTarget,
  machineSkillOpen,
  skillFileNavigationTarget,
} from '@/components/navigation-targets';
import { newPageNameAt } from '@/components/page-address';
import { consumePrewarmClick } from '@/components/prewarm-correlation';
import { readCloudConflict, subscribeCloudConflicts } from '@/hooks/use-conflicts';
import { currentRoute, settingsAddressShown } from '@/lib/app-route';
import { currentSettledAssetRows } from '@/lib/arriving-asset-links';
import { currentAssetUploadPaths } from '@/lib/asset-upload-status';
import { watchBrainCollaborationRefusals } from '@/lib/brain-admission';
import {
  brainCapabilities,
  getBrowserBrainId,
  getBrowserBrainPrincipal,
  getCloudBrain,
  useCollaborationBrainId,
} from '@/lib/brain-capabilities';
import type { StoredItem } from '@/lib/browser-storage/web-storage';
import { bindCollaborationIdentity } from '@/lib/collaboration-identity';
import { getCollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import { CollaborationSessionContext } from '@/lib/collaboration-session-context';
import { clients } from '@/lib/data/clients/installed-clients';
import { carrySourceLatches, publishOpenDocNames } from '@/lib/deck-source-latches';
import { emitDiagnosticBreadcrumb } from '@/lib/diagnostic-breadcrumb';
import {
  assetPathFromHash,
  docNameFromHash,
  docPathFromHash,
  hashFromAssetPath,
  hashFromDocPath,
  hashFromFolderPath,
  hashFromListedDoc,
  hashFromSkillFile,
  hashFromSkillPreview,
  hashFromStudioDocName,
  isSameHash,
  navigateToHash,
  pageNameFromHash,
  pathOfPageToCreate,
  readManagedHashHistoryEntry,
  replaceHashWithoutNavigation,
  skillFileFromHash,
  skillPreviewFromHash,
} from '@/lib/doc-hash';
import { emitDocumentsChanged, isSkillRelocating } from '@/lib/documents-events';
import { deepActiveElement } from '@/lib/focus-return';
import {
  awaitsListedAddressOf,
  beginFollowingRename,
  endFollowingRename,
  FOLLOWED_RENAME_TOAST_ID,
  followedRenameNotice,
  forgetAwaitedListedAddress,
  writeAddressOnceListed,
} from '@/lib/followed-rename-address';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { parseBrainSkillContentDocName } from '@/lib/managed-artifact-doc-name';
import { markNoteWindowDocDeleted } from '@/lib/note-window-deleted-store';
import { isNoteWindow } from '@/lib/note-window-mode';
import { followPagesMadeDuringSetup } from '@/lib/pending-brain-pages';
import { mark } from '@/lib/perf';
import type { PrincipalIdentity } from '@/lib/principal-identity';
import { revealEditor, revealEditorBeforeActing } from '@/lib/reveal-editor';
import { refreshServerInfo, startServerInfoRefresh } from '@/lib/server-info-refresh';
import type { SkillMarkdownPathResolution } from '@/lib/skills-api';
import { resolveSkillMarkdownPath } from '@/lib/skills-api';
import { brainStorageScope } from '@/lib/storage-scope';
import { publishStudioDocNames } from '@/lib/studio-doc-views';
import { showTabSessionRestoreRecoveryNotice } from '@/lib/tab-session-restore-recovery-notice';
import {
  resetTabSessionRestoreSuppression,
  shouldSuppressTabSessionRestore,
} from '@/lib/tab-session-restore-suppression';
import { toast, toastId } from '@/lib/toast';
import { type CollabUrlError, useCollabUrl } from '@/lib/use-collab-url';
import { editorMenuWithheld } from '@/lib/view-menu-state-store';
import { noteWorkspaceHashWrite } from '@/lib/workspace-hash-writes';
import { getEditorForDoc } from './active-editor';
import { createBrainProviderPool } from './brain-provider-pool';
import {
  type ClientRemovalReconciler,
  createClientRemovalReconciler,
  type LocalRemovalReconciliation,
  type LocalRenameReconciliation,
  type RenamedTabRouteWrite,
} from './client-removal-reconciliation';
import { createConflictHeldRemoval, reconnectHeldDocument } from './conflict-held-removal';
import type { DocumentIndex } from './document-index';
import { captureRenameSnapshots, subscribePoolEviction } from './editor-cache';
import {
  type EditorPaneId,
  type EditorPaneState,
  type EditorWorkspaceState,
  type ExistingTabOpenBehavior,
  findPaneOwningTab,
  flattenWorkspacePinnedTabs,
  flattenWorkspaceTabs,
  focusEditorPane,
  focusedPane,
  hydrateEditorWorkspace,
  normalizeEditorWorkspace,
  type PaneSide,
  type PersistedEditorWorkspace,
  preserveLivePreviewTabs,
  projectVisibleEditorWorkspace,
  type RecentlyClosedEditorTab,
  recordRecentlyClosedTab,
  type TabOpenDisposition,
  tabBucketIndexForVisibleInsertion,
  transitionEditorWorkspace,
  updateEditorPane,
} from './editor-panes';
import {
  addressedSession,
  addressedWorkspace,
  assetTabId,
  createEditorTabSessionState,
  docNameForTabId,
  docTabId,
  editorTabSessionItem,
  filterClosableTabIds,
  folderTabId,
  type KeyedWorkspace,
  keyWorkspace,
  type OpenedDocumentKind,
  openedDocumentKind,
  parseEditorTabId,
  parseEditorTabSessionState,
  readEditorTabSession,
  reconcileTabWithKnownTargets,
  reconcileVisibleTabOrder,
  remapOpenTabs,
  remapVisibleTabsForRename,
  shouldPersistTabSession,
  skillFileTabId,
  skillPreviewTabId,
  staleLocalSkillPreviewTwins,
  type TabItems,
  type TabSessionRestoreOutcome,
  tabIdForNavigationTarget,
  tabItemKey,
  textDocumentsTakenByPages,
  writeEditorTabSession,
} from './editor-tabs';
import { currentCloudUploadOwnedPaths } from './image-upload/cloud-upload-queue';
import { recordAutomaticDocumentSelection } from './initial-document-selection';
import { startBrainOfflinePrefetch } from './offline-prefetch';
import {
  currentDocumentIndex,
  requestPageListRefresh,
  subscribeDocumentIndex,
} from './page-list-cache';
import { takePagesCreatedHere } from './pages-created-here';
import { subscribePreviewTabPromotion } from './preview-tab-promotion';
import { usePrincipalReadiness } from './principal-reader';
import { ProviderPool, type ServerRestartRecoveryState, type SyncState } from './provider-pool';
import type { ReadOnlyDocument } from './read-only-document';
import {
  beginDomOwnedRenameFocus,
  cancelRenameFocusIntent,
  clearRenameFocusIdentity,
  isExplicitRenameOf,
} from './rename-focus-intent';
import {
  __rejectSyncPromise,
  __test_armPendingRejection,
  type CollaborationError,
  syncPromise,
} from './sync-promise';
import { tabSessionId } from './tab-identity';
import { remapTabOpeners, type TabOpener, trackTabOpeners } from './tab-openers';

export interface PoolEntrySnapshot {
  collaborationError?: CollaborationError;
  docName: string;
  provider: HocuspocusProvider;
  lastAccessedAt: number;
  poolEventId: string;
}

interface DocumentContextValue {
  readOnlyDocument: ReadOnlyDocument | undefined;
  collaborationSession: CollaborationSession | null;
  providerPool: ProviderPool | null;
  principal: PrincipalIdentity | null;
  principalState: PrincipalState;
  retryPrincipal: () => void;
  activeTarget: ResolvedNavigationTarget | null;
  activeTabId: string | null;
  isAutomaticSidebarActivation: boolean;
  activeDocName: string | null;
  activeProvider: HocuspocusProvider | null;
  workspace: EditorWorkspaceState;
  panes: ReadonlyArray<EditorPaneState>;
  focusedPaneId: EditorPaneId;
  fileTreeOpenFocus: FileTreeOpenFocus | null;
  focusPane: (paneId: EditorPaneId) => void;
  activateTabInPane: (paneId: EditorPaneId, tabId: string) => void;
  activateNewTabInPane: (paneId: EditorPaneId, tabId: string) => void;
  openNewTabInPane: (paneId: EditorPaneId) => void;
  closeTabInPane: (paneId: EditorPaneId, tabId: string) => void;
  closeTabsInPane: (
    paneId: EditorPaneId,
    tabIds: readonly string[],
    options?: CloseTabsOptions,
  ) => void;
  closeNewTabInPane: (paneId: EditorPaneId, tabId: string) => void;
  pinTabInPane: (paneId: EditorPaneId, tabId: string) => void;
  unpinTabInPane: (paneId: EditorPaneId, tabId: string) => void;
  reorderTabsInPane: (
    paneId: EditorPaneId,
    newOrder: readonly string[],
    draggedTabId: string,
  ) => void;
  moveTabToPane: (tabId: string, targetPaneId: EditorPaneId, targetIndex: number) => void;
  splitTab: (
    tabId: string,
    targetPaneId: EditorPaneId,
    side: PaneSide,
  ) => EditorPaneId | null | Promise<EditorPaneId | null>;
  moveTabToNewPane: (
    tabId: string,
    side: PaneSide,
  ) => EditorPaneId | null | Promise<EditorPaneId | null>;
  resizePanes: (sizesByPane: ReadonlyMap<EditorPaneId, number>) => void;
  openTabs: ReadonlyArray<string>;
  tabMountKeys?: ReadonlyMap<string, string>;
  pinnedTabIds: ReadonlyArray<string>;
  visibleTabIdsByPane: ReadonlyMap<EditorPaneId, ReadonlyArray<string>>;
  previewTabIdsByPane: ReadonlyMap<EditorPaneId, string | null>;
  visibleTabIds: ReadonlyArray<string>;
  tabSessionLoaded: boolean;
  syncState: SyncState;
  serverRestartRecovery: ServerRestartRecoveryState;
  poolEntries: ReadonlyArray<PoolEntrySnapshot>;
  openDocument: (docName: string, options?: Pick<OpenTargetOptions, 'disposition'>) => void;
  openDocumentTransition: (docName: string) => void;
  openTarget: (target: ResolvedNavigationTarget, options?: OpenTargetOptions) => void;
  openTargetInPane: (
    paneId: EditorPaneId,
    target: ResolvedNavigationTarget,
    options?: OpenTargetOptions,
  ) => void;
  openTargetTransition: (
    target: ResolvedNavigationTarget,
    options?: OpenTargetTransitionOptions,
  ) => void;
  promoteTabInPane: (paneId: EditorPaneId, tabId: string) => void;
  promoteAllPreviewTabs: () => void;
  clearTarget: (sidebarActivation?: SidebarActivationKind) => void;
  closeDocument: (docName: string) => void;
  closeActiveTabOrWindow: () => boolean;
  closeTab: (tabId: string) => void;
  pinTab: (tabId: string) => void;
  unpinTab: (tabId: string) => void;
  activateTab: (tabId: string) => void;
  reorderTabs: (newOrder: readonly string[], draggedTabId: string) => void;
  newTabIds: ReadonlyArray<string>;
  activeNewTabId: string | null;
  isNewTabActive: boolean;
  openNewTab: () => void;
  openBlobRunner: () => void;
  activateNewTab: (tabId: string) => void;
  closeNewTab: (tabId: string) => void;
  reopenClosedTab: () => void;
  closeTabs: (tabIds: readonly string[], options?: CloseTabsOptions) => void;
  remapTabIds: (remap: (tabId: string) => string | null, options?: RemapTabOptions) => void;
  getCommittedWorkspace: () => EditorWorkspaceState;
  getFocusedRoute: () => string;
  documentViewOf: (docName: string) => DocumentView;
  hasCommittedTab: (tabId: string) => boolean;
  syncOpenTabsWithKnownTargets: (targets: {
    index?: DocumentIndex;
    pages: ReadonlySet<string>;
    folderPaths: ReadonlySet<string>;
    assetPaths: ReadonlySet<string>;
    filePaths?: ReadonlySet<string>;
    pageExtensions?: ReadonlyMap<string, string>;
  }) => void;
  reconcileLocalRename: (input: LocalRenameReconciliation) => Promise<void>;
  reconcileLocalRemoval: (input: LocalRemovalReconciliation) => Promise<void>;
  reconcileLocalDraftRename: (mapping: RenamedDocMapping) => Promise<void>;
  reconcileLocalDraftDiscard: (input: LocalRemovalReconciliation) => Promise<void>;
  recycleDocument: (docName: string) => void | Promise<void>;
  prewarm: (docName: string) => string | null;
  systemProvider: HocuspocusProvider | null;
  setSystemProvider: (provider: HocuspocusProvider | null) => void;
  updateServerInstanceId: (id: string | null) => void;
  observeDiskAck: (docName: string, sv: Uint8Array) => void;
  refreshServerInfo: () => Promise<void>;
  collabUrl: string | null;
  collabTerminal: boolean;
  collabLastError: CollabUrlError | null;
  retryCollab: () => void;
}

export interface OpenTargetOptions {
  itemId?: string;
  deliberate?: boolean;
  disposition?: TabOpenDisposition;
  consumeActiveNewTab?: boolean;
  tabBehavior?: 'append' | 'replace-active';
  fileTreeRow?: HTMLElement;
}

interface FileTreeOpenFocus {
  docName: string;
  paneId: EditorPaneId;
  cancel: () => void;
  finish: () => boolean;
}

function captureFileTreeOpenFocus(
  row: HTMLElement,
  docName: string,
  paneId: EditorPaneId,
): FileTreeOpenFocus | null {
  if (row !== deepActiveElement()) return null;
  const path = row.dataset.itemPath;
  let opener: HTMLElement | null = row;
  const cancel = () => {
    opener?.removeEventListener('blur', cancel);
    opener = null;
  };
  row.addEventListener('blur', cancel, { once: true });
  return {
    docName,
    paneId,
    cancel,
    finish() {
      const heldRow = opener;
      cancel();
      return (
        heldRow !== null && heldRow === deepActiveElement() && heldRow.dataset.itemPath === path
      );
    },
  };
}

type SidebarActivationKind = 'automatic' | 'deliberate';

type OpenTargetTransitionOptions = OpenTargetOptions & {
  preserveActiveTarget?: boolean;
  sidebarActivation?: SidebarActivationKind;
};

interface CloseTabsOptions {
  force?: boolean;
}

type RemappedTabRouteWrite = RenamedTabRouteWrite | 'replace-or-keep';

interface RemapTabOptions {
  openRoute?: string;
  preservePreview?: boolean;
  activateTab?: { paneId: EditorPaneId; tabId: string };
  routeWrite?: RemappedTabRouteWrite;
}

const DocumentContext = createContext<DocumentContextValue | null>(null);

interface Snapshot {
  activeDocName: string | null;
  activeProvider: HocuspocusProvider | null;
  syncState: SyncState;
  serverRestartRecovery: ServerRestartRecoveryState;
  poolEntries: ReadonlyArray<PoolEntrySnapshot>;
}

const EMPTY_SNAPSHOT: Snapshot = {
  activeDocName: null,
  activeProvider: null,
  syncState: 'connecting',
  serverRestartRecovery: { kind: 'idle' },
  poolEntries: [],
};

function tabSessionItem(): StoredItem | undefined {
  if (typeof window === 'undefined') return undefined;
  return editorTabSessionItem(brainStorageScope(), window.okDesktop?.windowKind);
}

const NEW_TAB_PREFIX = 'new-tab:';
const LISTING_TAB_PRUNE_BREADCRUMB = 'ok-tabs-pruned-by-listing';

const BLOB_RUNNER_NEW_TAB_PREFIX = 'new-tab:blob-runner:';

export type NewTabSurface = 'files' | 'blob-runner';

const NEW_TAB_PREFIX_BY_SURFACE: Record<NewTabSurface, string> = {
  files: NEW_TAB_PREFIX,
  'blob-runner': BLOB_RUNNER_NEW_TAB_PREFIX,
};

function newTabSurfaceOf(tabId: string): NewTabSurface {
  if (isBlobRunnerNewTabId(tabId)) return 'blob-runner';
  return 'files';
}
export function isBlobRunnerNewTabId(id: string | null | undefined): boolean {
  return id?.startsWith(BLOB_RUNNER_NEW_TAB_PREFIX) ?? false;
}

const NO_STUDIO_DOCS: ReadonlySet<string> = new Set();

function recordedDocTarget(
  docName: string,
  studioDocNames: ReadonlySet<string>,
): DocNavigationTarget {
  return docNavigationTarget(docName, studioDocNames.has(docName) ? 'studio' : 'plain');
}

function hashFromListedDocTab(
  docName: string,
  studioDocNames: ReadonlySet<string>,
  index: DocumentIndex,
): string | null {
  return recordedDocTarget(docName, studioDocNames).view === 'studio'
    ? hashFromStudioDocName(docName)
    : hashFromListedDoc(index, docName);
}

interface TabAddressing {
  readonly studioDocNames: ReadonlySet<string>;
  readonly index: DocumentIndex;
  readonly notCreatedYet: (docName: string) => boolean;
}

function pageToCreateHash(docName: string): string | null {
  const path = pathOfPageToCreate(docName);
  return path === null ? null : hashFromDocPath(path);
}

function hashFromTabId(tabId: string, addressing: TabAddressing): string | null {
  const tab = parseEditorTabId(tabId);
  switch (tab.kind) {
    case 'doc':
      return (
        hashFromListedDocTab(tab.docName, addressing.studioDocNames, addressing.index) ??
        (addressing.notCreatedYet(tab.docName) ? pageToCreateHash(tab.docName) : null)
      );
    case 'folder':
      return hashFromFolderPath(tab.folderPath);
    case 'asset':
      return hashFromAssetPath(tab.assetPath);
    case 'skill-file':
      return hashFromSkillFile(tab);
    case 'skill-preview':
      return hashFromSkillPreview({
        flavor: tab.flavor,
        source: tab.source,
        name: tab.name,
        subtitle: tab.subtitle,
        level: tab.level,
      });
  }
}

// precedent #project-scope-as-one-unit app-wide: true only while one synchronous automatic selection runs, and false again before it returns.
let selectingAutomatically = false;

function selectAutomatically(select: () => void): void {
  selectingAutomatically = true;
  try {
    recordAutomaticDocumentSelection(select);
  } finally {
    selectingAutomatically = false;
  }
}

function navigateToWorkspaceHash(nextHash: string): void {
  navigateToHash(nextHash, noteWorkspaceHashWrite);
}

function replaceWorkspaceHash(nextHash: string): void {
  replaceHashWithoutNavigation(
    nextHash,
    readManagedHashHistoryEntry(window.history.state)?.disposition ?? 'permanent',
  );
}

function recycleAndResync(pool: ProviderPool, docName: string): Promise<void> | undefined {
  pool.recycle(docName);
  const entry = pool.entries.get(docName);
  if (entry?.kind !== 'active') return undefined;
  const syncing = syncPromise(docName, entry.provider);
  void syncing.catch(() => {});
  return syncing;
}

function requireRemovalReconciler(
  reconciler: ClientRemovalReconciler | null,
): ClientRemovalReconciler {
  if (!reconciler) throw new Error('removal reconciler is not initialized');
  return reconciler;
}

function resolvedTargetForTabId(
  tabId: string,
  studioDocNames: ReadonlySet<string>,
): ResolvedNavigationTarget {
  const tab = parseEditorTabId(tabId);
  switch (tab.kind) {
    case 'doc':
      return recordedDocTarget(tab.docName, studioDocNames);
    case 'folder':
      return { kind: 'folder', target: tab.folderPath, folderPath: tab.folderPath };
    case 'asset':
      return assetNavigationTarget(tab.assetPath, undefined);
    case 'skill-file':
      return skillFileNavigationTarget(tab);
    case 'skill-preview':
      return {
        kind: 'skill-preview',
        target: `${tab.flavor}/${tab.source}/${tab.name}`,
        flavor: tab.flavor,
        source: tab.source,
        name: tab.name,
        subtitle: tab.subtitle,
        level: tab.level,
      };
  }
}

function skillMarkdownPathFor(
  resolution: Exclude<SkillMarkdownPathResolution, { kind: 'unavailable' }>,
  missingPath: string,
): string {
  switch (resolution.kind) {
    case 'path':
      return resolution.path;
    case 'missing':
      return missingPath;
    default: {
      const exhaustive: never = resolution;
      return exhaustive;
    }
  }
}

function remappedTabHashWrite(
  routeWrite: RemappedTabRouteWrite,
  routeFollowsMovedTab: boolean,
): RenamedTabRouteWrite | 'keep' {
  switch (routeWrite) {
    case 'push':
      return 'push';
    case 'replace':
      return routeFollowsMovedTab ? 'replace' : 'push';
    case 'replace-or-keep':
      return routeFollowsMovedTab ? 'replace' : 'keep';
    default: {
      const exhaustive: never = routeWrite;
      return exhaustive;
    }
  }
}

function paneWithResolvedTarget(
  pane: EditorPaneState,
  studioDocNames: ReadonlySet<string>,
): EditorPaneState {
  if (pane.activeNewTabId !== null || pane.activeTabId === null) {
    return pane.activeTarget === null ? pane : { ...pane, activeTarget: null };
  }
  const target = pane.activeTarget;
  if (target === null || tabIdForNavigationTarget(target) !== pane.activeTabId) {
    return { ...pane, activeTarget: resolvedTargetForTabId(pane.activeTabId, studioDocNames) };
  }
  if (target.kind !== 'doc') return pane;
  const recorded = recordedDocTarget(target.docName, studioDocNames);
  if (recorded.view === target.view) return pane;
  const { view: _view, ...plain } = target;
  return {
    ...pane,
    activeTarget: recorded.view === 'studio' ? { ...plain, view: 'studio' } : plain,
  };
}

function workspaceWithResolvedTargets(
  workspace: EditorWorkspaceState,
  studioDocNames: ReadonlySet<string>,
): EditorWorkspaceState {
  return {
    ...workspace,
    panes: workspace.panes.map((pane) => paneWithResolvedTarget(pane, studioDocNames)),
  };
}

function machineSkillRestoredTabId(tabId: string): string | null {
  const machineSkill = machineSkillOpen(resolvedTargetForTabId(tabId, NO_STUDIO_DOCS));
  if (machineSkill === null) return tabId;
  return machineSkill.kind === 'file' ? tabIdForNavigationTarget(machineSkill.target) : null;
}

function restoredTabIds(tabIds: readonly string[]): string[] {
  return [
    ...new Set(
      tabIds.flatMap((tabId) => {
        const restored = machineSkillRestoredTabId(tabId);
        return restored === null ? [] : [restored];
      }),
    ),
  ];
}

function hydrateRestoredWorkspace(session: PersistedEditorWorkspace): EditorWorkspaceState {
  const restored = {
    ...session,
    panes: session.panes.map((pane) => ({
      ...pane,
      openTabs: restoredTabIds(pane.openTabs),
      pinnedTabIds: restoredTabIds(pane.pinnedTabIds),
      activeTabId: pane.activeTabId === null ? null : machineSkillRestoredTabId(pane.activeTabId),
    })),
  };
  return workspaceWithResolvedTargets(hydrateEditorWorkspace(restored), NO_STUDIO_DOCS);
}

function readInitialEditorWorkspace(): KeyedWorkspace {
  const session = shouldSuppressTabSessionRestore()
    ? parseEditorTabSessionState(null)
    : readEditorTabSession(tabSessionItem());
  const keys = new Map(
    Object.entries(session.tabAddresses ?? {}).map(([key, address]) => [address, key]),
  );
  return keyWorkspace(hydrateRestoredWorkspace(addressedSession(session)), keys);
}

function providerDocNameForPane(pane: EditorPaneState): string | null {
  if (!pane.activeTarget || pane.activeTarget.kind === 'large-file') return null;
  return docNameForNavigationTarget(pane.activeTarget);
}

function visibleProviderDocNames(workspace: EditorWorkspaceState): Set<string> {
  const names = new Set<string>();
  for (const pane of workspace.panes) {
    const docName = providerDocNameForPane(pane);
    if (docName) names.add(docName);
  }
  return names;
}

function tabIdFromHash(hash: string, index: DocumentIndex): string | null {
  const assetPath = assetPathFromHash(hash);
  if (assetPath) return assetTabId(assetPath);
  const skillFile = skillFileFromHash(hash);
  if (skillFile) return skillFileTabId(skillFile);
  const skillPreview = skillPreviewFromHash(hash);
  if (skillPreview) return skillPreviewTabId(skillPreview);
  const route = parseDocRoute(hash);
  if (route?.kind === 'folder') return route.folderPath ? folderTabId(route.folderPath) : null;
  const docName = pageNameFromHash(hash, index);
  return docName === null ? null : docTabId(docName);
}

function addressFollowsTab(tabId: string, hash: string, addressing: TabAddressing): boolean {
  if (hash.length === 0 && !settingsAddressShown()) return true;
  const tabHash = hashFromTabId(tabId, addressing);
  return tabHash !== null && isSameHash(tabHash, hash);
}

function navigationTargetKey(target: ResolvedNavigationTarget): string {
  switch (target.kind) {
    case 'doc':
      return `doc:${target.view ?? 'plain'}:${target.docName}`;
    case 'folder-index':
      return `folder-index:${target.docName}:${target.folderPath}:${target.noteKind}`;
    case 'folder':
      return `folder:${target.folderPath}`;
    case 'asset':
      return `asset:${target.assetPath}:${target.mediaKind ?? ''}`;
    case 'skill-file':
      return `skill-file:${target.scope}:${target.name}:${target.path}`;
    case 'skills':
      return 'skills:hub';
    case 'skill-preview':
      return `skill-preview:${target.flavor}:${target.source}:${target.name}:${target.subtitle}:${target.path ?? ''}`;
    case 'large-file':
      return `large-file:${target.docName}:${target.size}:${target.limit}`;
    case 'missing':
      return `missing:${target.target}`;
  }
}

function sameNavigationTarget(
  a: ResolvedNavigationTarget | null,
  b: ResolvedNavigationTarget | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return navigationTargetKey(a) === navigationTargetKey(b);
}

function selectedPathForNavigationTarget(target: ResolvedNavigationTarget): string | null {
  switch (target.kind) {
    case 'skill-file':
    case 'skill-preview':
      return target.path ?? null;
    case 'doc':
    case 'folder-index':
    case 'folder':
    case 'asset':
    case 'skills':
    case 'large-file':
    case 'missing':
      return null;
  }
}

function paneRoute(pane: EditorPaneState, addressing: TabAddressing): string | null {
  return pane.activeNewTabId === null && pane.activeTabId !== null
    ? hashFromTabId(pane.activeTabId, addressing)
    : '';
}

function isFocusedVisibleTarget(pane: EditorPaneState, target: ResolvedNavigationTarget): boolean {
  return (
    tabIdForNavigationTarget(target) === pane.activeTabId &&
    pane.activeTarget?.kind === target.kind &&
    pane.activeTarget.target === target.target &&
    documentViewOfTarget(pane.activeTarget) === documentViewOfTarget(target) &&
    selectedPathForNavigationTarget(pane.activeTarget) === selectedPathForNavigationTarget(target)
  );
}

function sameSnapshot(a: Snapshot, b: Snapshot): boolean {
  if (a === b) return true;
  if (
    a.activeDocName !== b.activeDocName ||
    a.activeProvider !== b.activeProvider ||
    a.syncState !== b.syncState ||
    a.serverRestartRecovery !== b.serverRestartRecovery ||
    a.poolEntries.length !== b.poolEntries.length
  ) {
    return false;
  }
  return a.poolEntries.every((entry, index) => {
    const other = b.poolEntries[index];
    return (
      entry.docName === other.docName &&
      entry.provider === other.provider &&
      entry.poolEventId === other.poolEventId &&
      entry.collaborationError === other.collaborationError
    );
  });
}

function takeSnapshot(p: ProviderPool): Snapshot {
  const active = p.getActive();
  const poolEntries: PoolEntrySnapshot[] = [];
  for (const entry of p.editorEntries.values()) {
    poolEntries.push({
      docName: entry.docName,
      provider: entry.provider,
      lastAccessedAt: entry.lastAccessedAt,
      poolEventId: entry.poolEventId,
      collaborationError: entry.collaborationError,
    });
  }
  poolEntries.sort((a, b) => b.lastAccessedAt - a.lastAccessedAt);
  return {
    activeDocName: p.getActiveDocName(),
    activeProvider: active?.provider ?? null,
    syncState: active?.syncState ?? 'connecting',
    serverRestartRecovery: p.getServerRestartRecoveryState(),
    poolEntries,
  };
}

function readOnlyWorkspace(docName: string): EditorWorkspaceState {
  const workspace = hydrateRestoredWorkspace(parseEditorTabSessionState(null));
  const tabId = docTabId(docName);
  return {
    ...workspace,
    panes: workspace.panes.map((pane) => ({
      ...pane,
      openTabs: [tabId],
      activeTabId: tabId,
      activeNewTabId: null,
      activeTarget: { kind: 'doc', target: docName, docName },
    })),
  };
}

interface ListedEditCarry {
  address: string;
  key: string;
  docName: string;
  to: string;
}

export function DocumentProvider({
  children,
  readOnlyDocument,
}: {
  children: ReactNode;
  readOnlyDocument?: ReadOnlyDocument;
}) {
  const [snapshot, setSnapshot] = useState<Snapshot>(EMPTY_SNAPSHOT);
  const [{ keyed, sidebarActivation, fileTreeOpenFocus }, setWorkspaceCommit] = useState<{
    keyed: KeyedWorkspace;
    sidebarActivation: SidebarActivationKind;
    fileTreeOpenFocus: FileTreeOpenFocus | null;
  }>(() => ({
    keyed:
      readOnlyDocument === undefined
        ? readInitialEditorWorkspace()
        : keyWorkspace(readOnlyWorkspace(readOnlyDocument.docName), new Map()),
    sidebarActivation: 'automatic',
    fileTreeOpenFocus: null,
  }));
  const workspace = addressedWorkspace(keyed);
  const keyedRef = useRef(keyed);
  const savedKeysRef = useRef(keyed.items.byAddress);
  const keysRef = useRef(keyed.items.byAddress);
  const listingRef = useRef<TabItems | undefined>(undefined);
  const retiredListingKeysRef = useRef(new Map<string, string>());
  const carryingTabKeysRef = useRef(new Set<string>());
  const workspaceRef = useRef(workspace);
  const fileTreeOpenFocusRef = useRef<FileTreeOpenFocus | null>(null);
  useEffect(() => () => fileTreeOpenFocusRef.current?.cancel(), []);
  const navigationSeqRef = useRef(0);
  const pendingSidebarOpen = useRef<{
    key: string;
    address: string;
    target: ResolvedNavigationTarget;
    options: OpenTargetTransitionOptions;
    paneId: EditorPaneId | undefined;
    existingTabBehavior: ExistingTabOpenBehavior;
    sequence: number;
  } | null>(null);
  const [visibleTabIdsByPane, setVisibleTabIdsByPane] = useState(
    () => new Map(workspace.panes.map((pane) => [pane.id, [...pane.openTabs, ...pane.newTabIds]])),
  );
  const visibleTabIdsByPaneRef = useRef(visibleTabIdsByPane);
  const syncedPageExtensionsRef = useRef<ReadonlyMap<string, string>>(new Map());
  const openedDocumentKindsRef = useRef(new Map<string, OpenedDocumentKind>());
  const [persistedTextTabIds, setPersistedTextTabIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const studioDocNamesRef = useRef(new Set<string>());
  const [persistedStudioTabIds, setPersistedStudioTabIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const currentPane = focusedPane(workspace);
  const openTabs = flattenWorkspaceTabs(workspace);
  const pinnedTabIds = flattenWorkspacePinnedTabs(workspace);
  const previewTabIdsByPane = new Map(
    workspace.panes.map((pane) => [pane.id, pane.previewTabId] as const),
  );
  const visibleTabIds = reconcileVisibleTabOrder(
    visibleTabIdsByPane.get(currentPane.id) ?? [],
    currentPane.openTabs,
    currentPane.newTabIds,
  );
  const [tabSessionLoaded, setTabSessionLoaded] = useState(readOnlyDocument !== undefined);
  const nextNewTabOrdinalRef = useRef(1);
  const tabOpenerByPaneRef = useRef(new Map<EditorPaneId, TabOpener>());
  const nextPaneOrdinalRef = useRef(1);
  const recentlyClosedTabsRef = useRef<RecentlyClosedEditorTab[]>([]);
  const removalReconcilerRef = useRef<ClientRemovalReconciler | null>(null);
  const tabSessionUserClosedRef = useRef(false);
  const restoreOutcomeRef = useRef<TabSessionRestoreOutcome>('unread');
  const restoredActiveDocumentRef = useRef<{ docName: string; path: DocumentPath } | null>(null);
  const documentsListedRef = useRef(false);
  const [systemProvider, setSystemProvider] = useState<HocuspocusProvider | null>(null);
  const {
    collabUrl: networkCollabUrl,
    terminal: collabTerminal,
    lastError: collabLastError,
    retry: retryCollab,
  } = useCollabUrl(readOnlyDocument === undefined);
  const collabUrl =
    readOnlyDocument === undefined ? networkCollabUrl : readOnlyDocument.collaborationUrl;
  const [brainSession, setBrainSession] = useState<{
    url: string;
    principalId: string | undefined;
    session: CollaborationSession;
    pool: ProviderPool;
  } | null>(null);
  const brainPoolRef = useRef<ProviderPool | null>(null);
  const browserPrincipalId = readOnlyDocument?.principal.id ?? getBrowserBrainPrincipal()?.id;
  const localBrainId = useCollaborationBrainId(readOnlyDocument !== undefined);
  const collaborationSession = brainSession?.session ?? null;
  const providerPool = brainSession?.pool ?? null;
  const readOnlyName = readOnlyDocument?.docName;
  const readOnlyExt = readOnlyDocument?.docExt;
  const readOnlyPrincipal = readOnlyDocument?.principal;
  const readOnlyDisconnected = readOnlyDocument?.onDisconnected;
  const readOnlyRejected = readOnlyDocument?.onRejected;
  const readOnlyRenameRedirect = readOnlyDocument?.onRenameRedirect;
  useEffect(() => {
    const readOnlyDocument =
      readOnlyName === undefined ||
      readOnlyExt === undefined ||
      readOnlyRejected === undefined ||
      readOnlyRenameRedirect === undefined ||
      readOnlyDisconnected === undefined ||
      readOnlyPrincipal === undefined ||
      collabUrl === null
        ? undefined
        : {
            docName: readOnlyName,
            docExt: readOnlyExt,
            collaborationUrl: collabUrl,
            principal: readOnlyPrincipal,
            onRejected: readOnlyRejected,
            onRenameRedirect: readOnlyRenameRedirect,
            onDisconnected: readOnlyDisconnected,
          };
    if (collabUrl === null) return;
    const fileRelay =
      readOnlyDocument !== undefined && window.okDesktop !== undefined
        ? clients().thisComputer?.relayedCollaborationSocket
        : undefined;
    const session = new CollaborationSession(collabUrl, getCollaborationLifecycle(), {
      localBrainId,
      ...(fileRelay === undefined ? {} : { websocket: { WebSocketPolyfill: fileRelay } }),
      tabIdentity:
        browserPrincipalId === undefined
          ? undefined
          : { principalId: browserPrincipalId, tabSessionId },
    });
    const onFileClose = ({ event }: { event?: { code?: number; reason?: string } }) => {
      if (readOnlyDocument === undefined) return;
      if (
        event?.code === 1008 &&
        event.reason !== COLLABORATION_CLOSE_REASON.authenticationRefresh &&
        event.reason !== COLLABORATION_CLOSE_REASON.authorizationChanged
      )
        readOnlyDocument.onRejected('policy-close');
      else readOnlyDocument.onDisconnected();
    };
    if (readOnlyDocument !== undefined) session.websocket.on('close', onFileClose);
    const unbindIdentity = bindCollaborationIdentity(
      session,
      window.okDesktop,
      readOnlyDocument === undefined ? 'project' : 'file',
    );
    const unwatchRefusals =
      getBrowserBrainId() !== null && readOnlyDocument === undefined
        ? watchBrainCollaborationRefusals(session.websocket)
        : undefined;
    const currentPool =
      readOnlyDocument === undefined
        ? createBrainProviderPool(session)
        : new ProviderPool(1, { session, readOnlyDocument });
    const unsubscribeEviction = subscribePoolEviction(currentPool);
    brainPoolRef.current = currentPool;
    setBrainSession({
      url: collabUrl,
      principalId: browserPrincipalId,
      session,
      pool: currentPool,
    });
    return () => {
      unwatchRefusals?.();
      unbindIdentity();
      session.websocket.off('close', onFileClose);
      session.dispose();
      currentPool.dispose();
      unsubscribeEviction();
      if (brainPoolRef.current === currentPool) brainPoolRef.current = null;
      setBrainSession((current) => (current?.session === session ? null : current));
    };
  }, [
    collabUrl,
    browserPrincipalId,
    localBrainId,
    readOnlyName,
    readOnlyExt,
    readOnlyRejected,
    readOnlyRenameRedirect,
    readOnlyPrincipal,
    readOnlyDisconnected,
  ]);
  function currentPool(): ProviderPool {
    const currentPool = brainPoolRef.current;
    if (!currentPool) throw new Error('Project collaboration session is not ready');
    return currentPool;
  }

  function tabAddressingFor(shown: EditorWorkspaceState): TabAddressing {
    return {
      studioDocNames: studioDocNamesRef.current,
      index: currentDocumentIndex(),
      notCreatedYet: (docName) =>
        shown.panes.some(
          (pane) => pane.activeTarget?.kind === 'missing' && pane.activeTarget.target === docName,
        ) ||
        (collabUrl !== null && currentPool().docNamesAwaitingCreate().includes(docName)),
    };
  }

  function createPaneId(): EditorPaneId {
    let paneId = '';
    do {
      paneId = `pane-${nextPaneOrdinalRef.current}`;
      nextPaneOrdinalRef.current += 1;
    } while (workspaceRef.current.panes.some((pane) => pane.id === paneId));
    return paneId;
  }

  function focusedVisiblePane() {
    return focusedPane(
      workspaceWithResolvedTargets(
        projectVisibleEditorWorkspace(workspaceRef.current, visibleTabIdsByPaneRef.current),
        studioDocNamesRef.current,
      ),
    );
  }

  function syncPoolToWorkspace(
    nextWorkspace: EditorWorkspaceState,
    updateHash = false,
    hashWrite: RenamedTabRouteWrite = 'push',
  ) {
    const focused = focusedPane(nextWorkspace);
    if (collabUrl !== null) {
      const p = currentPool();
      const visibleDocNames = visibleProviderDocNames(nextWorkspace);
      p.setVisibleDocNames(visibleDocNames);
      for (const docName of visibleDocNames) p.open(docName);

      const docName = providerDocNameForPane(focused);
      if (docName) {
        p.open(docName);
        p.setActive(docName);
      } else {
        p.clearActive();
      }
    }
    if (!updateHash) return;
    const write = hashWrite === 'replace' ? replaceWorkspaceHash : navigateToWorkspaceHash;
    const nextHash = paneRoute(focused, tabAddressingFor(nextWorkspace));
    if (nextHash !== null) {
      forgetAwaitedListedAddress();
      write(nextHash);
      return;
    }
    const unlistedDocName = providerDocNameForPane(focused);
    const writeOnceListed = selectingAutomatically
      ? (hash: string) => recordAutomaticDocumentSelection(() => write(hash))
      : write;
    if (unlistedDocName)
      writeAddressOnceListed(
        unlistedDocName,
        (index) => hashFromListedDocTab(unlistedDocName, studioDocNamesRef.current, index),
        writeOnceListed,
      );
  }

  function isSameWorkspace(left: EditorWorkspaceState, right: EditorWorkspaceState): boolean {
    if (left.focusedPaneId !== right.focusedPaneId || left.panes.length !== right.panes.length) {
      return false;
    }
    return left.panes.every((pane, index) => {
      const other = right.panes[index];
      return (
        other !== undefined &&
        pane.id === other.id &&
        pane.activeTabId === other.activeTabId &&
        pane.activeNewTabId === other.activeNewTabId &&
        pane.previewTabId === other.previewTabId &&
        Math.abs(pane.size - other.size) < 1e-9 &&
        sameNavigationTarget(pane.activeTarget, other.activeTarget) &&
        pane.openTabs.join('\0') === other.openTabs.join('\0') &&
        pane.pinnedTabIds.join('\0') === other.pinnedTabIds.join('\0') &&
        pane.newTabIds.join('\0') === other.newTabIds.join('\0')
      );
    });
  }

  function recordedDocumentKind(docName: string): OpenedDocumentKind | undefined {
    const extension = syncedPageExtensionsRef.current.get(docName);
    return (
      openedDocumentKindsRef.current.get(docName) ??
      (extension === undefined ? undefined : openedDocumentKind(docName, extension))
    );
  }

  function refreshPersistedTextTabIds(nextWorkspace: EditorWorkspaceState) {
    const textTabIds = new Set(
      flattenWorkspaceTabs(nextWorkspace).filter((tabId) => {
        const tab = parseEditorTabId(tabId);
        return tab.kind === 'doc' && recordedDocumentKind(tab.docName) === 'text';
      }),
    );
    setPersistedTextTabIds((current) =>
      current.size === textTabIds.size && [...textTabIds].every((tabId) => current.has(tabId))
        ? current
        : textTabIds,
    );
  }

  function recordDocumentView(target: ResolvedNavigationTarget) {
    if (target.kind !== 'doc') return;
    if (target.view === 'studio') studioDocNamesRef.current.add(target.docName);
    else studioDocNamesRef.current.delete(target.docName);
  }

  function pruneStudioViews(nextWorkspace: EditorWorkspaceState) {
    const openDocNames = new Set(
      flattenWorkspaceTabs(nextWorkspace).flatMap((tabId) => {
        const tab = parseEditorTabId(tabId);
        return tab.kind === 'doc' ? [tab.docName] : [];
      }),
    );
    for (const docName of studioDocNamesRef.current) {
      if (!openDocNames.has(docName) || parseBrainSkillContentDocName(docName) === null) {
        studioDocNamesRef.current.delete(docName);
      }
    }
    publishStudioDocNames(studioDocNamesRef.current);
    const studioTabIds = new Set([...studioDocNamesRef.current].map(docTabId));
    setPersistedStudioTabIds((current) =>
      current.size === studioTabIds.size && [...studioTabIds].every((tabId) => current.has(tabId))
        ? current
        : studioTabIds,
    );
  }

  function carryStudioViews(remap: (tabId: string) => string | null) {
    const carried = new Set<string>();
    for (const docName of studioDocNamesRef.current) {
      const mapped = remap(docTabId(docName));
      if (mapped === null) continue;
      const next = parseEditorTabId(mapped);
      if (next.kind === 'doc') carried.add(next.docName);
    }
    studioDocNamesRef.current = carried;
  }

  function listedTabKey(address: string) {
    const key = listingRef.current?.byAddress.get(address);
    return key === retiredListingKeysRef.current.get(address) ? undefined : key;
  }

  function retireListedKey(address: string, key: string) {
    if (listingRef.current?.byAddress.get(address) === key)
      retiredListingKeysRef.current.set(address, key);
  }

  function commitWorkspace(
    nextWorkspace: EditorWorkspaceState,
    updateHash = false,
    hashWrite: RenamedTabRouteWrite = 'push',
    activation: SidebarActivationKind = 'deliberate',
    fileTreeOpen?: { row: HTMLElement; docName: string; tabId: string },
  ) {
    if (updateHash) navigationSeqRef.current += 1;
    const normalizedTabs = normalizeEditorWorkspace(nextWorkspace);
    pruneStudioViews(normalizedTabs);
    const normalized = workspaceWithResolvedTargets(normalizedTabs, studioDocNamesRef.current);
    refreshPersistedTextTabIds(normalized);
    if (
      keysRef.current === keyedRef.current.items.byAddress &&
      isSameWorkspace(workspaceRef.current, normalized)
    ) {
      syncPoolToWorkspace(workspaceRef.current, updateHash, hashWrite);
      return;
    }
    const previousPane = focusedPane(workspaceRef.current);
    const nextPane = focusedPane(normalized);
    const activeTabChanged =
      previousPane.id !== nextPane.id ||
      previousPane.activeTabId !== nextPane.activeTabId ||
      previousPane.activeNewTabId !== nextPane.activeNewTabId;
    if (activeTabChanged) {
      fileTreeOpenFocusRef.current?.cancel();
      fileTreeOpenFocusRef.current =
        fileTreeOpen && nextPane.activeTabId === fileTreeOpen.tabId
          ? captureFileTreeOpenFocus(fileTreeOpen.row, fileTreeOpen.docName, nextPane.id)
          : null;
    }
    const nextFileTreeOpenFocus = fileTreeOpenFocusRef.current;
    tabOpenerByPaneRef.current = trackTabOpeners(
      workspaceRef.current,
      normalized,
      tabOpenerByPaneRef.current,
    );
    workspaceRef.current = normalized;
    const paneIds = new Set(normalized.panes.map((pane) => pane.id));
    for (const paneId of visibleTabIdsByPaneRef.current.keys()) {
      if (!paneIds.has(paneId)) visibleTabIdsByPaneRef.current.delete(paneId);
    }
    for (const pane of normalized.panes) {
      visibleTabIdsByPaneRef.current.set(
        pane.id,
        reconcileVisibleTabOrder(
          visibleTabIdsByPaneRef.current.get(pane.id) ?? [],
          pane.openTabs,
          pane.newTabIds,
        ),
      );
    }
    setVisibleTabIdsByPane(new Map(visibleTabIdsByPaneRef.current));
    const nextKeyed = keyWorkspace(normalized, keysRef.current, listedTabKey, keyedRef.current);
    keyedRef.current = nextKeyed;
    keysRef.current = nextKeyed.items.byAddress;
    setWorkspaceCommit((current) => ({
      keyed: nextKeyed,
      sidebarActivation: activeTabChanged ? activation : current.sidebarActivation,
      fileTreeOpenFocus: nextFileTreeOpenFocus,
    }));
    syncPoolToWorkspace(normalized, updateHash, hashWrite);
  }

  function updatePaneState(
    paneId: EditorPaneId,
    update: (pane: EditorPaneState) => EditorPaneState,
    options: {
      focus?: boolean;
      updateHash?: boolean;
      sidebarActivation?: SidebarActivationKind;
    } = {},
  ) {
    const current = workspaceRef.current;
    if (!current.panes.some((pane) => pane.id === paneId)) return;
    const updatedWorkspace = updateEditorPane(current, paneId, update);
    const next = options.focus ? { ...updatedWorkspace, focusedPaneId: paneId } : updatedWorkspace;
    commitWorkspace(next, options.updateHash, 'push', options.sidebarActivation);
  }

  const surfaceWorkspace = workspaceWithResolvedTargets(
    projectVisibleEditorWorkspace(workspace, visibleTabIdsByPane),
    persistedStudioTabIds,
  );
  const surfacePane = focusedPane(surfaceWorkspace);
  const committedPane = focusedPane(workspace);
  const isAutomaticSidebarActivation =
    sidebarActivation === 'automatic' &&
    surfacePane.id === committedPane.id &&
    surfacePane.activeTabId === committedPane.activeTabId &&
    surfacePane.activeNewTabId === committedPane.activeNewTabId;

  // biome-ignore lint/correctness/useExhaustiveDependencies: workspace mutations read the live ref; collaboration readiness and load state are the restore triggers.
  useEffect(() => {
    if (collabUrl === null || tabSessionLoaded) return;
    if (shouldSuppressTabSessionRestore()) {
      resetTabSessionRestoreSuppression();
      showTabSessionRestoreRecoveryNotice();
      restoreOutcomeRef.current = 'suppressed';
      setTabSessionLoaded(true);
      return;
    }
    let cancelled = false;
    const loaded = Promise.resolve(readEditorTabSession(tabSessionItem()));

    loaded
      .then((raw) => {
        restoreOutcomeRef.current = 'applied';
        if (cancelled) return;
        const state = addressedSession(raw);
        const restoredActiveTabId =
          state.panes.find((pane) => pane.id === state.focusedPaneId)?.activeTabId ?? null;
        const restoredActiveDocName =
          restoredActiveTabId === null ? null : docNameForTabId(restoredActiveTabId);
        restoredActiveDocumentRef.current =
          documentsListedRef.current ||
          restoredActiveDocName === null ||
          state.activeDocumentPath === undefined
            ? null
            : { docName: restoredActiveDocName, path: state.activeDocumentPath };
        if (tabSessionUserClosedRef.current) return;
        const currentWorkspace = workspaceRef.current;
        let nextWorkspace = hydrateRestoredWorkspace({
          panes: state.panes,
          focusedPaneId: state.focusedPaneId,
        });
        for (const pane of state.panes) {
          for (const tabId of restoredTabIds(pane.studioTabIds ?? [])) {
            const tab = parseEditorTabId(tabId);
            if (tab.kind === 'doc') studioDocNamesRef.current.add(tab.docName);
          }
        }
        const restoredFocusedPaneId = nextWorkspace.focusedPaneId;

        for (const current of currentWorkspace.panes) {
          for (const tabId of current.openTabs) {
            const owner = findPaneOwningTab(nextWorkspace, tabId);
            if (owner) {
              if (!owner.openTabs.includes(tabId)) {
                nextWorkspace = updateEditorPane(nextWorkspace, owner.id, (pane) => ({
                  ...pane,
                  openTabs: [...pane.openTabs, tabId],
                  pinnedTabIds: current.pinnedTabIds.includes(tabId)
                    ? [...pane.pinnedTabIds, tabId]
                    : pane.pinnedTabIds,
                }));
                continue;
              }
              if (current.pinnedTabIds.includes(tabId) && !owner.pinnedTabIds.includes(tabId)) {
                nextWorkspace = updateEditorPane(nextWorkspace, owner.id, (pane) => ({
                  ...pane,
                  pinnedTabIds: [...pane.pinnedTabIds, tabId],
                }));
              }
              continue;
            }
            nextWorkspace = updateEditorPane(nextWorkspace, restoredFocusedPaneId, (pane) => ({
              ...pane,
              openTabs: [...pane.openTabs, tabId],
              pinnedTabIds: current.pinnedTabIds.includes(tabId)
                ? [...pane.pinnedTabIds, tabId]
                : pane.pinnedTabIds,
            }));
          }
        }

        const currentFocused = focusedPane(currentWorkspace);
        if (currentFocused.newTabIds.length > 0) {
          nextWorkspace = updateEditorPane(nextWorkspace, restoredFocusedPaneId, (pane) => ({
            ...pane,
            newTabIds: [...new Set([...pane.newTabIds, ...currentFocused.newTabIds])],
            activeNewTabId: currentFocused.activeNewTabId,
            activeTabId: currentFocused.activeNewTabId ? null : pane.activeTabId,
            activeTarget: currentFocused.activeNewTabId ? null : pane.activeTarget,
          }));
        }
        nextWorkspace = preserveLivePreviewTabs(nextWorkspace, currentWorkspace, state);
        const hash = currentRoute();
        const hashTabId = tabIdFromHash(hash, currentDocumentIndex());
        const hashOwner = hashTabId ? findPaneOwningTab(nextWorkspace, hashTabId) : null;
        if (hashOwner && hashTabId && currentFocused.activeNewTabId === null) {
          const currentOwner = findPaneOwningTab(currentWorkspace, hashTabId);
          const currentTarget =
            currentOwner?.activeTabId === hashTabId ? currentOwner.activeTarget : null;
          nextWorkspace = {
            ...updateEditorPane(nextWorkspace, hashOwner.id, (pane) =>
              paneWithResolvedTarget(
                {
                  ...pane,
                  activeTabId: hashTabId,
                  activeNewTabId: null,
                  activeTarget: currentTarget,
                },
                studioDocNamesRef.current,
              ),
            ),
            focusedPaneId: hashOwner.id,
          };
        }
        const restoredActive = focusedPane(nextWorkspace).activeTabId;
        const shouldRestoreActive =
          restoredActive !== null &&
          addressFollowsTab(restoredActive, hash, tabAddressingFor(nextWorkspace));
        nextWorkspace = workspaceWithResolvedTargets(
          normalizeEditorWorkspace(nextWorkspace),
          studioDocNamesRef.current,
        );
        for (const pane of nextWorkspace.panes) {
          visibleTabIdsByPaneRef.current.set(pane.id, [...pane.openTabs, ...pane.newTabIds]);
        }
        const restoredOpenTabIds = new Set(flattenWorkspaceTabs(nextWorkspace));
        for (const pane of state.panes) {
          for (const tabId of restoredTabIds(pane.textTabIds ?? [])) {
            const tab = parseEditorTabId(tabId);
            if (tab.kind !== 'doc' || !restoredOpenTabIds.has(tabId)) continue;
            openedDocumentKindsRef.current.set(tab.docName, 'text');
          }
        }
        selectAutomatically(() =>
          commitWorkspace(nextWorkspace, shouldRestoreActive, 'push', 'automatic'),
        );
      })
      .catch((err: unknown) => {
        console.error('[editor-tabs] failed to restore tab session:', err);
      })
      .finally(() => {
        if (!cancelled) setTabSessionLoaded(true);
      });

    return () => {
      cancelled = true;
    };
  }, [collabUrl, tabSessionLoaded]);

  useEffect(() => {
    publishOpenDocNames(
      new Set(
        flattenWorkspaceTabs(workspace).flatMap((tabId) => {
          const docName = docNameForTabId(tabId);
          return docName === null ? [] : [docName];
        }),
      ),
    );
  }, [workspace]);

  const documentIndex = useSyncExternalStore(
    subscribeDocumentIndex,
    currentDocumentIndex,
    currentDocumentIndex,
  );
  const openDocNamesByListedPathRef = useRef(new Map<DocumentPath, string>());
  useEffect(() => {
    for (const tabId of flattenWorkspaceTabs(workspace)) {
      const docName = docNameForTabId(tabId);
      const path = docName === null ? undefined : documentIndex.pathOf(docName);
      if (docName !== null && path !== undefined)
        openDocNamesByListedPathRef.current.set(path, docName);
    }
  }, [documentIndex, workspace]);
  useEffect(() => {
    if (!documentIndex.authoritative) return;
    documentsListedRef.current = true;
    restoredActiveDocumentRef.current = null;
  }, [documentIndex]);
  useEffect(() => {
    if (!tabSessionLoaded || readOnlyDocument !== undefined) return;
    if (!shouldPersistTabSession(restoreOutcomeRef.current, openTabs.length)) return;
    const restoredActiveDocument = restoredActiveDocumentRef.current;
    writeEditorTabSession(
      tabSessionItem(),
      createEditorTabSessionState(
        keyed.workspace,
        {
          text: persistedTextTabIds,
          studio: persistedStudioTabIds,
        },
        undefined,
        (docName) =>
          documentIndex.pathOf(docName) ??
          (!documentIndex.authoritative && restoredActiveDocument?.docName === docName
            ? restoredActiveDocument.path
            : undefined),
        keyed.items,
      ),
    );
  }, [
    documentIndex,
    openTabs.length,
    tabSessionLoaded,
    keyed,
    readOnlyDocument,
    persistedTextTabIds,
    persistedStudioTabIds,
  ]);

  function markTabSessionClosedDuringRestore() {
    if (!tabSessionLoaded) tabSessionUserClosedRef.current = true;
  }

  function remapTabsForRename(
    renamed: readonly { fromDocName: string; toDocName: string }[],
    renamedFolders: readonly { fromPath: string; toPath: string }[],
    renamedAssets: readonly { fromPath: string; toPath: string }[],
    routeWrite: RenamedTabRouteWrite,
  ) {
    markTabSessionClosedDuringRestore();
    const renameTabId = (tabId: string) =>
      remapOpenTabs(
        [tabId],
        renamed,
        Number.MAX_SAFE_INTEGER,
        renamedFolders,
        [],
        renamedAssets,
      )[0] ?? null;
    const taken = textTabsTakenByRemap(renameTabId);
    const remapTabId = moveTakenTextTabsToStoredFiles(taken, renameTabId);
    for (const [paneId, order] of visibleTabIdsByPaneRef.current) {
      visibleTabIdsByPaneRef.current.set(
        paneId,
        remapVisibleTabsForRename(
          order.map((tabId) => (taken.has(tabId) ? (remapTabId(tabId) ?? tabId) : tabId)),
          renamed,
          renamedFolders,
          renamedAssets,
        ),
      );
    }
    const focusedTabId = focusedPane(workspaceRef.current).activeTabId;
    const focusedTabRenamed =
      focusedTabId !== null &&
      !taken.has(focusedTabId) &&
      renameTabId(focusedTabId) !== focusedTabId;
    commitTabRemap(
      remapTabId,
      { preservePreview: renamedFolders.length > 0 },
      focusedTabRenamed ? routeWrite : 'push',
    );
  }

  function remapTabIds(remap: (tabId: string) => string | null, options?: RemapTabOptions) {
    markTabSessionClosedDuringRestore();
    for (const [paneId, order] of visibleTabIdsByPaneRef.current) {
      visibleTabIdsByPaneRef.current.set(paneId, [
        ...new Set(order.flatMap((tabId) => remap(tabId) ?? [])),
      ]);
    }
    commitTabRemap(remap, options, options?.routeWrite ?? 'push');
  }

  function textTabsTakenByRemap(remap: (tabId: string) => string | null): ReadonlySet<string> {
    const openTabIds = new Set(flattenWorkspaceTabs(workspaceRef.current));
    const taken = new Set<string>();
    for (const tabId of openTabIds) {
      const mapped = remap(tabId);
      if (mapped === null || mapped === tabId || !openTabIds.has(mapped)) continue;
      const target = parseEditorTabId(mapped);
      if (target.kind === 'doc' && recordedDocumentKind(target.docName) === 'text') {
        taken.add(mapped);
      }
    }
    return taken;
  }

  function moveTakenTextTabsToStoredFiles(
    taken: ReadonlySet<string>,
    remap: (tabId: string) => string | null,
  ): (tabId: string) => string | null {
    if (taken.size === 0) return remap;
    return (tabId) => {
      const tab = parseEditorTabId(tabId);
      return taken.has(tabId) && tab.kind === 'doc' ? assetTabId(tab.docName) : remap(tabId);
    };
  }

  function carryOpenedDocumentKinds(remap: (tabId: string) => string | null) {
    const carried = new Map<string, OpenedDocumentKind>();
    for (const tabId of flattenWorkspaceTabs(workspaceRef.current)) {
      const tab = parseEditorTabId(tabId);
      if (tab.kind !== 'doc') continue;
      const kind = recordedDocumentKind(tab.docName);
      const mapped = remap(tabId);
      if (kind === undefined || mapped === null) continue;
      const next = parseEditorTabId(mapped);
      if (next.kind === 'doc') carried.set(next.docName, kind);
    }
    openedDocumentKindsRef.current = carried;
  }

  function syncOpenedDocumentKinds(
    openTabIds: readonly string[],
    listing: {
      pageExtensions: ReadonlyMap<string, string>;
      assetPaths: ReadonlySet<string>;
      filePaths?: ReadonlySet<string>;
    },
  ): ReadonlySet<string> {
    const kinds = openedDocumentKindsRef.current;
    const openedUnder = syncedPageExtensionsRef.current;
    const pagesCreatedHere = takePagesCreatedHere();
    const openDocNames = new Set(
      openTabIds.flatMap((tabId) => {
        const tab = parseEditorTabId(tabId);
        return tab.kind === 'doc' ? [tab.docName] : [];
      }),
    );
    for (const docName of kinds.keys()) if (!openDocNames.has(docName)) kinds.delete(docName);
    const recordFrom = (extensions: ReadonlyMap<string, string>, docName: string) => {
      const extension = extensions.get(docName);
      if (extension !== undefined) kinds.set(docName, openedDocumentKind(docName, extension));
    };
    for (const docName of openDocNames) {
      if (pagesCreatedHere.has(docName)) kinds.set(docName, 'page');
      else if (!kinds.has(docName)) recordFrom(openedUnder, docName);
    }
    const taken = textDocumentsTakenByPages(
      [...kinds].flatMap(([docName, kind]) => (kind === 'text' ? [docName] : [])),
      listing,
    );
    for (const docName of openDocNames) {
      if (taken.has(docName)) kinds.delete(docName);
      else if (!kinds.has(docName)) recordFrom(listing.pageExtensions, docName);
    }
    syncedPageExtensionsRef.current = listing.pageExtensions;
    return taken;
  }

  function commitTabRemap(
    remap: (tabId: string) => string | null,
    options: RemapTabOptions | undefined,
    routeWrite: RemappedTabRouteWrite,
  ) {
    const selectionSequence = navigationSeqRef.current;
    const previousFocusedTabId = focusedPane(workspaceRef.current).activeTabId;
    const route = currentRoute();
    const addressing = tabAddressingFor(workspaceRef.current);
    const movedTabId = previousFocusedTabId === null ? null : remap(previousFocusedTabId);
    const movedDocName = movedTabId === null ? null : docNameForTabId(movedTabId);
    const routeAddressedFocusedTab =
      previousFocusedTabId !== null &&
      route !== '' &&
      (addressFollowsTab(previousFocusedTabId, route, {
        ...addressing,
        notCreatedYet: (docName) =>
          addressing.notCreatedYet(docName) ||
          (docName === docNameForTabId(previousFocusedTabId) &&
            movedDocName !== null &&
            addressing.notCreatedYet(movedDocName)),
      }) ||
        tabIdFromHash(route, currentDocumentIndex()) === previousFocusedTabId);
    const movedKeys = new Map<string, string>();
    for (const [address, key] of keysRef.current) {
      const next = remap(address);
      if (next !== address) retireListedKey(address, key);
      if (next !== null && parseEditorTabId(next).kind === parseEditorTabId(address).kind)
        movedKeys.set(next, key);
    }
    for (const [address, key] of movedKeys)
      if (retiredListingKeysRef.current.get(address) === key)
        retiredListingKeysRef.current.delete(address);
    keysRef.current = movedKeys;
    carryOpenedDocumentKinds(remap);
    carryStudioViews(remap);
    carrySourceLatches(remap);
    tabOpenerByPaneRef.current = remapTabOpeners(tabOpenerByPaneRef.current, remap);
    const remappedWorkspace = transitionEditorWorkspace(workspaceRef.current, {
      type: 'remap-tabs',
      remap,
      preservePreview: options?.preservePreview,
    }).workspace;
    const activateTab = options?.activateTab;
    const openRoute = options?.openRoute;
    let nextWorkspace = remappedWorkspace;
    if (openRoute !== undefined) {
      nextWorkspace = transitionEditorWorkspace(remappedWorkspace, {
        type: 'open-target',
        tabId: openRoute,
        target: resolvedTargetForTabId(openRoute, studioDocNamesRef.current),
        paneId: remappedWorkspace.focusedPaneId,
        disposition: 'permanent',
        consumeActiveNewTab: true,
      }).workspace;
    } else if (activateTab) {
      nextWorkspace = transitionEditorWorkspace(remappedWorkspace, {
        type: 'activate-tab',
        ...activateTab,
      }).workspace;
    }
    const nextFocusedTabId = focusedPane(nextWorkspace).activeTabId;
    const hashWrite = remappedTabHashWrite(
      routeWrite,
      routeAddressedFocusedTab &&
        (movedTabId === nextFocusedTabId ||
          (routeWrite === 'replace-or-keep' && movedTabId === null)),
    );
    if (hashWrite === 'keep') commitWorkspace(nextWorkspace);
    else
      commitWorkspace(
        nextWorkspace,
        previousFocusedTabId !== null && previousFocusedTabId !== nextFocusedTabId,
        hashWrite,
      );
    const pending = pendingSidebarOpen.current;
    if (pending?.sequence === selectionSequence)
      pendingSidebarOpen.current = { ...pending, sequence: navigationSeqRef.current };
    openConfirmedSidebarSelection();
  }

  function openConfirmedSidebarSelection() {
    const pending = pendingSidebarOpen.current;
    if (pending === null || pending.sequence !== navigationSeqRef.current) return;
    if (listingRef.current?.byKey.get(pending.key) !== pending.address) return;
    const holder = keysRef.current.get(pending.address);
    if (holder !== undefined && holder !== pending.key) return;
    pendingSidebarOpen.current = null;
    openTargetWithOptions(
      pending.target,
      pending.options,
      pending.paneId,
      pending.existingTabBehavior,
      true,
    );
  }

  function closeProvidersWithoutOpenTabs(
    removedTabIds: Iterable<string>,
    nextWorkspace: EditorWorkspaceState,
  ) {
    if (collabUrl === null) return;
    const remainingDocNames = new Set<string>();
    for (const tabId of flattenWorkspaceTabs(nextWorkspace)) {
      const docName = docNameForTabId(tabId);
      if (docName) remainingDocNames.add(docName);
    }
    const p = currentPool();
    for (const tabId of removedTabIds) {
      const docName = docNameForTabId(tabId);
      if (docName && !remainingDocNames.has(docName)) p.close(docName);
    }
  }

  function carryListedEdits(pool: ProviderPool, listed: readonly ListedEditCarry[]) {
    void (async () => {
      let carries = listed;
      while (carries.length > 0) {
        for (const { key } of carries) carryingTabKeysRef.current.add(key);
        const settled = await Promise.all(
          carries.map((carry) =>
            pool.renameAndClearPersistence(carry.docName, carry.to).then(
              () => carry,
              (error: unknown) => {
                console.warn(
                  JSON.stringify({
                    event: 'removal-cleanup-error',
                    kind: 'renamed',
                    fromDocName: carry.docName,
                    toDocName: carry.to,
                    message: String(error instanceof Error ? error.message : error),
                  }),
                );
                return null;
              },
            ),
          ),
        );
        for (const { key } of carries) carryingTabKeysRef.current.delete(key);
        if (pool.isDisposed) return;
        const carried = settled.filter(
          (carry): carry is ListedEditCarry =>
            carry !== null && keysRef.current.get(carry.address) === carry.key,
        );
        if (carried.length === 0) return;
        const destinations = new Map(carried.map((carry) => [carry.address, carry.to]));
        remapTabIds((tab) => destinations.get(tab) ?? tab, {
          preservePreview: true,
          routeWrite: 'replace-or-keep',
        });
        closeProvidersWithoutOpenTabs(destinations.keys(), workspaceRef.current);
        const followUps: ListedEditCarry[] = [];
        for (const { key, to } of carried) {
          const latest = listingRef.current?.byKey.get(key);
          const docName = docNameForTabId(to);
          if (
            latest !== undefined &&
            latest !== to &&
            docName !== null &&
            keysRef.current.get(to) === key
          )
            followUps.push({ address: to, key, docName, to: latest });
        }
        carries = followUps;
      }
    })();
  }

  function returnToOpener(
    paneId: EditorPaneId,
    closingTabIds: ReadonlySet<string>,
    workspaceAfterClose: EditorWorkspaceState,
  ): EditorWorkspaceState {
    const opener = tabOpenerByPaneRef.current.get(paneId);
    if (!opener || !closingTabIds.has(opener.tabId)) return workspaceAfterClose;
    const activated = transitionEditorWorkspace(workspaceAfterClose, {
      type: 'activate-tab',
      paneId,
      tabId: opener.openerTabId,
    }).workspace;
    return { ...activated, focusedPaneId: workspaceAfterClose.focusedPaneId };
  }

  const closeTabsInPaneById = (
    paneId: EditorPaneId,
    tabIds: readonly string[],
    options: CloseTabsOptions = {},
  ) => {
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane) return;
    const closingTabIds = new Set(
      options.force
        ? tabIds.filter((tabId) => pane.openTabs.includes(tabId))
        : filterClosableTabIds(tabIds, pane.pinnedTabIds).filter((tabId) =>
            pane.openTabs.includes(tabId),
          ),
    );
    if (closingTabIds.size === 0) return;
    markTabSessionClosedDuringRestore();
    if (!options.force) {
      for (const tabId of pane.openTabs.filter((candidate) => closingTabIds.has(candidate))) {
        recentlyClosedTabsRef.current = recordRecentlyClosedTab(
          recentlyClosedTabsRef.current,
          {
            paneId,
            tabId,
            view: documentViewOfTarget(resolvedTargetForTabId(tabId, studioDocNamesRef.current)),
          },
          50,
        );
      }
    }
    const wasFocused = workspaceRef.current.focusedPaneId === paneId;
    const nextWorkspace = returnToOpener(
      paneId,
      closingTabIds,
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'close-tabs',
        paneId,
        tabIds: [...closingTabIds],
      }).workspace,
    );
    closeProvidersWithoutOpenTabs(closingTabIds, nextWorkspace);
    commitWorkspace(nextWorkspace, wasFocused);
  };

  function closeTabsAcrossPanes(tabIds: readonly string[], options: CloseTabsOptions = {}) {
    const requested = new Set(tabIds.filter((tabId) => tabId.length > 0));
    for (const paneId of workspaceRef.current.panes.map((pane) => pane.id)) {
      const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
      if (!pane) continue;
      const inPane = pane.openTabs.filter((tabId) => requested.has(tabId));
      if (inPane.length > 0) closeTabsInPaneById(paneId, inPane, options);
    }
  }

  function createRemovalReconciler() {
    return createClientRemovalReconciler({
      captureRenameSnapshots,
      beginAuthRenameFocus: beginDomOwnedRenameFocus,
      cancelRenameFocus: cancelRenameFocusIntent,
      getActivePoolDocName: () => (collabUrl === null ? null : currentPool().getActiveDocName()),
      hasPooledDocument: (docName) => collabUrl !== null && currentPool().has(docName),
      closeAndClear: async (docName, reason) => {
        if (collabUrl !== null)
          await currentPool().closeAndClearPersistence(docName, false, reason);
      },
      renameAndClear: async (fromDocName, toDocName) => {
        if (collabUrl !== null)
          await currentPool().renameAndClearPersistence(fromDocName, toDocName);
      },
      renamePendingDraft: async (fromDocName, toDocName, retarget) => {
        if (collabUrl === null) retarget();
        else await currentPool().renamePendingDraft(fromDocName, toDocName, retarget);
      },
      discardPendingDraft: async (docName) => {
        if (collabUrl !== null) await currentPool().discardPendingDraft(docName);
      },
      openAndActivate: (docName) => {
        if (collabUrl === null) return;
        const p = currentPool();
        p.open(docName);
        p.setActive(docName);
      },
      remapTabs: ({ renamed, renamedFolders, renamedAssets, routeWrite }) =>
        remapTabsForRename(renamed, renamedFolders, renamedAssets, routeWrite),
      closeTabs: (tabIds) => closeTabsAcrossPanes(tabIds, { force: true }),
      currentTabMountKey: (tabId) => keyedRef.current.mountKeys.get(tabId),
      removeDocumentTab: (docName) => {
        const address = docTabId(docName);
        const key = keysRef.current.get(address);
        if (key !== undefined) retireListedKey(address, key);
        const nextWorkspace = transitionEditorWorkspace(workspaceRef.current, {
          type: 'prune-tabs',
          keep: (tabId) => docNameForTabId(tabId) !== docName,
        }).workspace;
        commitWorkspace(nextWorkspace);
      },
      isSkillRelocating,
      remapActiveTargetForRename: (_fromDocName, toDocName) =>
        providerDocNameForPane(focusedPane(workspaceRef.current)) === toDocName,
      clearActiveTargetForRemoval: (docName) => {
        const nextWorkspace = {
          ...workspaceRef.current,
          panes: workspaceRef.current.panes.map((pane) =>
            pane.activeTarget && docNameForNavigationTarget(pane.activeTarget) === docName
              ? { ...pane, activeTarget: null }
              : pane,
          ),
        };
        commitWorkspace(nextWorkspace);
      },
      navigateToDocument: (docName) => {
        if (awaitsListedAddressOf(docName)) return;
        writeAddressOnceListed(
          docName,
          (index) => hashFromListedDocTab(docName, studioDocNamesRef.current, index),
          navigateToWorkspaceHash,
        );
      },
      announceFollowedRename: (fromDocName, toDocName) => {
        toast.show({
          title: followedRenameNotice(fromDocName, toDocName),
          tone: 'info',
          id: toastId(FOLLOWED_RENAME_TOAST_ID),
        });
      },
      navigateHome: () => {
        const focused = focusedPane(workspaceRef.current);
        const home = paneRoute(focused, tabAddressingFor(workspaceRef.current));
        if (home !== null) navigateToWorkspaceHash(home);
      },
      showDocumentDeletedState: (docName) =>
        isNoteWindow() ? markNoteWindowDocDeleted(docName) : false,
    });
  }

  useEffect(() => {
    removalReconcilerRef.current = createRemovalReconciler();
  });

  useEffect(() => followPagesMadeDuringSetup(), []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: pool wiring is scoped to the published pool; callbacks read the live workspace ref.
  useEffect(() => {
    const p = providerPool;
    if (p === null) return;

    const commitSnapshot = () => {
      setSnapshot((current) => {
        const next = takeSnapshot(p);
        return sameSnapshot(current, next) ? current : next;
      });
    };

    commitSnapshot();
    syncPoolToWorkspace(workspaceRef.current);

    p.setOnDraftChangedElsewhere((change) => {
      emitDocumentsChanged(['files']);
      requireRemovalReconciler(removalReconcilerRef.current).reconcileDraftChangedElsewhere(change);
    });

    p.setOnRenameRedirect(({ fromDocName, toDocName, hadOpenProvider, hadSynced }) => {
      const announce = hadSynced && !isExplicitRenameOf(fromDocName);
      beginFollowingRename(fromDocName, currentDocumentIndex());
      emitDocumentsChanged(['files']);
      void (async () => {
        let cleanupError: unknown;
        try {
          await requireRemovalReconciler(removalReconcilerRef.current).reconcileAuthRename({
            fromDocName,
            toDocName,
            announce,
          });
        } catch (err) {
          cleanupError = err;
          console.warn(
            JSON.stringify({
              event: 'removal-cleanup-error',
              kind: 'renamed',
              fromDocName,
              toDocName,
              message: String(err instanceof Error ? err.message : err),
            }),
          );
        }
        endFollowingRename();
        console.info(
          JSON.stringify({
            event: 'removal.cleanup',
            kind: 'renamed',
            fromDocName,
            toDocName,
            hadOpenProvider,
            hadStaleIdb: !hadOpenProvider,
            source: 'auth-rejection',
            errored: cleanupError !== undefined,
          }),
        );
      })();
    });
    const conflictHeldRemoval = createConflictHeldRemoval({
      read: readCloudConflict,
      subscribe: subscribeCloudConflicts,
      reconnect: (docName) =>
        reconnectHeldDocument(p, docName, (name) => {
          recycleAndResync(p, name);
        }),
      remove: (docName, hadOpenProvider) => {
        void (async () => {
          let cleanupError: unknown;
          try {
            await requireRemovalReconciler(removalReconcilerRef.current).reconcileAuthRemoval({
              docName,
            });
          } catch (err) {
            cleanupError = err;
            console.warn(
              JSON.stringify({
                event: 'removal-cleanup-error',
                kind: 'deleted',
                docName,
                message: String(err instanceof Error ? err.message : err),
              }),
            );
          }
          console.info(
            JSON.stringify({
              event: 'removal.cleanup',
              kind: 'deleted',
              fromDocName: docName,
              hadOpenProvider,
              hadStaleIdb: !hadOpenProvider,
              source: 'auth-rejection',
              errored: cleanupError !== undefined,
            }),
          );
        })();
      },
    });
    p.setOnDocDeleted(conflictHeldRemoval.docDeleted);

    p.setOnChange(commitSnapshot);

    if (readOnlyDocument !== undefined)
      return () => {
        p.setOnChange(null);
        p.setOnRenameRedirect(null);
        p.setOnDraftChangedElsewhere(null);
        p.setOnDocDeleted(null);
        conflictHeldRemoval.dispose();
      };

    const stopServerInfoRefresh = startServerInfoRefresh(p);

    const stopOfflinePrefetch =
      getBrowserBrainPrincipal() !== null &&
      (getCloudBrain() !== null || getBrowserBrainId() !== null) &&
      !isNoteWindow()
        ? startBrainOfflinePrefetch(p)
        : null;

    if (import.meta.env.DEV) {
      window.__providerPool = p;
      Object.defineProperty(window, '__activeProvider', {
        get: () => p.getActive()?.provider ?? null,
        configurable: true,
      });
      Object.defineProperty(window, '__activeEditor', {
        get: () => {
          const active = p.getActive();
          if (!active) return null;
          return getEditorForDoc(active.docName);
        },
        configurable: true,
      });
      window.__test_rejectSyncPromise = (docName, kind) => __rejectSyncPromise(docName, kind);
      window.__test_armPendingRejection = (docName, kind) =>
        __test_armPendingRejection(docName, kind);
      window.__test_closeActiveWebSocket = () => {
        const provider = p.getActive()?.provider;
        if (!provider) return false;
        const cfg = provider.configuration as unknown as {
          websocketProvider?: { webSocket?: { close?: () => void } };
        };
        const ws = cfg.websocketProvider?.webSocket;
        if (ws && typeof ws.close === 'function') {
          ws.close();
          return true;
        }
        return false;
      };
    }

    return () => {
      stopServerInfoRefresh();
      stopOfflinePrefetch?.();
      clearRenameFocusIdentity();
      p.setOnChange(null);
      p.setOnRenameRedirect(null);
      p.setOnDraftChangedElsewhere(null);
      p.setOnDocDeleted(null);
      conflictHeldRemoval.dispose();
    };
  }, [providerPool]);
  const { state: principalState, retry: retryPrincipal } = usePrincipalReadiness(
    providerPool,
    readOnlyDocument?.principal,
  );
  const principal = principalState.kind === 'known' ? principalState.principal : null;

  function focusPaneById(paneId: EditorPaneId, updateHash = true) {
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane) return;
    const surfacePane = projectVisibleEditorWorkspace(
      workspaceRef.current,
      visibleTabIdsByPaneRef.current,
    ).panes.find((candidate) => candidate.id === paneId);
    let nextWorkspace = workspaceRef.current;
    if (surfacePane?.activeTabId && surfacePane.activeTabId !== pane.activeTabId) {
      nextWorkspace = transitionEditorWorkspace(nextWorkspace, {
        type: 'activate-tab',
        paneId,
        tabId: surfacePane.activeTabId,
      }).workspace;
    } else if (surfacePane?.activeNewTabId && surfacePane.activeNewTabId !== pane.activeNewTabId) {
      nextWorkspace = updateEditorPane(nextWorkspace, paneId, (candidate) => ({
        ...candidate,
        activeTabId: null,
        activeNewTabId: surfacePane.activeNewTabId,
        activeTarget: null,
      }));
    } else if (nextWorkspace.focusedPaneId === paneId) {
      return;
    }
    commitWorkspace(
      focusEditorPane(
        {
          ...nextWorkspace,
          panes: nextWorkspace.panes.map((candidate) =>
            candidate.id === paneId
              ? paneWithResolvedTarget(candidate, studioDocNamesRef.current)
              : candidate,
          ),
        },
        paneId,
      ),
      updateHash,
    );
  }

  function activateTabInPaneById(paneId: EditorPaneId, tabId: string, updateHash = true) {
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane) return;
    if (!pane.openTabs.includes(tabId)) return;
    commitWorkspace(
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'activate-tab',
        paneId,
        tabId,
      }).workspace,
      updateHash,
    );
  }

  const openDocument = (
    docName: string,
    { disposition = 'permanent' }: Pick<OpenTargetOptions, 'disposition'> = {},
  ) => {
    mark('ok/nav/open-document', { docName, transition: false });
    openTargetWithOptions(
      { kind: 'doc', target: docName, docName },
      { disposition, consumeActiveNewTab: true },
    );
    writeAddressOnceListed(
      docName,
      (index) => hashFromListedDocTab(docName, studioDocNamesRef.current, index),
      navigateToWorkspaceHash,
    );
  };
  const openDocumentTransition = (docName: string) => {
    mark('ok/nav/open-document', { docName, transition: false });
    openDocument(docName);
  };

  function activateOrOpenSurfaceNewTab(
    paneId: EditorPaneId,
    surface: NewTabSurface,
    sidebarActivation: SidebarActivationKind = 'deliberate',
  ) {
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane) return;
    const activeOnSurface =
      pane.activeNewTabId !== null && newTabSurfaceOf(pane.activeNewTabId) === surface
        ? pane.activeNewTabId
        : null;
    const existingTabId =
      activeOnSurface ?? pane.newTabIds.find((tabId) => newTabSurfaceOf(tabId) === surface);
    if (existingTabId) {
      updatePaneState(
        pane.id,
        (current) => ({
          ...current,
          activeNewTabId: existingTabId,
          activeTabId: null,
          activeTarget: null,
        }),
        { updateHash: true, sidebarActivation },
      );
      return;
    }

    const nextNewTabId = `${NEW_TAB_PREFIX_BY_SURFACE[surface]}${nextNewTabOrdinalRef.current}`;
    nextNewTabOrdinalRef.current += 1;
    commitWorkspace(
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'open-new-tab',
        paneId: pane.id,
        tabId: nextNewTabId,
      }).workspace,
      true,
      'push',
      sidebarActivation,
    );
  }

  const openTargetWithOptions = (
    requestedTarget: ResolvedNavigationTarget,
    options: OpenTargetTransitionOptions = {},
    requestedPaneId?: EditorPaneId,
    existingTabBehavior: ExistingTabOpenBehavior = 'activate-owner',
    updateHash = false,
  ) => {
    if (collabUrl === null) return;
    navigationSeqRef.current += 1;
    const pending = pendingSidebarOpen.current;
    if (
      pending !== null &&
      tabIdForNavigationTarget(requestedTarget) === pending.address &&
      (options.itemId === undefined || tabItemKey(pending.address, options.itemId) === pending.key)
    )
      pendingSidebarOpen.current = { ...pending, sequence: navigationSeqRef.current };
    const machineSkill = machineSkillOpen(requestedTarget);
    if (machineSkill?.kind === 'reference') {
      const { stem, name, host, missingPath } = machineSkill;
      const requestSeq = navigationSeqRef.current;
      const requestPool = currentPool();
      void resolveSkillMarkdownPath({
        scope: 'global',
        name,
        stem,
        ...(host ? { host } : {}),
      }).then((resolution) => {
        if (navigationSeqRef.current !== requestSeq) return;
        if (brainPoolRef.current !== requestPool) return;
        if (resolution.kind === 'unavailable') {
          toast.show({
            title: t`Couldn't read the skill files. Try again in a moment.`,
            tone: 'error',
          });
          return;
        }
        openTargetWithOptions(
          skillFileNavigationTarget({
            scope: 'global',
            name,
            path: skillMarkdownPathFor(resolution, missingPath),
            ...(host ? { host } : {}),
          }),
          options,
          requestedPaneId,
          existingTabBehavior,
          updateHash,
        );
      });
      return;
    }
    const target = machineSkill?.kind === 'file' ? machineSkill.target : requestedTarget;
    if (options.preserveActiveTarget && isFocusedVisibleTarget(focusedVisiblePane(), target)) {
      if (options.deliberate !== false) revealEditor();
      return;
    }
    if (options.deliberate !== false) revealEditor();
    const sidebarActivation =
      options.sidebarActivation ?? (options.deliberate === false ? 'automatic' : 'deliberate');
    const paneId = requestedPaneId ?? workspaceRef.current.focusedPaneId;
    const p = currentPool();
    if (target.kind === 'skills') {
      activateOrOpenSurfaceNewTab(paneId, 'files', sidebarActivation);
      return;
    }
    const docName = docNameForNavigationTarget(target);
    const nextTabId = tabIdForNavigationTarget(target);
    if (!nextTabId) return;
    const selectedKey =
      options.itemId === undefined ? undefined : tabItemKey(nextTabId, options.itemId);
    const currentKey = keysRef.current.get(nextTabId);
    if (
      selectedKey !== undefined &&
      selectedKey !== currentKey &&
      (currentKey !== undefined || keyedRef.current.items.byKey.has(selectedKey))
    ) {
      pendingSidebarOpen.current = {
        key: selectedKey,
        address: nextTabId,
        target,
        options,
        paneId: requestedPaneId,
        existingTabBehavior,
        sequence: navigationSeqRef.current,
      };
      requestPageListRefresh();
      return;
    }
    if (docName && target.kind !== 'large-file') {
      const entry = p.open(docName);
      if (!entry) return;
      consumePrewarmClick(docName, entry.poolEventId);
    }
    recordDocumentView(target);
    if (selectedKey !== undefined && currentKey !== selectedKey) {
      keysRef.current = new Map(keysRef.current).set(nextTabId, selectedKey);
      if (listingRef.current?.byAddress.get(nextTabId) !== selectedKey) requestPageListRefresh();
    }

    const transition = transitionEditorWorkspace(workspaceRef.current, {
      type: 'open-target',
      paneId,
      tabId: nextTabId,
      target,
      disposition:
        options.disposition ?? (options.tabBehavior === 'replace-active' ? 'preview' : 'permanent'),
      consumeActiveNewTab: options.consumeActiveNewTab ?? true,
      existingTabBehavior,
    });
    if (transition.replacedPreviewTabId !== null) markTabSessionClosedDuringRestore();
    let nextWorkspace = transition.workspace;
    if (transition.replacedPreviewTabId !== null && brainCapabilities().releaseReplacedPreviewPages)
      closeProvidersWithoutOpenTabs([transition.replacedPreviewTabId], nextWorkspace);
    if (target.kind === 'skill-preview' && target.level) {
      const twins = new Set(
        staleLocalSkillPreviewTwins(
          flattenWorkspaceTabs(nextWorkspace),
          {
            flavor: target.flavor,
            name: target.name,
            subtitle: target.subtitle ?? '',
            level: target.level,
          },
          nextTabId,
        ),
      );
      if (twins.size > 0) {
        markTabSessionClosedDuringRestore();
        for (const paneId of nextWorkspace.panes.map((pane) => pane.id)) {
          const pane = nextWorkspace.panes.find((candidate) => candidate.id === paneId);
          if (!pane) continue;
          const inPane = pane.openTabs.filter((tabId) => twins.has(tabId));
          if (inPane.length === 0) continue;
          nextWorkspace = transitionEditorWorkspace(nextWorkspace, {
            type: 'close-tabs',
            paneId,
            tabIds: inPane,
          }).workspace;
        }
        closeProvidersWithoutOpenTabs(twins, nextWorkspace);
      }
    }
    commitWorkspace(
      nextWorkspace,
      updateHash,
      'push',
      sidebarActivation,
      target.kind === 'doc' && options.fileTreeRow
        ? { row: options.fileTreeRow, docName: target.docName, tabId: nextTabId }
        : undefined,
    );
  };
  const openTarget = (target: ResolvedNavigationTarget, options?: OpenTargetOptions) => {
    openTargetWithOptions(target, options);
  };
  const openTargetInPane = (
    paneId: EditorPaneId,
    target: ResolvedNavigationTarget,
    options?: OpenTargetOptions,
  ) => {
    openTargetWithOptions(target, options, paneId, 'open-in-pane');
  };
  const openTargetTransition = (
    target: ResolvedNavigationTarget,
    options?: OpenTargetTransitionOptions,
  ) => {
    const docName = docNameForNavigationTarget(target);
    mark('ok/nav/open-target', { docName, kind: target.kind, transition: false });
    openTargetWithOptions(target, options);
  };

  const activateTabById = (tabId: string) =>
    activateTabInPaneById(workspaceRef.current.focusedPaneId, tabId);

  const openBlobRunner = () => {
    revealEditor();
    activateOrOpenSurfaceNewTab(workspaceRef.current.focusedPaneId, 'blob-runner');
  };

  const openNewTabInPaneById = (paneId: EditorPaneId) => {
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane) return;
    const prefix = NEW_TAB_PREFIX;
    const nextNewTabId = `${prefix}${nextNewTabOrdinalRef.current}`;
    nextNewTabOrdinalRef.current += 1;
    commitWorkspace(
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'open-new-tab',
        paneId,
        tabId: nextNewTabId,
      }).workspace,
      true,
    );
  };
  const openNewTabById = () => openNewTabInPaneById(workspaceRef.current.focusedPaneId);

  const closeTabInPaneById = (paneId: EditorPaneId, tabId: string) =>
    closeTabsInPaneById(paneId, [tabId]);
  const closeTabById = (tabId: string) =>
    closeTabInPaneById(workspaceRef.current.focusedPaneId, tabId);

  const closeNewTabInPaneById = (paneId: EditorPaneId, tabId: string) => {
    markTabSessionClosedDuringRestore();
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane?.newTabIds.includes(tabId)) return;
    const wasActive = pane.activeNewTabId === tabId;
    const nextWorkspace = returnToOpener(
      paneId,
      new Set([tabId]),
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'close-tabs',
        paneId,
        tabIds: [tabId],
      }).workspace,
    );
    commitWorkspace(nextWorkspace, workspaceRef.current.focusedPaneId === paneId && wasActive);
  };
  const closeNewTabById = (tabId: string) =>
    closeNewTabInPaneById(workspaceRef.current.focusedPaneId, tabId);

  const closeActiveTabOrWindow = (): boolean => {
    const pane = focusedPane(workspaceRef.current);
    const activeNewTab = pane.activeNewTabId;
    if (activeNewTab) {
      closeNewTabInPaneById(pane.id, activeNewTab);
      return true;
    }

    const pinnedTabSet = new Set(pane.pinnedTabIds);
    const openTabSet = new Set(pane.openTabs.filter((id) => !pinnedTabSet.has(id)));
    const activeOpenTab =
      pane.activeTabId && openTabSet.has(pane.activeTabId) ? pane.activeTabId : null;
    const visibleOrder = visibleTabIdsByPaneRef.current.get(pane.id) ?? [];
    const targetTabId = activeOpenTab ?? visibleOrder.find((id) => openTabSet.has(id));
    if (targetTabId) {
      closeTabInPaneById(pane.id, targetTabId);
      return true;
    }

    const newTabSet = new Set(pane.newTabIds);
    const targetNewTabId = visibleOrder.find((id) => newTabSet.has(id));
    if (targetNewTabId) {
      closeNewTabInPaneById(pane.id, targetNewTabId);
      return true;
    }

    const fallbackPane = workspaceRef.current.panes.find(
      (candidate) =>
        candidate.newTabIds.length > 0 ||
        candidate.openTabs.some((tabId) => !candidate.pinnedTabIds.includes(tabId)),
    );
    if (!fallbackPane) return false;
    const fallbackNewTab = fallbackPane.activeNewTabId ?? fallbackPane.newTabIds[0] ?? null;
    if (fallbackNewTab) {
      closeNewTabInPaneById(fallbackPane.id, fallbackNewTab);
      return true;
    }
    const fallbackTab =
      (fallbackPane.activeTabId && !fallbackPane.pinnedTabIds.includes(fallbackPane.activeTabId)
        ? fallbackPane.activeTabId
        : null) ??
      fallbackPane.openTabs.find((tabId) => !fallbackPane.pinnedTabIds.includes(tabId));
    if (!fallbackTab) return false;
    closeTabInPaneById(fallbackPane.id, fallbackTab);
    return true;
  };

  function activateNewTabInPaneById(paneId: EditorPaneId, tabId: string) {
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane?.newTabIds.includes(tabId)) return;
    commitWorkspace(
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'activate-tab',
        paneId,
        tabId,
      }).workspace,
      true,
    );
  }

  function pinTabInPaneById(paneId: EditorPaneId, tabId: string) {
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane?.openTabs.includes(tabId)) return;
    commitWorkspace(
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'pin-tab',
        paneId,
        tabId,
      }).workspace,
    );
  }

  function unpinTabInPaneById(paneId: EditorPaneId, tabId: string) {
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane?.pinnedTabIds.includes(tabId)) return;
    markTabSessionClosedDuringRestore();
    commitWorkspace(
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'unpin-tab',
        paneId,
        tabId,
      }).workspace,
    );
  }

  function reorderTabsInPaneById(
    paneId: EditorPaneId,
    newOrder: readonly string[],
    draggedTabId: string,
  ) {
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane) return;
    const known = new Set([...pane.openTabs, ...pane.newTabIds]);
    const seed = newOrder.filter((tabId) => known.has(tabId));
    for (const tabId of [...pane.openTabs, ...pane.newTabIds]) {
      if (!seed.includes(tabId)) seed.push(tabId);
    }
    visibleTabIdsByPaneRef.current.set(paneId, seed);
    setVisibleTabIdsByPane(new Map(visibleTabIdsByPaneRef.current));
    const openOrder = seed.filter((tabId) => pane.openTabs.includes(tabId));
    const newTabOrder = seed.filter((tabId) => pane.newTabIds.includes(tabId));
    const reordered = transitionEditorWorkspace(workspaceRef.current, {
      type: 'reorder-tabs',
      paneId,
      tabIds: openOrder,
      draggedTabId,
    }).workspace;
    commitWorkspace({
      ...reordered,
      panes: reordered.panes.map((candidate) =>
        candidate.id === paneId ? { ...candidate, newTabIds: newTabOrder } : candidate,
      ),
    });
  }

  function moveTabToPaneById(tabId: string, targetPaneId: EditorPaneId, targetIndex: number) {
    const sourcePane = workspaceRef.current.panes.find(
      (pane) => pane.openTabs.includes(tabId) || pane.newTabIds.includes(tabId),
    );
    const targetPane = workspaceRef.current.panes.find((pane) => pane.id === targetPaneId);
    if (!sourcePane || !targetPane) return;
    const targetOrder = reconcileVisibleTabOrder(
      visibleTabIdsByPaneRef.current.get(targetPaneId) ?? [],
      targetPane.openTabs,
      targetPane.newTabIds,
    ).filter((candidate) => candidate !== tabId);
    const visibleTargetIndex = Math.max(0, Math.min(targetIndex, targetOrder.length));
    const targetBucket = sourcePane.newTabIds.includes(tabId)
      ? targetPane.newTabIds
      : targetPane.openTabs;
    const targetBucketIndex = tabBucketIndexForVisibleInsertion(
      targetOrder,
      targetBucket,
      visibleTargetIndex,
    );
    const nextWorkspace = transitionEditorWorkspace(workspaceRef.current, {
      type: 'move-tab',
      tabId,
      paneId: targetPaneId,
      index: targetBucketIndex,
    }).workspace;
    if (sourcePane.id !== targetPaneId) {
      visibleTabIdsByPaneRef.current.set(
        sourcePane.id,
        reconcileVisibleTabOrder(
          visibleTabIdsByPaneRef.current.get(sourcePane.id) ?? [],
          sourcePane.openTabs,
          sourcePane.newTabIds,
        ).filter((candidate) => candidate !== tabId),
      );
      targetOrder.splice(visibleTargetIndex, 0, tabId);
      visibleTabIdsByPaneRef.current.set(targetPaneId, targetOrder);
    }
    commitWorkspace(nextWorkspace, true);
  }

  function splitTabById(
    tabId: string,
    targetPaneId: EditorPaneId,
    side: PaneSide,
  ): EditorPaneId | null {
    const sourcePane = workspaceRef.current.panes.find(
      (pane) => pane.openTabs.includes(tabId) || pane.newTabIds.includes(tabId),
    );
    if (!sourcePane) return null;
    const newPaneId = createPaneId();
    const nextWorkspace = transitionEditorWorkspace(workspaceRef.current, {
      type: 'split-tab',
      tabId,
      paneId: targetPaneId,
      side,
      newPaneId,
    }).workspace;
    const newPane = nextWorkspace.panes.find((pane) => pane.id === newPaneId);
    if (!newPane) return null;
    visibleTabIdsByPaneRef.current.set(
      sourcePane.id,
      reconcileVisibleTabOrder(
        visibleTabIdsByPaneRef.current.get(sourcePane.id) ?? [],
        sourcePane.openTabs,
        sourcePane.newTabIds,
      ).filter((candidate) => candidate !== tabId),
    );
    visibleTabIdsByPaneRef.current.set(newPane.id, [tabId]);
    commitWorkspace(nextWorkspace, true);
    return newPane.id;
  }

  function moveTabToNewPaneById(tabId: string, side: PaneSide): EditorPaneId | null {
    const owner = findPaneOwningTab(workspaceRef.current, tabId);
    if (!owner) return null;
    return splitTabById(tabId, owner.id, side);
  }

  function resizeEditorPanes(sizesByPane: ReadonlyMap<EditorPaneId, number>) {
    if (sizesByPane.size === 0) return;
    commitWorkspace(
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'resize-panes',
        sizes: workspaceRef.current.panes.map((pane) => sizesByPane.get(pane.id) ?? pane.size),
      }).workspace,
    );
  }

  function promoteTabInPaneById(paneId: EditorPaneId, tabId: string) {
    commitWorkspace(
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'promote-preview',
        paneId,
        tabId,
      }).workspace,
    );
  }

  function promoteAllPreviewTabs() {
    commitWorkspace(
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'promote-all-previews',
      }).workspace,
    );
  }

  function promotePreviewTab(tabId: string) {
    const owner = findPaneOwningTab(workspaceRef.current, tabId);
    if (!owner || owner.previewTabId !== tabId) return;
    promoteTabInPaneById(owner.id, tabId);
  }

  useEffect(
    () => subscribePreviewTabPromotion(promotePreviewTab),
    [
      // biome-ignore lint/correctness/useExhaustiveDependencies: promotePreviewTab is render-bound (React Compiler is on, so useCallback is not an option here); re-subscribing keeps the listener reading current workspace state, and the unsubscribe is identity-checked so the churn can't drop a live registration.
      promotePreviewTab,
    ],
  );

  useEffect(() => {
    return subscribeLocalMenuAction(['close-active-tab-or-window'], () => {
      if (editorMenuWithheld()) return;
      guardCommentDraftNavigation(() => {
        revealEditorBeforeActing();
        if (!closeActiveTabOrWindow()) window.close();
      })();
    });
  }, [
    // biome-ignore lint/correctness/useExhaustiveDependencies: closeActiveTabOrWindow is render-bound; re-subscribing keeps the menu handler fresh for current tab state.
    closeActiveTabOrWindow,
  ]);

  useEffect(() => installCommentDraftUnloadHandler(), []);

  const activeDocName = providerDocNameForPane(surfacePane);
  const activeProvider =
    snapshot.activeDocName === activeDocName
      ? snapshot.activeProvider
      : (snapshot.poolEntries.find((entry) => entry.docName === activeDocName)?.provider ?? null);
  const value: DocumentContextValue = {
    readOnlyDocument,
    collaborationSession,
    providerPool,
    principal,
    principalState,
    retryPrincipal,
    activeTarget: surfacePane.activeTarget,
    activeTabId: surfacePane.activeTabId,
    isAutomaticSidebarActivation,
    activeDocName,
    activeProvider,
    workspace,
    panes: surfaceWorkspace.panes,
    focusedPaneId: surfaceWorkspace.focusedPaneId,
    fileTreeOpenFocus,
    focusPane: focusPaneById,
    activateTabInPane: activateTabInPaneById,
    activateNewTabInPane: activateNewTabInPaneById,
    openNewTabInPane: openNewTabInPaneById,
    closeTabInPane: closeTabInPaneById,
    closeTabsInPane: closeTabsInPaneById,
    closeNewTabInPane: closeNewTabInPaneById,
    pinTabInPane: pinTabInPaneById,
    unpinTabInPane: unpinTabInPaneById,
    reorderTabsInPane: reorderTabsInPaneById,
    moveTabToPane: moveTabToPaneById,
    splitTab: splitTabById,
    moveTabToNewPane: moveTabToNewPaneById,
    resizePanes: resizeEditorPanes,
    openTabs,
    tabMountKeys: keyed.mountKeys,
    pinnedTabIds,
    visibleTabIdsByPane,
    previewTabIdsByPane,
    visibleTabIds,
    tabSessionLoaded,
    syncState: snapshot.syncState,
    serverRestartRecovery: snapshot.serverRestartRecovery,
    poolEntries: snapshot.poolEntries,
    openDocument,
    openDocumentTransition,
    openTarget,
    openTargetInPane,
    openTargetTransition,
    promoteTabInPane: promoteTabInPaneById,
    promoteAllPreviewTabs,
    clearTarget: (sidebarActivation) => {
      const pane = focusedPane(workspaceRef.current);
      if (pane.activeNewTabId !== null) return;
      if (pane.openTabs.length === 0 && pane.newTabIds.length === 0) return;
      activateOrOpenSurfaceNewTab(pane.id, 'files', sidebarActivation);
    },
    closeDocument: (docName: string) => {
      markTabSessionClosedDuringRestore();
      const focusedWasClosed =
        providerDocNameForPane(focusedPane(workspaceRef.current)) === docName;
      const nextWorkspace = transitionEditorWorkspace(workspaceRef.current, {
        type: 'prune-tabs',
        keep: (tabId) => docNameForTabId(tabId) !== docName,
      }).workspace;
      if (collabUrl !== null) currentPool().close(docName);
      commitWorkspace(nextWorkspace, focusedWasClosed);
    },
    closeActiveTabOrWindow,
    closeTab: closeTabById,
    pinTab: (tabId: string) => pinTabInPaneById(workspaceRef.current.focusedPaneId, tabId),
    unpinTab: (tabId: string) => unpinTabInPaneById(workspaceRef.current.focusedPaneId, tabId),
    activateTab: activateTabById,
    reorderTabs: (newOrder: readonly string[], draggedTabId: string) =>
      reorderTabsInPaneById(workspaceRef.current.focusedPaneId, newOrder, draggedTabId),
    newTabIds: surfacePane.newTabIds,
    activeNewTabId: surfacePane.activeNewTabId,
    isNewTabActive: surfacePane.activeNewTabId !== null,
    openNewTab: openNewTabById,
    openBlobRunner,
    activateNewTab: (tabId: string) =>
      activateNewTabInPaneById(workspaceRef.current.focusedPaneId, tabId),
    closeNewTab: closeNewTabById,
    reopenClosedTab: () => {
      const stack = [...recentlyClosedTabsRef.current];
      while (stack.length > 0) {
        const closed = stack.shift();
        if (!closed) continue;
        if (findPaneOwningTab(workspaceRef.current, closed.tabId)) {
          recentlyClosedTabsRef.current = stack;
          continue;
        }
        const targetPane =
          workspaceRef.current.panes.find((pane) => pane.id === closed.paneId) ??
          focusedPane(workspaceRef.current);
        recentlyClosedTabsRef.current = stack;
        const closedTab = parseEditorTabId(closed.tabId);
        const target =
          closedTab.kind === 'doc'
            ? docNavigationTarget(closedTab.docName, closed.view)
            : resolvedTargetForTabId(closed.tabId, studioDocNamesRef.current);
        recordDocumentView(target);
        commitWorkspace(
          transitionEditorWorkspace(workspaceRef.current, {
            type: 'open-target',
            paneId: targetPane.id,
            tabId: closed.tabId,
            target,
            disposition: 'permanent',
            consumeActiveNewTab: false,
          }).workspace,
          true,
        );
        return;
      }
      recentlyClosedTabsRef.current = [];
    },
    closeTabs: closeTabsAcrossPanes,
    remapTabIds,
    getCommittedWorkspace: () => workspaceRef.current,
    getFocusedRoute: () =>
      paneRoute(focusedVisiblePane(), tabAddressingFor(workspaceRef.current)) ?? currentRoute(),
    documentViewOf: (docName: string) =>
      documentViewOfTarget(recordedDocTarget(docName, studioDocNamesRef.current)),
    hasCommittedTab: (tabId) => flattenWorkspaceTabs(workspaceRef.current).includes(tabId),
    syncOpenTabsWithKnownTargets: ({
      index = currentDocumentIndex(),
      pages,
      folderPaths,
      assetPaths,
      filePaths,
      pageExtensions,
    }) => {
      const { tabItems } = index;
      const awaitingRedirect = new Set<string>();
      if (tabItems !== undefined) {
        const newListing = listingRef.current !== tabItems;
        const restoring = listingRef.current === undefined;
        const routed = restoring ? tabIdFromHash(currentRoute(), index) : null;
        const pool = collabUrl !== null ? currentPool() : null;
        for (const [address, key] of retiredListingKeysRef.current)
          if (tabItems.byAddress.get(address) !== key)
            retiredListingKeysRef.current.delete(address);
        listingRef.current = tabItems;
        const changes = new Map<string, string | null>();
        const carries: ListedEditCarry[] = [];
        for (const [address, key] of keysRef.current) {
          const next = tabItems.byKey.get(key);
          if (next === address) continue;
          if (carryingTabKeysRef.current.has(key)) {
            const carryingDocName = docNameForTabId(address);
            if (carryingDocName !== null) awaitingRedirect.add(carryingDocName);
            continue;
          }
          const saved = restoring && savedKeysRef.current.get(address) === key;
          if (
            saved &&
            routed === address &&
            next === undefined &&
            tabItems.byAddress.has(address)
          ) {
            const remaining = new Map(keysRef.current);
            remaining.delete(address);
            keysRef.current = remaining;
            continue;
          }
          const docName = docNameForTabId(address);
          if (!saved && pool !== null && docName !== null && pool.canFollowListedChange(docName)) {
            const applyListing = () => {
              if (pool.isDisposed || keysRef.current.get(address) !== key) return;
              const current = listingRef.current?.byKey.get(key) ?? null;
              if (current === address) return;
              remapTabIds((tab) => (tab === address ? current : tab), {
                preservePreview: true,
                routeWrite: 'replace-or-keep',
              });
              closeProvidersWithoutOpenTabs([address], workspaceRef.current);
            };
            const localId = pool.localDocumentId(docName);
            const editCarry = (): ListedEditCarry | null => {
              const id = pool.localDocumentId(docName);
              if (next === undefined || id === null || tabItemKey(address, id) !== key) return null;
              return { address, key, docName, to: next };
            };
            if (
              !tabItems.byAddress.has(address) &&
              (localId === null || tabItemKey(address, localId) === key) &&
              pool.waitForRedirect(docName, () => {
                if (
                  keysRef.current.get(address) !== key ||
                  listingRef.current?.byKey.get(key) !== next ||
                  carryingTabKeysRef.current.has(key)
                )
                  return;
                const carry = editCarry();
                if (carry === null) applyListing();
                else carryListedEdits(pool, [carry]);
              })
            ) {
              awaitingRedirect.add(docName);
              continue;
            }
            const carry = editCarry();
            if (carry !== null) {
              carries.push(carry);
              awaitingRedirect.add(docName);
              continue;
            }
          }
          if (newListing) changes.set(address, next ?? null);
        }
        if (pool !== null && carries.length > 0) carryListedEdits(pool, carries);
        if (changes.size > 0) {
          const remap = (address: string) =>
            changes.has(address) ? (changes.get(address) ?? null) : address;
          remapTabIds(remap, {
            preservePreview: true,
            routeWrite: 'replace-or-keep',
            openRoute:
              routed !== null && changes.has(routed) && tabItems.byAddress.has(routed)
                ? routed
                : undefined,
          });
          closeProvidersWithoutOpenTabs(changes.keys(), workspaceRef.current);
        }
        const promoted = keyWorkspace(
          workspaceRef.current,
          keysRef.current,
          listedTabKey,
          keyedRef.current,
        );
        if (promoted.items.byAddress.size > keysRef.current.size) {
          keyedRef.current = promoted;
          keysRef.current = promoted.items.byAddress;
          setWorkspaceCommit((current) => ({ ...current, keyed: promoted }));
        }
        openConfirmedSidebarSelection();
      }
      const allOpenTabs = flattenWorkspaceTabs(workspaceRef.current);
      const storedFileDocNames =
        pageExtensions === undefined
          ? undefined
          : syncOpenedDocumentKinds(allOpenTabs, { pageExtensions, assetPaths, filePaths });
      refreshPersistedTextTabIds(workspaceRef.current);
      const missingDocNames = new Set(
        workspaceRef.current.panes.flatMap((pane) =>
          pane.activeTarget?.kind === 'missing' ? [pane.activeTarget.target] : [],
        ),
      );
      const routedPath = docPathFromHash(currentRoute());
      const keepHashDocName =
        docNameFromHash(currentRoute(), currentDocumentIndex()) ??
        (routedPath === null
          ? null
          : (openDocNamesByListedPathRef.current.get(routedPath) ?? newPageNameAt(routedPath)));
      const keepFolderPaths = new Set(
        workspaceRef.current.panes.flatMap((pane) =>
          pane.activeTarget?.kind === 'folder' ? [pane.activeTarget.folderPath] : [],
        ),
      );
      const awaitingCreate = collabUrl === null ? [] : currentPool().docNamesAwaitingCreate();
      const knownTargets = {
        pages: new Set([...pages, ...missingDocNames, ...awaitingCreate, ...awaitingRedirect]),
        folderPaths,
        assetPaths,
        filePaths,
        keepMissingDocName: null,
        keepHashDocName,
        keepFolderPaths,
        keepAssetPaths: new Set([
          ...currentCloudUploadOwnedPaths(),
          ...currentAssetUploadPaths(),
          ...currentSettledAssetRows(),
        ]),
        storedFileDocNames,
      };
      const reconciledTabIds = new Map(
        allOpenTabs.map((tabId) => [tabId, reconcileTabWithKnownTargets(tabId, knownTargets)]),
      );
      const staleTabIds = allOpenTabs.filter((tabId) => reconciledTabIds.get(tabId) !== tabId);
      if (staleTabIds.length === 0) return;
      markTabSessionClosedDuringRestore();

      const reconcile = (tabId: string) => reconciledTabIds.get(tabId) ?? null;
      const closedTabIds = staleTabIds.filter((tabId) => reconcile(tabId) === null);
      emitDiagnosticBreadcrumb(LISTING_TAB_PRUNE_BREADCRUMB, {
        closedTabCount: closedTabIds.length,
        closedAssetTabCount: closedTabIds.filter(
          (tabId) => parseEditorTabId(tabId).kind === 'asset',
        ).length,
        remappedTabCount: staleTabIds.length - closedTabIds.length,
        keptUploadPathCount: knownTargets.keepAssetPaths.size,
      });
      for (const [paneId, order] of visibleTabIdsByPaneRef.current) {
        visibleTabIdsByPaneRef.current.set(
          paneId,
          order.flatMap((tabId) =>
            reconciledTabIds.has(tabId) ? (reconcile(tabId) ?? []) : [tabId],
          ),
        );
      }
      const focusedActiveTabId = focusedPane(workspaceRef.current).activeTabId;
      const addressFollowsReplacedTab =
        focusedActiveTabId !== null &&
        reconcile(focusedActiveTabId) !== focusedActiveTabId &&
        addressFollowsTab(
          focusedActiveTabId,
          currentRoute(),
          tabAddressingFor(workspaceRef.current),
        );
      tabOpenerByPaneRef.current = remapTabOpeners(tabOpenerByPaneRef.current, (tabId) =>
        reconciledTabIds.has(tabId) ? reconcile(tabId) : tabId,
      );
      const nextWorkspace = transitionEditorWorkspace(workspaceRef.current, {
        type: 'remap-tabs',
        remap: reconcile,
      }).workspace;
      closeProvidersWithoutOpenTabs(staleTabIds, nextWorkspace);
      selectAutomatically(() =>
        commitWorkspace(nextWorkspace, addressFollowsReplacedTab, 'push', 'automatic'),
      );
    },
    reconcileLocalRename: (input) => createRemovalReconciler().reconcileLocalRename(input),
    reconcileLocalRemoval: (input) => createRemovalReconciler().reconcileLocalRemoval(input),
    reconcileLocalDraftRename: (mapping) =>
      createRemovalReconciler().reconcileLocalDraftRename(mapping),
    reconcileLocalDraftDiscard: (input) =>
      createRemovalReconciler().reconcileLocalDraftDiscard(input),
    recycleDocument: (docName: string) => {
      if (collabUrl === null) return;
      return recycleAndResync(currentPool(), docName);
    },
    prewarm: (docName: string): string | null => {
      if (collabUrl === null) return null;
      const p = currentPool();
      const entry = p.prewarm(docName);
      return entry?.poolEventId ?? null;
    },
    systemProvider,
    setSystemProvider,
    updateServerInstanceId: (id: string | null) => {
      if (collabUrl === null) return;
      const p = currentPool();
      p.setExpectedServerInstanceId(id);
    },
    observeDiskAck: (docName: string, sv: Uint8Array) => {
      if (collabUrl === null) return;
      const p = currentPool();
      p.observeDiskAck(docName, sv);
    },
    refreshServerInfo: async () => {
      if (collabUrl === null) return;
      const p = currentPool();
      await refreshServerInfo(p);
    },
    collabUrl,
    collabTerminal,
    collabLastError,
    retryCollab,
  };

  const navigation = { ...value };
  value.splitTab = (...args) => guardCommentDraftNavigationResult(splitTabById)(...args);
  value.moveTabToNewPane = (...args) =>
    guardCommentDraftNavigationResult(moveTabToNewPaneById)(...args);
  value.focusPane = (...args) => guardCommentDraftNavigation(navigation.focusPane)(...args);
  value.activateTabInPane = (...args) =>
    guardCommentDraftNavigation(navigation.activateTabInPane)(...args);
  value.activateNewTabInPane = (...args) =>
    guardCommentDraftNavigation(navigation.activateNewTabInPane)(...args);
  value.openNewTabInPane = (...args) =>
    guardCommentDraftNavigation(navigation.openNewTabInPane)(...args);
  value.closeTabInPane = (...args) =>
    guardCommentDraftNavigation(navigation.closeTabInPane)(...args);
  value.closeTabsInPane = (...args) =>
    guardCommentDraftNavigation(navigation.closeTabsInPane)(...args);
  value.closeNewTabInPane = (...args) =>
    guardCommentDraftNavigation(navigation.closeNewTabInPane)(...args);
  value.moveTabToPane = (...args) => guardCommentDraftNavigation(navigation.moveTabToPane)(...args);
  value.openDocument = (...args) => guardCommentDraftNavigation(navigation.openDocument)(...args);
  value.openDocumentTransition = (...args) =>
    guardCommentDraftNavigation(navigation.openDocumentTransition)(...args);
  value.openTarget = (...args) => guardCommentDraftNavigation(navigation.openTarget)(...args);
  value.openTargetInPane = (...args) =>
    guardCommentDraftNavigation(navigation.openTargetInPane)(...args);
  value.openTargetTransition = (target, options) => {
    if (options?.preserveActiveTarget && isFocusedVisibleTarget(focusedVisiblePane(), target)) {
      if (options.deliberate !== false) revealEditor();
      return;
    }
    guardCommentDraftNavigation(navigation.openTargetTransition)(target, options);
  };
  value.clearTarget = (...args) => guardCommentDraftNavigation(navigation.clearTarget)(...args);
  value.closeDocument = (...args) => guardCommentDraftNavigation(navigation.closeDocument)(...args);
  value.closeTab = (...args) => guardCommentDraftNavigation(navigation.closeTab)(...args);
  value.activateTab = (...args) => guardCommentDraftNavigation(navigation.activateTab)(...args);
  value.openNewTab = (...args) => guardCommentDraftNavigation(navigation.openNewTab)(...args);
  value.openBlobRunner = (...args) =>
    guardCommentDraftNavigation(navigation.openBlobRunner)(...args);
  value.activateNewTab = (...args) =>
    guardCommentDraftNavigation(navigation.activateNewTab)(...args);
  value.closeNewTab = (...args) => guardCommentDraftNavigation(navigation.closeNewTab)(...args);
  value.reopenClosedTab = (...args) =>
    guardCommentDraftNavigation(navigation.reopenClosedTab)(...args);
  value.closeTabs = (...args) => guardCommentDraftNavigation(navigation.closeTabs)(...args);
  value.closeActiveTabOrWindow = () => {
    if (!hasCommentDraftFlushers()) return closeActiveTabOrWindow();
    guardCommentDraftNavigation(() => {
      if (!closeActiveTabOrWindow()) window.close();
    })();
    return true;
  };

  if (
    collabUrl !== null &&
    (brainSession === null ||
      brainSession.url !== collabUrl ||
      brainSession.principalId !== browserPrincipalId)
  )
    return null;
  return (
    <DocumentContext value={value}>
      <CollaborationSessionContext value={collaborationSession}>
        {children}
      </CollaborationSessionContext>
    </DocumentContext>
  );
}

export function useOptionalDocumentContext() {
  return use(DocumentContext);
}

export function useOpenBlobRunner(): (() => void) | null {
  return use(DocumentContext)?.openBlobRunner ?? null;
}

export function useDocumentContext(): DocumentContextValue {
  const ctx = use(DocumentContext);
  if (!ctx) {
    throw new Error('useDocumentContext must be used within <DocumentProvider />');
  }
  return ctx;
}

export function useDocumentTransition(): {
  openDocumentTransition: (docName: string) => void;
  openTargetTransition: (
    target: ResolvedNavigationTarget,
    options?: OpenTargetTransitionOptions,
  ) => void;
} {
  const { openDocumentTransition, openTargetTransition } = useDocumentContext();
  return { openDocumentTransition, openTargetTransition };
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    if (typeof window !== 'undefined') {
      try {
        delete (window as { __providerPool?: unknown }).__providerPool;
        delete (window as { __activeProvider?: unknown }).__activeProvider;
        delete (window as { __activeEditor?: unknown }).__activeEditor;
        delete (window as { __test_rejectSyncPromise?: unknown }).__test_rejectSyncPromise;
        delete (window as { __test_armPendingRejection?: unknown }).__test_armPendingRejection;
        delete (window as { __test_closeActiveWebSocket?: unknown }).__test_closeActiveWebSocket;
      } catch {}
    }
  });
}
