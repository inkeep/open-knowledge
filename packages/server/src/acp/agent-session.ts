import type { ChildProcess } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { setImmediate as nextMacrotask } from 'node:timers/promises';
import {
  client as acpClient,
  methods as acpMethods,
  type ClientConnection,
  type InitializeRequest,
  type InitializeResponse,
  type McpServer,
  ndJsonStream,
  type PermissionOption,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionModeState,
  type SessionNotification,
  type SetSessionConfigOptionResponse,
  type SetSessionModeResponse,
  type ToolCallUpdate,
  type WriteTextFileResponse,
} from '@agentclientprotocol/sdk';
import { ACQUISITION_DETAIL_MAX_CHARS, createDiagnosticStderrCapture } from './diagnostics.ts';
import { hasExited, type ResolvedLaunch, spawnAcpAgent, terminateAgentTree } from './launch.ts';
import type { AcpTerminalSet } from './terminals.ts';

const STDERR_DRAIN_WAIT_MS = 1_000;
const AUTH_REQUIRED_CODE = -32000;

export function settleWithin<T>(
  promise: Promise<T>,
  limitMs: number,
  onTimeout: () => Error,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(onTimeout()), Math.max(0, limitMs));
    timer.unref?.();
  });
  return Promise.race([promise, expiry]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export function settleWhileProgressing<T>(
  promise: Promise<T>,
  limitMs: number,
  stallMs: number,
  lastProgressAt: () => number,
  onTimeout: () => Error,
): Promise<T> {
  const limitEndsAt = performance.now() + limitMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_resolve, reject) => {
    const check = (): void => {
      const endsAt = Math.max(limitEndsAt, lastProgressAt() + stallMs);
      const leftMs = endsAt - performance.now();
      if (leftMs <= 0) {
        reject(onTimeout());
        return;
      }
      timer = setTimeout(check, leftMs);
      timer.unref?.();
    };
    check();
  });
  return Promise.race([promise, expiry]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export function afterEarlierUpdates(): Promise<void> {
  return nextMacrotask();
}

export function settleAfterEarlierUpdates<T>(response: Promise<T>): Promise<T> {
  // UPSTREAM(@agentclientprotocol/sdk@1.1.0): a response settles the moment it is read, while each notification read before it still awaits every registered handler in microtasks; one macrotask lets those finish first, unless the stream has ended, when the SDK abandons them.
  return response.finally(afterEarlierUpdates);
}

export class HandshakeTimeoutError extends Error {
  constructor(limitMs: number) {
    const seconds = Math.max(1, Math.round(limitMs / 1000));
    const inMinutes = seconds >= 120 && seconds % 60 === 0;
    const unit = inMinutes ? 'minutes' : seconds === 1 ? 'second' : 'seconds';
    super(`the agent didn't answer within ${inMinutes ? seconds / 60 : seconds} ${unit}`);
    this.name = 'HandshakeTimeoutError';
  }
}

export class HandshakeWindowSpentError extends Error {
  constructor() {
    super("the agent didn't answer before this attempt ran out of time");
    this.name = 'HandshakeWindowSpentError';
  }
}

export class SessionPrepWindowSpentError extends Error {
  constructor() {
    super('this attempt ran out of time while preparing the session');
    this.name = 'SessionPrepWindowSpentError';
  }
}

export interface HandshakeDeadline {
  readonly remainingMs: () => number;
  readonly onTimeout: () => Error;
  readonly onPrepTimeout?: () => Error;
}

export interface AgentExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface AgentProcessEvents {
  diagnosticLine(line: string): void;
  stderrChunk(chunk: string): void;
  spawnError(err: Error): void;
  exited(exit: AgentExit): void;
}

export interface AgentFileHandlers {
  read(path: string, line: number | null, limit: number | null): Promise<{ content: string }>;
  write(path: string, content: string): Promise<WriteTextFileResponse>;
}

export interface AgentClientHandlers {
  requestPermission(
    toolCall: ToolCallUpdate,
    options: PermissionOption[],
    requestMeta: unknown,
  ): Promise<RequestPermissionResponse>;
  readonly files: AgentFileHandlers | null;
  sessionUpdate(notification: SessionNotification): void;
  activity(): void;
  connectionClosed(failure: { err: unknown } | null): void;
}

export type TerminalCleanupWait = 'awaited' | 'background';

export interface AgentStopOptions {
  readonly graceMs: number;
  readonly terminalCleanup: TerminalCleanupWait;
  readonly onTerminalCleanupFailure: (err: unknown) => void;
}

export type SessionOpenTarget =
  | { readonly kind: 'new'; readonly deadline?: HandshakeDeadline }
  | {
      readonly kind: 'saved';
      readonly sessionId: string;
      readonly deadline: HandshakeDeadline;
      readonly replayStallMs: number;
    };

type SavedSessionMethod = 'session/resume' | 'session/load';

export type SessionOpenMethod = 'session/new' | SavedSessionMethod;

interface SessionOpenParams<T> {
  readonly cwd: string;
  readonly additionalDirectories: string[];
  readonly mcpServers: McpServer[];
  readonly meta: () => Promise<{ _meta?: Record<string, unknown> }>;
  readonly replayStarting: () => void;
  readonly timingStarted: (method: SessionOpenMethod) => void;
  readonly answered: (session: OpenedSession) => T;
}

export type SessionUnsupportedCause = 'additional-directories' | 'no-resume-capability';

export type SessionOpenFailure =
  | { readonly kind: 'unsupported'; readonly cause: SessionUnsupportedCause }
  | { readonly kind: 'auth-required'; readonly err: unknown }
  | { readonly kind: 'rejected'; readonly err: unknown };

export interface OpenedSession {
  readonly method: SessionOpenMethod;
  readonly answeredAt: number;
  readonly sessionId: string;
  readonly modes: SessionModeState | null;
  readonly configOptions: SessionConfigOption[] | null;
}

interface SessionOpenRefusal {
  readonly ok: false;
  readonly failure: SessionOpenFailure;
}

export type SessionOpenResult<T> =
  | { readonly ok: true; readonly session: OpenedSession; readonly answer: T }
  | SessionOpenRefusal;

export function savedSessionMethod(init: InitializeResponse): SavedSessionMethod | null {
  const caps = init.agentCapabilities;
  if (caps?.sessionCapabilities?.resume != null) return 'session/resume';
  return caps?.loadSession === true ? 'session/load' : null;
}

function unsupported(cause: SessionUnsupportedCause): SessionOpenRefusal {
  return { ok: false, failure: { kind: 'unsupported', cause } };
}

export function isAuthRequiredError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: unknown; data?: unknown };
  if (e.code === AUTH_REQUIRED_CODE) return true;
  if (typeof e.data === 'object' && e.data !== null) {
    const kind = (e.data as { errorKind?: unknown }).errorKind;
    if (kind === 'authentication_failed') return true;
  }
  return false;
}

export class AgentSession {
  readonly child: ChildProcess;
  readonly terminals: AcpTerminalSet;
  private connection: ClientConnection | null = null;
  private initialized: InitializeResponse | null = null;
  private openSessionId: string | null = null;
  private lastUpdateAt = Number.NEGATIVE_INFINITY;
  private startup = '';
  private rawStartup = '';
  private capturing = true;
  private readonly processClosed: Promise<void>;
  private stderrDrained: Promise<void> | undefined;

  constructor(child: ChildProcess, terminals: AcpTerminalSet, events: AgentProcessEvents) {
    this.child = child;
    this.terminals = terminals;
    this.processClosed = new Promise<void>((resolveClosed) =>
      child.once('close', () => resolveClosed()),
    );
    const capture = createDiagnosticStderrCapture(
      (line) => {
        if (this.capturing)
          this.startup = `${this.startup}${line}\n`.slice(-ACQUISITION_DETAIL_MAX_CHARS);
        events.diagnosticLine(line);
      },
      (rawLine) => {
        if (this.capturing)
          this.rawStartup = `${this.rawStartup}${rawLine}\n`.slice(-ACQUISITION_DETAIL_MAX_CHARS);
      },
    );
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', capture.write);
    child.stderr?.on('end', capture.end);
    child.stderr?.on('data', (chunk: string) => events.stderrChunk(chunk));
    child.on('error', (err) => events.spawnError(err));
    child.on('exit', (code, signal) => events.exited({ code, signal }));
  }

  get exited(): boolean {
    return hasExited(this.child);
  }

  get conn(): ClientConnection | null {
    return this.connection;
  }

  get init(): InitializeResponse | null {
    return this.initialized;
  }

  get sessionId(): string | null {
    return this.openSessionId;
  }

  get capturingStartup(): boolean {
    return this.capturing;
  }

  get startupStderr(): string {
    return this.startup;
  }

  get rawStartupStderr(): string {
    return this.rawStartup;
  }

  endStartupCapture(): void {
    this.capturing = false;
    this.startup = '';
    this.rawStartup = '';
  }

  drainStderr(): Promise<void> {
    const { child } = this;
    if (
      child.exitCode === null &&
      child.signalCode === null &&
      child.stdout?.readableEnded !== true &&
      child.stdout?.destroyed !== true
    ) {
      return Promise.resolve();
    }
    this.stderrDrained ??= new Promise<void>((resolveDrain) => {
      const timer = setTimeout(resolveDrain, STDERR_DRAIN_WAIT_MS);
      timer.unref();
      void this.processClosed.then(() => {
        clearTimeout(timer);
        resolveDrain();
      });
    });
    return this.stderrDrained;
  }

  connect(handlers: AgentClientHandlers): ClientConnection | null {
    const { stdin, stdout } = this.child;
    if (stdin === null || stdout === null) return null;
    const stream = ndJsonStream(
      Writable.toWeb(stdin),
      Readable.toWeb(stdout) as unknown as ReadableStream<Uint8Array>,
    );
    const { terminals } = this;
    const client = acpClient({ name: 'openknowledge' }).onRequest(
      acpMethods.client.session.requestPermission,
      (ctx) =>
        handlers.requestPermission(ctx.params.toolCall, ctx.params.options, ctx.params._meta),
    );
    const { files } = handlers;
    if (files !== null) {
      client.onRequest(acpMethods.client.fs.readTextFile, (ctx) =>
        files.read(ctx.params.path, ctx.params.line ?? null, ctx.params.limit ?? null),
      );
      client.onRequest(acpMethods.client.fs.writeTextFile, (ctx) =>
        files.write(ctx.params.path, ctx.params.content),
      );
    }
    const conn = client
      .onRequest(acpMethods.client.terminal.create, (ctx) => {
        handlers.activity();
        return terminals.create(ctx.params);
      })
      .onRequest(acpMethods.client.terminal.output, (ctx) => {
        handlers.activity();
        return terminals.output(ctx.params.terminalId);
      })
      .onRequest(acpMethods.client.terminal.waitForExit, (ctx) => {
        handlers.activity();
        return terminals.waitForExit(ctx.params.terminalId);
      })
      .onRequest(acpMethods.client.terminal.kill, async (ctx) => {
        handlers.activity();
        await terminals.kill(ctx.params.terminalId);
        return {};
      })
      .onRequest(acpMethods.client.terminal.release, async (ctx) => {
        handlers.activity();
        await terminals.release(ctx.params.terminalId);
        return {};
      })
      .onNotification(acpMethods.client.session.update, (ctx) => {
        this.lastUpdateAt = performance.now();
        handlers.sessionUpdate(ctx.params);
      })
      .connect(stream);
    this.connection = conn;
    conn.closed.then(
      () => handlers.connectionClosed(null),
      (err: unknown) => handlers.connectionClosed({ err }),
    );
    return conn;
  }

  async initialize(
    request: InitializeRequest,
    deadline?: HandshakeDeadline,
  ): Promise<InitializeResponse> {
    const conn = this.connection;
    if (conn === null) throw new Error('initialize needs a connected agent');
    let init: InitializeResponse;
    if (deadline === undefined) {
      init = await conn.agent.request(acpMethods.agent.initialize, request);
    } else {
      const limitMs = deadline.remainingMs();
      if (limitMs <= 0) throw deadline.onTimeout();
      init = await settleWithin(
        conn.agent.request(acpMethods.agent.initialize, request),
        limitMs,
        deadline.onTimeout,
      );
    }
    this.initialized = init;
    return init;
  }

  async openSession<T>(
    target: SessionOpenTarget,
    params: SessionOpenParams<T>,
  ): Promise<SessionOpenResult<T>> {
    const conn = this.connection;
    const init = this.initialized;
    if (conn === null || init === null) throw new Error('openSession needs an initialized agent');
    const { additionalDirectories } = params;
    if (
      additionalDirectories.length > 0 &&
      init.agentCapabilities?.sessionCapabilities?.additionalDirectories == null
    )
      return unsupported('additional-directories');
    const method: SessionOpenMethod | null =
      target.kind === 'new' ? 'session/new' : savedSessionMethod(init);
    if (method === null) return unsupported('no-resume-capability');
    if (method === 'session/load') params.replayStarting();
    if (target.kind === 'saved') params.timingStarted(method);
    let sessionId: string;
    let response: {
      modes?: SessionModeState | null;
      configOptions?: SessionConfigOption[] | null;
    };
    try {
      const { deadline } = target;
      let metaResult: { _meta?: Record<string, unknown> };
      if (deadline === undefined) {
        metaResult = await params.meta();
      } else {
        const onPrepTimeout = deadline.onPrepTimeout ?? deadline.onTimeout;
        const metaBudgetMs = deadline.remainingMs();
        if (metaBudgetMs <= 0) throw onPrepTimeout();
        metaResult = await settleWithin(params.meta(), metaBudgetMs, onPrepTimeout);
      }
      const request = {
        ...(additionalDirectories.length > 0 ? { additionalDirectories } : {}),
        cwd: params.cwd,
        mcpServers: params.mcpServers,
        ...metaResult,
      };
      if (target.kind === 'new') {
        params.timingStarted(method);
        let created: {
          sessionId: string;
          modes?: SessionModeState | null;
          configOptions?: SessionConfigOption[] | null;
        };
        if (deadline === undefined) {
          created = await conn.agent.request(acpMethods.agent.session.new, request);
        } else {
          const limitMs = deadline.remainingMs();
          if (limitMs <= 0) throw deadline.onTimeout();
          created = await settleWithin(
            conn.agent.request(acpMethods.agent.session.new, request),
            limitMs,
            deadline.onTimeout,
          );
        }
        sessionId = created.sessionId;
        response = created;
      } else {
        sessionId = target.sessionId;
        const saved = { sessionId, ...request };
        const reopen = () =>
          method === 'session/resume'
            ? conn.agent.request(acpMethods.agent.session.resume, saved)
            : conn.agent.request(acpMethods.agent.session.load, saved);
        const { deadline: reopenDeadline, replayStallMs } = target;
        const limitMs = reopenDeadline.remainingMs();
        if (limitMs <= 0) throw reopenDeadline.onTimeout();
        response = await (method === 'session/load'
          ? settleWhileProgressing(
              reopen(),
              limitMs,
              replayStallMs,
              () => this.lastUpdateAt,
              reopenDeadline.onTimeout,
            )
          : settleWithin(reopen(), limitMs, reopenDeadline.onTimeout));
      }
    } catch (err) {
      return {
        ok: false,
        failure: { kind: isAuthRequiredError(err) ? 'auth-required' : 'rejected', err },
      };
    }
    this.openSessionId = sessionId;
    const session: OpenedSession = {
      method,
      answeredAt: performance.now(),
      sessionId,
      modes: response.modes ?? null,
      configOptions: response.configOptions ?? null,
    };
    return { ok: true, session, answer: params.answered(session) };
  }

  async setMode(modeId: string): Promise<SetSessionModeResponse> {
    const { conn, sessionId } = this.openedSession();
    return conn.agent.request(acpMethods.agent.session.setMode, { sessionId, modeId });
  }

  async setConfigOption(
    configId: string,
    value: string | boolean,
  ): Promise<SetSessionConfigOptionResponse> {
    const { conn, sessionId } = this.openedSession();
    return conn.agent.request(
      acpMethods.agent.session.setConfigOption,
      typeof value === 'boolean'
        ? { sessionId, configId, type: 'boolean', value }
        : { sessionId, configId, value },
    );
  }

  private openedSession(): { conn: ClientConnection; sessionId: string } {
    const conn = this.connection;
    const sessionId = this.openSessionId;
    if (conn === null || sessionId === null) throw new Error('the agent has no open session');
    return { conn, sessionId };
  }

  async stop(opts: AgentStopOptions): Promise<boolean> {
    try {
      this.connection?.close();
    } catch {}
    const termination = terminateAgentTree(this.child, { graceMs: opts.graceMs });
    const cleanup = this.terminals.disposeAll().catch(opts.onTerminalCleanupFailure);
    const [dead] = await Promise.all([
      termination,
      opts.terminalCleanup === 'awaited' ? cleanup : undefined,
    ]);
    return dead;
  }
}

export function spawnAgentSession(
  launch: ResolvedLaunch,
  cwd: string,
  terminals: AcpTerminalSet,
  events: AgentProcessEvents,
): AgentSession {
  const child = launch.kind === 'npx' ? spawnAcpAgent(launch) : spawnAcpAgent(launch, cwd);
  return new AgentSession(child, terminals, events);
}
