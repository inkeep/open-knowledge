import {
  BRACKETED_PASTE_ENABLE_MARKER,
  isTerminalShellFamily,
  isWindowsShellLaunchFailureReason,
  isWindowsTerminalShell,
  type TerminalLaunchCommand,
  type TerminalShellFamily,
  type WindowsTerminalShell,
} from '@inkeep/openknowledge-core';
import {
  isTerminalSupportFileNoticeReason,
  type OkTerminalRestartLaunch,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { AgentCliSession } from '../shared/agent-host.ts';
import type { BrainPin } from '../shared/brain-pin.ts';
import type {
  OkPtyAdoptResult,
  OkPtyCreateResult,
  OkPtyExit,
  OkPtyListEntry,
  OkPtyNotice,
} from '../shared/bridge-contract.ts';
import type { SendableWebContents } from '../shared/ipc-send.ts';
import type { PtyPhaseTrace } from '../shared/pty-phase-trace.ts';
import type {
  PtyCreateMessage,
  PtyHostIncomingMessage,
  PtyHostOutgoingMessage,
} from '../utility/pty-host.ts';
import type { TerminalScope } from './terminal-dock-memory.ts';

export interface PtyUtilityLike {
  postMessage(message: PtyHostIncomingMessage): void;
  on(event: 'message', cb: (message: unknown) => void): void;
  on(event: 'exit', cb: (code: number | null) => void): void;
  kill(signal?: NodeJS.Signals): boolean;
}

type TimerToken = unknown;

export interface TerminalManagerDeps {
  forkPtyHost: (windowId: number) => PtyUtilityLike;
  sendData: (webContents: SendableWebContents, payload: { ptyId: string; data: string }) => void;
  sendExit: (webContents: SendableWebContents, payload: OkPtyExit) => void;
  sendNotice?: (webContents: SendableWebContents, payload: OkPtyNotice) => void;
  newPtyId: () => string;
  setTimer: (cb: () => void, ms: number) => TimerToken;
  clearTimer: (token: TimerToken) => void;
  coalesceMs?: number;
  highWaterBytes?: number;
  lowWaterBytes?: number;
  replayCapBytes?: number;
  shutdownMs?: number;
  logger?: {
    warn: (o: Record<string, unknown>) => void;
    info?: (o: Record<string, unknown>) => void;
  };
  recordShellExit?: (info: { crashed: boolean }) => void;
  recordTerminalSession?: () => void;
  recordConcurrentSessions?: (info: { count: number }) => void;
  onShutdownSessions?: (sessions: readonly TerminalShutdownSession[]) => void;
  onSessionEnded?: (ended: TerminalSessionEnd) => void;
  phaseTrace?: PtyPhaseTrace;
}

export type TerminalShellEnd = 'observed' | 'assumed';

export interface TerminalSessionEnd {
  readonly windowId: number;
  readonly ptyId: string;
  readonly shellEnd: TerminalShellEnd;
  readonly agentSession?: AgentCliSession;
}

export interface TerminalShutdownSession {
  readonly windowId: number;
  readonly scope: TerminalScope | null;
  readonly ordinal: number;
  readonly cwd: string | null;
  readonly programRunning: boolean | null;
}

export type TerminalCreateFolders =
  | { readonly projectRoot: string; readonly cwd?: string }
  | { readonly projectRoot: null; readonly cwd: string };

function spawnCwdOf(folders: TerminalCreateFolders): string {
  return folders.projectRoot === null ? folders.cwd : (folders.cwd ?? folders.projectRoot);
}

type TerminalCreateRequest = {
  windowId: number;
  webContents: SendableWebContents;
  scope: TerminalScope | null;
  cols: number;
  rows: number;
  windowsShell?: WindowsTerminalShell;
  launchCommand?: string | TerminalLaunchCommand;
  brainPin?: BrainPin;
  binDirs?: readonly string[];
  codexCommand?: string;
  agentSession?: AgentCliSession;
  signInFile?: string;
} & TerminalCreateFolders;

interface TerminalAddressedRequest {
  windowId: number;
  ptyId: string;
}

interface TerminalAdoptRequest {
  start?: boolean;
  windowId: number;
  ptyId: string;
  webContents: SendableWebContents;
}

interface SessionState {
  pendingCreate: PtyCreateMessage | null;
  cols: number;
  rows: number;
  outbound: string;
  replay: string;
  bracketedPaste: boolean;
  modeScanTail: string;
  flushToken: TimerToken | null;
  staleToken: TimerToken | null;
  pendingBytes: number;
  paused: boolean;
  killRequested: boolean;
  commandRan: boolean;
  sawOutput: boolean;
  relayTraced: boolean;
  spawnedAt: number | null;
  customLabel: string | null;
  ordinal: number | null;
  order: number;
  shellFamily: TerminalShellFamily | null;
  scope: TerminalScope | null;
  folder: string | null;
  cwd: string | null;
  launch: OkTerminalRestartLaunch | null;
  rerunOffered: boolean;
  finalCwd: string | null;
  finalProgramRunning: boolean | null;
  agentSession: AgentCliSession | null;
}

export type AppShutdownCause = 'quit' | 'update-install' | 'relaunch';

type SessionEndOutcome =
  | { reason: 'shell-exit'; exitCode: number | null; signal: number | null }
  | { reason: 'host-exited'; exitCode: number | null }
  | { reason: 'window-closed' }
  | { reason: 'app-shutdown'; cause: AppShutdownCause }
  | { reason: 'cancelled-before-spawn' };

function assertNeverSessionEndOutcome(value: never): never {
  throw new Error(`unhandled session end outcome: ${JSON.stringify(value)}`);
}

interface PtyWindowHandle {
  windowId: number;
  webContents: SendableWebContents;
  utility: PtyUtilityLike;
  sessions: Map<string, SessionState>;
  shutdownToken: TimerToken | null;
  shutdownPromise: Promise<void> | null;
  shutdownResolve: (() => void) | null;
}

function isLiveSession(session: SessionState): boolean {
  return session.pendingCreate === null && !session.killRequested;
}

const DEFAULT_COALESCE_MS = 5;
const DEFAULT_HIGH_WATER = 1024 * 1024;
const DEFAULT_LOW_WATER = 256 * 1024;
const DEFAULT_REPLAY_CAP = 256 * 1024;
const DEFAULT_SHUTDOWN_MS = 2000;
const STALE_RESERVATION_WARN_MS = 30_000;

export const DEFAULT_PTY_COLS = 80;
export const DEFAULT_PTY_ROWS = 24;
const MAX_PTY_DIMENSION = 1000;

const ESC = '\u001b';
const MODE_SCAN_CARRY_MAX_CHARS = 256;
const PRIVATE_MODE_OR_RESET_RE = new RegExp(`${ESC}(?:\\[\\?([0-9;]*)([hl])|c)`, 'g');
const UNTERMINATED_ESCAPE_RE = new RegExp(`^${ESC}(?:\\[[0-?]*[ -/]*)?$`);

function trackBracketedPaste(session: SessionState, data: string): void {
  const scanned = session.modeScanTail + data;
  for (const match of scanned.matchAll(PRIVATE_MODE_OR_RESET_RE)) {
    if (match[2] === undefined) {
      session.bracketedPaste = false;
    } else if ((match[1] ?? '').split(';').includes('2004')) {
      session.bracketedPaste = match[2] === 'h';
    }
  }
  const pending = scanned.slice(scanned.lastIndexOf(ESC));
  session.modeScanTail =
    scanned.includes(ESC) &&
    pending.length <= MODE_SCAN_CARRY_MAX_CHARS &&
    UNTERMINATED_ESCAPE_RE.test(pending)
      ? pending
      : '';
}

export function clampPtyDimension(value: unknown, fallback: number): number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_PTY_DIMENSION
    ? value
    : fallback;
}

function containsCommandSubmit(data: string): boolean {
  return data.includes('\r') || data.includes('\n');
}

export interface TerminalManager {
  create(req: TerminalCreateRequest): OkPtyCreateResult;
  input(req: TerminalAddressedRequest & { data: string }): void;
  resize(req: TerminalAddressedRequest & { cols: number; rows: number }): void;
  kill(req: TerminalAddressedRequest): void;
  drain(req: TerminalAddressedRequest & { bytes: number }): void;
  listSessions(windowId: number, scope: TerminalScope | null): OkPtyListEntry[];
  setSessionMeta(
    req: TerminalAddressedRequest & {
      customLabel?: string | null;
      ordinal?: number;
      launch?: OkTerminalRestartLaunch | null;
      rerunOffered?: boolean;
    },
  ): void;
  setSessionOrder(req: { windowId: number; orderedPtyIds: readonly string[] }): void;
  adoptSession(req: TerminalAdoptRequest): OkPtyAdoptResult;
  noteAppShutdown(cause: AppShutdownCause): void;
  withdrawAppShutdown(): void;
  killForWindow(windowId: number): void;
  killAll(cause: AppShutdownCause): Promise<void>;
}

export function createTerminalManager(deps: TerminalManagerDeps): TerminalManager {
  const coalesceMs = deps.coalesceMs ?? DEFAULT_COALESCE_MS;
  const highWater = deps.highWaterBytes ?? DEFAULT_HIGH_WATER;
  const lowWater = deps.lowWaterBytes ?? DEFAULT_LOW_WATER;
  const replayCap = deps.replayCapBytes ?? DEFAULT_REPLAY_CAP;
  const shutdownMs = deps.shutdownMs ?? DEFAULT_SHUTDOWN_MS;
  const handles = new Map<number, PtyWindowHandle>();
  const pendingShutdowns = new Set<Promise<void>>();
  const tracedUtilityData = new Set<string>();
  let announcedShutdown: AppShutdownCause | null = null;

  function safeKillUtility(handle: PtyWindowHandle): void {
    try {
      handle.utility.kill();
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      if (code !== 'ESRCH') {
        deps.logger?.warn({ event: 'terminal-manager-kill-failed', code: code ?? 'unknown' });
      }
    }
  }

  function reportSessionEnded(
    windowId: number,
    ptyId: string,
    session: SessionState,
    shellEnd: TerminalShellEnd,
  ): void {
    deps.onSessionEnded?.({
      windowId,
      ptyId,
      shellEnd,
      ...(session.agentSession === null ? {} : { agentSession: session.agentSession }),
    });
  }

  function warnPostFailed(event: string, err: unknown, extra?: Record<string, unknown>): void {
    deps.logger?.warn({
      event,
      code: (err as { code?: string } | null)?.code ?? 'unknown',
      ...extra,
    });
  }

  function clearShutdownDeadline(handle: PtyWindowHandle): void {
    if (handle.shutdownToken === null) return;
    deps.clearTimer(handle.shutdownToken);
    handle.shutdownToken = null;
  }

  function finishHostShutdown(handle: PtyWindowHandle, hostEnd: TerminalShellEnd): void {
    clearShutdownDeadline(handle);
    const resolve = handle.shutdownResolve;
    handle.shutdownResolve = null;
    if (resolve === null) return;
    resolve();
    const ended = [...handle.sessions.values()].flatMap((session) =>
      session.ordinal === null ||
      (session.finalCwd === null && session.finalProgramRunning === null)
        ? []
        : [
            {
              windowId: handle.windowId,
              scope: session.scope,
              ordinal: session.ordinal,
              cwd: session.finalCwd,
              programRunning: session.finalProgramRunning,
            },
          ],
    );
    if (ended.length > 0) deps.onShutdownSessions?.(ended);
    for (const [ptyId, session] of handle.sessions) {
      reportSessionEnded(
        handle.windowId,
        ptyId,
        session,
        session.pendingCreate === null ? hostEnd : 'observed',
      );
    }
  }

  function beginHostShutdown(handle: PtyWindowHandle): Promise<void> {
    if (handle.shutdownPromise !== null) return handle.shutdownPromise;
    const shutdownPromise = new Promise<void>((resolve) => {
      handle.shutdownResolve = resolve;
    });
    handle.shutdownPromise = shutdownPromise;
    pendingShutdowns.add(shutdownPromise);
    void shutdownPromise.finally(() => pendingShutdowns.delete(shutdownPromise));
    handle.shutdownToken = deps.setTimer(() => {
      handle.shutdownToken = null;
      deps.logger?.warn({ event: 'terminal-manager-shutdown-deadline' });
      safeKillUtility(handle);
      finishHostShutdown(handle, 'assumed');
    }, shutdownMs);
    try {
      handle.utility.postMessage({ type: 'shutdown' });
    } catch (err) {
      clearShutdownDeadline(handle);
      warnPostFailed('terminal-manager-shutdown-send-failed', err);
      safeKillUtility(handle);
      finishHostShutdown(handle, 'assumed');
    }
    return shutdownPromise;
  }

  function pushData(handle: PtyWindowHandle, ptyId: string, data: string): void {
    if (handle.webContents.isDestroyed?.()) return;
    deps.sendData(handle.webContents, { ptyId, data });
  }

  function pushExit(handle: PtyWindowHandle, payload: OkPtyExit): void {
    if (handle.webContents.isDestroyed?.()) return;
    deps.sendExit(handle.webContents, payload);
  }

  function pushNotice(handle: PtyWindowHandle, payload: OkPtyNotice): void {
    if (handle.webContents.isDestroyed?.()) return;
    deps.sendNotice?.(handle.webContents, payload);
  }

  function deliver(
    windowId: number,
    handle: PtyWindowHandle,
    ptyId: string,
    session: SessionState,
  ): void {
    if (session.outbound.length === 0) return;
    const traceRelay = !session.relayTraced;
    session.relayTraced = true;
    if (handle.webContents.isDestroyed?.()) {
      if (traceRelay) {
        deps.phaseTrace?.mark('main-data-relay-skipped', 'point', { windowId, ptyId });
      }
      return;
    }
    const chunk = session.outbound;
    session.outbound = '';
    if (traceRelay) {
      deps.phaseTrace?.mark('main-data-relay', 'begin', { windowId, ptyId });
      let returned = false;
      try {
        pushData(handle, ptyId, chunk);
        returned = true;
      } finally {
        deps.phaseTrace?.mark('main-data-relay', 'end', { windowId, ptyId, ok: returned });
      }
    } else {
      pushData(handle, ptyId, chunk);
    }
    session.pendingBytes += chunk.length;
    if (!session.paused && !session.killRequested && session.pendingBytes > highWater) {
      handle.utility.postMessage({ type: 'pause', ptyId });
      session.paused = true;
    }
  }

  function flushTick(windowId: number, ptyId: string): void {
    const handle = handles.get(windowId);
    const session = handle?.sessions.get(ptyId);
    if (!handle || !session) return;
    session.flushToken = null;
    deliver(windowId, handle, ptyId, session);
  }

  function scheduleFlush(windowId: number, ptyId: string, session: SessionState): void {
    if (session.flushToken !== null) return;
    session.flushToken = deps.setTimer(() => flushTick(windowId, ptyId), coalesceMs);
  }

  function clearSessionTimers(session: SessionState): void {
    if (session.flushToken !== null) {
      deps.clearTimer(session.flushToken);
      session.flushToken = null;
    }
    if (session.staleToken !== null) {
      deps.clearTimer(session.staleToken);
      session.staleToken = null;
    }
  }

  function asHostMessage(raw: unknown): PtyHostOutgoingMessage | null {
    if (typeof raw !== 'object' || raw === null) return null;
    const m = raw as Record<string, unknown>;
    if (typeof m.ptyId !== 'string' || m.ptyId.length === 0) return null;
    switch (m.type) {
      case 'data':
        return typeof m.data === 'string' ? (raw as PtyHostOutgoingMessage) : null;
      case 'exit':
        return (m.exitCode === undefined || typeof m.exitCode === 'number') &&
          (m.signal === null || typeof m.signal === 'number')
          ? (raw as PtyHostOutgoingMessage)
          : null;
      case 'spawn-error':
        return (m.shellNeverAttached === undefined &&
          ((typeof m.message === 'string' && m.launchFailure === undefined) ||
            (m.message === undefined && isWindowsShellLaunchFailureReason(m.launchFailure)))) ||
          (m.shellNeverAttached === true &&
            m.message === undefined &&
            m.launchFailure === undefined &&
            (m.exitCode === undefined || typeof m.exitCode === 'number'))
          ? (raw as PtyHostOutgoingMessage)
          : null;
      case 'shutdown-state':
        return (m.cwd === undefined || (typeof m.cwd === 'string' && m.cwd.length > 0)) &&
          (m.programRunning === undefined || typeof m.programRunning === 'boolean')
          ? (raw as PtyHostOutgoingMessage)
          : null;
      case 'shell-notice':
        return (m.notice === 'shell-resolved' && isTerminalShellFamily(m.shellFamily)) ||
          (m.notice === 'support-file-degraded' && isTerminalSupportFileNoticeReason(m.reason)) ||
          (m.notice === 'chosen-shell-unavailable' && isWindowsTerminalShell(m.chosenShell))
          ? (raw as PtyHostOutgoingMessage)
          : null;
      default:
        return null;
    }
  }

  function onUtilityMessage(windowId: number, owner: PtyWindowHandle, raw: unknown): void {
    const message = asHostMessage(raw);
    if (message?.type === 'shutdown-state') {
      const session = owner.sessions.get(message.ptyId);
      if (session !== undefined) {
        session.finalCwd = message.cwd ?? null;
        session.finalProgramRunning = message.programRunning ?? null;
      }
      return;
    }
    const handle = handles.get(windowId);
    if (!handle) return;
    if (!message) {
      const m = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : null;
      const rejectedPtyId =
        typeof m?.ptyId === 'string' && m.ptyId.length > 0 ? m.ptyId : undefined;
      const rejectedType = typeof m?.type === 'string' ? m.type : undefined;
      const stranded =
        rejectedType === 'spawn-error' && rejectedPtyId !== undefined
          ? handle.sessions.get(rejectedPtyId)
          : undefined;
      deps.logger?.warn({
        event: 'pty-host-unexpected-message',
        windowId,
        ...(rejectedPtyId === undefined ? {} : { ptyId: rejectedPtyId }),
        ...(rejectedType === undefined ? {} : { rawType: rejectedType }),
        reaped: stranded !== undefined,
      });
      if (rejectedPtyId !== undefined && stranded !== undefined) {
        clearSessionTimers(stranded);
        handle.sessions.delete(rejectedPtyId);
        reportSessionEnded(windowId, rejectedPtyId, stranded, 'observed');
        pushExit(handle, { ptyId: rejectedPtyId, neverStarted: true });
        handle.utility.postMessage({ type: 'kill', ptyId: rejectedPtyId });
      }
      return;
    }
    const session = handle.sessions.get(message.ptyId);
    if (
      message.type === 'data' &&
      deps.phaseTrace !== undefined &&
      !tracedUtilityData.has(message.ptyId)
    ) {
      tracedUtilityData.add(message.ptyId);
      deps.phaseTrace.mark('utility-data-received', 'point', {
        windowId,
        ptyId: message.ptyId,
        currentSession: session !== undefined,
      });
    }
    if (!session) return;

    switch (message.type) {
      case 'data':
        session.sawOutput = true;
        session.outbound += message.data;
        session.replay += message.data;
        trackBracketedPaste(session, message.data);
        if (session.replay.length > replayCap) {
          session.replay = session.replay.slice(session.replay.length - replayCap);
        }
        scheduleFlush(windowId, message.ptyId, session);
        break;
      case 'exit': {
        const { ptyId } = message;
        const exitCode = message.exitCode ?? -1;
        clearSessionTimers(session);
        deliver(windowId, handle, ptyId, session);
        maybeRecordSession(session);
        handle.sessions.delete(ptyId);
        deps.recordShellExit?.({ crashed: false });
        logSessionEnd(windowId, ptyId, session, {
          reason: 'shell-exit',
          exitCode: message.exitCode ?? null,
          signal: message.signal,
        });
        reportSessionEnded(windowId, ptyId, session, 'observed');
        pushExit(handle, { ptyId, exitCode, signal: message.signal });
        break;
      }
      case 'spawn-error': {
        const { ptyId } = message;
        clearSessionTimers(session);
        handle.sessions.delete(ptyId);
        reportSessionEnded(windowId, ptyId, session, 'observed');
        const elapsedMs =
          session.spawnedAt === null ? null : Math.max(0, Date.now() - session.spawnedAt);
        const killRequested = session.killRequested;
        if (message.shellNeverAttached === true) {
          deps.logger?.warn({
            event: 'terminal-manager-spawn-error',
            windowId,
            ptyId,
            shellNeverAttached: true,
            exitCode: message.exitCode ?? null,
            elapsedMs,
            killRequested,
          });
          pushExit(handle, { ptyId, neverStarted: true });
          break;
        }
        deps.logger?.warn({
          event: 'terminal-manager-spawn-error',
          windowId,
          ptyId,
          ...(message.launchFailure === undefined
            ? { message: message.message }
            : { launchFailure: message.launchFailure }),
          elapsedMs,
          killRequested,
        });
        pushExit(
          handle,
          message.launchFailure === undefined
            ? { ptyId, error: message.message, neverStarted: true }
            : { ptyId, launchFailure: message.launchFailure, neverStarted: true },
        );
        break;
      }
      case 'shell-notice':
        if (message.notice === 'shell-resolved') {
          session.shellFamily = message.shellFamily;
          pushNotice(handle, {
            ptyId: message.ptyId,
            notice: message.notice,
            shellFamily: message.shellFamily,
          });
        } else if (message.notice === 'support-file-degraded') {
          pushNotice(handle, {
            ptyId: message.ptyId,
            notice: message.notice,
            reason: message.reason,
          });
        } else {
          pushNotice(handle, {
            ptyId: message.ptyId,
            notice: message.notice,
            chosenShell: message.chosenShell,
          });
        }
        break;
    }
  }

  function onUtilityExit(windowId: number, handle: PtyWindowHandle, code: number | null): void {
    finishHostShutdown(handle, 'observed');
    if (handles.get(windowId) !== handle) return;
    handles.delete(windowId);
    deps.logger?.warn({
      event: 'terminal-manager-host-exited',
      windowId,
      code,
      sessions: handle.sessions.size,
      reserved: [...handle.sessions.values()].filter((s) => s.pendingCreate !== null).length,
    });
    for (const [ptyId, session] of handle.sessions) {
      clearSessionTimers(session);
      if (session.outbound.length > 0) {
        pushData(handle, ptyId, session.outbound);
        session.outbound = '';
      }
      if (session.pendingCreate !== null) {
        pushExit(handle, { ptyId, neverStarted: true, hostExited: true });
      } else {
        maybeRecordSession(session);
        deps.recordShellExit?.({ crashed: !session.killRequested });
        logSessionEnd(windowId, ptyId, session, { reason: 'host-exited', exitCode: code });
        pushExit(handle, { ptyId, exitCode: code ?? 1, signal: null, hostExited: true });
      }
      reportSessionEnded(windowId, ptyId, session, 'observed');
    }
    handle.sessions.clear();
  }

  function endedRoutinely(session: SessionState, outcome: SessionEndOutcome): boolean {
    if (session.killRequested) return true;
    switch (outcome.reason) {
      case 'shell-exit':
        return session.sawOutput && outcome.signal === null;
      case 'host-exited':
        return false;
      case 'window-closed':
      case 'app-shutdown':
      case 'cancelled-before-spawn':
        return true;
      default:
        return assertNeverSessionEndOutcome(outcome);
    }
  }

  function logSessionEnd(
    windowId: number,
    ptyId: string,
    session: SessionState,
    outcome: SessionEndOutcome,
  ): void {
    deps.logger?.[endedRoutinely(session, outcome) ? 'info' : 'warn']?.({
      event: 'terminal-manager-session-exit',
      windowId,
      ptyId,
      ...outcome,
      killRequested: session.killRequested,
      sawOutput: session.sawOutput,
      shellFamily: session.shellFamily,
      uptimeMs: session.spawnedAt === null ? null : Math.max(0, Date.now() - session.spawnedAt),
    });
  }

  function maybeRecordSession(session: SessionState): void {
    if (!session.commandRan) return;
    session.commandRan = false;
    deps.recordTerminalSession?.();
  }

  function ensureHandle(req: TerminalCreateRequest): PtyWindowHandle {
    const existing = handles.get(req.windowId);
    if (existing) {
      existing.webContents = req.webContents;
      return existing;
    }
    const utility = deps.forkPtyHost(req.windowId);
    const handle: PtyWindowHandle = {
      windowId: req.windowId,
      webContents: req.webContents,
      utility,
      sessions: new Map(),
      shutdownToken: null,
      shutdownPromise: null,
      shutdownResolve: null,
    };
    handles.set(req.windowId, handle);
    utility.on('message', (raw) => onUtilityMessage(req.windowId, handle, raw));
    utility.on('exit', (code) => onUtilityExit(req.windowId, handle, code));
    return handle;
  }

  return {
    create(req): OkPtyCreateResult {
      const handle = ensureHandle(req);
      const ptyId = deps.newPtyId();
      const nextOrder =
        handle.sessions.size === 0
          ? 0
          : Math.max(...[...handle.sessions.values()].map((s) => s.order)) + 1;
      const session: SessionState = {
        pendingCreate: {
          type: 'create',
          ptyId,
          cwd: spawnCwdOf(req),
          cols: req.cols,
          rows: req.rows,
          ...(req.launchCommand === undefined ? {} : { launchCommand: req.launchCommand }),
          ...(req.brainPin === undefined ? {} : { brainPin: req.brainPin }),
          ...(req.binDirs === undefined ? {} : { binDirs: req.binDirs }),
          ...(req.codexCommand === undefined ? {} : { codexCommand: req.codexCommand }),
          ...(req.signInFile === undefined ? {} : { signInFile: req.signInFile }),
          ...(req.windowsShell === undefined ? {} : { windowsShell: req.windowsShell }),
        },
        cols: req.cols,
        rows: req.rows,
        outbound: '',
        replay: '',
        bracketedPaste: false,
        modeScanTail: '',
        flushToken: null,
        pendingBytes: 0,
        paused: false,
        killRequested: false,
        commandRan: false,
        sawOutput: false,
        relayTraced: false,
        spawnedAt: null,
        customLabel: null,
        ordinal: null,
        order: nextOrder,
        shellFamily: null,
        scope: req.scope,
        folder: req.projectRoot,
        cwd: req.cwd ?? null,
        launch: null,
        rerunOffered: false,
        finalCwd: null,
        finalProgramRunning: null,
        staleToken: null,
        agentSession: req.agentSession ?? null,
      };
      session.staleToken = deps.setTimer(() => {
        const live = handles.get(req.windowId)?.sessions.get(ptyId);
        if (live === undefined || live.staleToken === null) return;
        live.staleToken = null;
        if (live.pendingCreate === null) return;
        deps.logger?.warn({
          event: 'terminal-manager-stale-reservation',
          windowId: req.windowId,
          ptyId,
        });
      }, STALE_RESERVATION_WARN_MS);
      handle.sessions.set(ptyId, session);
      return { ok: true, ptyId, folder: req.projectRoot };
    },

    input(req): void {
      const handle = handles.get(req.windowId);
      const session = handle?.sessions.get(req.ptyId);
      if (!handle || !session || session.pendingCreate !== null) return;
      if (!session.commandRan && containsCommandSubmit(req.data)) session.commandRan = true;
      handle.utility.postMessage({ type: 'input', ptyId: req.ptyId, data: req.data });
    },

    resize(req): void {
      const handle = handles.get(req.windowId);
      const session = handle?.sessions.get(req.ptyId);
      if (!handle || !session) return;
      session.cols = req.cols;
      session.rows = req.rows;
      if (session.pendingCreate !== null) {
        session.pendingCreate.cols = req.cols;
        session.pendingCreate.rows = req.rows;
        return;
      }
      handle.utility.postMessage({
        type: 'resize',
        ptyId: req.ptyId,
        cols: req.cols,
        rows: req.rows,
      });
    },

    kill(req): void {
      const handle = handles.get(req.windowId);
      const session = handle?.sessions.get(req.ptyId);
      if (!handle || !session) return;
      session.killRequested = true;
      if (session.pendingCreate !== null) {
        clearSessionTimers(session);
        handle.sessions.delete(req.ptyId);
        logSessionEnd(req.windowId, req.ptyId, session, { reason: 'cancelled-before-spawn' });
        reportSessionEnded(req.windowId, req.ptyId, session, 'observed');
        return;
      }
      if (session.paused) {
        session.paused = false;
        session.pendingBytes = 0;
        handle.utility.postMessage({ type: 'resume', ptyId: req.ptyId });
      }
      handle.utility.postMessage({ type: 'kill', ptyId: req.ptyId });
    },

    drain(req): void {
      const handle = handles.get(req.windowId);
      const session = handle?.sessions.get(req.ptyId);
      if (!handle || !session) return;
      session.pendingBytes = Math.max(0, session.pendingBytes - req.bytes);
      if (session.paused && session.pendingBytes < lowWater) {
        handle.utility.postMessage({ type: 'resume', ptyId: req.ptyId });
        session.paused = false;
      }
    },

    listSessions(windowId, scope): OkPtyListEntry[] {
      const handle = handles.get(windowId);
      if (!handle) return [];
      return [...handle.sessions.entries()]
        .filter(([, session]) => isLiveSession(session) && session.scope === scope)
        .sort((a, b) => a[1].order - b[1].order)
        .map(([ptyId, session]) => ({
          ptyId,
          customLabel: session.customLabel,
          ordinal: session.ordinal,
          folder: session.folder,
          ...(session.cwd === null ? {} : { cwd: session.cwd }),
          ...(session.launch === null ? {} : { launch: session.launch }),
          ...(session.rerunOffered ? { rerunOffered: true as const } : {}),
        }));
    },

    setSessionMeta(req): void {
      const session = handles.get(req.windowId)?.sessions.get(req.ptyId);
      if (!session) return;
      if (req.customLabel !== undefined) session.customLabel = req.customLabel;
      if (req.ordinal !== undefined) session.ordinal = req.ordinal;
      if (req.launch !== undefined) session.launch = req.launch;
      if (req.rerunOffered !== undefined) session.rerunOffered = req.rerunOffered;
      if (session.launch === null) session.rerunOffered = false;
    },

    setSessionOrder(req): void {
      const handle = handles.get(req.windowId);
      if (!handle) return;
      let i = 0;
      const listed = new Set(req.orderedPtyIds);
      for (const ptyId of req.orderedPtyIds) {
        const session = handle.sessions.get(ptyId);
        if (session) session.order = i++;
      }
      const rest = [...handle.sessions.entries()]
        .filter(([ptyId]) => !listed.has(ptyId))
        .sort((a, b) => a[1].order - b[1].order);
      for (const [, session] of rest) session.order = i++;
    },

    adoptSession(req): OkPtyAdoptResult {
      const handle = handles.get(req.windowId);
      const session = handle?.sessions.get(req.ptyId);
      if (!handle || !session) return { ok: false, reason: 'unknown-session' };
      if (session.killRequested) {
        deps.logger?.warn({
          event: 'terminal-manager-adopt-killed-session',
          windowId: req.windowId,
          ptyId: req.ptyId,
        });
        return { ok: false, reason: 'unknown-session' };
      }
      if (session.pendingCreate !== null) {
        if (!req.start) {
          deps.logger?.warn({
            event: 'terminal-manager-adopt-unstarted-reservation',
            windowId: req.windowId,
            ptyId: req.ptyId,
          });
          return { ok: false, reason: 'not-started' };
        }
        const message = session.pendingCreate;
        handle.webContents = req.webContents;
        session.pendingCreate = null;
        clearSessionTimers(session);
        const liveCount = [...handle.sessions.values()].filter(isLiveSession).length;
        // STOP: post and return in the same tick; TerminalPanel installs its readiness scanner after this reply, so an await below would let the shell's first output outrun it.
        try {
          handle.utility.postMessage(message);
        } catch (err) {
          handle.sessions.delete(req.ptyId);
          warnPostFailed('terminal-manager-start-failed', err, {
            windowId: req.windowId,
            ptyId: req.ptyId,
          });
          reportSessionEnded(req.windowId, req.ptyId, session, 'observed');
          return { ok: false, reason: 'host-unavailable' };
        }
        session.spawnedAt = Date.now();
        deps.recordConcurrentSessions?.({ count: liveCount });
        return { ok: true, replay: '', cols: session.cols, rows: session.rows };
      }
      clearSessionTimers(session);
      session.outbound = '';
      session.pendingBytes = 0;
      session.paused = false;
      try {
        handle.utility.postMessage({ type: 'resume', ptyId: req.ptyId });
      } catch (err) {
        warnPostFailed('terminal-manager-adopt-resume-failed', err, {
          windowId: req.windowId,
          ptyId: req.ptyId,
        });
        return { ok: false, reason: 'host-unavailable' };
      }
      handle.webContents = req.webContents;
      return {
        ok: true,
        replay: session.bracketedPaste
          ? `${BRACKETED_PASTE_ENABLE_MARKER}${session.replay}`
          : session.replay,
        cols: session.cols,
        rows: session.rows,
        ...(session.shellFamily === null ? {} : { shellFamily: session.shellFamily }),
      };
    },

    noteAppShutdown(cause): void {
      announcedShutdown = cause;
    },

    withdrawAppShutdown(): void {
      announcedShutdown = null;
    },

    killForWindow(windowId): void {
      const handle = handles.get(windowId);
      if (!handle) return;
      let reserved = 0;
      for (const [ptyId, session] of handle.sessions) {
        clearSessionTimers(session);
        maybeRecordSession(session);
        if (session.pendingCreate !== null) reserved += 1;
        else
          logSessionEnd(
            windowId,
            ptyId,
            session,
            announcedShutdown === null
              ? { reason: 'window-closed' }
              : { reason: 'app-shutdown', cause: announcedShutdown },
          );
      }
      if (reserved > 0)
        deps.logger?.warn({ event: 'terminal-manager-reaped-reservations', windowId, reserved });
      handles.delete(windowId);
      void beginHostShutdown(handle);
    },

    async killAll(cause): Promise<void> {
      const shutdowns: Promise<void>[] = [];
      for (const [windowId, handle] of handles) {
        let reserved = 0;
        for (const [ptyId, session] of handle.sessions) {
          clearSessionTimers(session);
          maybeRecordSession(session);
          if (session.pendingCreate !== null) reserved += 1;
          else logSessionEnd(windowId, ptyId, session, { reason: 'app-shutdown', cause });
        }
        if (reserved > 0)
          deps.logger?.warn({ event: 'terminal-manager-reaped-reservations', windowId, reserved });
        shutdowns.push(beginHostShutdown(handle));
      }
      handles.clear();
      shutdowns.push(...pendingShutdowns);
      await Promise.all(shutdowns);
    },
  };
}
