import {
  isManagedArtifactDocName,
  MANAGED_ARTIFACT_SCOPES,
  parseBrainSkillBundleDoc,
  parseExternalSkillDocName,
  parseManagedArtifactName,
} from '@inkeep/openknowledge-core/constants/cc1';
import type { OkDesktopWindowKind } from '@inkeep/openknowledge-core/desktop-bridge';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import type {
  DocumentListEntry,
  RenamedAssetMapping,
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
import { parseBrainSkillContentDocName } from '@/lib/managed-artifact-doc-name';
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
  keepMissingDocName?: string | null;
  keepHashDocName?: string | null;
  keepFolderPaths?: ReadonlySet<string>;
  keepAssetPaths?: ReadonlySet<string>;
  storedFileDocNames?: ReadonlySet<string>;
}

const NO_PATHS: ReadonlySet<string> = new Set<string>();
const EDITOR_TAB_SESSION_BASE = 'editor-tabs-v2';
const FOLDER_TAB_PREFIX = '\u0000folder:';
const ASSET_TAB_PREFIX = '\u0000asset:';
const SKILL_FILE_TAB_PREFIX = '\u0000skill-file:';
const SKILL_PREVIEW_TAB_PREFIX = '\u0000skill-preview:';

const MARKDOWN_TAB_EXTENSION_PATTERN = /\.(md|mdx)$/i;

function pageNameOfRenamedFilePath(path: string): string | null {
  if (!MARKDOWN_TAB_EXTENSION_PATTERN.test(path)) return null;
  const stem = path.replace(MARKDOWN_TAB_EXTENSION_PATTERN, '');
  return stem.length > 0 && !stem.endsWith('/') ? stem : null;
}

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

export function docTabId(docName: string): string {
  return docName;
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
    'kind' | 'path' | 'docName' | 'docId' | 'assetId' | 'folderId'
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
    if (entry.kind === 'document' && entry.docId && entry.docName) {
      add(entry.docId, docTabId(entry.docName));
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

export function brainSkillTabParts(docName: string): TabParts | null {
  const brainSkill = parseBrainSkillContentDocName(docName);
  if (brainSkill === null) return null;
  const display = skillDisplayName(brainSkill);
  return { baseName: display, extension: '', label: display, prefix: '' };
}

export function tabParts(docName: string, docExt: string): TabParts {
  const extSkill = parseExternalSkillDocName(docName);
  if (extSkill) {
    const display = extSkill.rel
      ? (extSkill.rel.split('/').pop() ?? extSkill.rel)
      : skillDisplayName(extSkill.name);
    return { baseName: display, extension: '', label: display, prefix: '' };
  }
  const slash = docName.lastIndexOf('/');
  const baseName = slash < 0 ? docName : docName.slice(slash + 1);
  const extension =
    MARKDOWN_TAB_EXTENSION_PATTERN.test(docExt) && MARKDOWN_TAB_EXTENSION_PATTERN.test(baseName)
      ? ''
      : docExt;
  const label = `${baseName}${extension}`;
  if (slash < 0) return { baseName, extension, label, prefix: '' };
  return {
    baseName,
    extension,
    label,
    prefix: `${docName.slice(0, slash)}/`,
  };
}

export function documentTabExtension(docName: string, listedExtension: string | undefined): string {
  return listedExtension ?? (documentEditorKind(docName) === 'markdown' ? '.md' : '');
}

export function hidesDocumentTabExtension(docExt: string): boolean {
  return docExt === '' || docExt === '.md' || docExt === '.mdx';
}

export function getDocumentTabFolderHints(
  panes: readonly { openTabs: readonly string[] }[],
  pageMeta: ReadonlyMap<string, { docExt?: string }>,
  studioDocNames: ReadonlySet<string>,
): ReadonlyMap<string, string> {
  const foldersByLabel = new Map<string, Map<string, string>>();
  for (const pane of panes) {
    for (const tabId of pane.openTabs) {
      const tab = parseEditorTabId(tabId);
      if (
        tab.kind !== 'doc' ||
        studioDocNames.has(tab.docName) ||
        isManagedArtifactDocName(tab.docName)
      ) {
        continue;
      }
      const { docName } = tab;
      const docExt = documentTabExtension(docName, pageMeta.get(docName)?.docExt);
      const parts = tabParts(docName, docExt);
      const label = hidesDocumentTabExtension(docExt) ? parts.baseName : parts.label;
      const folders = foldersByLabel.get(label) ?? new Map<string, string>();
      folders.set(docName, parts.prefix.slice(0, -1));
      foldersByLabel.set(label, folders);
    }
  }

  const hints = new Map<string, string>();
  for (const folders of foldersByLabel.values()) {
    if (folders.size < 2) continue;
    const tabFolders = [...folders];
    for (const [docName, folder] of tabFolders) {
      let start = folder.lastIndexOf('/') + 1;
      while (start > 0) {
        const suffix = folder.slice(start);
        const shared = tabFolders.some(
          ([other, path]) => other !== docName && (path === suffix || path.endsWith(`/${suffix}`)),
        );
        if (!shared) break;
        start = folder.lastIndexOf('/', start - 2) + 1;
      }
      hints.set(docName, folder.slice(start));
    }
  }
  return hints;
}

export function tabIdForNavigationTarget(
  target:
    | { kind: 'doc'; docName: string }
    | { kind: 'folder-index'; docName: string }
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
    | { kind: 'large-file'; docName: string }
    | { kind: 'missing'; target: string },
): string | null {
  switch (target.kind) {
    case 'doc':
    case 'folder-index':
    case 'large-file':
      return docTabId(target.docName);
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
  | { kind: 'doc'; docName: string }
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
  return { kind: 'doc', docName: base };
}

export function docNameForTabId(tabId: string): string | null {
  const tab = parseEditorTabId(tabId);
  return tab.kind === 'doc' ? tab.docName : null;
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
  return tab !== null && docNameForTabId(tab.tabId) !== null;
}

export type TabSessionRestoreOutcome = 'applied' | 'unread' | 'suppressed';

export function shouldPersistTabSession(
  restoreOutcome: TabSessionRestoreOutcome,
  openTabCount: number,
): boolean {
  if (restoreOutcome === 'suppressed') return false;
  return restoreOutcome === 'applied' || openTabCount > 0;
}

export function showsSkillChrome(docName: string, studio: boolean): boolean {
  return (
    studio ||
    parseManagedArtifactName(docName)?.kind === 'skill' ||
    parseExternalSkillDocName(docName) != null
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

export function openedDocumentKind(docName: string, extension: string): OpenedDocumentKind {
  return documentEditorKind(docName, extension) === 'markdown' ? 'page' : 'text';
}

export function textDocumentsTakenByPages(
  openedAsText: Iterable<string>,
  listing: Pick<KnownTabTargets, 'assetPaths' | 'filePaths'> & {
    pageExtensions: ReadonlyMap<string, string>;
  },
): ReadonlySet<string> {
  const taken = new Set<string>();
  for (const docName of openedAsText) {
    const extension = listing.pageExtensions.get(docName);
    if (extension === undefined || openedDocumentKind(docName, extension) !== 'page') continue;
    if (isListedFilePath(docName, listing)) taken.add(docName);
  }
  return taken;
}

type AddressListing = Pick<KnownTabTargets, 'pages' | 'assetPaths' | 'filePaths'> & {
  readonly index: DocumentIndex;
};

function listedStoredFileForAddress(
  path: DocumentPath,
  targets: AddressListing,
): string | undefined {
  const docName = targets.index.docNameAt(path);
  if (docName !== undefined && resolveName(targets.pages, docName) !== undefined) return undefined;
  return (
    resolveName(targets.assetPaths, path) ??
    (targets.filePaths === undefined ? undefined : resolveName(targets.filePaths, path))
  );
}

function hostOpensListedFileAsDocument(
  docName: string,
  listing: Pick<KnownTabTargets, 'assetPaths' | 'filePaths'>,
): boolean {
  return brainCapabilities().textDocuments === 'by-name' && isListedTextDocument(listing, docName);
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
    keepMissingDocName = null,
    keepHashDocName = null,
    keepFolderPaths = NO_PATHS,
    keepAssetPaths = NO_PATHS,
    storedFileDocNames,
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
    const docName = resolveName(pages, tab.assetPath);
    return docName === undefined ? null : docTabId(docName);
  }
  if (tab.kind === 'skill-file') return tabId;
  if (tab.kind === 'skill-preview') return tabId;
  if (tab.kind === 'doc' && parseBrainSkillBundleDoc(tab.docName)?.kind === 'skill') {
    return tabId;
  }
  if (storedFileDocNames?.has(tab.docName)) return assetTabId(tab.docName);
  return pages.has(tab.docName) ||
    isManagedArtifactDocName(tab.docName) ||
    hostOpensListedFileAsDocument(tab.docName, targets) ||
    tab.docName === keepMissingDocName ||
    tab.docName === keepHashDocName
    ? tabId
    : null;
}

export function remapOpenTabs(
  tabs: readonly string[],
  mappings: readonly { fromDocName: string; toDocName: string }[],
  limit: number,
  folderMappings: readonly RenamedFolderMapping[] = [],
  pinnedTabIds: readonly string[] = [],
  assetMappings: readonly RenamedAssetMapping[] = [],
): string[] {
  if (mappings.length === 0 && folderMappings.length === 0 && assetMappings.length === 0) {
    return normalizeOpenTabs(tabs, limit);
  }
  const bySource = new Map(mappings.map((entry) => [entry.fromDocName, entry.toDocName]));
  const docToAssetBySource = new Map(
    assetMappings.flatMap((entry) => {
      const sourceDocName = pageNameOfRenamedFilePath(entry.fromPath);
      return sourceDocName ? [[sourceDocName, entry.toPath] as const] : [];
    }),
  );
  const assetToDocBySource = new Map(
    assetMappings.flatMap((entry) => {
      const targetDocName = pageNameOfRenamedFilePath(entry.toPath);
      return targetDocName ? [[entry.fromPath, targetDocName] as const] : [];
    }),
  );
  const remapAssetPath = (assetPath: string) =>
    remapPathForAssetRenames(remapPathForFolderRenames(assetPath, folderMappings), assetMappings);
  const remapDocTabBase = (docName: string, fallbackTabId: string): string => {
    const renamedDocName = bySource.get(docName);
    if (renamedDocName) return renamedDocName;
    const assetPath = docToAssetBySource.get(docName);
    return assetPath ? assetTabId(assetPath) : fallbackTabId;
  };
  const remapAssetTabBase = (assetPath: string): string => {
    const docName = assetToDocBySource.get(assetPath);
    return docName ? docTabId(docName) : assetTabId(remapAssetPath(assetPath));
  };
  const next: string[] = [];
  const seen = new Set<string>();
  for (const tab of tabs) {
    if (!isValidTabId(tab)) continue;
    const parsed = parseEditorTabId(tab);
    const mapped =
      parsed.kind === 'doc'
        ? remapDocTabBase(parsed.docName, tab)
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
        ? remapDocTabBase(parsed.docName, tabId)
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
  renamed: readonly { fromDocName: string; toDocName: string }[],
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
  pathOf: (docName: string) => DocumentPath | undefined = () => undefined,
  items?: TabItems,
): EditorTabSessionState {
  const key = (address: string) => items?.byAddress.get(address) ?? address;
  const persisted = persistEditorWorkspace(workspace, {
    text: new Set([...recorded.text].map(key)),
    studio: new Set([...recorded.studio].map(key)),
  });
  const activeTabId =
    persisted.panes.find((pane) => pane.id === persisted.focusedPaneId)?.activeTabId ?? null;
  const activeDocName =
    activeTabId === null ? null : docNameForTabId(items?.byKey.get(activeTabId) ?? activeTabId);
  return sessionStateFromWorkspace(
    persisted,
    now().toISOString(),
    activeDocName === null ? undefined : pathOf(activeDocName),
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
