import { fork } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative } from 'node:path';
import {
  currentCloudBrainUrl,
  type DesktopProductName,
  parseCloudBrainUrl,
} from '@inkeep/openknowledge-core';
import {
  cloudStateDirectoryMode,
  currentHomePath,
} from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { isCloudFolderUnsafeLocation } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  cloudBrainApiAddress,
  createPublicApiClient,
  onlyCloudBrain,
  workspaceIdentity,
} from '@inkeep/openknowledge-core/public-api';
import {
  atomicWriteFileSync,
  type BackgroundHostPaths,
  type CloudAppWindowEntry,
  CloudFolderSyncBindingSchema,
  type ControlConnection,
  ControlError,
  type ControlHandler,
  FOLDER_BINDING_BRAIN_KEYS,
  folderBindingsRegistryPath,
  type HostProcess,
  hostChildArg,
  otherInstallSyncing,
  SYNC_CHILD_STOP_BUDGET_MS,
  serveMethodRelay,
  TrashBrainFolderAnswerSchema,
} from '@inkeep/openknowledge-core/server';
import {
  readStoredBrainKeys,
  writeStoredBrainKeys,
} from '@inkeep/openknowledge-core/stored-brain-keys';
import {
  type AssetHandoffQueue,
  type AssetHandoffRecord,
  type AssetHandoffRecords,
  type CloudFolderBinding,
  cloudBrainHasDocuments,
  createAssetHandoffQueue,
  createCloudReachabilityWatch,
  createFolderBindingManager,
  createStagingRoots,
  credentialHeaders,
  type FolderBrainDiscovery,
  type FolderHostOutgoingMessage,
  type FolderRelayEvent,
  FolderShutdownHeldError,
  FolderWorkspaceUnavailableError,
  folderRelayArgsValid,
  folderStatKind,
  isRetiredCloudFolderBinding,
  type LocalFolderBindingManager,
  parseAssetHandoffs,
  parseBranchSelections,
  probeCloudOrigin,
  probeContentFolderPublication,
  RELAYED_FOLDER_METHODS,
  RELAYED_FOLDER_QUERIES,
  type RetiredCloudFolderBinding,
  readFolderMessage,
  readFolderRequest,
  STAGING_ROOTS_DIR,
  type StagingRoot,
  sameCloudFolderBindingSlot,
  sameHandoffSlot,
  writeFolderMessage,
} from '@inkeep/openknowledge-daemon/bindings';
import { type DiscoverBrainResult, discoverBrain, folderState } from '@inkeep/openknowledge-server';
import { z } from 'zod';
import { bindingOnServer } from '../../brain/folder-binding.ts';
import { PACKAGE_VERSION } from '../../constants.ts';
import { openTarget, openTargetFailureMessage } from '../../utils/open-target.ts';
import { hostLogLine } from '../auth/host-auth.ts';
import type { HostProcessRegistry } from '../registry/host-registry.ts';
import type { HostBrainCredentials } from './brain-credentials.ts';
import {
  FOLDER_SYNC_HOLD_REQUEST,
  FOLDER_SYNC_LINGER_MS,
  FOLDER_SYNC_NOT_RUNNING,
  FOLDER_SYNC_NOT_RUNNING_APP_ACCOUNT,
  FOLDER_SYNC_RELEASE_REQUEST,
  FOLDER_SYNC_RUNNING_REQUEST,
  SAVED_STATE_FOLDER_METHODS,
} from './folder-sync-running.ts';
import {
  HANDOFFS_WRITTEN,
  type HandoffWriteEvent,
  type HandoffWriteState,
  stepHandoffWrites,
  unwrittenHandoffs,
} from './handoff-write-state.ts';
import {
  SYNC_STOPPED,
  type SyncRunEvent,
  type SyncRunState,
  stepSyncRun,
} from './sync-run-state.ts';

interface Registry {
  readonly version: 1;
  readonly imported: boolean;
  readonly carried: boolean;
  readonly bindings: readonly CloudFolderBinding[];
  readonly workspaceLocations?: Readonly<Record<string, string>>;
  readonly earlierFolders?: Readonly<Record<string, string>>;
  readonly retired: readonly RetiredCloudFolderBinding[];
  readonly deletedBrains: readonly string[];
}

export interface HostSyncOptions {
  readonly channel?: DesktopProductName;
  readonly selectedServer?: string;
  readonly callerHome?: string | undefined;
  readonly paths: BackgroundHostPaths;
  readonly cliEntry: string;
  readonly logFd: number | 'ignore';
  readonly log: (message: string) => void;
  readonly credentials: HostBrainCredentials;
  readonly appConnection: () => ControlConnection | undefined;
  readonly publish: (event: FolderRelayEvent) => void;
  readonly registry?: HostProcessRegistry;
  readonly onBindingsChanged?: () => void;
  readonly holdFolderEdit?: () => () => void;
  readonly holdSync?: () => () => void;
  readonly holdSyncFor?: (connection: ControlConnection, ended: () => void) => void;
  readonly releaseSyncFor?: (connection: ControlConnection) => void;
  readonly appOwnsSync?: () => boolean;
}

export interface HostSync {
  readonly manager: LocalFolderBindingManager;
  readonly handlers: Readonly<Record<string, ControlHandler>>;
  bindings(): readonly CloudFolderBinding[];
  running(): boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  resumeBrains(brains: readonly CloudAppWindowEntry[]): Promise<void>;
  prepareClose(): Promise<void>;
  cancelClose(): Promise<void>;
  close(): Promise<void>;
  processes(): readonly HostProcess[];
  syncing<T>(work: () => Promise<T>): Promise<T>;
}

export function folderHostEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...env, OK_DESKTOP_VERSION: env.OK_RELEASE_VERSION?.trim() || PACKAGE_VERSION };
}

function registryPath(paths: BackgroundHostPaths): string {
  return folderBindingsRegistryPath(paths.dataDir);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readOwnedJson(
  path: string,
  label: string,
  log: (message: string) => void,
): { readonly raw: string; readonly parsed: Record<string, unknown> } | null {
  try {
    const raw = readFileSync(path, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      throw new Error('not a JSON object');
    return { raw, parsed: parsed as Record<string, unknown> };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      const kept = `${path}.unreadable-${Date.now()}`;
      const cause = errorText(error);
      try {
        renameSync(path, kept);
        log(`${label} ${path} was unreadable (${cause}); kept it at ${kept}`);
      } catch (moveError) {
        log(
          `${label} ${path} was unreadable (${cause}) and could not be kept aside: ${errorText(moveError)}`,
        );
      }
    }
    return null;
  }
}

function keepMalformedAside(
  path: string,
  raw: string,
  label: string,
  what: string,
  log: (message: string) => void,
): void {
  const kept = `${path}.malformed-${Date.now()}`;
  try {
    writeFileSync(kept, raw, { mode: 0o600 });
    log(`${label} ${path} had ${what}; kept the original at ${kept}`);
  } catch (keepError) {
    log(
      `${label} ${path} had ${what} and the original could not be kept aside: ${errorText(keepError)}`,
    );
  }
}

function readPathMap(value: unknown): Readonly<Record<string, string>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string' && isAbsolute(entry[1]),
    ),
  );
}

function currentEarlierFolderKey(key: string): string {
  let slot: unknown;
  try {
    slot = JSON.parse(key);
  } catch {
    return key;
  }
  return Array.isArray(slot) && typeof slot[0] === 'string'
    ? JSON.stringify([currentCloudBrainUrl(slot[0]), ...slot.slice(1)])
    : key;
}

function readEarlierFolders(value: unknown): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(readPathMap(value)).map(([key, folder]) => [
      currentEarlierFolderKey(key),
      folder,
    ]),
  );
}

function readDeletedBrains(value: unknown): readonly string[] {
  const listed: readonly unknown[] = Array.isArray(value) ? value : [];
  return listed.flatMap((entry) =>
    typeof entry === 'string' && parseCloudBrainUrl(entry) !== null
      ? [currentCloudBrainUrl(entry)]
      : [],
  );
}

export function readRegistry(
  paths: BackgroundHostPaths,
  log: (message: string) => void = () => undefined,
): Registry {
  const path = registryPath(paths);
  const label = 'folder binding registry';
  const read = readOwnedJson(path, label, log);
  if (read === null)
    return {
      version: 1,
      imported: false,
      carried: false,
      bindings: [],
      retired: [],
      deletedBrains: [],
    };
  const listed: unknown[] = Array.isArray(read.parsed.bindings)
    ? read.parsed.bindings.map((entry: unknown) =>
        readStoredBrainKeys(entry, FOLDER_BINDING_BRAIN_KEYS),
      )
    : [];
  const bindings = listed
    .filter(isBinding)
    .map((binding) => ({ ...binding, projectUrl: currentCloudBrainUrl(binding.projectUrl) }));
  const dropped = listed.length - bindings.length;
  if (dropped > 0)
    keepMalformedAside(
      path,
      read.raw,
      label,
      dropped === 1
        ? '1 entry that is not a folder binding'
        : `${dropped} entries that are not folder bindings`,
      log,
    );
  const listedRetired: unknown[] = Array.isArray(read.parsed.retired)
    ? read.parsed.retired.map((entry: unknown) =>
        readStoredBrainKeys(entry, FOLDER_BINDING_BRAIN_KEYS),
      )
    : [];
  const retired = listedRetired.filter(isRetiredCloudFolderBinding).map((record) => ({
    ...record,
    projectUrl: currentCloudBrainUrl(record.projectUrl),
    stateDir: currentHomePath(record.stateDir),
  }));
  const droppedRetired = listedRetired.length - retired.length;
  if (droppedRetired > 0)
    keepMalformedAside(
      path,
      read.raw,
      label,
      droppedRetired === 1
        ? '1 entry that is not a turned-off folder'
        : `${droppedRetired} entries that are not turned-off folders`,
      log,
    );
  return {
    version: 1,
    imported: dropped === 0 && read.parsed.imported !== false,
    carried: read.parsed.carried === true,
    bindings,
    workspaceLocations: readPathMap(read.parsed.workspaceLocations),
    earlierFolders: readEarlierFolders(read.parsed.earlierFolders),
    retired,
    deletedBrains: readDeletedBrains(read.parsed.deletedBrains),
  };
}

function handoffsPath(paths: BackgroundHostPaths): string {
  return join(paths.dataDir, 'asset-handoffs.json');
}

function handoffCount(records: Readonly<Record<string, unknown>>): number {
  return Object.values(records).reduce<number>(
    (count, held) => count + (Array.isArray(held) ? held.length : 1),
    0,
  );
}

function readHandoffs(paths: BackgroundHostPaths, log: (message: string) => void) {
  const path = handoffsPath(paths);
  const label = 'upload hand-off file';
  const read = readOwnedJson(path, label, log);
  if (read === null) return {};
  const records = parseAssetHandoffs(read.parsed);
  const dropped = handoffCount(read.parsed) - handoffCount(records);
  if (dropped > 0)
    keepMalformedAside(
      path,
      read.raw,
      label,
      dropped === 1
        ? '1 entry that is not an upload hand-off'
        : `${dropped} entries that are not upload hand-offs`,
      log,
    );
  return records;
}

function writeRegistry(paths: BackgroundHostPaths, registry: Registry): void {
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  const stored = {
    ...registry,
    bindings: registry.bindings.map((binding) =>
      writeStoredBrainKeys(binding, FOLDER_BINDING_BRAIN_KEYS),
    ),
    retired: registry.retired.map((record) =>
      writeStoredBrainKeys(record, FOLDER_BINDING_BRAIN_KEYS),
    ),
  };
  atomicWriteFileSync(registryPath(paths), `${JSON.stringify(stored, null, 2)}\n`, {
    mode: 0o600,
  });
}

export interface HostRegistry {
  current(): Registry;
  save(next: Registry): void;
  bind(binding: CloudFolderBinding): void;
  markUndrained(brainUrl: string, folder: string, undrained: boolean): void;
  retire(record: RetiredCloudFolderBinding): void;
  forgetRetired(brainUrl: string, stateDir: string): void;
  markDeleted(brainUrl: string): void;
}

export function createHostRegistry(
  paths: BackgroundHostPaths,
  log: (message: string) => void,
): HostRegistry {
  let registry = readRegistry(paths, log);
  const save = (next: Registry) => {
    writeRegistry(paths, next);
    registry = next;
  };
  return {
    current: () => registry,
    save,
    bind(binding) {
      save({
        ...registry,
        imported: true,
        bindings: [
          ...registry.bindings.filter((entry) => !sameCloudFolderBindingSlot(entry, binding)),
          binding,
        ],
      });
    },
    retire(record) {
      save({
        ...registry,
        retired: [
          ...registry.retired.filter(
            (entry) =>
              !(entry.projectUrl === record.projectUrl && entry.stateDir === record.stateDir),
          ),
          record,
        ],
      });
    },
    forgetRetired(brainUrl, stateDir) {
      const retired = registry.retired.filter(
        (entry) => !(entry.projectUrl === brainUrl && entry.stateDir === stateDir),
      );
      if (retired.length !== registry.retired.length) save({ ...registry, retired });
    },
    markDeleted(brainUrl) {
      if (registry.deletedBrains.includes(brainUrl)) return;
      registry = { ...registry, deletedBrains: [...registry.deletedBrains, brainUrl] };
      writeRegistry(paths, registry);
    },
    markUndrained(brainUrl, folder, undrained) {
      const index = registry.bindings.findIndex(
        (entry) => entry.projectUrl === brainUrl && entry.folder === folder,
      );
      const binding = registry.bindings[index];
      if (binding === undefined || (binding.undrained === true) === undrained) return;
      const marked = { ...binding };
      if (undrained) marked.undrained = true;
      else delete marked.undrained;
      try {
        save({ ...registry, bindings: registry.bindings.with(index, marked) });
      } catch (error) {
        log(
          `the ${undrained ? 'undrained' : 'drained'} mark of ${brainUrl} at ${folder} could not be written to ${registryPath(paths)}; the next report tries again: ${errorText(error)}`,
        );
      }
    },
  };
}

export interface HostHandoffs {
  readonly queue: AssetHandoffQueue;
  brains(): readonly string[];
  carry(records: AssetHandoffRecords): void;
  close(): void;
}

export const HANDOFF_RETRY_MS = 15_000;

const USER_STARTED_FOLDER_METHODS: ReadonlySet<string> = new Set<
  (typeof RELAYED_FOLDER_METHODS)[number]
>([
  'bind',
  'suggestFolder',
  'bindPrepared',
  'change',
  'retryFolder',
  'retryDoc',
  'retryAsset',
  'reenableFolder',
  'reconnectRoot',
  'confirmRootReplacement',
  'endUploadsForSignOut',
]);

export function createHostHandoffs(
  paths: BackgroundHostPaths,
  log: (message: string) => void,
  logger: { warn(fields: Record<string, unknown>, message: string): void },
): HostHandoffs {
  const path = handoffsPath(paths);
  let records = readHandoffs(paths, log);
  let writes: HandoffWriteState = HANDOFFS_WRITTEN;
  let retry: NodeJS.Timeout | undefined;
  const advance = (event: HandoffWriteEvent): readonly string[] => {
    const { next, effects, lost } = stepHandoffWrites(writes, event);
    writes = next;
    for (const effect of effects)
      switch (effect) {
        case 'arm-retry':
          if (retry !== undefined) break;
          retry = setTimeout(() => {
            retry = undefined;
            if (!rewrite(`on the timed retry; the next retry is in ${HANDOFF_RETRY_MS / 1000}s`))
              advance({ kind: 'retry-failed' });
          }, HANDOFF_RETRY_MS);
          retry.unref();
          break;
        case 'cancel-retry':
          clearTimeout(retry);
          retry = undefined;
          break;
        case 'flush':
          rewrite('before the host stopped, and are lost');
          break;
        default: {
          const unhandled: never = effect;
          throw new Error(`unhandled upload hand-off effect: ${String(unhandled)}`);
        }
      }
    return lost;
  };
  const write = (next: AssetHandoffRecords) => {
    mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(path, `${JSON.stringify(next)}\n`, { mode: 0o600 });
    records = next;
    advance({ kind: 'saved' });
  };
  const rewrite = (failure: string): boolean => {
    try {
      write(records);
      return true;
    } catch (error) {
      log(
        `upload hand-offs of ${unwrittenHandoffs(writes).join(', ')} could not be written to ${path} ${failure}: ${errorText(error)}`,
      );
      return false;
    }
  };
  const writeOrLog = (next: AssetHandoffRecords) => {
    try {
      write(next);
    } catch (error) {
      const changed = Object.keys({ ...records, ...next }).filter(
        (brainUrl) => records[brainUrl] !== next[brainUrl],
      );
      const lost = advance({ kind: 'save-failed', brains: changed });
      if (lost.length > 0) {
        log(
          `upload hand-offs of ${lost.join(', ')} could not be written to ${path} after the host began stopping, and are lost: ${errorText(error)}`,
        );
        throw error;
      }
      records = next;
      log(
        `upload hand-offs of ${unwrittenHandoffs(writes).join(', ')} could not be written to ${path}; they are kept in memory and written again every ${HANDOFF_RETRY_MS / 1000}s, on the next hand-off change or lookup, and when the host stops: ${errorText(error)}`,
      );
    }
  };
  const load = () => {
    if (writes.kind === 'unwritten') rewrite('on lookup; the timed retry continues');
    return records;
  };
  return {
    queue: createAssetHandoffQueue({ load, save: writeOrLog, logger }),
    brains: () => Object.keys(records),
    carry(carried) {
      const merged: Record<string, readonly AssetHandoffRecord[]> = { ...records };
      for (const [brainUrl, held] of Object.entries(carried)) {
        const kept = merged[brainUrl] ?? [];
        const fresh = held.filter((record) => !kept.some((at) => sameHandoffSlot(at, record)));
        if (fresh.length > 0) merged[brainUrl] = [...kept, ...fresh];
      }
      write(merged);
    },
    close() {
      advance({ kind: 'closing' });
    },
  };
}

function moveDirectory(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
    rmSync(from, { recursive: true, force: true });
  }
}

function carryStagingRoots(from: string, to: string, log: (message: string) => void): boolean {
  let found: readonly StagingRoot[];
  try {
    found = createStagingRoots(from).list();
  } catch (error) {
    log(
      `staged uploads under ${from} could not be listed to carry over; the next connection tries again: ${errorText(error)}`,
    );
    return false;
  }
  let complete = true;
  const target = createStagingRoots(to);
  for (const root of found) {
    const place = join(to, root.account, basename(root.root));
    const carried: StagingRoot = {
      projectUrl: root.projectUrl,
      account: root.account,
      root: place,
      folder: join(place, basename(root.folder)),
    };
    if (existsSync(place)) {
      log(`staged uploads of ${root.projectUrl} at ${root.root} stay there: ${place} exists`);
      continue;
    }
    try {
      mkdirSync(join(to, root.account), { recursive: true, mode: 0o700 });
      moveDirectory(root.root, place);
      target.record(carried);
    } catch (error) {
      complete = false;
      log(
        `staged uploads of ${root.projectUrl} at ${root.root} could not be carried to ${place}; the next connection tries again: ${errorText(error)}`,
      );
    }
  }
  return complete;
}

function relocatedHandoffs(
  records: AssetHandoffRecords,
  from: string,
  to: string,
): AssetHandoffRecords {
  return Object.fromEntries(
    Object.entries(records).map(([brainUrl, held]) => [
      brainUrl,
      held.map((record) => {
        const under = relative(from, record.folder);
        const carried =
          record.root === 'staging' &&
          under.length > 0 &&
          !under.startsWith('..') &&
          !isAbsolute(under) &&
          !existsSync(record.folder);
        return carried ? { ...record, folder: join(to, under) } : record;
      }),
    ]),
  );
}

const RegistryBindingSchema = CloudFolderSyncBindingSchema.extend({
  folder: z.string().refine(isAbsolute),
});

function isBinding(value: unknown): value is CloudFolderBinding {
  return RegistryBindingSchema.safeParse(value).success;
}

function reported(message: unknown, type: FolderHostOutgoingMessage['type']): boolean {
  return (
    typeof message === 'object' && message !== null && 'type' in message && message.type === type
  );
}

function brainIdFor(brainUrl: string): string {
  return (
    brainUrl
      .split('/')
      .filter((segment) => segment.length > 0)
      .at(-1) ?? brainUrl
  );
}

export function folderBrainDiscovery(discovered: DiscoverBrainResult): FolderBrainDiscovery {
  if (discovered.kind === 'rejected')
    return isCloudFolderUnsafeLocation(discovered.reason) ? discovered.reason : 'unreadable';
  if (discovered.kind === 'fresh') return 'outside-project';
  return discovered.ancestorPromoted ? 'inside-project' : 'project-root';
}

export function startHostSync(options: HostSyncOptions): HostSync {
  const { paths, log } = options;
  const forked = new Map<number, string>();
  const registry = createHostRegistry(paths, log);
  const selected = (url: string) => bindingOnServer(url, options.selectedServer);
  const bindingsForService = () =>
    registry.current().bindings.filter((binding) => selected(binding.projectUrl));
  const ask = async <T>(kind: string, params: Record<string, unknown>, fallback: T) => {
    const app = options.appConnection();
    if (!app) return fallback;
    return ((await app.ask(kind, params)) as T | null) ?? fallback;
  };
  const logger = {
    info: (fields: Record<string, unknown>, message: string) =>
      log(hostLogLine('sync', 'info', fields, message)),
    warn: (fields: Record<string, unknown>, message: string) =>
      log(hostLogLine('sync', 'warn', fields, message)),
    error: (fields: Record<string, unknown>, message: string) =>
      log(hostLogLine('sync', 'error', fields, message)),
  };

  const openWithOs = async (folder: string): Promise<string> => {
    const opened = await openTarget(folder, {
      observeExitWithinSpawnBudget: true,
      onExit: (code, signal) => {
        if (code === 0 && signal === null) return;
        logger.warn(
          { event: 'background-host.folder-open.launcher-exit', folder, exitCode: code, signal },
          'folder launcher exited unsuccessfully',
        );
      },
    });
    if (opened.ok) return '';
    const message = openTargetFailureMessage(opened);
    if (opened.reason !== 'launcher-exit')
      logger.warn(
        { event: 'background-host.folder-open.failed', folder, reason: opened.reason },
        message,
      );
    return message;
  };

  for (const brainUrl of registry.current().deletedBrains)
    options.credentials.brainDeleted(brainUrl);
  const reachability = createCloudReachabilityWatch({ probe: probeCloudOrigin(fetch) });
  const disconnected = new Set<string>();
  reachability.onNetworkUp(() => {
    const unchecked = [...disconnected];
    disconnected.clear();
    for (const brainUrl of unchecked) void options.credentials.ensure(brainUrl);
  });
  const handoffs = createHostHandoffs(paths, log, logger);
  const stagingBase = join(paths.dataDir, STAGING_ROOTS_DIR);
  const stagingRoots = createStagingRoots(stagingBase);
  let runState: SyncRunState = SYNC_STOPPED;
  let wanted = false;
  const advance = (event: SyncRunEvent) => {
    const { step, next } = stepSyncRun(runState, event);
    if (step.kind === 'refuse')
      logger.warn(
        {
          event: 'background-host.folder-sync-run.refused',
          trigger: event.kind,
          state: runState.kind,
          refusal: step.refusal,
        },
        'folder sync refused an event',
      );
    runState = next;
    return step;
  };
  const manager = createFolderBindingManager({
    destination: {
      home: homedir,
      exists: (folder) => folderStatKind(folder) === 'directory',
      earlier: (brainUrl, principal) =>
        registry.current().earlierFolders?.[JSON.stringify([brainUrl, principal])],
      remembered: (workspace) =>
        registry.current().workspaceLocations?.[
          JSON.stringify([workspace.origin, workspace.workspaceId])
        ],
      remember: (workspace, parent) => {
        const locations = { ...registry.current().workspaceLocations };
        const key = JSON.stringify([workspace.origin, workspace.workspaceId]);
        if (parent === undefined) delete locations[key];
        else locations[key] = parent;
        registry.save({ ...registry.current(), workspaceLocations: locations });
      },
      workspace: async (brainUrl) => {
        const address = cloudBrainApiAddress(brainUrl);
        const apiOrigin = options.credentials.apiOrigin(brainUrl);
        const headers = credentialHeaders(options.credentials.currentCredential(brainUrl));
        if (address === null || headers === null || apiOrigin === null)
          throw new FolderWorkspaceUnavailableError();
        const api = createPublicApiClient({
          connection: { connectionType: 'folder_sync' },
          validation: 'except-outputs',
          origin: apiOrigin,
          headers,
        });
        const signal = AbortSignal.timeout(10_000);
        const [brain, workspaces] = await Promise.all([
          api.brains.get({ brainId: address.projectId }, { signal }),
          api.workspaces.list({ limit: 100 }, { signal }),
        ]);
        const { workspaceId } = onlyCloudBrain(brain);
        const workspace = workspaces.items
          .map(workspaceIdentity)
          .find((item) => item?.id === workspaceId);
        if (workspace === undefined) throw new FolderWorkspaceUnavailableError();
        return { origin: address.origin, workspaceId: workspace.id, name: workspace.name };
      },
    },
    folderCreation: {
      create: (folder) => {
        try {
          mkdirSync(folder);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
          throw error;
        }
      },
      removeEmpty: rmdirSync,
    },
    moveFolderToTrash: async (question) => {
      const answer = await ask<unknown>('trash-bound-folder', question, null);
      if (answer === null) return null;
      const parsed = TrashBrainFolderAnswerSchema.safeParse(answer);
      if (!parsed.success)
        throw new Error(
          'The app answered the folder removal request in a form this version does not recognize.',
        );
      return parsed.data;
    },
    promptFolder: (opts) => ask<string | null>('prompt-folder', opts, null),
    confirmSeedFolder: (input) => ask<boolean>('confirm-seed', { ...input }, false),
    discoverBranches: async (folder) =>
      (await import('@inkeep/openknowledge-daemon/bindings')).discoverFolderBranches(folder),
    chooseBranches: (input) =>
      ask<unknown>('choose-branches', { ...input }, null).then(parseBranchSelections),
    folderState,
    discoverBrainRoot: async (folder) =>
      folderBrainDiscovery(await discoverBrain(folder, { dirSizeProbe: null })),
    realpath: (folder) => realpathSync(folder),
    probeContentFolderPublication,
    mkdir: (folder) => {
      mkdirSync(folder, { recursive: true, mode: cloudStateDirectoryMode(folder) });
    },
    statKind: folderStatKind,
    custodyState: async (brainUrl, folder) => {
      const daemon = await import('@inkeep/openknowledge-daemon');
      return existsSync(daemon.bindingStateDir(brainUrl, folder)) ? 'present' : 'absent';
    },
    hasCloudDocuments: (brainUrl, headers) =>
      cloudBrainHasDocuments({ projectUrl: brainUrl, headers, fetch }),
    forkHost: () => {
      const child = fork(options.cliEntry, ['host', 'folder-sync', hostChildArg(process.pid)], {
        execPath: process.execPath,
        execArgv: [],
        env: folderHostEnv(process.env),
        stdio: ['ignore', options.logFd, options.logFd, 'ipc'],
      });
      child.on('error', (error) => log(`folder sync child failed: ${error.message}`));
      const { pid } = child;
      if (pid === undefined)
        throw new Error('This computer could not start a process for folder sync.');
      forked.set(pid, new Date().toISOString());
      options.registry?.add(pid, 'folder-sync');
      child.once('exit', () => {
        forked.delete(pid);
        options.registry?.remove(pid);
      });
      let unsaved: (() => void) | undefined;
      const saved = () => {
        unsaved?.();
        unsaved = undefined;
      };
      child.on('message', (message: unknown) => {
        if (reported(message, 'shutdown-pending')) unsaved ??= options.holdFolderEdit?.();
        else if (reported(message, 'shutdown-settled')) saved();
      });
      child.once('exit', saved);
      return {
        postMessage: (message) => {
          if (!child.connected) return;
          child.send(writeFolderMessage({ ...message }), (error) => {
            if (error) log(`folder sync child did not receive a message: ${error.message}`);
          });
        },
        on: ((event: 'message' | 'exit', cb: (value: unknown) => void) => {
          if (event === 'message') child.on(event, (message) => cb(readFolderMessage(message)));
          else child.on(event, cb);
        }) as never,
        kill: () => child.kill('SIGKILL'),
      };
    },
    hostEntry: options.cliEntry,
    stateDirFor: async (brainUrl, folder) =>
      (await import('@inkeep/openknowledge-daemon')).bindingStateDir(brainUrl, folder),
    readImportStamp: async (stateDir) =>
      (await import('@inkeep/openknowledge-daemon')).readImportStamp(stateDir),
    brainIdFor,
    currentCredential: (brainUrl) => options.credentials.currentCredential(brainUrl),
    currentPrincipal: (brainUrl) => options.credentials.currentPrincipal(brainUrl),
    onAuthState: (listener) => options.credentials.onAuthState(listener),
    onNetworkUp: (listener) => reachability.onNetworkUp(listener),
    openPath: openWithOs,
    loadBindings: () => registry.current().bindings,
    otherInstallSyncing: (folder) =>
      otherInstallSyncing(
        folder,
        paths.stateRoot,
        options.callerHome ?? paths.home,
        (unreadable) =>
          log(
            `could not read the folders ${unreadable.productLabel} syncs (${unreadable.registryPath}): ${unreadable.detail}`,
          ),
        { failClosedOnUnreadable: options.channel === 'oss' },
      ),
    persistBinding: (binding) => {
      registry.bind(binding);
      options.onBindingsChanged?.();
    },
    forgetBinding: (brainUrl, folder) => {
      const binding = registry
        .current()
        .bindings.find((entry) => entry.projectUrl === brainUrl && entry.folder === folder);
      const principal = binding?.principalId;
      registry.save({
        ...registry.current(),
        ...(principal === undefined || principal === null
          ? {}
          : {
              earlierFolders: {
                ...registry.current().earlierFolders,
                [JSON.stringify([brainUrl, principal])]: folder,
              },
            }),
        imported: true,
        bindings: registry
          .current()
          .bindings.filter((entry) => !(entry.projectUrl === brainUrl && entry.folder === folder)),
      });
      options.onBindingsChanged?.();
    },
    persistUndrained: (brainUrl, folder, undrained) =>
      registry.markUndrained(brainUrl, folder, undrained),
    signInWithoutWindow: async (brainUrl) => {
      await options.credentials.ensure(brainUrl);
      if (options.credentials.currentCredential(brainUrl) !== null) return 'signed-in';
      return options.credentials.refreshFailed(brainUrl) ? 'unreachable' : 'refused';
    },
    reportCredentialRejected: (brainUrl) => options.credentials.rejected(brainUrl),
    stagingRoots,
    handoffs: handoffs.queue,
    retiredBindings: {
      list: () => registry.current().retired.filter((binding) => selected(binding.projectUrl)),
      retire: (record) => registry.retire(record),
      forget: (brainUrl, stateDir) => registry.forgetRetired(brainUrl, stateDir),
    },
    brainDeleted: (brainUrl) => registry.current().deletedBrains.includes(brainUrl),
    disableCustody: async (target) =>
      (await import('@inkeep/openknowledge-daemon')).persistBindingDisabled(target),
    reenableCustody: async (target) =>
      (await import('@inkeep/openknowledge-daemon')).persistBindingReenabled(target),
    retiredRecovery: {
      recover: async (record, headers) =>
        (await import('@inkeep/openknowledge-daemon'))
          .createRetiredBindingRecovery()
          .recover(record, headers),
    },
    prepareReplacement: async (retired, next) => {
      (await import('@inkeep/openknowledge-daemon')).prepareFolderSyncReplacement(
        { stateDir: retired.stateDir, workspaceId: retired.workspaceId },
        next,
      );
    },
    defaultFolderParent: () => join(homedir(), 'Documents'),
    now: () => Date.now(),
    logger,
    shutdownTimeoutMs: SYNC_CHILD_STOP_BUDGET_MS,
    mayStartHost: () => runState.kind === 'running',
  });
  const unsubscribeState = manager.onState((event) =>
    options.publish({ kind: 'state', projectUrl: event.projectUrl, state: event.state }),
  );
  const unsubscribeDaemon = manager.onDaemonEvent((brainUrl, event, root) => {
    if (event.kind === 'reachability') {
      if (event.reachable) disconnected.delete(brainUrl);
      else disconnected.add(brainUrl);
    }
    reachability.observe(brainUrl, event);
    options.publish({ kind: 'daemon', projectUrl: brainUrl, event, root });
  });

  const turnOffDeleted = async (brainUrl: string): Promise<void> => {
    try {
      await manager.retireDeletedBrain(brainUrl);
    } catch (error) {
      logger.error(
        { projectUrl: brainUrl, err: error },
        'the folders of a deleted brain could not be turned off; the next start or app window tries again',
      );
    }
  };

  const unsubscribeDeletions = options.credentials.onBrainDeleted((brainUrl) => {
    try {
      registry.markDeleted(brainUrl);
      logger.info(
        { projectUrl: brainUrl },
        'the brain was deleted; its folder sync is being turned off and this computer stops asking about it',
      );
    } catch (error) {
      logger.error(
        { projectUrl: brainUrl, err: error },
        'a deleted brain could not be recorded yet; its folder sync is being turned off and the next change to the folder records writes it',
      );
    }
    void turnOffDeleted(brainUrl);
  });
  const unsubscribe = () => {
    unsubscribeState();
    unsubscribeDaemon();
    unsubscribeDeletions();
  };

  const stagedBrains = (): readonly string[] => {
    try {
      return stagingRoots.list().map((root) => root.projectUrl);
    } catch (error) {
      logger.error({ err: error }, 'staged uploads could not be listed');
      return [];
    }
  };

  const recordedBrains = (): ReadonlySet<string> => {
    const { bindings, retired, deletedBrains } = registry.current();
    return new Set(
      [
        ...bindings.map((binding) => binding.projectUrl),
        ...retired.map((record) => record.projectUrl),
        ...stagedBrains(),
        ...handoffs.brains(),
      ].filter((brainUrl) => selected(brainUrl) && !deletedBrains.includes(brainUrl)),
    );
  };

  const finishDeletions = async (): Promise<void> => {
    const { deletedBrains } = registry.current();
    const stillBound = new Set(bindingsForService().map((binding) => binding.projectUrl));
    await Promise.all(
      deletedBrains.filter((brainUrl) => stillBound.has(brainUrl)).map(turnOffDeleted),
    );
  };

  const resumeEach = async (
    brainUrls: readonly string[],
    needsCredential: (brainUrl: string) => boolean,
  ) => {
    await Promise.all(
      brainUrls.map(async (brainUrl) => {
        try {
          if (needsCredential(brainUrl)) await options.credentials.ensure(brainUrl);
          if (runState.kind === 'running') await manager.resumeForBrain(brainUrl);
        } catch (error) {
          logger.error({ projectUrl: brainUrl, err: error }, 'folder resume failed');
        }
      }),
    );
  };

  const resumeAll = async () => {
    if (runState.kind !== 'running') return;
    await Promise.all([finishDeletions(), resumeEach([...recordedBrains()], () => true)]);
  };

  const start = async (): Promise<void> => {
    wanted = true;
    if (advance({ kind: 'start' }).kind === 'move') await resumeAll();
  };

  const startIfWanted = (): Promise<void> => (wanted ? start() : Promise.resolve());

  const stop = async (): Promise<void> => {
    wanted = false;
    if (runState.kind !== 'running') return;
    const stopping = options.holdFolderEdit?.();
    const folders: Promise<void> = manager.stopAll();
    advance({ kind: 'stop-started', folders });
    try {
      await folders.catch((error: unknown) => {
        if (!(error instanceof FolderShutdownHeldError)) throw error;
        logger.warn(
          { event: 'background-host.folder-sync.stopped-with-unsaved-edits' },
          'folder sync stopped with folder edits not yet saved; they hold the process until they are saved',
        );
      });
    } finally {
      stopping?.();
    }
    if (advance({ kind: 'stop-settled', folders }).kind === 'move') await startIfWanted();
  };

  const resumeBrains = async (brains: readonly CloudAppWindowEntry[]) => {
    if (runState.kind !== 'running' || brains.length === 0) return;
    const listed = (brainUrl: string) => {
      const recorded = parseCloudBrainUrl(brainUrl);
      return (
        recorded !== null &&
        brains.some(
          (brain) => brain.origin === recorded.origin && brain.brainId === recorded.projectId,
        )
      );
    };
    await Promise.all([
      finishDeletions(),
      resumeEach(
        [...recordedBrains()].filter(listed),
        (brainUrl) => options.credentials.currentCredential(brainUrl) === null,
      ),
    ]);
  };

  const carryLegacyUploads = (params: Record<string, unknown>): boolean => {
    const from =
      typeof params.stagingBase === 'string' && isAbsolute(params.stagingBase)
        ? params.stagingBase
        : null;
    if (from !== null && !carryStagingRoots(from, stagingBase, log)) return false;
    const offered = parseAssetHandoffs(params.handoffs);
    try {
      handoffs.carry(from === null ? offered : relocatedHandoffs(offered, from, stagingBase));
    } catch (error) {
      log(
        `upload hand-offs the app held could not be written to ${handoffsPath(paths)}; the app keeps them and the next connection tries again: ${errorText(error)}`,
      );
      return false;
    }
    try {
      registry.save({ ...registry.current(), carried: true });
    } catch (error) {
      log(
        `the carried app uploads could not be marked in ${registryPath(paths)}; the next connection carries again without duplicating them: ${errorText(error)}`,
      );
    }
    return true;
  };

  let lingering: {
    readonly release: () => void;
    readonly timer: ReturnType<typeof setTimeout>;
  } | null = null;
  const linger = () => {
    if (options.holdSync === undefined) return;
    if (lingering === null)
      logger.info(
        { event: 'background-host.folder-sync.linger', edge: 'start', ms: FOLDER_SYNC_LINGER_MS },
        'folder sync keeps running after a folder call',
      );
    const release = lingering?.release ?? options.holdSync();
    if (lingering !== null) clearTimeout(lingering.timer);
    const timer = setTimeout(() => {
      lingering = null;
      logger.info(
        { event: 'background-host.folder-sync.linger', edge: 'expired' },
        'folder sync linger after a folder call ended',
      );
      release();
    }, FOLDER_SYNC_LINGER_MS);
    timer.unref();
    lingering = { release, timer };
  };
  const endLinger = () => {
    if (lingering === null) return;
    clearTimeout(lingering.timer);
    const { release } = lingering;
    lingering = null;
    logger.info(
      { event: 'background-host.folder-sync.linger', edge: 'released' },
      'folder sync linger after a folder call was released',
    );
    release();
  };
  const syncing = async <T>(work: () => Promise<T>): Promise<T> => {
    const release = options.holdSync?.();
    try {
      return await work();
    } finally {
      linger();
      release?.();
    }
  };

  const addressForRelay = (params: Record<string, unknown>) => {
    const args: unknown[] = Array.isArray(params.args) ? params.args : [];
    if (
      params.method === 'branchProposal' ||
      params.method === 'preflightFolder' ||
      typeof args[0] !== 'string'
    )
      return { params };
    const brainUrl = currentCloudBrainUrl(args[0]);
    if (!selected(brainUrl))
      throw new ControlError('bad-request', 'The folder belongs to another server.');
    return { brainUrl, params: { ...params, args: [brainUrl, ...args.slice(1)] } };
  };
  const relayFolder = serveMethodRelay(manager, RELAYED_FOLDER_METHODS);
  const queryFolder = serveMethodRelay(manager, RELAYED_FOLDER_QUERIES);
  const assertNotClosing = () => {
    if (runState.kind === 'closing' || runState.kind === 'closed')
      throw new ControlError('busy', 'Cloud sync is stopping. Retry once it finishes.');
  };
  const assertRunning = (method: unknown) => {
    assertNotClosing();
    if (runState.kind !== 'running' && !SAVED_STATE_FOLDER_METHODS.has(method))
      throw new ControlError(
        'busy',
        options.appOwnsSync?.() === true
          ? FOLDER_SYNC_NOT_RUNNING_APP_ACCOUNT
          : FOLDER_SYNC_NOT_RUNNING,
      );
  };

  const prepareClose = (): Promise<void> => {
    if (runState.kind === 'closing') return runState.folders;
    if (runState.kind === 'closed') return Promise.resolve();
    const folders: Promise<void> = manager.stopAll().catch((error: unknown) => {
      if (advance({ kind: 'close-refused', folders }).kind === 'move')
        void startIfWanted().catch(() =>
          log('Folder sync could not resume after a refused shutdown.'),
        );
      throw error;
    });
    advance({ kind: 'close-started', folders });
    return folders;
  };

  const handlers: Record<string, ControlHandler> = {
    'folder-states': () =>
      bindingsForService().map((binding) =>
        writeFolderMessage({
          projectUrl: binding.projectUrl,
          folder: binding.folder,
          ...(binding.projectDir === undefined ? {} : { projectDir: binding.projectDir }),
          principalId: binding.principalId,
          state: manager.getState(binding.projectUrl),
        }),
      ),
    folder: async (input, connection, progress) => {
      const params = readFolderRequest(input);
      if (params.method === 'remove' && connection !== options.appConnection())
        throw new ControlError('bad-request', 'Only the connected app can remove a folder.');
      if (!folderRelayArgsValid(params.method, params.args))
        throw new ControlError(
          'bad-request',
          `${String(params.method)} was sent invalid arguments.`,
        );
      assertRunning(params.method);
      const { brainUrl, params: relayed } = addressForRelay(params);
      if (brainUrl !== undefined) {
        const userStarted =
          typeof params.method === 'string' && USER_STARTED_FOLDER_METHODS.has(params.method);
        if (
          options.credentials.currentCredential(brainUrl) === null ||
          (userStarted && options.credentials.refreshFailed(brainUrl))
        )
          await options.credentials.ensure(brainUrl, userStarted ? 'manual' : 'automatic');
      }
      assertRunning(params.method);
      const result = await relayFolder(relayed, connection, progress);
      return writeFolderMessage(result as { value: unknown });
    },
    [FOLDER_SYNC_RUNNING_REQUEST]: () => ({ running: runState.kind === 'running' }),
    [FOLDER_SYNC_HOLD_REQUEST]: (_params, connection) => {
      assertNotClosing();
      if (options.holdSyncFor === undefined)
        throw new ControlError('unsupported', 'This process does not run folder sync.');
      options.holdSyncFor(connection, () =>
        logger.info(
          { event: 'background-host.folder-sync.hold', edge: 'ended', client: connection.client },
          "a command's hold on folder sync ended",
        ),
      );
      logger.info(
        { event: 'background-host.folder-sync.hold', edge: 'taken', client: connection.client },
        'a command holds folder sync on',
      );
      return { running: runState.kind === 'running' };
    },
    [FOLDER_SYNC_RELEASE_REQUEST]: async (_params, connection) => {
      options.releaseSyncFor?.(connection);
      endLinger();
      const released =
        runState.kind === 'stopping' || runState.kind === 'closing'
          ? await runState.folders.then(
              () => true,
              () => false,
            )
          : runState.kind !== 'running';
      logger.info(
        { event: 'background-host.folder-sync.hold', edge: 'released', released },
        'a command let folder sync go',
      );
      return { syncing: runState.kind === 'running', released };
    },
    'folder-query': (params, connection, progress) =>
      queryFolder(addressForRelay(readFolderRequest(params)).params, connection, progress),
    'import-bindings': async (params) => {
      assertNotClosing();
      const held = registry.current();
      if (held.imported && held.carried) return { imported: 0, carried: true };
      let imported = 0;
      if (!held.imported) {
        const offered = (
          Array.isArray(params.bindings) ? params.bindings.filter(isBinding) : []
        ).map((binding) => ({
          ...binding,
          projectUrl: currentCloudBrainUrl(binding.projectUrl),
        }));
        const bindings = [...held.bindings];
        for (const binding of offered)
          if (!bindings.some((kept) => sameCloudFolderBindingSlot(kept, binding)))
            bindings.push(binding);
        registry.save({ ...held, imported: true, bindings });
        imported = bindings.length - held.bindings.length;
      }
      const carried = held.carried || carryLegacyUploads(params);
      await resumeAll();
      return { imported, carried };
    },
  };

  return {
    manager,
    handlers,
    bindings: bindingsForService,
    running: () => runState.kind === 'running',
    start,
    stop,
    processes: () =>
      [...forked].map(([pid, startedAt]) => ({ pid, kind: 'folder-sync' as const, startedAt })),
    resumeBrains,
    syncing,
    prepareClose,
    async cancelClose() {
      if (runState.kind !== 'closing') return;
      const { folders } = runState;
      await folders;
      if (advance({ kind: 'close-cancelled', folders }).kind === 'move') await startIfWanted();
    },
    async close() {
      await prepareClose();
      advance({ kind: 'disposed' });
      if (lingering !== null) clearTimeout(lingering.timer);
      unsubscribe();
      reachability.dispose();
      try {
        manager.dispose();
      } finally {
        handoffs.close();
      }
    },
  };
}
