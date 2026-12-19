import {
  isManagedArtifactRoom,
  MANAGED_ARTIFACT_SCOPES,
} from '@inkeep/openknowledge-core/constants/cc1';
import { hasEditableTextExtension } from '@inkeep/openknowledge-core/constants/code-languages';
import { isExcalidrawDocFile, isMermaidDocFile } from '@inkeep/openknowledge-core/constants/upload';
import {
  artifactLinkHash,
  assetLinkHash,
  commentThreadLinkHash,
  type DocRoute,
  decodeDocRouteSegments,
  documentLinkHash,
  encodeDocRouteSegment,
  folderLinkHash,
  formatDocRoute,
  isReservedDocRoute,
  isSameDocRoute,
  parseDocRoute,
} from '@inkeep/openknowledge-core/doc-route';
import {
  type DocumentPath,
  DocumentPathSchema,
  newPagePath,
} from '@inkeep/openknowledge-core/document-path';
import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import type { DocumentIndex } from '@/editor/document-index';
import type { TabOpenDisposition } from '@/editor/editor-panes';
import { currentRoute, pushRoute, writeRouteWithoutNavigation } from './app-route';
import { brainScopeFromPath, getBrainScope } from './brain-scope';
import { isPagePath } from './listed-entry';

function isSkillScope(value: string): value is SkillScope {
  return (MANAGED_ARTIFACT_SCOPES as readonly string[]).includes(value);
}

export function docPathFromHash(hash: string): DocumentPath | null {
  const route = parseDocRoute(hash);
  return route?.kind === 'doc' ? route.path : null;
}

export function documentPathFromHash(hash: string, index: DocumentIndex): string | null {
  const route = parseDocRoute(hash);
  return route?.kind === 'folder' ? `${route.folderPath}/` : pageNameOfRoute(route, index);
}

export function pageNameFromHash(hash: string, index: DocumentIndex): string | null {
  return pageNameOfRoute(parseDocRoute(hash), index);
}

function namesStudioPage(hash: string): boolean {
  const path = hash.slice(2).split(/[?#]/, 1)[0] ?? '';
  const slash = path.indexOf('/');
  if (slash < 0 || slash === path.length - 1) return false;
  return path.slice(0, slash).replaceAll('%5F', '_').replaceAll('%5f', '_') === '__skills__';
}

export function hashAddressesPage(hash: string): boolean {
  if (studioPathFromHash(hash) !== null || namesStudioPage(hash)) return true;
  if (!hash.startsWith('#/') || isReservedDocRoute(hash)) return false;
  const route = parseDocRoute(hash);
  return (
    route === null || route.kind === 'doc' || route.kind === 'artifact' || route.kind === 'folder'
  );
}

export function hashNamesDocumentOrFolder(hash: string): boolean {
  const route = parseDocRoute(hash);
  return (
    route?.kind === 'doc' ||
    route?.kind === 'artifact' ||
    route?.kind === 'folder' ||
    (route?.kind === 'skills' && route.documentPath !== undefined)
  );
}

function pageNameOfRoute(route: DocRoute | null, index: DocumentIndex): string | null {
  if (route?.kind === 'doc') return index.listedPath(route.path) ?? null;
  if (route?.kind === 'artifact') return route.documentPath;
  if (route?.kind === 'skills') return route.documentPath ?? null;
  return null;
}

export function anchorFromHash(hash: string): string | null {
  const route = parseDocRoute(hash);
  return route === null || route.kind === 'asset' ? null : route.anchor;
}

export function hashFromDocPath(path: DocumentPath, anchor?: string | null): `#/${string}` {
  return documentLinkHash(path, anchor);
}

export function hashFromDocOrArtifactName(name: string, anchor?: string | null): `#/${string}` {
  return isManagedArtifactRoom(name)
    ? artifactLinkHash(name, anchor)
    : documentLinkHash(DocumentPathSchema.parse(name), anchor);
}

export function hashIfListed(
  index: DocumentIndex,
  name: string,
  anchor?: string | null,
): `#/${string}` | null {
  if (isManagedArtifactRoom(name)) return artifactLinkHash(name, anchor);
  const path = index.listedPath(name);
  return path === undefined ? null : documentLinkHash(path, anchor);
}

export function pathOfPageToCreate(name: string): DocumentPath | null {
  const namesAFile =
    isManagedArtifactRoom(name) ||
    isMermaidDocFile(name) ||
    isExcalidrawDocFile(name) ||
    hasEditableTextExtension(name);
  if (namesAFile) return null;
  return isPagePath(name) ? DocumentPathSchema.parse(name) : newPagePath(name);
}

export function hashFromListedDocOrNewPage(
  index: DocumentIndex,
  pages: ReadonlySet<string>,
  documentPath: string,
  anchor?: string | null,
): string | null {
  const listed = hashIfListed(index, documentPath, anchor);
  if (listed !== null) return listed;
  if (!index.authoritative || pages.has(documentPath)) return null;
  const pageToCreate = pathOfPageToCreate(documentPath);
  return pageToCreate === null
    ? assetLinkHash(documentPath)
    : documentLinkHash(pageToCreate, anchor);
}

const MIRROR_SOURCE_ANCHOR_PREFIX = 'source:';

export function hashFromMirrorSource(path: DocumentPath, sourceName: string): string {
  return `${documentLinkHash(path)}#${MIRROR_SOURCE_ANCHOR_PREFIX}${encodeDocRouteSegment(sourceName)}`;
}

export function mirrorSourceNameFromAnchor(anchor: string): string | null {
  if (!anchor.startsWith(MIRROR_SOURCE_ANCHOR_PREFIX)) return null;
  const sourceName = anchor.slice(MIRROR_SOURCE_ANCHOR_PREFIX.length);
  return sourceName === '' ? null : sourceName;
}

export function isSameHash(a: string, b: string): boolean {
  return isSameDocRoute(a, b);
}

export function navigateToHash(nextHash: string, beforeWrite?: (hash: string) => void): void {
  if (typeof window === 'undefined') return;
  if (urlHasLeftScopedBrain() || isSameHash(currentRoute(), nextHash)) return;
  beforeWrite?.(nextHash);
  pushRoute(nextHash);
}

const MANAGED_HASH_HISTORY_STATE_KEY = '__okHashHistoryEntry';
const MANAGED_HASH_HISTORY_DISPOSITION_KEY = '__okHashHistoryDisposition';

export interface ManagedHashHistoryEntry {
  disposition: TabOpenDisposition;
}

function managedHashHistoryState(
  state: unknown,
  entry?: ManagedHashHistoryEntry,
): Record<string, unknown> {
  const preservedState = typeof state === 'object' && state !== null ? state : {};
  const unmanagedState = { ...(preservedState as Record<string, unknown>) };
  delete unmanagedState[MANAGED_HASH_HISTORY_DISPOSITION_KEY];
  return {
    ...unmanagedState,
    [MANAGED_HASH_HISTORY_STATE_KEY]: true,
    ...(entry ? { [MANAGED_HASH_HISTORY_DISPOSITION_KEY]: entry.disposition } : {}),
  };
}

export function isManagedHashHistoryState(state: unknown): boolean {
  return (
    typeof state === 'object' &&
    state !== null &&
    (state as Record<string, unknown>)[MANAGED_HASH_HISTORY_STATE_KEY] === true
  );
}

export function newManagedHashEntry<State extends object>(
  state: State,
): State & Record<string, unknown> {
  return {
    ...state,
    [MANAGED_HASH_HISTORY_STATE_KEY]: true,
    [MANAGED_HASH_HISTORY_DISPOSITION_KEY]: undefined,
  };
}

export function readManagedHashHistoryEntry(state: unknown): ManagedHashHistoryEntry | null {
  if (!isManagedHashHistoryState(state)) return null;
  const disposition = (state as Record<string, unknown>)[MANAGED_HASH_HISTORY_DISPOSITION_KEY];
  if (disposition !== 'preview' && disposition !== 'permanent') return null;
  return { disposition };
}

export function urlNamesAnotherBrain(brainPath: string | null): boolean {
  return brainPath !== null && brainScopeFromPath(window.location.pathname).brainPath !== brainPath;
}

export function urlHasLeftScopedBrain(): boolean {
  return urlNamesAnotherBrain(getBrainScope().brainPath);
}

export function markCurrentHashHistoryEntry(): void {
  if (urlHasLeftScopedBrain() || isManagedHashHistoryState(window.history.state)) return;
  window.history.replaceState(managedHashHistoryState(window.history.state), '');
}

const hashWriteListeners = new Set<() => void>();

export function subscribeHashWrites(listener: () => void): () => void {
  hashWriteListeners.add(listener);
  return () => {
    hashWriteListeners.delete(listener);
  };
}

function notifyHashWrite(): void {
  for (const listener of Array.from(hashWriteListeners)) listener();
}

function replaceManagedHashEntry(hash: string, entry?: ManagedHashHistoryEntry): void {
  if (urlHasLeftScopedBrain()) return;
  writeRouteWithoutNavigation(
    'replace',
    hash,
    managedHashHistoryState(window.history.state, entry),
  );
  notifyHashWrite();
}

export function replaceHashWithoutNavigation(hash: string, disposition: TabOpenDisposition): void {
  replaceManagedHashEntry(hash, { disposition });
}

export function canonicalDocRouteHash(hash: string): string | null {
  const route = parseDocRoute(hash);
  return route === null ? null : formatDocRoute(route, route);
}

export function replaceHashWithCanonicalDocRoute(): void {
  const route = currentRoute();
  const canonical = canonicalDocRouteHash(route);
  if (canonical === null || canonical === route) return;
  replaceManagedHashEntry(
    canonical,
    readManagedHashHistoryEntry(window.history.state) ?? undefined,
  );
}

export function clearHashWithoutNavigation(): void {
  replaceManagedHashEntry('');
}

export function pushHashWithoutNavigation(hash: string, disposition: TabOpenDisposition): void {
  if (urlHasLeftScopedBrain() || isSameHash(currentRoute(), hash)) return;
  writeRouteWithoutNavigation(
    'push',
    hash,
    managedHashHistoryState(window.history.state, { disposition }),
  );
  notifyHashWrite();
}

export function pushPreviewHash(hash: string): void {
  const before = currentRoute();
  pushRoute(hash);
  if (currentRoute() === before) return;
  window.history.replaceState(
    managedHashHistoryState(window.history.state, { disposition: 'preview' }),
    '',
  );
}

export function hashFromFolderPath(folderPath: string, anchor?: string | null): string {
  return folderLinkHash(folderPath, anchor);
}

export type ShareHashTarget =
  | { readonly kind: 'doc'; readonly path: DocumentPath }
  | { readonly kind: 'folder'; readonly folderPath: string };

export function encodeShareTargetForHash(target: ShareHashTarget): string {
  return target.kind === 'folder'
    ? hashFromFolderPath(target.folderPath)
    : hashFromDocPath(target.path);
}

export function hashFromThreadId(threadId: string, messageId?: string | null): string {
  return commentThreadLinkHash(threadId, messageId);
}

export function threadIdFromHash(hash: string): string | null {
  const route = parseDocRoute(hash);
  return route?.kind === 'root' ||
    route?.kind === 'doc' ||
    route?.kind === 'artifact' ||
    route?.kind === 'folder'
    ? route.thread
    : null;
}

export function commentMessageIdFromHash(hash: string): string | null {
  return parseDocRoute(hash)?.message ?? null;
}

export function isContentRootHash(hash: string): boolean {
  return parseDocRoute(hash)?.kind === 'root';
}

export function assetPathFromHash(hash: string): string | null {
  const route = parseDocRoute(hash);
  return route?.kind === 'asset' ? route.assetPath : null;
}

export function hashFromAssetPath(assetPath: string): string {
  return assetLinkHash(assetPath);
}

export function skillsFromHash(hash: string): boolean {
  const route = parseDocRoute(hash);
  return route?.kind === 'skills' && route.documentPath === undefined;
}

export function hashFromStudioPath(documentPath: string, anchor?: string | null): string {
  return formatDocRoute({ kind: 'skills', documentPath }, { anchor });
}

export function studioPathFromHash(hash: string): string | null {
  const route = parseDocRoute(hash);
  return route?.kind === 'skills' ? (route.documentPath ?? null) : null;
}

const SKILL_PREVIEW_FLAVORS = ['explore', 'detected', 'builtin', 'foreign', 'linked'] as const;
export type SkillPreviewFlavor = (typeof SKILL_PREVIEW_FLAVORS)[number];
function isSkillPreviewFlavor(v: string | undefined): v is SkillPreviewFlavor {
  return v !== undefined && (SKILL_PREVIEW_FLAVORS as readonly string[]).includes(v);
}
export interface SkillPreviewHashTarget {
  flavor: SkillPreviewFlavor;
  source: string;
  name: string;
  subtitle: string;
  level?: SkillScope;
  path?: string;
}

const DEFAULT_PREVIEW_LEVEL: SkillScope = 'project';

function skillPreviewSegments(target: SkillPreviewHashTarget): string[] {
  return [
    target.flavor,
    target.source,
    target.name,
    target.subtitle,
    target.level ?? DEFAULT_PREVIEW_LEVEL,
  ];
}

export function encodeSkillPreviewSegments(target: SkillPreviewHashTarget): string {
  return skillPreviewSegments(target).map(encodeDocRouteSegment).join('/');
}

export function decodeSkillPreviewSegments(body: string): SkillPreviewHashTarget | null {
  if (!body) return null;
  const segments = decodeDocRouteSegments(body);
  return segments === null ? null : skillPreviewFromSegments(segments);
}

function skillPreviewFromSegments(segments: readonly string[]): SkillPreviewHashTarget | null {
  if (segments.length < 4 || segments.length > 6) return null;
  const [flavor, source, name, subtitle, level, path] = segments;
  if (!isSkillPreviewFlavor(flavor)) return null;
  if (!source || !name) return null;
  return {
    flavor,
    source,
    name,
    subtitle: subtitle ?? '',
    ...(level && isSkillScope(level) ? { level } : {}),
    ...(path ? { path } : {}),
  };
}

export function hashFromSkillPreview(target: SkillPreviewHashTarget): string {
  return formatDocRoute({
    kind: 'skill-preview',
    segments: [...skillPreviewSegments(target), ...(target.path ? [target.path] : [])],
  });
}

export function skillPreviewFromHash(hash: string): SkillPreviewHashTarget | null {
  const route = parseDocRoute(hash);
  return route?.kind === 'skill-preview' ? skillPreviewFromSegments(route.segments) : null;
}

export function selectedPathForSkillPreview(
  hash: string,
  target: SkillPreviewHashTarget,
): string | undefined {
  const hashTarget = skillPreviewFromHash(hash);
  if (!hashTarget) return undefined;
  return encodeSkillPreviewSegments(hashTarget) === encodeSkillPreviewSegments(target)
    ? hashTarget.path
    : undefined;
}

export interface SkillFileHashTarget {
  scope: SkillScope;
  name: string;
  path: string;
  host?: string;
}

const SKILL_FILE_HOST_SEP = ':';

export function hashFromSkillFile(target: SkillFileHashTarget): string {
  const named =
    target.host === undefined ? target.name : `${target.name}${SKILL_FILE_HOST_SEP}${target.host}`;
  return formatDocRoute({
    kind: 'skill-file',
    segments: [target.scope, named, ...target.path.split('/')],
  });
}

export function skillFileFromHash(hash: string): SkillFileHashTarget | null {
  const route = parseDocRoute(hash);
  if (route?.kind !== 'skill-file' || route.segments.length < 3) return null;
  const [scope, named, ...rest] = route.segments;
  const path = rest.join('/');
  if (!scope || !named || !path || !isSkillScope(scope)) return null;
  const sep = named.indexOf(SKILL_FILE_HOST_SEP);
  const name = sep === -1 ? named : named.slice(0, sep);
  const host = sep === -1 ? undefined : named.slice(sep + 1);
  if (!name) return null;
  return { scope, name, path, ...(host ? { host } : {}) };
}
