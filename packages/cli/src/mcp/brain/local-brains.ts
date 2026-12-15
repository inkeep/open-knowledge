import { spawn as nativeSpawn, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import {
  CLI_NAME,
  DEFAULT_SERVER_HOST,
  displayNameFromClientName,
  findStartErrorMarker,
  START_ERROR_MARKER,
  sliceLastSpawnAttempt,
} from '@inkeep/openknowledge-core';
import {
  agentConnectionType,
  CONNECTION_TYPE_HEADER,
} from '@inkeep/openknowledge-core/client-version';
import { startKeepalive } from '@inkeep/openknowledge-core/keepalive';
import {
  BRAIN_ID_HEADER,
  BRAIN_MISMATCH_PROBLEM_TYPE,
  BRAIN_MISMATCH_STATUS,
  type ErrorName,
} from '@inkeep/openknowledge-core/public-api';
import type { ImportedLocalBrain, LocalBrainEntry } from '@inkeep/openknowledge-local-brain';
import {
  isProcessAlive,
  LOCAL_BRAIN_SCOPE,
  lockBaseUrl,
  readServerLock,
} from '@inkeep/openknowledge-server';
import { namesLocalBrain, withoutSelectors } from '@inkeep/openknowledge-server/brain-forwarding';
import type {
  FederatedBrain,
  FederatedBrains,
  ForwardedToolCall,
} from '@inkeep/openknowledge-server/brain-mcp';
import {
  BRAIN_MCP_CONTRACT,
  BRAIN_MCP_CONTRACT_HEADER,
  BRAIN_MCP_ID_HEADER,
  BRAIN_MCP_PATH,
  EARLIER_BRAIN_MCP_HEADER,
  loadFederatedTools,
  sentBrainConnectionId,
} from '@inkeep/openknowledge-server/brain-mcp';
import { forwardedTypeHeaders } from '../../brain/identity.ts';
import { BRAIN_KEEPALIVE_TTL_MS } from '../../constants.ts';
import { parseSpawnTimeoutEnv } from '../shared/server-url.ts';
import {
  BRAIN_CONVERTED_ERROR_NAME,
  BRAIN_STILL_IMPORTING_ERROR_NAME,
  CHILD_START_ERROR_NAME,
  HOST_NOT_READY_ERROR_NAME,
  LOCAL_BRAIN_START_REFUSED_ERROR_NAME,
  LOCAL_BRAIN_START_TIMED_OUT_ERROR_NAME,
} from './brain-error-names.ts';
import { resolveFolderServerUrl } from './folder-server-url.ts';
import { LocalBrainStartRefusedError } from './start-refused-error.ts';
import { LocalBrainStartTimedOutError } from './start-timed-out-error.ts';

type CallToolResult = Awaited<ReturnType<FederatedBrains['call']>>;

const DISCOVERY_REUSE_MS = 1000;
const SPAWN_STDERR_TAIL_UNITS = 8192;

function readFolderStartDiagnostic(path: string): string {
  if (!existsSync(path)) return '';
  const diagnostic = sliceLastSpawnAttempt(readFileSync(path, 'utf8'))
    .split('\n')
    .filter((line) => !line.startsWith(START_ERROR_MARKER) || findStartErrorMarker(line) === null)
    .join('\n')
    .trim();
  return diagnostic.length > SPAWN_STDERR_TAIL_UNITS
    ? `…${diagnostic.slice(-SPAWN_STDERR_TAIL_UNITS)}`
    : diagnostic;
}

export type HostReadiness = 'ready' | 'outdated' | 'other-project' | 'unreachable';

export function hostAnswer(response: Response): { contract: string | null; id: string | null } {
  return {
    contract:
      response.headers.get(BRAIN_MCP_CONTRACT_HEADER) ??
      response.headers.get(EARLIER_BRAIN_MCP_HEADER.contract),
    id:
      response.headers.get(BRAIN_MCP_ID_HEADER) ??
      response.headers.get(EARLIER_BRAIN_MCP_HEADER.id),
  };
}

function servesNoBrainTools(response: Response): boolean {
  const { contract, id } = hostAnswer(response);
  return contract === null && id === null && (response.ok || response.status === 404);
}

export function liveHost(brain: ImportedLocalBrain) {
  if (!brain.lockDir) return undefined;
  const lock = readServerLock(brain.lockDir);
  if (!lock || lock.draining === true || !isProcessAlive(lock.pid)) return undefined;
  const base = lockBaseUrl(lock, { fallbackHost: DEFAULT_SERVER_HOST });
  return base === null
    ? undefined
    : {
        base,
        pid: lock.pid,
        startedAt: lock.startedAt,
      };
}

interface BrainLease {
  active: boolean;
  pending: number;
  retained: boolean;
  keepalive?: { close(): void };
}

interface LocalConnection {
  brains: Map<string, BrainLease>;
}

export interface LocalBrainsOptions {
  readonly startupCwd?: string;
  readonly pinned?: string;
  readonly pinnedId?: string;
  readonly stateRoot?: string;
  readonly fetch?: typeof fetch;
  readonly discover?: () => LocalBrainEntry[] | Promise<LocalBrainEntry[]>;
  readonly aliasOwner?: (alias: string) => string | undefined;
  readonly startFolder?: (brain: ImportedLocalBrain) => Promise<string>;
  readonly spawnFolderHost?: (folder: SpawnableFolder) => Promise<string>;
  readonly launchEnv?: NodeJS.ProcessEnv;
  readonly hostTimeoutMs?: number;
  readonly keepalive?: boolean | 'caller';
  readonly log?: (message: string) => void;
  readonly onCall?: (brainId: string) => void;
  readonly onConnectionError?: (error: unknown) => CallToolResult | undefined;
  readonly toolError?: (code: ErrorName, message: string, retryable?: boolean) => CallToolResult;
}

export interface SpawnableFolder {
  readonly brainRoot: string;
  readonly lockDir: string;
}

function spawnWithEnvironment(env: NodeJS.ProcessEnv): typeof nativeSpawn {
  const spawnIn = (command: string, args: readonly string[], options: SpawnOptions) => {
    const added = Object.entries(options.env ?? {}).filter(
      ([key, value]) => process.env[key] !== value,
    );
    return nativeSpawn(command, args, {
      ...options,
      windowsHide: true,
      env: { ...env, ...Object.fromEntries(added) },
    });
  };
  return spawnIn as typeof nativeSpawn;
}

async function spawnFolderHostDefault(
  folder: SpawnableFolder,
  env: NodeJS.ProcessEnv | undefined,
): Promise<string> {
  const endpoint = await resolveFolderServerUrl(
    {
      projectDir: folder.brainRoot,
      lockDir: folder.lockDir,
      readErrorLog: readFolderStartDiagnostic,
      timeoutMs: parseSpawnTimeoutEnv(process.env.OK_MCP_SPAWN_TIMEOUT_MS) ?? 120_000,
    },
    env === undefined ? undefined : spawnWithEnvironment(env),
  );
  return endpoint.url.replace(/\/mcp$/, '');
}

type StartupContext =
  | { readonly brain: FederatedBrain; readonly depth: number }
  | { readonly ambiguous: true; readonly depth: number }
  | undefined;

export interface LocalBrains {
  list(purpose?: 'delete'): Promise<FederatedBrain[]>;
  notices(): string[];
  owns(brain: FederatedBrain): boolean;
  hasLiveHost(brainId: string): boolean;
  pinned(): Promise<FederatedBrain | undefined>;
  pinnedFor(selector: string | undefined, pinnedId?: string): Promise<FederatedBrain | undefined>;
  startupContext(): Promise<StartupContext>;
  startupContextFor(cwd: string | undefined): Promise<StartupContext>;
  startupContextAt(realCwd: string): Promise<StartupContext>;
  call(brain: FederatedBrain, call: ForwardedToolCall): Promise<CallToolResult>;
  release(connectionId: string, brainId?: string): void;
  releaseBrain(brainId: string): void;
  close(): Promise<void>;
}

function canonical(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

export function localToolError(
  code: ErrorName,
  message: string,
  retryable = false,
): CallToolResult {
  const error = { code, message, retryable };
  return { content: [{ type: 'text', text: JSON.stringify({ error }) }], isError: true };
}

function toFederated(brain: ImportedLocalBrain): FederatedBrain {
  return {
    id: brain.projectId,
    scope: LOCAL_BRAIN_SCOPE,
    name: brain.alias,
    ...(brain.kind === 'imported' && brain.name !== undefined ? { displayName: brain.name } : {}),
    ...(brain.description ? { description: brain.description } : {}),
    folder: brain.contentRoot,
  };
}

export async function probeBrainHost(
  send: typeof fetch,
  url: string,
  brainId: string,
  options: {
    readonly nameBrain?: boolean;
    readonly mode?: 'startup' | 'reconnect';
    readonly signal?: AbortSignal;
    readonly onConnectionError?: (error: unknown) => CallToolResult | undefined;
  } = {},
): Promise<HostReadiness> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    let response: Response;
    try {
      response = await send(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          [CONNECTION_TYPE_HEADER]: agentConnectionType(process.env, 'mcp'),
          ...(options.nameBrain && { [BRAIN_ID_HEADER]: brainId }),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'probe', method: 'tools/list', params: {} }),
        signal: options.signal
          ? AbortSignal.any([options.signal, AbortSignal.timeout(5000)])
          : AbortSignal.timeout(5000),
      });
      if (options.nameBrain && response.status === BRAIN_MISMATCH_STATUS) {
        const problem: unknown = await response.json().catch(() => null);
        if (
          typeof problem === 'object' &&
          problem !== null &&
          'type' in problem &&
          problem.type === BRAIN_MISMATCH_PROBLEM_TYPE
        )
          return 'other-project';
      } else {
        await response.body?.cancel().catch(() => undefined);
      }
    } catch (error) {
      const blocked = options.onConnectionError?.(error);
      if (blocked !== undefined) throw new ConnectionBlockedError(blocked);
      return 'unreachable';
    }
    const { contract, id } = hostAnswer(response);
    if (id !== null && id !== brainId) return 'other-project';
    if (contract === BRAIN_MCP_CONTRACT && id === brainId) {
      if (response.ok) return 'ready';
      if (
        options.mode !== 'reconnect' &&
        (response.status === 401 || response.status === 503) &&
        Date.now() < deadline
      ) {
        await wait(100);
        continue;
      }
      return 'unreachable';
    }
    return 'outdated';
  }
}

function safeErrorName(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(value) ? value : 'Unknown';
}

const LOAD_ERROR_CODES = new Set([
  'ERR_DLOPEN_FAILED',
  'ERR_INVALID_PACKAGE_CONFIG',
  'ERR_MODULE_NOT_FOUND',
  'ERR_UNKNOWN_FILE_EXTENSION',
  'MODULE_NOT_FOUND',
]);

function safeLoadErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof error.code === 'string' && LOAD_ERROR_CODES.has(error.code)
    ? error.code
    : undefined;
}

function safeConnectionErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth++) {
    if (
      'code' in current &&
      typeof current.code === 'string' &&
      /^[A-Z][A-Z0-9_]{0,63}$/.test(current.code)
    )
      return current.code;
    current = 'cause' in current ? current.cause : undefined;
  }
  return undefined;
}

type ForwardMode = 'first' | 'retry' | 'recovery';

type ResendOutcome =
  | 'recovered'
  | 'refused-again'
  | 'interrupted'
  | 'unanswered'
  | 'closed'
  | 'cancelled';

type HostMismatchOutcome = ResendOutcome | 'rediscovery-failed' | 'not-resent';

interface Forwarded {
  readonly result: CallToolResult;
  readonly outcome: ResendOutcome;
}

function isBrainStillImporting(error: unknown): boolean {
  return error instanceof Error && error.name === BRAIN_STILL_IMPORTING_ERROR_NAME;
}

function safeKeepaliveCause(event: string, context?: Record<string, unknown>): string {
  if (
    context?.errorName === HOST_NOT_READY_ERROR_NAME &&
    typeof context.errorMessage === 'string' &&
    /^Host readiness (outdated|other-project|unreachable)\.$/.test(context.errorMessage)
  )
    return context.errorMessage;
  if (
    context?.errorName === CHILD_START_ERROR_NAME ||
    context?.errorName === LOCAL_BRAIN_START_REFUSED_ERROR_NAME ||
    context?.errorName === LOCAL_BRAIN_START_TIMED_OUT_ERROR_NAME
  )
    return 'Brain host could not start.';
  if (context?.errorName === BRAIN_CONVERTED_ERROR_NAME) return 'Brain moved to Cloud.';
  if (event === 'WebSocket constructor failed') return 'Keepalive socket could not be created.';
  if (event === 'resolveWsUrl threw') return 'Brain host resolution failed.';
  return 'Keepalive connection failed.';
}

export function createLocalBrains(options: LocalBrainsOptions): LocalBrains {
  const send = options.fetch ?? fetch;
  const fail = options.toolError ?? localToolError;
  const log = options.log ?? ((message: string) => process.stderr.write(`[mcp] ${message}\n`));
  const logEvent = (
    source: 'keepalive' | 'brain-mcp',
    brainId: string,
    event: string,
    details: Record<string, unknown> = {},
  ) => log(JSON.stringify({ source, brainId, event, ...details }));
  const discover =
    options.discover ??
    (() => {
      throw new Error('Local brain discovery was not loaded.');
    });
  let entries: LocalBrainEntry[] = [];
  let discoveryError: string | undefined;
  const hosts = new Map<string, Promise<string>>();
  const leaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const available = () =>
    entries.filter((entry): entry is ImportedLocalBrain => entry.kind !== 'unavailable');
  const connectionId = randomUUID();
  const connections = new Map<string, LocalConnection>();
  let closed = false;
  const release = (id: string, brainId?: string) => {
    const connection = connections.get(id);
    if (!connection) return;
    if (brainId !== undefined) {
      const lease = connection.brains.get(brainId);
      if (lease) {
        lease.active = false;
        lease.keepalive?.close();
        connection.brains.delete(brainId);
      }
      if (connection.brains.size === 0) connections.delete(id);
      if (![...connections.values()].some((owner) => owner.brains.has(brainId))) {
        const timer = leaseTimers.get(brainId);
        if (timer) clearTimeout(timer);
        leaseTimers.delete(brainId);
      }
      return;
    }
    for (const ownedBrainId of connection.brains.keys()) release(id, ownedBrainId);
  };
  const releaseBrain = (brainId: string) => {
    for (const id of connections.keys()) release(id, brainId);
    const timer = leaseTimers.get(brainId);
    if (timer) clearTimeout(timer);
    leaseTimers.delete(brainId);
    hosts.delete(brainId);
  };

  const renewBrainLease = (brainId: string) => {
    const previous = leaseTimers.get(brainId);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      if (leaseTimers.get(brainId) === timer) releaseBrain(brainId);
    }, BRAIN_KEEPALIVE_TTL_MS);
    timer.unref?.();
    leaseTimers.set(brainId, timer);
  };

  let discoveredAt = Number.NEGATIVE_INFINITY;
  let discovering: Promise<ImportedLocalBrain[]> | undefined;
  const rediscover = async (): Promise<ImportedLocalBrain[]> => {
    discoveredAt = Date.now();
    try {
      entries = await discover();
      discoveryError = undefined;
    } catch (error) {
      entries = [];
      discoveryError = `Local brains could not be listed: ${error instanceof Error ? error.message : String(error)}`;
    }
    return available();
  };
  const refresh = async (): Promise<ImportedLocalBrain[]> => {
    if (discovering) return discovering;
    if (Date.now() - discoveredAt < DISCOVERY_REUSE_MS) return available();
    const listing = rediscover().finally(() => {
      if (discovering === listing) discovering = undefined;
    });
    discovering = listing;
    return listing;
  };
  const byId = (id: string) => available().find((entry) => entry.projectId === id);

  const pinnedFor = async (
    selector: string | undefined,
    pinnedId?: string,
  ): Promise<FederatedBrain | undefined> => {
    const locals = await refresh();
    if (pinnedId !== undefined) {
      const match = locals.find((entry) => entry.projectId === pinnedId);
      return match && toFederated(match);
    }
    if (selector === undefined) return undefined;
    const slash = selector.indexOf('/');
    if (slash !== -1 && !namesLocalBrain(selector)) return undefined;
    const name = slash === -1 ? selector : selector.slice(slash + 1);
    const matches = locals.filter((entry) => entry.alias === name);
    if (matches.length === 0) {
      const owner = options.aliasOwner?.(name);
      const former =
        owner === undefined ? undefined : locals.find((entry) => entry.projectId === owner);
      return former && toFederated(former);
    }
    const [only] = matches;
    return only && matches.length === 1 ? toFederated(only) : undefined;
  };

  const startupContextAt = async (cwd: string): Promise<StartupContext> => {
    let best: { depth: number; ids: Set<string>; brain: ImportedLocalBrain } | undefined;
    for (const entry of await refresh()) {
      const root = entry.contentRoot;
      if (!within(cwd, root)) continue;
      const depth = root.length;
      if (!best || depth > best.depth)
        best = { depth, ids: new Set([entry.projectId]), brain: entry };
      else if (depth === best.depth) best.ids.add(entry.projectId);
    }
    if (!best) return undefined;
    return best.ids.size === 1
      ? { brain: toFederated(best.brain), depth: best.depth }
      : { ambiguous: true, depth: best.depth };
  };
  const startupContextFor = async (startupCwd: string | undefined): Promise<StartupContext> =>
    startupCwd === undefined ? undefined : startupContextAt(canonical(startupCwd));

  const folderBase = async (brain: ImportedLocalBrain): Promise<string> => {
    if (!brain.projectRoot || !brain.lockDir) throw new BrainRootUnknownError();
    const live = liveHost(brain);
    if (live) return live.base;
    if (options.startFolder) return options.startFolder(brain);
    const lockDir = brain.lockDir;
    const initialLock = readServerLock(lockDir);
    if (
      initialLock !== null &&
      isProcessAlive(initialLock.pid) &&
      (initialLock.draining === true || initialLock.port === 0)
    ) {
      const budgetMs =
        options.hostTimeoutMs ??
        parseSpawnTimeoutEnv(process.env.OK_MCP_SPAWN_TIMEOUT_MS) ??
        120_000;
      const deadline = Date.now() + budgetMs;
      while (Date.now() < deadline) {
        const ready = liveHost(brain);
        if (ready) return ready.base;
        const next = readServerLock(lockDir);
        if (next === null || !isProcessAlive(next.pid)) {
          break;
        }
        if (next.draining !== true && next.port > 0) {
          const base = lockBaseUrl(next, { fallbackHost: DEFAULT_SERVER_HOST });
          if (base !== null) return base;
        }
        await wait(Math.min(50, Math.max(1, deadline - Date.now())));
      }
      const readyAfterWait = liveHost(brain);
      if (readyAfterWait) return readyAfterWait.base;
      const latest = readServerLock(lockDir);
      if (
        latest !== null &&
        isProcessAlive(latest.pid) &&
        (latest.draining === true || latest.port === 0)
      ) {
        throw new BrainBusyError();
      }
    }
    const folder = { brainRoot: brain.projectRoot, lockDir };
    return options.spawnFolderHost
      ? options.spawnFolderHost(folder)
      : spawnFolderHostDefault(folder, options.launchEnv);
  };

  const keepAlive = (
    brain: ImportedLocalBrain,
    endpoint: Promise<string>,
    call: ForwardedToolCall,
    lease: BrainLease,
  ) => {
    if (
      closed ||
      !lease.active ||
      call.signal.aborted ||
      options.keepalive === false ||
      lease.keepalive
    )
      return;
    const id = sentBrainConnectionId(call.identity?.connectionId);
    const clientName = call.client?.name ?? call.identity?.agentName ?? 'mcp';
    if (id !== undefined || options.keepalive !== 'caller') {
      let current = endpoint;
      let initial = true;
      let lastRefusal: string | undefined;
      const refuse = (reason: string) => {
        if (reason !== lastRefusal)
          logEvent('keepalive', brain.projectId, 'reconnect-refused', { reason });
        lastRefusal = reason;
      };
      const logKeepalive = (event: string, context?: Record<string, unknown>) => {
        const details =
          context?.errorName === undefined && context?.errorMessage === undefined
            ? {}
            : {
                errorName: safeErrorName(context.errorName),
                errorMessage: safeKeepaliveCause(event, context),
              };
        logEvent('keepalive', brain.projectId, event, details);
      };
      lease.keepalive = startKeepalive({
        connectionId: id ?? `${connectionId}-${brain.projectId.slice(0, 8)}`,
        pid: process.pid,
        ...(id === undefined
          ? {}
          : {
              displayName: displayNameFromClientName(clientName),
              clientName,
              colorSeed: `agent-${id}`,
            }),
        resolveWsUrl: async (signal) => {
          let selected: Promise<string>;
          if (initial) {
            initial = false;
            selected = current;
          } else {
            const owned = hosts.get(brain.projectId);
            if (owned && owned !== current) {
              current = owned;
              selected = owned;
            } else {
              if (owned === current) hosts.delete(brain.projectId);
              const live = liveHost(brain);
              if (!live) {
                refuse('not-running');
                return undefined;
              }
              const readiness = await probeBrainHost(
                send,
                `${live.base}${BRAIN_MCP_PATH}`,
                brain.projectId,
                { nameBrain: true, mode: 'reconnect', signal },
              );
              const latest = liveHost(brain);
              if (
                signal.aborted ||
                hosts.has(brain.projectId) ||
                latest?.base !== live.base ||
                latest.pid !== live.pid ||
                latest.startedAt !== live.startedAt
              )
                return undefined;
              if (readiness !== 'ready') {
                refuse(readiness);
                return undefined;
              }
              lastRefusal = undefined;
              return live.base.replace(/^http/, 'ws');
            }
          }
          const url = await selected;
          if (signal.aborted || hosts.get(brain.projectId) !== selected) return undefined;
          return new URL(url).origin.replace(/^http/, 'ws');
        },
        logger: {
          info: logKeepalive,
          debug: logKeepalive,
          warn: logKeepalive,
          error: logKeepalive,
        },
      });
    }
  };

  const hostUrl = (brain: ImportedLocalBrain): Promise<string> => {
    const running = hosts.get(brain.projectId);
    if (running) return running;
    const next = (async () => {
      const base = await folderBase(brain);
      const url = `${base}${BRAIN_MCP_PATH}`;
      const readiness = await probeBrainHost(send, url, brain.projectId, {
        nameBrain: true,
        ...(options.onConnectionError ? { onConnectionError: options.onConnectionError } : {}),
      });
      logEvent('brain-mcp', brain.projectId, 'host-readiness', {
        kind: 'folder',
        readiness,
      });
      if (readiness !== 'ready') throw new HostNotReadyError(readiness);
      return url;
    })().catch((error: unknown) => {
      if (hosts.get(brain.projectId) === next) hosts.delete(brain.projectId);
      throw error;
    });
    hosts.set(brain.projectId, next);
    return next;
  };

  const failure = (brain: ImportedLocalBrain, error: unknown): CallToolResult => {
    if (error instanceof ConnectionBlockedError) return error.result;
    const label = `${LOCAL_BRAIN_SCOPE}/${brain.alias}`;
    if (error instanceof HostNotReadyError)
      return error.readiness === 'outdated'
        ? fail(
            'server-outdated',
            `An older OpenKnowledge is serving \`${label}\`, so nothing ran. Update OpenKnowledge, then quit and reopen the app or stop \`${CLI_NAME} start\` for this folder, and retry.`,
          )
        : error.readiness === 'other-project'
          ? fail(
              'host-mismatch',
              `The OpenKnowledge server running for \`${label}\` serves a different brain, so nothing ran. Stop it and retry.`,
            )
          : fail(
              'brain-unavailable',
              `\`${label}\` did not answer, so nothing ran. Retry, or open it in OpenKnowledge.`,
              true,
            );
    if (error instanceof BrainRootUnknownError && brain.kind === 'imported')
      return fail(
        'brain-root-unknown',
        `\`${label}\` is the folder ${brain.contentRoot}, but its OpenKnowledge brain folder is not recorded, so nothing ran. Run \`${CLI_NAME} start\` once in that brain folder, then retry.`,
      );
    if (error instanceof BrainBusyError)
      return fail(
        'brain-busy',
        'The brain host is starting or stopping, so nothing ran. Retry shortly.',
        true,
      );
    if (isBrainStillImporting(error))
      return fail(
        'brain-unavailable',
        `\`${label}\` is still opening: its import is still running, so nothing ran. Wait a minute, then retry.`,
        true,
      );
    return fail(
      'brain-unavailable',
      `\`${label}\` could not be started, so nothing ran: ${error instanceof Error ? error.message : String(error)}`,
      !(error instanceof LocalBrainStartRefusedError),
    );
  };

  return {
    async list(purpose) {
      const brains = (await refresh()).map(toFederated);
      if (purpose === 'delete') {
        for (const entry of entries) {
          if (
            entry.kind === 'unavailable' &&
            (entry.reason === 'folder-missing' ||
              (entry.reason === 'converted' && entry.conversionState === 'converting')) &&
            entry.projectId !== undefined &&
            entry.alias !== undefined &&
            options.aliasOwner?.(entry.alias) === entry.projectId
          ) {
            brains.push({ id: entry.projectId, scope: LOCAL_BRAIN_SCOPE, name: entry.alias });
          }
        }
      }
      return brains;
    },
    notices: () => [
      ...(discoveryError ? [discoveryError] : []),
      ...entries.flatMap((entry) =>
        entry.kind === 'unavailable'
          ? [entry.message]
          : entry.kind === 'imported' && entry.opening === true
            ? [
                `\`${LOCAL_BRAIN_SCOPE}/${entry.alias}\` has not finished its first open: its import check is still running or has failed. Pages are readable now. Changes apply only once the check passes, and a refused change says whether it is still running or has failed.`,
              ]
            : [],
      ),
    ],
    owns: (brain) => brain.scope === LOCAL_BRAIN_SCOPE && byId(brain.id) !== undefined,
    hasLiveHost: (brainId) => {
      const found = byId(brainId);
      return found !== undefined && liveHost(found) !== undefined;
    },
    pinned: () => pinnedFor(options.pinned, options.pinnedId),
    pinnedFor,
    startupContext: () => startupContextFor(options.startupCwd),
    startupContextFor,
    startupContextAt,
    async call(target, call) {
      if (closed) return fail('brain-unavailable', 'The local brain connection has closed.');
      const brain =
        byId(target.id) ?? (await refresh()).find((entry) => entry.projectId === target.id);
      if (!brain)
        return fail(
          'unknown-brain',
          `No reachable brain is named \`${target.scope}/${target.name}\`. Call \`brains\` for the names you can use.`,
        );
      const id = call.identity?.connectionId ?? connectionId;
      let connection = connections.get(id);
      if (!connection) {
        connection = { brains: new Map() };
        connections.set(id, connection);
      }
      let lease = connection.brains.get(brain.projectId);
      if (!lease) {
        lease = { active: true, pending: 0, retained: false };
        connection.brains.set(brain.projectId, lease);
      }
      const activeLease = lease;
      activeLease.pending++;
      const unreachable = () =>
        fail(
          'brain-unavailable',
          `\`${LOCAL_BRAIN_SCOPE}/${brain.alias}\` stopped answering, so nothing ran. Retry.`,
          true,
        );
      const interrupted = () =>
        fail(
          'local-request-interrupted',
          call.readOnly
            ? 'The connection was interrupted. Retry.'
            : 'The connection was interrupted and the command may have run. Inspect the brain result or history before retrying.',
          call.readOnly === true,
        );
      let attempt: Promise<string> | undefined;
      const invalidate = () => {
        if (hosts.get(brain.projectId) === attempt) hosts.delete(brain.projectId);
      };
      let forwardTools: Awaited<ReturnType<typeof loadFederatedTools>>;
      const logMismatch = (outcome: HostMismatchOutcome) =>
        logEvent('brain-mcp', brain.projectId, 'host-mismatch', { outcome });
      const recoverMismatch = async (): Promise<CallToolResult> => {
        invalidate();
        let recovery: Forwarded;
        try {
          recovery = await forward('recovery');
        } catch (error) {
          if (call.signal.aborted) throw error;
          invalidate();
          logMismatch('rediscovery-failed');
          return failure(brain, error);
        }
        logMismatch(recovery.outcome);
        return recovery.result;
      };
      const forward = async (mode: ForwardMode): Promise<Forwarded> => {
        const closedResult = (): Forwarded => ({
          result: fail('brain-unavailable', 'The local brain connection has closed.'),
          outcome: 'closed',
        });
        const cancelledResult = (): Forwarded => ({
          result: forwardTools.cancelledBeforeSending(call.tool),
          outcome: 'cancelled',
        });
        for (let retry = 0; retry < 2; retry++) {
          if (closed || !activeLease.active) return closedResult();
          if (call.signal.aborted) return cancelledResult();
          const endpoint = hostUrl(brain);
          attempt = endpoint;
          let url: string;
          try {
            url = await endpoint;
          } catch (error) {
            if (call.signal.aborted) return cancelledResult();
            throw error;
          }
          if (closed || !activeLease.active) return closedResult();
          if (call.signal.aborted) return cancelledResult();
          if (hosts.get(brain.projectId) !== endpoint) continue;
          keepAlive(brain, endpoint, call, activeLease);
          options.onCall?.(brain.projectId);
          renewBrainLease(brain.projectId);
          let answered = false;
          let refused = false;
          let answer: Response | undefined;
          let result: CallToolResult;
          try {
            result = await forwardTools.forwardToolCall(
              async (request) => {
                answer = await send(request);
                return answer;
              },
              url,
              {
                [BRAIN_ID_HEADER]: brain.projectId,
                ...forwardedTypeHeaders(call.identity),
              },
              { ...call, arguments: withoutSelectors(call.arguments) },
              unreachable,
              unreachable,
              {
                brainServer: true,
                onHostAnswer: () => {
                  answered = true;
                },
                onHostMismatch: () => {
                  refused = true;
                  if (mode === 'first') return recoverMismatch();
                  if (mode === 'retry') logMismatch('not-resent');
                  return failure(brain, new HostNotReadyError('other-project'));
                },
              },
            );
          } catch (error) {
            if (call.signal.aborted) throw error;
            const blocked = options.onConnectionError?.(error);
            if (blocked !== undefined) throw new ConnectionBlockedError(blocked);
            if (forwardTools.wasNotSent(error)) throw error;
            if (mode === 'first' && call.readOnly === true) throw error;
            const errorCode = safeConnectionErrorCode(error);
            logEvent('brain-mcp', brain.projectId, 'request-interrupted', {
              errorName: safeErrorName(error instanceof Error ? error.name : undefined),
              ...(errorCode === undefined ? {} : { errorCode }),
            });
            return { result: interrupted(), outcome: 'interrupted' };
          }
          if (
            mode === 'first' &&
            retry === 0 &&
            answer !== undefined &&
            servesNoBrainTools(answer)
          ) {
            invalidate();
            logEvent('brain-mcp', brain.projectId, 'brain-mcp-route-missing', {
              status: answer.status,
            });
            continue;
          }
          if (!call.signal.aborted && answered) activeLease.retained = true;
          return {
            result,
            outcome: answered ? 'recovered' : refused ? 'refused-again' : 'unanswered',
          };
        }
        return { result: unreachable(), outcome: 'unanswered' };
      };
      try {
        try {
          forwardTools = await loadFederatedTools();
        } catch (error) {
          const errorCode = safeLoadErrorCode(error);
          logEvent('brain-mcp', brain.projectId, 'load-failed', {
            errorName: safeErrorName(error instanceof Error ? error.name : undefined),
            ...(errorCode === undefined ? {} : { errorCode }),
            errorMessage: 'Local MCP tooling failed to load.',
          });
          return fail(
            'local-tooling-unavailable',
            `Local MCP tooling failed to load for \`${LOCAL_BRAIN_SCOPE}/${brain.alias}\`, so nothing ran. Restart the agent session or OpenKnowledge MCP server; if it still fails, update OpenKnowledge.`,
          );
        }
        return (await forward('first')).result;
      } catch (error) {
        if (call.signal.aborted) throw error;
        invalidate();
        if (
          error instanceof ConnectionBlockedError ||
          error instanceof BrainBusyError ||
          error instanceof HostNotReadyError ||
          error instanceof BrainRootUnknownError ||
          error instanceof LocalBrainStartRefusedError ||
          error instanceof LocalBrainStartTimedOutError ||
          isBrainStillImporting(error)
        )
          return failure(brain, error);
        try {
          return (await forward('retry')).result;
        } catch (retryError) {
          if (call.signal.aborted) throw retryError;
          invalidate();
          return failure(brain, retryError);
        }
      } finally {
        if (call.tool === 'brains' && !call.readOnly) discoveredAt = Number.NEGATIVE_INFINITY;
        activeLease.pending--;
        if (
          !activeLease.retained &&
          activeLease.pending === 0 &&
          connections.get(id) === connection &&
          connection.brains.get(brain.projectId) === activeLease
        )
          release(id, brain.projectId);
      }
    },
    release,
    releaseBrain,
    async close() {
      closed = true;
      for (const id of connections.keys()) release(id);
      for (const timer of leaseTimers.values()) clearTimeout(timer);
      leaseTimers.clear();
      hosts.clear();
    },
  };
}

class BrainRootUnknownError extends Error {}

class BrainBusyError extends Error {
  constructor() {
    super('The brain host is starting or stopping.');
    this.name = 'BrainBusyError';
  }
}

class ConnectionBlockedError extends Error {
  readonly result: CallToolResult;
  constructor(result: CallToolResult) {
    super('Local connection blocked.');
    this.name = 'ConnectionBlockedError';
    this.result = result;
  }
}

class HostNotReadyError extends Error {
  readonly readiness: HostReadiness;
  constructor(readiness: HostReadiness) {
    super(`Host readiness ${readiness}.`);
    this.name = HOST_NOT_READY_ERROR_NAME;
    this.readiness = readiness;
  }
}
