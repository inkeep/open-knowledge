import {
  appScreenConnectionType,
  CONNECTION_TYPE_HEADER,
} from '@inkeep/openknowledge-core/client-version';
import {
  canonicalCloudBrainPath,
  isCloudBrainPath,
} from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  brainStartupPathnames,
  CLOUD_STARTUP_ANSWER_WAIT_MS,
  type CloudStartupPart,
  cloudStartupPath,
  parseCloudStartupPart,
  readyStartupBrainId,
} from '@inkeep/openknowledge-core/cloud-constants';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { CLOUD_STARTUP_GLOBAL } from '@inkeep/openknowledge-core/launcher-shell';
import {
  brainPathPrefix,
  DEVICE_BRAIN_PATH_SEGMENT,
} from '@inkeep/openknowledge-core/utils/asset-href';
import { propagation, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { subscribeAccountSignOut } from './account-sign-out';
import { cloudCollaborationAddress, registerBrainScopeReset } from './brain-scope';
import type { CloudBrainRef } from './data/clients/clients';
import { activePageAccountId, subscribeAccountSession } from './page-account';

const STARTUP_PART_USABLE_MS = 10_000;
const EARLY_SOCKET_UNCLAIMED_MS = 20_000;
const SOCKET_CONNECTING = 0;
const SOCKET_OPEN = 1;

interface CollaborationTrace {
  readonly sessionId: ReturnType<typeof crypto.randomUUID>;
  readonly spanStarted: boolean;
  readonly traceparent: string;
  readonly tracestate?: string;
}

interface PageOpenedSocket {
  readonly socket: WebSocket;
  readonly traceparent: string;
  readonly received: MessageEvent[];
  readonly stop: () => void;
}

declare global {
  interface Window {
    [CLOUD_STARTUP_GLOBAL]?: {
      readonly path: string;
      readonly answer: Promise<Response | null>;
      readonly deadline: AbortSignal;
      readonly socket: PageOpenedSocket | null;
      readonly respondedAt?: number;
    };
  }
}

interface ArrivedPart {
  readonly part: CloudStartupPart;
  readonly at: number;
}

interface StartupAnswer {
  readonly lookupKey: string;
  readonly respondedAt: () => number | undefined;
  readonly parts: Map<string, ArrivedPart>;
  readonly expected: Set<string>;
  readonly arrived: Set<string>;
  readonly waiting: Map<string, Set<() => void>>;
  accountId: string | null;
  accountAnswered: boolean;
  received: number;
  lookup: CloudStartupPart | null;
  brainId: string | null;
  ended: boolean;
}

interface EarlySocket {
  readonly target: { readonly brainId: string | null };
  readonly socket: WebSocket;
  trace: CollaborationTrace | null;
  readonly received: MessageEvent[];
  readonly stopBuffering: () => void;
}

// precedent #project-scope-as-one-unit app-wide: one startup answer per page load, each of its parts read once within its usable window.
let startup: StartupAnswer | null = null;
let early: EarlySocket | null = null;

registerBrainScopeReset(closeEarlySocket);
subscribeAccountSession(() => {
  if (activePageAccountId() === null) closeEarlySocket();
});

function requestKey(url: URL): string {
  const params = [...url.searchParams];
  params.sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a.localeCompare(b)));
  return `${url.pathname}?${new URLSearchParams(params)}`;
}

function startupBrainPath(pathname: string): string | null {
  const brainPath = brainPathPrefix(pathname);
  if (brainPath === null || isCloudBrainPath(pathname)) return null;
  return brainPath.split('/')[1] === DEVICE_BRAIN_PATH_SEGMENT ? null : brainPath;
}

function jsonField(part: CloudStartupPart, field: string): unknown {
  if (part.status !== 200) return undefined;
  try {
    const value: unknown = JSON.parse(part.body);
    return typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)[field]
      : undefined;
  } catch {
    return undefined;
  }
}

function brainLookupPath(brainPath: string): string {
  const [, workspace = '', brain = ''] = brainPath.split('/');
  // oxlint-disable-next-line ok/no-hand-written-api-path -- startup prefetch builds the brain lookup URL before any client exists
  return `/v1/workspaces/${encodeURIComponent(workspace)}/brains/${encodeURIComponent(brain)}`;
}

function wake(answer: StartupAnswer, key: string): void {
  const waiters = answer.waiting.get(key);
  answer.waiting.delete(key);
  for (const waiter of waiters ?? []) waiter();
}

function closeEarlySocket(target = early?.target): void {
  const opened = early;
  if (opened === null || opened.target !== target) return;
  early = null;
  opened.stopBuffering();
  opened.socket.close();
}

function arrive(answer: StartupAnswer, part: CloudStartupPart, origin: string): void {
  const key = requestKey(new URL(part.path, origin));
  const { pathname } = new URL(part.path, origin);
  answer.parts.set(key, { part, at: performance.now() });
  answer.received += 1;
  answer.arrived.add(key);
  answer.arrived.add(pathname);
  // oxlint-disable-next-line ok/no-hand-written-api-path -- startup prefetch matches the account read it issued by path
  if (part.path === '/v1/me') {
    const accountId = jsonField(part, 'id');
    answer.accountId = typeof accountId === 'string' ? accountId : null;
    answer.accountAnswered = true;
  }
  if (key === answer.lookupKey) answer.lookup = part;
  if (answer.accountAnswered && answer.lookup !== null && answer.brainId === null) {
    const brainId = answer.accountId === null ? null : readyStartupBrainId(answer.lookup);
    if (brainId === null) closeEarlySocket(answer);
    else {
      answer.brainId = brainId;
      for (const brainPathname of brainStartupPathnames(brainId))
        answer.expected.add(brainPathname);
    }
  }
  wake(answer, key);
  wake(answer, pathname);
}

function end(answer: StartupAnswer): void {
  answer.ended = true;
  for (const key of answer.waiting.keys()) wake(answer, key);
  if (answer.brainId === null) closeEarlySocket(answer);
}

async function readAnswer(
  answer: StartupAnswer,
  response: Promise<Response | null>,
  origin: string,
  deadline: AbortSignal,
): Promise<void> {
  const late = Promise.withResolvers<null>();
  if (deadline.aborted) late.resolve(null);
  else deadline.addEventListener('abort', () => late.resolve(null), { once: true });
  let degraded: { reason: string; status?: number; error?: string } | null = {
    reason: 'unreachable',
  };
  try {
    const answered = await Promise.race([response, late.promise]);
    if (deadline.aborted) {
      degraded = { reason: 'timeout' };
      return;
    }
    if (answered === null || answered.body === null) return;
    if (answered.status !== 200) {
      degraded = { reason: 'status', status: answered.status };
      return;
    }
    const reader = answered.body.pipeThrough(new TextDecoderStream()).getReader();
    deadline.addEventListener('abort', () => void reader.cancel().catch(() => undefined), {
      once: true,
    });
    let buffered = '';
    for (;;) {
      let read: ReadableStreamReadResult<string>;
      try {
        read = await reader.read();
      } catch (error) {
        degraded = deadline.aborted
          ? { reason: 'timeout' }
          : { reason: 'stream-error', error: errorName(error) };
        return;
      }
      if (read.done) {
        degraded = deadline.aborted
          ? { reason: 'timeout' }
          : [...answer.expected].every((expected) => answer.arrived.has(expected))
            ? null
            : { reason: 'incomplete' };
        return;
      }
      buffered += read.value;
      const lines = buffered.split('\n');
      buffered = lines.pop() ?? '';
      for (const line of lines) {
        if (line === '') continue;
        let part: CloudStartupPart | null;
        try {
          part = parseCloudStartupPart(JSON.parse(line));
        } catch (error) {
          degraded = { reason: 'unparsed-part', error: errorName(error) };
          return void reader.cancel();
        }
        if (part !== null) arrive(answer, part, origin);
      }
    }
  } finally {
    end(answer);
    if (degraded !== null)
      console.warn(
        JSON.stringify({ event: 'ok-cloud-startup-degraded', ...degraded, parts: answer.received }),
      );
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

function responseOf(part: CloudStartupPart): Response {
  const empty = part.status === 204 || part.status === 205 || part.status === 304;
  return new Response(empty ? null : part.body, {
    status: part.status,
    headers: new Headers(part.headers.map(([name, value]) => [name, value])),
  });
}

function withRetryAfter(part: CloudStartupPart, waitMs: number): CloudStartupPart {
  const seconds = String(Math.ceil(waitMs / 1000));
  return {
    ...part,
    headers: part.headers.map(([name, value]) => [
      name,
      name.toLowerCase() === 'retry-after' ? seconds : value,
    ]),
  };
}

function take(answer: StartupAnswer, key: string, headers: Headers): CloudStartupPart | null {
  const arrived = answer.parts.get(key);
  const now = performance.now();
  if (arrived === undefined || now - arrived.at > STARTUP_PART_USABLE_MS) return null;
  const { usableForMs } = arrived.part;
  const respondedAt = answer.respondedAt();
  const until =
    respondedAt === undefined || usableForMs === undefined ? undefined : respondedAt + usableForMs;
  if (until !== undefined && now >= until) return null;
  const expected = headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId);
  if (expected !== null && expected !== answer.accountId) return null;
  answer.parts.delete(key);
  return until === undefined ? arrived.part : withRetryAfter(arrived.part, until - now);
}

function arrival(answer: StartupAnswer, key: string, pathname: string): Promise<void> | null {
  if (answer.ended || answer.arrived.has(key) || answer.arrived.has(pathname)) return null;
  const waitKey = answer.expected.has(key) ? key : answer.expected.has(pathname) ? pathname : null;
  if (waitKey === null) return null;
  const arrived = Promise.withResolvers<void>();
  const waiters = answer.waiting.get(waitKey) ?? new Set();
  waiters.add(arrived.resolve);
  answer.waiting.set(waitKey, waiters);
  return arrived.promise;
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
}

function untilAborted(wait: Promise<void>, signal: AbortSignal | null | undefined): Promise<void> {
  if (signal === null || signal === undefined) return wait;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    wait.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function startupFetch(native: typeof fetch, answer: StartupAnswer, origin: string): typeof fetch {
  return (input, init) => {
    const request = input instanceof Request ? input : null;
    const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
    const url = new URL(request?.url ?? String(input), origin);
    if (method !== 'GET' || url.origin !== origin) return native(input, init);
    const headers = new Headers(request?.headers);
    for (const [name, value] of new Headers(init?.headers)) headers.set(name, value);
    const key = requestKey(url);
    const part = take(answer, key, headers);
    if (part !== null) return Promise.resolve(responseOf(part));
    const waiting = arrival(answer, key, url.pathname);
    if (waiting === null) return native(input, init);
    return untilAborted(waiting, init?.signal ?? request?.signal).then(() => {
      const arrived = take(answer, key, headers);
      return arrived === null ? native(input, init) : responseOf(arrived);
    });
  };
}

function randomHex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

function collaborationSpan(sessionId: string, parent = ROOT_CONTEXT) {
  return trace
    .getTracer('openknowledge-app')
    .startSpan(
      'ok.collaboration.session',
      { attributes: { 'collaboration.session.id': sessionId } },
      parent,
    );
}

export function startCollaborationTrace(): CollaborationTrace {
  const sessionId = crypto.randomUUID();
  const span = collaborationSpan(sessionId);
  const carrier: Record<string, string> = {};
  propagation.inject(trace.setSpan(ROOT_CONTEXT, span), carrier);
  span.end();
  return {
    sessionId,
    spanStarted: carrier.traceparent !== undefined,
    traceparent: carrier.traceparent ?? `00-${randomHex(16)}-${randomHex(8)}-01`,
    tracestate: carrier.tracestate,
  };
}

export function tracedCollaborationUrl(url: string, transport: CollaborationTrace): string {
  const address = new URL(url, globalThis.location?.href ?? 'http://localhost');
  address.searchParams.set('traceparent', transport.traceparent);
  if (transport.tracestate) address.searchParams.set('tracestate', transport.tracestate);
  return address.href;
}

function pageOpenedSocket(value: unknown): PageOpenedSocket | null {
  if (typeof value !== 'object' || value === null) return null;
  const { socket, traceparent, received, stop } = value as Record<string, unknown>;
  return socket instanceof EventTarget &&
    typeof (socket as { close?: unknown }).close === 'function' &&
    typeof (socket as { readyState?: unknown }).readyState === 'number' &&
    typeof traceparent === 'string' &&
    Array.isArray(received) &&
    typeof stop === 'function'
    ? (value as PageOpenedSocket)
    : null;
}

function openEarlySocket(
  Socket: typeof WebSocket,
  url: string,
  target: EarlySocket['target'],
): EarlySocket {
  const transport = startCollaborationTrace();
  const socket = new Socket(tracedCollaborationUrl(url, transport));
  socket.binaryType = 'arraybuffer';
  const received: MessageEvent[] = [];
  const keep = (event: MessageEvent) => received.push(event);
  socket.addEventListener('message', keep);
  return holdEarlySocket(
    {
      socket,
      received,
      stop: () => socket.removeEventListener('message', keep),
    },
    target,
    transport,
  );
}

function holdEarlySocket(
  { socket, received, stop }: Omit<PageOpenedSocket, 'traceparent'>,
  target: EarlySocket['target'],
  transport: CollaborationTrace,
): EarlySocket {
  const stopSignOut = subscribeAccountSignOut(() => closeEarlySocket(target));
  const unclaimed = setTimeout(() => {
    if (early?.socket === socket) closeEarlySocket();
  }, EARLY_SOCKET_UNCLAIMED_MS);
  return {
    target,
    socket,
    trace: transport,
    received,
    stopBuffering: () => {
      clearTimeout(unclaimed);
      stopSignOut();
      stop();
    },
  };
}

export function startEarlyCollaboration(brain: CloudBrainRef): void {
  if (early !== null || brain.account.accountId !== activePageAccountId()) return;
  const url = cloudCollaborationAddress(brain.account.server, brain.brainId);
  early = openEarlySocket(WebSocket, url, brain);
}

export function installCloudStartup(target: Window & typeof globalThis = window): void {
  const { pathname, origin } = target.location;
  const brainPath = startupBrainPath(pathname);
  if (brainPath === null || startup !== null) return;
  const kicked =
    target[CLOUD_STARTUP_GLOBAL]?.path === brainPath ? target[CLOUD_STARTUP_GLOBAL] : undefined;
  const deadline = kicked?.deadline ?? AbortSignal.timeout(CLOUD_STARTUP_ANSWER_WAIT_MS);
  const native = target.fetch.bind(target);
  let responded: number | undefined;
  const respondedAt = () => {
    if (kicked === undefined) return responded;
    const stamped = kicked.respondedAt;
    return typeof stamped === 'number' ? stamped : undefined;
  };
  const response =
    kicked !== undefined
      ? kicked.answer
      : native(cloudStartupPath(brainPath), {
          signal: deadline,
          credentials: 'same-origin',
          cache: 'no-store',
          headers: {
            accept: 'application/json',
            [CONNECTION_TYPE_HEADER]: appScreenConnectionType(target.okDesktop !== undefined),
          },
        })
          .then((started) => {
            responded = performance.now();
            return started;
          })
          .catch(() => null);
  const lookupKey = requestKey(new URL(brainLookupPath(brainPath), origin));
  const answer: StartupAnswer = {
    lookupKey,
    respondedAt,
    parts: new Map(),
    // oxlint-disable-next-line ok/no-hand-written-api-path -- startup prefetch keys the account read it expects by URL
    expected: new Set([requestKey(new URL('/v1/me', origin)), lookupKey]),
    arrived: new Set(),
    waiting: new Map(),
    accountId: null,
    accountAnswered: false,
    received: 0,
    lookup: null,
    brainId: null,
    ended: false,
  };
  startup = answer;
  target.fetch = startupFetch(native, answer, origin);
  const editorPage = pathname === brainPath || pathname === `${brainPath}/`;
  if (kicked !== undefined) {
    const opened = pageOpenedSocket(kicked.socket);
    if (opened !== null)
      early = holdEarlySocket(opened, answer, {
        sessionId: crypto.randomUUID(),
        spanStarted: false,
        traceparent: opened.traceparent,
      });
  } else if (editorPage) {
    early = openEarlySocket(
      target.WebSocket,
      `${origin.replace(/^http/, 'ws')}${brainPath}/collab`,
      answer,
    );
  }
  void readAnswer(answer, response, origin, deadline);
}

function canAdoptSocket(opened: EarlySocket, url: string): boolean {
  const { brainId } = opened.target;
  if (opened !== early || brainId === null) return false;
  const requested = new URL(url, globalThis.location?.href ?? 'http://localhost');
  return (
    requested.origin === new URL(opened.socket.url).origin &&
    requested.pathname === `${canonicalCloudBrainPath(brainId)}/collab` &&
    (opened.socket.readyState === SOCKET_CONNECTING || opened.socket.readyState === SOCKET_OPEN)
  );
}

function earlySocketFor(opened: EarlySocket, url: string): WebSocket | null {
  if (!canAdoptSocket(opened, url)) return null;
  const { socket } = opened;
  early = null;
  opened.stopBuffering();
  const wasOpen = socket.readyState === SOCKET_OPEN;
  queueMicrotask(() => {
    if (wasOpen) socket.dispatchEvent(new Event('open'));
    for (const event of opened.received)
      socket.dispatchEvent(new MessageEvent('message', { data: event.data }));
  });
  return socket;
}

export function earlyCollaborationSocket(
  url: string,
): (CollaborationTrace & { readonly Socket: typeof WebSocket }) | undefined {
  const opened = early;
  if (opened === null || opened.trace === null) return undefined;
  if (opened.target.brainId === null) {
    closeEarlySocket();
    return undefined;
  }
  if (!canAdoptSocket(opened, url)) return undefined;
  const transport = opened.trace;
  opened.trace = null;
  if (!transport.spanStarted) {
    const parent = propagation.extract(ROOT_CONTEXT, { traceparent: transport.traceparent });
    if (trace.getSpanContext(parent)) collaborationSpan(transport.sessionId, parent).end();
  }
  return {
    ...transport,
    Socket: new Proxy(globalThis.WebSocket, {
      construct: (Socket, args: ConstructorParameters<typeof WebSocket>) =>
        earlySocketFor(opened, String(args[0])) ?? Reflect.construct(Socket, args),
    }),
  };
}

export function resetCloudStartupForTests(): void {
  early?.stopBuffering();
  early = null;
  startup = null;
}
