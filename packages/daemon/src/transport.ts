import { retryAfterMs } from '@inkeep/openknowledge-core';
import type { FetchLike } from '@inkeep/openknowledge-core/cloud-auth';
import { CLOUD_BRAIN_ROOTS, parseCloudBrainUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { cloudCheckedReleaseVersion } from '@inkeep/openknowledge-core/constants/product';
import {
  ClientOutdatedRefusalSchema,
  FOLDER_SYNC_BINDING_NOT_CURRENT,
  FOLDER_SYNC_BINDING_NOT_CURRENT_CLOSE_CODE,
  FOLDER_SYNC_IDENTITY_HEADER,
  FOLDER_SYNC_UPGRADE_REQUIRED,
  FOLDER_SYNC_UPGRADE_REQUIRED_CLOSE_CODE,
  type FolderSyncAdmissionRefusal,
  type FolderSyncAdmissionRefusalClass,
  folderSyncRefusalClass,
  OperationRefusalSchema,
} from '@inkeep/openknowledge-core/public-api';
import { brainPublicApiRoute } from '@inkeep/openknowledge-core/public-api/brain-routes';
import { usesBrainRequestLimit } from '@inkeep/openknowledge-core/public-api/guard-refusals';
import { problemType } from '@inkeep/openknowledge-core/schemas/api';
import { REQUEST_ID_HEADER } from '@inkeep/openknowledge-server/public-api-boundary';
import WebSocket from 'ws';
import { HTTP_TIMEOUT_MS } from './http-timeout.ts';
import { getDaemonLogger } from './logger.ts';

export interface FolderSyncRefusalNotice {
  readonly kind: FolderSyncAdmissionRefusalClass;
  readonly cause: FolderSyncAdmissionRefusal | null;
  readonly binding: string | null;
}

interface DaemonRequestInit extends RequestInit {
  readonly assertAdmitted?: () => void;
  readonly sendTimeoutMs?: number;
}

type DaemonFetch = (input: string, init?: DaemonRequestInit) => Promise<Response>;

export function withRequestAdmission(fetchImpl: FetchLike, assertAdmitted: () => void): FetchLike {
  return async (input, init) => {
    const options: DaemonRequestInit = init ?? {};
    assertAdmitted();
    const admitted: DaemonRequestInit = { ...options, assertAdmitted };
    return fetchImpl(input, admitted);
  };
}

export function withSendTimeout(fetchImpl: FetchLike, sendTimeoutMs: number): FetchLike {
  return (input, init) => {
    const bounded: DaemonRequestInit = { ...init, sendTimeoutMs };
    return fetchImpl(input, bounded);
  };
}

export function transportWithSendTimeout(
  transport: DaemonTransport | undefined,
  sendTimeoutMs: number,
): DaemonTransport | undefined {
  return transport && { ...transport, fetch: withSendTimeout(transport.fetch, sendTimeoutMs) };
}

export interface BrainRequestPacer {
  wait(signal: AbortSignal): Promise<void>;
  deferUntil(untilMs: number): void;
}

export interface DaemonTransport {
  readonly apiTimeoutMs?: number;
  readonly fetch: DaemonFetch;
  readonly WebSocketPolyfill?: new (url: string) => WebSocket;
  readonly onAuthFailure?: (listener: (error: DaemonAuthenticationError) => void) => () => void;
  readonly onFolderSyncRefused?: (
    listener: (notice: FolderSyncRefusalNotice) => void,
  ) => () => void;
  readonly reportFolderSyncRefused?: (notice: FolderSyncRefusalNotice) => void;
  readonly onClientOutdated?: (listener: () => void) => () => void;
  readonly reportClientOutdated?: () => void;
  readonly folderSyncBindingOf?: (socket: unknown) => string | null;
  readonly releaseHeld?: () => () => void;
}

const ADMISSION_REFUSALS = {
  'protocol-missing': true,
  'protocol-unsupported': true,
  'binding-missing': true,
  'binding-malformed': true,
  'evidence-missing': true,
  'binding-not-found': true,
  'binding-revoked': true,
  'stale-incarnation': true,
  'operation-required': true,
} as const satisfies Record<FolderSyncAdmissionRefusal, true>;

function admissionRefusalOf(value: string): FolderSyncAdmissionRefusal | null {
  return Object.hasOwn(ADMISSION_REFUSALS, value) ? (value as FolderSyncAdmissionRefusal) : null;
}

const SOCKET_REFUSAL_CLASSES = [
  FOLDER_SYNC_UPGRADE_REQUIRED,
  FOLDER_SYNC_BINDING_NOT_CURRENT,
] as const satisfies readonly FolderSyncAdmissionRefusalClass[];

export function folderSyncSocketRefusalOf(
  reason: string,
): Omit<FolderSyncRefusalNotice, 'binding'> | null {
  for (const kind of SOCKET_REFUSAL_CLASSES) {
    if (reason === kind) return { kind, cause: null };
    if (!reason.startsWith(`${kind}:`)) continue;
    const cause = admissionRefusalOf(reason.slice(kind.length + 1));
    return { kind, cause: cause !== null && folderSyncRefusalClass(cause) === kind ? cause : null };
  }
  return null;
}

function closeRefusalOf(
  code: number,
  reason: string,
): Omit<FolderSyncRefusalNotice, 'binding'> | null {
  const kind =
    code === FOLDER_SYNC_UPGRADE_REQUIRED_CLOSE_CODE
      ? FOLDER_SYNC_UPGRADE_REQUIRED
      : code === FOLDER_SYNC_BINDING_NOT_CURRENT_CLOSE_CODE
        ? FOLDER_SYNC_BINDING_NOT_CURRENT
        : null;
  if (kind === null) return null;
  const parsed = folderSyncSocketRefusalOf(reason);
  return { kind, cause: parsed?.kind === kind ? parsed.cause : null };
}

function recordOf(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const FolderSyncRefusalFieldSchema = OperationRefusalSchema.pick({ folderSyncRefusal: true });

export function folderSyncRefusalOfBody(
  json: unknown,
): Omit<FolderSyncRefusalNotice, 'binding'> | null {
  const body = recordOf(json);
  const parsed = FolderSyncRefusalFieldSchema.safeParse(recordOf(body?.data) ?? body);
  const wire = parsed.success ? parsed.data.folderSyncRefusal : undefined;
  if (wire === undefined) return null;
  const cause = admissionRefusalOf(wire.replaceAll('_', '-'));
  return cause === null ? null : { kind: folderSyncRefusalClass(cause), cause };
}

type HttpRefusal =
  | { readonly kind: 'client-outdated' }
  | { readonly kind: 'folder-sync'; readonly notice: Omit<FolderSyncRefusalNotice, 'binding'> };

async function httpRefusalOf(response: Response): Promise<HttpRefusal | null> {
  if (response.status !== 409 || !(response.headers.get('content-type') ?? '').includes('json'))
    return null;
  let json: unknown;
  try {
    json = await response.clone().json();
  } catch {
    return null;
  }
  if (ClientOutdatedRefusalSchema.safeParse(recordOf(json)?.data).success)
    return { kind: 'client-outdated' };
  const notice = folderSyncRefusalOfBody(json);
  return notice === null ? null : { kind: 'folder-sync', notice };
}

const ACCOUNT_WINDOW_MS = 60_000;
const PACED_API_TIMEOUT_MS = 2 * (ACCOUNT_WINDOW_MS + HTTP_TIMEOUT_MS);

async function accountRetryAt(response: Response, now: number): Promise<number | null> {
  const delay = retryAfterMs(response.headers.get('retry-after'), now);
  if (delay === undefined) return null;
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  return recordOf(body)?.code === 'TOO_MANY_REQUESTS' ? now + delay : null;
}

const CLOUD_BUSY_CEILING_MS = 60_000;

const CLOUD_BUSY_SPREAD = 0.5;

type WholeBrainRefusal = 'not-json' | 'api-unavailable' | 'brain-busy' | 'brain-unavailable';

interface CloudBusy {
  readonly untilMs: number;
  readonly spreadMs: number;
  readonly refusal: WholeBrainRefusal;
}

const OVERLOADED_BRAIN = problemType('brain-busy');

const UNREACHABLE_BRAIN = problemType('api-unavailable');

const UNAVAILABLE_BRAIN = problemType('brain-unavailable');

async function wholeBrainRefusalOf(response: Response): Promise<WholeBrainRefusal | null> {
  if (!(response.headers.get('content-type') ?? '').includes('json')) return 'not-json';
  let json: unknown;
  try {
    json = await response.clone().json();
  } catch {
    return null;
  }
  const body = recordOf(json);
  const data = recordOf(body?.data);
  if (data !== null)
    return data.type === UNREACHABLE_BRAIN && data.reason === undefined ? 'api-unavailable' : null;
  if (body?.type === UNAVAILABLE_BRAIN && body.reason === undefined) return 'brain-unavailable';
  return body?.type === OVERLOADED_BRAIN &&
    (body.reason === 'overloaded' || body.reason === undefined)
    ? 'brain-busy'
    : null;
}

async function cloudBusyOf(response: Response, nowMs: number): Promise<CloudBusy | null> {
  if (response.status !== 503) return null;
  const waitMs = retryAfterMs(response.headers.get('retry-after'), nowMs);
  if (waitMs === undefined) return null;
  const refusal = await wholeBrainRefusalOf(response);
  if (refusal === null) return null;
  const boundedMs = Math.min(waitMs, CLOUD_BUSY_CEILING_MS);
  return { untilMs: nowMs + boundedMs, spreadMs: boundedMs * CLOUD_BUSY_SPREAD, refusal };
}

function sleep(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function appVersionHeaders(): Readonly<Record<string, string>> {
  const version = cloudCheckedReleaseVersion();
  return version === undefined ? {} : { [CLOUD_REQUEST_HEADER.appVersion]: version };
}

export class FolderSyncIdentityRefusedError extends Error {
  readonly notice: Omit<FolderSyncRefusalNotice, 'binding'>;

  constructor(notice: Omit<FolderSyncRefusalNotice, 'binding'>) {
    super(
      notice.kind === FOLDER_SYNC_BINDING_NOT_CURRENT
        ? `the cloud no longer accepts this folder sync binding (${notice.cause ?? 'unspecified'})`
        : `the cloud refused this folder sync connection until it upgrades (${notice.cause ?? 'unspecified'})`,
    );
    this.name = 'FolderSyncIdentityRefusedError';
    this.notice = notice;
  }
}

export type ReadAuthHeaders = () => Promise<Readonly<Record<string, string>>>;

export interface TransportIdentity {
  headers(): Readonly<Record<string, string>>;
}

const USER_AGENT_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;

export function daemonBuildIdentity(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const version = env.OK_DESKTOP_VERSION?.trim();
  return version !== undefined && USER_AGENT_VERSION.test(version) ? version : null;
}

export function daemonUserAgent(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return `ok-daemon/${daemonBuildIdentity(env) ?? 'dev'}`;
}

export class HeldRequestReleasedError extends Error {
  constructor() {
    super('A Cloud request held while the Cloud was busy was released unsent');
    this.name = 'HeldRequestReleasedError';
  }
}

export class DaemonAuthenticationError extends Error {
  constructor(
    message = 'Cloud authentication failed. Open this brain in OpenKnowledge and sign in again.',
  ) {
    super(message);
    this.name = 'DaemonAuthenticationError';
  }
}

export class CollaborationUnavailableError extends Error {
  readonly documentPath: string;

  constructor(
    documentPath: string,
    message = `The server is temporarily unable to sync '${documentPath}'; it will be retried.`,
  ) {
    super(message);
    this.name = 'CollaborationUnavailableError';
    this.documentPath = documentPath;
  }
}

export function createAuthenticatedTransport(
  brainUrl: string,
  readHeaders: ReadAuthHeaders,
  fetchImpl: FetchLike = globalThis.fetch,
  userAgent: string = daemonUserAgent(),
  rejectHeaders?: (headers: Readonly<Record<string, string>>) => Promise<void>,
  identity?: TransportIdentity,
  pacer?: BrainRequestPacer,
): DaemonTransport {
  const brain = new URL(brainUrl);
  const canonical = parseCloudBrainUrl(brainUrl);
  const prefixes =
    canonical === null
      ? [`${brain.pathname.replace(/\/$/, '')}/`]
      : CLOUD_BRAIN_ROOTS.map((root) => `/${root}/${canonical.projectId}/`);
  const authFailureListeners = new Set<(error: DaemonAuthenticationError) => void>();
  const notifyAuthFailure = (error: DaemonAuthenticationError): void => {
    for (const listener of authFailureListeners) {
      try {
        listener(error);
      } catch {}
    }
  };
  const refusalListeners = new Set<(notice: FolderSyncRefusalNotice) => void>();
  const outdatedListeners = new Set<() => void>();
  const notifyClientOutdated = (): void => {
    for (const listener of outdatedListeners) {
      try {
        listener();
      } catch {}
    }
  };
  const socketBindings = new WeakMap<object, string | null>();
  let refusedIdentity: FolderSyncRefusalNotice | null = null;
  let busy: CloudBusy | null = null;
  let accountHeldUntil = 0;
  const release = new AbortController();
  let queued = new AbortController();
  const waitWhileBusy = async (signal: AbortSignal | null | undefined): Promise<void> => {
    const ended = signal == null ? release.signal : AbortSignal.any([signal, release.signal]);
    for (let held = busy; held !== null && Date.now() < held.untilMs; held = busy)
      await sleep(held.untilMs - Date.now() + Math.random() * held.spreadMs, ended);
  };
  const notifyFolderSyncRefused = (notice: FolderSyncRefusalNotice): void => {
    if (notice.binding !== null && notice.kind !== 'operation-required') refusedIdentity = notice;
    for (const listener of refusalListeners) {
      try {
        listener(notice);
      } catch {}
    }
  };
  const assertScope = (input: string): string => {
    const url = new URL(input);
    if (url.protocol === 'wss:') url.protocol = 'https:';
    if (url.protocol === 'ws:') url.protocol = 'http:';
    const prefix = prefixes.find((root) => url.pathname.startsWith(root));
    if (url.origin !== brain.origin || prefix === undefined || url.username || url.password) {
      throw new DaemonAuthenticationError(
        'Refusing to send cloud credentials outside the configured brain.',
      );
    }
    return url.pathname.slice(prefix.length - 1);
  };

  class AuthenticatedWebSocket extends WebSocket {
    constructor(url: string) {
      assertScope(url);
      let handshakeHeaders: Readonly<Record<string, string>> | undefined;
      let handshakeBinding: string | null = null;
      super(url, {
        followRedirects: false,
        handshakeTimeout: 30_000,
        finishRequest(request, websocket) {
          const ended = new AbortController();
          request.once('close', () => ended.abort());
          void waitWhileBusy(ended.signal)
            .then(readHeaders)
            .then((headers) => {
              if (request.destroyed) return;
              const identityHeaders = identity?.headers() ?? {};
              const binding = identityHeaders[FOLDER_SYNC_IDENTITY_HEADER.binding] ?? null;
              if (binding !== null && binding === refusedIdentity?.binding) {
                request.destroy(new FolderSyncIdentityRefusedError(refusedIdentity));
                return;
              }
              handshakeHeaders = headers;
              handshakeBinding = binding;
              socketBindings.set(websocket, binding);
              for (const [name, value] of Object.entries(headers)) request.setHeader(name, value);
              for (const [name, value] of Object.entries(identityHeaders))
                request.setHeader(name, value);
              for (const [name, value] of Object.entries(appVersionHeaders()))
                request.setHeader(name, value);
              request.setHeader('Origin', brain.origin);
              request.setHeader('User-Agent', userAgent);
              request.end();
            })
            .catch((err: unknown) => {
              const error = err instanceof Error ? err : new Error('Cloud credentials unavailable');
              if (error instanceof DaemonAuthenticationError) notifyAuthFailure(error);
              request.destroy(error);
            });
        },
      });
      this.on('close', (code: number, reason: Buffer) => {
        const refused = closeRefusalOf(code, reason.toString('utf8'));
        if (refused !== null) notifyFolderSyncRefused({ ...refused, binding: handshakeBinding });
      });
      this.on('error', (err: Error) => {
        if (err.message === 'Unexpected server response: 401') {
          const invalidated = handshakeHeaders ? rejectHeaders?.(handshakeHeaders) : undefined;
          void Promise.resolve(invalidated)
            .catch(() => {})
            .then(() => {
              notifyAuthFailure(new DaemonAuthenticationError());
            });
        }
      });
    }
  }

  return {
    ...(pacer && { apiTimeoutMs: PACED_API_TIMEOUT_MS }),
    WebSocketPolyfill: AuthenticatedWebSocket,
    onAuthFailure(listener) {
      authFailureListeners.add(listener);
      return () => {
        authFailureListeners.delete(listener);
      };
    },
    onFolderSyncRefused(listener) {
      refusalListeners.add(listener);
      return () => {
        refusalListeners.delete(listener);
      };
    },
    reportFolderSyncRefused: notifyFolderSyncRefused,
    reportClientOutdated: notifyClientOutdated,
    releaseHeld() {
      release.abort(new HeldRequestReleasedError());
      queued.abort(new HeldRequestReleasedError());
      return () => {
        queued = new AbortController();
      };
    },
    onClientOutdated(listener) {
      outdatedListeners.add(listener);
      return () => {
        outdatedListeners.delete(listener);
      };
    },
    folderSyncBindingOf: (socket) =>
      typeof socket === 'object' && socket !== null ? (socketBindings.get(socket) ?? null) : null,
    fetch: async function send(input, init, retry = true): Promise<Response> {
      const path = assertScope(input);
      const route = pacer && brainPublicApiRoute(init?.method ?? 'GET', path);
      const quota = usesBrainRequestLimit(route?.operationId) ? pacer : undefined;
      if (quota) {
        const signal = init?.signal ? AbortSignal.any([init.signal, queued.signal]) : queued.signal;
        do {
          await waitWhileBusy(signal);
          await quota.wait(signal);
        } while (busy !== null && Date.now() < busy.untilMs);
        signal.throwIfAborted();
      } else await waitWhileBusy(init?.signal);
      const headers = new Headers(init?.headers);
      let authHeaders: Readonly<Record<string, string>>;
      try {
        authHeaders = await readHeaders();
      } catch (err) {
        if (err instanceof DaemonAuthenticationError) notifyAuthFailure(err);
        throw err;
      }
      for (const [name, value] of Object.entries(authHeaders)) headers.set(name, value);
      const identityHeaders = identity?.headers() ?? {};
      for (const [name, value] of Object.entries(identityHeaders)) headers.set(name, value);
      for (const [name, value] of Object.entries(appVersionHeaders())) headers.set(name, value);
      headers.set('Origin', brain.origin);
      headers.set('User-Agent', userAgent);
      const { assertAdmitted, sendTimeoutMs, ...requestInit } = init ?? {};
      assertAdmitted?.();
      const onWire = quota && AbortSignal.timeout(sendTimeoutMs ?? HTTP_TIMEOUT_MS);
      const response = await fetchImpl(input, {
        ...requestInit,
        ...(onWire && {
          signal: init?.signal ? AbortSignal.any([init.signal, onWire]) : onWire,
        }),
        headers,
        redirect: init?.redirect === 'manual' ? 'manual' : 'error',
      });
      const refusedAt = Date.now();
      if (quota && response.status === 429) {
        const until = await accountRetryAt(response, refusedAt);
        if (until !== null) {
          quota.deferUntil(until);
          if (until > accountHeldUntil) {
            accountHeldUntil = until;
            getDaemonLogger('transport').info(
              {
                event: 'transport.account-limited',
                method: init?.method ?? 'GET',
                path: new URL(input).pathname,
                requestId: headers.get(REQUEST_ID_HEADER),
                retryAfter: response.headers.get('retry-after'),
                waitMs: until - refusedAt,
                until: new Date(until).toISOString(),
              },
              'The Cloud account reached its request limit, so its folders wait at least until then',
            );
          }
          if (retry && route?.effect === 'read' && until - refusedAt <= ACCOUNT_WINDOW_MS) {
            await response.body?.cancel();
            return send(input, init, false);
          }
        }
      }
      const refusedBusy = await cloudBusyOf(response, refusedAt);
      if (refusedBusy !== null && refusedBusy.untilMs > (busy?.untilMs ?? 0)) {
        busy = refusedBusy;
        getDaemonLogger('transport').info(
          {
            event: 'transport.cloud-busy',
            method: init?.method ?? 'GET',
            path: new URL(input).pathname,
            requestId: headers.get(REQUEST_ID_HEADER),
            refusal: refusedBusy.refusal,
            status: response.status,
            retryAfter: response.headers.get('retry-after'),
            waitMs: refusedBusy.untilMs - refusedAt,
            spreadMs: refusedBusy.spreadMs,
            until: new Date(refusedBusy.untilMs).toISOString(),
          },
          'The Cloud asked folder sync to wait, so its requests are held until then',
        );
      }
      if (response.status === 401) {
        await rejectHeaders?.(authHeaders).catch(() => {});
        await response.body?.cancel();
        const error = new DaemonAuthenticationError();
        notifyAuthFailure(error);
        throw error;
      }
      const refused = await httpRefusalOf(response);
      if (refused?.kind === 'client-outdated') notifyClientOutdated();
      else if (refused?.kind === 'folder-sync')
        notifyFolderSyncRefused({
          ...refused.notice,
          binding: identityHeaders[FOLDER_SYNC_IDENTITY_HEADER.binding] ?? null,
        });
      return response;
    },
  };
}
