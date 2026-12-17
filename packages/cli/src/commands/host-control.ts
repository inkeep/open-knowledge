import { AGENT_ASKS_USER } from '@inkeep/openknowledge-core/brain-discovery';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core/constants/product';
import {
  CLOUD_FOLDER_RECOVERY_LIFECYCLES,
  CLOUD_FOLDER_STUCK_REASONS,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { StartAtLoginChoice } from '@inkeep/openknowledge-core/local-api';
import {
  type BackgroundHostPaths,
  backgroundHostPaths,
  type ControlClient,
  createRecentProcessStartReader,
  desktopGatewayExpectation,
  type GatewayDiscovery,
  type GatewayIdentity,
  type GatewayOwnerFailure,
  MENU_COPY,
  ProcessLifetimeSchema,
  REPORTED_HOST_PROCESS_KINDS,
  type RegisteredProcess,
  type ReportedHostProcess,
  writeHostSafetyDiagnostic,
} from '@inkeep/openknowledge-core/server';
import type { ImportedLocalBrain } from '@inkeep/openknowledge-local-brain';
import {
  assessLockHolder,
  stopProcessCommand,
  verdictHoldsLock,
} from '@inkeep/openknowledge-server';
import { namesLocalBrain } from '@inkeep/openknowledge-server/brain-forwarding';
import { z } from 'zod';
import type { GatewayStart } from '../background-host/host/gateway-client.ts';
import { LOGIN_PROGRAM_WAIT_MS } from '../background-host/host/start-at-login.ts';
import {
  START_AT_LOGIN_REQUEST,
  type StartAtLoginReply,
  StartAtLoginReplySchema,
} from '../background-host/host/start-at-login-request.ts';
import type {
  RegisteredHold,
  RegisteredProcessDeps,
} from '../background-host/registry/end-registered.ts';
import { folderSyncRecordsProblem } from '../background-host/sync/folder-sync-records.ts';
import {
  FOLDER_SYNC_RUNNING_REQUEST,
  FolderSyncRunningReplySchema,
} from '../background-host/sync/folder-sync-running.ts';
import { ossBuildFor, ossHostOrigin } from '../brain/cli-install-kind.ts';
import { brainCliProduct, earlierBackgroundProcessAdvice } from '../brain/running-product.ts';
import type {
  FolderSyncBinding,
  FolderSyncControl,
  FolderSyncState,
  FolderSyncUnavailable,
} from './folder-sync.ts';
import { describeHolderStartReadFailure, readHolderProcessStart } from './holder-process-start.ts';
import type {
  BrainLeft,
  BrainStop,
  BrainStopped,
  HostControl,
  HostStopping,
  HostUnverified,
} from './host.ts';
import {
  type CloudPsRunning,
  menuViewSchema,
  reportedHoldsSchema,
  reportedIconSchema,
  reportedStartAtLoginSchema,
} from './ps.ts';
import type { NativeFailure } from './windows-process-start-reader.ts';

const statusReplySchema = z.object({
  version: z.string(),
  pid: z.number(),
  url: z.string(),
  host: z.string(),
  directUrls: z.enum(['enabled', 'disabled']),
  agents: z.number(),
  cloudReach: z.string().optional(),
  cloudOnly: z.array(z.string()).optional(),
});

const inventoryStatusSchema = statusReplySchema.extend({
  children: z.array(z.object({ alias: z.string(), url: z.string().optional() })).default([]),
  holds: reportedHoldsSchema,
  icon: reportedIconSchema.default(null),
  startAtLogin: reportedStartAtLoginSchema.default(null),
  lifetime: ProcessLifetimeSchema,
});

const hostProcessSchema = z.object({
  pid: z.number().int(),
  kind: z.enum(REPORTED_HOST_PROCESS_KINDS),
  project: z.string().optional(),
  startedAt: z.string(),
});

function portOf(url: string | undefined): string | null {
  if (url === undefined) return null;
  try {
    return new URL(url).port || null;
  } catch {
    return null;
  }
}

function unreadable(reply: string, error: z.ZodError): { readonly unreadable: string } {
  const issue = error.issues[0];
  const path = issue && issue.path.length > 0 ? ` at ${issue.path.join('.')}` : '';
  return { unreadable: `${reply}${path}: ${issue?.message ?? 'unexpected shape'}` };
}

export function brainInventory(
  statusReply: unknown,
  viewReply: unknown,
  processesReply: unknown,
): CloudPsRunning | { readonly unreadable: string } {
  const parsedStatus = inventoryStatusSchema.safeParse(statusReply);
  if (!parsedStatus.success) return unreadable('status', parsedStatus.error);
  const parsedView = menuViewSchema.safeParse(viewReply);
  if (!parsedView.success) return unreadable('menu-view', parsedView.error);
  const parsedProcesses = z.array(hostProcessSchema).safeParse(processesReply);
  if (!parsedProcesses.success) return unreadable('processes', parsedProcesses.error);
  const status = parsedStatus.data;
  const view = parsedView.data;
  const processes = parsedProcesses.data;
  const pids = new Map(
    processes
      .filter((entry) => entry.kind === 'project-server' && entry.project !== undefined)
      .map((entry) => [entry.project, entry.pid]),
  );
  return {
    version: status.version,
    pid: status.pid,
    url: status.url,
    directUrls: status.directUrls,
    startedAt: processes.find((entry) => entry.kind === 'gateway-host')?.startedAt ?? null,
    view,
    servers: status.children.map((child) => ({
      name: child.alias,
      pid: pids.get(child.alias) ?? null,
      port: portOf(child.url),
    })),
    holds: status.holds,
    icon: status.icon,
    startAtLogin: status.startAtLogin,
    lifetime: status.lifetime,
  };
}

interface SavedStopTarget {
  readonly projectId: string;
  readonly imported?: ImportedLocalBrain;
  readonly lockDir?: string;
  readonly unavailable?: string;
}

const stopBrainReplySchema = z.union([
  z.object({ kind: z.literal('stopped'), forced: z.boolean() }),
  z.object({ kind: z.literal('unknown'), running: z.array(z.string()) }),
  z.object({ kind: z.literal('refused'), message: z.string(), wait: z.literal('git').optional() }),
  z.object({ kind: z.literal('timeout') }),
  z.object({ kind: z.literal('failed'), message: z.string() }),
]);

const RECENT_HOLDER_START_MS = 1_000;

function gatewayLockReadings() {
  const failuresOfRead = new Map<number, readonly NativeFailure[]>();
  const readRecentStart = createRecentProcessStartReader({
    maxAgeMs: RECENT_HOLDER_START_MS,
    read: (pid) => {
      const failures: NativeFailure[] = [];
      failuresOfRead.set(pid, failures);
      return readHolderProcessStart(pid, {
        onNativeFailure: (failure) => {
          failures.push(failure);
        },
      });
    },
  });
  return () => {
    let unreadStartFailures: readonly NativeFailure[] | undefined;
    return {
      lock: {
        assess: (holder: GatewayDiscovery) => {
          const assessment = assessLockHolder(holder, { readProcessStart: readRecentStart });
          unreadStartFailures =
            assessment.verdict === 'unverified' && assessment.cause === 'process-start-unreadable'
              ? failuresOfRead.get(holder.pid)
              : undefined;
          return assessment;
        },
        holds: verdictHoldsLock,
      },
      unreadStart: (pid: number): string =>
        unreadStartFailures === undefined
          ? ''
          : `Could not read when process ${pid} started, so it cannot be confirmed as the background process that wrote its discovery record. ${describeHolderStartReadFailure({ platform: process.platform, pid, nativeFailures: unreadStartFailures, causeRecorded: false })}`,
    };
  };
}

const registryDeps = {
  warn: (message: string) => {
    process.stderr.write(`${brainCliProduct().cliCommandName}: ${message}\n`);
  },
};

type Hold = (entry: RegisteredProcess) => RegisteredHold | null;

const BACKGROUND_PROCESS_HOLD: RegisteredHold = {
  reason: 'it is a background process, so it is not offered for cleanup',
  endManually: false,
};

function reportingHosts(reported: readonly ReportedHostProcess[]): ReadonlySet<number> {
  return new Set(reported.flatMap((entry) => (entry.kind === 'gateway-host' ? [entry.pid] : [])));
}

function leftoverHold(supervised: Hold, brainHold: Hold): Hold {
  return (entry) =>
    entry.kind === 'gateway-host'
      ? BACKGROUND_PROCESS_HOLD
      : (supervised(entry) ?? brainHold(entry));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
const MENU_VIEW_ON_REQUEST = ['menu-view', { menuOpen: true }] as const;

function unverified(
  paths: BackgroundHostPaths,
  owner: {
    readonly pid: number;
    readonly cause: string;
    readonly category: GatewayOwnerFailure;
    readonly olderProtocol?: true;
  },
  unreadStart: string,
): HostUnverified {
  if (
    !writeHostSafetyDiagnostic(paths, {
      observer: 'cli',
      pid: owner.pid,
      state: 'unverified',
      phase: 'owner-verification',
      cause: owner.category,
    })
  )
    registryDeps.warn(`The background process diagnostic could not be saved to ${paths.logPath}.`);
  return {
    unverified:
      owner.olderProtocol === true
        ? `The ${brainCliProduct().productName} background process (pid ${owner.pid}) is older than this CLI, so this build cannot control it. ${earlierBackgroundProcessAdvice()}`
        : `An ${brainCliProduct().productName} background process (pid ${owner.pid}) is running but could not be verified, so this build cannot control it. ${owner.cause} ${unreadStart}Check it with \`${brainCliProduct().cliCommandName} ps --verbose\`. ${MENU_COPY.unverifiedDetail} Log: ${paths.logPath}. ${AGENT_ASKS_USER}`,
    pid: owner.pid,
    cause: owner.cause,
    ...(unreadStart === '' ? {} : { startRead: unreadStart.trim() }),
    ...(owner.olderProtocol === true ? { older: true as const } : {}),
  };
}

function stopping(pid: number, still = false): HostStopping {
  return {
    stopping: `The ${brainCliProduct().productName} background process (pid ${pid}) is ${still ? 'still ' : ''}stopping.`,
    pid,
  };
}

const STOPPING_LEFTOVERS_CAUSE = 'the background process is stopping';

const tooNewCause = () => `a newer version of ${brainCliProduct().productName} is running`;
const TOKEN_NOT_REPLACED = "Couldn't replace the token. Try again.";
const TOKEN_NOT_CONFIRMED =
  "Couldn't confirm the token was replaced, so the old one may no longer work. Run rotate-token again to get a token that works.";
const tokenNotRead = () =>
  `Couldn't read the new token. Run \`${brainCliProduct().cliCommandName} rotate-token\` again.`;

export const FOLDER_CALL_TIMEOUT_MS = 60_000;

export const START_AT_LOGIN_CALL_TIMEOUT_MS = 4 * LOGIN_PROGRAM_WAIT_MS;

const stuckFileSchema = z.object({
  automaticRecheck: z.unknown().optional(),
  relPath: z.string(),
  reason: z.enum(CLOUD_FOLDER_STUCK_REASONS).nullable().catch(null),
  detail: z.string().nullable(),
  owner: z.enum(['user', 'system']),
  recovery: z
    .object({
      lifecycle: z.enum(CLOUD_FOLDER_RECOVERY_LIFECYCLES),
      localCopy: z.enum(['present', 'absent']).optional().catch(undefined),
      unsentLocalChange: z.literal('deletion').optional().catch(undefined),
    })
    .optional(),
});

const folderStateSchema = z.object({
  automaticRecovery: z.unknown().optional(),
  phase: z.string(),
  pauseReason: z.string().nullable().optional(),
  syncStateBackup: z.string().optional(),
  pending: z.number(),
  stuck: z.array(z.unknown()),
});

export const folderListingSchema = z
  .array(z.object({ projectUrl: z.string(), folder: z.string(), state: z.unknown().optional() }))
  .nullable();

function readFolderState(state: unknown): FolderSyncState | undefined {
  if (state === undefined || state === null) return undefined;
  const parsed = folderStateSchema.safeParse(state);
  if (!parsed.success) return { readable: false };
  const stuck = parsed.data.stuck.flatMap((entry) => {
    const file = stuckFileSchema.safeParse(entry);
    if (!file.success) return [];
    const { automaticRecheck, ...row } = file.data;
    const rechecksAutomatically =
      automaticRecheck === 'background' ||
      (automaticRecheck === 'document-access' && parsed.data.automaticRecovery === 'supported');
    return [rechecksAutomatically ? { ...row, rechecksAutomatically } : row];
  });
  const recordsProblem = folderSyncRecordsProblem(parsed.data);
  return {
    readable: true,
    phase: parsed.data.phase,
    pending: parsed.data.pending,
    stuck,
    unreadableStuck: parsed.data.stuck.length - stuck.length,
    ...(recordsProblem === null ? {} : { recordsProblem }),
  };
}

export function readFolderListing(raw: unknown): FolderSyncBinding[] {
  return (folderListingSchema.parse(raw) ?? []).map(({ projectUrl: brainUrl, folder, state }) => {
    const syncState = readFolderState(state);
    return { projectUrl: brainUrl, folder, ...(syncState === undefined ? {} : { syncState }) };
  });
}

type GatewayLockReading = ReturnType<ReturnType<typeof gatewayLockReadings>>;

type ControlOwner =
  | { readonly kind: 'live'; readonly control: ControlClient; readonly pid: number }
  | { readonly kind: 'none' }
  | FolderSyncUnavailable;

export function controlTarget(home: string, version: string, env: NodeJS.ProcessEnv) {
  const product = brainCliProduct();
  const expectation =
    product === DESKTOP_PRODUCTS.oss
      ? desktopGatewayExpectation(ossBuildFor(process.argv[1] ?? ''), ossHostOrigin(env))
      : undefined;
  return {
    paths: backgroundHostPaths(product, home),
    options: { client: 'cli' as const, version, expectation },
  };
}

async function controlOwner(
  { paths, options }: ReturnType<typeof controlTarget>,
  startHost: (() => Promise<GatewayStart>) | undefined,
  reading: GatewayLockReading,
): Promise<ControlOwner> {
  const server = await import('@inkeep/openknowledge-core/server');
  const inspect = (expectation = options.expectation) =>
    server.inspectGatewayOwner(paths, {
      ...options,
      expectation,
      lock: reading.lock,
      reportReadFailure: expectation !== undefined,
    });
  let owner = await inspect();
  if (startHost !== undefined && (owner.kind === 'none' || owner.kind === 'stopping')) {
    const started = await startHost();
    if (started.kind !== 'live')
      return {
        unavailable:
          started.code === 'still-ending'
            ? 'stopping'
            : started.code === 'older'
              ? 'too-old'
              : started.code === 'too-new'
                ? 'too-new'
                : 'not-running',
        message: started.cause,
      };
    owner = await inspect(
      server.pinnedHostExpectation(options.expectation, started.gateway.owner?.service),
    );
  }
  if (owner.kind === 'read-failure') return { unavailable: 'unverified', message: owner.message };
  if (owner.kind === 'too-new')
    return {
      unavailable: 'too-new',
      message: `A newer ${brainCliProduct().productName} background process is running and cannot be controlled from this build. Update ${brainCliProduct().productName}, then try again.`,
    };
  if (owner.kind === 'unverified')
    return {
      unavailable: owner.olderProtocol === true ? 'too-old' : 'unverified',
      message: unverified(paths, owner, reading.unreadStart(owner.pid)).unverified,
    };
  if (owner.kind === 'stopping')
    return { unavailable: 'stopping', message: stopping(owner.pid).stopping };
  if (owner.kind === 'none') return { kind: 'none' };
  return { kind: 'live', control: owner.control, pid: owner.discovery.pid };
}

type HostUnavailable = FolderSyncUnavailable;

type OwnerRequests = <T>(
  use: (request: (kind: string, params: Record<string, unknown>) => Promise<unknown>) => Promise<T>,
  options?: { readonly timeoutMs?: number; readonly whenNone?: T },
) => Promise<T | HostUnavailable>;

function startingOwner(
  target: ReturnType<typeof controlTarget>,
  startHost: () => Promise<GatewayStart>,
  notRunningMessage: string,
): OwnerRequests {
  const nextLockReading = gatewayLockReadings();
  const notRunning = (): FolderSyncUnavailable => ({
    unavailable: 'not-running',
    message: notRunningMessage,
  });
  const withOwner = async <T>(
    use: (
      request: (kind: string, params: Record<string, unknown>) => Promise<unknown>,
    ) => Promise<T>,
    options: { readonly timeoutMs?: number; readonly whenNone?: T } = {},
    ending = false,
  ): Promise<T | FolderSyncUnavailable> => {
    const owner = await controlOwner(
      target,
      options.whenNone === undefined ? startHost : undefined,
      nextLockReading(),
    );
    if ('unavailable' in owner) return owner;
    if (owner.kind === 'none') return options.whenNone ?? notRunning();
    const { control } = owner;
    const timeoutMs = options.timeoutMs ?? FOLDER_CALL_TIMEOUT_MS;
    const server = await import('@inkeep/openknowledge-core/server');
    try {
      return await use((kind, params) => control.request(kind, params, { timeoutMs }));
    } catch (error) {
      if (!(error instanceof server.ControlError) || error.code !== 'ending') throw error;
    } finally {
      control.close();
    }
    return ending
      ? { unavailable: 'stopping', message: stopping(owner.pid).stopping }
      : withOwner(use, options, true);
  };
  return withOwner;
}

export async function loadFolderSyncControl(
  home: string,
  version: string,
  startHost: () => Promise<GatewayStart>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<FolderSyncControl> {
  const withOwner = startingOwner(
    controlTarget(home, version, env),
    startHost,
    `The ${brainCliProduct().productName} background process is not running, so no folder syncs right now.`,
  );
  return {
    running: () =>
      withOwner(
        async (request) =>
          FolderSyncRunningReplySchema.parse(await request(FOLDER_SYNC_RUNNING_REQUEST, {}))
            .running,
        { whenNone: false },
      ),
    folders: () =>
      withOwner(async (request) => readFolderListing(await request('folder-states', {}))),
    call: (method, args, options) =>
      withOwner(
        async (request) => {
          const answer = (await request('folder', { method, args: [...args] })) as {
            value?: unknown;
          } | null;
          return { value: answer?.value ?? null };
        },
        options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs },
      ),
  };
}

export type StartAtLoginAnswer =
  | StartAtLoginReply
  | { readonly kind: 'not-offered'; readonly message: string }
  | FolderSyncUnavailable;

export async function loadStartAtLoginControl(
  home: string,
  version: string,
  startHost: () => Promise<GatewayStart>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<(chosen: StartAtLoginChoice | undefined) => Promise<StartAtLoginAnswer>> {
  const withOwner = startingOwner(
    controlTarget(home, version, env),
    startHost,
    `${brainCliProduct().productName} is not running, so Start at login could not be read or changed.`,
  );
  const server = await import('@inkeep/openknowledge-core/server');
  return (chosen) =>
    withOwner(
      async (request): Promise<StartAtLoginAnswer> => {
        try {
          return StartAtLoginReplySchema.parse(
            await request(START_AT_LOGIN_REQUEST, chosen === undefined ? {} : { chosen }),
          );
        } catch (error) {
          if (error instanceof server.ControlError && error.code === 'unsupported')
            return {
              kind: 'not-offered',
              message: `Start at login is not available in this install of ${brainCliProduct().productName}: it cannot register itself to start at login.`,
            };
          throw error;
        }
      },
      { timeoutMs: START_AT_LOGIN_CALL_TIMEOUT_MS },
    );
}

export function folderSyncHostConnector(
  home: string,
  version: string,
  startHost: () => Promise<GatewayStart>,
  env: NodeJS.ProcessEnv = process.env,
) {
  const target = controlTarget(home, version, env);
  return async (start: boolean): Promise<ControlClient | FolderSyncUnavailable> => {
    const owner = await controlOwner(
      target,
      start ? startHost : undefined,
      gatewayLockReadings()(),
    );
    if ('unavailable' in owner) return owner;
    if (owner.kind === 'none')
      return {
        unavailable: 'not-running',
        message: `The ${brainCliProduct().productName} background process is not running.`,
      };
    return owner.control;
  };
}

type RegisteredSweep = Awaited<
  ReturnType<
    typeof import('../background-host/registry/end-registered.ts')['endRegisteredProcesses']
  >
>;

function brainOutcomes(swept: RegisteredSweep): {
  readonly readIssues?: readonly string[];
  readonly stopped: BrainStopped[];
  readonly left: BrainLeft[];
} {
  return {
    readIssues: swept.readIssues,
    stopped: swept.ended.map((entry) => ({
      brain: entry.project ?? `pid ${entry.pid}`,
      forced: swept.signalled.includes(entry),
    })),
    left: swept.left.map(({ entry, reason, endManually, wait }) => ({
      brain: entry.project ?? null,
      pid: entry.pid,
      reason,
      endManually,
      ...(wait === undefined ? {} : { wait }),
    })),
  };
}

export async function loadHostControl(
  home: string,
  version: string,
  startHost: () => Promise<GatewayStart>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<HostControl> {
  const server = await import('@inkeep/openknowledge-core/server');
  const { paths, options } = controlTarget(home, version, env);
  const nextLockReading = gatewayLockReadings();
  const withOwner = async <T, ReadFailure = never>(
    use: (
      control: ControlClient,
      discovery: GatewayDiscovery,
      identity: GatewayIdentity | undefined,
    ) => Promise<T>,
    readsWhileEnding = false,
    onReadFailure?: (message: string) => ReadFailure,
  ): Promise<T | ReadFailure | 'not-running' | 'too-new' | HostUnverified | HostStopping> => {
    const reading = nextLockReading();
    const inspect = (readWhileDraining: boolean) =>
      server.inspectGatewayOwner(paths, {
        ...options,
        lock: reading.lock,
        readWhileDraining,
        reportReadFailure: onReadFailure !== undefined,
      });
    let owner = await inspect(false);
    if (owner.kind === 'read-failure')
      return onReadFailure ? onReadFailure(owner.message) : 'not-running';
    if (owner.kind === 'too-new') return 'too-new';
    if (owner.kind === 'unverified')
      return unverified(paths, owner, reading.unreadStart(owner.pid));
    if (owner.kind === 'none') return 'not-running';
    const draining = owner.kind === 'stopping';
    if (owner.kind === 'stopping') {
      if (!readsWhileEnding) return stopping(owner.pid);
      const reading = await inspect(true);
      if (reading.kind !== 'owner') return stopping(owner.pid);
      owner = reading;
    }
    try {
      return await use(owner.control, owner.discovery, owner.identity);
    } catch (error) {
      if (error instanceof server.ControlError && error.code === 'ending')
        return stopping(owner.discovery.pid);
      if (draining && error instanceof server.ControlError) {
        const again = await inspect(true);
        if (again.kind !== 'owner') return stopping(owner.discovery.pid);
        again.control.close();
      }
      throw error;
    } finally {
      owner.control.close();
    }
  };
  const requests = <ReadFailure = never>(
    kinds: readonly (string | readonly [string, Record<string, unknown>])[],
    timeoutMs?: number,
    readsWhileEnding = false,
    onReadFailure?: (message: string) => ReadFailure,
  ) =>
    withOwner(
      async (control) => {
        const results: unknown[] = [];
        for (const kind of kinds)
          results.push(
            typeof kind === 'string'
              ? await control.request(kind, {}, { timeoutMs })
              : await control.request(kind[0], kind[1], { timeoutMs }),
          );
        return results;
      },
      readsWhileEnding,
      onReadFailure,
    );
  const processes = (timeoutMs?: number, readsWhileEnding = false) =>
    withOwner(
      async (control): Promise<ReportedHostProcess[]> =>
        z.array(hostProcessSchema).parse(await control.request('processes', {}, { timeoutMs })),
      readsWhileEnding,
    );
  const sweepRegisteredServers = async (
    select: (entry: RegisteredProcess) => boolean,
    reported: readonly ReportedHostProcess[],
    deps: RegisteredProcessDeps = registryDeps,
  ) => {
    const { endRegisteredProcesses } = await import(
      '../background-host/registry/end-registered.ts'
    );
    const liveHosts = reportingHosts(reported);
    return brainOutcomes(
      await endRegisteredProcesses(
        paths,
        deps,
        new Set([process.pid, ...reported.map((entry) => entry.pid)]),
        undefined,
        (entry) =>
          entry.kind === 'project-server' && !liveHosts.has(entry.hostPid) && select(entry),
      ),
    );
  };
  const killCommandFor = (left: readonly BrainLeft[]): string | null => {
    const pids = left.flatMap((entry) =>
      entry.endManually && entry.pid !== null ? [entry.pid] : [],
    );
    return pids.length > 0 ? stopProcessCommand(pids) : null;
  };
  const catalogStateRoot = () => server.sandboxedTestStateRoot(process.env) ?? paths.stateRoot;
  const resolveStopTarget = async (
    name: string,
  ): Promise<SavedStopTarget | 'by-name' | 'unknown'> => {
    const slash = name.indexOf('/');
    if (slash !== -1 && !namesLocalBrain(name)) return 'unknown';
    const alias = name.slice(slash + 1);
    const stateRoot = catalogStateRoot();
    const catalog = await import('@inkeep/openknowledge-local-brain');
    const id = catalog.aliasClaimOwner(
      catalog.localBrainsRoot(stateRoot),
      alias,
      'require-readable',
    );
    if (id === undefined) return slash === -1 ? 'by-name' : 'unknown';
    const entry = catalog.localBrainEntry(id, { stateRoot });
    if (entry?.kind === 'imported')
      return entry.lockDir === undefined
        ? { projectId: id, imported: entry }
        : {
            projectId: id,
            imported: entry,
            lockDir: (await import('../background-host/children/supervisor.ts')).canonicalLockDir(
              entry.lockDir,
            ),
          };
    return entry?.kind === 'unavailable'
      ? { projectId: id, unavailable: entry.message }
      : { projectId: id };
  };
  const requestStop = (control: ControlClient, name: string, saved?: SavedStopTarget) => {
    const limits = { timeoutMs: server.BRAIN_STOP_WAIT_MS };
    if (saved)
      return control.request(
        'stop-brain-by-id',
        {
          brainId: saved.projectId,
          ...(saved.lockDir === undefined ? {} : { lockDir: saved.lockDir }),
        },
        limits,
      );
    return control.request('stop-project', { name }, limits);
  };
  const stopThroughHost = async (
    names: readonly string[],
    saved?: SavedStopTarget,
  ): Promise<{ readonly name: string; readonly outcome: BrainStop }[]> => {
    const answered: { readonly name: string; readonly outcome: BrainStop }[] = [];
    let cause: string | undefined;
    const sent = await withOwner(async (control, discovery) => {
      for (const name of names) {
        try {
          const operation = saved ? 'stop-brain-by-id' : 'stop-project';
          const reply = stopBrainReplySchema.safeParse(await requestStop(control, name, saved));
          answered.push({
            name,
            outcome: reply.success
              ? reply.data
              : { kind: 'failed', message: unreadable(operation, reply.error).unreadable },
          });
        } catch (error) {
          if (!(error instanceof server.ControlError)) cause = errorText(error);
          else if (error.code === 'ending') cause = stopping(discovery.pid).stopping;
          else cause = errorText(error);
          answered.push({ name, outcome: { kind: 'failed', message: cause } });
          break;
        }
      }
      return 'sent' as const;
    });
    if (sent !== 'sent') return names.map((name) => ({ name, outcome: notAnswered(sent) }));
    return [
      ...answered,
      ...names.slice(answered.length).map((name) => ({
        name,
        outcome: { kind: 'failed', message: `it was not asked to stop: ${cause}` } as const,
      })),
    ];
  };
  const notAnswered = (
    sent: 'not-running' | 'too-new' | HostUnverified | HostStopping,
  ): BrainStop => ({
    kind: 'failed',
    message:
      sent === 'not-running'
        ? 'it was no longer running when asked'
        : sent === 'too-new'
          ? tooNewCause()
          : 'unverified' in sent
            ? sent.unverified
            : sent.stopping,
  });
  return {
    async stopBrain(name: string) {
      let reported: Awaited<ReturnType<typeof processes>>;
      try {
        reported = await processes(server.BRAIN_STOP_WAIT_MS);
      } catch (error) {
        return { kind: 'failed', message: errorText(error) };
      }
      if (reported === 'too-new') return reported;
      if (typeof reported === 'object' && !Array.isArray(reported)) return reported;
      const running = Array.isArray(reported)
        ? reported.flatMap((entry) =>
            entry.kind === 'project-server' && entry.project !== undefined ? [entry] : [],
          )
        : [];
      const againAfterGit = ` Run \`${brainCliProduct().cliCommandName} stop ${name}\` again after the git operation finishes.`;
      let target: Awaited<ReturnType<typeof resolveStopTarget>>;
      try {
        target = await resolveStopTarget(name);
      } catch (error) {
        return { kind: 'failed', message: errorText(error) };
      }
      const saved = typeof target === 'string' ? undefined : target;
      if (
        Array.isArray(reported) &&
        (saved || (target === 'by-name' && running.some((entry) => entry.project === name)))
      ) {
        let through: Awaited<ReturnType<typeof stopThroughHost>>;
        try {
          through = await stopThroughHost([name], saved);
        } catch (error) {
          return { kind: 'failed', message: errorText(error) };
        }
        const outcome = through[0]?.outcome ?? { kind: 'timeout' };
        if (outcome.kind === 'refused' && outcome.wait === 'git')
          return { ...outcome, message: outcome.message + againAfterGit };
        if (!saved || outcome.kind !== 'unknown') return outcome;
      }
      const savedLockDir = typeof target === 'string' ? undefined : target.lockDir;
      const swept = await sweepRegisteredServers(
        (entry) =>
          typeof target === 'string'
            ? target === 'by-name' && entry.project === name
            : savedLockDir !== undefined &&
              entry.lockDir === savedLockDir &&
              entry.projectRoot === target.imported?.projectRoot,
        Array.isArray(reported) ? reported : [],
      );
      const stopped = swept.stopped[0];
      if (stopped !== undefined) return { kind: 'stopped', forced: stopped.forced };
      const left = swept.left[0];
      if (left !== undefined) {
        const kill = killCommandFor([left]);
        const next =
          kill !== null
            ? ` Check it, then run: \`${kill}\`.`
            : left.wait === 'git'
              ? againAfterGit
              : '';
        return {
          kind: 'refused',
          message: `${left.reason.charAt(0).toUpperCase()}${left.reason.slice(1)}.${next}`,
          ...(left.wait === 'git' ? { wait: 'git' as const } : {}),
        };
      }
      if (typeof target !== 'string' && target.unavailable !== undefined)
        return { kind: 'failed', message: target.unavailable };
      const { liveRegisteredProcesses } = await import(
        '../background-host/registry/end-registered.ts'
      );
      const live = liveRegisteredProcesses(paths, registryDeps);
      const others = [...live.verified, ...live.unverified].filter(
        (entry) => entry.kind === 'project-server' && entry.project !== undefined,
      );
      const lockDirs = new Map(
        others.flatMap((entry) =>
          entry.lockDir === undefined ? [] : [[entry.pid, entry.lockDir]],
        ),
      );
      const { canonicalLockDir } = await import('../background-host/children/supervisor.ts');
      const catalog = await import('@inkeep/openknowledge-local-brain');
      const savedNames = new Map(
        catalog
          .discoverLocalBrains({ stateRoot: catalogStateRoot() })
          .flatMap((entry) =>
            entry.kind === 'imported' && entry.lockDir !== undefined
              ? [[canonicalLockDir(entry.lockDir), entry.alias]]
              : [],
          ),
      );
      const stopName = (entry: { readonly pid: number; readonly project?: string }) => {
        const lockDir = lockDirs.get(entry.pid);
        return (
          (lockDir === undefined ? undefined : savedNames.get(canonicalLockDir(lockDir))) ??
          entry.project ??
          []
        );
      };
      return {
        kind: 'unknown',
        running: [...new Set([...running.flatMap(stopName), ...others.flatMap(stopName)])],
      };
    },
    async stopAll() {
      let reported: Awaited<ReturnType<typeof processes>>;
      try {
        reported = await processes(server.BRAIN_STOP_WAIT_MS);
      } catch (error) {
        return { failed: errorText(error) };
      }
      if (reported === 'too-new') return reported;
      if (typeof reported === 'object' && !Array.isArray(reported)) return reported;
      const own = Array.isArray(reported) ? reported : [];
      const names = own.flatMap((entry) =>
        entry.kind === 'project-server' && entry.project !== undefined ? [entry.project] : [],
      );
      const stopped: BrainStopped[] = [];
      const left: BrainLeft[] = [];
      if (names.length > 0) {
        let through: Awaited<ReturnType<typeof stopThroughHost>>;
        try {
          through = await stopThroughHost(names);
        } catch (error) {
          through = names.map((name) => ({
            name,
            outcome: { kind: 'failed', message: errorText(error) },
          }));
        }
        for (const { name, outcome } of through) {
          const pid = own.find((entry) => entry.project === name)?.pid ?? null;
          switch (outcome.kind) {
            case 'stopped':
              stopped.push({ brain: name, forced: outcome.forced });
              break;
            case 'refused':
              left.push({
                brain: name,
                pid,
                reason: outcome.message,
                endManually: false,
                ...(outcome.wait === undefined ? {} : { wait: outcome.wait }),
              });
              break;
            case 'failed':
              left.push({ brain: name, pid, reason: outcome.message, endManually: false });
              break;
            case 'timeout':
              left.push({
                brain: name,
                pid,
                reason: 'it did not stop in time',
                endManually: false,
              });
              break;
            case 'unknown':
              left.push({
                brain: name,
                pid,
                reason: 'it was not found running when asked to stop',
                endManually: false,
              });
              break;
            default:
              outcome satisfies never;
          }
        }
      }
      const swept = await sweepRegisteredServers(() => true, own, {
        ...registryDeps,
        echoReadIssues: false,
      });
      stopped.push(...swept.stopped);
      left.push(...swept.left);
      return { stopped, left, killCommand: killCommandFor(left), readIssues: swept.readIssues };
    },
    async inventory() {
      const replies = await requests(
        ['status', MENU_VIEW_ON_REQUEST, 'processes'],
        undefined,
        true,
        (message) => ({ discoveryProblem: message }),
      );
      if (!Array.isArray(replies)) return replies;
      return brainInventory(replies[0], replies[1], replies[2]);
    },
    async ps() {
      const reported = await processes(undefined, true);
      if (reported === 'too-new') return reported;
      const [ps, { readProcessTable }] = await Promise.all([
        import('./host-ps.ts'),
        import('@inkeep/openknowledge-server'),
      ]);
      const { liveRegisteredProcesses, brainHold, supervisedHold } = await import(
        '../background-host/registry/end-registered.ts'
      );
      const live = liveRegisteredProcesses(paths, registryDeps, new Set([process.pid]));
      const host = Array.isArray(reported)
        ? reported
        : reported === 'not-running'
          ? ('none' as const)
          : 'stopping' in reported
            ? { stopping: reported.pid }
            : { unverified: reported.pid };
      const classified = ps.classifyCloudProcesses({
        table: await readProcessTable().catch(() => null),
        self: { pid: process.pid, uid: process.getuid?.() },
        host,
        registered: live.verified,
        unverified: live.unverified,
        readIssues: live.readIssues,
        hold: leftoverHold(
          supervisedHold(live, reportingHosts(Array.isArray(reported) ? reported : [])),
          brainHold,
        ),
      });
      const text = ps.renderCloudProcesses(classified);
      if (Array.isArray(reported) || reported === 'not-running')
        return { json: classified.list, leftovers: classified.leftovers, text };
      if ('stopping' in reported)
        return {
          json: { stopping: { pid: reported.pid }, ...classified.list },
          leftovers: classified.leftovers,
          text,
        };
      return {
        json: {
          unverified: {
            pid: reported.pid,
            cause: reported.cause,
            ...(reported.startRead === undefined ? {} : { startRead: reported.startRead }),
            ...(reported.older === true ? { older: true } : {}),
          },
          ...classified.list,
        },
        leftovers: classified.leftovers,
        text: `${reported.unverified}\n${text}`,
      };
    },
    async leftovers() {
      let reported: Awaited<ReturnType<typeof processes>>;
      try {
        reported = await processes(undefined, true);
      } catch (error) {
        return { undetermined: errorText(error) };
      }
      if (reported === 'too-new')
        return {
          undetermined:
            'the background process is newer than this CLI, so this CLI cannot list what it runs',
        };
      if (reported !== 'not-running' && !Array.isArray(reported))
        return { undetermined: 'stopping' in reported ? STOPPING_LEFTOVERS_CAUSE : reported.cause };
      const listed = reported === 'not-running' ? [] : reported;
      const known = new Set([process.pid, ...listed.map((entry) => entry.pid)]);
      const [
        { liveRegisteredProcesses, brainHold, supervisedHold },
        { leftoverEntry, leftoversText },
      ] = await Promise.all([
        import('../background-host/registry/end-registered.ts'),
        import('./host-ps.ts'),
      ]);
      const live = liveRegisteredProcesses(paths, registryDeps, known);
      const hold = leftoverHold(supervisedHold(live, reportingHosts(listed)), brainHold);
      const found = [
        ...live.verified.map((entry) => leftoverEntry(entry, false, hold(entry))),
        ...live.unverified.map((entry) => leftoverEntry(entry, true, hold(entry))),
      ];
      return {
        found,
        text: leftoversText(found),
        ...(live.readIssues && { readIssues: live.readIssues }),
      };
    },
    async rotateToken() {
      const rotate = () =>
        withOwner(async (control, _discovery, identity) => {
          await control.request('rotate-token', {});
          const token = server.readGatewayToken(paths.tokenPath);
          return token === null
            ? { failed: tokenNotRead() }
            : { token: server.gatewayBearer(token, identity) };
        }).catch((error: unknown) => ({
          failed: `${TOKEN_NOT_CONFIRMED} ${errorText(error)}`,
        }));
      let sent = await rotate();
      if (sent === 'not-running') {
        const started = await startHost();
        if (started.kind !== 'live') return { failed: started.cause };
        sent = await rotate();
      }
      return sent === 'not-running' ? { failed: TOKEN_NOT_REPLACED } : sent;
    },
  };
}
