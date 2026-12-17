import { chmodSync, lstatSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { z } from 'zod';
import {
  CloudAuthError,
  type CloudAuthErrorCode,
  CloudAuthErrorCodeSchema,
} from '../../cloud-auth/errors.ts';
import { checkTokenEndpoint, prepareTokenEndpoint } from '../../cloud-token-endpoint.ts';
import { recordOf } from '../../cloud-token-protocol.ts';
import { isProcessAlive } from '../../process-alive.ts';
import {
  type DiscoveryReadFailure,
  type GatewayDiscovery,
  type GatewayLockJudgement,
  heldByItsProcess,
  inspectGatewayRecord,
} from '../gateway/discovery.ts';
import {
  acceptsGatewayService,
  GATEWAY_CONFLICT,
  GatewayConflictError,
  type GatewayExpectation,
  type GatewayIdentity,
  gatewayBearer,
  gatewayIdentitySchema,
  proveGatewayOwnerOverHttp,
} from '../gateway/owner-proof.ts';
import { readGatewayToken } from '../gateway/token.ts';
import type { BackgroundHostPaths } from '../paths.ts';
import {
  brainEvent,
  brainMessage,
  brainProgress,
  brainReply,
  canonicalKind,
  EarlierBrainNameError,
  fromBrainParams,
  toBrainRequest,
} from './brain-wire-names.ts';
import { ControlError, type ControlErrorCode, type ControlProtocolRange } from './control-error.ts';
import type { CallAdmission, CallOutcome } from './holds.ts';

export { CONTROL_ERROR_CODES, ControlError, type ControlErrorCode } from './control-error.ts';

export const CONTROL_PROTOCOL_VERSION = 4;
const CONTROL_MIN_PROTOCOL_VERSION = 4;
export const CONTROL_MAX_FRAME_BYTES = 256 * 1024;

const CLIENT_KINDS = ['app', 'cli', 'tray', 'pipe'] as const;
export type ControlClientKind = (typeof CLIENT_KINDS)[number];

function isClientKind(value: unknown): value is ControlClientKind {
  return CLIENT_KINDS.some((kind) => kind === value);
}

const CONTROL_TOPICS = ['folders', 'gateway', 'menu', 'notifications', 'settings'] as const;
export type ControlTopic = (typeof CONTROL_TOPICS)[number];

function isControlTopic(value: unknown): value is ControlTopic {
  return CONTROL_TOPICS.some((topic) => topic === value);
}
const controlHelloSchema = z.object({
  protocol: z.number().int(),
  pid: z.number().int().positive(),
  port: z.number().int().nonnegative(),
  version: z.string(),
  host: z.enum(['app', 'cli']),
});
export type ControlHello = Readonly<z.infer<typeof controlHelloSchema>> & Partial<GatewayIdentity>;

type ControlPayload = Record<string, unknown>;

interface ControlFailure {
  readonly code: ControlErrorCode;
  readonly message: string;
  readonly accepts?: ControlProtocolRange;
  readonly reason?: CloudAuthErrorCode;
}

interface ControlErrorReply {
  readonly id: number | null;
  readonly ok: false;
  readonly error: ControlFailure;
}

type ControlFrame =
  | { readonly id: number; readonly kind: string; readonly params: ControlPayload }
  | { readonly progressOf: number; readonly progress: ControlPayload }
  | { readonly id: number; readonly ok: true; readonly result: unknown }
  | ControlErrorReply
  | { readonly topic: ControlTopic; readonly event: ControlPayload }
  | { readonly ask: string; readonly kind: string; readonly params: ControlPayload }
  | { readonly replyTo: string; readonly result: unknown };

export class LostControlCall extends ControlError {
  readonly delivery: 'unsent' | 'possibly-applied';
  constructor(delivery: 'unsent' | 'possibly-applied', message: string) {
    super('failed', message);
    this.delivery = delivery;
  }
}
class ControlUnansweredError extends LostControlCall {}

const UNANSWERED_CONNECT_CODES = new Set(['ECONNREFUSED', 'EAGAIN']);

function isUnanswered(error: unknown): boolean {
  if (error instanceof ControlUnansweredError) return true;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && UNANSWERED_CONNECT_CODES.has(code);
}

export interface ControlConnection {
  readonly id: number;
  readonly client: ControlClientKind;
  readonly version?: string;
  readonly topics: ReadonlySet<ControlTopic>;
  ask(kind: string, params: Record<string, unknown>): Promise<unknown>;
}

export type ControlProgress = (progress: Record<string, unknown>) => void;

export type ControlHandler = (
  params: Record<string, unknown>,
  connection: ControlConnection,
  progress: ControlProgress,
) => unknown | Promise<unknown>;

export interface ControlServerOptions {
  readonly hello: () => Omit<ControlHello, 'protocol'>;
  readonly handlers: Readonly<Record<string, ControlHandler>>;
  readonly onConnectionClosed?: (connection: ControlConnection) => void;
  readonly onTopicsChanged?: (connection: ControlConnection) => void;
  readonly admit?: (kind: string, connection: ControlConnection) => CallAdmission | undefined;
  readonly log?: (message: string) => void;
}

export interface ControlServer {
  readonly server: Server;
  publish(topic: ControlTopic, event: Record<string, unknown>): number;
  connections(): readonly ControlConnection[];
  close(): Promise<void>;
}

const RESERVED_KINDS = new Set(['hello', 'subscribe']);

const SHOWN_VALUE_MAX = 64;

function shown(value: unknown): string {
  const text = Array.isArray(value)
    ? 'an array'
    : typeof value === 'object' && value !== null
      ? 'an object'
      : String(value);
  return text.length > SHOWN_VALUE_MAX ? `${text.slice(0, SHOWN_VALUE_MAX)}…` : text;
}

function readLines(socket: Socket, onLine: (line: string) => void, onOverflow: () => void): void {
  let pending = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    pending = Buffer.concat([pending, chunk]);
    let newline = pending.indexOf(10);
    while (newline >= 0) {
      const line = pending.subarray(0, newline).toString('utf8');
      pending = pending.subarray(newline + 1);
      if (line.trim().length > 0) onLine(line);
      newline = pending.indexOf(10);
    }
    if (pending.length > CONTROL_MAX_FRAME_BYTES) onOverflow();
  });
}

interface WriteOutcome {
  readonly refused: boolean;
  readonly bytes: number;
}

function frameLine(frame: ControlFrame): string {
  return `${JSON.stringify(frame)}\n`;
}

export function controlEventBytes(topic: ControlTopic, event: Record<string, unknown>): number {
  return Buffer.byteLength(frameLine({ topic, event }));
}

function writeLine(
  socket: Socket,
  frame: ControlFrame,
  written?: (outcome: WriteOutcome) => void,
  flushed?: (error?: Error | null) => void,
): void {
  if (socket.destroyed) return;
  const line = frameLine(frame);
  const bytes = Buffer.byteLength(line);
  const refused = bytes > CONTROL_MAX_FRAME_BYTES;
  if (refused)
    socket.write(
      `${JSON.stringify(errorReply('id' in frame ? frame.id : null, 'failed', 'Reply too large.'))}\n`,
      flushed,
    );
  else socket.write(line, flushed);
  written?.({ refused, bytes });
}

function errorReply(
  id: number | null,
  code: ControlErrorCode,
  message: string,
  accepts?: ControlProtocolRange,
  reason?: CloudAuthErrorCode,
): ControlErrorReply {
  return {
    id,
    ok: false,
    error: {
      code,
      message,
      ...(accepts === undefined ? {} : { accepts }),
      ...(reason === undefined ? {} : { reason }),
    },
  };
}

function protocolRange(value: unknown): ControlProtocolRange | 'unreadable' | undefined {
  if (value === undefined) return undefined;
  if (!recordOf(value)) return 'unreadable';
  const { min, max } = value;
  return typeof min === 'number' &&
    Number.isInteger(min) &&
    typeof max === 'number' &&
    Number.isInteger(max) &&
    min <= max
    ? { min, max }
    : 'unreadable';
}

export async function serveControlSocket(
  paths: Pick<BackgroundHostPaths, 'home' | 'controlSocketPath'>,
  options: ControlServerOptions,
): Promise<ControlServer> {
  const path = paths.controlSocketPath;
  await prepareTokenEndpoint(paths.home, path);
  const live = new Map<Socket, ConnectionState>();
  const oversized = new Set<string>();
  let nextConnectionId = 1;

  interface ConnectionState {
    readonly connection: ControlConnection & {
      client: ControlClientKind;
      version?: string;
    };
    readonly topics: Set<ControlTopic>;
    greeted: boolean;
    readonly asks: Map<string, (value: unknown) => void>;
  }

  const server = createServer((socket) => {
    const topics = new Set<ControlTopic>();
    const asks = new Map<string, (value: unknown) => void>();
    let nextAsk = 1;
    const state: ConnectionState = {
      topics,
      greeted: false,
      asks,
      connection: {
        id: nextConnectionId++,
        client: 'cli',
        topics,
        ask: (kind, params) =>
          new Promise((resolve) => {
            if (socket.destroyed) return resolve(null);
            const askId = `h${nextAsk++}`;
            asks.set(askId, resolve);
            writeLine(socket, { ask: askId, kind, params });
          }),
      },
    };
    live.set(socket, state);
    const closed = () => {
      if (!live.delete(socket)) return;
      for (const resolve of asks.values()) resolve(null);
      asks.clear();
      options.onConnectionClosed?.(state.connection);
    };
    socket.on('error', closed);
    socket.once('close', closed);
    readLines(
      socket,
      (line) => {
        void handleLine(socket, state, line);
      },
      () => {
        writeLine(socket, errorReply(null, 'bad-request', 'Frame too large.'));
        socket.destroy();
      },
    );
  });

  async function handleLine(socket: Socket, state: ConnectionState, line: string): Promise<void> {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return writeLine(socket, errorReply(null, 'bad-request', 'Malformed JSON.'));
    }
    if (!recordOf(message))
      return writeLine(socket, errorReply(null, 'bad-request', 'Not an object.'));
    if (typeof message.replyTo === 'string') {
      const resolve = state.asks.get(message.replyTo);
      if (resolve) {
        state.asks.delete(message.replyTo);
        resolve(message.result ?? null);
      }
      return;
    }
    const { id, kind, params } = message;
    if (typeof id !== 'number' || typeof kind !== 'string' || !recordOf(params))
      return writeLine(
        socket,
        errorReply(
          typeof id === 'number' ? id : null,
          'bad-request',
          'Missing id, kind or params.',
        ),
      );
    if (kind === 'hello') {
      if (
        typeof params.protocol !== 'number' ||
        !Number.isInteger(params.protocol) ||
        params.protocol < CONTROL_MIN_PROTOCOL_VERSION ||
        params.protocol > CONTROL_PROTOCOL_VERSION
      )
        return writeLine(
          socket,
          errorReply(
            id,
            'unsupported',
            `Protocol ${shown(params.protocol)} is not supported; this host accepts ${CONTROL_MIN_PROTOCOL_VERSION} through ${CONTROL_PROTOCOL_VERSION}.`,
            { min: CONTROL_MIN_PROTOCOL_VERSION, max: CONTROL_PROTOCOL_VERSION },
          ),
        );
      if (!isClientKind(params.client))
        return writeLine(
          socket,
          errorReply(id, 'unsupported', `Client ${shown(params.client)} is not supported.`),
        );
      state.connection.client = params.client;
      if (typeof params.version === 'string') state.connection.version = params.version;
      state.greeted = true;
      return writeLine(socket, {
        id,
        ok: true,
        result: { protocol: CONTROL_PROTOCOL_VERSION, ...options.hello() },
      });
    }
    if (!state.greeted)
      return writeLine(socket, errorReply(id, 'bad-request', 'Send hello first.'));
    if (kind === 'subscribe') {
      const requested = Array.isArray(params.topics) ? params.topics : [];
      const held = state.topics.size;
      for (const topic of requested) if (isControlTopic(topic)) state.topics.add(topic);
      writeLine(socket, { id, ok: true, result: { topics: [...state.topics] } });
      if (state.topics.size > held) options.onTopicsChanged?.(state.connection);
      return;
    }
    const operation = canonicalKind(kind);
    const handler =
      operation === undefined ||
      RESERVED_KINDS.has(operation) ||
      !Object.hasOwn(options.handlers, operation)
        ? undefined
        : options.handlers[operation];
    if (operation === undefined || !handler)
      return writeLine(socket, errorReply(id, 'unsupported', `Unknown request ${kind}.`));
    let held: CallAdmission | undefined;
    try {
      held = options.admit?.(operation, state.connection);
    } catch (error) {
      if (!(error instanceof ControlError)) throw error;
      return writeLine(socket, errorReply(id, error.code, error.message));
    }
    const letGo = (outcome: CallOutcome) => {
      if (held === undefined) return;
      const release = held;
      held = undefined;
      socket.off('close', lost);
      release(outcome);
    };
    const lost = () => letGo('lost');
    const answered = (error?: Error | null) => letGo(error ? 'lost' : 'answered');
    if (held !== undefined) socket.once('close', lost);
    try {
      const operationParams = fromBrainParams(operation, params);
      const result = await handler(operationParams, state.connection, (progress) =>
        writeLine(socket, {
          progressOf: id,
          progress: brainProgress(operation, progress, true),
        }),
      );
      writeLine(
        socket,
        { id, ok: true, result: brainReply(operation, result ?? null, true) },
        ({ refused, bytes }) => {
          if (!refused) {
            if (oversized.delete(kind))
              options.log?.(`control reply to ${kind} fits again at ${bytes} bytes`);
            return;
          }
          if (!oversized.has(kind))
            options.log?.(
              `control reply to ${kind} is ${bytes} bytes, over the ${CONTROL_MAX_FRAME_BYTES}-byte limit; the client was sent "Reply too large." instead, and later replies to ${kind} that are too large are not logged until one fits`,
            );
          oversized.add(kind);
        },
        answered,
      );
    } catch (error) {
      if (error instanceof EarlierBrainNameError)
        return writeLine(socket, errorReply(id, 'bad-request', error.message), undefined, answered);
      if (error instanceof ControlError)
        return writeLine(
          socket,
          errorReply(
            id,
            error.code,
            brainMessage(operation, error.message, params),
            undefined,
            error.reason,
          ),
          undefined,
          answered,
        );
      writeLine(
        socket,
        errorReply(
          id,
          'failed',
          error instanceof Error ? error.message : String(error),
          undefined,
          error instanceof CloudAuthError ? error.code : undefined,
        ),
        undefined,
        answered,
      );
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      try {
        if (process.platform !== 'win32') {
          const stat = lstatSync(path);
          if (!stat.isSocket() || stat.uid !== process.geteuid?.())
            throw new ControlError('failed', 'Control socket ownership is unsafe.');
          chmodSync(path, 0o600);
        }
        server.off('error', reject);
        resolve();
      } catch (error) {
        server.close(() => reject(error));
      }
    });
  });

  return {
    server,
    publish(topic, event) {
      let written = 0;
      for (const [socket, state] of live)
        if (state.greeted && state.topics.has(topic))
          writeLine(socket, { topic, event: brainEvent(topic, event, true) }, ({ refused }) => {
            if (!refused) written += 1;
          });
      return written;
    },
    connections: () => [...live.values()].map((state) => state.connection),
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of live.keys()) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

interface ControlRequestOptions {
  readonly timeoutMs?: number;
  readonly onProgress?: (progress: unknown) => void;
}

export interface ControlClient {
  readonly hello: ControlHello;
  request(
    kind: string,
    params?: Record<string, unknown>,
    options?: ControlRequestOptions,
  ): Promise<unknown>;
  subscribe(
    topics: readonly ControlTopic[],
    onEvent: (topic: ControlTopic, event: Record<string, unknown>) => void,
  ): Promise<void>;
  answer(handler: (kind: string, params: Record<string, unknown>) => unknown): void;
  onClose(listener: () => void): void;
  close(): void;
}

export type DrainParams = { readonly replacing?: true };

export interface ControlDrainClient extends Pick<ControlClient, 'hello' | 'onClose' | 'close'> {
  request(
    kind: 'drain',
    params: DrainParams,
    options: { readonly timeoutMs: number },
  ): Promise<unknown>;
}

interface ControlClientOptions {
  readonly client: ControlClientKind;
  readonly version: string;
  readonly timeoutMs?: number;
}

export const CONTROL_LIVENESS_PROBE_MS = 15_000;
export const CONTROL_LIVENESS_TIMEOUT_MS = 10_000;

export function watchControlLiveness(
  client: Pick<ControlClient, 'request' | 'onClose' | 'close'>,
  onUnanswered: (cause: string) => void,
  timing: { readonly probeMs?: number; readonly timeoutMs?: number } = {},
): void {
  const timeoutMs = timing.timeoutMs ?? CONTROL_LIVENESS_TIMEOUT_MS;
  let probing = false;
  const probe = setInterval(() => {
    if (probing) return;
    probing = true;
    client
      .request('processes', {}, { timeoutMs })
      .then(
        () => undefined,
        (error: unknown) => {
          if (!isUnanswered(error)) return;
          clearInterval(probe);
          onUnanswered(error instanceof Error ? error.message : String(error));
          client.close();
        },
      )
      .finally(() => {
        probing = false;
      });
  }, timing.probeMs ?? CONTROL_LIVENESS_PROBE_MS);
  probe.unref?.();
  client.onClose(() => clearInterval(probe));
}

export async function connectControlSocket(
  path: string,
  options: ControlClientOptions,
): Promise<ControlClient> {
  return connectAtProtocol(path, options, CONTROL_PROTOCOL_VERSION);
}

async function connectAtProtocol(
  path: string,
  options: ControlClientOptions,
  protocol: number,
): Promise<ControlClient> {
  const socket = connect(path);
  const timeoutMs = options.timeoutMs ?? 2000;
  const waiting = new Map<
    number,
    {
      resolve(value: unknown): void;
      reject(error: Error): void;
      readonly progress: ControlRequestOptions['onProgress'];
    }
  >();
  const listeners: ((topic: ControlTopic, event: Record<string, unknown>) => void)[] = [];
  const closeListeners: (() => void)[] = [];
  let answerer: ((kind: string, params: Record<string, unknown>) => unknown) | undefined;
  const questionsBeforeAnswerer: (() => void)[] = [];
  const holdsQuestionsUntilAnswerer = options.client === 'app';
  let nextId = 1;

  const failAll = (error: Error) => {
    for (const entry of waiting.values())
      entry.reject(new LostControlCall('possibly-applied', error.message));
    waiting.clear();
  };
  socket.once('close', () => {
    failAll(new ControlError('failed', 'Control socket closed.'));
    for (const listener of closeListeners) listener();
  });
  socket.on('error', (error) => failAll(error));
  readLines(
    socket,
    (line) => {
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (!recordOf(message)) return;
      if ('topic' in message) {
        const { topic, event } = message;
        if (isControlTopic(topic) && recordOf(event))
          for (const listener of listeners) listener(topic, brainEvent(topic, event, false));
        return;
      }
      if (typeof message.ask === 'string') {
        const askId = message.ask;
        const kind = String(message.kind);
        const params = recordOf(message.params) ? message.params : {};
        const reply = () =>
          Promise.resolve()
            .then(() => (answerer ? answerer(kind, params) : null))
            .then(
              (result) => writeLine(socket, { replyTo: askId, result: result ?? null }),
              () => writeLine(socket, { replyTo: askId, result: null }),
            );
        if (answerer === undefined && holdsQuestionsUntilAnswerer)
          questionsBeforeAnswerer.push(reply);
        else reply();
        return;
      }
      if (typeof message.progressOf === 'number') {
        waiting.get(message.progressOf)?.progress?.(message.progress);
        return;
      }
      if (typeof message.id !== 'number') return;
      const entry = waiting.get(message.id);
      if (!entry) return;
      waiting.delete(message.id);
      if (message.ok === true) entry.resolve(message.result);
      else {
        const error = recordOf(message.error) ? message.error : {};
        entry.reject(
          new ControlError(
            (typeof error.code === 'string' ? error.code : 'failed') as ControlErrorCode,
            typeof error.message === 'string' ? error.message : 'Request failed.',
            protocolRange(error.accepts),
            CloudAuthErrorCodeSchema.safeParse(error.reason).data,
          ),
        );
      }
    },
    () => socket.destroy(),
  );

  const request = (
    kind: string,
    params: Record<string, unknown> = {},
    limits: ControlRequestOptions = {},
  ) =>
    new Promise<unknown>((resolve, reject) => {
      if (socket.destroyed) return reject(new LostControlCall('unsent', 'Control socket closed.'));
      const id = nextId++;
      const timer =
        limits.timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              waiting.delete(id);
              reject(
                new ControlUnansweredError(
                  'possibly-applied',
                  `No reply to ${kind} within ${(limits.timeoutMs ?? 0) / 1000} seconds.`,
                ),
              );
            }, limits.timeoutMs);
      const onProgress = limits.onProgress;
      waiting.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(brainReply(kind, value, false));
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        progress:
          onProgress &&
          ((progress: unknown) =>
            onProgress(recordOf(progress) ? brainProgress(kind, progress, false) : progress)),
      });
      const wire = toBrainRequest(kind, params);
      writeLine(socket, { id, kind: wire.kind, params: wire.params });
    });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new ControlUnansweredError('unsent', 'Control socket did not answer.'));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

  const greeting = await Promise.race([
    request('hello', {
      protocol,
      client: options.client,
      version: options.version,
    }),
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new ControlUnansweredError('possibly-applied', 'Hello timed out.')),
        timeoutMs,
      ).unref(),
    ),
  ]).catch((error: unknown) => {
    socket.destroy();
    throw error;
  });
  const hello = controlHelloSchema.safeParse(greeting);
  const identity = gatewayIdentitySchema.safeParse(greeting);
  if (!hello.success || hello.data.protocol < protocol) {
    socket.destroy();
    throw new ControlError('failed', 'Malformed hello.');
  }

  return {
    hello: { ...hello.data, ...identity.data },
    request,
    async subscribe(topics, onEvent) {
      listeners.push(onEvent);
      await request('subscribe', { topics });
    },
    answer(handler) {
      answerer = handler;
      for (const reply of questionsBeforeAnswerer.splice(0)) reply();
    },
    onClose(listener) {
      closeListeners.push(listener);
    },
    close() {
      socket.end();
      socket.destroy();
    },
  };
}

export const GATEWAY_OWNER_FAILURES = [
  'different-control-socket',
  'unsafe-control-socket',
  'control-failure',
  'control-unanswered',
  'unsupported-control-protocol',
  'different-owner',
] as const;
export type GatewayOwnerFailure = (typeof GATEWAY_OWNER_FAILURES)[number];

type GatewayOwnerState =
  | {
      readonly kind: 'owner';
      readonly discovery: GatewayDiscovery;
      readonly control: ControlClient;
      readonly identity?: GatewayIdentity;
    }
  | { readonly kind: 'none' }
  | { readonly kind: 'stopping'; readonly pid: number }
  | { readonly kind: 'too-new'; readonly version: number; readonly pid: number }
  | {
      readonly kind: 'too-new';
      readonly version: null;
      readonly pid: number;
      readonly cause: string;
    }
  | {
      readonly kind: 'unverified';
      readonly pid: number;
      readonly cause: string;
      readonly category: GatewayOwnerFailure;
      readonly olderProtocol?: true;
    };

const NO_OWNER: GatewayOwnerState = { kind: 'none' };

type GatewayOwnerPaths = Pick<
  BackgroundHostPaths,
  'home' | 'discoveryPath' | 'tokenPath' | 'controlSocketPath'
>;

type GatewayCheckOptions<Verdict> = ControlClientOptions & {
  readonly lock: GatewayLockJudgement<Verdict>;
  readonly expectation?: GatewayExpectation | undefined;
};

type GatewayReplacementOwnerState =
  | GatewayOwnerState
  | {
      readonly kind: 'older-owner';
      readonly discovery: GatewayDiscovery;
      readonly control: ControlDrainClient;
    };

export function inspectGatewayOwner<Verdict>(
  paths: GatewayOwnerPaths,
  options: GatewayCheckOptions<Verdict> & {
    readonly reportReadFailure: boolean;
    readonly readWhileDraining?: boolean;
  },
): Promise<GatewayOwnerState | DiscoveryReadFailure>;
export function inspectGatewayOwner<Verdict>(
  paths: GatewayOwnerPaths,
  options: GatewayCheckOptions<Verdict> & { readonly allowOlderProtocolForDrain: boolean },
): Promise<GatewayReplacementOwnerState>;
export function inspectGatewayOwner<Verdict>(
  paths: GatewayOwnerPaths,
  options: GatewayCheckOptions<Verdict> & { readonly readWhileDraining?: boolean },
): Promise<GatewayOwnerState>;
export async function inspectGatewayOwner<Verdict>(
  paths: GatewayOwnerPaths,
  options: GatewayCheckOptions<Verdict> & {
    readonly reportReadFailure?: boolean;
    readonly allowOlderProtocolForDrain?: boolean;
    readonly readWhileDraining?: boolean;
  },
): Promise<GatewayReplacementOwnerState | DiscoveryReadFailure> {
  const listed = inspectGatewayRecord(paths, options.expectation !== undefined);
  if (listed.kind === 'read-failure') {
    if (options.reportReadFailure) return listed;
    if (options.expectation) throw new GatewayConflictError(new Error(listed.message));
    return NO_OWNER;
  }
  if (listed.kind !== 'host') return listed;
  const discovery = listed.discovery;
  if (!isProcessAlive(discovery.pid)) return NO_OWNER;
  const ifHeld = (answer: GatewayOwnerState): GatewayOwnerState =>
    heldByItsProcess(discovery, options.lock) ? answer : NO_OWNER;
  if (discovery.draining === true && options.readWhileDraining !== true)
    return ifHeld({ kind: 'stopping', pid: discovery.pid });
  const unverified = (category: GatewayOwnerFailure, cause: string): GatewayOwnerState =>
    ifHeld({ kind: 'unverified', pid: discovery.pid, cause, category });
  if (discovery.controlSocket !== paths.controlSocketPath)
    return unverified(
      'different-control-socket',
      'Its discovery record names a different control socket.',
    );
  try {
    checkTokenEndpoint(paths.home, paths.controlSocketPath);
  } catch (error) {
    return unverified(
      'unsafe-control-socket',
      `Its control socket is not safe to use: ${errorText(error)}`,
    );
  }
  let control: ControlClient;
  let olderProtocol = false;
  try {
    control = await connectControlSocket(paths.controlSocketPath, options);
  } catch (error) {
    if (!(error instanceof ControlError && error.code === 'unsupported'))
      return unverified(
        isUnanswered(error) ? 'control-unanswered' : 'control-failure',
        errorText(error),
      );
    const refusal = readRefusal(error.accepts, options.client);
    const older = olderProtocolOf(error.accepts);
    if (!options.allowOlderProtocolForDrain || older === undefined) {
      if (refusal.newer)
        return { kind: 'too-new', version: null, pid: discovery.pid, cause: refusal.cause };
      return older === undefined
        ? unverified('unsupported-control-protocol', refusal.cause)
        : ifHeld({
            kind: 'unverified',
            pid: discovery.pid,
            cause: refusal.cause,
            category: 'unsupported-control-protocol',
            olderProtocol: true,
          });
    }
    try {
      control = await connectAtProtocol(paths.controlSocketPath, options, older);
    } catch (error) {
      return unverified('unsupported-control-protocol', errorText(error));
    }
    if (control.hello.protocol !== older) {
      control.close();
      return unverified('unsupported-control-protocol', refusal.cause);
    }
    olderProtocol = true;
  }
  if (control.hello.pid !== discovery.pid || control.hello.port !== discovery.port) {
    control.close();
    return unverified(
      'different-owner',
      'Its control socket answered for a different host process.',
    );
  }
  if (options.expectation) {
    const owner = gatewayIdentitySchema.safeParse(control.hello);
    if (
      olderProtocol ||
      !owner.success ||
      !acceptsGatewayService(owner.data, options.expectation) ||
      (options.client === 'cli' && owner.data.buildId !== options.expectation.buildId)
    ) {
      control.close();
      return {
        kind: 'unverified',
        pid: discovery.pid,
        category: 'different-owner',
        cause: GATEWAY_CONFLICT,
      };
    }
    return { kind: 'owner', discovery, control, identity: owner.data };
  }
  if (olderProtocol) {
    control.answer(() => null);
    return {
      kind: 'older-owner',
      discovery,
      control: {
        hello: control.hello,
        request: (_kind, params, limits) => control.request('drain', params, limits),
        onClose: (listener) => control.onClose(listener),
        close: () => control.close(),
      },
    };
  }
  return { kind: 'owner', discovery, control };
}

function olderProtocolOf(
  accepts: ControlProtocolRange | 'unreadable' | undefined,
): number | undefined {
  if (accepts === undefined || accepts === 'unreadable') return undefined;
  return accepts.min >= 1 && accepts.max >= accepts.min && accepts.max < CONTROL_PROTOCOL_VERSION
    ? accepts.max
    : undefined;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readRefusal(
  accepts: ControlProtocolRange | 'unreadable' | undefined,
  client: ControlClientKind,
): { readonly newer: boolean; readonly cause: string } {
  if (accepts === 'unreadable')
    return {
      newer: false,
      cause: `It refused the hello this build sent (client ${client}, control protocol ${CONTROL_PROTOCOL_VERSION}) with a protocol range this build cannot read.`,
    };
  if (accepts === undefined)
    return {
      newer: false,
      cause: `It refused the hello this build sent (client ${client}, control protocol ${CONTROL_PROTOCOL_VERSION}) and sent no protocol range.`,
    };
  const range = `control protocols ${accepts.min} through ${accepts.max}`;
  if (accepts.min > CONTROL_PROTOCOL_VERSION)
    return {
      newer: true,
      cause: `It is newer than this build: it accepts ${range}, and this build uses ${CONTROL_PROTOCOL_VERSION}.`,
    };
  if (accepts.max < CONTROL_PROTOCOL_VERSION)
    return {
      newer: false,
      cause: `It is older than this build: it accepts ${range}, and this build uses ${CONTROL_PROTOCOL_VERSION}.`,
    };
  return {
    newer: false,
    cause: `It accepts ${range}, including this build's ${CONTROL_PROTOCOL_VERSION}, yet refused the hello this build sent (client ${client}).`,
  };
}

export async function confirmGatewayOwner<Verdict>(
  paths: GatewayOwnerPaths,
  options: GatewayCheckOptions<Verdict>,
): Promise<{ discovery: GatewayDiscovery; control: ControlClient } | null> {
  const owner = await inspectGatewayOwner(paths, options);
  return owner.kind === 'owner' ? { discovery: owner.discovery, control: owner.control } : null;
}

export type LiveGatewayState =
  | {
      readonly kind: 'live';
      readonly discovery: GatewayDiscovery;
      readonly token: string;
      readonly owner?: GatewayIdentity;
    }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'unverified'; readonly error: GatewayConflictError }
  | { readonly kind: 'stopping'; readonly pid: number }
  | { readonly kind: 'blocked' }
  | { readonly kind: 'older'; readonly pid: number }
  | { readonly kind: 'too-new'; readonly pid: number; readonly version?: number }
  | { readonly kind: 'none' };

export async function inspectLiveGateway<Verdict>(
  paths: GatewayOwnerPaths,
  options: GatewayCheckOptions<Verdict>,
): Promise<LiveGatewayState> {
  const none = { kind: 'none' } as const;
  const conflict = { kind: 'conflict' } as const;
  const expected = options.expectation;
  const unverified = (error: GatewayConflictError) => ({ kind: 'unverified', error }) as const;
  const record = inspectGatewayRecord(paths, expected !== undefined);
  if (record.kind === 'read-failure' && expected)
    return unverified(new GatewayConflictError(new Error(record.message)));
  if (record.kind === 'too-new')
    return { kind: 'too-new', pid: record.pid, version: record.version };
  if (record.kind !== 'host') return expected && record.kind !== 'none' ? conflict : none;
  const listed = record.discovery;
  let owner: GatewayOwnerState;
  try {
    owner = await inspectGatewayOwner(paths, options);
  } catch (error) {
    if (error instanceof GatewayConflictError) return unverified(error);
    throw error;
  }
  if (owner.kind === 'stopping') return owner;
  if (owner.kind === 'none') return none;
  if (expected && owner.kind === 'too-new')
    return {
      kind: 'too-new',
      pid: owner.pid,
      ...(owner.version === null ? {} : { version: owner.version }),
    };
  if (owner.kind === 'unverified' && owner.olderProtocol === true)
    return { kind: 'older', pid: owner.pid };
  if (owner.kind === 'owner') {
    owner.control.close();
    const token = readGatewayToken(paths.tokenPath);
    if (!expected) return token ? { kind: 'live', discovery: owner.discovery, token } : none;
    const { identity } = owner;
    if (!identity || !token || identity.buildId !== expected.buildId) return conflict;
    return {
      kind: 'live',
      discovery: owner.discovery,
      token: gatewayBearer(token, identity),
      owner: identity,
    };
  }
  if (
    expected &&
    (owner.kind !== 'unverified' ||
      !['control-unanswered', 'control-failure', 'unsafe-control-socket'].includes(owner.category))
  )
    return conflict;
  if (listed.draining) return none;
  const token = readGatewayToken(paths.tokenPath);
  if (!token || !isProcessAlive(listed.pid)) return expected ? conflict : none;
  const proof = await proveGatewayOwnerOverHttp(listed, token, {
    protocol: CONTROL_PROTOCOL_VERSION,
    timeoutMs: options.timeoutMs,
    expectation: expected,
  });
  if (typeof proof === 'object')
    return { kind: 'live', discovery: listed, token: gatewayBearer(token, proof), owner: proof };
  if (proof === 'blocked') return { kind: 'blocked' };
  if (proof === 'older') return { kind: 'older', pid: listed.pid };
  if (proof === 'unanswered' && expected) return unverified(new GatewayConflictError());
  if (expected) return conflict;
  return proof === 'owner' ? { kind: 'live', discovery: listed, token } : none;
}

export async function confirmLiveGateway<Verdict>(
  paths: GatewayOwnerPaths,
  options: GatewayCheckOptions<Verdict>,
): Promise<{ discovery: GatewayDiscovery; token: string } | null> {
  const state = await inspectLiveGateway(paths, options);
  if (state.kind === 'unverified') throw state.error;
  if (state.kind === 'conflict') throw new GatewayConflictError();
  return state.kind === 'live' ? { discovery: state.discovery, token: state.token } : null;
}
