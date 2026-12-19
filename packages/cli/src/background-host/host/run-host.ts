import { AsyncLocalStorage } from 'node:async_hooks';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer, type Server } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DESKTOP_PRODUCTS,
  DEVICE_BRAIN_SETTINGS,
  DEVICE_SETTINGS,
  type DesktopProductName,
  parseCloudBrainUrl,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core';
import {
  accountTokenOrThrow,
  describeCloudError,
  type SignedInAccount,
} from '@inkeep/openknowledge-core/cloud-auth';
import type { BackgroundHostAccountEvent } from '@inkeep/openknowledge-core/desktop-bridge';
import { LOCAL_ENDPOINT_EVENT_TYPES } from '@inkeep/openknowledge-core/local-api';
import {
  type CloudAccountRef,
  CloudServerSchema,
  parseCloudServer,
} from '@inkeep/openknowledge-core/names';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import {
  APP_CHATS_REQUEST,
  APP_WINDOWS_REQUEST,
  AppChatsRequestSchema,
  AppWindowsRequestSchema,
  answerGatewayOwnerProof,
  type BackgroundHostPaths,
  BRAIN_CHECK_PROCESS_KIND,
  backgroundHostPaths,
  buildMenuModel,
  CANCEL_BRAIN_SERVER_START_REQUEST,
  type CallAdmission,
  CONTROL_PROTOCOL_VERSION,
  ControlError,
  type ControlServer,
  CREATE_BRAIN_FROM_FOLDER_REQUEST,
  type CreateLocalBrainRequest,
  cloudMcpUrlFor,
  createMenuAttentionClock,
  DELETE_LOCAL_BRAIN_REQUEST,
  ensureGatewayToken,
  ensurePrivateRunDir,
  folderBindingsRegistryPath,
  GATEWAY_DISCOVERY_VERSION,
  GATEWAY_OWNER_PROOF_PATH,
  type GatewayIdentity,
  gatewayBearer,
  HOLD_REQUEST,
  HOST_EXIT_BUDGET_MS,
  HOST_STOP_STEPS_AFTER_START_AT_LOGIN_MS,
  type HostStopReason,
  type HostTrigger,
  hostChildArg,
  type LaunchRequest,
  LEAVE_BRAIN_SERVER_START_REQUEST,
  LOCAL_ENDPOINT_REQUEST,
  LOCATE_BRAIN_REQUEST,
  LocalEndpointRequestSchema,
  menuBarReply,
  menuFolderSync,
  menuLayout,
  menuPlatform,
  menuView,
  type ProcessLifetime,
  QUIT_REQUEST,
  QUIT_WINDOWS_ASK,
  type QuitReply,
  QuitRequestSchema,
  type QuitSource,
  type QuitWindowsAnswer,
  QuitWindowsReplySchema,
  type ReportedHostProcess,
  readAndClearLaunchRequest,
  readDesktopBuild,
  readFederatedMcpPointer,
  rotateGatewayToken,
  type SettingsTopicEvent,
  SIMULATED_OFFLINE_REQUEST,
  type SimulatedOfflineReply,
  SimulatedOfflineRequestSchema,
  START_BRAIN_SERVER_REQUEST,
  sandboxedTestStateRoot,
  serveControlSocket,
  thisComputersSettingsFile,
  writeClientInfo,
  writeStartFailure,
} from '@inkeep/openknowledge-core/server';
import type { BrainDeleteRequest } from '@inkeep/openknowledge-core/shell-bridge';
import { atomicWriteFileSync } from '@inkeep/openknowledge-core/util/atomic-yaml-write';
import { FolderShutdownHeldError, writeFolderMessage } from '@inkeep/openknowledge-daemon/bindings';
import type { ImportedLocalBrain } from '@inkeep/openknowledge-local-brain';
import { FileLock } from '@inkeep/openknowledge-native-config';
import {
  acquireProcessLock,
  fetchRequestListener,
  MCP_SESSION_ID_HEADER,
  markProcessLockDraining,
  PROTOCOL_VERSION,
  ProcessLockCollisionError,
  RUNTIME_VERSION,
  readProcessLockDetailed,
  sendServerDiagnostics,
  settingsFileStore,
  tracedRmSync,
  tracedUnlinkSync,
  tracedWriteFileSync,
} from '@inkeep/openknowledge-server';
import { loadGatewayFetch, type SyncedFolder } from '@inkeep/openknowledge-server/brain-mcp';
import { deviceSettingsTool } from '@inkeep/openknowledge-server/brain-mcp-device-settings';
import { createDeviceSkillsApi } from '@inkeep/openknowledge-server/device-skills-api';
import type { Logger } from 'pino';
import { ossBuildFor, ossHostOrigin } from '../../brain/cli-install-kind.ts';
import { terminalSignInAdvice } from '../../brain/sign-in-advice.ts';
import { catalogAccount } from '../../brain/token-subject.ts';
import { createBrainChecks } from '../../brain-checks/ask.ts';
import { BRAIN_CHECK_HELPER_COMMAND } from '../../brain-checks/helper-command.ts';
import type { CheckedBrain } from '../../brain-checks/questions.ts';
import { launchCloudLoginUrl } from '../../commands/browser.ts';
import type { CliCloudAuth } from '../../commands/cli-auth.ts';
import { PACKAGE_VERSION } from '../../constants.ts';
import {
  cachedDiscoveryCatalog,
  cloudCliInstalled,
  discoverySkillRefresher,
  syncedFoldersInstructions,
} from '../../integrations/discovery-skill-index.ts';
import { createGatewayBrains } from '../../mcp/brain/gateway-brains.ts';
import { createLocalBrains, liveHost } from '../../mcp/brain/local-brains.ts';
import { createCloudBrains } from '../../mcp/brain/sqlite-bridge/cloud.ts';
import { type HostCloudAuth, hostCloudOrigin, startHostCloudAuth } from '../auth/host-auth.ts';
import {
  createBrainServerOperation,
  createHolderStop,
} from '../children/brain-server-operation.ts';
import { createLocalBrainCreator } from '../children/local-brain-create.ts';
import {
  type BrainFolderTrash,
  createLocalBrainDeletion,
} from '../children/local-brain-deletion.ts';
import {
  canonicalLockDir,
  createBrainSupervisor,
  startWaitOverrides,
} from '../children/supervisor.ts';
import { systemBrainFolderTrash } from '../children/system-brain-folder-trash.ts';
import { localEndpointCloud } from '../endpoint/cloud.ts';
import { createDeviceBrainSettings } from '../endpoint/device-brain-settings.ts';
import { createDeviceSettings } from '../endpoint/device-settings.ts';
import { createDeviceSkillsBrains } from '../endpoint/device-skills-brains.ts';
import { failureCode } from '../endpoint/failure-code.ts';
import {
  forgetCloudBrainSettings,
  forgetLocalBrainSettings,
} from '../endpoint/forget-brain-settings.ts';
import { listedBrains } from '../endpoint/listed-brains.ts';
import { startLocalEndpoint } from '../endpoint/local-endpoint.ts';
import { createThisComputersSettings } from '../endpoint/me-settings.ts';
import { createMySettingsResolver } from '../endpoint/me-settings-resolver.ts';
import { createCloudMenu } from '../menu/menu.ts';
import { startNotificationPoll } from '../notifications/poll.ts';
import { endRegisteredProcesses } from '../registry/end-registered.ts';
import { createHostProcessRegistry, recordLeftRegistered } from '../registry/host-registry.ts';
import { AGENT_HEARTBEAT_PATH, createActivity } from '../status/activity.ts';
import { createAppChats } from '../status/app-chats.ts';
import { createAppWindows, openBrainIds } from '../status/app-windows.ts';
import { type LocalBrainsWatch, watchLocalBrains } from '../status/brain-watch.ts';
import {
  createMenuPushes,
  MENU_DISCOVERY_REUSE_MS,
  type MenuPushes,
} from '../status/menu-pushes.ts';
import { createHostBrainCredentials } from '../sync/brain-credentials.ts';
import { appAccountOwnsSync, cliSyncFrontDoor } from '../sync/cli-sync-front-door.ts';
import { folderNotKeptInStep } from '../sync/folder-sync-running.ts';
import { createBrainFromFolderHandler, hostFolderSync } from '../sync/host-folder-sync.ts';
import { startHostSync } from '../sync/sync.ts';
import { type HostBundleWatch, readHostBundle, watchHostBundle } from './bundle-watch.ts';
import { limitEndpointLog } from './endpoint-log.ts';
import { recordEventLoopGaps } from './event-loop-record.ts';
import { ENDING_WAIT_MS } from './gateway-client.ts';
import {
  ATTACH_WAIT_MS,
  createHolds,
  IDLE_WAIT_MS,
  idleWaitMs,
  runtimeSteadyClock,
  type SteadyClock,
  startedForCall,
  testStopHold,
} from './holds.ts';
import {
  HOST_SERVING,
  type HostLifecycleEvent,
  type HostLifecycleState,
  type HostStopAttempt,
  hostLifecycleTransition,
  hostStopReason,
  type OwnEndReason,
  stepHostLifecycle,
} from './host-lifecycle-state.ts';
import { createStartupLog, openHostLog } from './host-log.ts';
import {
  createIconProgram,
  createIconSetting,
  ICON_SETTING,
  namesIconSetting,
} from './icon-setting.ts';
import { launchIconProgram, packagedAppRoot } from './launch.ts';
import { deliverServerDiagnostics } from './server-diagnostics.ts';
import {
  createStartAtLoginOperation,
  loginRegistrationFor,
  type StartAtLoginOperation,
} from './start-at-login.ts';
import {
  START_AT_LOGIN_REQUEST,
  type StartAtLoginReply,
  StartAtLoginRequestSchema,
} from './start-at-login-request.ts';
import { createStartRetries, type StartStep } from './start-retries.ts';

export const IDLE_END_UNFINISHED_REQUEST_WAIT_MS = ENDING_WAIT_MS / 2;

const endedByItself = (reason: HostStopReason): reason is OwnEndReason =>
  reason === 'idle' || reason === 'bundle-replaced';

export function createHostSignIn(options: {
  readonly ensure: () => Promise<boolean>;
  readonly log: (message: string) => void;
}) {
  let browser: ((opened: boolean) => void) | undefined;
  let pending: Promise<boolean> | undefined;
  return {
    launching() {
      const attempt = browser;
      return (error: Error | null) => {
        if (browser !== attempt) return;
        if (error) options.log(`cloud sign-in browser did not open (${error.message})`);
        attempt?.(error === null);
      };
    },
    open(): Promise<boolean> {
      if (pending) return pending;
      const started = new Promise<boolean>((resolve) => {
        browser = resolve;
        options
          .ensure()
          .then(resolve, (error: unknown) => {
            options.log(`cloud sign-in failed (${describeCloudError(error).code})`);
            resolve(false);
          })
          .finally(() => {
            if (pending === started) {
              pending = undefined;
              browser = undefined;
            }
          });
      });
      pending = started;
      return started;
    },
  };
}
export const DISCOVERY_RELIST_MS = 10 * 60_000;
const EVENT_LOOP_RECORD_MS = 60_000;

export type HostKind = 'app' | 'cli';

export const SIMULATED_OFFLINE_MARKER = 'simulated-offline';

function recordSimulatedOffline(paths: BackgroundHostPaths, enabled: boolean): void {
  const marker = join(paths.dataDir, SIMULATED_OFFLINE_MARKER);
  if (enabled) {
    mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(marker, '', { mode: 0o600 });
  } else rmSync(marker, { force: true });
}

export function launchedBy(
  trigger: HostTrigger,
  request: LaunchRequest | null,
): LaunchRequest['by'] {
  return request?.trigger === trigger ? request.by : undefined;
}

export interface RunHostOptions {
  readonly kind: HostKind;
  readonly trigger: HostTrigger;
  readonly home?: string;
  readonly channel?: DesktopProductName;
  readonly cliEntry?: string;
  readonly port?: number;
  readonly exitProcess?: boolean;
  readonly bundlePath?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly menuDiscoveryReuseMs?: number;
  readonly menuRedAfterMs?: number;
  readonly eventLoopRecordMs?: number;
  readonly brainCheckHelper?: { readonly entry: string; readonly args: readonly string[] };
  readonly brainCheckBound?: () => Promise<void>;
  readonly brainFolderTrash?: BrainFolderTrash | null;
  readonly clock?: SteadyClock;
  readonly startId?: string;
}

export interface BackgroundHost {
  readonly paths: BackgroundHostPaths;
  readonly url: string;
  readonly port: number;
  readonly portFallback: boolean;
  stop(reason: HostStopReason): Promise<void>;
  readonly stopped: Promise<HostStopReason>;
}

export interface BootFailureRecord {
  readonly record: (error: unknown) => void;
  readonly serving: () => void;
}

export function bootFailureRecord(
  paths: Pick<BackgroundHostPaths, 'home' | 'runDir'>,
  startId: string | undefined,
  warn: (message: string) => void,
): BootFailureRecord {
  let booting = startId !== undefined;
  return {
    record: (error) => {
      if (!booting || startId === undefined) return;
      try {
        writeStartFailure(paths, startId, error instanceof Error ? error.message : String(error));
      } catch (failure) {
        warn(
          `the failed start could not be recorded for its starter: ${failure instanceof Error ? failure.message : String(failure)}`,
        );
      }
    },
    serving: () => {
      booting = false;
    },
  };
}

export function hostFatalHandler(
  logger: Logger,
  what: string,
  exit: (code: number) => void = (code) => process.exit(code),
  recordBootFailure: (error: unknown) => void = () => undefined,
): (error: unknown) => void {
  return (error) => {
    logger.fatal({ err: error }, `host ${what}`);
    recordBootFailure(error);
    exit(1);
  };
}

function accountSignedIn(account: SignedInAccount): boolean {
  switch (account.status) {
    case 'signed-in':
    case 'unreadable':
      return true;
    case 'signed-out':
      return false;
  }
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const failed = (error: Error) => {
      server.off('listening', listening);
      reject(error);
    };
    const listening = () => {
      server.off('error', failed);
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('No TCP address.'));
      resolve(address.port);
    };
    server.once('error', failed);
    server.once('listening', listening);
    server.listen(port, '127.0.0.1');
  });
}

function localBrainStoreIsEmpty(root: string): boolean {
  try {
    return readdirSync(root).every((name) => name.startsWith('.'));
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT';
  }
}

export async function runBackgroundHost(
  options: RunHostOptions,
): Promise<BackgroundHost | 'already-running'> {
  const enteredAt = performance.now();
  const channel = options.channel ?? resolveDesktopProductName();
  const product = DESKTOP_PRODUCTS[channel];
  if (!product.backgroundHost)
    throw new Error(`The background host is not enabled for ${product.productName}.`);
  const cliEntry = options.cliEntry ?? process.argv[1] ?? '';
  const resources = packagedAppRoot(cliEntry);
  const build =
    channel === 'oss'
      ? ossBuildFor(cliEntry)
      : resources !== null && existsSync(join(resources, 'desktop-build.json'))
        ? readDesktopBuild(resources, channel)
        : undefined;
  const version = build?.version ?? PACKAGE_VERSION;
  const env = options.env ?? process.env;
  const override =
    channel === 'oss' ? ossHostOrigin(env) : env.OK_CLOUD_ORIGIN?.trim() || undefined;
  const origin = override === undefined ? build?.embeddedOrigin : override;
  const server = origin ? parseCloudServer(origin) : undefined;
  if (build && origin && !server) throw new Error('OK_CLOUD_ORIGIN must be an HTTP or HTTPS URL.');
  if (build?.intent === 'official' && !server)
    throw new Error('Set OK_CLOUD_ORIGIN to start this desktop build.');
  const device = build?.intent === 'self' && !server;
  const identity: GatewayIdentity | undefined = build
    ? {
        slot: build.slot,
        buildId: build.buildId,
        instance: randomUUID(),
        service: server ? { kind: 'configured', server } : { kind: 'device' },
      }
    : undefined;
  const bundle =
    options.bundlePath === undefined
      ? resources === null
        ? null
        : join(resources, 'app.asar')
      : options.bundlePath;
  const bundleAtStart = bundle === null ? undefined : readHostBundle(bundle);
  const paths = backgroundHostPaths(product, options.home);
  ensurePrivateRunDir(paths);
  let startup = createStartupLog({ path: paths.logPath, source: 'host', startedAt: enteredAt });
  startup.checkpoint('host-enter');
  const lockAt = startup.checkpoint('host-process-lock-start');
  tracedWriteFileSync(paths.ownerLockPath, '', { flag: 'a', mode: 0o600 });
  let owner: FileLock;
  try {
    owner = new FileLock(paths.ownerLockPath);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'FILE_LOCKED') throw error;
    startup.checkpoint('host-process-lock-already-running', { since: lockAt });
    return 'already-running';
  }
  const previous = readProcessLockDetailed({ lockName: 'gateway', lockDir: paths.runDir });
  const publishRecord = () =>
    acquireProcessLock({
      lockName: 'gateway',
      lockDir: paths.runDir,
      metadata: {
        port: 0,
        ...(build ? { runtimeVersion: version } : {}),
        worktreeRoot: paths.stateRoot,
        host: options.kind,
        tokenPath: paths.tokenPath,
        controlSocket: paths.controlSocketPath,
        discoveryVersion: GATEWAY_DISCOVERY_VERSION,
      },
    });
  let lock: ReturnType<typeof acquireProcessLock>;
  try {
    try {
      lock = publishRecord();
    } catch (error) {
      if (!(error instanceof ProcessLockCollisionError)) throw error;
      tracedUnlinkSync(paths.discoveryPath);
      lock = publishRecord();
    }
  } catch (error) {
    owner.release();
    throw error;
  }
  const releaseOwner = () => owner.release();
  process.once('exit', releaseOwner);
  let ownerHeld = true;
  const releaseRecord = () => {
    lock.release();
    if (recordNamesThisProcess(paths.discoveryPath)) return;
    process.off('exit', releaseOwner);
    releaseOwner();
    ownerHeld = false;
  };
  startup.checkpoint('host-process-lock', { since: lockAt });
  const logAt = startup.checkpoint('host-log-open-start');
  let hostLog: ReturnType<typeof openHostLog>;
  try {
    hostLog = openHostLog(paths.logPath);
  } catch (error) {
    releaseRecord();
    throw error;
  }
  const { fd: logFd, logger, close: closeLog } = hostLog;
  startup = createStartupLog({
    path: paths.logPath,
    source: 'host',
    startedAt: enteredAt,
    borrowedLogger: logger,
  });
  startup.checkpoint('host-log-open', { since: logAt });
  const log = (message: string) => logger.info(message);
  const warn = (message: string) => logger.warn(message);
  const releaseRecordReporting = () => {
    releaseRecord();
    if (ownerHeld)
      warn(
        `host record ${paths.discoveryPath} is still there after release; the host lock stays held until this process exits`,
      );
  };
  if (previous.status === 'stale' && previous.lock.pid !== process.pid)
    warn(`the previous background process exited without a clean stop (pid ${previous.lock.pid})`);
  const bootAt = startup.checkpoint('host-boot-decision-start');
  const request = readAndClearLaunchRequest(paths, Date.now(), warn);
  const trigger = options.trigger;
  const by = launchedBy(trigger, request);
  startup.checkpoint('host-boot-decision', { since: bootAt });
  const stateAt = startup.checkpoint('host-state-start');
  let token = ensureGatewayToken(paths);
  const hostStartedAt = new Date().toISOString();
  const bootFailure = bootFailureRecord(paths, options.startId, warn);
  const stopHold = testStopHold(env);
  if (options.exitProcess) {
    process.on(
      'uncaughtException',
      hostFatalHandler(logger, 'uncaught exception', undefined, bootFailure.record),
    );
    process.on(
      'unhandledRejection',
      hostFatalHandler(logger, 'unhandled rejection', undefined, bootFailure.record),
    );
  }
  log(
    `host starting kind=${options.kind} trigger=${trigger}${by ? ` by=${by}` : ''} pid=${process.pid}`,
  );

  startup.checkpoint('host-state-ready', { since: stateAt });
  const registry = createHostProcessRegistry(paths, warn);
  registry.add(process.pid, 'gateway-host');
  let menuPushes: MenuPushes | undefined;
  let menuEntries: { readonly at: number; readonly entries: CheckedBrain[] } | undefined;
  let brainsWatch: LocalBrainsWatch | undefined;
  let reconcileRecording: (() => void) | undefined;
  let sendBrainsEvent: (() => void) | undefined;
  let localListChanges = 0;
  const menuEntriesStale = () => {
    if (menuEntries !== undefined)
      menuEntries = { at: Number.NEGATIVE_INFINITY, entries: menuEntries.entries };
  };
  const localListMayHaveChanged = () => {
    localListChanges += 1;
    menuEntriesStale();
    menuPushes?.changed();
    sendBrainsEvent?.();
  };
  const sqliteNativeRoot = resources
    ? join(resources, 'cli', 'dist', 'sqlite-native')
    : env.OK_SQLITE_NATIVE_ROOT;
  const supervisor = createBrainSupervisor({
    cliEntry,
    ...(sqliteNativeRoot === undefined ? {} : { sqliteNativeRoot }),
    channel,
    runtimeVersion: RUNTIME_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    env,
    ...startWaitOverrides(env, warn),
    log,
    warn,
    registry,
    stopHolder: createHolderStop(log),
    home: paths.home,
    onServingChange: () => {
      localListMayHaveChanged();
      reconcileRecording?.();
    },
    onFirstImportChange: () => {
      localListChanges += 1;
      menuEntriesStale();
      sendBrainsEvent?.();
    },
    onKeepaliveReleased: (brainId) => local.releaseBrain(brainId),
  });
  const localBrainModule = await import('@inkeep/openknowledge-local-brain');
  startup.checkpoint('local-project-module');
  const localStateRoot = sandboxedTestStateRoot(env, warn) ?? paths.stateRoot;
  const helper = options.brainCheckHelper ?? {
    entry: cliEntry,
    args: [BRAIN_CHECK_HELPER_COMMAND, ...(channel !== 'dev' ? [hostChildArg(process.pid)] : [])],
  };
  let reportedBindingRefusal: string | undefined;
  let lateBrainAnswer: ((checked: CheckedBrain) => void) | undefined;
  const brainChecks = createBrainChecks({
    fork: () =>
      fork(helper.entry, [...helper.args], {
        execPath: process.execPath,
        execArgv: [],
        cwd: tmpdir(),
        env,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      }),
    discovery: {
      stateRoot: localStateRoot,
      ...(sqliteNativeRoot === undefined ? {} : { nativeBindingRoot: sqliteNativeRoot }),
    },
    ...(options.brainCheckBound === undefined ? {} : { bound: options.brainCheckBound }),
    onLateAnswer: (checked) => lateBrainAnswer?.(checked),
    changes: () => localListChanges,
    onBindingRefusal: (message) => {
      if (message === reportedBindingRefusal) return;
      reportedBindingRefusal = message;
      log(`packaged SQLite binding at ${sqliteNativeRoot} was refused: ${message}`);
    },
    event: (fields, message) => logger.info(fields, message),
  });
  const storeMove = await localBrainModule
    .moveLocalBrainsFolder(localStateRoot)
    .catch((error: unknown) => ({ outcome: 'failed' as const, error }));
  const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
  switch (storeMove.outcome) {
    case 'not-needed':
      break;
    case 'moved':
      log(`local brains moved from ${storeMove.from} to ${storeMove.to}, which it now links to`);
      break;
    case 'moved-without-link':
      warn(
        `local brains moved from ${storeMove.from} to ${storeMove.to}, but ${storeMove.from} could not be left as a link to it, so earlier versions will not find them there: ${reason(storeMove.error)}`,
      );
      break;
    case 'brain-open':
      log(`local brains stay in their earlier folder while ${storeMove.heldBy} is in use`);
      break;
    case 'failed':
      warn(`local brains could not be moved to their brains folder: ${reason(storeMove.error)}`);
      break;
    default: {
      const _exhaustive: never = storeMove;
      throw new Error(
        `unhandled local brains folder move: ${(_exhaustive as { outcome: string }).outcome}`,
      );
    }
  }
  const scanLocalBrainsAtStart =
    options.kind !== 'cli' ||
    sqliteNativeRoot !== undefined ||
    !localBrainStoreIsEmpty(localBrainModule.localBrainsRoot(localStateRoot));
  const startRetries = createStartRetries({
    event: (fields, message) => logger.info(fields, message),
  });
  const namedEvery = (naming: Awaited<ReturnType<typeof brainChecks.nameBrains>>) =>
    naming.kind === 'answered' && naming.value.unnamed === 0;
  const brainNaming: StartStep = {
    name: 'brain-naming',
    attempt: async () => {
      const naming = await brainChecks.nameBrains();
      const done = namedEvery(naming);
      if (done || (naming.kind === 'answered' && naming.value.named > 0)) localListMayHaveChanged();
      return done ? 'done' : 'passed-over';
    },
  };
  if (scanLocalBrainsAtStart && !namedEvery(await brainChecks.nameBrains())) {
    startRetries.add(brainNaming);
  }
  startup.checkpoint('local-project-metadata');
  const brainServers = createBrainServerOperation({
    supervisor,
    lookup: (brainId, signal) => brainChecks.lookup(brainId, signal),
    checkFolder: (brainId, signal) => brainChecks.folder(brainId, signal),
    place: (folder, signal) => brainChecks.place(folder, signal),
    event: (fields, message) => logger.info(fields, message),
  });
  const menuDiscoveryReuseMs = options.menuDiscoveryReuseMs ?? MENU_DISCOVERY_REUSE_MS;
  let lastListed = new Map<string, string>();
  let listingNow: Promise<CheckedBrain[]> | undefined;
  const listUntilNoChange = async (): Promise<CheckedBrain[]> => {
    const at = Date.now();
    const before = menuEntries;
    const placeholder = { at, entries: before?.entries ?? [] };
    menuEntries = placeholder;
    const entries = await brainChecks.list().catch((error: unknown) => {
      if (menuEntries === placeholder) menuEntries = before;
      throw error;
    });
    menuEntries = { at, entries };
    if (
      entries.some(({ entry }) => entry.kind === 'unavailable' && entry.reason === 'not-yet-named')
    )
      startRetries.add(brainNaming);
    lastListed = new Map(
      listedBrains(entries).map((brain) => [brain.id, JSON.stringify(brain.availability)]),
    );
    return entries;
  };
  const listBrainsNow = (): Promise<CheckedBrain[]> => {
    if (listingNow !== undefined) return listingNow;
    const running = listUntilNoChange().finally(() => {
      if (listingNow === running) listingNow = undefined;
    });
    listingNow = running;
    return running;
  };
  lateBrainAnswer = (checked) => {
    const brainId = checked.entry.projectId;
    if (brainId === undefined) return;
    const [listed] = listedBrains([checked]);
    const now = listed === undefined ? undefined : JSON.stringify(listed.availability);
    if (now === lastListed.get(brainId)) return;
    menuEntriesStale();
    listAgain();
    reconcileRecording?.();
    menuPushes?.changed();
    sendBrainsEvent?.();
  };
  const brainsFor = async (fresh: boolean): Promise<CheckedBrain[]> =>
    !fresh &&
    listingNow === undefined &&
    menuEntries !== undefined &&
    Date.now() < menuEntries.at + menuDiscoveryReuseMs
      ? menuEntries.entries
      : listBrainsNow();
  const listAgain = () =>
    void listBrainsNow().then(
      () => menuPushes?.changed(),
      (error: unknown) =>
        log(`local brains could not be listed for the menu (${failureCode(error)})`),
    );
  const menuBrains = (menuOpen: boolean): CheckedBrain[] => {
    if (
      menuOpen ||
      menuEntries === undefined ||
      Date.now() >= menuEntries.at + menuDiscoveryReuseMs
    )
      listAgain();
    return menuEntries?.entries ?? [];
  };
  const discover = async () => (await listBrainsNow()).map((checked) => checked.entry);
  if (scanLocalBrainsAtStart) {
    await listBrainsNow().catch((error: unknown) =>
      log(`local brains could not be listed at start (${failureCode(error)})`),
    );
  } else {
    menuEntries = { at: Date.now(), entries: [] };
  }
  const localBrains = createLocalBrainCreator({
    supervisor,
    prepare: (request, signal) => brainChecks.prepareFolder(request, signal),
    undo: (folder, made, signal) => brainChecks.undoFolder(folder, made, signal),
    discover: listBrainsNow,
    event: (fields, message) => logger.info(fields, message),
  });
  const createLocalBrain = async (request: CreateLocalBrainRequest) => {
    const answer = await localBrains.create(request);
    if (answer.kind === 'created' || answer.kind === 'opening') {
      menuPushes?.changed();
      sendBrainsEvent?.();
    }
    return answer;
  };
  const local = createLocalBrains({
    stateRoot: localStateRoot,
    discover,
    aliasOwner: (alias) =>
      localBrainModule.aliasClaimOwner(localBrainModule.localBrainsRoot(localStateRoot), alias),
    keepalive: 'caller',
    startFolder: (brain) => supervisor.startFolder(brain),
    onCall: (brainId) => supervisor.touch(brainId),
    log,
  });
  let control: ControlServer | undefined;
  let bundleWatch: HostBundleWatch | undefined;
  let installReplaced = false;
  const holds = createHolds({
    onFolderSync: (holding) => {
      const edge = holding ? sync?.start() : sync?.stop();
      void edge?.catch((error: unknown) =>
        log(
          `folder sync could not ${holding ? 'start' : 'stop'}: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
    },
    idleEnd: {
      clock: options.clock ?? runtimeSteadyClock,
      waitMs: idleWaitMs(env, warn),
      endable: () => lifecycle.kind === 'serving',
      end: (reason) => endByItself(reason),
      record: (fields, message) => logger.info(fields, message),
    },
  });
  const endingRefusal = `${product.productName} was ending on this computer and took no call, so nothing ran.`;
  const signIn: ReturnType<typeof createHostSignIn> | undefined = device
    ? undefined
    : createHostSignIn({
        ensure: async () => {
          const origin = cloudOrigin();
          return cloudAuth && origin
            ? cloudAuth.frontDoor.ensure(origin, { interactive: true })
            : false;
        },
        log,
      });
  const settingsFile = options.kind === 'app' ? thisComputersSettingsFile(paths) : undefined;
  const store = settingsFile && settingsFileStore(settingsFile);
  const deviceSettingsStore = store ?? settingsFileStore(thisComputersSettingsFile(paths));
  const localBrainDeletion = createLocalBrainDeletion({
    stateRoot: localStateRoot,
    supervisor,
    lookup: (brainId, signal) => brainChecks.lookup(brainId, signal),
    place: (folder, signal) => brainChecks.place(folder, signal),
    checkFolder: (brainId, signal) => brainChecks.folder(brainId, signal),
    holdChecksDuring: (work) => brainChecks.holdChecksDuring(work),
    forgetSettings: (brainId) => forgetLocalBrainSettings(deviceSettingsStore, brainId),
    listChanged: () => localListMayHaveChanged(),
    logger: {
      info: (fields, message) => logger.info(fields, message),
      warn: (fields, message) => logger.warn(fields, message),
    },
  });
  const thisComputersTrash =
    options.brainFolderTrash === undefined ? systemBrainFolderTrash() : options.brainFolderTrash;
  const deleteLocalBrain = (request: BrainDeleteRequest) =>
    localBrainDeletion.delete(request, thisComputersTrash);
  let announceSettings: (() => void) | undefined;
  const iconHeld = () => holds.report().some((hold) => hold.kind === 'icon');
  const iconProgram = createIconProgram({
    launch: () =>
      launchIconProgram({
        cliEntry,
        logger: {
          info: (fields, message) => logger.info(fields, message),
          warn: (fields, message) => logger.warn(fields, message),
        },
      }),
    connections: () => control?.connections() ?? [],
    holding: iconHeld,
    record: (fields, message) => logger.warn(fields, message),
  });
  let startAtLogin: StartAtLoginOperation | undefined;
  const iconSetting =
    store &&
    createIconSetting({
      read: async (): Promise<boolean | undefined> => {
        const answer = await deviceSettings?.read();
        return answer === undefined || answer.unreadable
          ? undefined
          : answer.settings[ICON_SETTING].value;
      },
      program: iconProgram,
      record: (fields, message) => logger.info(fields, message),
      turnedOff: async () => startAtLogin?.iconTurnedOff(),
    });
  const settingsChanged = () => {
    iconSetting?.changed();
    announceSettings?.();
  };
  const deviceSettings =
    store &&
    createDeviceSettings({
      settings: DEVICE_SETTINGS,
      store,
      changed: settingsChanged,
      changing: (request) => {
        const finish = namesIconSetting(request) ? iconSetting?.requesting() : undefined;
        return finish && ((answer) => finish(answer?.settings[ICON_SETTING].value));
      },
      inTurn: (request, write, answered) =>
        startAtLogin && namesIconSetting(request)
          ? startAtLogin.iconChange(write, () => answered()?.settings[ICON_SETTING].value)
          : write(),
    });
  iconSetting?.start();
  const loginRegistration = deviceSettings && loginRegistrationFor({ cliEntry, env });
  startAtLogin =
    deviceSettings && loginRegistration
      ? createStartAtLoginOperation({
          paths,
          registration: loginRegistration,
          iconOn: async () => {
            const answer = await deviceSettings.read();
            return answer.unreadable ? undefined : answer.settings[ICON_SETTING].value;
          },
          changed: () => announceSettings?.(),
          record: (fields, message) => logger.info(fields, message),
        })
      : undefined;
  let forgettingBrainSettings = Promise.resolve();
  const cloudAuth: HostCloudAuth | undefined =
    signIn && store
      ? await startHostCloudAuth({
          selectedOnly: build?.catalog === 'selected-only',
          ...(server ? { env: { ...env, OK_CLOUD_ORIGIN: server } } : {}),
          home: paths.home,
          product,
          log,
          onAccountEndSaved: (origin) => {
            const server = CloudServerSchema.parse(origin);
            const notForgotten = { event: 'background-host.brain-settings.forget-failed', server };
            const message = 'Could not forget the signed-out server’s brain settings';
            forgettingBrainSettings = forgettingBrainSettings
              .then(async () => {
                const result = await forgetCloudBrainSettings(store, server);
                if (result.kind === 'unreadable')
                  logger.warn(
                    { ...notForgotten, outcome: 'unreadable', code: result.code },
                    message,
                  );
              })
              .catch((err: unknown) => {
                logger.warn({ ...notForgotten, outcome: 'failed', err }, message);
              });
          },
          openExternal: (url) =>
            new Promise((resolve) => {
              const opened = signIn.launching();
              launchCloudLoginUrl(url, (error) => {
                opened(error);
                resolve();
              });
            }),
          appConnection: () =>
            control?.connections().find((connection) => connection.client === 'app'),
          admitCall: () => holds.admitCall('token'),
        })
      : undefined;
  startup.checkpoint('cloud-auth');
  for (const step of cloudAuth?.passedOver ?? []) startRetries.add(step);
  let signedInCloudAccount: CloudAccountRef | null = null;
  cloudAuth?.frontDoor.onSignedInAccountChange((origin, account) => {
    const server = parseCloudServer(origin);
    signedInCloudAccount =
      server !== undefined && account?.status === 'signed-in'
        ? { server, accountId: account.accountId }
        : null;
    menuPushes?.changed();
    if (account === null) return;
    control?.publish('gateway', {
      kind: 'account',
      origin,
      signedIn: accountSignedIn(account),
    } satisfies BackgroundHostAccountEvent);
  });
  cloudAuth?.frontDoor.onAccountChange(() => {
    saveClientInfo();
    menuPushes?.changed();
  });
  let cliSignIn: Promise<CliCloudAuth> | undefined;
  const loadCliSignIn = () => {
    cliSignIn ??= import('../../commands/cli-auth.ts').then((module) =>
      module.createCliCloudAuth(paths.home),
    );
    return cliSignIn;
  };
  const syncFrontDoor = device
    ? undefined
    : (cloudAuth?.frontDoor ?? cliSyncFrontDoor(paths.home, loadCliSignIn, log));
  const credentials =
    syncFrontDoor && createHostBrainCredentials({ frontDoor: syncFrontDoor, log });
  const refreshDiscoverySkill = discoverySkillRefresher(paths.home, log, channel);
  const sync = credentials
    ? startHostSync({
        channel,
        ...(build?.catalog === 'selected-only' && server ? { selectedServer: server } : {}),
        paths,
        callerHome: options.home ?? homedir(),
        cliEntry,
        logFd,
        log,
        credentials,
        appConnection: () =>
          control?.connections().find((connection) => connection.client === 'app'),
        publish: (event) => control?.publish('folders', writeFolderMessage(event)),
        registry,
        onBindingsChanged: () => refreshDiscoverySkill(),
        holdFolderEdit: () => holds.take('folder-edit'),
        holdSync: () => holds.take('sync'),
        holdSyncFor: (connection, ended) => holds.holdSyncFor(connection, ended),
        releaseSyncFor: (connection) => holds.connectionClosed(connection),
        appOwnsSync: () => options.kind === 'cli' && appAccountOwnsSync(paths.home),
      })
    : undefined;
  const cloudOrigin = () =>
    device
      ? null
      : (server ?? hostCloudOrigin(cloudAuth, readFederatedMcpPointer(paths.home)?.resource));
  let port = 0;
  let directPort: number | null = null;
  let usualPortListener: Server | undefined;
  const localMcpUrl = () => (directPort === null ? null : `http://127.0.0.1:${directPort}/mcp`);
  const knownCloudOrigin = () => {
    try {
      return cloudOrigin();
    } catch {
      return null;
    }
  };
  const saveClientInfo = () => {
    try {
      writeClientInfo(paths, { localMcpUrl: localMcpUrl(), cloudOrigin: knownCloudOrigin() });
    } catch (error) {
      log(
        `client info could not be saved: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
  const cloudBrains = device
    ? undefined
    : createCloudBrains({
        home: paths.home,
        product,
        log,
        onListed: refreshDiscoverySkill,
        onBrainDeleted: (brainUrl) => credentials?.brainDeleted(brainUrl),
        holdUpload: () => holds.take('upload'),
        syncedFolder(brainUrl, principal): SyncedFolder | undefined {
          const target = sync?.manager.forBrainDeletion(brainUrl, principal);
          if (target === undefined) return undefined;
          return {
            path: target.folder,
            withSyncOff: target.withSyncOff,
            probe: target.probe,
            moveToTrash:
              thisComputersTrash === null
                ? null
                : async () => {
                    const result = await target.moveToTrash(async (folder, identity) => {
                      const moved = await thisComputersTrash(folder, {
                        device: identity.dev,
                        inode: identity.ino,
                        birth: identity.birth ?? null,
                      });
                      switch (moved.kind) {
                        case 'moved':
                          return { ok: true };
                        case 'unavailable':
                          return {
                            ok: false,
                            reason: 'system-error',
                            detail: 'This computer has no Trash OpenKnowledge can use.',
                          };
                        case 'refused':
                          return {
                            ok: false,
                            reason: moved.trash,
                            detail: moved.detail ?? moved.trash,
                          };
                      }
                    });
                    if (result.ok) return { kind: 'moved' };
                    if (result.reason === 'folder-missing' && (await target.probe()) === 'missing')
                      return { kind: 'already-gone' };
                    return { kind: 'not-moved', detail: result.message };
                  },
          };
        },
        cliAuth: loadCliSignIn,
        ...(cloudAuth && signIn
          ? {
              readToken: async (pointer: { resource: string }) =>
                accountTokenOrThrow(
                  await cloudAuth.frontDoor.apiToken(new URL(pointer.resource).origin, {
                    interactive: false,
                  }),
                )?.accessToken,
              openSignIn: signIn.open,
            }
          : {}),
      });
  const relistQuietly = () =>
    void cloudBrains
      ?.list({ signIn: 'never' })
      .catch((error: unknown) =>
        log(
          `cloud project relist failed: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
        ),
      );
  let brainListAccount: string | undefined;
  const forgetBrainList = () => {
    brainListAccount = undefined;
    cloudBrains?.forget();
    refreshDiscoverySkill({ kind: 'signed-out' });
  };
  cloudAuth?.frontDoor.onSignedInAccountChange((origin, account) => {
    if (account?.status !== 'signed-in') return;
    const pointer = readFederatedMcpPointer(paths.home);
    if (pointer === undefined || new URL(pointer.resource).origin !== origin) return;
    const announced = catalogAccount(pointer, account.accountId);
    const saved = cachedDiscoveryCatalog(paths.home, product);
    const listed = saved.kind === 'complete' ? saved.account : brainListAccount;
    if (listed !== undefined && listed !== announced) {
      forgetBrainList();
      relistQuietly();
    }
    brainListAccount = announced;
  });
  const folderSyncNotices = (projectId: string): readonly string[] => {
    if (sync === undefined || sync.running()) return [];
    const appOwnsSync = options.kind === 'cli' && appAccountOwnsSync(paths.home);
    return sync
      .bindings()
      .flatMap((binding) =>
        parseCloudBrainUrl(binding.projectUrl)?.projectId === projectId
          ? [folderNotKeptInStep(binding.folder, product.cliCommandName, appOwnsSync)]
          : [],
      );
  };
  const bindingsRegistry = folderBindingsRegistryPath(join(localStateRoot, 'background'));
  const folderSync =
    !sync || !credentials || !syncFrontDoor
      ? undefined
      : hostFolderSync({
          home: paths.home,
          dataDir: paths.dataDir,
          kind: options.kind,
          cliCommand: product.cliCommandName,
          productName: product.productName,
          signInAdvice: terminalSignInAdvice(channel, options.kind),
          sync,
          credentials,
          frontDoor: syncFrontDoor,
          log,
          logger,
        });
  const brains = createGatewayBrains({
    ...(build?.catalog === 'selected-only' ? { selectedServer: server ?? null } : {}),
    local,
    discover,
    startingPlace: {
      ask: (cwd, signal) => brainChecks.startingPlace(cwd, signal),
      generation: () => {
        const stat = statSync(bindingsRegistry, { throwIfNoEntry: false });
        return stat === undefined ? 'none' : `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
      },
    },
    stateRoot: localStateRoot,
    ...(cloudBrains ? { cloud: cloudBrains } : {}),
    deferRemoteCatalog: true,
    folderSyncNotices,
    createLocalBrain,
    deleteLocalBrain,
    ...(folderSync === undefined ? {} : { folderSync }),
  });
  const activity = createActivity({
    path: join(paths.dataDir, 'activity.json'),
    onConnectionRemoved: (connectionId) => brains.release(connectionId),
  });
  const appChats = createAppChats();
  const requestCalls = new AsyncLocalStorage<{
    called: boolean;
    closed: boolean;
    letGo: CallAdmission | undefined;
  }>();
  const gateway = await loadGatewayFetch({
    version,
    tokenPath: paths.tokenPath,
    token: () => gatewayBearer(token, identity),
    ...(identity?.slot === 'oss' && {
      tokenRecovery: `Run \`${product.cliCommandName} rotate-token\` to replace the token for all agents connected by URL. Send the new token as an Authorization: Bearer header.`,
    }),
    ownerProof: {
      path: GATEWAY_OWNER_PROOF_PATH,
      answer: (requestUrl) =>
        answerGatewayOwnerProof(requestUrl, {
          ...identity,
          token,
          pid: process.pid,
          port,
          protocol: CONTROL_PROTOCOL_VERSION,
        }),
    },
    instructions: () =>
      device
        ? ''
        : syncedFoldersInstructions(paths.home, cloudCliInstalled(paths.home, channel), product),
    ...(deviceSettings ? { deviceSettings: deviceSettingsTool(deviceSettings) } : {}),
    admitCall: () => {
      const request = requestCalls.getStore();
      if (request === undefined || request.closed || request.letGo !== undefined) return undefined;
      const admission = holds.admitCall('gateway');
      if (admission === 'ending') return { ending: endingRefusal };
      request.letGo = admission;
      return undefined;
    },
    projectIndex: async () => [
      ...(await brainsFor(false)).flatMap(({ entry }) =>
        entry.kind === 'unavailable'
          ? []
          : [
              {
                name: entry.alias,
                ...(entry.description ? { description: entry.description } : {}),
              },
            ],
      ),
      ...(cloudBrains?.snapshot?.().brains ?? []).map(({ brain }) => ({
        name: brain.name,
        qualifiedName: `${brain.scope}/${brain.name}`,
        ...(brain.description ? { description: brain.description } : {}),
      })),
    ],
    projectsFor: (scope) => {
      const view = brains.brainsFor(scope);
      let refusalNotices: readonly string[] = [];
      return {
        ...view,
        notices: (selector) => {
          const notices = view.notices?.(selector) ?? [];
          if (selector === undefined) return notices;
          const candidates = cloudBrains
            ?.snapshot?.()
            .brains.filter(
              ({ brain, backendId }) =>
                selector === backendId || selector === `${brain.scope}/${brain.name}`,
            );
          const target = candidates?.length === 1 ? candidates[0] : undefined;
          refusalNotices = target === undefined ? [] : folderSyncNotices(target.backendId);
          return notices;
        },
        takeNotices: () => {
          const notices = [...(view.takeNotices?.() ?? []), ...refusalNotices];
          refusalNotices = [];
          return notices;
        },
        call: async (target, call) => {
          activity.touch(target.id);
          const request = requestCalls.getStore();
          if (request) request.called = true;
          const id = call.identity?.connectionId;
          if (id !== undefined) activity.connection(id, {});
          const answer = await view.call(target, call);
          const unsynced =
            cloudBrains?.owns(target) && target.projectId !== undefined
              ? folderSyncNotices(target.projectId)
              : [];
          return unsynced.length === 0
            ? answer
            : {
                ...answer,
                content: [...answer.content, { type: 'text', text: unsynced.join(' ') }],
              };
        },
      };
    },
    heartbeat: {
      path: AGENT_HEARTBEAT_PATH,
      record: (request, body) => {
        const connection = request.headers.get(MCP_SESSION_ID_HEADER);
        if (!connection) return new Response(null, { status: 400 });
        const sent = (body as { pipePid?: unknown } | null)?.pipePid;
        const pipePid =
          typeof sent === 'number' && Number.isInteger(sent) && sent > 1 ? sent : undefined;
        activity.connection(connection, { heartbeat: { pipePid } });
        return new Response(null, { status: 204 });
      },
    },
  });

  startup.checkpoint('gateway-module');
  const serveGateway = fetchRequestListener(gateway, { overrideGlobalObjects: false });
  const http = createServer((request, response) => {
    const header = (name: string) => {
      const value = request.headers[name];
      return typeof value === 'string' && value.length > 0 ? value : undefined;
    };
    const connection = header(MCP_SESSION_ID_HEADER);
    const path = URL.parse(request.url ?? '/', 'http://127.0.0.1')?.pathname;
    if (path === undefined) {
      response.writeHead(400).end();
      return;
    }
    if (holds.ending()) response.shouldKeepAlive = false;
    response.once('finish', () => {
      if (holds.ending()) setImmediate(() => http.closeIdleConnections());
    });
    if (path === AGENT_HEARTBEAT_PATH || path === GATEWAY_OWNER_PROOF_PATH)
      return serveGateway(request, response);
    const calls = {
      called: false,
      closed: false,
      letGo: undefined as CallAdmission | undefined,
    };
    response.once('close', () => {
      calls.closed = true;
      calls.letGo?.('lost');
    });
    response.once('finish', () => {
      calls.letGo?.('answered');
      if (response.statusCode >= 400) return;
      const sessionHeader = response.getHeader('mcp-session-id');
      const session =
        header('mcp-session-id') ??
        (typeof sessionHeader === 'string' && sessionHeader.length > 0 ? sessionHeader : undefined);
      const id = connection ?? (session === undefined ? undefined : `http:${session}`);
      if (id === undefined) return;
      activity.connection(id, {});
    });
    return requestCalls.run(calls, () => serveGateway(request, response));
  });
  const trustedCloudOrigin = cloudAuth?.trustedOrigin;
  const cloudMenu =
    cloudBrains &&
    createCloudMenu({
      brains: cloudBrains,
      ...(cloudAuth && trustedCloudOrigin
        ? {
            account: {
              origin: () => trustedCloudOrigin,
              status: (origin) => cloudAuth.frontDoor.accountStatus(origin),
              reachable: (origin) => cloudAuth.cloudReachable(origin),
              onChange: (listener) => void cloudAuth.frontDoor.onAccountChange(listener),
            },
          }
        : {}),
      changed: () => menuPushes?.changed(),
      log,
    });
  cloudAuth?.frontDoor.onAccountChange((_origin, signedIn) => {
    if (signedIn) return relistQuietly();
    forgetBrainList();
  });
  const discoveryRelist = cloudBrains && setInterval(relistQuietly, DISCOVERY_RELIST_MS);
  discoveryRelist?.unref();
  const eventLoopGaps = recordEventLoopGaps({
    intervalMs: options.eventLoopRecordMs ?? EVENT_LOOP_RECORD_MS,
    event: (fields, message) => logger.info(fields, message),
  });
  const fixedPort = options.port ?? product.gatewayPort;
  const appWindows = createAppWindows({
    realPath: (path) => brainChecks.realPath(path),
    changed: () => menuPushes?.changed(),
  });
  const attentionClock = createMenuAttentionClock(options.menuRedAfterMs);
  const menuModel = (menuOpen: boolean, now = Date.now()) => {
    const snapshot = cloudMenu?.snapshot({ menuOpen });
    const children = new Map(supervisor.status().map((child) => [child.lockDir, child]));
    const folders = new Map(
      (sync?.bindings() ?? []).map((binding) => {
        const state = sync?.manager.getState(binding.projectUrl) ?? null;
        return [
          binding.projectUrl.split('/').filter(Boolean).at(-1) ?? binding.projectUrl,
          {
            folder: binding.folder,
            sync: state === null ? null : menuFolderSync(state),
          },
        ];
      }),
    );
    const local = menuBrains(menuOpen).flatMap(({ entry }) => {
      if (entry.kind === 'unavailable') return [];
      const child =
        entry.lockDir === undefined ? undefined : children.get(canonicalLockDir(entry.lockDir));
      return [
        {
          id: entry.projectId,
          name: entry.name ?? entry.alias,
          selector: null,
          path: entry.contentRoot,
          serving: child?.serving ?? ('idle' as const),
          ...(child?.startFailure === undefined ? {} : { startFailure: child.startFailure }),
        },
      ];
    });
    const cloudBrains = (snapshot?.brains ?? []).map(({ backendId, brain }) => ({
      id: brain.id,
      name: brain.name,
      backendId,
      selector: `${brain.scope}/${brain.name}`,
    }));
    const model = buildMenuModel({
      product: product.productName,
      mcp: {
        state: directPort === null ? 'port-in-use' : 'ready',
        localUrl: localMcpUrl(),
        port: fixedPort,
        connections: activity.connections(),
      },
      cloudMcpUrl: cloudMcpUrlFor(knownCloudOrigin()),
      activity: {
        agents: () =>
          appChats.agents({
            signedOut: snapshot?.accountSignedOut ?? false,
            account: signedInCloudAccount,
            listed:
              snapshot?.reach === 'online'
                ? new Set(cloudBrains.map((brain) => brain.backendId))
                : null,
          }),
        lastTouched: activity.lastTouched,
      },
      local,
      cloud: {
        reach: snapshot?.reach ?? 'unknown',
        accountSignedOut: snapshot?.accountSignedOut ?? false,
        outdated: snapshot?.reach === 'unavailable' && snapshot.code === 'client-outdated',
        origin: snapshot?.origin ?? null,
        projects: cloudBrains,
      },
      folders,
      openProjects: openBrainIds(appWindows.windows(), {
        local: local.map((brain) =>
          brain.selector === null ? brain : { ...brain, path: appHomePath(brain.path) },
        ),
        cloud: cloudBrains,
        boundBackendIds: folders.keys(),
      }),
    });
    const due = attentionClock.nextAt();
    const attention = attentionClock.observe(model, now);
    const next = attentionClock.nextAt();
    if (next !== null && (due === null || next < due)) menuPushes?.changed();
    return { ...model, attention };
  };
  const menuReadReady = async () => {
    const stale = menuEntries !== undefined && !Number.isFinite(menuEntries.at);
    if (listingNow === undefined && !stale) return;
    await (listingNow ?? listBrainsNow()).catch(() => undefined);
  };
  const viewAt = (menuOpen: boolean, now: number) =>
    menuView(menuModel(menuOpen, now), {
      home: paths.home,
      now,
      platform: process.platform,
      scheme: product.protocolScheme,
    });
  try {
    port = await listen(http, fixedPort);
    directPort = port;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    token = rotateGatewayToken(paths);
    port = await listen(http, 0);
    log(`fixed port ${fixedPort} is held by another process; direct URLs disabled`);
    const usual = createNetServer({ noDelay: true, allowHalfOpen: true }, (socket) =>
      http.emit('connection', socket),
    );
    usualPortListener = usual;
    startRetries.add({
      name: 'usual-port',
      attempt: async () => {
        try {
          directPort = await listen(usual, fixedPort);
        } catch {
          return 'passed-over';
        }
        saveClientInfo();
        menuPushes?.changed();
        return 'done';
      },
    });
  }
  const url = `http://127.0.0.1:${port}`;
  saveClientInfo();
  const endpointLog = limitEndpointLog({
    write: (fields, message) =>
      fields.event === 'local-endpoint.account-read-failed' ||
      fields.event === 'local-endpoint.cloud-release-unread' ||
      fields.event === 'local-endpoint.my-settings-failed' ||
      fields.event === 'local-endpoint.device-settings-failed' ||
      fields.event === 'local-endpoint.my-themes-failed' ||
      fields.event === 'local-endpoint.account-settings-unread' ||
      fields.event === 'local-endpoint.account-settings-unusable' ||
      fields.event === 'local-endpoint.account-settings-copy-unusable' ||
      fields.event === 'local-endpoint.account-settings-refused' ||
      fields.event === 'local-endpoint.account-theme-refused' ||
      fields.event === 'local-endpoint.account-settings-unconfirmed' ||
      fields.event === 'local-endpoint.account-settings-uncopied' ||
      fields.event === 'local-endpoint.this-computers-settings-unremoved' ||
      fields.event === 'local-endpoint.this-computers-themes-unremoved' ||
      fields.event === 'local-endpoint.this-computers-settings-unread' ||
      fields.event === 'local-endpoint.this-computers-themes-unread' ||
      fields.event === 'local-endpoint.settings-unwatched'
        ? logger.warn(fields, message)
        : logger.info(fields, message),
  });
  const endpointCloud =
    cloudAuth &&
    localEndpointCloud(cloudAuth, {
      event: endpointLog.event,
      simulatedOffline: existsSync(join(paths.dataDir, SIMULATED_OFFLINE_MARKER)),
      onBrainDeleted: (brainUrl) => credentials?.brainDeleted(brainUrl),
    });
  let sendSettings: (() => void) | undefined;
  const thisComputersSettings =
    store &&
    createThisComputersSettings({
      paths,
      store,
      changed: settingsChanged,
      event: endpointLog.event,
    });
  const accountSettings =
    thisComputersSettings &&
    endpointCloud &&
    createMySettingsResolver({
      cloud: endpointCloud,
      thisComputers: thisComputersSettings,
      paths,
      changed: settingsChanged,
      event: endpointLog.event,
    });
  const mySettings = accountSettings || thisComputersSettings;
  const delivery =
    deviceSettings &&
    deliverServerDiagnostics({
      findServers: async () =>
        (await brainsFor(false)).flatMap(({ entry: brain }) => {
          if (brain.kind === 'unavailable' || !brain.lockDir) return [];
          const server = liveHost(brain);
          return server ? [brain.lockDir] : [];
        }),
      readRecording: async () => {
        const answer = await deviceSettings.read();
        return answer.unreadable ? undefined : answer.settings['diagnostics.record'].value;
      },
      send: async (server, record, signal) => {
        try {
          await sendServerDiagnostics(server, record, signal, channel);
        } catch (error) {
          if (signal.reason?.name === 'AbortError' || classifyPublicApiError(error).status === 404)
            return;
          logger.warn(
            {
              event: 'server-diagnostics-not-applied',
              lockDir: server,
              outcome: signal.reason?.name === 'TimeoutError' ? 'timed-out' : 'failed',
              record,
              err: error,
            },
            'A brain server did not accept the recording choice',
          );
        }
      },
      onFailure: (error) =>
        logger.warn(
          { event: 'server-diagnostics-read-failed', err: error },
          'The recording choice could not be delivered',
        ),
    });
  if (delivery) {
    reconcileRecording = delivery.changed;
    reconcileRecording();
  }
  const localEndpoint =
    mySettings && deviceSettings && settingsFile
      ? await startLocalEndpoint({
          event: endpointLog.event,
          listBrains: async ({ continuation }) => listedBrains(await brainsFor(!continuation)),
          deleteBrain: deleteLocalBrain,
          mySettings,
          deviceSettings,
          deviceBrainSettings: createDeviceBrainSettings({
            file: settingsFile,
            settings: DEVICE_BRAIN_SETTINGS,
            changed: settingsChanged,
          }),
          deviceSkills: createDeviceSkillsApi({
            home: paths.home,
            brain: createDeviceSkillsBrains({
              localBrain: async (brainId) =>
                (await listBrainsNow())
                  .map(({ entry }) => entry)
                  .find(
                    (entry): entry is ImportedLocalBrain =>
                      entry.kind === 'imported' && entry.projectId === brainId,
                  ),
              startFolder: (brain) => supervisor.startFolder(brain),
              failed: (error) =>
                warn(
                  `a skill could not be moved because its brain could not be reached: ${error instanceof Error ? error.message : String(error)}`,
                ),
              cloud: cloudAuth &&
                endpointCloud && {
                  origin: endpointCloud.origin,
                  token: async () => {
                    const held = await cloudAuth.frontDoor.apiToken(endpointCloud.origin, {
                      interactive: false,
                    });
                    if (held.kind === 'token') return held.token.accessToken;
                    if (held.kind === 'signed-out' || held.kind === 'sign-in-required')
                      return undefined;
                    throw new Error(`no Cloud access token is available (${held.kind})`);
                  },
                },
            }),
          }).handle,
          ...(startAtLogin ? { startAtLogin } : {}),
          cloud: endpointCloud,
          admitCall: () => {
            const admission = holds.admitCall('window');
            return admission === 'ending' ? 'ending' : () => admission('lost');
          },
        })
      : undefined;
  if (localEndpoint) {
    sendBrainsEvent = () =>
      localEndpoint.sendEvent(LOCAL_ENDPOINT_EVENT_TYPES.thisComputersBrainListChanged);
    sendSettings = () => {
      localEndpoint.sendEvent(LOCAL_ENDPOINT_EVENT_TYPES.settingsChanged);
      control?.publish('settings', { kind: 'changed' } satisfies SettingsTopicEvent);
    };
    announceSettings = () => {
      reconcileRecording?.();
      sendSettings?.();
    };
    if (accountSettings)
      localEndpoint.onEventStreamsChanged((open) => accountSettings.eventStreams(open));
  }
  const notifications =
    cloudAuth && trustedCloudOrigin
      ? startNotificationPoll({
          origin: trustedCloudOrigin,
          account: cloudAuth.frontDoor,
          positionsPath: join(paths.dataDir, 'notification-positions.json'),
          publish: (event) => control?.publish('notifications', event) ?? 0,
          log,
        })
      : undefined;

  const { promise: stopped, resolve: resolveStopped } = Promise.withResolvers<HostStopReason>();
  let lifecycle: HostLifecycleState = HOST_SERVING;
  const lifetime = (): ProcessLifetime =>
    lifecycle.kind === 'stopping' || lifecycle.kind === 'stopped'
      ? { state: 'ending', reason: lifecycle.reason }
      : { state: 'serving', waitEndsInMs: holds.waitEndsInMs() };

  const advance = (event: HostLifecycleEvent): void => {
    const before = lifecycle;
    const { step, next } = stepHostLifecycle(before, event);
    if (step.kind === 'refuse')
      logger.warn(
        {
          event: 'background-host.lifecycle.refused',
          trigger: event.kind,
          state: before.kind,
          refusal: step.refusal,
        },
        `background process refused ${event.kind} while ${before.kind} (${step.refusal})`,
      );
    lifecycle = next;
    if (before.kind === 'preparing' && next.kind === 'serving') holds.checkEnd();
    const transition = hostLifecycleTransition(before, next, event);
    if (transition !== null)
      logger.info(
        transition,
        `background process ${transition.from} -> ${transition.to} on ${transition.trigger}`,
      );
  };

  const stopFolderSyncAfterWork = async (): Promise<void> => {
    await holds.callsAndUploadsFinished();
    try {
      await sync?.stop();
    } catch (error) {
      log(
        `folder sync did not stop cleanly before the replaced end: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  let announcedStopReason: HostStopReason | undefined;
  let closeIconsOnStop = false;
  const beginStop = (reason: HostStopReason, onAccepted?: () => void): HostStopAttempt => {
    const folderSyncStopped =
      reason === 'bundle-replaced' ? stopFolderSyncAfterWork() : Promise.resolve();
    const prepared = endedByItself(reason)
      ? folderSyncStopped
      : Promise.resolve().then(() => sync?.prepareClose());
    let preparedForAcceptance = false;
    const accepted = prepared.then(() => {
      preparedForAcceptance = true;
      onAccepted?.();
      advance({ kind: 'stop-accepted', reason });
    });
    const finished = (async () => {
      logger.info(
        {
          event: 'background-host.stopping',
          reason,
          trigger,
          ranMs: Math.round(performance.now() - enteredAt),
        },
        `host stopping reason=${reason}`,
      );
      if (reason === 'bundle-replaced') {
        await folderSyncStopped;
        await holds.workFinished();
      }
      const forcedAt = performance.now() + HOST_EXIT_BUDGET_MS;
      const force = setTimeout(() => {
        log('host exit budget expired');
        if (options.exitProcess) process.exit(1);
      }, HOST_EXIT_BUDGET_MS);
      if (!options.exitProcess) force.unref();
      try {
        await accepted;
        clearInterval(discoveryRelist);
        eventLoopGaps.stop();
      } catch (error) {
        clearTimeout(force);
        if (preparedForAcceptance) {
          try {
            await sync?.cancelClose();
          } catch {
            log('Folder sync could not resume after a refused shutdown.');
          }
          advance({ kind: 'acceptance-failed' });
        } else advance({ kind: 'preparation-refused' });
        throw error;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      const step = async (name: string, run: () => unknown) => {
        try {
          await run();
        } catch (error) {
          log(
            `host stop step ${name} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      };
      const stoppingReason = () => hostStopReason(lifecycle) ?? reason;
      try {
        await step('menu-pushes', () => menuPushes?.close());
        await step('projects-watch', () => brainsWatch?.close());
        await step('start-retries', () => startRetries.close());
        await step('announce', () => {
          announcedStopReason = stoppingReason();
          control?.publish('menu', { kind: 'stopping', reason: announcedStopReason });
        });
        await step('drain-mark', () =>
          markProcessLockDraining({ lockName: 'gateway', lockDir: paths.runDir }),
        );
        await step('sync', () => sync?.close());
        await step('credentials', () => credentials?.close());
        const httpClosed = Promise.all(
          [http, usualPortListener].map(
            (listener) =>
              new Promise<void>((resolve) =>
                listener ? listener.close(() => resolve()) : resolve(),
              ),
          ),
        );
        const unfinishedRequestsCut =
          stoppingReason() === 'idle'
            ? setTimeout(() => http.closeAllConnections(), IDLE_END_UNFINISHED_REQUEST_WAIT_MS)
            : undefined;
        if (unfinishedRequestsCut === undefined) http.closeAllConnections();
        await step('http', () => httpClosed);
        clearTimeout(unfinishedRequestsCut);
        await step('notifications', () => notifications?.close());
        const recordingClosed = step('server-diagnostics', () => delivery?.close());
        await step('my-settings', () => mySettings?.close());
        await step('local-endpoint', () => localEndpoint?.close());
        await step('local-endpoint-log', () => endpointLog.close());
        await step('cloud-auth', () => cloudAuth?.close());
        await step('brain-settings', () => forgettingBrainSettings);
        if (closeIconsOnStop) await step('icons', () => iconProgram.close());
        await step('control', () => control?.close());
        await step('start-at-login', () =>
          startAtLogin?.settledWithin(
            forcedAt - HOST_STOP_STEPS_AFTER_START_AT_LOGIN_MS - performance.now(),
          ),
        );
        await step('test-stop-hold', () => stopHold?.());
        await step('brain-checks', () => brainChecks.close());
        await recordingClosed;
        if (stoppingReason() === 'quit' || closeIconsOnStop)
          await step('registered', async () => {
            const { ended, left } = await endRegisteredProcesses(
              paths,
              { warn: log },
              new Set([process.pid]),
              (entry) =>
                entry.hostPid === process.pid
                  ? { reason: 'this background process did not stop it', endManually: true }
                  : null,
              (entry) => entry.kind !== 'project-server',
            );
            for (const entry of ended)
              log(`ended leftover ${entry.kind} pid ${entry.pid} from host ${entry.hostPid}`);
            recordLeftRegistered(paths, left, process.pid, log);
          });
        await step('supervisor', () => supervisor.close());
        await step('projects', () => brains.close());
      } finally {
        registry.remove(process.pid);
        releaseRecordReporting();
      }
      clearTimeout(force);
      advance({ kind: 'steps-finished' });
      log('host stopped');
      closeLog();
      resolveStopped(stoppingReason());
    })();
    return { accepted, finished };
  };

  const joinStop = (
    attempt: HostStopAttempt,
    reason: HostStopReason,
    preparesFolderSync: boolean,
    onAccepted?: () => void,
  ): Promise<void> =>
    attempt.accepted
      .then(
        () => (preparesFolderSync ? sync?.prepareClose() : undefined),
        async (error: unknown) => {
          await attempt.finished.catch(() => undefined);
          throw error;
        },
      )
      .then(() => {
        onAccepted?.();
        advance({ kind: 'stop-accepted', reason });
        if (
          reason === 'quit' &&
          announcedStopReason !== undefined &&
          announcedStopReason !== reason
        )
          control?.publish('menu', { kind: 'stopping', reason });
      })
      .then(() => attempt.finished);

  const endByItself = (reason: OwnEndReason): void => {
    const attempt = beginStop(reason);
    advance({ kind: 'end-began', reason, attempt });
    markProcessLockDraining({ lockName: 'gateway', lockDir: paths.runDir });
  };

  const stop = (reason: HostStopReason, onAccepted?: () => void): Promise<void> => {
    if (lifecycle.kind !== 'serving')
      return joinStop(
        lifecycle.attempt,
        reason,
        lifecycle.reason === 'bundle-replaced' && !endedByItself(reason),
        onAccepted,
      );
    const attempt = beginStop(reason, onAccepted);
    advance({ kind: 'stop-started', reason, attempt });
    return attempt.finished;
  };

  const requestStop = (reason: HostStopReason): void => {
    void stop(reason).catch((error: unknown) => {
      const held = error instanceof FolderShutdownHeldError;
      log(`host stop refused reason=${reason} cause=${held ? 'recovery-held' : 'incomplete'}`);
    });
  };

  const askAppWindows = async (): Promise<QuitWindowsAnswer | 'unanswered'> => {
    const app = control?.connections().find((connection) => connection.client === 'app');
    if (app === undefined) return 'agreed';
    const reply = QuitWindowsReplySchema.safeParse(await app.ask(QUIT_WINDOWS_ASK, {}));
    if (reply.success) return reply.data.answer;
    const appLeft = control?.connections().includes(app) !== true;
    const noStopAccepted = lifecycle.kind === 'serving' || lifecycle.kind === 'preparing';
    return appLeft && noStopAccepted ? 'agreed' : 'unanswered';
  };

  const stopForQuit = (by: QuitSource): Promise<QuitReply> =>
    new Promise((resolve, reject) => {
      void stop('quit', () => {
        tracedRmSync(paths.launchRequestPath, { force: true });
        log(`host quit by the user from ${by}`);
        resolve({ outcome: 'quitting' });
      }).catch((error: unknown) => {
        if (!(error instanceof FolderShutdownHeldError)) return reject(error);
        log(`Quit from ${by} postponed: folder sync has an edit it cannot save`);
        resolve({ outcome: 'postponed' });
      });
    });

  let quitting: Promise<QuitReply> | undefined;
  const quit = (by: QuitSource): Promise<QuitReply> => {
    quitting ??= (async (): Promise<QuitReply> => {
      const answer = await askAppWindows();
      if (answer !== 'agreed') {
        log(
          answer === 'stayed'
            ? `Quit from ${by} ended: a window of the app answered Stay`
            : `Quit from ${by} ended: the app gave no answer`,
        );
        return { outcome: 'stayed' };
      }
      return stopForQuit(by);
    })().finally(() => {
      quitting = undefined;
    });
    return quitting;
  };

  const requestControlStop = (reason: HostStopReason, onAccepted?: () => void): Promise<null> =>
    new Promise((resolve, reject) => {
      void stop(reason, () => {
        onAccepted?.();
        resolve(null);
      }).catch((error: unknown) =>
        reject(
          error instanceof FolderShutdownHeldError
            ? new ControlError('busy', error.message)
            : error,
        ),
      );
    });

  type StopChild = ReturnType<typeof supervisor.status>[number];
  const hasServer = (child: StopChild) =>
    child.serving === 'running' || child.serving === 'starting';
  const stopChild = async (choose: (running: StopChild[]) => StopChild | undefined) => {
    const running = supervisor.status().filter(hasServer);
    const entry = choose(running);
    if (!entry) return { kind: 'unknown', running: running.map((child) => child.alias) };
    try {
      const outcome = await supervisor.stop(entry.lockDir);
      const after = supervisor.status().find((child) => child.lockDir === entry.lockDir);
      const forced = outcome.signalled === true;
      if (after === undefined || !hasServer(after)) return { kind: 'stopped', forced };
      if (outcome.kind === 'refused') {
        log(`did not stop ${entry.alias}: ${outcome.message}`);
        return {
          kind: 'refused',
          message: outcome.message,
          ...(outcome.wait === undefined ? {} : { wait: outcome.wait }),
        };
      }
      log(`${entry.alias} did not stop in time`);
      return { kind: 'timeout' };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`could not stop ${entry.alias}: ${message}`);
      return { kind: 'failed', message };
    }
  };
  control = await serveControlSocket(paths, {
    log: warn,
    hello: () => ({ pid: process.pid, port, version, host: options.kind, ...identity }),
    admit: holds.admitControlRequest,
    onConnectionClosed: (connection) => {
      holds.connectionClosed(connection);
      iconProgram?.closed(connection);
      cloudAuth?.connectionClosed(connection);
      brainServers.connectionClosed(connection);
      notifications?.unsubscribed(connection.id);
      if (appWindows.drop(connection.id)) menuPushes?.changed();
      if (appChats.drop(connection.id)) menuPushes?.changed();
    },
    onTopicsChanged: (connection) => {
      if (connection.topics.has('notifications')) notifications?.subscribed(connection.id);
    },
    handlers: {
      ...cloudAuth?.handlers,
      ...sync?.handlers,
      status: async () => {
        const model = menuModel(false);
        const cloud = model.cloud;
        const icon = await deviceSettings?.read();
        return {
          version,
          pid: process.pid,
          url,
          port,
          host: options.kind,
          trigger,
          portFallback: directPort === null,
          directUrls: directPort === null ? 'disabled' : 'enabled',
          agents: model.agents.length,
          children: supervisor.status(),
          cloudReach: cloud.reach,
          cloudOnly: cloud.projects
            .filter((entry) => entry.folder === null)
            .map((entry) => entry.id),
          holds: holds.keepingRunning(),
          icon:
            icon === undefined
              ? null
              : { on: icon.settings[ICON_SETTING].value, showing: iconHeld() },
          startAtLogin: startAtLogin ? await startAtLogin.read() : null,
          lifetime: lifetime(),
        };
      },
      processes: (_params, connection): ReportedHostProcess[] => {
        const includeBrainChecks = connection.client === 'cli';
        return [
          { pid: process.pid, kind: 'gateway-host', startedAt: hostStartedAt },
          ...supervisor.processes(),
          ...(sync?.processes() ?? []),
          ...(includeBrainChecks
            ? brainChecks
                .processes()
                .map<ReportedHostProcess>((entry) => ({ ...entry, kind: BRAIN_CHECK_PROCESS_KIND }))
            : []),
        ];
      },
      'menu-view': async (params) => {
        await menuReadReady();
        return viewAt(params.menuOpen === true, Date.now());
      },
      'menu-bar': async (params) => {
        await menuReadReady();
        const now = Date.now();
        const view = viewAt(params.menuOpen === true, now);
        const layout = menuLayout(
          { kind: 'running', view },
          {
            product: view.product,
            platform: menuPlatform(process.platform),
            logPath: paths.logPath,
            now,
            cliCommand: product.cliCommandName,
          },
        );
        return menuBarReply(view, layout);
      },
      [HOLD_REQUEST]: (params, connection) => {
        const held = holds.holdConnection(params, connection);
        if (connection.client !== 'tray') return held;
        bundleWatch?.check();
        const replacing =
          connection.version !== version &&
          !installReplaced &&
          iconSetting?.otherBuild(connection) === 'replacing';
        if (!replacing) iconProgram?.held();
        return held;
      },
      ...(folderSync === undefined
        ? {}
        : { [CREATE_BRAIN_FROM_FOLDER_REQUEST]: createBrainFromFolderHandler(folderSync) }),
      [APP_CHATS_REQUEST]: (params, connection) => {
        if (connection.client !== 'app')
          throw new ControlError('unsupported', 'Only the app reports its live chats.');
        const request = AppChatsRequestSchema.safeParse(params);
        if (!request.success)
          throw new ControlError('bad-request', 'app-chats needs chats: the live in-app chats.');
        appChats.report(connection.id, request.data.chats);
        menuPushes?.changed();
        return null;
      },
      [APP_WINDOWS_REQUEST]: (params, connection) => {
        if (connection.client !== 'app')
          throw new ControlError('unsupported', 'Only the app reports its open project windows.');
        const request = AppWindowsRequestSchema.safeParse(params);
        if (!request.success)
          throw new ControlError(
            'bad-request',
            'app-windows needs projects: the open project windows, most recently focused first.',
          );
        const firstListed = appWindows.report(connection.id, request.data.projects);
        void sync?.resumeBrains(firstListed);
        menuPushes?.changed();
        return null;
      },
      'rotate-token': () => {
        token = rotateGatewayToken(paths);
        return null;
      },
      'stop-project': (params) =>
        stopChild((running) => running.find((child) => child.alias === params.name)),
      'stop-brain-by-id': (params) => {
        const brainId = params.brainId;
        if (typeof brainId !== 'string')
          throw new ControlError('bad-request', 'stop-brain-by-id needs a brain ID.');
        const lockDir = typeof params.lockDir === 'string' ? params.lockDir : undefined;
        return stopChild((running) => {
          const identified = running.filter((child) => child.projectId === brainId);
          const matches =
            identified.length > 0
              ? identified
              : running.filter(
                  (child) =>
                    child.projectId === undefined &&
                    child.serving === 'starting' &&
                    child.lockDir === lockDir,
                );
          return matches.length === 1 ? matches[0] : undefined;
        });
      },
      [START_BRAIN_SERVER_REQUEST]: (params, connection, progress) =>
        brainServers.start(params, connection, progress),
      [CANCEL_BRAIN_SERVER_START_REQUEST]: (params, connection) =>
        brainServers.cancel(params, connection),
      [LEAVE_BRAIN_SERVER_START_REQUEST]: (params, connection) =>
        brainServers.leave(params, connection),
      [LOCATE_BRAIN_REQUEST]: (params, connection) => brainServers.locate(params, connection),
      [DELETE_LOCAL_BRAIN_REQUEST]: (params, connection) =>
        localBrainDeletion.deleteForApp(params, connection),
      ...(localEndpoint
        ? {
            [LOCAL_ENDPOINT_REQUEST]: (params, connection) => {
              if (connection.client !== 'app')
                throw new ControlError('unsupported', 'Only the app reads the local endpoint.');
              if (!LocalEndpointRequestSchema.safeParse(params).success)
                throw new ControlError('bad-request', 'local-endpoint takes no fields.');
              return localEndpoint.value;
            },
          }
        : {}),
      ...(endpointCloud
        ? {
            [SIMULATED_OFFLINE_REQUEST]: (params) => {
              const request = SimulatedOfflineRequestSchema.safeParse(params);
              if (!request.success)
                throw new ControlError(
                  'bad-request',
                  'simulated-offline takes enabled, true or false, to set it, or no fields to read it.',
                );
              const { enabled } = request.data;
              if (enabled !== undefined && enabled !== endpointCloud.simulatedOffline) {
                recordSimulatedOffline(paths, enabled);
                endpointCloud.setSimulatedOffline(enabled);
                endpointLog.event(
                  { event: 'local-endpoint.simulated-offline', enabled },
                  'Simulate Offline was turned on or off for the windows’ Cloud traffic',
                );
              }
              return { enabled: endpointCloud.simulatedOffline } satisfies SimulatedOfflineReply;
            },
          }
        : {}),
      'restart-project': async (params) => {
        if (typeof params.projectId !== 'string') return null;
        const brains = await brainsFor(false).catch(() => []);
        const listed = brains
          .map(({ entry }) => entry)
          .find((entry) => entry.kind !== 'unavailable' && entry.projectId === params.projectId);
        supervisor.restart(
          listed?.kind !== 'unavailable' && listed?.lockDir !== undefined
            ? canonicalLockDir(listed.lockDir)
            : params.projectId,
        );
        return null;
      },
      stop: (params) => {
        const quitStop = params.quit === true;
        return requestControlStop(
          'stop',
          quitStop
            ? () => {
                closeIconsOnStop = true;
                tracedRmSync(paths.launchRequestPath, { force: true });
              }
            : undefined,
        );
      },
      [QUIT_REQUEST]: (params) => {
        const request = QuitRequestSchema.safeParse(params);
        if (!request.success) throw new ControlError('bad-request', 'quit takes by, menu or tray.');
        return quit(request.data.by);
      },
      drain: (params) => {
        if (identity?.slot === 'oss' && params.replacing === true && holds.working().length > 0)
          throw new ControlError(
            'busy',
            'OpenKnowledge-OSS has work in progress. Try again when it finishes.',
          );
        return requestControlStop(params.replacing === true ? 'replaced' : 'update');
      },
      ...(startAtLogin
        ? {
            [START_AT_LOGIN_REQUEST]: async (params): Promise<StartAtLoginReply> => {
              const request = StartAtLoginRequestSchema.safeParse(params);
              if (!request.success)
                throw new ControlError(
                  'bad-request',
                  'start-at-login takes chosen, off, background or app, to change it, or no fields to read it.',
                );
              if (request.data.chosen === undefined)
                return { kind: 'answer', ...(await startAtLogin.read()) };
              const changed = await startAtLogin.change(request.data.chosen);
              switch (changed.kind) {
                case 'changed':
                  return { kind: 'answer', ...changed.answer };
                case 'refused':
                  return { kind: 'refused', reason: changed.reason, message: changed.message };
                case 'unconfirmed':
                  return { kind: 'unconfirmed', message: changed.message };
                default:
                  return changed satisfies never;
              }
            },
          }
        : {}),
    },
  });
  const brainsRoot = localBrainModule.localBrainsRoot(localStateRoot);
  brainsWatch = watchLocalBrains({
    stateRoot: localStateRoot,
    brainsRoot,
    changed: localListMayHaveChanged,
    log,
  });
  if (!scanLocalBrainsAtStart && !localBrainStoreIsEmpty(brainsRoot)) {
    localListMayHaveChanged();
  }
  if (!lock.updatePort(port, url)) {
    const unpublished = new Error(
      `the background process could not publish its address in ${paths.discoveryPath}`,
    );
    logger.error(unpublished.message);
    await stop('signal');
    throw unpublished;
  }
  menuPushes = createMenuPushes({
    model: () => menuModel(false),
    publish: () => control?.publish('menu', { kind: 'view' }),
    nextCheck: () => {
      const due = [
        activity.nextExpiry(),
        activity.nextOverdue(),
        attentionClock.nextAt(),
        menuEntries === undefined ? null : menuEntries.at + menuDiscoveryReuseMs,
      ].filter((instant): instant is number => instant !== null);
      return due.length === 0 ? null : Math.min(...due);
    },
    log: warn,
  });
  if (bundle !== null) {
    bundleWatch = watchHostBundle(
      bundle,
      () => {
        log(
          `host bundle replaced at ${bundle}; taking no new call and ending once the work in progress finishes`,
        );
        installReplaced = true;
        holds.replaced();
      },
      log,
      bundleAtStart,
    );
    const { stop: stopBundleWatch } = bundleWatch;
    void stopped.then(stopBundleWatch);
    bundleWatch.check();
  }
  startup.checkpoint('gateway-serving');
  bootFailure.serving();
  const forCall = startedForCall(trigger);
  const firstWaitMs = forCall ? IDLE_WAIT_MS : ATTACH_WAIT_MS;
  holds.serving(firstWaitMs);
  logger.info(
    {
      event: 'background-host.serving',
      trigger,
      by: by ?? null,
      startedFor: forCall ? 'call' : 'attach',
      firstWaitMs,
    },
    `host serving ${url}${directPort === null ? ' (port fallback)' : ''}`,
  );
  startRetries.begin();

  if (options.exitProcess) void stopped.then(() => process.exit(0));
  if (options.exitProcess) {
    const onSignal = () => requestStop('signal');
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
    void stopped.then(() => {
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
    });
  }

  return { paths, url, port, portFallback: directPort === null, stop, stopped };
}

function recordNamesThisProcess(path: string): boolean {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  try {
    return JSON.parse(text).pid === process.pid;
  } catch {
    return false;
  }
}

function appHomePath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}
