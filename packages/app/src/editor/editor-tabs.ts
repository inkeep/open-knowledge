import {
  isManagedArtifactRoom,
  MANAGED_ARTIFACT_SCOPES,
  parseBrainSkillBundleDoc,
  parseExternalSkillPath,
  parseManagedArtifactName,
} from '@inkeep/openknowledge-core/constants/cc1';
import type { OkDesktopWindowKind } from '@inkeep/openknowledge-core/desktop-bridge';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import type {
  DocumentListEntry,
  RenamedAssetMapping,
  RenamedDocMapping,
  SkillScope,
} from '@inkeep/openknowledge-core/schemas/api';
import { randomUUID } from '@inkeep/openknowledge-core/utils/random-uuid';
import { resolveName } from '@inkeep/openknowledge-core/utils/target-namespace';
import { documentEditorKind, isListedTextDocument } from '@/components/document-editor-kind';
import { boardAssetOpensAsDocument, brainCapabilities } from '@/lib/brain-capabilities';
import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';
import {
  decodeSkillPreviewSegments,
  encodeSkillPreviewSegments,
  type SkillPreviewFlavor,
  type SkillPreviewHashTarget,
} from '@/lib/doc-hash';
import { isPagePath, pageExtensionOf } from '@/lib/listed-entry';
import { parseBrainSkillContentPath } from '@/lib/managed-artifact-doc-name';
import { skillDisplayName } from '@/lib/skill-scope';
import type { DocumentIndex } from './document-index';
import {
  type EditorWorkspaceState,
  type PersistedEditorPane,
  parsePersistedEditorWorkspace,
  persistEditorWorkspace,
  type RecordedTabIds,
} from './editor-panes';

function isSkillScope(value: string): value is SkillScope {
  return (MANAGED_ARTIFACT_SCOPES as readonly string[]).includes(value);
}

export interface EditorTabSessionState {
  updatedAt: string | null;
  panes: PersistedEditorPane[];
  focusedPaneId: string;
  activeDocumentPath?: DocumentPath;
  tabAddresses?: Record<string, string>;
}

function emptyTabSessionState(): EditorTabSessionState {
  return sessionStateFromWorkspace(parsePersistedEditorWorkspace(null), null);
}

export interface RenamedFolderMapping {
  fromPath: string;
  toPath: string;
}

interface KnownTabTargets {
  pages: ReadonlySet<string>;
  folderPaths: ReadonlySet<string>;
  assetPaths: ReadonlySet<string>;
  filePaths?: ReadonlySet<string>;
  keepMissingPath?: string | null;
  keepHashPath?: string | null;
  keepFolderPaths?: ReadonlySet<string>;
  keepAssetPaths?: ReadonlySet<string>;
}

const NO_PATHS: ReadonlySet<string> = new Set<string>();
const EDITOR_TAB_SESSION_BASE = 'editor-tabs-v3';
const FOLDER_TAB_PREFIX = '\u0000folder:';
const ASSET_TAB_PREFIX = '\u0000asset:';
const SKILL_FILE_TAB_PREFIX = '\u0000skill-file:';
const SKILL_PREVIEW_TAB_PREFIX = '\u0000skill-preview:';

function canonicalTabId(tabId: string): string {
  const parsed = parseEditorTabId(tabId);
  if (parsed.kind === 'asset' && boardAssetOpensAsDocument(parsed.assetPath)) {
    return docTabId(parsed.assetPath);
  }
  return tabId;
}

function canonicalTabIdList(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((item) => (typeof item === 'string' ? canonicalTabId(item) : item));
}

function repairPersistedTabIds(record: Record<string, unknown>): Record<string, unknown> {
  const repaired: Record<string, unknown> = { ...record };
  if (Array.isArray(record.panes)) {
    repaired.panes = record.panes.map((pane) => {
      if (typeof pane !== 'object' || pane === null) return pane;
      const entry = pane as Record<string, unknown>;
      return {
        ...entry,
        openTabs: canonicalTabIdList(entry.openTabs),
        pinnedTabIds: canonicalTabIdList(entry.pinnedTabIds),
        textTabIds: canonicalTabIdList(entry.textTabIds),
        studioTabIds: canonicalTabIdList(entry.studioTabIds),
        activeTabId:
          typeof entry.activeTabId === 'string'
            ? canonicalTabId(entry.activeTabId)
            : entry.activeTabId,
      };
    });
  }
  return repaired;
}

function isValidTabId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\u0000doc-tab:')) {
    return false;
  }
  const base = value;
  if (base.startsWith(FOLDER_TAB_PREFIX)) return true;
  if (base.startsWith(ASSET_TAB_PREFIX)) return base.length > ASSET_TAB_PREFIX.length;
  if (base.startsWith(SKILL_FILE_TAB_PREFIX)) return parseSkillFileTabBody(base) !== null;
  if (base.startsWith(SKILL_PREVIEW_TAB_PREFIX)) return parseSkillPreviewTabBody(base) !== null;
  return true;
}

export interface SkillFileTabTarget {
  scope: SkillScope;
  name: string;
  path: string;
  host?: string;
}

const SKILL_FILE_TAB_HOST_SEP = ':';

export function skillFileTabId(target: SkillFileTabTarget): string {
  const named =
    target.host === undefined
      ? target.name
      : `${target.name}${SKILL_FILE_TAB_HOST_SEP}${target.host}`;
  return `${SKILL_FILE_TAB_PREFIX}${target.scope}/${named}/${target.path}`;
}

function parseSkillFileTabBody(base: string): SkillFileTabTarget | null {
  if (!base.startsWith(SKILL_FILE_TAB_PREFIX)) return null;
  const body = base.slice(SKILL_FILE_TAB_PREFIX.length);
  const segments = body.split('/');
  if (segments.length < 3) return null;
  const [scope, named, ...rest] = segments;
  const path = rest.join('/');
  if (!scope || !named || !path || !isSkillScope(scope)) return null;
  const sep = named.indexOf(SKILL_FILE_TAB_HOST_SEP);
  const name = sep === -1 ? named : named.slice(0, sep);
  const host = sep === -1 ? undefined : named.slice(sep + 1);
  if (!name) return null;
  return { scope, name, path, ...(host ? { host } : {}) };
}

export function skillPreviewTabId(target: SkillPreviewHashTarget): string {
  return `${SKILL_PREVIEW_TAB_PREFIX}${encodeSkillPreviewSegments(target)}`;
}

export function staleLocalSkillPreviewTwins(
  openTabs: readonly string[],
  opened: { flavor: SkillPreviewFlavor; name: string; subtitle: string; level: SkillScope },
  openedTabId: string,
): string[] {
  if (opened.flavor === 'explore') return [];
  return openTabs.filter((id) => {
    if (id === openedTabId) return false;
    const tab = parseEditorTabId(id);
    return (
      tab.kind === 'skill-preview' &&
      tab.flavor === opened.flavor &&
      tab.name === opened.name &&
      tab.subtitle === opened.subtitle &&
      tab.level === opened.level
    );
  });
}

export function findLocalSkillPreviewTabId(
  openTabs: readonly string[],
  flavor: Extract<SkillPreviewFlavor, 'builtin' | 'detected' | 'foreign' | 'linked'>,
  name: string,
  subtitle: string,
  scope: SkillScope,
): string | null {
  for (const id of openTabs) {
    const tab = parseEditorTabId(id);
    if (
      tab.kind === 'skill-preview' &&
      tab.flavor === flavor &&
      tab.name === name &&
      tab.subtitle === subtitle &&
      tab.level === scope
    ) {
      return id;
    }
  }
  return null;
}

function parseSkillPreviewTabBody(base: string): SkillPreviewHashTarget | null {
  if (!base.startsWith(SKILL_PREVIEW_TAB_PREFIX)) return null;
  return decodeSkillPreviewSegments(base.slice(SKILL_PREVIEW_TAB_PREFIX.length));
}

export function docTabId(documentPath: string): string {
  return documentPath;
}

export function folderTabId(folderPath: string): string {
  return `${FOLDER_TAB_PREFIX}${folderPath}`;
}

export function assetTabId(assetPath: string): string {
  return `${ASSET_TAB_PREFIX}${assetPath}`;
}

const ITEM_PREFIX = '\u0000item:';

export interface TabItems {
  readonly byKey: ReadonlyMap<string, string>;
  readonly byAddress: ReadonlyMap<string, string>;
}

export function tabItemKey(address: string, itemId: string): string {
  return `${ITEM_PREFIX}${parseEditorTabId(address).kind}:${itemId}`;
}

export function listedTabItems(
  entries: readonly Pick<
    DocumentListEntry,
    'kind' | 'path' | 'documentPath' | 'docId' | 'assetId' | 'folderId'
  >[],
): TabItems {
  const byKey = new Map<string, string>();
  const byAddress = new Map<string, string>();
  function add(id: string, address: string) {
    const key = tabItemKey(address, id);
    byKey.set(key, address);
    byAddress.set(address, key);
  }
  for (const entry of entries) {
    if (entry.kind === 'document' && entry.docId && entry.documentPath) {
      add(entry.docId, docTabId(entry.documentPath));
    } else if (entry.kind === 'folder' && entry.folderId !== undefined) {
      add(entry.folderId, folderTabId(entry.path));
    } else if (entry.kind === 'asset' && entry.assetId) {
      add(entry.assetId, canonicalTabId(assetTabId(entry.path)));
    }
  }
  return { byKey, byAddress };
}

export interface KeyedWorkspace {
  readonly workspace: EditorWorkspaceState;
  readonly items: TabItems;
  readonly mountKeys: ReadonlyMap<string, string>;
}

function mapPaneTabs<T extends PersistedEditorPane>(pane: T, map: (id: string) => string) {
  return {
    ...pane,
    openTabs: pane.openTabs.map(map),
    pinnedTabIds: pane.pinnedTabIds.map(map),
    activeTabId: pane.activeTabId === null ? null : map(pane.activeTabId),
  };
}

function mapWorkspaceTabs(
  workspace: EditorWorkspaceState,
  map: (id: string) => string,
): EditorWorkspaceState {
  return {
    ...workspace,
    panes: workspace.panes.map((pane) => ({
      ...mapPaneTabs(pane, map),
      previewTabId: pane.previewTabId === null ? null : map(pane.previewTabId),
    })),
  };
}

export function keyWorkspace(
  workspace: EditorWorkspaceState,
  known: ReadonlyMap<string, string>,
  listedKey?: (address: string) => string | undefined,
  previous?: KeyedWorkspace,
): KeyedWorkspace {
  const mountKeys = new Map<string, string>();
  const byKey = new Map<string, string>();
  const byAddress = new Map<string, string>();
  for (const pane of workspace.panes) {
    for (const address of pane.openTabs) {
      const key = known.get(address) ?? listedKey?.(address);
      const previousAddress = key === undefined ? undefined : previous?.items.byKey.get(key);
      const prior =
        previousAddress ?? (previous?.items.byAddress.has(address) ? undefined : address);
      const mount = prior === undefined ? undefined : previous?.mountKeys.get(prior);
      mountKeys.set(address, mount ?? key ?? randomUUID());
      if (key === undefined || byKey.has(key)) continue;
      byKey.set(key, address);
      byAddress.set(address, key);
    }
  }
  return {
    workspace: mapWorkspaceTabs(workspace, (address) => byAddress.get(address) ?? address),
    items: { byKey, byAddress },
    mountKeys,
  };
}

export function addressedWorkspace({ workspace, items }: KeyedWorkspace): EditorWorkspaceState {
  return mapWorkspaceTabs(workspace, (key) => items.byKey.get(key) ?? key);
}

export function addressedSession(session: EditorTabSessionState): EditorTabSessionState {
  const addresses = session.tabAddresses;
  if (addresses === undefined) return session;
  const address = (key: string) => (key.startsWith(ITEM_PREFIX) ? addresses[key] : key);
  return {
    ...session,
    panes: session.panes.map((pane) => ({
      ...mapPaneTabs(pane, address),
      ...(pane.textTabIds && { textTabIds: pane.textTabIds.map(address) }),
      ...(pane.studioTabIds && { studioTabIds: pane.studioTabIds.map(address) }),
    })),
  };
}

interface TabParts {
  baseName: string;
  extension: string;
  label: string;
  prefix: string;
}

export function brainSkillTabParts(documentPath: string): TabParts | null {
  const brainSkill = parseBrainSkillContentPath(documentPath);
  if (brainSkill === null) return null;
  const display = skillDisplayName(brainSkill);
  return { baseName: display, extension: '', label: display, prefix: '' };
}

export function tabParts(path: string, docExt: string): TabParts {
  const extSkill = parseExternalSkillPath(path);
  if (extSkill) {
    const display = extSkill.rel
      ? (extSkill.rel.split('/').pop() ?? extSkill.rel)
      : skillDisplayName(extSkill.name);
    return { baseName: display, extension: '', label: display, prefix: '' };
  }
  const slash = path.lastIndexOf('/');
  const leaf = slash < 0 ? path : path.slice(slash + 1);
  const prefix = slash < 0 ? '' : `${path.slice(0, slash)}/`;
  if (docExt === '/') return { baseName: leaf, extension: docExt, label: `${leaf}/`, prefix };
  const extension = docExt === '' ? '' : pageExtensionOf(leaf);
  return {
    baseName: leaf.slice(0, leaf.length - extension.length),
    extension,
    label: leaf,
    prefix,
  };
}

export function getDocumentTabExtensionDisambiguations(
  panes: readonly { openTabs: readonly string[] }[],
  studioPaths: ReadonlySet<string>,
): ReadonlySet<string> {
  const byFolderAndStem = new Map<string, string[]>();
  const fileNameKeys = new Map<string, string>();
  for (const pane of panes) {
    for (const tabId of pane.openTabs) {
      const tab = parseEditorTabId(tabId);
      if (
        tab.kind !== 'doc' ||
        studioPaths.has(tab.documentPath) ||
        isManagedArtifactRoom(tab.documentPath)
      ) {
        continue;
      }
      const { documentPath } = tab;
      const parts = tabParts(documentPath, pageExtensionOf(documentPath));
      const key = `${parts.prefix}\u0000${parts.baseName}`;
      const group = byFolderAndStem.get(key) ?? [];
      if (!group.includes(documentPath)) group.push(documentPath);
      byFolderAndStem.set(key, group);
      if (parts.baseName !== parts.label) {
        fileNameKeys.set(documentPath, `${parts.prefix}\u0000${parts.label}`);
      }
    }
  }
  const disambiguated = new Set<string>();
  for (const group of byFolderAndStem.values()) {
    if (group.length < 2) continue;
    for (const documentPath of group) disambiguated.add(documentPath);
  }
  for (const [documentPath, fileNameKey] of fileNameKeys) {
    const sharingLabel = byFolderAndStem.get(fileNameKey);
    if (sharingLabel === undefined) continue;
    disambiguated.add(documentPath);
    for (const other of sharingLabel) disambiguated.add(other);
  }
  return disambiguated;
}

export function getDocumentTabFolderHints(
  panes: readonly { openTabs: readonly string[] }[],
  studioPaths: ReadonlySet<string>,
): ReadonlyMap<string, string> {
  const expanded = getDocumentTabExtensionDisambiguations(panes, studioPaths);
  const foldersByLabel = new Map<string, Map<string, string>>();
  for (const pane of panes) {
    for (const tabId of pane.openTabs) {
      const tab = parseEditorTabId(tabId);
      if (
        tab.kind !== 'doc' ||
        studioPaths.has(tab.documentPath) ||
        isManagedArtifactRoom(tab.documentPath)
      ) {
        continue;
      }
      const { documentPath } = tab;
      const parts = tabParts(documentPath, pageExtensionOf(documentPath));
      const labels = expanded.has(documentPath) ? [parts.baseName, parts.label] : [parts.baseName];
      for (const label of labels) {
        const folders = foldersByLabel.get(label) ?? new Map<string, string>();
        folders.set(documentPath, parts.prefix.slice(0, -1));
        foldersByLabel.set(label, folders);
      }
    }
  }

  const hints = new Map<string, string>();
  for (const folders of foldersByLabel.values()) {
    if (new Set(folders.values()).size < 2) continue;
    const tabFolders = [...folders];
    for (const [documentPath, folder] of tabFolders) {
      let start = folder.lastIndexOf('/') + 1;
      while (start > 0) {
        const suffix = folder.slice(start);
        const shared = tabFolders.some(
          ([other, path]) =>
            other !== documentPath &&
            path !== folder &&
            (path === suffix || path.endsWith(`/${suffix}`)),
        );
        if (!shared) break;
        start = folder.lastIndexOf('/', start - 2) + 1;
      }
      const hint = folder.slice(start);
      if (hint.length > (hints.get(documentPath)?.length ?? -1)) hints.set(documentPath, hint);
    }
  }
  return hints;
}

export function tabIdForNavigationTarget(
  target:
    | { kind: 'doc'; documentPath: string }
    | { kind: 'folder-index'; documentPath: string }
    | { kind: 'folder'; folderPath: string }
    | { kind: 'asset'; assetPath: string }
    | { kind: 'skill-file'; scope: SkillScope; name: string; path: string; host?: string }
    | { kind: 'skills'; target: string }
    | {
        kind: 'skill-preview';
        flavor: SkillPreviewFlavor;
        source: string;
        name: string;
        subtitle: string;
        level?: SkillScope;
      }
    | { kind: 'large-file'; documentPath: string }
    | { kind: 'missing'; target: string },
): string | null {
  switch (target.kind) {
    case 'doc':
    case 'folder-index':
    case 'large-file':
      return docTabId(target.documentPath);
    case 'folder':
      return folderTabId(target.folderPath);
    case 'missing':
      return docTabId(target.target);
    case 'asset':
      return assetTabId(target.assetPath);
    case 'skill-file':
      return skillFileTabId(target);
    case 'skills':
      return null;
    case 'skill-preview':
      return skillPreviewTabId(target);
  }
}

export function parseEditorTabId(tabId: string):
  | { kind: 'doc'; documentPath: string }
  | { kind: 'folder'; folderPath: string }
  | { kind: 'asset'; assetPath: string }
  | { kind: 'skill-file'; scope: SkillScope; name: string; path: string; host?: string }
  | {
      kind: 'skill-preview';
      flavor: SkillPreviewFlavor;
      source: string;
      name: string;
      subtitle: string;
      level?: SkillScope;
    } {
  const base = tabId;
  if (base.startsWith(FOLDER_TAB_PREFIX)) {
    return { kind: 'folder', folderPath: base.slice(FOLDER_TAB_PREFIX.length) };
  }
  if (base.startsWith(ASSET_TAB_PREFIX)) {
    return { kind: 'asset', assetPath: base.slice(ASSET_TAB_PREFIX.length) };
  }
  const skillPreview = parseSkillPreviewTabBody(base);
  if (skillPreview) {
    return { kind: 'skill-preview', ...skillPreview };
  }
  const skillFile = parseSkillFileTabBody(base);
  if (skillFile) {
    return { kind: 'skill-file', ...skillFile };
  }
  return { kind: 'doc', documentPath: base };
}

export function documentPathForTabId(tabId: string): string | null {
  const tab = parseEditorTabId(tabId);
  return tab.kind === 'doc' ? tab.documentPath : null;
}

export interface SavedActiveTab {
  readonly tabId: string;
  readonly text: boolean;
  readonly path: DocumentPath | null;
}

export function savedActiveTab(scope: ScopedStorageScope | undefined): SavedActiveTab | null {
  const session = addressedSession(readEditorTabSession(editorTabSessionItem(scope)));
  const pane = session.panes.find((candidate) => candidate.id === session.focusedPaneId);
  if (pane === undefined || pane.activeTabId === null) return null;
  const tabId = pane.activeTabId;
  return {
    tabId,
    text: pane.textTabIds?.includes(tabId) ?? false,
    path: session.activeDocumentPath ?? null,
  };
}

export function savedSessionOpensDocument(scope: ScopedStorageScope | undefined): boolean {
  const tab = savedActiveTab(scope);
  return tab !== null && documentPathForTabId(tab.tabId) !== null;
}

export type TabSessionRestoreOutcome = 'applied' | 'unread' | 'suppressed';

export function shouldPersistTabSession(
  restoreOutcome: TabSessionRestoreOutcome,
  openTabCount: number,
): boolean {
  if (restoreOutcome === 'suppressed') return false;
  return restoreOutcome === 'applied' || openTabCount > 0;
}

export function showsSkillChrome(documentPath: string, studio: boolean): boolean {
  return (
    studio ||
    parseManagedArtifactName(documentPath)?.kind === 'skill' ||
    parseExternalSkillPath(documentPath) != null
  );
}

export function normalizeOpenTabs(value: unknown, limit: number): string[] {
  if (!Array.isArray(value) || limit <= 0) return [];
  const tabs: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!isValidTabId(item)) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    tabs.push(item);
    if (tabs.length >= limit) break;
  }
  return tabs;
}

export function normalizePinnedTabIds(value: unknown, openTabs: readonly string[]): string[] {
  const openTabSet = new Set(normalizeOpenTabs(openTabs, Number.MAX_SAFE_INTEGER));
  return normalizeOpenTabs(value, Number.MAX_SAFE_INTEGER).filter((tabId) => openTabSet.has(tabId));
}

function capOpenTabsPreservingPinned(
  tabs: readonly string[],
  limit: number,
  pinnedTabIds: readonly string[],
): string[] {
  if (limit <= 0) return [];
  const pinned = new Set(normalizeOpenTabs(pinnedTabIds, Number.MAX_SAFE_INTEGER));
  const normalized = normalizeOpenTabs(tabs, Number.MAX_SAFE_INTEGER);
  if (pinned.size === 0 && normalized.length <= limit) return normalized;

  const nextReversed: string[] = [];
  let unpinnedCount = 0;
  for (let index = normalized.length - 1; index >= 0; index--) {
    const tabId = normalized[index];
    if (pinned.has(tabId)) {
      nextReversed.push(tabId);
      continue;
    }
    if (unpinnedCount >= limit) continue;
    unpinnedCount++;
    nextReversed.push(tabId);
  }
  return nextReversed.reverse();
}

export function addPinnedTab(
  pinnedTabIds: readonly string[],
  tabId: string,
  openTabs: readonly string[],
): string[] {
  const normalized = normalizePinnedTabIds(pinnedTabIds, openTabs);
  if (!normalizeOpenTabs(openTabs, Number.MAX_SAFE_INTEGER).includes(tabId)) return normalized;
  if (normalized.includes(tabId)) return normalized;
  return [...normalized, tabId];
}

export function removePinnedTab(pinnedTabIds: readonly string[], tabId: string): string[] {
  return normalizeOpenTabs(pinnedTabIds, Number.MAX_SAFE_INTEGER).filter(
    (pinnedTabId) => pinnedTabId !== tabId,
  );
}

export function filterClosableTabIds(
  tabIds: readonly string[],
  pinnedTabIds: readonly string[],
): string[] {
  const pinned = new Set(normalizeOpenTabs(pinnedTabIds, Number.MAX_SAFE_INTEGER));
  return normalizeOpenTabs(tabIds, Number.MAX_SAFE_INTEGER).filter((tabId) => !pinned.has(tabId));
}

export function applyDragPinMutation(
  nextOpenTabs: readonly string[],
  pinnedTabIds: readonly string[],
  draggedTabId: string,
): string[] {
  const normalizedOpen = normalizeOpenTabs(nextOpenTabs, Number.MAX_SAFE_INTEGER);
  const prevPinned = normalizePinnedTabIds(pinnedTabIds, normalizedOpen);
  const draggedIdx = normalizedOpen.indexOf(draggedTabId);
  if (draggedIdx < 0) return prevPinned;
  const wasPinned = prevPinned.includes(draggedTabId);
  const shouldBePinned = draggedIdx < prevPinned.length;
  if (wasPinned === shouldBePinned) return prevPinned;
  return shouldBePinned
    ? addPinnedTab(prevPinned, draggedTabId, normalizedOpen)
    : removePinnedTab(prevPinned, draggedTabId);
}

export function removeOpenTab(tabs: readonly string[], tabId: string): string[] {
  return tabs.filter((tab) => tab !== tabId);
}

export function reconcileVisibleTabOrder(
  currentOrder: readonly string[],
  openTabs: readonly string[],
  newTabIds: readonly string[],
): string[] {
  const regularTabs = normalizeOpenTabs(openTabs, Number.MAX_SAFE_INTEGER);
  const regularSet = new Set(regularTabs);
  const newTabSet = new Set(newTabIds);
  const seen = new Set<string>();
  const next: string[] = [];

  for (const tabId of currentOrder) {
    if (seen.has(tabId)) continue;
    if (!regularSet.has(tabId) && !newTabSet.has(tabId)) continue;
    seen.add(tabId);
    next.push(tabId);
  }

  for (const tabId of [...regularTabs, ...newTabIds]) {
    if (seen.has(tabId)) continue;
    seen.add(tabId);
    next.push(tabId);
  }

  return next;
}

function isListedFilePath(
  path: string,
  { assetPaths, filePaths }: Pick<KnownTabTargets, 'assetPaths' | 'filePaths'>,
): boolean {
  return (
    resolveName(assetPaths, path) !== undefined ||
    (filePaths !== undefined && resolveName(filePaths, path) !== undefined)
  );
}

export function listedDocumentForFilePath(
  path: string,
  targets: Pick<KnownTabTargets, 'pages' | 'assetPaths' | 'filePaths'>,
): string | undefined {
  if (isListedFilePath(path, targets)) return undefined;
  return resolveName(targets.pages, path);
}

export type OpenedDocumentKind = 'page' | 'text';

export function openedDocumentKind(documentPath: string, extension: string): OpenedDocumentKind {
  return documentEditorKind(documentPath, extension) === 'markdown' ? 'page' : 'text';
}

type AddressListing = Pick<KnownTabTargets, 'pages' | 'assetPaths' | 'filePaths'> & {
  readonly index: DocumentIndex;
};

function listedStoredFileForAddress(
  path: DocumentPath,
  targets: AddressListing,
): string | undefined {
  const documentPath = targets.index.listedPath(path);
  if (documentPath !== undefined && resolveName(targets.pages, documentPath) !== undefined)
    return undefined;
  return (
    resolveName(targets.assetPaths, path) ??
    (targets.filePaths === undefined ? undefined : resolveName(targets.filePaths, path))
  );
}

function hostOpensListedFileAsDocument(
  documentPath: string,
  listing: Pick<KnownTabTargets, 'assetPaths' | 'filePaths'>,
): boolean {
  return (
    brainCapabilities().textDocuments === 'by-name' && isListedTextDocument(listing, documentPath)
  );
}

export function storedFilePreviewForAddress(
  address: DocumentPath,
  listing: AddressListing,
): string | undefined {
  const storedPath = listedStoredFileForAddress(address, listing);
  return storedPath === undefined || hostOpensListedFileAsDocument(storedPath, listing)
    ? undefined
    : storedPath;
}

export function textDocumentListedAsFileAtAddress(
  address: DocumentPath,
  listing: AddressListing,
): string | undefined {
  const storedPath = listedStoredFileForAddress(address, listing);
  return storedPath !== undefined && hostOpensListedFileAsDocument(storedPath, listing)
    ? storedPath
    : undefined;
}

export function reconcileTabWithKnownTargets(
  tabId: string,
  targets: KnownTabTargets,
): string | null {
  const {
    pages,
    folderPaths,
    keepMissingPath = null,
    keepHashPath = null,
    keepFolderPaths = NO_PATHS,
    keepAssetPaths = NO_PATHS,
  } = targets;
  const tab = parseEditorTabId(tabId);
  if (tab.kind === 'folder') {
    return resolveName(folderPaths, tab.folderPath) !== undefined ||
      keepFolderPaths.has(tab.folderPath)
      ? tabId
      : null;
  }
  if (tab.kind === 'asset') {
    if (isListedFilePath(tab.assetPath, targets) || keepAssetPaths.has(tab.assetPath)) return tabId;
    const documentPath = resolveName(pages, tab.assetPath);
    return documentPath === undefined ? null : docTabId(documentPath);
  }
  if (tab.kind === 'skill-file') return tabId;
  if (tab.kind === 'skill-preview') return tabId;
  if (tab.kind === 'doc' && parseBrainSkillBundleDoc(tab.documentPath)?.kind === 'skill') {
    return tabId;
  }
  return pages.has(tab.documentPath) ||
    isManagedArtifactRoom(tab.documentPath) ||
    hostOpensListedFileAsDocument(tab.documentPath, targets) ||
    tab.documentPath === keepMissingPath ||
    tab.documentPath === keepHashPath
    ? tabId
    : null;
}

export function remapOpenTabs(
  tabs: readonly string[],
  mappings: readonly RenamedDocMapping[],
  limit: number,
  folderMappings: readonly RenamedFolderMapping[] = [],
  pinnedTabIds: readonly string[] = [],
  assetMappings: readonly RenamedAssetMapping[] = [],
): string[] {
  if (mappings.length === 0 && folderMappings.length === 0 && assetMappings.length === 0) {
    return normalizeOpenTabs(tabs, limit);
  }
  const bySource = new Map(mappings.map((entry) => [entry.fromPath, entry.toPath]));
  const docToAssetBySource = new Map(
    assetMappings.flatMap((entry) =>
      isPagePath(entry.fromPath) ? [[entry.fromPath, entry.toPath] as const] : [],
    ),
  );
  const assetToDocBySource = new Map(
    assetMappings.flatMap((entry) =>
      isPagePath(entry.toPath) ? [[entry.fromPath, entry.toPath] as const] : [],
    ),
  );
  const remapAssetPath = (assetPath: string) =>
    remapPathForAssetRenames(remapPathForFolderRenames(assetPath, folderMappings), assetMappings);
  const remapDocTabBase = (documentPath: string, fallbackTabId: string): string => {
    const renamedPath = bySource.get(documentPath);
    if (renamedPath) return renamedPath;
    const assetPath = docToAssetBySource.get(documentPath);
    return assetPath ? assetTabId(assetPath) : fallbackTabId;
  };
  const remapAssetTabBase = (assetPath: string): string => {
    const documentPath = assetToDocBySource.get(assetPath);
    return documentPath ? docTabId(documentPath) : assetTabId(remapAssetPath(assetPath));
  };
  const next: string[] = [];
  const seen = new Set<string>();
  for (const tab of tabs) {
    if (!isValidTabId(tab)) continue;
    const parsed = parseEditorTabId(tab);
    const mapped =
      parsed.kind === 'doc'
        ? remapDocTabBase(parsed.documentPath, tab)
        : parsed.kind === 'folder'
          ? folderTabId(remapPathForFolderRenames(parsed.folderPath, folderMappings))
          : parsed.kind === 'asset'
            ? remapAssetTabBase(parsed.assetPath)
            : tab;
    if (seen.has(mapped)) continue;
    seen.add(mapped);
    next.push(mapped);
    if (pinnedTabIds.length === 0 && next.length >= limit) break;
  }
  if (pinnedTabIds.length === 0) return next;
  const remappedPinnedTabIds = pinnedTabIds.flatMap((tabId) => {
    if (!isValidTabId(tabId)) return [];
    const parsed = parseEditorTabId(tabId);
    const mapped =
      parsed.kind === 'doc'
        ? remapDocTabBase(parsed.documentPath, tabId)
        : parsed.kind === 'folder'
          ? folderTabId(remapPathForFolderRenames(parsed.folderPath, folderMappings))
          : parsed.kind === 'asset'
            ? remapAssetTabBase(parsed.assetPath)
            : tabId;
    return [mapped];
  });
  return capOpenTabsPreservingPinned(next, limit, remappedPinnedTabIds);
}

export function remapVisibleTabsForRename(
  currentOrder: readonly string[],
  renamed: readonly RenamedDocMapping[],
  renamedFolders: readonly RenamedFolderMapping[] = [],
  renamedAssets: readonly RenamedAssetMapping[] = [],
): string[] {
  return remapOpenTabs(
    currentOrder,
    renamed,
    Number.MAX_SAFE_INTEGER,
    renamedFolders,
    [],
    renamedAssets,
  );
}

export function remapPathForFolderRenames(
  path: string,
  folderMappings: readonly RenamedFolderMapping[],
): string {
  for (const { fromPath, toPath } of folderMappings) {
    if (path === fromPath) return toPath;
    if (path.startsWith(`${fromPath}/`)) return `${toPath}${path.slice(fromPath.length)}`;
  }
  return path;
}

function remapPathForAssetRenames(
  path: string,
  assetMappings: readonly RenamedAssetMapping[],
): string {
  for (const { fromPath, toPath } of assetMappings) {
    if (path === fromPath) return toPath;
  }
  return path;
}

export function nextActiveTabAfterClose(
  tabs: readonly string[],
  activeTabId: string | null,
  closingTabId: string,
): string | null {
  if (activeTabId !== closingTabId) return activeTabId;
  const index = tabs.indexOf(closingTabId);
  if (index < 0) return tabs[0] ?? null;
  return tabs[index + 1] ?? tabs[index - 1] ?? null;
}

export function nextActiveTabAfterCloseMany(
  tabs: readonly string[],
  activeTabId: string | null,
  closingTabIds: Iterable<string>,
): string | null {
  if (!activeTabId) return null;
  const closing = new Set(closingTabIds);
  if (!closing.has(activeTabId)) return activeTabId;

  const index = tabs.indexOf(activeTabId);
  if (index < 0) return tabs.find((tab) => !closing.has(tab)) ?? null;
  for (let i = index + 1; i < tabs.length; i++) {
    if (!closing.has(tabs[i])) return tabs[i];
  }
  for (let i = index - 1; i >= 0; i--) {
    if (!closing.has(tabs[i])) return tabs[i];
  }
  return null;
}

export function parseEditorTabSessionState(value: unknown): EditorTabSessionState {
  if (typeof value !== 'object' || value === null) {
    return emptyTabSessionState();
  }
  const record = repairPersistedTabIds(value as Record<string, unknown>);
  if (!Array.isArray(record.panes)) return emptyTabSessionState();
  const workspace = parsePersistedEditorWorkspace(record);
  const addresses = new Map<string, string>();
  const stored = record.tabAddresses;
  if (typeof stored === 'object' && stored !== null) {
    for (const [key, address] of Object.entries(stored)) {
      if (key.startsWith(ITEM_PREFIX) && isValidTabId(address) && !address.startsWith(ITEM_PREFIX))
        addresses.set(key, address);
    }
  }
  if (
    workspace.panes.some((pane) =>
      pane.openTabs.some((key) => key.startsWith(ITEM_PREFIX) && !addresses.has(key)),
    )
  )
    return emptyTabSessionState();
  return sessionStateFromWorkspace(
    workspace,
    typeof record.updatedAt === 'string' ? record.updatedAt : null,
    typeof record.activeDocumentPath === 'string' && record.activeDocumentPath !== ''
      ? storedDocumentPath(record.activeDocumentPath)
      : undefined,
    addresses,
  );
}

function sessionStateFromWorkspace(
  workspace: ReturnType<typeof parsePersistedEditorWorkspace>,
  updatedAt: string | null,
  activeDocumentPath?: DocumentPath,
  addresses?: ReadonlyMap<string, string>,
): EditorTabSessionState {
  return {
    updatedAt,
    ...(addresses?.size ? { tabAddresses: Object.fromEntries(addresses) } : {}),
    panes: workspace.panes,
    focusedPaneId: workspace.focusedPaneId,
    ...(activeDocumentPath === undefined ? {} : { activeDocumentPath }),
  };
}

export function createEditorTabSessionState(
  workspace: EditorWorkspaceState,
  recorded: RecordedTabIds,
  now: () => Date = () => new Date(),
  pathOf: (documentPath: string) => DocumentPath | undefined = () => undefined,
  items?: TabItems,
): EditorTabSessionState {
  const key = (address: string) => items?.byAddress.get(address) ?? address;
  const persisted = persistEditorWorkspace(workspace, {
    text: new Set([...recorded.text].map(key)),
    studio: new Set([...recorded.studio].map(key)),
  });
  const activeTabId =
    persisted.panes.find((pane) => pane.id === persisted.focusedPaneId)?.activeTabId ?? null;
  const activePath =
    activeTabId === null
      ? null
      : documentPathForTabId(items?.byKey.get(activeTabId) ?? activeTabId);
  return sessionStateFromWorkspace(
    persisted,
    now().toISOString(),
    activePath === null ? undefined : pathOf(activePath),
    items?.byKey,
  );
}

// STOP: a note window keeps no tab record. It shares its brain's name with that brain's main window, so its snapshot would overwrite the main window's tabs and panes.
export function editorTabSessionItem(
  scope: ScopedStorageScope | undefined,
  windowKind?: OkDesktopWindowKind,
): StoredItem | undefined {
  if (scope === undefined || windowKind === 'note') return undefined;
  return localItem(EDITOR_TAB_SESSION_BASE, scope);
}

export function readEditorTabSession(item: StoredItem | undefined): EditorTabSessionState {
  const raw = item?.read() ?? null;
  if (raw === null) return emptyTabSessionState();
  try {
    return parseEditorTabSessionState(JSON.parse(raw));
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    console.warn('[editor-tabs] the saved tab session is not readable:', err);
    return emptyTabSessionState();
  }
}

export function writeEditorTabSession(
  item: StoredItem | undefined,
  state: EditorTabSessionState,
): void {
  item?.write(JSON.stringify(parseEditorTabSessionState(state)));
}
