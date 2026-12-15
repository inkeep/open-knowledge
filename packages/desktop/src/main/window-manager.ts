import type { EventEmitter } from 'node:events';
import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import {
  cloudMoveRefusalLines,
  DEFAULT_SIGTERM_GRACE_MS,
  DEFAULT_SIGTERM_POLL_MS,
  findStartErrorMarker,
  sliceLastSpawnAttempt,
} from '@inkeep/openknowledge-core';
import type { KeepaliveHandle } from '@inkeep/openknowledge-core/keepalive';
import { brainSpawnErrorLogPath } from '@inkeep/openknowledge-core/server';
import { getLocalDir, singleFileSessionKeepReason } from '@inkeep/openknowledge-server';
import {
  BOOT_HEARTBEAT_EVENTS,
  SPAWN_STARTUP_DEADLINE_MS,
  SPAWN_WAIT_HEARTBEAT_MS,
  startupWaitHardCapMs,
} from '../shared/boot-narration.ts';
import type { OkServerRestartOutcome } from '../shared/bridge-contract.ts';
import { isCloudBrainKey } from './cloud/types.ts';
import type { WindowInstanceLabels } from './instance-identity.ts';
import type { SpawnedServerStop, SpawnedServerStopMode } from './spawned-server-stop.ts';
import type { PersistedWindowBounds } from './state-store.ts';

export const RESTART_SIGTERM_GRACE_MS = 3_000;

export { SPAWN_WAIT_HEARTBEAT_MS };

const EPHEMERAL_SERVER_WATCH_POLL_MS = 3_000;

function terminationOutcome(term: TerminationResult): string {
  return term.ok ? term.outcome : term.reason;
}

let windowInstanceLabel: string | null = null;

export function setWindowInstanceLabels(labels: WindowInstanceLabels): void {
  windowInstanceLabel = labels.title;
}

function formatEditorTitle(brainName: string): string {
  const suffix = windowInstanceLabel ? ` (${windowInstanceLabel})` : '';
  return `${brainName} — OpenKnowledge${suffix}`;
}

export interface BrowserWindowLike {
  focus(): void;
  show?(): void;
  showInactive?(): void;
  restore?(): void;
  isMinimized?(): boolean;
  isDestroyed?(): boolean;
  isVisible?(): boolean;
  moveTop?(): void;
  isFocused?(): boolean;
  close?(): void;
  destroy?(): void;
  on(event: 'closed', cb: () => void): void;
  once(event: 'ready-to-show', cb: () => void): void;
  webContents: {
    id?: number;
    send(channel: string, ...args: unknown[]): void;
    once(event: 'dom-ready' | 'did-finish-load', cb: () => void): void;
    getURL?(): string;
    executeJavaScript(code: string): Promise<unknown>;
    setWindowOpenHandler(handler: (details: { url: string }) => { action: 'allow' | 'deny' }): void;
    on(
      event: 'will-navigate' | 'will-redirect',
      handler: (event: { preventDefault: () => void }, url: string) => void,
    ): void;
  };
  loadURL(url: string): Promise<void>;
}

export interface UtilityProcessLike {
  pid: number | undefined;
  postMessage(msg: unknown): void;
  on(event: 'message', cb: (msg: unknown) => void): void;
  on(event: 'exit', cb: (code: number | null) => void): void;
  once(event: 'message', cb: (msg: unknown) => void): void;
  once(event: 'spawn', cb: () => void): void;
  removeListener?(event: 'message', cb: (msg: unknown) => void): void;
  removeListener?(event: 'exit', cb: (code: number | null) => void): void;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface ServerLockMetadataLike {
  pid: number;
  hostname: string;
  port: number;
  url?: string;
  startedAt: string;
  worktreeRoot: string;
  kind?: 'interactive' | 'mcp-spawned';
  capabilities?: string[];
  protocolVersion?: number;
  runtimeVersion?: string;
  machineId?: string;
  draining?: boolean;
  channel?: string;
  processStart?: unknown;
}

type TerminationResult =
  | { ok: true; outcome: 'stopped' }
  | { ok: true; outcome: 'already-gone' }
  | { ok: false; reason: 'eperm' | 'other' };

function loopbackOriginFromUrl(url: unknown): string | null {
  if (typeof url !== 'string' || url.length === 0) return null;
  let parsed: URL | null = null;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname;
  const loopback =
    host === 'localhost' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  return loopback ? parsed.origin : null;
}

export function lockApiOrigin(lock: { port?: unknown; url?: unknown }): string {
  return loopbackOriginFromUrl(lock.url) ?? `http://localhost:${lock.port}`;
}

function httpOriginToWsOrigin(origin: string): string {
  return origin.replace(/^http/, 'ws');
}

export function lockWsOrigin(lock: Pick<ServerLockMetadataLike, 'port' | 'url'>): string {
  return httpOriginToWsOrigin(lockApiOrigin(lock));
}

export interface BrainContext {
  projectPath: string;
  canonicalKey: string;
  projectName: string;
  port: number;
  apiOrigin: string;
  window: BrowserWindowLike;
  utility: UtilityProcessLike | null;
  ownsServer: boolean;
  kind: 'local';
  ephemeral?: {
    projectDir: string;
    server: SpawnedServer;
    lockDir: string;
    file?: string;
  };
}

export interface EphemeralOpenIdentity {
  canonicalFilePath: string;
  contentDir: string;
  documentPath: string;
}

export interface SpawnedServer {
  readonly pid: number;
  readExit(): { code: number | null; signal: string | null } | null;
  signal(signal: NodeJS.Signals): void;
  readonly stopMode: SpawnedServerStopMode;
  requestStop(): Promise<void>;
}

function requestSpawnedServerStop(
  server: SpawnedServer,
  onDeliveryFailure: (error: unknown) => void,
): void {
  void server.requestStop().catch(onDeliveryFailure);
}

export function heldChildServer(
  child: Pick<EventEmitter, 'on' | 'off'> & { kill(signal: NodeJS.Signals): boolean },
  pid: number,
  readExit: SpawnedServer['readExit'],
  stop: SpawnedServerStop = { mode: 'signal' },
): SpawnedServer {
  const server: SpawnedServer = {
    pid,
    readExit,
    stopMode: stop.mode,
    requestStop: async () => {
      if (stop.mode === 'parent-ipc') return stop.request();
      server.signal('SIGTERM');
    },
    signal: (signal) => {
      let failure: Error | undefined;
      const recordFailure = (err: Error): void => {
        failure = err;
      };
      child.on('error', recordFailure);
      try {
        if (child.kill(signal)) return;
      } finally {
        child.off('error', recordFailure);
      }
      throw (
        failure ??
        Object.assign(
          new Error(`kill ${signal} was not delivered: the server has already exited`),
          {
            code: 'ESRCH',
            syscall: 'kill',
          },
        )
      );
    },
  };
  return server;
}

type SpawnCliServer = (opts: {
  contentDir: string;
  reactShellDistDir: string;
  singleFile?: string;
  reimportMissingDatabase?: boolean;
  projectDir?: string;
}) => Promise<SpawnedServer>;

export interface WindowManagerDeps {
  createLoneFileWindow(opts: {
    title: string;
    focusKey: string;
    bounds: PersistedWindowBounds | null;
  }): {
    window: BrowserWindowLike;
    loaded: Promise<void>;
  };
  spawnSingleFileServer?: SpawnCliServer;
  createEphemeralProjectDir?(contentDir: string): string;
  removeDir?(dir: string): Promise<void>;
  spawnLockPollDeadlineMs?: number;
  spawnLockProgressDeadlineMs?: number;
  flushLog?: () => void;
  sigtermGraceMs?: number;
  createKeepalive?(opts: { lockDir: string }): KeepaliveHandle;
  rendererEntryPath: string;
  setTimeout(cb: () => void, ms: number): unknown;
  setInterval?(cb: () => void, ms: number): unknown;
  clearInterval?(handle: unknown): void;
  realpathSync?(p: string): string;
  activateApp?(): void;
  onBringToFront?(window: BrowserWindowLike): void;
  readServerLock?(lockDir: string): ServerLockMetadataLike | null;
  isProcessAlive?(pid: number): boolean;
  onOpenWindowsChanged?(): void;
  log?: {
    info(obj: object, msg: string): void;
    warn(obj: object, msg: string): void;
    error(obj: object, msg: string): void;
  };
}

export function signalDetachedServerStop(
  entries: ReadonlyArray<readonly [string, SpawnedServer]>,
  log?: { warn(obj: object, msg: string): void },
): number {
  let requested = 0;
  for (const [brainPath, server] of entries) {
    if (server.readExit() !== null) continue;
    const { pid } = server;
    const failed = (err: unknown): void => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') return;
      log?.warn(
        { event: 'update-install-server-stop-failed', err, code, pid, projectPath: brainPath },
        'the owned server stop request failed during before-quit-for-update teardown',
      );
    };
    try {
      if (server.stopMode === 'signal') server.signal('SIGTERM');
      else requestSpawnedServerStop(server, failed);
      requested++;
    } catch (err) {
      failed(err);
    }
  }
  return requested;
}

export function bringWindowToFront(
  win: BrowserWindowLike,
  activateApp: () => void,
  opts?: { activate?: boolean },
): void {
  const activate = opts?.activate ?? true;
  if (win.isMinimized?.()) win.restore?.();
  if (activate) {
    win.show?.();
  } else if (win.isVisible?.() !== true) {
    if (win.showInactive !== undefined) win.showInactive();
    else win.show?.();
  }
  const alreadyFrontmost = win.isFocused?.() === true;
  win.moveTop?.();
  win.focus();
  if (activate && !alreadyFrontmost) activateApp();
}

class BrainWindowRegistry extends Map<string, BrainContext> {
  readonly #changed: () => void;

  constructor(changed: () => void) {
    super();
    this.#changed = changed;
  }

  override set(key: string, value: BrainContext): this {
    super.set(key, value);
    this.#changed();
    return this;
  }

  override delete(key: string): boolean {
    const deleted = super.delete(key);
    if (deleted) this.#changed();
    return deleted;
  }
}

export class WindowManager {
  private readonly windowsByPath = new BrainWindowRegistry(() =>
    this.deps.onOpenWindowsChanged?.(),
  );

  private readonly ephemeralWindowIdentity = new Map<BrowserWindowLike, EphemeralOpenIdentity>();

  private readonly loadingContextByWindow = new Map<BrowserWindowLike, BrainContext>();

  private readonly ephemeralPendingByPath = new Map<string, Promise<BrainContext>>();
  private readonly ephemeralClosingByPath = new Map<string, Promise<void>>();

  private readonly keepalives = new Map<string, KeepaliveHandle>();

  private readonly deps: WindowManagerDeps;

  constructor(deps: WindowManagerDeps) {
    this.deps = deps;
  }

  private canonicalizeKey(brainPath: string): string {
    if (isCloudBrainKey(brainPath)) return brainPath;
    const absolute = resolve(brainPath);
    const rp = this.deps.realpathSync ?? realpathSync;
    try {
      return rp(absolute);
    } catch {
      return absolute;
    }
  }

  getWindowFor(brainPath: string): BrainContext | undefined {
    return this.windowsByPath.get(this.canonicalizeKey(brainPath));
  }

  private bringToFront(win: BrowserWindowLike, opts?: { activate?: boolean }): void {
    this.deps.onBringToFront?.(win);
    bringWindowToFront(win, () => this.deps.activateApp?.(), opts);
  }

  getContextForBrowserWindow(win: BrowserWindowLike): BrainContext | undefined {
    for (const ctx of this.windowsByPath.values()) {
      if (ctx.window === win) return ctx;
    }
    return this.loadingContextByWindow.get(win);
  }

  private publishLoadingContext(context: BrainContext): () => void {
    this.loadingContextByWindow.set(context.window, context);
    return () => {
      this.loadingContextByWindow.delete(context.window);
    };
  }

  getOpenBrainPaths(): string[] {
    const paths: string[] = [];
    for (const ctx of this.windowsByPath.values()) {
      if (ctx.window.isDestroyed?.() === true) continue;
      paths.push(ctx.projectPath);
    }
    return paths;
  }

  getBrainContexts(): BrainContext[] {
    return [...this.windowsByPath.values()].filter((ctx) => ctx.window.isDestroyed?.() !== true);
  }

  async stopAllOwnedServers(): Promise<void> {
    const ephemeralSessions = [...this.windowsByPath.values()]
      .map((ctx) => ctx.ephemeral)
      .filter((e): e is NonNullable<BrainContext['ephemeral']> => e !== undefined);
    await Promise.all(ephemeralSessions.map((session) => this.teardownEphemeralSession(session)));
  }

  signalStopAllOwnedServers(): void {
    const entries = [...this.windowsByPath.values()]
      .map((ctx) => ctx.ephemeral)
      .filter((e): e is NonNullable<BrainContext['ephemeral']> => e !== undefined)
      .map((e) => [e.projectDir, e.server] as const);
    const requested = signalDetachedServerStop(entries, this.deps.log);
    if (entries.length > 0) {
      this.deps.log?.info(
        { event: 'update-install-server-stop', count: entries.length, requested },
        '[window-manager] requested owned detached servers to stop for update install',
      );
    }
  }

  private heldChildExit(handle: Pick<SpawnedServer, 'pid' | 'readExit'>): {
    exit: ReturnType<SpawnedServer['readExit']>;
    exited: boolean | undefined;
  } {
    const exit = handle.readExit();
    if (exit !== null) return { exit, exited: true };
    const isAlive = this.deps.isProcessAlive;
    return { exit, exited: isAlive ? !isAlive(handle.pid) : undefined };
  }

  private isEphemeralServerAlive(ctx: BrainContext): boolean {
    const eph = ctx.ephemeral;
    if (eph === undefined) return true;
    if (eph.server.readExit() !== null) return false;
    const reader = this.deps.readServerLock;
    if (!reader) return true;
    const lock = reader(eph.lockDir);
    return lock !== null && lock.draining !== true;
  }

  private async terminateSpawnedServer(
    server: SpawnedServer,
    brainPath: string,
  ): Promise<TerminationResult> {
    const exited = () => server.readExit() !== null;
    if (exited()) return { ok: true, outcome: 'already-gone' };
    const failed = (err: unknown): void => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ESRCH' && exited()) return;
      this.deps.log?.warn(
        {
          event: 'desktop-spawned-server-stop-failed',
          err,
          code,
          pid: server.pid,
          projectPath: brainPath,
        },
        'the owned server did not receive its stop request; waiting for its held exit',
      );
    };
    requestSpawnedServerStop(server, failed);
    const graceMs =
      this.deps.sigtermGraceMs ??
      (server.stopMode === 'parent-ipc' ? DEFAULT_SIGTERM_GRACE_MS : RESTART_SIGTERM_GRACE_MS);
    const deadline = Date.now() + graceMs;
    const killAt = deadline - Math.min(DEFAULT_SIGTERM_POLL_MS, graceMs);
    if (await this.awaitExitUntil(exited, killAt)) {
      return { ok: true, outcome: 'stopped' };
    }
    if (exited()) return { ok: true, outcome: 'stopped' };
    try {
      server.signal('SIGKILL');
      return (await this.awaitExitUntil(exited, deadline))
        ? { ok: true, outcome: 'stopped' }
        : { ok: false, reason: 'other' };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ESRCH' && exited()) return { ok: true, outcome: 'stopped' };
      return { ok: false, reason: code === 'EPERM' ? 'eperm' : 'other' };
    }
  }

  private async awaitExitUntil(hasExited: () => boolean, deadline: number): Promise<boolean> {
    while (Date.now() < deadline) {
      if (hasExited()) return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise<void>((resolveSleep) => {
        this.deps.setTimeout(() => resolveSleep(), Math.min(DEFAULT_SIGTERM_POLL_MS, remaining));
      });
    }
    return hasExited();
  }

  getEphemeralIdentityForWindow(win: BrowserWindowLike): EphemeralOpenIdentity | undefined {
    return this.ephemeralWindowIdentity.get(win);
  }

  async restartEphemeralServer(
    identity: EphemeralOpenIdentity,
    requestingWindow: BrowserWindowLike,
  ): Promise<OkServerRestartOutcome> {
    this.deps.log?.info(
      {
        event: 'desktop-ephemeral-restart',
        outcome: 'requested',
        file: identity.canonicalFilePath,
      },
      '[window-manager] ephemeral server restart requested',
    );
    try {
      const canonicalKey = this.canonicalizeKey(identity.canonicalFilePath);
      const current = this.windowsByPath.get(canonicalKey);
      if (
        current &&
        current.window === requestingWindow &&
        current.window.isDestroyed?.() !== true &&
        this.isEphemeralServerAlive(current)
      ) {
        this.deps.log?.info(
          {
            event: 'desktop-ephemeral-restart',
            outcome: 'terminated-live',
            file: identity.canonicalFilePath,
          },
          '[window-manager] terminating the live ephemeral server before respawn',
        );
        this.windowsByPath.delete(canonicalKey);
        this.closeKeepalive(canonicalKey);
        if (current.ephemeral) await this.closeEphemeralSession(canonicalKey, current.ephemeral);
      }
      const recreated = await this.createEphemeralWindow({
        canonicalFilePath: identity.canonicalFilePath,
        contentDir: identity.contentDir,
        documentPath: identity.documentPath,
      });
      this.deps.log?.info(
        {
          event: 'desktop-ephemeral-restart',
          outcome: 'respawned',
          file: identity.canonicalFilePath,
          apiOrigin: recreated.apiOrigin,
        },
        '[window-manager] ephemeral server restart respawned',
      );
      return { ok: true };
    } catch (err) {
      this.deps.log?.warn(
        {
          event: 'desktop-ephemeral-restart',
          outcome: 'recreate-failed',
          err: err instanceof Error ? (err.stack ?? err.message) : String(err),
          file: identity.canonicalFilePath,
        },
        '[window-manager] ephemeral server restart could not respawn',
      );
      return { ok: false, reason: 'other' };
    }
  }

  private retireStaleWindowsForFile(canonicalKey: string, keepWindow: BrowserWindowLike): void {
    const stale: BrowserWindowLike[] = [];
    for (const [win, identity] of this.ephemeralWindowIdentity) {
      if (win === keepWindow) continue;
      if (this.canonicalizeKey(identity.canonicalFilePath) !== canonicalKey) continue;
      stale.push(win);
    }
    if (stale.length === 0) return;
    this.deps.log?.info(
      { event: 'desktop-ephemeral-retire-stale', canonicalKey, retired: stale.length },
      '[window-manager] retiring stale ephemeral window(s) for the file',
    );
    for (const win of stale) void this.closeAndAwait(win);
  }

  private closeKeepalive(canonicalKey: string): void {
    const keepalive = this.keepalives.get(canonicalKey);
    if (keepalive) {
      keepalive.close();
      this.keepalives.delete(canonicalKey);
    }
  }

  private async closeAndAwait(window: BrowserWindowLike): Promise<void> {
    if (window.isDestroyed?.() === true) return;
    await new Promise<void>((resolveClosed) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        resolveClosed();
      };
      window.on('closed', finish);
      window.close?.();
      this.deps.setTimeout(() => {
        if (!settled && window.isDestroyed?.() !== true) window.destroy?.();
        finish();
      }, 2_000);
    });
  }

  async createEphemeralWindow(opts: {
    canonicalFilePath: string;
    contentDir: string;
    documentPath: string;
    bounds?: PersistedWindowBounds | null;
  }): Promise<BrainContext> {
    const canonicalKey = this.canonicalizeKey(opts.canonicalFilePath);
    const existing = this.windowsByPath.get(canonicalKey);
    if (existing) {
      const windowAlive = existing.window.isDestroyed?.() !== true;
      if (windowAlive && this.isEphemeralServerAlive(existing)) {
        this.bringToFront(existing.window);
        this.retireStaleWindowsForFile(canonicalKey, existing.window);
        return existing;
      }
      this.deps.log?.warn(
        {
          event: 'desktop-ephemeral-stale-entry',
          canonicalKey,
          windowAlive,
          pid: existing.ephemeral?.server.pid,
          apiOrigin: existing.apiOrigin,
          lockDir: existing.ephemeral?.lockDir,
        },
        windowAlive
          ? '[window-manager] ephemeral entry has a dead server — clearing and re-spawning'
          : '[window-manager] stale destroyed ephemeral entry — clearing and re-creating',
      );
      this.windowsByPath.delete(canonicalKey);
      this.closeKeepalive(canonicalKey);
      if (windowAlive && existing.ephemeral) {
        void this.closeEphemeralSession(canonicalKey, existing.ephemeral);
      }
    }

    const inFlight = this.ephemeralPendingByPath.get(canonicalKey);
    if (inFlight) {
      const ctx = await inFlight;
      if (ctx.window.isDestroyed?.() !== true) {
        this.bringToFront(ctx.window);
        return ctx;
      }
      return this.createEphemeralWindow(opts);
    }

    const work = (async (): Promise<BrainContext> => {
      try {
        await this.ephemeralClosingByPath.get(canonicalKey);
        return await this.spawnEphemeralWindow(opts, canonicalKey);
      } finally {
        this.ephemeralPendingByPath.delete(canonicalKey);
      }
    })();
    this.ephemeralPendingByPath.set(canonicalKey, work);
    return work;
  }

  private async spawnEphemeralWindow(
    opts: {
      canonicalFilePath: string;
      contentDir: string;
      documentPath: string;
      bounds?: PersistedWindowBounds | null;
    },
    canonicalKey: string,
  ): Promise<BrainContext> {
    const {
      createEphemeralProjectDir: createEphemeralBrainDir,
      spawnSingleFileServer,
      removeDir,
    } = this.deps;
    if (!createEphemeralBrainDir || !spawnSingleFileServer || !removeDir) {
      throw new Error(
        'createEphemeralWindow requires createEphemeralProjectDir + spawnSingleFileServer + removeDir deps to be wired',
      );
    }

    const brainName = basename(opts.canonicalFilePath);

    const tempBrainDir = createEphemeralBrainDir(opts.contentDir);
    const lockDir = getLocalDir(tempBrainDir);
    const spawnErrorLogPath = brainSpawnErrorLogPath(tempBrainDir);

    const reactShellDistDir = dirname(this.deps.rendererEntryPath);
    let handle: Awaited<ReturnType<SpawnCliServer>>;
    try {
      handle = await spawnSingleFileServer({
        contentDir: opts.contentDir,
        reactShellDistDir,
        singleFile: opts.canonicalFilePath,
        projectDir: tempBrainDir,
      });
    } catch (err) {
      await removeDir(tempBrainDir).catch(() => {});
      throw err;
    }

    const POLL_DEADLINE_MS = this.deps.spawnLockPollDeadlineMs ?? SPAWN_STARTUP_DEADLINE_MS;
    const { lock, waitedDeadlineMs } = await this.pollServerLock(
      lockDir,
      POLL_DEADLINE_MS,
      handle,
      this.deps.spawnLockProgressDeadlineMs,
    );
    if (lock === null) {
      const { exit: childExit, exited: childExited } = this.heldChildExit(handle);
      await this.teardownEphemeralSession({
        projectDir: tempBrainDir,
        server: handle,
        lockDir,
        file: opts.canonicalFilePath,
      });
      throw this.buildSpawnFailureError({
        pid: handle.pid,
        exit: childExit,
        lockDir,
        spawnErrorLogPath,
        deadlineMs: waitedDeadlineMs,
        spawnLabel: 'ephemeral spawn',
        childExited,
      });
    }

    const port = lock.port;
    const apiOrigin = lockApiOrigin(lock);
    this.deps.log?.info(
      {
        event: 'desktop-ephemeral-server-spawned',
        pid: handle.pid,
        port,
        lockDir,
        file: opts.canonicalFilePath,
      },
      '[window-manager] ephemeral single-file server ready',
    );

    if (this.deps.createKeepalive) {
      const existingKeepalive = this.keepalives.get(canonicalKey);
      if (existingKeepalive) existingKeepalive.close();
      this.keepalives.set(canonicalKey, this.deps.createKeepalive({ lockDir }));
    }
    const { window, loaded } = this.deps.createLoneFileWindow({
      title: formatEditorTitle(brainName),
      focusKey: canonicalKey,
      bounds: opts.bounds ?? null,
    });

    const context: BrainContext = {
      projectPath: opts.contentDir,
      canonicalKey,
      projectName: brainName,
      port,
      apiOrigin,
      window,
      utility: null,
      ownsServer: false,
      kind: 'local',
      ephemeral: {
        projectDir: tempBrainDir,
        server: handle,
        lockDir,
        file: opts.canonicalFilePath,
      },
    };
    let watchHandle: unknown;
    let watchCleared = false;
    const stopExitWatch = (): void => {
      if (watchCleared) return;
      watchCleared = true;
      if (watchHandle !== undefined) this.deps.clearInterval?.(watchHandle);
    };

    const releaseLoadingContext = this.publishLoadingContext(context);
    this.ephemeralWindowIdentity.set(window, {
      canonicalFilePath: opts.canonicalFilePath,
      contentDir: opts.contentDir,
      documentPath: opts.documentPath,
    });

    try {
      try {
        await loaded;
      } catch (err) {
        releaseLoadingContext();
        this.ephemeralWindowIdentity.delete(window);
        window.destroy?.();
        this.closeKeepalive(canonicalKey);
        await this.teardownEphemeralSession({
          projectDir: tempBrainDir,
          server: handle,
          lockDir,
        });
        throw err;
      }

      window.on('closed', () => {
        stopExitWatch();
        this.ephemeralWindowIdentity.delete(window);
        if (this.windowsByPath.get(canonicalKey) !== context) return;
        this.windowsByPath.delete(canonicalKey);
        this.closeKeepalive(canonicalKey);
        void this.closeEphemeralSession(
          canonicalKey,
          context.ephemeral as NonNullable<BrainContext['ephemeral']>,
        );
      });

      this.windowsByPath.set(canonicalKey, context);
      this.retireStaleWindowsForFile(canonicalKey, window);
    } finally {
      releaseLoadingContext();
    }

    if (this.deps.setInterval) {
      watchHandle = this.deps.setInterval(() => {
        try {
          if (watchCleared) return;
          if (this.windowsByPath.get(canonicalKey) !== context) {
            stopExitWatch();
            return;
          }
          if (this.isEphemeralServerAlive(context)) return;
          stopExitWatch();
          const eph = context.ephemeral as NonNullable<BrainContext['ephemeral']>;
          this.deps.log?.warn(
            {
              event: 'desktop-ephemeral-server-exited',
              pid: eph.server.pid,
              lockDir: eph.lockDir,
              file: opts.canonicalFilePath,
            },
            '[window-manager] ephemeral server exited while its window was open — reaping the dead session temp dir',
          );
          this.closeKeepalive(canonicalKey);
          void this.closeEphemeralSession(canonicalKey, eph);
        } catch (err) {
          this.deps.log?.warn(
            {
              event: 'desktop-ephemeral-watch-probe-failed',
              err,
              file: opts.canonicalFilePath,
              pid: context.ephemeral?.server.pid,
              lockDir: context.ephemeral?.lockDir,
            },
            '[window-manager] ephemeral server-liveness probe threw — skipping this poll cycle',
          );
        }
      }, EPHEMERAL_SERVER_WATCH_POLL_MS);
    }

    return context;
  }

  async drainEphemeralSessions(): Promise<void> {
    await Promise.all(this.ephemeralClosingByPath.values());
  }

  private closeEphemeralSession(
    canonicalKey: string,
    session: NonNullable<BrainContext['ephemeral']>,
  ): Promise<void> {
    const closing = Promise.all([
      this.ephemeralClosingByPath.get(canonicalKey),
      this.teardownEphemeralSession(session),
    ]).then(() => {
      if (this.ephemeralClosingByPath.get(canonicalKey) === closing)
        this.ephemeralClosingByPath.delete(canonicalKey);
    });
    this.ephemeralClosingByPath.set(canonicalKey, closing);
    return closing;
  }

  private async teardownEphemeralSession(session: {
    projectDir: string;
    server: SpawnedServer;
    lockDir: string;
    file?: string;
  }): Promise<void> {
    try {
      const term = await this.terminateSpawnedServer(session.server, session.projectDir);
      if (!term.ok) {
        this.deps.log?.warn(
          {
            event: 'desktop-ephemeral-teardown',
            outcome: terminationOutcome(term),
            pid: session.server.pid,
            projectDir: session.projectDir,
          },
          '[window-manager] ephemeral server termination did not confirm',
        );
        return;
      }
      const keepReason = singleFileSessionKeepReason(
        session.projectDir,
        session.file === undefined ? undefined : { file: session.file },
      );
      if (keepReason !== undefined) {
        this.deps.log?.warn(
          {
            event: 'desktop-ephemeral-teardown',
            outcome: 'kept-unsettled',
            pid: session.server.pid,
            projectDir: session.projectDir,
          },
          keepReason,
        );
        return;
      }
      await this.deps.removeDir?.(session.projectDir).catch((err: unknown) => {
        this.deps.log?.warn(
          {
            event: 'desktop-ephemeral-teardown',
            err,
            projectDir: session.projectDir,
          },
          '[window-manager] failed to remove ephemeral temp dir',
        );
      });
    } catch (err) {
      this.deps.log?.warn(
        {
          event: 'desktop-ephemeral-teardown-unexpected',
          err,
          pid: session.server.pid,
          projectDir: session.projectDir,
        },
        '[window-manager] unexpected error tearing down ephemeral session',
      );
    }
  }

  private buildSpawnFailureError(opts: {
    pid: number;
    exit: { code: number | null; signal: string | null } | null;
    lockDir: string;
    spawnErrorLogPath: string;
    deadlineMs: number;
    spawnLabel: string;
    childExited: boolean | undefined;
  }): Error & { stderrTail?: string } {
    const { pid, exit, lockDir, spawnErrorLogPath, deadlineMs, spawnLabel, childExited } = opts;
    const STDERR_TAIL_BYTES = 8192;
    let stderrTail: string | undefined;
    try {
      const attempt = sliceLastSpawnAttempt(readFileSync(spawnErrorLogPath, 'utf-8')).trim();
      stderrTail =
        attempt.length > STDERR_TAIL_BYTES ? `…${attempt.slice(-STDERR_TAIL_BYTES)}` : attempt;
    } catch (readErr) {
      const code = (readErr as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        this.deps.log?.warn(
          {
            event: 'desktop-spawn-error-log-read-failed',
            err: readErr,
            code,
            lockDir,
            spawnErrorLogPath,
          },
          '[window-manager] could not read the spawn error log',
        );
      }
    }

    const exited = exit !== null || childExited === true;

    let messageBase: string;
    if (exited) {
      const reason =
        exit === null
          ? ''
          : exit.signal !== null
            ? `, killed by ${exit.signal}`
            : exit.code !== null
              ? `, exit code ${exit.code}`
              : '';
      messageBase = `OpenKnowledge server exited before binding a port (pid=${pid}${reason}).`;
    } else {
      const liveness = childExited === false ? ', still running' : '';
      messageBase = `OpenKnowledge server did not bind a port within ${deadlineMs}ms after ${spawnLabel} (pid=${pid}${liveness}).`;
    }

    const stderrHeading = exited
      ? '--- stderr ---'
      : '--- server output (printed during startup; probably not the cause) ---';
    const marker = stderrTail === undefined ? null : findStartErrorMarker(stderrTail);
    if (marker?.kind === 'project-database-missing') {
      return Object.assign(new Error(`The brain database is missing: ${marker.databasePath}`), {
        name: 'BrainDatabaseMissingError' as const,
        kind: 'project-database-missing' as const,
        pid,
        databasePath: marker.databasePath,
      });
    }
    if (marker?.kind === 'project-folder-copy' || marker?.kind === 'project-open-elsewhere') {
      return Object.assign(new Error(marker.message), {
        name:
          marker.kind === 'project-folder-copy'
            ? ('BrainFolderCopyError' as const)
            : ('BrainOpenElsewhereError' as const),
        kind: marker.kind,
        pid,
      });
    }
    if (marker?.kind === 'project-open-refused') {
      return Object.assign(new Error(marker.message), {
        name: 'ProjectOpenRefusedError' as const,
        kind: marker.kind,
        pid,
      });
    }
    if (marker?.kind === 'project-converted') {
      return Object.assign(new Error(cloudMoveRefusalLines(marker.conversion).join('\n')), {
        name: 'BrainConvertedError' as const,
        kind: marker.kind,
        pid,
        conversion: marker.conversion,
      });
    }
    return Object.assign(
      new Error(stderrTail ? `${messageBase}\n${stderrHeading}\n${stderrTail}` : messageBase),
      {
        name: 'SpawnLockTimeoutError' as const,
        kind: 'spawn-lock-timeout' as const,
        pid,
        ...(exit !== null && { exitCode: exit.code, exitSignal: exit.signal }),
        ...(stderrTail !== undefined && { stderrTail }),
      },
    );
  }

  private async pollServerLock(
    lockDir: string,
    deadlineMs: number,
    child?: Pick<SpawnedServer, 'pid' | 'readExit'>,
    progressDeadlineMs?: number,
  ): Promise<{ lock: ServerLockMetadataLike | null; waitedDeadlineMs: number }> {
    const POLL_INTERVAL_MS = 50;
    const reader = this.deps.readServerLock;
    if (!reader) return { lock: null, waitedDeadlineMs: deadlineMs };
    const isAlive = this.deps.isProcessAlive;
    const started = Date.now();
    const hardCapMs = startupWaitHardCapMs(deadlineMs, progressDeadlineMs);
    let effectiveDeadlineMs = deadlineMs;
    let deadline = started + deadlineMs;
    let extended = false;
    let lastHeartbeatAt = started;
    for (;;) {
      const lock = reader(lockDir);
      if (lock !== null && lock.draining !== true && lock.port > 0 && lock.kind !== undefined) {
        return { lock, waitedDeadlineMs: effectiveDeadlineMs };
      }
      if (child !== undefined && child.readExit() !== null) {
        const winnerStillStarting =
          lock !== null &&
          lock.draining !== true &&
          lock.pid !== child.pid &&
          isAlive?.(lock.pid) === true;
        if (!winnerStillStarting) return { lock: null, waitedDeadlineMs: effectiveDeadlineMs };
      }
      if (Date.now() >= deadline) {
        const childStarting = child !== undefined && child.readExit() === null;
        const holderStarting =
          lock !== null && lock.draining !== true && isAlive?.(lock.pid) === true;
        const stillStarting =
          !extended && hardCapMs > deadlineMs && (childStarting || holderStarting);
        if (!stillStarting) return { lock: null, waitedDeadlineMs: effectiveDeadlineMs };
        extended = true;
        effectiveDeadlineMs = hardCapMs;
        deadline = started + hardCapMs;
        this.deps.log?.info(
          {
            event: 'desktop-spawn-wait-extended',
            pid: child?.pid,
            lockDir,
            startupDeadlineMs: deadlineMs,
            hardCapMs,
            startingParty: childStarting ? 'child' : 'lock-holder',
            lockPublished: lock !== null,
          },
          '[window-manager] server still starting at the spawn deadline — extending the wait',
        );
      }
      const nowMs = Date.now();
      if (nowMs - lastHeartbeatAt >= SPAWN_WAIT_HEARTBEAT_MS) {
        lastHeartbeatAt = nowMs;
        this.deps.log?.info(
          {
            event: BOOT_HEARTBEAT_EVENTS.spawnWait,
            pid: child?.pid,
            lockDir,
            elapsedMs: nowMs - started,
            childAlive: child !== undefined ? child.readExit() === null : undefined,
            lockPublished: lock !== null,
            extended,
          },
          '[window-manager] still waiting for the server lock',
        );
        this.deps.flushLog?.();
      }
      await new Promise<void>((resolveSleep) => {
        this.deps.setTimeout(() => {
          resolveSleep();
        }, POLL_INTERVAL_MS);
      });
    }
  }
}
