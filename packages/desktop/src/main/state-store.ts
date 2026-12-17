import { randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { extname, isAbsolute, join } from 'node:path';
import {
  currentCloudBrainUrl,
  isValidAttachmentFolderPath,
  normalizeAttachmentFolderPath,
  SUPPORTED_DOC_EXTENSIONS,
  TERMINAL_CLI_IDS,
} from '@inkeep/openknowledge-core';
import {
  type OkTerminalLayout,
  type OkTerminalLayoutWrite,
  type OkTerminalRestartLaunch,
  type OkTerminalRestartSnapshot,
  type OkTerminalRestartTab,
  parseAgentsSplit,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { type DocumentPath, DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import {
  type BrainIdentity,
  BrainIdentitySchema,
  brainKey,
  type CloudServer,
  type PlaceRef,
  PlaceRefSchema,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import {
  CloudFolderSyncBindingSchema,
  FOLDER_BINDING_BRAIN_KEYS,
} from '@inkeep/openknowledge-core/server';
import {
  readStoredBrainRecord,
  writeStoredBrainKeys,
} from '@inkeep/openknowledge-core/stored-brain-keys';
import { normalizeTerminalRightWidth } from '@inkeep/openknowledge-core/terminal-layout';
import { errnoCodeOrUnknown } from '@inkeep/openknowledge-core/util/cause-code';
import {
  type AssetHandoffRecords,
  type CloudFolderBinding,
  parseAssetHandoffs,
  sameCloudFolderBindingSlot,
} from '@inkeep/openknowledge-daemon/bindings';
import { z } from 'zod';
import { isCloudBrainKey } from './cloud/types.ts';
import { getLogger } from './desktop-logger.ts';
import type { AgentsDockOrder } from './terminal-dock-memory.ts';

type BrainKind = 'local' | 'cloud';

export interface StoredRecentBrain {
  path: string;
  name: string;
  lastOpenedAt: string;
  kind: BrainKind;
  projectUrl?: string;
  issuer?: string;
  missing?: boolean;
}

export interface PersistedWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  isMaximized: boolean;
  isFullScreen: boolean;
}

export type RestoredWindow =
  | { kind: 'project'; projectPath: string }
  | { kind: 'cloud'; projectUrl: string }
  | { kind: 'file'; filePath: string }
  | {
      kind: 'doc';
      projectPath: string;
      path: string;
      bounds?: PersistedWindowBounds;
    };

export function windowRestoreKey(w: RestoredWindow): string {
  if (w.kind === 'project') return w.projectPath;
  if (w.kind === 'cloud') return w.projectUrl;
  if (w.kind === 'file') return w.filePath;
  return `\u0000doc:${w.projectPath}\u0000${w.path}`;
}

export function restoreSurvivorPath(w: RestoredWindow): string {
  if (w.kind === 'file') return w.filePath;
  if (w.kind === 'cloud') return w.projectUrl;
  return w.projectPath;
}

export function restoreNeedsDiskProbe(w: RestoredWindow): boolean {
  if (w.kind === 'cloud') return false;
  return !isCloudBrainKey(restoreSurvivorPath(w));
}

interface RecentFile {
  path: string;
  name: string;
  lastOpenedAt: string;
}

export interface RecentBrain {
  readonly brain: BrainIdentity;
  readonly name: string;
  readonly openedAt: string;
}

export type SavedWindowTarget =
  | {
      readonly kind: 'brain';
      readonly brain: BrainIdentity;
      readonly path?: string;
      readonly currentPath?: string;
    }
  | { readonly kind: 'home'; readonly place: PlaceRef };

export type SavedWindow =
  | {
      readonly kind: 'main';
      readonly target: SavedWindowTarget | null;
      readonly bounds: PersistedWindowBounds | null;
    }
  | {
      readonly kind: 'lone-file';
      readonly path: string;
      readonly bounds: PersistedWindowBounds | null;
    }
  | {
      readonly kind: 'note';
      readonly brain: BrainIdentity;
      readonly path: DocumentPath;
      readonly bounds: PersistedWindowBounds | null;
    };

export type DockOwner =
  | { readonly kind: 'brain'; readonly brain: BrainIdentity }
  | { readonly kind: 'lone-file'; readonly path: string };

export interface PersistedTerminalDockState {
  terminalVisible: boolean;
  terminalSnapshot: OkTerminalRestartSnapshot;
  agentPanelVisible: boolean;
  agentsOrder?: AgentsDockOrder;
}

export type UpdateChannel = 'latest' | 'beta' | 'cloud';

export type CloudAssetDrop = {
  readonly sha256: string;
  readonly writtenMs: number;
} & (
  | { readonly folder?: undefined; readonly root?: undefined }
  | { readonly folder: string; readonly root?: CloudAssetRootKind }
);

export type CloudAssetDrops = Readonly<Record<string, Readonly<Record<string, CloudAssetDrop>>>>;

const CLOUD_ASSET_ROOT_KINDS = ['folder', 'staging'] as const;

export type CloudAssetRootKind = (typeof CLOUD_ASSET_ROOT_KINDS)[number];

export type CloudAssetHandoffs = AssetHandoffRecords;
export const CURRENT_SCHEMA_VERSION = 1;

export const MAX_SUPPORTED_SCHEMA_VERSION = 1;

export interface AppState {
  recentBrains: RecentBrain[];
  savedWindows: SavedWindow[] | null;
  recentProjects: StoredRecentBrain[];
  recentFiles: RecentFile[];
  lastOpenedProject: string | null;
  versionPendingInstall: string | null;
  stagedInstallerPath: string | null;
  attemptedInstall: string | null;
  attemptedInstallSurfacedCount: number;
  versionPendingInstallStagedAt: number | null;
  attemptedInstallStagingAgeMs: number | null;
  attemptedInstallHandoffAt: number | null;
  attemptedInstallDeferredBoots: number;
  lastSeenVersion: string | null;
  lastSuccessfulCheckAt: string | null;
  stuckHintShown: boolean;
  dismissedRepairForBundle: string | null;
  projectWindowBounds: Record<string, PersistedWindowBounds>;
  noteWindowBounds: Record<string, PersistedWindowBounds>;
  terminalDockStates: Record<string, PersistedTerminalDockState>;
  terminalLayout: OkTerminalLayout;
  schemaVersion: number;
  lastUsedProjectParent: string | null;
  pendingWindowRestore: RestoredWindow[] | null;
  relaunchedForUpdate: boolean;
  cloudFolders: CloudFolderBinding[];
  cloudAttachmentFolders: Record<string, string>;
  cloudAssetDrops: CloudAssetDrops;
  cloudAssetHandoffs: CloudAssetHandoffs;
  gaveUpOnVersion: string | null;
  dismissedUpdateVersion: string | null;
}

const RECENT_CAP = 20;
const RECENT_FILES_CAP = 20;

function nonNegativeIntOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function nonEmptyStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function nonNegativeIntOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

function currentKeys<T>(record: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [key, value] of Object.entries(record)) {
    const current = currentCloudBrainUrl(key);
    if (!Object.hasOwn(out, current)) out[current] = value;
  }
  return out;
}

export function emptyState(): AppState {
  return {
    recentBrains: [],
    savedWindows: null,
    recentProjects: [],
    recentFiles: [],
    lastOpenedProject: null,
    versionPendingInstall: null,
    stagedInstallerPath: null,
    attemptedInstall: null,
    attemptedInstallSurfacedCount: 0,
    versionPendingInstallStagedAt: null,
    attemptedInstallStagingAgeMs: null,
    attemptedInstallHandoffAt: null,
    attemptedInstallDeferredBoots: 0,
    lastSeenVersion: null,
    lastSuccessfulCheckAt: null,
    stuckHintShown: false,
    dismissedRepairForBundle: null,
    projectWindowBounds: {},
    noteWindowBounds: {},
    terminalDockStates: {},
    terminalLayout: {},
    schemaVersion: CURRENT_SCHEMA_VERSION,
    lastUsedProjectParent: null,
    pendingWindowRestore: null,
    relaunchedForUpdate: false,
    cloudFolders: [],
    cloudAttachmentFolders: {},
    cloudAssetDrops: {},
    cloudAssetHandoffs: {},
    gaveUpOnVersion: null,
    dismissedUpdateVersion: null,
  };
}

export function setLastUsedBrainParent(state: AppState, parent: string): AppState {
  return { ...state, lastUsedProjectParent: parent };
}

export function setCloudFolder(state: AppState, binding: CloudFolderBinding): AppState {
  const filtered = state.cloudFolders.filter((b) => !sameCloudFolderBindingSlot(b, binding));
  return { ...state, cloudFolders: [...filtered, { ...binding }] };
}

export function removeCloudFolder(state: AppState, brainUrl: string, folder: string): AppState {
  return {
    ...state,
    cloudFolders: state.cloudFolders.filter(
      (b) => b.projectUrl !== brainUrl || b.folder !== folder,
    ),
  };
}

const PersistedCloudFolderBindingSchema = CloudFolderSyncBindingSchema.extend({
  projectUrl: z.string().min(1),
  folder: z.string().min(1),
});

function parseCloudFolders(raw: unknown): CloudFolderBinding[] {
  if (!Array.isArray(raw)) return [];
  const out: CloudFolderBinding[] = [];
  for (const candidate of raw) {
    const item = readStoredBrainRecord(candidate, FOLDER_BINDING_BRAIN_KEYS);
    if (item === undefined) continue;
    const principalId =
      typeof item.principalId === 'string' && item.principalId.length > 0 ? item.principalId : null;
    const { undrained, ...fields } = item;
    const parsed = PersistedCloudFolderBindingSchema.safeParse({
      ...fields,
      principalId,
      ...(undrained === true ? { undrained: true } : {}),
    });
    if (!parsed.success) continue;
    const binding = { ...parsed.data, projectUrl: currentCloudBrainUrl(parsed.data.projectUrl) };
    if (out.some((kept) => sameCloudFolderBindingSlot(kept, binding))) continue;
    out.push(binding);
  }
  return out;
}

function parseCloudAttachmentFolders(raw: unknown): Record<string, string> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [brainUrl, value] of Object.entries(raw)) {
    if (brainUrl.length === 0 || typeof value !== 'string') continue;
    if (!isValidAttachmentFolderPath(value)) continue;
    out[brainUrl] = normalizeAttachmentFolderPath(value);
  }
  return currentKeys(out);
}

export function cloudAttachmentFolderOf(state: AppState, brainUrl: string): string | undefined {
  return Object.hasOwn(state.cloudAttachmentFolders, brainUrl)
    ? state.cloudAttachmentFolders[brainUrl]
    : undefined;
}

export function setCloudAttachmentFolder(
  state: AppState,
  brainUrl: string,
  attachmentFolderPath: string,
): AppState {
  return {
    ...state,
    cloudAttachmentFolders: { ...state.cloudAttachmentFolders, [brainUrl]: attachmentFolderPath },
  };
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

function parseCloudAssetDrop(raw: unknown): CloudAssetDrop | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const { sha256, writtenMs, folder, root } = raw as Record<string, unknown>;
  if (typeof sha256 !== 'string' || !SHA256_HEX.test(sha256)) return null;
  if (typeof writtenMs !== 'number' || !Number.isFinite(writtenMs) || writtenMs < 0) return null;
  if (folder === undefined) return root === undefined ? { sha256, writtenMs } : null;
  if (typeof folder !== 'string' || folder.length === 0) return null;
  if (root === undefined) return { sha256, writtenMs, folder };
  if (!isCloudAssetRootKind(root)) return null;
  return { sha256, writtenMs, folder, root };
}

function parseCloudAssetDrops(raw: unknown): CloudAssetDrops {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const out: Record<string, Record<string, CloudAssetDrop>> = {};
  for (const [brainUrl, rawDrops] of Object.entries(raw)) {
    if (brainUrl.length === 0) continue;
    if (typeof rawDrops !== 'object' || rawDrops === null || Array.isArray(rawDrops)) continue;
    const drops: Record<string, CloudAssetDrop> = {};
    for (const [relPath, rawDrop] of Object.entries(rawDrops)) {
      const drop = relPath.length === 0 ? null : parseCloudAssetDrop(rawDrop);
      if (drop !== null) drops[relPath] = drop;
    }
    if (Object.keys(drops).length === 0) continue;
    const current = currentCloudBrainUrl(brainUrl);
    out[current] = { ...drops, ...out[current] };
  }
  return out;
}

function isCloudAssetRootKind(value: unknown): value is CloudAssetRootKind {
  return CLOUD_ASSET_ROOT_KINDS.some((kind) => kind === value);
}

function parsePersistedWindowBounds(raw: unknown): PersistedWindowBounds | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  if (
    !isFiniteNumber(obj.x) ||
    !isFiniteNumber(obj.y) ||
    !isFiniteNumber(obj.width) ||
    !isFiniteNumber(obj.height)
  ) {
    return null;
  }
  if (obj.width <= 0 || obj.height <= 0) return null;
  return {
    x: Math.round(obj.x),
    y: Math.round(obj.y),
    width: Math.round(obj.width),
    height: Math.round(obj.height),
    isMaximized: obj.isMaximized === true,
    isFullScreen: obj.isFullScreen === true,
  };
}

function decodedPart(part: string): string | undefined {
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
}

function brainOfKey(key: string): BrainIdentity | undefined {
  const parts = key.split('/');
  const decoded = parts.map(decodedPart);
  if (parts.length === 2 && parts[0] === 'local' && decoded[1] !== undefined) {
    const brainId = parseDeviceBrainId(decoded[1]);
    return brainId === undefined ? undefined : { host: 'device', brainId };
  }
  if (parts.length === 3 && parts[1] === 'b' && decoded[0] !== undefined) {
    const server = parseCloudServer(decoded[0]);
    const brainId = decoded[2] === undefined ? undefined : parseCloudBrainId(decoded[2]);
    return server === undefined || brainId === undefined
      ? undefined
      : { host: 'cloud', server, brainId };
  }
  return undefined;
}

function isLoneFileKey(key: string): boolean {
  return (
    isAbsolute(key) &&
    (SUPPORTED_DOC_EXTENSIONS as readonly string[]).includes(extname(key).toLowerCase())
  );
}

export function dockOwnerKey(owner: DockOwner): string {
  return owner.kind === 'brain' ? brainKey(owner.brain) : owner.path;
}

function parseNoteWindowBounds(raw: unknown): Record<string, PersistedWindowBounds> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const boundsByBrain: Record<string, PersistedWindowBounds> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (brainOfKey(key) === undefined) continue;
    const bounds = parsePersistedWindowBounds(value);
    if (bounds !== null) boundsByBrain[key] = bounds;
  }
  return boundsByBrain;
}

const RecentBrainSchema = z.object({
  brain: BrainIdentitySchema,
  name: z.string(),
  openedAt: z.string(),
});

function parseRecentBrains(raw: unknown): RecentBrain[] {
  if (!Array.isArray(raw)) return [];
  const out: RecentBrain[] = [];
  const seen = new Set<string>();
  for (const candidate of raw) {
    const parsed = RecentBrainSchema.safeParse(candidate);
    if (!parsed.success) continue;
    const key = brainKey(parsed.data.brain);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(parsed.data);
  }
  return out.slice(0, RECENT_CAP);
}

const SavedWindowTargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('brain'),
    brain: BrainIdentitySchema,
    path: z.string().min(1).optional(),
    currentPath: z.string().min(1).optional(),
  }),
  z.object({ kind: z.literal('home'), place: PlaceRefSchema }),
]);

const SavedWindowSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('main'), target: SavedWindowTargetSchema.nullable() }),
  z.object({ kind: z.literal('lone-file'), path: z.string().min(1) }),
  z.object({ kind: z.literal('note'), brain: BrainIdentitySchema, path: DocumentPathSchema }),
]);

function parseSavedWindows(raw: unknown): SavedWindow[] | null {
  if (!Array.isArray(raw)) return null;
  const out: SavedWindow[] = [];
  for (const candidate of raw) {
    const parsed = SavedWindowSchema.safeParse(candidate);
    if (!parsed.success) continue;
    const bounds = parsePersistedWindowBounds(
      typeof candidate === 'object' && candidate !== null && 'bounds' in candidate
        ? candidate.bounds
        : null,
    );
    out.push({ ...parsed.data, bounds });
  }
  return out;
}

function parseRecentFiles(raw: unknown): RecentFile[] {
  if (!Array.isArray(raw)) return [];
  const out: RecentFile[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    if (typeof r !== 'object' || r === null) continue;
    const item = r as Record<string, unknown>;
    if (
      typeof item.path === 'string' &&
      item.path.length > 0 &&
      typeof item.name === 'string' &&
      typeof item.lastOpenedAt === 'string' &&
      !seen.has(item.path)
    ) {
      seen.add(item.path);
      out.push({ path: item.path, name: item.name, lastOpenedAt: item.lastOpenedAt });
    }
  }
  return out;
}

export function addRecentBrain(state: AppState, brainPath: string, name: string): AppState {
  const now = new Date().toISOString();
  const filtered = state.recentProjects.filter((p) => p.path !== brainPath);
  const entry: StoredRecentBrain = {
    path: brainPath,
    name,
    lastOpenedAt: now,
    kind: 'local',
  };
  const updated: StoredRecentBrain[] = [entry, ...filtered].slice(0, RECENT_CAP);
  return { ...state, recentProjects: updated, lastOpenedProject: brainPath };
}

export function addRecentCloudBrain(
  state: AppState,
  brainUrl: string,
  name: string,
  issuer?: string,
): AppState {
  const now = new Date().toISOString();
  const prior = state.recentProjects.find((p) => p.path === brainUrl);
  const filtered = state.recentProjects.filter((p) => p.path !== brainUrl);
  const entry: StoredRecentBrain = {
    path: brainUrl,
    name,
    lastOpenedAt: now,
    kind: 'cloud',
    projectUrl: brainUrl,
  };
  const rememberedIssuer = issuer !== undefined && issuer.length > 0 ? issuer : prior?.issuer;
  if (rememberedIssuer !== undefined) entry.issuer = rememberedIssuer;
  const updated: StoredRecentBrain[] = [entry, ...filtered].slice(0, RECENT_CAP);
  return { ...state, recentProjects: updated, lastOpenedProject: brainUrl };
}

export function addRecentFile(state: AppState, filePath: string, name: string): AppState {
  const now = new Date().toISOString();
  const filtered = state.recentFiles.filter((f) => f.path !== filePath);
  const updated: RecentFile[] = [{ path: filePath, name, lastOpenedAt: now }, ...filtered].slice(
    0,
    RECENT_FILES_CAP,
  );
  return { ...state, recentFiles: updated };
}

export function removeRecentBrain(state: AppState, brainPath: string): AppState {
  const brainWindowBounds = { ...state.projectWindowBounds };
  delete brainWindowBounds[brainPath];
  const noteWindowBounds = { ...state.noteWindowBounds };
  delete noteWindowBounds[brainPath];
  const terminalDockStates = { ...state.terminalDockStates };
  delete terminalDockStates[brainPath];
  return {
    ...state,
    recentProjects: state.recentProjects.filter((p) => p.path !== brainPath),
    lastOpenedProject: state.lastOpenedProject === brainPath ? null : state.lastOpenedProject,
    projectWindowBounds: brainWindowBounds,
    noteWindowBounds,
    terminalDockStates,
  };
}

export function recordRecentBrain(state: AppState, recent: RecentBrain): AppState {
  const key = brainKey(recent.brain);
  const others = state.recentBrains.filter((entry) => brainKey(entry.brain) !== key);
  return { ...state, recentBrains: [recent, ...others].slice(0, RECENT_CAP) };
}

export function renameRecentBrain(state: AppState, brain: BrainIdentity, name: string): AppState {
  const key = brainKey(brain);
  return {
    ...state,
    recentBrains: state.recentBrains.map((entry) =>
      brainKey(entry.brain) === key ? { ...entry, name } : entry,
    ),
  };
}

export function clearRecentBrains(state: AppState): AppState {
  return { ...state, recentBrains: [] };
}

export function forgetRecentBrain(state: AppState, brain: BrainIdentity): AppState {
  const key = brainKey(brain);
  return {
    ...state,
    recentBrains: state.recentBrains.filter((entry) => brainKey(entry.brain) !== key),
  };
}

export function forgetRecentCloudBrains(state: AppState, server: CloudServer): AppState {
  return {
    ...state,
    recentBrains: state.recentBrains.filter(
      ({ brain }) => brain.host !== 'cloud' || brain.server !== server,
    ),
  };
}

function savedWindowBrain(window: SavedWindow): BrainIdentity | null {
  switch (window.kind) {
    case 'main':
      return window.target?.kind === 'brain' ? window.target.brain : null;
    case 'note':
      return window.brain;
    case 'lone-file':
      return null;
  }
}

export function forgetBrainRecords(state: AppState, brain: BrainIdentity): AppState {
  const key = brainKey(brain);
  const shows = (window: SavedWindow) => {
    const shown = savedWindowBrain(window);
    return shown !== null && brainKey(shown) === key;
  };
  const noteWindowBounds = { ...state.noteWindowBounds };
  delete noteWindowBounds[key];
  const terminalDockStates = { ...state.terminalDockStates };
  delete terminalDockStates[key];
  return {
    ...state,
    recentBrains: state.recentBrains.filter((entry) => brainKey(entry.brain) !== key),
    savedWindows:
      state.savedWindows === null ? null : state.savedWindows.filter((window) => !shows(window)),
    noteWindowBounds,
    terminalDockStates,
  };
}

export function setSavedWindows(state: AppState, savedWindows: SavedWindow[] | null): AppState {
  return { ...state, savedWindows };
}

export function setBrainWindowBounds(
  state: AppState,
  brainPath: string,
  bounds: PersistedWindowBounds,
): AppState {
  return {
    ...state,
    projectWindowBounds: { ...state.projectWindowBounds, [brainPath]: bounds },
  };
}

export function setNoteWindowBounds(
  state: AppState,
  brainPath: string,
  bounds: PersistedWindowBounds,
): AppState {
  return {
    ...state,
    noteWindowBounds: { ...state.noteWindowBounds, [brainPath]: bounds },
  };
}

export function noteWindowBoundsOf(
  state: AppState,
  brain: BrainIdentity,
): PersistedWindowBounds | undefined {
  const key = brainKey(brain);
  return Object.hasOwn(state.noteWindowBounds, key) ? state.noteWindowBounds[key] : undefined;
}

export function setNoteWindowBoundsOf(
  state: AppState,
  brain: BrainIdentity,
  bounds: PersistedWindowBounds,
): AppState {
  return setNoteWindowBounds(state, brainKey(brain), bounds);
}

function emptyTerminalDockState(): PersistedTerminalDockState {
  return {
    terminalVisible: false,
    terminalSnapshot: { tabs: [], activeOrdinal: null },
    agentPanelVisible: false,
  };
}

const TERMINAL_CWD_MAX_LENGTH = 4096;

export function normalizeTerminalRestartLaunch(raw: unknown): OkTerminalRestartLaunch | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const launch = raw as Record<string, unknown>;
  if (launch.kind !== 'cli') return undefined;
  const cli = TERMINAL_CLI_IDS.find((id) => id === launch.cli);
  return cli === undefined ? undefined : { kind: 'cli', cli };
}

export function normalizeTerminalCwd(raw: unknown): string | undefined {
  return typeof raw === 'string' &&
    raw.length <= TERMINAL_CWD_MAX_LENGTH &&
    !raw.includes('\0') &&
    isAbsolute(raw)
    ? raw
    : undefined;
}

export function normalizeTerminalRestartSnapshot(raw: unknown): OkTerminalRestartSnapshot {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { tabs: [], activeOrdinal: null };
  }
  const obj = raw as Record<string, unknown>;
  const seenOrdinals = new Set<number>();
  const tabs = Array.isArray(obj.tabs)
    ? obj.tabs.flatMap((rawTab) => {
        if (typeof rawTab !== 'object' || rawTab === null || Array.isArray(rawTab)) return [];
        const tab = rawTab as Record<string, unknown>;
        if (
          typeof tab.ordinal !== 'number' ||
          !Number.isInteger(tab.ordinal) ||
          tab.ordinal < 1 ||
          seenOrdinals.has(tab.ordinal)
        ) {
          return [];
        }
        seenOrdinals.add(tab.ordinal);
        const restored: OkTerminalRestartTab = {
          ordinal: tab.ordinal,
          customLabel: typeof tab.customLabel === 'string' ? tab.customLabel : null,
        };
        const cwd = normalizeTerminalCwd(tab.cwd);
        if (cwd !== undefined) restored.cwd = cwd;
        const launch = normalizeTerminalRestartLaunch(tab.launch);
        if (launch !== undefined) restored.launch = launch;
        return [restored];
      })
    : [];
  const activeOrdinal =
    typeof obj.activeOrdinal === 'number' &&
    Number.isInteger(obj.activeOrdinal) &&
    seenOrdinals.has(obj.activeOrdinal)
      ? obj.activeOrdinal
      : null;
  return { tabs, activeOrdinal };
}

function parseDockOrder(raw: unknown): AgentsDockOrder | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const order = Array.isArray(obj.order)
    ? obj.order.filter((key): key is string => typeof key === 'string')
    : [];
  const activeKey = typeof obj.activeKey === 'string' ? obj.activeKey : null;
  const split = parseAgentsSplit(obj.split);
  return split === undefined ? { order, activeKey } : { order, activeKey, split };
}

function parsePersistedTerminalDockState(raw: unknown): PersistedTerminalDockState {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return emptyTerminalDockState();
  }
  const obj = raw as Record<string, unknown>;
  const agentsOrder = parseDockOrder(obj.agentsOrder);
  return {
    terminalVisible: obj.terminalVisible === true,
    terminalSnapshot: normalizeTerminalRestartSnapshot(obj.terminalSnapshot),
    agentPanelVisible: obj.agentPanelVisible === true,
    ...(agentsOrder === undefined ? {} : { agentsOrder }),
  };
}

function parseTerminalDockStates(raw: unknown): Record<string, PersistedTerminalDockState> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const states: Record<string, PersistedTerminalDockState> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (brainOfKey(key) !== undefined || isLoneFileKey(key))
      states[key] = parsePersistedTerminalDockState(value);
  }
  return states;
}

export function parseTerminalLayout(raw: unknown): OkTerminalLayout {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  return {
    ...(obj.placement === 'bottom' || obj.placement === 'right'
      ? { placement: obj.placement }
      : {}),
    ...(typeof obj.rightWidth === 'number' && Number.isFinite(obj.rightWidth)
      ? { rightWidth: normalizeTerminalRightWidth(obj.rightWidth) }
      : {}),
  };
}

export function setTerminalLayout(state: AppState, write: OkTerminalLayoutWrite): AppState {
  const incoming = parseTerminalLayout(write.layout);
  const terminalLayout =
    write.intent === 'choice'
      ? { ...state.terminalLayout, ...incoming }
      : { ...incoming, ...state.terminalLayout };
  return { ...state, terminalLayout };
}

export function dockStateOf(state: AppState, owner: DockOwner): PersistedTerminalDockState {
  return getTerminalDockState(state, dockOwnerKey(owner));
}

export function setDockStateOf(
  state: AppState,
  owner: DockOwner,
  dockState: PersistedTerminalDockState,
): AppState {
  return setTerminalDockState(state, dockOwnerKey(owner), dockState);
}

export function getTerminalDockState(
  state: AppState,
  brainPath: string,
): PersistedTerminalDockState {
  return state.terminalDockStates[brainPath] ?? emptyTerminalDockState();
}

export function setTerminalDockState(
  state: AppState,
  brainPath: string,
  dockState: PersistedTerminalDockState,
): AppState {
  return {
    ...state,
    terminalDockStates: {
      ...state.terminalDockStates,
      [brainPath]: parsePersistedTerminalDockState(dockState),
    },
  };
}

export interface SaveAppStateFs {
  existsSync: typeof existsSync;
  mkdirSync: typeof mkdirSync;
  writeFileSync: typeof writeFileSync;
  renameSync: typeof renameSync;
  unlinkSync: typeof unlinkSync;
}

const DEFAULT_FS: SaveAppStateFs = {
  existsSync,
  mkdirSync,
  writeFileSync,
  renameSync,
  unlinkSync,
};

const V0ProjectSchema = z.object({
  name: z.string().min(1),
  path: z.string().refine((path) => isAbsolute(path) && !path.includes('\0')),
});

export function backupV0RecentProjects(
  userDataDir: string,
  raw: unknown,
  write = writeFileSync,
): void {
  if (typeof raw !== 'object' || raw === null || !('recentProjects' in raw)) return;
  if (!Array.isArray(raw.recentProjects)) return;
  const projects = raw.recentProjects.slice(0, RECENT_CAP).flatMap((row) => {
    const project = V0ProjectSchema.safeParse(row);
    return project.success ? [project.data] : [];
  });
  if (projects.length === 0) return;
  const backup = join(userDataDir, 'v0-recent-projects.json');
  if (existsSync(backup)) return;
  try {
    const staged = `${backup}.${randomUUID()}.tmp`;
    try {
      write(staged, JSON.stringify(projects, null, 2), { flag: 'wx', mode: 0o600 });
      linkSync(staged, backup);
    } finally {
      rmSync(staged, { force: true });
    }
  } catch (error) {
    const code = errnoCodeOrUnknown(error);
    if (code !== 'EEXIST')
      getLogger('userdata-migration').warn({ code }, 'Could not back up recent v0 projects');
  }
}

function serializeAppState(state: AppState): Record<string, unknown> {
  const {
    recentProjects: _recentBrains,
    lastOpenedProject: _lastOpenedBrain,
    pendingWindowRestore: _pendingWindowRestore,
    projectWindowBounds: _brainWindowBounds,
    lastUsedProjectParent: lastUsedBrainParent,
    cloudFolders,
    ...rest
  } = state;
  return {
    ...rest,
    cloudFolders: cloudFolders.map((binding) =>
      writeStoredBrainKeys(binding, FOLDER_BINDING_BRAIN_KEYS),
    ),
    lastUsedBrainParent,
  };
}

export function saveAppStateToDir(
  userDataDir: string,
  state: AppState,
  fs: SaveAppStateFs = DEFAULT_FS,
  logger: { error(msg: string, ctx?: object): void } = console,
): boolean {
  try {
    if (!fs.existsSync(userDataDir)) fs.mkdirSync(userDataDir, { recursive: true });
    const statePath = join(userDataDir, 'state.json');
    const tmpPath = `${statePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(serializeAppState(state), null, 2));
      fs.renameSync(tmpPath, statePath);
      return true;
    } catch (err) {
      logger.error('[main] saveAppState failed', {
        err,
        statePath,
      });
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
      return false;
    }
  } catch (err) {
    logger.error('[main] saveAppState userData setup failed', {
      err,
      userDataDir,
    });
    return false;
  }
}

export interface SchemaIncompatibilityDiagnostic {
  currentBuild: string;
  persistedSchemaVersion: number;
  maxSupported: number;
}

type SchemaCompatibilityResult =
  | { status: 'ok' }
  | { status: 'incompatible'; diagnostic: SchemaIncompatibilityDiagnostic };

export function evaluateSchemaCompatibility(
  state: Pick<AppState, 'schemaVersion'>,
  maxSupported: number,
  currentBuild: string,
): SchemaCompatibilityResult {
  if (state.schemaVersion > maxSupported) {
    return {
      status: 'incompatible',
      diagnostic: {
        currentBuild,
        persistedSchemaVersion: state.schemaVersion,
        maxSupported,
      },
    };
  }
  return { status: 'ok' };
}

let stateFileKeys: ReadonlySet<string> | null = null;

function isStateFileKey(key: string): boolean {
  stateFileKeys ??= new Set(Object.keys(serializeAppState(emptyState())));
  return stateFileKeys.has(key);
}

export function parseAppState(raw: unknown): AppState | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!Object.keys(obj).some(isStateFileKey)) return null;
  const recentBrains = parseRecentBrains(obj.recentBrains);
  const savedWindows = parseSavedWindows(obj.savedWindows);
  const versionPendingInstall =
    typeof obj.versionPendingInstall === 'string' ? obj.versionPendingInstall : null;
  const stagedInstallerPath =
    typeof obj.stagedInstallerPath === 'string' && obj.stagedInstallerPath.length > 0
      ? obj.stagedInstallerPath
      : null;
  const attemptedInstall = typeof obj.attemptedInstall === 'string' ? obj.attemptedInstall : null;
  const attemptedInstallSurfacedCount = nonNegativeIntOrZero(obj.attemptedInstallSurfacedCount);
  const attemptedInstallDeferredBoots = nonNegativeIntOrZero(obj.attemptedInstallDeferredBoots);
  const versionPendingInstallStagedAt = nonNegativeIntOrNull(obj.versionPendingInstallStagedAt);
  const attemptedInstallStagingAgeMs = nonNegativeIntOrNull(obj.attemptedInstallStagingAgeMs);
  const attemptedInstallHandoffAt = nonNegativeIntOrNull(obj.attemptedInstallHandoffAt);
  const lastSeenVersion = typeof obj.lastSeenVersion === 'string' ? obj.lastSeenVersion : null;
  const lastSuccessfulCheckAt =
    typeof obj.lastSuccessfulCheckAt === 'string' ? obj.lastSuccessfulCheckAt : null;
  const stuckHintShown = obj.stuckHintShown === true;
  const dismissedRepairForBundle =
    typeof obj.dismissedRepairForBundle === 'string' ? obj.dismissedRepairForBundle : null;
  const schemaVersion =
    typeof obj.schemaVersion === 'number' && Number.isInteger(obj.schemaVersion)
      ? obj.schemaVersion
      : 1;
  const noteWindowBounds = parseNoteWindowBounds(obj.noteWindowBounds);
  const terminalDockStates = parseTerminalDockStates(obj.terminalDockStates);
  const terminalLayout = parseTerminalLayout(obj.terminalLayout);
  const lastUsedBrainParent =
    nonEmptyStringOrNull(obj.lastUsedBrainParent) ??
    nonEmptyStringOrNull(obj.lastUsedProjectParent);
  const relaunchedForUpdate = obj.relaunchedForUpdate === true;
  const recentFiles = parseRecentFiles(obj.recentFiles);
  const cloudFolders = parseCloudFolders(obj.cloudFolders);
  const cloudAttachmentFolders = parseCloudAttachmentFolders(obj.cloudAttachmentFolders);
  const cloudAssetDrops = parseCloudAssetDrops(obj.cloudAssetDrops);
  const cloudAssetHandoffs = parseAssetHandoffs(obj.cloudAssetHandoffs);
  const gaveUpOnVersion = typeof obj.gaveUpOnVersion === 'string' ? obj.gaveUpOnVersion : null;
  const dismissedUpdateVersion =
    typeof obj.dismissedUpdateVersion === 'string' ? obj.dismissedUpdateVersion : null;
  return {
    recentBrains,
    savedWindows,
    recentProjects: [],
    recentFiles,
    lastOpenedProject: null,
    versionPendingInstall,
    stagedInstallerPath,
    attemptedInstall,
    attemptedInstallSurfacedCount,
    versionPendingInstallStagedAt,
    attemptedInstallStagingAgeMs,
    attemptedInstallHandoffAt,
    attemptedInstallDeferredBoots,
    lastSeenVersion,
    lastSuccessfulCheckAt,
    stuckHintShown,
    dismissedRepairForBundle,
    projectWindowBounds: {},
    noteWindowBounds,
    terminalDockStates,
    terminalLayout,
    schemaVersion,
    lastUsedProjectParent: lastUsedBrainParent,
    pendingWindowRestore: null,
    relaunchedForUpdate,
    cloudFolders,
    cloudAttachmentFolders,
    cloudAssetDrops,
    cloudAssetHandoffs,
    gaveUpOnVersion,
    dismissedUpdateVersion,
  };
}
