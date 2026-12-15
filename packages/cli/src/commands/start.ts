import type { DeviceSettingValue } from '@inkeep/openknowledge-core/settings';
import {
  resolveServerReuse,
  type ServerReuseInfo,
} from '@inkeep/openknowledge-server/server-discovery';
import { folderDiagnosticsAtStart } from '../settings-at-start.ts';

export {
  resolveServerReuse,
  type ServerReuseInfo,
} from '@inkeep/openknowledge-server/server-discovery';

import { spawn as nativeSpawn } from 'node:child_process';
import { existsSync as fsExistsSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import type { Server as HttpServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, resolve as pathResolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import {
  BRAIN_SERVER_FOLDER_GONE_EXIT_CODE,
  CLI_NAME,
  cloudMoveRefusalLines,
  currentCliCommandName,
  currentDesktopProduct,
  currentSetUpRoutes,
  DEFAULT_LOOPBACK_IDLE_SHUTDOWN,
  DEFAULT_SERVER_HOST,
  formatStartErrorMarker,
  IDLE_SHUTDOWN_DURATION_RE,
  idleShutdownToMs,
  OPENKNOWLEDGE_DIR,
  resolveDesktopProductName,
  SERVER_PROCESS_TITLE,
  SINGLE_FILE_PARENT_STOP,
} from '@inkeep/openknowledge-core';
import { NameSchema } from '@inkeep/openknowledge-core/public-api/schemas';
import {
  atomicWriteFileSync,
  RETIRE_HEAD_BATCH_BUDGET_MS,
  SPAWN_STARTUP_DEADLINE_MS,
  SPAWN_WAIT_EXTENSION_FACTOR,
} from '@inkeep/openknowledge-core/server';
import type {
  LocalFolderHost,
  LocalFolderHostOptions,
} from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import {
  discoverBrain,
  EPHEMERAL_BRAIN_DIR_PREFIX,
  FilesystemRootBrainError,
  HomeBrainRootError,
  initContent,
  isProjectRoot,
  type PinoLogger,
  prepareSingleFileOpen,
  REJECTION_REASON_COPY,
  resolveLockDir,
  type ServerExitDetail,
  type ServerExitReason,
  singleFileSessionKeepReason,
} from '@inkeep/openknowledge-server';
import { Command, InvalidArgumentError, Option } from 'commander';
import { logCliPhase } from '../cli-logger.ts';
import {
  PACKAGE_VERSION,
  START_BRAIN_CONVERTED_EXIT_CODE,
  START_OWNER_BUSY_EXIT_CODE,
} from '../constants.ts';
import { createCliStepExecutor } from '../integrations/registry-apply.ts';
import { createCliProbeResolver } from '../integrations/registry-probes.ts';
import { userSkillPresentAnywhere } from '../integrations/write-user-skill.ts';
import { writeRetiredEnvVarWarnings } from '../mcp/shared/retired-env-warnings.ts';
import { adoptSystemCrashReporter } from '../native/system-crash-reporter.ts';
import { probeOwnManagedEditorMcpEntry } from './acp-harness-probe.ts';
import {
  moveRetiredConfigFolderAtOpen,
  refuseExistingBrainToStart,
  UnsafeBrainFolderError,
} from './brain-folder-location.ts';
import {
  createRealDetectDeps,
  detectDesktop,
  launchDesktop,
  notFoundMessage,
} from './desktop-dispatch.ts';
import { endProcessAdvice } from './end-process-advice.ts';
import { LAST_PORT_FILE, serveOnLastPort } from './last-port.ts';
import {
  createImportProgressPrinter,
  type FirstOpenReport,
  formatBrainConvertedMarker,
  formatBrainDatabaseMissing,
  formatBrainFolderCopy,
  formatBrainOpenElsewhere,
  formatLocalHostUpgradeNotices,
  isBrainConvertedError,
  isBrainDatabaseMissingError,
  isBrainFolderCopyError,
  isBrainOpenElsewhereError,
  isBrainOpenRefusedError,
  isNewerBrainLocatorError,
  type LocalImportProgress,
  reportFirstOpen,
  reportImportAgain,
  upgradeFactsForThisOpen,
} from './local-import-notices.ts';
import {
  describeLockOwnershipRefusal,
  describeUnconfirmedHolder,
  describeUnconfirmedHolderLockRemoval,
  inspectLock,
  type LockState,
  unconfirmedLockHolder,
} from './lock-state.ts';
import { ensurePiBridge, probePiBridgeState } from './pi-acp-bridge.ts';
import { addRetiredOption } from './previous-option-names.ts';
import type { LaunchJsonRepairResult } from './repair-launch-json.ts';
import type { RepairResult } from './repair-mcp-configs.ts';
import { bundledSqliteNativeRoot } from './sqlite-native-root.ts';

const DEFAULT_IDLE_THRESHOLD_MS = 30 * 60 * 1000;

export type OnlyModule = 'server';

export function parseOnlyModule(value: string): OnlyModule {
  if (value === 'server') return value;
  throw new InvalidArgumentError("--only must be 'server'");
}

export function resolveBundledReactShellDir(
  existsFn: (path: string) => boolean = fsExistsSync,
  cliDir: string = import.meta.dirname ?? new URL('.', import.meta.url).pathname,
): string | undefined {
  const candidates = [
    pathResolve(cliDir, 'public'),
    pathResolve(cliDir, '../../app/dist'),
    pathResolve(cliDir, '../../../app/dist'),
  ];
  if (existsFn(pathResolve(cliDir, '../../app.asar'))) {
    candidates.push(pathResolve(cliDir, '../../app'));
  }
  return candidates.find((p) => existsFn(p));
}

export function resolveStartShellDir(input: {
  explicitDir: string | undefined;
  only: OnlyModule | undefined;
  findBundledDir: () => string | undefined;
}): { dir: string | undefined; missingBundle: boolean } {
  if (input.explicitDir !== undefined) return { dir: input.explicitDir, missingBundle: false };
  if (input.only === 'server') return { dir: undefined, missingBundle: false };
  const dir = input.findBundledDir();
  return { dir, missingBundle: dir === undefined };
}

export function parseIdleShutdownFlag(value: string): string {
  if (value === 'off') return 'off';
  if (!IDLE_SHUTDOWN_DURATION_RE.test(value)) {
    throw new InvalidArgumentError("--idle-shutdown must be 'off' or a duration like 90s, 30m, 2h");
  }
  return value;
}

export function shouldOpenBrowser(input: {
  openBrowser: boolean;
  isTTY: boolean;
  ephemeral: boolean;
  only: OnlyModule | undefined;
  servesUi: boolean;
}): boolean {
  if (!input.openBrowser) return false;
  if (input.ephemeral || input.only === 'server') return false;
  if (!input.servesUi) return false;
  return input.isTTY;
}

const PROCESS_TITLE_BRAIN_NAME_MAX = 64;

export function deriveServerProcessTitle(cwd: string): string {
  const raw = basename(cwd);
  const sanitized = raw
    .replace(/[^\x20-\x7E]/g, '')
    .trim()
    .slice(0, PROCESS_TITLE_BRAIN_NAME_MAX);
  const brainName = sanitized.length > 0 ? sanitized : 'unknown';
  return `${SERVER_PROCESS_TITLE} ${brainName}`;
}

export class CloudFolderRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CloudFolderRefusedError';
  }
}

async function setUpCloudFolder(cwd: string): Promise<void> {
  const discovery = await discoverBrain(cwd, { dirSizeProbe: null });
  switch (discovery.kind) {
    case 'fresh':
      initContent(cwd);
      return;
    case 'managed':
    case 'managed-requires-confirmation':
      throw new CloudFolderRefusedError(
        `This folder is inside the brain at ${discovery.projectDir}. Run '${currentCliCommandName()} start' there instead.`,
      );
    case 'rejected':
      if (discovery.reason === 'home-directory') throw new HomeBrainRootError(pathResolve(cwd));
      if (discovery.reason === 'filesystem-root') {
        throw new FilesystemRootBrainError(pathResolve(cwd));
      }
      throw new CloudFolderRefusedError(REJECTION_REASON_COPY[discovery.reason]);
  }
}

export class OpenKnowledgeDirMissingError extends Error {
  readonly cwd: string;
  constructor(cwd: string) {
    super(`This directory isn't set up yet. To make it a brain, ${currentSetUpRoutes()}.`);
    this.name = 'OpenKnowledgeDirMissingError';
    this.cwd = cwd;
  }
}

export class EphemeralBrainDirNotThrowawayError extends Error {
  readonly brainDir: string;
  constructor(brainDir: string) {
    super(
      `The single-file session directory must be a throwaway ${EPHEMERAL_BRAIN_DIR_PREFIX}* directory under the OS temp dir. ` +
        `Refusing to write ephemeral session state into ${brainDir}. ` +
        `Omit --brain-dir and --owns-brain-dir to let ${currentCliCommandName()} start create (and clean up) its own.`,
    );
    this.name = 'EphemeralBrainDirNotThrowawayError';
    this.brainDir = brainDir;
  }
}

export function isReapableEphemeralBrainDir(
  dir: string,
  deps: { tmpdirFn?: () => string; realpathFn?: (path: string) => string } = {},
): boolean {
  const tmpdirFn = deps.tmpdirFn ?? tmpdir;
  const realpathFn = deps.realpathFn ?? realpathSync;
  const canonical = (path: string): string | null => {
    try {
      return realpathFn(path);
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? pathResolve(path) : null;
    }
  };
  const literal = pathResolve(dir);
  let target: string | null;
  try {
    target = realpathFn(literal);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      const parent = canonical(dirname(literal));
      target = parent === null ? null : pathResolve(parent, basename(literal));
    } else {
      target = null;
    }
  }
  if (target === null) return false;
  const tmpRoot = canonical(tmpdirFn());
  if (tmpRoot === null) return false;
  return dirname(target) === tmpRoot && basename(target).startsWith(EPHEMERAL_BRAIN_DIR_PREFIX);
}

type SessionDirLog = { warn(fields: Record<string, unknown>, message: string): void };

export async function removeUnusedSessionDir(
  sessionDir: string,
  options: { readonly log: SessionDirLog },
): Promise<void> {
  if (!isReapableEphemeralBrainDir(sessionDir)) {
    options.log.warn(
      { sessionDir, outcome: 'left-in-place' },
      `[single-file] leaving ${sessionDir} in place: only ok-ephemeral-* folders directly under the OS temp dir are removed`,
    );
    return;
  }
  try {
    await rm(sessionDir, { recursive: true, force: true });
  } catch (err) {
    options.log.warn(
      { err, sessionDir, outcome: 'reap-failed' },
      `[single-file] could not remove the session folder ${sessionDir}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function reapSingleFileSessionDir(
  sessionDir: string,
  options: { readonly file?: string; readonly log: SessionDirLog },
): Promise<void> {
  const keepReason = singleFileSessionKeepReason(
    sessionDir,
    options.file === undefined ? undefined : { file: options.file },
  );
  if (keepReason !== undefined) {
    options.log.warn({ sessionDir, outcome: 'kept-unsettled' }, keepReason);
    return;
  }
  await removeUnusedSessionDir(sessionDir, options);
}

export function withIdleShutdownProcessExit(
  handler: () => Promise<void>,
  deps: {
    log?: { info: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void };
    exit?: (code: number) => void;
    getActiveHandles?: () => unknown[] | null;
  } = {},
): () => Promise<void> {
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const getActiveHandles =
    deps.getActiveHandles ??
    (() => {
      const probe = (process as unknown as { _getActiveHandles?: () => unknown[] })
        ._getActiveHandles;
      return probe ? probe.call(process) : null;
    });
  return async () => {
    let failed = false;
    try {
      await handler();
    } catch (err) {
      failed = true;
      deps.log?.error({ err }, 'idle-shutdown: destroy failed — exiting anyway');
    } finally {
      let handleSummary: Record<string, number> | null = null;
      try {
        const handles = getActiveHandles();
        if (handles !== null) {
          handleSummary = {};
          for (const handle of handles) {
            const name =
              (handle as { constructor?: { name?: string } } | null)?.constructor?.name ??
              'unknown';
            handleSummary[name] = (handleSummary[name] ?? 0) + 1;
          }
        }
      } catch {
        handleSummary = null;
      }
      deps.log?.info(
        {
          event: 'idle-shutdown-exit',
          exitCode: failed ? 1 : 0,
          openHandles: handleSummary ?? {},
          handlesAvailable: handleSummary !== null,
        },
        'idle-shutdown: teardown finished — exiting process',
      );
      exit(failed ? 1 : 0);
    }
  };
}

interface BootStartServerOptions {
  readonly startedByBackgroundProcess?: boolean;
  readonly diagnosticsRecord: DeviceSettingValue<'diagnostics.record'>;
  readonly skipAgedDiagnosticsCleanup?: true;
  initialName?: string;
  cwd: string;
  host: string;
  port?: number;
  skipAutoInit?: boolean;
  idleThresholdMs?: number | null;
  exit?: (code: number) => void;
  log?: PinoLogger;
  repairMcpConfigsFn?: (opts: {
    brainDir: string;
    reclaimDisableEnv: string | null;
    logger?: (event: { event: string; severity: 'info' | 'warn' }) => void;
  }) => RepairResult;
  repairLaunchJsonFn?: (opts: {
    brainDir: string;
    reclaimDisableEnv: string | null;
    logger?: (event: { event: string; severity: 'info' | 'warn' }) => void;
  }) => LaunchJsonRepairResult;
  reactShellDistDir?: string;
  singleFile?: string;
  brainDir?: string;
  ownsBrainDir?: boolean;
  terminalAuthAvailable?: boolean;
  devPageOrigin?: string;
  reimportMissingDatabase?: boolean;
  onInitialImportStart?: (brainId: string) => void;
  onImportProgress?: (progress: LocalImportProgress) => void;
  onRetireRequested?: () => void;
}

export interface BootedStartServer {
  httpServer: HttpServer;
  destroy: (reason?: ServerExitReason, detail?: ServerExitDetail) => Promise<void>;
  settleProjection: (budgetMs: number) => Promise<boolean>;
  lockDir: string;
  contentDir: string;
  port: number;
  ready: Promise<void>;
  opening?: Promise<void>;
  onImportAgain?: LocalFolderHost['onImportAgain'];
  upgradeNotices?: readonly (readonly string[])[];
  folderGone: () => boolean;
}

type FolderHostAgentThreads = NonNullable<LocalFolderHostOptions['agentThreads']>;
type FolderHostMachine = NonNullable<LocalFolderHostOptions['machine']>;

function agentHarnessOptions(): Pick<LocalFolderHostOptions, 'localOpCliArgs'> &
  Pick<
    FolderHostAgentThreads,
    'probeHarnessManagedMcpEntry' | 'probePiAcpBridge' | 'ensurePiAcpBridge'
  > {
  return {
    localOpCliArgs: [process.execPath, process.argv[1]],
    probeHarnessManagedMcpEntry: (editorId, agentCwd) =>
      probeOwnManagedEditorMcpEntry(editorId, agentCwd),
    probePiAcpBridge: (agentCwd) => probePiBridgeState(agentCwd),
    ensurePiAcpBridge: (agentCwd, approvedCanonicalCwd) =>
      ensurePiBridge(agentCwd, undefined, undefined, undefined, approvedCanonicalCwd),
  };
}

function cliAgentIntegrations(cwd: string): NonNullable<FolderHostMachine['agentIntegrations']> {
  const registryCtx = { cwd, home: homedir(), env: process.env };
  return {
    probe: createCliProbeResolver(registryCtx),
    execute: createCliStepExecutor(registryCtx),
    userSkillPresentAnywhere,
  };
}

async function bootStoreBackedStart(
  opts: BootStartServerOptions,
  context: {
    readonly contentDir: string;
    readonly idleThresholdMs: number | null;
    readonly log: PinoLogger;
    readonly ephemeral?: {
      readonly brainDir: string;
      readonly singleDocRelPath?: string;
      readonly file?: string;
      readonly ownsBrainDir?: boolean;
    };
    readonly onFolderGone: () => void;
  },
): Promise<BootedStartServer> {
  const { startLocalFolderHost } = await import(
    '@inkeep/openknowledge-node-sqlite-host/local-folder'
  );
  logCliPhase('folder-host-loaded');
  const { contentDir, idleThresholdMs, log } = context;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  let folderGone = false;
  let close = async (_reason?: ServerExitReason, _detail?: ServerExitDetail): Promise<void> =>
    undefined;
  const exitWhenIdle = withIdleShutdownProcessExit(() => close('idle-shutdown'), { log, exit });
  const harness = agentHarnessOptions();
  const ephemeral = context.ephemeral;
  let endForGoneFolder: (() => void) | undefined;
  const hostOptions: LocalFolderHostOptions = {
    startedByBackgroundProcess: opts.startedByBackgroundProcess,
    diagnosticsRecord: opts.diagnosticsRecord,
    ...(opts.skipAgedDiagnosticsCleanup ? { skipAgedDiagnosticsCleanup: true } : {}),
    contentDir,
    brainDir: ephemeral?.brainDir ?? opts.cwd,
    ...(ephemeral === undefined
      ? {}
      : {
          ephemeral: true as const,
          ...(ephemeral.singleDocRelPath === undefined
            ? {}
            : { singleDocRelPath: ephemeral.singleDocRelPath }),
        }),
    ...(process.env.OK_TEST_ENABLE_ROUTES === '1' ? { enableTestRoutes: true } : {}),
    initialName: opts.initialName,
    reimportMissingDatabase: opts.reimportMissingDatabase === true,
    ...(opts.onInitialImportStart ? { onInitialImportStart: opts.onInitialImportStart } : {}),
    ...(opts.onImportProgress ? { onImportProgress: opts.onImportProgress } : {}),
    ...(process.versions.electron ? { nativeBindingRoot: bundledSqliteNativeRoot() } : {}),
    host: opts.host,
    ...(opts.reactShellDistDir ? { reactShellDistDir: opts.reactShellDistDir } : {}),
    ...(opts.devPageOrigin === undefined ? {} : { devPageOrigin: opts.devPageOrigin }),
    ...(opts.onRetireRequested === undefined ? {} : { onRetireRequested: opts.onRetireRequested }),
    localOpCliArgs: harness.localOpCliArgs,
    ...(ephemeral === undefined
      ? {
          agentThreads: {
            probeHarnessManagedMcpEntry: harness.probeHarnessManagedMcpEntry,
            probePiAcpBridge: harness.probePiAcpBridge,
            ensurePiAcpBridge: harness.ensurePiAcpBridge,
            resolveIntegration: createCliProbeResolver({ cwd: opts.cwd, home: homedir() }),
            terminalAuthAvailable: opts.terminalAuthAvailable === true,
          },
        }
      : {}),
    machine: {
      agentIntegrations: cliAgentIntegrations(ephemeral?.brainDir ?? opts.cwd),
    },
    idleShutdownMs: idleThresholdMs,
    onIdle: () => {
      void exitWhenIdle();
    },
    onFolderGone: (gone) => {
      folderGone = true;
      context.onFolderGone();
      log.warn(
        { folder: gone.folder, reason: gone.reason, outcome: 'folder-gone' },
        gone.reason === 'missing'
          ? `The folder ${gone.folder} was moved, renamed or removed, so OpenKnowledge stopped serving it`
          : `The folder at ${gone.folder} is not the one OpenKnowledge opened, so OpenKnowledge stopped serving it`,
      );
      endForGoneFolder?.();
    },
  };
  const host =
    ephemeral === undefined
      ? await serveOnLastPort({
          recordPath: pathResolve(resolveLockDir(opts.cwd), LAST_PORT_FILE),
          port: opts.port,
          log,
          logContext: { folder: opts.cwd },
          serve: (port, anyPortIfUnavailable) =>
            startLocalFolderHost({ ...hostOptions, port, anyPortIfUnavailable }),
        })
      : await startLocalFolderHost(
          opts.port === undefined ? hostOptions : { ...hostOptions, port: opts.port },
        );
  close = async (reason, detail) => {
    if (ephemeral?.ownsBrainDir !== true) return host.close(reason, detail);
    try {
      await host.close(reason, detail);
    } finally {
      await reapSingleFileSessionDir(
        ephemeral.brainDir,
        ephemeral.file === undefined ? { log } : { file: ephemeral.file, log },
      );
    }
  };
  endForGoneFolder = () => {
    void close('folder-gone')
      .catch((err: unknown) =>
        log.error({ err }, 'The server did not close cleanly after its folder went'),
      )
      .finally(() => exit(BRAIN_SERVER_FOLDER_GONE_EXIT_CODE));
  };
  if (folderGone) endForGoneFolder();
  return {
    httpServer: host.httpServer,
    destroy: (reason, detail) => close(reason, detail),
    settleProjection: (budgetMs) => host.settleProjection(budgetMs),
    lockDir: host.lockDir,
    contentDir,
    port: host.port,
    ready: Promise.resolve(),
    ...(host.opening === undefined ? {} : { opening: host.opening }),
    onImportAgain: host.onImportAgain,
    upgradeNotices: formatLocalHostUpgradeNotices(upgradeFactsForThisOpen(host.localBrain.project)),
    folderGone: () => folderGone,
  };
}

export async function bootStartServer(opts: BootStartServerOptions): Promise<BootedStartServer> {
  const { cwd } = opts;
  const skipAutoInit = opts.skipAutoInit ?? false;
  const idleThresholdMs =
    opts.idleThresholdMs === undefined ? DEFAULT_IDLE_THRESHOLD_MS : opts.idleThresholdMs;

  const { existsSync } = await import('node:fs');
  const { basename, dirname, resolve } = await import('node:path');
  const {
    createEphemeralBrainDir,
    getLogger,
    resolveLockDir,
    seedEphemeralBrainDir,
    waitForServerLockDrain,
  } = await import('@inkeep/openknowledge-server');
  logCliPhase('server-modules-loaded');

  const log = opts.log ?? getLogger('start');

  const ephemeral = opts.singleFile !== undefined;
  const ephemeralFile = ephemeral
    ? prepareSingleFileOpen(opts.singleFile as string).canonicalFilePath
    : undefined;
  const ephemeralContentDir = ephemeralFile ? dirname(ephemeralFile) : undefined;
  const ephemeralDocRelPath = ephemeralFile ? basename(ephemeralFile) : undefined;

  let ephemeralBrainDir: string | undefined;
  let ownsEphemeralBrainDir = opts.ownsBrainDir === true;
  if (ephemeralContentDir !== undefined) {
    if (opts.brainDir !== undefined) {
      ephemeralBrainDir = opts.brainDir;
      if (!isReapableEphemeralBrainDir(ephemeralBrainDir)) {
        throw new EphemeralBrainDirNotThrowawayError(ephemeralBrainDir);
      }
      if (!existsSync(resolve(ephemeralBrainDir, OPENKNOWLEDGE_DIR, 'config.yml'))) {
        seedEphemeralBrainDir(ephemeralBrainDir, ephemeralContentDir);
      }
    } else {
      ephemeralBrainDir = createEphemeralBrainDir(ephemeralContentDir);
      ownsEphemeralBrainDir = true;
    }
  }
  let folderGone = false;
  const removeOwnedEphemeralDir = async (): Promise<void> => {
    if (!ownsEphemeralBrainDir || ephemeralBrainDir === undefined) return;
    await removeUnusedSessionDir(ephemeralBrainDir, { log });
  };

  if (!ephemeral) {
    moveRetiredConfigFolderAtOpen(pathResolve(cwd));
    if (!skipAutoInit) {
      if (isProjectRoot(cwd)) {
        refuseExistingBrainToStart(pathResolve(cwd));
      } else if (
        resolveDesktopProductName() !== 'cloud' &&
        !(opts.startedByBackgroundProcess && currentDesktopProduct().backgroundHost)
      ) {
        throw new OpenKnowledgeDirMissingError(cwd);
      } else {
        await setUpCloudFolder(cwd);
      }
    }
    logCliPhase('project-root-checked');

    const reclaimDisableEnv = process.env.OPENKNOWLEDGE_RECLAIM_DISABLE ?? null;

    const reclaimEventLogger = (event: { event: string; severity: 'info' | 'warn' }) => {
      if (event.severity === 'info') log.debug({ event }, '[start] reclaim sweep event');
      else log.warn({ event }, '[start] reclaim sweep reported a problem');
    };

    try {
      const repair =
        opts.repairMcpConfigsFn ?? (await import('./repair-mcp-configs.ts')).repairMcpConfigs;
      const sweep = repair({ brainDir: cwd, reclaimDisableEnv, logger: reclaimEventLogger });
      const unhealed = sweep.outcomes.filter(
        (o) =>
          o.outcome !== 'no-entry' &&
          o.outcome !== 'canonical' &&
          o.outcome !== 'repaired' &&
          o.outcome !== 'deferred' &&
          o.outcome !== 'foreign',
      );
      if (unhealed.length > 0) {
        log.warn({ unhealed }, '[start] reclaim sweep left entries it could not heal');
      }
    } catch (err) {
      log.warn({ err }, '[start] mcp-config repair sweep failed; continuing');
    }
    logCliPhase('mcp-configs-repaired');

    try {
      const repair =
        opts.repairLaunchJsonFn ?? (await import('./repair-launch-json.ts')).repairLaunchJson;
      repair({ brainDir: cwd, reclaimDisableEnv, logger: reclaimEventLogger });
    } catch (err) {
      log.warn({ err }, '[start] launch.json repair sweep failed; continuing');
    }
    logCliPhase('launch-configs-repaired');
  }

  const contentDir = ephemeralContentDir ?? cwd;

  try {
    {
      const drainLockDir = resolveLockDir(ephemeralBrainDir ?? cwd);
      const drainWaitStartedAt = Date.now();
      const drainOutcome = await waitForServerLockDrain(drainLockDir);
      if (drainOutcome !== 'no-drain') {
        log.info(
          {
            event: 'start-waited-for-draining-predecessor',
            outcome: drainOutcome,
            waitedMs: Date.now() - drainWaitStartedAt,
            drainLockDir,
          },
          drainOutcome === 'released'
            ? '[start] predecessor server finished draining — proceeding'
            : '[start] predecessor server still draining after wait — proceeding to collide',
        );
      }
    }
    logCliPhase('predecessor-drain-checked');

    return await bootStoreBackedStart(opts, {
      contentDir,
      idleThresholdMs,
      log,
      onFolderGone: () => {
        folderGone = true;
      },
      ...(ephemeral
        ? {
            ephemeral: {
              brainDir: ephemeralBrainDir ?? cwd,
              ownsBrainDir: ownsEphemeralBrainDir,
              ...(ephemeralDocRelPath === undefined
                ? {}
                : { singleDocRelPath: ephemeralDocRelPath }),
              ...(ephemeralFile === undefined ? {} : { file: ephemeralFile }),
            },
          }
        : {}),
    });
  } catch (err) {
    await removeOwnedEphemeralDir();
    if (folderGone) {
      const { BrainFolderGoneError } = await import('@inkeep/openknowledge-local-brain');
      if (!(err instanceof BrainFolderGoneError))
        log.error({ err }, 'The server did not start cleanly after its folder went');
      const exit = opts.exit ?? ((code: number) => process.exit(code));
      exit(BRAIN_SERVER_FOLDER_GONE_EXIT_CODE);
    }
    throw err;
  }
}

type StartMode = 'browser' | 'app';

interface StartCommandOptions {
  servedFolder?: string;
  initialName?: string;
  port?: string | number;
  openBrowser?: boolean;
  only?: OnlyModule;
  idleShutdown?: string;
  mode?: StartMode;
  reactShellDistDir?: string;
  singleFile?: string;
  brainDir?: string;
  ownsBrainDir?: boolean;
  terminalAuth?: boolean;
  devPageOrigin?: string;
  reimport?: boolean;
  okCloudHostChild?: string;
  importAttemptFile?: string;
}

function parseStartMode(value: string): StartMode {
  if (value === 'browser' || value === 'app') return value;
  throw new InvalidArgumentError("--mode must be 'browser' or 'app'");
}

export function parseDevPageOrigin(value: string): string {
  const url = URL.parse(value);
  if (
    url === null ||
    url.origin !== value ||
    url.protocol !== 'http:' ||
    (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') ||
    url.port === ''
  )
    throw new InvalidArgumentError(
      '--dev-page-origin must be a loopback http origin with a port, such as http://localhost:5173',
    );
  return value;
}

export function resolveStartConsoleLevel(env: {
  OK_CONSOLE_LEVEL?: string | undefined;
  LOG_LEVEL?: string | undefined;
}): string | null {
  if (env.OK_CONSOLE_LEVEL !== undefined || env.LOG_LEVEL !== undefined) return null;
  return 'warn';
}

export function formatShutdownNotice(signal: NodeJS.Signals): string[] {
  const lines = [
    'Stopping OpenKnowledge…',
    'Saving pending changes and releasing the server lock — this can take a few seconds.',
  ];
  if (signal === 'SIGINT') {
    lines.push('Press Ctrl+C again to force quit.');
  }
  return lines;
}

export async function runStartCommand(opts: StartCommandOptions): Promise<void> {
  logCliPhase('start-command');
  let shuttingDown = false;
  let shutdownOutputError: Error | undefined;
  if (opts.singleFile !== undefined) {
    process.stdout.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPIPE') return;
      if (shuttingDown) shutdownOutputError ??= error;
      else console.error(`Could not write to stdout: ${error.message}`);
    });
  }
  let stopForParent: (() => void) | undefined;
  if (opts.singleFile !== undefined && process.send !== undefined) {
    const requestParentStop = () => {
      if (stopForParent === undefined) process.exit(0);
      stopForParent();
    };
    process.on('message', (message) => {
      if (message === SINGLE_FILE_PARENT_STOP) requestParentStop();
    });
    process.once('disconnect', requestParentStop);
    if (process.connected === false) requestParentStop();
    process.channel?.unref();
  }
  const attemptFile = opts.importAttemptFile;
  const startConsoleLevel = resolveStartConsoleLevel(process.env);
  if (startConsoleLevel !== null) process.env.OK_CONSOLE_LEVEL = startConsoleLevel;

  const { renderBanner } = await import('../ui/banner.ts');
  const { accent, dim, error, warning } = await import('../ui/colors.ts');

  const cwd = opts.servedFolder ?? process.cwd();

  process.title = deriveServerProcessTitle(cwd);

  writeRetiredEnvVarWarnings(process.env, {
    write: (chunk) => process.stderr.write(`${warning(chunk.trimEnd())}\n`),
  });

  const host = DEFAULT_SERVER_HOST;
  const port = opts.port !== undefined ? Number(opts.port) : undefined;

  const shell = resolveStartShellDir({
    explicitDir: opts.reactShellDistDir,
    only: opts.only,
    findBundledDir: resolveBundledReactShellDir,
  });
  const reactShellDistDir = shell.dir;
  if (shell.missingBundle) {
    console.warn(
      'bundled web UI not found — serving /api, /v1 and /brain-mcp only. Reinstall @inkeep/openknowledge, or build packages/app in a source checkout.',
    );
  }

  let booted: BootedStartServer | undefined;
  let pendingStop:
    | {
        readonly kind: 'signal';
        readonly signal: NodeJS.Signals;
        readonly reason: ServerExitReason;
      }
    | { readonly kind: 'retire' }
    | undefined;
  const onSigint = () => {
    void shutdown('SIGINT');
  };
  const onSigterm = () => {
    void shutdown('SIGTERM');
  };
  const shutdown = async (signal: NodeJS.Signals, reason: ServerExitReason = 'external-signal') => {
    if (booted === undefined) {
      pendingStop ??= { kind: 'signal', signal, reason };
      return;
    }
    if (shuttingDown) return;
    shuttingDown = true;
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    const [headline, ...details] = formatShutdownNotice(signal);
    console.log(accent(`\n${headline}`));
    for (const line of details) {
      console.log(dim(`  ${line}`));
    }
    try {
      await booted.destroy(reason, { signal });
    } catch (err) {
      console.error(
        `${error('destroy() failed:')} ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
      );
      process.exitCode = 1;
    }
    if (shutdownOutputError !== undefined)
      console.error(`Could not write to stdout: ${shutdownOutputError.message}`);
    process.exit(process.exitCode ?? 0);
  };
  const requestRetire = () => {
    if (booted === undefined) {
      pendingStop ??= { kind: 'retire' };
      return;
    }
    void booted
      .settleProjection(RETIRE_HEAD_BATCH_BUDGET_MS)
      .then(() => shutdown('SIGTERM', 'retire'));
  };
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);
  const importProgress = createImportProgressPrinter(
    (text) => process.stdout.write(text),
    process.stdout.isTTY === true,
  );
  try {
    booted = await bootStartServer({
      startedByBackgroundProcess: opts.okCloudHostChild !== undefined,
      ...folderDiagnosticsAtStart(),
      initialName: opts.initialName,
      reimportMissingDatabase: opts.reimport === true,
      ...(attemptFile === undefined
        ? {}
        : {
            onInitialImportStart: (brainId: string) =>
              atomicWriteFileSync(attemptFile, brainId, { mode: 0o600 }),
          }),
      onImportProgress: importProgress.report,
      onRetireRequested: requestRetire,
      cwd,
      host,
      port,
      ...(reactShellDistDir ? { reactShellDistDir } : {}),
      idleThresholdMs: idleShutdownToMs(opts.idleShutdown ?? DEFAULT_LOOPBACK_IDLE_SHUTDOWN),
      ...(opts.singleFile ? { singleFile: opts.singleFile } : {}),
      ...(opts.brainDir ? { brainDir: opts.brainDir } : {}),
      ...(opts.ownsBrainDir === true ? { ownsBrainDir: true } : {}),
      ...(opts.terminalAuth === true ? { terminalAuthAvailable: true } : {}),
      ...(opts.devPageOrigin === undefined ? {} : { devPageOrigin: opts.devPageOrigin }),
    });
    importProgress.finish();
  } catch (err) {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
    importProgress.finish();
    if (pendingStop !== undefined) {
      const stop = pendingStop;
      pendingStop = undefined;
      process.exit(stop.kind === 'signal' ? (stop.signal === 'SIGINT' ? 130 : 143) : 0);
      return;
    }
    function refuseStart(message: string): never {
      if (process.stderr.isTTY !== true)
        process.stderr.write(formatStartErrorMarker({ kind: 'project-open-refused', message }));
      console.error(error(message));
      process.exit(1);
    }
    if (isBrainConvertedError(err)) {
      if (process.stderr.isTTY !== true) process.stderr.write(formatBrainConvertedMarker(err));
      for (const line of cloudMoveRefusalLines(err.conversion)) console.error(error(line));
      process.exit(START_BRAIN_CONVERTED_EXIT_CODE);
    }

    if (isBrainFolderCopyError(err) || isBrainOpenElsewhereError(err)) {
      if (process.stderr.isTTY !== true) {
        process.stderr.write(
          formatStartErrorMarker({
            kind: isBrainFolderCopyError(err) ? 'project-folder-copy' : 'project-open-elsewhere',
            message: err.message,
          }),
        );
      }
      const lines = isBrainFolderCopyError(err)
        ? formatBrainFolderCopy(err)
        : formatBrainOpenElsewhere(err);
      for (const line of lines) console.error(error(line));
      process.exit(1);
    }

    if (isBrainDatabaseMissingError(err)) {
      if (process.stderr.isTTY !== true) {
        process.stderr.write(
          formatStartErrorMarker({
            kind: 'project-database-missing',
            databasePath: err.databasePath,
          }),
        );
      }
      for (const line of formatBrainDatabaseMissing(err.databasePath)) console.error(error(line));
      process.exit(1);
    }

    if (isBrainOpenRefusedError(err)) {
      if (process.stderr.isTTY !== true) {
        process.stderr.write(
          formatStartErrorMarker({ kind: 'project-open-refused', message: err.message }),
        );
      }
      console.error(error(err.message));
      process.exit(1);
    }

    if (
      err instanceof OpenKnowledgeDirMissingError ||
      err instanceof HomeBrainRootError ||
      err instanceof FilesystemRootBrainError ||
      err instanceof CloudFolderRefusedError ||
      err instanceof UnsafeBrainFolderError ||
      isNewerBrainLocatorError(err)
    )
      refuseStart(err.message);

    if (err instanceof EphemeralBrainDirNotThrowawayError) {
      console.error(error(err.message));
      process.exit(1);
    }

    const serverModule = await import('@inkeep/openknowledge-server');
    if (
      err instanceof serverModule.SingleFileNotFoundError ||
      err instanceof serverModule.SingleFileNotAFileError ||
      err instanceof serverModule.SingleFileNotMarkdownError
    ) {
      console.error(error(err.message));
      process.exit(1);
    }

    if (
      err instanceof serverModule.MissingOpenKnowledgeConfigError ||
      err instanceof serverModule.LocalPrincipalUnreadableError ||
      err instanceof serverModule.LocalPrincipalNotReplacedError
    )
      refuseStart(err.message);

    if (process.env.OK_LOCK_KIND === 'mcp-spawned') {
      const { FolderLockedError } = await import('@inkeep/openknowledge-local-brain');
      if (err instanceof FolderLockedError || isServerLockCollision(err, serverModule, cwd)) {
        console.error(error(err instanceof Error ? err.message : String(err)));
        process.exit(START_OWNER_BUSY_EXIT_CODE);
      }
    }

    if (isServerLockCollision(err, serverModule, cwd)) {
      const lockDir = serverModule.resolveLockDir(cwd);
      const openingPid = openingOwnerPid(err, serverModule, cwd);
      if (openingPid !== undefined)
        console.log(
          dim(
            `OpenKnowledge is already opening this folder (pid ${openingPid}); waiting for it to be ready.`,
          ),
        );
      let reuse: ServerReuseInfo | null = null;
      let lockReadable = true;
      const polled: { lock: ReturnType<typeof serverModule.readServerLock> } = { lock: null };
      const waitStarted = Date.now();
      try {
        reuse = await resolveServerReuse({
          readServerLock: () => {
            polled.lock = serverModule.readServerLock(lockDir);
            return polled.lock;
          },
          now: Date.now,
          sleep: (ms) => wait(ms),
          timeoutMs: openingPid === undefined ? 3000 : OPENING_OWNER_WAIT_MS,
          pollIntervalMs: 50,
          ...(openingPid === undefined
            ? {}
            : { ownerOpening: () => serverModule.isProcessAlive(openingPid) }),
        });
      } catch (reuseErr) {
        lockReadable = false;
        process.stderr.write(
          `[start] spawn-or-reuse: lock poll failed (${reuseErr instanceof Error ? reuseErr.message : String(reuseErr)}) — falling back to the collision message\n`,
        );
      }
      if (reuse !== null) {
        const [headline, ...rest] = formatServerReuseNotice(reuse);
        console.log(accent(headline));
        for (const line of rest) {
          console.log(dim(line));
        }
        process.exit(0);
      }
      if (openingPid !== undefined && lockReadable) {
        if (!serverModule.isProcessAlive(openingPid))
          refuseStart(formatOpeningOwnerExited(openingPid));
        if (polled.lock?.draining === true)
          refuseStart(formatOpeningOwnerDraining(polled.lock.pid));
        if (Date.now() - waitStarted >= OPENING_OWNER_WAIT_MS)
          refuseStart(formatOpeningOwnerNotReady(openingPid));
      }
    }

    const tailored = tryDescribeLockCollision(err, cwd, serverModule);
    if (tailored !== null) {
      if (!(err instanceof serverModule.ServerLockCollisionError)) refuseStart(tailored);
      console.error(error(tailored));
      process.exit(1);
    }

    console.error(
      `${error('Failed to start:')} ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
    );
    process.exit(1);
  }

  if (pendingStop !== undefined) {
    const stop = pendingStop;
    pendingStop = undefined;
    if (stop.kind === 'retire') {
      requestRetire();
    } else {
      void shutdown(stop.signal, stop.reason);
    }
    return;
  }

  stopForParent = () => {
    void shutdown('SIGTERM', 'parent-exit');
  };

  const localUrl = `http://${host}:${booted.port}`;

  console.log(
    renderBanner({
      name: CLI_NAME,
      version: PACKAGE_VERSION,
      localUrl,
      nextSteps: ['Open the Editor URL in your browser to start editing.'],
    }),
  );
  for (const [headline, ...details] of booted.upgradeNotices ?? []) {
    console.warn(`\n${warning(headline ?? '')}`);
    for (const line of details) console.warn(dim(line));
  }
  const openReport: FirstOpenReport = {
    stopping: () => shuttingDown || booted.folderGone(),
    note: (line) => console.log(dim(line)),
    ready: (line) => console.log(accent(line)),
    failed: (line) => console.error(error(line)),
    fatal: (err) => {
      console.error(
        `${error('Failed to start:')} ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
      );
      process.exit(1);
    },
  };
  if (booted.opening !== undefined) void reportFirstOpen(booted.opening, openReport);
  booted.onImportAgain?.((event) => void reportImportAgain(event, importProgress, openReport));
  booted.ready
    .then(async () => {
      const openDecision = shouldOpenBrowser({
        openBrowser: opts.openBrowser !== false,
        isTTY: process.stdout.isTTY === true,
        ephemeral: opts.singleFile !== undefined,
        only: opts.only,
        servesUi: reactShellDistDir !== undefined,
      });
      if (openDecision) {
        const { openBrowser } = await import('../utils/open-browser.ts');
        openBrowser(localUrl);
      }
    })
    .catch((err) => {
      console.error(
        `  ${error('Server initialization failed:')} ${err instanceof Error ? err.message : String(err)}`,
      );
    });
}

const MCP_SERVER_IDLE_STOP = 'it stops on its own 30 minutes after its last client disconnects';

export function formatServerReuseNotice(info: ServerReuseInfo): string[] {
  const fresh = `for a fresh server, end it first. ${endProcessAdvice(info.pid)}`;
  const leaving =
    info.kind === 'mcp-spawned'
      ? `${MCP_SERVER_IDLE_STOP}. ${fresh.charAt(0).toUpperCase()}${fresh.slice(1)}`
      : fresh;
  const holder =
    info.kind === 'mcp-spawned'
      ? 'An MCP-spawned OpenKnowledge server is already running on this brain'
      : 'OpenKnowledge is already running on this brain';
  return [`${holder} (pid ${info.pid}).`, `  ${info.url}`, `Leaving it running — ${leaving}`];
}

export function isServerLockCollision(
  err: unknown,
  serverModule: typeof import('@inkeep/openknowledge-server'),
  cwd: string,
): boolean {
  const lockErr = serverModule.ServerLockCollisionError;
  if (lockErr !== undefined && err instanceof lockErr) return true;
  const authorityErr = serverModule.ServerAuthorityCollisionError;
  if (authorityErr === undefined || !(err instanceof authorityErr)) return false;
  try {
    return (
      err.existing.scope.kind === 'tree' && realpathSync.native(cwd) === err.existing.projectDir
    );
  } catch {
    return false;
  }
}

export const OPENING_OWNER_WAIT_MS = SPAWN_STARTUP_DEADLINE_MS * SPAWN_WAIT_EXTENSION_FACTOR;

export function openingOwnerPid(
  err: unknown,
  serverModule: typeof import('@inkeep/openknowledge-server'),
  cwd: string,
): number | undefined {
  const authorityErr = serverModule.ServerAuthorityCollisionError;
  if (authorityErr === undefined || !(err instanceof authorityErr) || !err.verifiedLease)
    return undefined;
  return isServerLockCollision(err, serverModule, cwd) ? err.existing.pid : undefined;
}

export function formatOpeningOwnerNotReady(pid: number): string {
  return `OpenKnowledge is still opening this folder (pid ${pid}) and was not ready within ${Math.round(OPENING_OWNER_WAIT_MS / 1000)} seconds. Run \`${currentCliCommandName()} start\` again once it is ready.`;
}

function formatOpeningOwnerExited(pid: number): string {
  return `The process that held this folder (pid ${pid}) exited before serving it. Run \`${currentCliCommandName()} start\` again.`;
}

function formatOpeningOwnerDraining(pid: number): string {
  return `The OpenKnowledge server that holds this folder (pid ${pid}) is shutting down. Run \`${currentCliCommandName()} start\` again once it has stopped.`;
}

export function tryDescribeLockCollision(
  err: unknown,
  cwd: string,
  serverModule: typeof import('@inkeep/openknowledge-server'),
  inspect: (lockDir: string) => LockState = (lockDir) => inspectLock(lockDir, 'server'),
): string | null {
  const authorityErr = serverModule.ServerAuthorityCollisionError;
  if (authorityErr !== undefined && err instanceof authorityErr) return err.message;
  const registryErr = serverModule.ServerAuthorityRegistryError;
  if (registryErr !== undefined && err instanceof registryErr) return err.message;
  const lockFileErr = serverModule.ProcessLockFileError;
  if (lockFileErr !== undefined && err instanceof lockFileErr) return err.message;
  const lockErr = serverModule.ServerLockCollisionError;
  if (lockErr === undefined || !(err instanceof lockErr)) return null;

  try {
    const lockDir = serverModule.resolveLockDir(cwd);
    const state = inspect(lockDir);
    if (
      state.status === 'foreign-host' ||
      state.status === 'unverified-owner' ||
      (state.status === 'corrupt' && state.foreignHost === true)
    ) {
      return describeLockOwnershipRefusal(state, process.platform, 'start');
    }
    const unconfirmed = unconfirmedLockHolder(state);
    if (unconfirmed !== undefined) {
      return `The server lock for this brain is held by running process ${unconfirmed.pid}, whose identity is unconfirmed. ${describeUnconfirmedHolder(unconfirmed)} ${describeUnconfirmedHolderLockRemoval(unconfirmed.lockPath)} Then start again.`;
    }
    const meta = state.status === 'alive' ? state.lock : serverModule.readServerLock(lockDir);
    if (meta === null) return 'OpenKnowledge server is already running on this brain.';
    if (meta.kind === 'mcp-spawned') {
      const holder = `An MCP-spawned server (pid ${meta.pid}) holds this lock; ${MCP_SERVER_IDLE_STOP}.`;
      return `${holder} To free it now, end it. ${endProcessAdvice(meta.pid)}`;
    }
    const holder = `OpenKnowledge server is already running on this brain (pid ${meta.pid}).`;
    return `${holder} To replace it, end it and start again. ${endProcessAdvice(meta.pid)}`;
  } catch {
    return null;
  }
}

export function startCommand(): Command {
  const cmd = new Command('start')
    .description('Start the OpenKnowledge server (UI + API + MCP + collab on one port)')
    .option('-p, --port <port>', 'Server port', undefined)
    .addOption(
      new Option('--served-folder <path>', 'The folder a managed brain server serves').hideHelp(),
    )
    .addOption(
      new Option('--initial-name <json>', 'Initial brain name as a JSON string')
        .argParser((value) => NameSchema.parse(JSON.parse(value)))
        .hideHelp(),
    )
    .option(
      '--no-open-browser',
      'Do not open the browser after start (interactive loopback starts open it by default)',
    )
    .option(
      '--only <module>',
      "Serve one module: 'server' (API + MCP only, no shell or browser)",
      parseOnlyModule,
    )
    .option(
      '--idle-shutdown <duration>',
      "Shut the server down after this long with no connected clients ('off', or a duration like 90s, 30m, 2h; default 30m)",
      parseIdleShutdownFlag,
    )
    .option('--mode <mode>', "Force dispatch mode: 'browser' or 'app'", parseStartMode)
    .option(
      '--serve-content-assets',
      'Serve content assets from this server (now the default; kept for compatibility)',
    )
    .option('--react-shell-dist-dir <path>', 'Serve React shell from <path>')
    .addOption(
      new Option(
        '--single-file <path>',
        'No-brain ephemeral single-file mode: scope the server to one markdown file (git + MCP off)',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--brain-dir <dir>',
        `Throwaway brain root for --single-file (where ephemeral ${OPENKNOWLEDGE_DIR}/ state lives)`,
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--owns-brain-dir',
        'Remove the --brain-dir folder when this single-file server stops',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--import-attempt-file <path>',
        'Publish the first import’s brain ID to its waiting background process',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--ok-cloud-host-child <pid>',
        'Marks a brain server the OpenKnowledge Cloud background host started',
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--terminal-auth',
        "Tell in-app agents that this server's client can run terminal sign-ins (the desktop app passes it when it has a terminal)",
      ).hideHelp(),
    )
    .addOption(
      new Option(
        '--dev-page-origin <origin>',
        "Admit a desktop development build's renderer origin (the desktop app passes it in development builds only)",
      )
        .argParser(parseDevPageOrigin)
        .hideHelp(),
    )
    .option(
      '--reimport',
      "Rebuild this folder's local database from its Markdown files when the database is missing from this computer",
    )
    .action(async (opts: StartCommandOptions) => {
      await adoptSystemCrashReporter();

      if (opts.only === 'server' && opts.reactShellDistDir !== undefined) {
        process.stderr.write(
          "error: option '--only server' cannot be combined with '--react-shell-dist-dir'\n",
        );
        process.exit(2);
      }

      if (opts.brainDir !== undefined && opts.singleFile === undefined) {
        process.stderr.write("error: option '--brain-dir' requires '--single-file'\n");
        process.exit(2);
      }

      if (opts.ownsBrainDir === true && opts.brainDir === undefined) {
        process.stderr.write("error: option '--owns-brain-dir' requires '--brain-dir'\n");
        process.exit(2);
      }

      if (opts.mode === 'app') {
        const ignored: string[] = [];
        if (opts.port !== undefined) ignored.push('--port');
        if (opts.only !== undefined) ignored.push('--only');
        if (opts.idleShutdown !== undefined) ignored.push('--idle-shutdown');
        if (opts.openBrowser === false) ignored.push('--no-open-browser');
        if (ignored.length > 0) {
          const logLevel = process.env.OPENKNOWLEDGE_LOG_LEVEL ?? 'info';
          if (logLevel === 'debug' || logLevel === 'trace') {
            console.error(`--mode=app: ignoring ${ignored.join(', ')}`);
          }
        }

        const decision = detectDesktop(createRealDetectDeps());

        if (decision.available) {
          launchDesktop({ spawn: nativeSpawn }, decision);
          return;
        }

        console.error(notFoundMessage(decision.reason));
        process.exit(1);
      }

      await runStartCommand(opts);
    });

  return addRetiredOption(
    addRetiredOption(cmd, 'project-dir', 'brain-dir'),
    'owns-project-dir',
    'owns-brain-dir',
  );
}
