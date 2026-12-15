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
  CLOUD_STARTUP_SUFFIX,
  type CloudStartupPart,
  parseCloudStartupPart,
  readyStartupBrainId,
} from '@inkeep/openknowledge-core/cloud-constants';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { CLOUD_STARTUP_GLOBAL } from '@inkeep/openknowledge-core/launcher-shell';
import {
  brainPathPrefix,
  DEVICE_BRAIN_PATH_SEGMENT,
} from '@inkeep/openknowledge-core/utils/asset-href';

const STARTUP_PART_USABLE_MS = 10_000;
const EARLY_SOCKET_UNCLAIMED_MS = 20_000;
const SOCKET_CONNECTING = 0;
const SOCKET_OPEN = 1;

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
  readonly socket: WebSocket;
  readonly traceparent: string;
  readonly received: MessageEvent[];
  readonly stopBuffering: () => void;
}

// precedent #project-scope-as-one-unit app-wide: one startup answer per page load, each of its parts read once within its usable window.
let startup: StartupAnswer | null = null;
// precedent #project-scope-as-one-unit app-wide: one collaboration socket opened at page load, handed to the first session that asks for its brain.
let early: EarlySocket | null = null;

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

function closeEarlySocket(): void {
  const opened = early;
  if (opened === null) return;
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
    const accountId = jsonField(part, 'userId');
    answer.accountId = typeof accountId === 'string' ? accountId : null;
    answer.accountAnswered = true;
  }
  if (key === answer.lookupKey) answer.lookup = part;
  if (answer.accountAnswered && answer.lookup !== null && answer.brainId === null) {
    const brainId = answer.accountId === null ? null : readyStartupBrainId(answer.lookup);
    if (brainId === null) closeEarlySocket();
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
  if (answer.brainId === null) closeEarlySocket();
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

export function mintTraceparent(): string {
  return `00-${randomHex(16)}-${randomHex(8)}-01`;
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

function openPageSocket(Socket: typeof WebSocket, url: string): PageOpenedSocket {
  const traceparent = mintTraceparent();
  const socket = new Socket(`${url}?traceparent=${traceparent}`);
  socket.binaryType = 'arraybuffer';
  const received: MessageEvent[] = [];
  const keep = (event: MessageEvent) => received.push(event);
  socket.addEventListener('message', keep);
  return {
    socket,
    traceparent,
    received,
    stop: () => socket.removeEventListener('message', keep),
  };
}

function holdEarlySocket({ socket, traceparent, received, stop }: PageOpenedSocket): EarlySocket {
  const unclaimed = setTimeout(() => {
    if (early?.socket === socket) closeEarlySocket();
  }, EARLY_SOCKET_UNCLAIMED_MS);
  return {
    socket,
    traceparent,
    received,
    stopBuffering: () => {
      clearTimeout(unclaimed);
      stop();
    },
  };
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
      : native(`${brainPath}${CLOUD_STARTUP_SUFFIX}`, {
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
  const pageSocket =
    kicked !== undefined
      ? pageOpenedSocket(kicked.socket)
      : editorPage
        ? openPageSocket(target.WebSocket, `${origin.replace(/^http/, 'ws')}${brainPath}/collab`)
        : null;
  if (pageSocket !== null) early = holdEarlySocket(pageSocket);
  void readAnswer(answer, response, origin, deadline);
}

function earlySocketFor(url: string): WebSocket | null {
  const opened = early;
  const brainId = startup?.brainId ?? null;
  if (opened === null || brainId === null) return null;
  if (new URL(url).pathname !== `${canonicalCloudBrainPath(brainId)}/collab`) return null;
  const { socket } = opened;
  if (socket.readyState !== SOCKET_CONNECTING && socket.readyState !== SOCKET_OPEN) return null;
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

export function earlyCollaborationSocket():
  | { readonly Socket: typeof WebSocket; readonly traceparent: string }
  | undefined {
  if (early === null) return undefined;
  if ((startup?.brainId ?? null) === null) {
    closeEarlySocket();
    return undefined;
  }
  return {
    traceparent: early.traceparent,
    Socket: new Proxy(globalThis.WebSocket, {
      construct: (Socket, args: ConstructorParameters<typeof WebSocket>) =>
        earlySocketFor(String(args[0])) ?? Reflect.construct(Socket, args),
    }),
  };
}

export function resetCloudStartupForTests(): void {
  early?.stopBuffering();
  early = null;
  startup = null;
}
