import {
  cloudBrainBaseUrl,
  cloudBrainStorageKey,
} from '@inkeep/openknowledge-core/cloud-brain-url';
import { isExcalidrawDocFile } from '@inkeep/openknowledge-core/constants/upload';
import { isCloudWebShell, isLauncherShell } from '@inkeep/openknowledge-core/launcher-shell';
import { brainKey } from '@inkeep/openknowledge-core/names';
import {
  type BrainCapabilityAction,
  type BrainCapabilityList,
  can,
  type DocumentCapabilityList,
  readBrainCapabilities,
  readDocumentCapabilities,
} from '@inkeep/openknowledge-core/public-api';
import { LOCAL_BRAIN_ALIAS } from '@inkeep/openknowledge-core/public-api-values';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { brainPathPrefix } from '@inkeep/openknowledge-core/utils/asset-href';
import { useSyncExternalStore } from 'react';
import type { AccountLinks } from '@/lib/account-links';
import type { BrainOpenState } from './brain-open-store';
import {
  getBrainDataPath,
  getPinnedBrowserLocalBrainId,
  getShownBrain,
  registerBrainScopeReset,
  rememberBrowserLocalBrainId,
  shownOnThisComputer,
  subscribeShownBrain,
} from './brain-scope';
import type { PrincipalIdentity } from './principal-identity';
import {
  getAdvertisedServerCapabilities,
  subscribeToServerCapabilities,
} from './server-capabilities-store';

let browserBrainId: string | null = null;
type BoundPrincipal =
  | { readonly kind: 'reply'; readonly principal: Principal }
  | { readonly kind: 'pending-brain'; readonly principal: PrincipalIdentity };

let browserBrainPrincipal: BoundPrincipal | null = null;
let browserBrainName: string | null = null;
const browserBrainListeners = new Set<() => void>();

export function setBrowserBrainName(name: string | null): void {
  const next = browserBrainId === null ? null : name;
  if (next === browserBrainName) return;
  browserBrainName = next;
  for (const listener of browserBrainListeners) listener();
}

export function getBrowserBrainName(): string | null {
  return browserBrainName;
}

export function subscribeBrowserBrain(listener: () => void): () => void {
  browserBrainListeners.add(listener);
  return () => {
    browserBrainListeners.delete(listener);
  };
}

export function useBrowserBrainName(): string | null {
  return useSyncExternalStore(subscribeBrowserBrain, getBrowserBrainName, getBrowserBrainName);
}

export function setBrowserBrainId(brainId: string | null): void {
  const changed = brainId !== browserBrainId;
  if (changed || brainId === null) {
    entryAccess = null;
    browserBrainPrincipal = null;
    browserBrainId = brainId;
    setBrowserBrainName(null);
  }
  if (changed) for (const listener of browserBrainListeners) listener();
}

function bindPrincipal(next: BoundPrincipal): boolean {
  if (browserBrainId === null) return false;
  if (browserBrainPrincipal !== null && browserBrainPrincipal.principal.id !== next.principal.id)
    return false;
  const changed = !samePrincipal(browserBrainPrincipal, next);
  browserBrainPrincipal = next;
  if (changed) for (const listener of browserBrainListeners) listener();
  return true;
}

export function bindBrowserBrainPrincipal(principal: Principal): boolean {
  return bindPrincipal({ kind: 'reply', principal });
}

export function bindPendingBrainPrincipal(principal: PrincipalIdentity): boolean {
  return bindPrincipal({ kind: 'pending-brain', principal });
}

export function getBrowserBrainPrincipal(): PrincipalIdentity | null {
  return browserBrainPrincipal?.principal ?? null;
}

export function getBrowserBrainPrincipalReply(): Principal | null {
  return browserBrainPrincipal?.kind === 'reply' ? browserBrainPrincipal.principal : null;
}

export interface BrainAccess {
  readonly canEdit: boolean;
  readonly canComment: boolean;
}

let entryAccess: BrainAccess | null = null;

export function setBrowserBrainEntryAccess(access: BrainAccess | null): void {
  if (
    entryAccess === access ||
    (entryAccess !== null && access !== null && sameAccess(entryAccess, access))
  )
    return;
  entryAccess = access;
  for (const listener of browserBrainListeners) listener();
}

const UNRESTRICTED_ACCESS: BrainAccess = Object.freeze({ canEdit: true, canComment: true });
export const VIEW_ONLY_ACCESS: BrainAccess = Object.freeze({ canEdit: false, canComment: false });
const EDIT_ONLY_ACCESS: BrainAccess = Object.freeze({ canEdit: true, canComment: false });
const COMMENT_ONLY_ACCESS: BrainAccess = Object.freeze({ canEdit: false, canComment: true });

export type BrainEditAccess =
  | { readonly kind: 'editable'; readonly canComment: boolean }
  | { readonly kind: 'view-only'; readonly canComment: boolean }
  | { readonly kind: 'loading' };

export type WriteHeldPhase = Exclude<BrainOpenState['phase'], 'open'>;

export type DocumentEditAccess =
  | BrainEditAccess
  | {
      readonly kind: 'write-held';
      readonly phase: WriteHeldPhase;
      readonly brain: BrainEditAccess;
    };

interface BrainEditAccessInputs {
  readonly entryAccess: BrainAccess | null;
  readonly capabilities: BrainCapabilityList | null;
  readonly accessControlled: boolean;
}

export interface DocumentEditAccessInputs {
  readonly brain: BrainEditAccess;
  readonly file: Pick<BrainAccess, 'canComment'> | null;
  readonly sessionEnded: boolean;
  readonly updateRequired: boolean;
  readonly phase: BrainOpenState['phase'];
}

const EDITABLE: BrainEditAccess = Object.freeze({ kind: 'editable', canComment: true });
const EDITABLE_WITHOUT_COMMENTS: BrainEditAccess = Object.freeze({
  kind: 'editable',
  canComment: false,
});
const VIEW_ONLY: BrainEditAccess = Object.freeze({ kind: 'view-only', canComment: false });
const VIEW_AND_COMMENT: BrainEditAccess = Object.freeze({ kind: 'view-only', canComment: true });
const LOADING: BrainEditAccess = Object.freeze({ kind: 'loading' });

function editAccessFrom({ canEdit, canComment }: BrainAccess): BrainEditAccess {
  if (canEdit) return canComment ? EDITABLE : EDITABLE_WITHOUT_COMMENTS;
  return canComment ? VIEW_AND_COMMENT : VIEW_ONLY;
}

export function classifyBrainEditAccess({
  entryAccess: entry,
  capabilities,
  accessControlled,
}: BrainEditAccessInputs): BrainEditAccess {
  if (capabilities !== null) return editAccessFrom(accessFromCapabilities(capabilities));
  if (entry !== null) return editAccessFrom(entry);
  return accessControlled ? LOADING : EDITABLE;
}

export function accessFromCapabilities(capabilities: BrainCapabilityList): BrainAccess {
  const read = readBrainCapabilities(capabilities);
  return { canEdit: can(read, 'edit'), canComment: can(read, 'comment') };
}

export function brainCan(
  capabilities: BrainCapabilityList,
  action: BrainCapabilityAction,
): boolean {
  return can(readBrainCapabilities(capabilities), action);
}

export function fileViewAccess(capabilities: DocumentCapabilityList | undefined): BrainAccess {
  return {
    canEdit: false,
    canComment:
      capabilities !== undefined && can(readDocumentCapabilities(capabilities), 'comment'),
  };
}

export function classifyDocumentEditAccess({
  brain,
  file,
  sessionEnded,
  updateRequired,
  phase,
}: DocumentEditAccessInputs): DocumentEditAccess {
  if (sessionEnded || updateRequired) return VIEW_ONLY;
  if (file !== null) return file.canComment ? VIEW_AND_COMMENT : VIEW_ONLY;
  if (phase !== 'open') return { kind: 'write-held', phase, brain };
  return brain;
}

export function accessWithoutHold(access: DocumentEditAccess): BrainAccess {
  switch (access.kind) {
    case 'loading':
      return VIEW_ONLY_ACCESS;
    case 'editable':
      return access.canComment ? UNRESTRICTED_ACCESS : EDIT_ONLY_ACCESS;
    case 'view-only':
      return access.canComment ? COMMENT_ONLY_ACCESS : VIEW_ONLY_ACCESS;
    case 'write-held':
      return accessWithoutHold(access.brain);
  }
}

export function editsNow(access: DocumentEditAccess): boolean {
  return access.kind !== 'write-held' && accessWithoutHold(access).canEdit;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry !== null && typeof entry === 'object' && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : entry,
  );
}

function reportedAccess(bound: BoundPrincipal) {
  if (bound.kind === 'pending-brain') return bound.kind;
  return canonicalJson(bound.principal.capabilities);
}

function samePrincipal(bound: BoundPrincipal | null, next: BoundPrincipal): boolean {
  return (
    bound !== null &&
    bound.principal.id === next.principal.id &&
    reportedAccess(bound) === reportedAccess(next)
  );
}

function sameAccess(a: BrainAccess, b: BrainAccess): boolean {
  return a.canEdit === b.canEdit && a.canComment === b.canComment;
}

let editAccessSnapshot: {
  readonly entry: BrainAccess | null;
  readonly principal: BoundPrincipal | null;
  readonly accessControlled: boolean;
  readonly access: BrainEditAccess;
} | null = null;

export function getBrowserBrainEditAccess(): BrainEditAccess {
  const accessControlled = isCloudHost();
  if (
    editAccessSnapshot?.entry !== entryAccess ||
    editAccessSnapshot.principal !== browserBrainPrincipal ||
    editAccessSnapshot.accessControlled !== accessControlled
  )
    editAccessSnapshot = {
      entry: entryAccess,
      principal: browserBrainPrincipal,
      accessControlled,
      access: classifyBrainEditAccess({
        entryAccess,
        capabilities: getBrowserBrainPrincipalReply()?.capabilities ?? null,
        accessControlled,
      }),
    };
  return editAccessSnapshot.access;
}

export function getBrowserBrainAccess(): BrainAccess {
  return accessWithoutHold(getBrowserBrainEditAccess());
}

export function getBrowserBrainId(): string | null {
  return browserBrainId;
}

export function useBrowserBrainId(): string | null {
  return useSyncExternalStore(subscribeBrowserBrain, getBrowserBrainId, getBrowserBrainId);
}

export function pinBrowserLocalBrainId(brainId: string, windowLike?: WindowLike): void {
  if (brainHost(windowLike) !== 'browser-local' || !rememberBrowserLocalBrainId(brainId)) return;
  for (const listener of browserBrainListeners) listener();
}

export function getCollaborationBrainId(
  readOnlyFile: boolean,
  windowLike?: WindowLike,
): string | undefined {
  if (readOnlyFile) return undefined;
  if (!onDesktop(windowLike)) return getPinnedBrowserLocalBrainId();
  const shown = getShownBrain();
  return shown?.kind === 'local' ? shown.brain.brainId : undefined;
}

function subscribeCollaborationBrain(listener: () => void): () => void {
  const stopBrowser = subscribeBrowserBrain(listener);
  const stopShown = subscribeShownBrain(listener);
  return () => {
    stopBrowser();
    stopShown();
  };
}

export function useCollaborationBrainId(readOnlyFile: boolean): string | undefined {
  const snapshot = () => getCollaborationBrainId(readOnlyFile);
  return useSyncExternalStore(subscribeCollaborationBrain, snapshot, snapshot);
}

type WindowLike =
  | {
      okDesktop?: object;
      location?: { pathname?: string };
      document?: Pick<Document, 'querySelector'>;
    }
  | undefined;

function currentWindow(windowLike?: WindowLike): WindowLike {
  if (windowLike !== undefined) return windowLike;
  return typeof window === 'undefined' ? undefined : (window as WindowLike);
}

function onDesktop(windowLike?: WindowLike): boolean {
  return currentWindow(windowLike)?.okDesktop !== undefined;
}

export function isDesktopPage(windowLike?: WindowLike): boolean {
  return onDesktop(windowLike);
}

export function isShellPage(windowLike?: WindowLike): boolean {
  if (onDesktop(windowLike)) return true;
  const target = currentWindow(windowLike);
  return target?.document !== undefined && isCloudWebShell(target.document);
}

function subscribeToServedBrain(listener: () => void): () => void {
  const stopCapabilities = subscribeToServerCapabilities(listener);
  const stopScope = subscribeShownBrain(listener);
  return () => {
    stopCapabilities();
    stopScope();
  };
}

export interface CloudBrain {
  readonly origin: string;
  readonly brainId: string;
  readonly projectUrl: string;
}

export function getCloudBrain(windowLike?: WindowLike): CloudBrain | null {
  const shown = getShownBrain();
  if (!onDesktop(windowLike) || shown?.kind !== 'cloud') return null;
  const origin = shown.brain.account.server;
  const brainId = shown.brain.brainId;
  return { origin, brainId, projectUrl: cloudBrainBaseUrl(origin, brainId) };
}

function browserLocalFs(windowLike?: WindowLike): boolean {
  const advertised = getAdvertisedServerCapabilities()?.brainCapabilities;
  if (advertised !== null && advertised !== undefined) return advertised.localFs;
  return unansweredLocalDefault(windowLike);
}

export function hasLocalFs(windowLike?: WindowLike): boolean {
  if (onDesktop(windowLike)) return shownOnThisComputer(getShownBrain());
  return browserLocalFs(windowLike);
}

export function useHasLocalFs(): boolean {
  return useSyncExternalStore(subscribeToServedBrain, hasLocalFs, hasLocalFs);
}

export function hasBrainServer(windowLike?: WindowLike): boolean {
  if (onDesktop(windowLike)) return getShownBrain() !== null;
  const document = currentWindow(windowLike)?.document;
  if (document === undefined) return true;
  if (isLauncherShell(document)) return false;
  return !isCloudWebShell(document) || getBrainDataPath() !== null;
}

function unansweredLocalDefault(windowLike?: WindowLike): boolean {
  if (onDesktop(windowLike)) return shownOnThisComputer(getShownBrain());
  return brainHost(windowLike) === 'browser-local' && hasBrainServer(windowLike);
}

export function hasLinkGraph(windowLike?: WindowLike): boolean {
  const advertised = getAdvertisedServerCapabilities()?.linkGraph;
  if (advertised !== null && advertised !== undefined) return advertised;
  return unansweredLocalDefault(windowLike);
}

export function useHasLinkGraph(): boolean {
  return useSyncExternalStore(subscribeToServerCapabilities, hasLinkGraph, hasLinkGraph);
}

export function serverServesAgentThreads(windowLike?: WindowLike): boolean {
  const advertised = getAdvertisedServerCapabilities()?.agentThreads;
  if (advertised !== null && advertised !== undefined) return advertised;
  return unansweredLocalDefault(windowLike);
}

export function useServerServesAgentThreads(): boolean {
  return useSyncExternalStore(
    subscribeToServerCapabilities,
    serverServesAgentThreads,
    serverServesAgentThreads,
  );
}

export function serverServesSearch(windowLike?: WindowLike): boolean {
  const advertised = getAdvertisedServerCapabilities()?.search;
  if (advertised !== null && advertised !== undefined) return advertised.query;
  if (onDesktop(windowLike)) return getShownBrain() !== null;
  return true;
}

export function useServerServesSearch(): boolean {
  return useSyncExternalStore(subscribeToServedBrain, serverServesSearch, serverServesSearch);
}

function workspacePaletteMode(): 'pending' | 'search' | 'files' | 'unavailable' {
  const advertised = getAdvertisedServerCapabilities()?.search?.query;
  if (advertised === true) return 'search';
  if (advertised === false) return hasBrainServer() ? 'files' : 'unavailable';
  return serverServesSearch() ? 'pending' : 'unavailable';
}

export function useWorkspacePaletteMode() {
  return useSyncExternalStore(subscribeToServedBrain, workspacePaletteMode, workspacePaletteMode);
}

function localFilesConfirmed(windowLike?: WindowLike): boolean {
  if (onDesktop(windowLike)) return shownOnThisComputer(getShownBrain());
  return getAdvertisedServerCapabilities()?.brainCapabilities?.localFs === true;
}

export function useLocalFilesConfirmed(): boolean {
  return useSyncExternalStore(subscribeToServedBrain, localFilesConfirmed, localFilesConfirmed);
}

export function resolveStorageNamespace(windowLike?: WindowLike): string | null {
  if (!onDesktop(windowLike)) return browserBrainId;
  const shown = getShownBrain();
  switch (shown?.kind) {
    case undefined:
      return null;
    case 'cloud':
      return cloudBrainStorageKey(
        cloudBrainBaseUrl(shown.brain.account.server, shown.brain.brainId),
      );
    case 'local':
      return brainKey(shown.brain);
    case 'lone-file':
      return shown.path;
  }
}

type ControlPlane =
  | { readonly kind: 'none' }
  | { readonly kind: 'cloud'; readonly links: AccountLinks | null };

type BrainHost = 'desktop-local' | 'desktop-cloud' | 'browser-local' | 'browser-cloud';

export type SlideDecks = 'preview' | 'source-only' | 'dual-mode';

interface BrainCapabilities {
  readonly desktopWindow: boolean;
  readonly slideDecks: SlideDecks;
  readonly cloudFolderMirror: boolean;
  readonly rendererVersionDrift: boolean;
  readonly restartServer: boolean;
  readonly cloudAssetUploads: boolean;
  readonly desktopLogsOnly: boolean;
  readonly mentionPeopleAtLaunch: boolean;
  readonly hostSavesDownloads: boolean;
  readonly oversizePages: 'read-only' | 'refused';
  readonly textDocuments: 'by-name' | 'catalog';
  readonly releaseReplacedPreviewPages: boolean;
}

const CAPABILITIES: Record<BrainHost, BrainCapabilities> = {
  'desktop-local': {
    desktopWindow: true,
    slideDecks: 'preview',
    cloudFolderMirror: false,
    rendererVersionDrift: false,
    restartServer: true,
    cloudAssetUploads: false,
    desktopLogsOnly: false,
    mentionPeopleAtLaunch: false,
    hostSavesDownloads: false,
    oversizePages: 'read-only',
    textDocuments: 'by-name',
    releaseReplacedPreviewPages: false,
  },
  'desktop-cloud': {
    desktopWindow: true,
    slideDecks: 'preview',
    cloudFolderMirror: true,
    rendererVersionDrift: true,
    restartServer: false,
    cloudAssetUploads: true,
    desktopLogsOnly: true,
    mentionPeopleAtLaunch: true,
    hostSavesDownloads: true,
    oversizePages: 'refused',
    textDocuments: 'catalog',
    releaseReplacedPreviewPages: true,
  },
  'browser-local': {
    desktopWindow: false,
    slideDecks: 'dual-mode',
    cloudFolderMirror: false,
    rendererVersionDrift: false,
    restartServer: false,
    cloudAssetUploads: false,
    desktopLogsOnly: false,
    mentionPeopleAtLaunch: false,
    hostSavesDownloads: false,
    oversizePages: 'read-only',
    textDocuments: 'by-name',
    releaseReplacedPreviewPages: false,
  },
  'browser-cloud': {
    desktopWindow: false,
    slideDecks: 'source-only',
    cloudFolderMirror: false,
    rendererVersionDrift: false,
    restartServer: false,
    cloudAssetUploads: true,
    desktopLogsOnly: false,
    mentionPeopleAtLaunch: false,
    hostSavesDownloads: false,
    oversizePages: 'refused',
    textDocuments: 'catalog',
    releaseReplacedPreviewPages: true,
  },
};

function brainHost(windowLike?: WindowLike): BrainHost {
  if (onDesktop(windowLike))
    return getShownBrain()?.kind === 'cloud' ? 'desktop-cloud' : 'desktop-local';
  return isBrowserCloudWeb(currentWindow(windowLike)) ? 'browser-cloud' : 'browser-local';
}

function isBrowserCloudWeb(target: WindowLike): boolean {
  const pathname = target?.location?.pathname;
  if (typeof pathname === 'string' && brainPathPrefix(pathname) !== null) return true;
  return target?.document !== undefined && isCloudWebShell(target.document);
}

const DESKTOP_LONE_FILE: BrainCapabilities = {
  ...CAPABILITIES['desktop-local'],
  slideDecks: 'dual-mode',
};

export function brainCapabilities(windowLike?: WindowLike): BrainCapabilities {
  const host = brainHost(windowLike);
  return host === 'desktop-local' && getShownBrain()?.kind === 'lone-file'
    ? DESKTOP_LONE_FILE
    : CAPABILITIES[host];
}

export function boardAssetOpensAsDocument(path: string, windowLike?: WindowLike): boolean {
  return isExcalidrawDocFile(path) && brainCapabilities(windowLike).textDocuments === 'by-name';
}

export function publicApiBrainId(windowLike?: WindowLike): string | null {
  const cloudBrainId = getCloudBrain(windowLike)?.brainId;
  if (cloudBrainId !== undefined) return cloudBrainId;
  if (!onDesktop(windowLike)) {
    const pinned = getPinnedBrowserLocalBrainId();
    if (pinned !== undefined && brainHost(windowLike) === 'browser-local') return pinned;
  }
  if (browserBrainId !== null) {
    const shown = getShownBrain();
    return onDesktop(windowLike) && shown?.kind === 'local' ? shown.brain.brainId : browserBrainId;
  }
  if (currentWindow(windowLike) === undefined) return null;
  const host = brainHost(windowLike);
  return host === 'desktop-local' || host === 'browser-local' ? LOCAL_BRAIN_ALIAS : null;
}

const NO_CONTROL_PLANE: ControlPlane = { kind: 'none' };
let cloudControlPlane: ControlPlane = { kind: 'cloud', links: null };
const controlPlaneListeners = new Set<() => void>();

export function setControlPlaneLinks(links: AccountLinks | null): void {
  const current = cloudControlPlane.kind === 'cloud' ? cloudControlPlane.links : null;
  if (
    current === links ||
    (current !== null &&
      links !== null &&
      current.workspaceId === links.workspaceId &&
      current.signOutUrl === links.signOutUrl &&
      current.loginUrl === links.loginUrl)
  )
    return;
  cloudControlPlane = { kind: 'cloud', links };
  for (const listener of controlPlaneListeners) listener();
}

export function isCloudHost(windowLike?: WindowLike): boolean {
  const host = brainHost(windowLike);
  return host === 'desktop-cloud' || host === 'browser-cloud';
}

export function getControlPlane(windowLike?: WindowLike): ControlPlane {
  return isCloudHost(windowLike) ? cloudControlPlane : NO_CONTROL_PLANE;
}

function subscribeControlPlane(listener: () => void): () => void {
  controlPlaneListeners.add(listener);
  return () => {
    controlPlaneListeners.delete(listener);
  };
}

export function useControlPlane(): ControlPlane {
  return useSyncExternalStore(subscribeControlPlane, getControlPlane, getControlPlane);
}

registerBrainScopeReset(() => {
  entryAccess = null;
  setBrowserBrainId(null);
  editAccessSnapshot = null;
  setControlPlaneLinks(null);
});
