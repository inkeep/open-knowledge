import {
  CLOUD_AUTH_ERROR,
  CLOUD_RESPONSE_HEADER,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  classifyPublicApiError,
  isPublicApiScopeEnded,
  PUBLIC_API_CLIENT_TIMEOUT_MS,
  type PublicApiClient,
  type PublicApiClientOptions,
  publicApiCallNotSent,
  publicApiChangeMayHaveApplied,
  publicApiScopeEnded,
} from '@inkeep/openknowledge-core/public-api';
import { LOCAL_BRAIN_ALIAS } from '@inkeep/openknowledge-core/public-api-values';
import { APP_CONNECTION_TYPE } from '@/lib/client-version';
import { clients, configuredClients } from './data/clients/installed-clients';
import './desktop-bridge-types';
import { hasBrainServer, publicApiBrainId } from './brain-capabilities';
import {
  getBrainDataPath,
  getBrainScopeSignal,
  getShownBrain,
  localPageServer,
  type ShownBrain,
} from './brain-scope';
import { nameLocalBrainRequest } from './local-brain-request';
import { pageAccountId } from './page-account';

interface PublicApiConnectOptions extends Pick<PublicApiClientOptions, 'validation'> {
  readonly cache?: RequestCache;
  readonly observe?: (response: Response) => void;
}

export type BrainBrainPin =
  | { readonly scope?: BrainRequestScope; readonly readBinding?: never }
  | { readonly readBinding: BrainApiReadBinding; readonly scope?: never };

type BrainPublicApiConnectOptions = PublicApiConnectOptions & {
  readonly closingPage?: boolean;
  readonly beforeSend?: () => void;
} & BrainBrainPin;

type PublicApiScope = 'project' | 'account';

type PublicApiFetch = NonNullable<PublicApiClientOptions['fetch']>;

type PublicApiSender = (
  scope: PublicApiScope,
  url: URL | string,
  init: RequestInit,
  via?: PublicApiFetch,
) => Promise<Response>;

const publicApiSenders = new WeakMap<Window, PublicApiSender>();

export function routePublicApiRequests(target: Window, send: PublicApiSender): void {
  publicApiSenders.set(target, send);
}

const accountDeactivatedListeners = new Set<() => void>();

export function subscribeAccountDeactivatedAnswers(listener: () => void): () => void {
  accountDeactivatedListeners.add(listener);
  return () => accountDeactivatedListeners.delete(listener);
}

export function answersAccountDeactivated(response: Response): boolean {
  return (
    response.status === 403 &&
    response.headers.get(CLOUD_RESPONSE_HEADER.authError) === CLOUD_AUTH_ERROR.accountDeactivated
  );
}

export function publicApiFetch(
  scope: PublicApiScope,
  cache?: RequestCache,
  observe?: (response: Response) => void,
  via?: PublicApiFetch,
): PublicApiFetch {
  return async (url, init) => {
    const options = cache === undefined ? init : { ...init, cache };
    const local =
      typeof window !== 'undefined' && window.okDesktop === undefined && via === undefined
        ? localPageServer()
        : undefined;
    const request =
      local?.brainId !== undefined && new URL(url, local.origin).origin === local.origin
        ? nameLocalBrainRequest(options, local.brainId)
        : options;
    const send = typeof window === 'undefined' ? undefined : publicApiSenders.get(window);
    const response = await (send === undefined
      ? (via ?? fetch)(url, request)
      : send(scope, url, request, via));
    observe?.(response);
    if (answersAccountDeactivated(response))
      for (const listener of accountDeactivatedListeners) listener();
    return response;
  };
}

type PublicApiCallInterceptor = <T>(call: { readonly next: () => Promise<T> }) => Promise<T>;

const ORPC_CLIENT_UNWRAP_KEYS: ReadonlySet<string> = new Set([
  'then',
  'bind',
  'call',
  'apply',
  'valueOf',
  'toString',
  'toJSON',
]);

function interceptedMember(member: unknown, interceptor: PublicApiCallInterceptor): unknown {
  if (typeof member !== 'function') return member;
  return interceptPublicApiCalls(
    new Proxy(member, {
      apply: (procedure, thisArg: unknown, args: unknown[]) =>
        interceptor({ next: async () => Reflect.apply(procedure, thisArg, args) }),
    }),
    interceptor,
  );
}

export function interceptPublicApiCalls<TClient extends object>(
  client: TClient,
  interceptor: PublicApiCallInterceptor,
): TClient {
  const members = new Map<string, unknown>();
  return new Proxy(client, {
    get(target, key, receiver) {
      if (typeof key !== 'string' || ORPC_CLIENT_UNWRAP_KEYS.has(key))
        return Reflect.get(target, key, receiver);
      if (!members.has(key))
        members.set(key, interceptedMember(Reflect.get(target, key, receiver), interceptor));
      return members.get(key);
    },
  });
}

type PublicApiTransport = {
  readonly origin: string;
  readonly basePath?: `/${string}`;
  readonly fetch: PublicApiFetch;
};

function withCallerOptions(
  send: PublicApiFetch,
  cache: RequestCache | undefined,
  observe: ((response: Response) => void) | undefined,
): PublicApiFetch {
  return async (url, init) => {
    const response = await send(url, cache === undefined ? init : { ...init, cache });
    observe?.(response);
    return response;
  };
}

function shownLoneFileFetch(): PublicApiFetch {
  return (url, init) => fetch(url, { ...init, credentials: 'omit' });
}

function shownBrainTransport(): PublicApiTransport | 'page' | undefined {
  return brainTransport(getShownBrain());
}

function brainTransport(shown: ShownBrain | null): PublicApiTransport | 'page' | undefined {
  if (shown?.kind === 'cloud') return configuredClients().cloudBrain(shown.brain).transport;
  if (window.okDesktop === undefined) return 'page';
  switch (shown?.kind) {
    case 'local':
      return clients().thisComputer?.brain(shown.brain).transport;
    case 'lone-file':
      return { origin: shown.server, fetch: shownLoneFileFetch() };
    case undefined:
      return undefined;
  }
}

export interface BrainBrainBinding {
  readonly brain: ShownBrain | null;
  readonly dataPath: string | null;
}

export interface BrainApiReadBinding extends BrainBrainBinding {
  readonly brainId: string | null;
}

export interface BrainRequestScope extends BrainBrainBinding {
  readonly signal: AbortSignal;
}

function takeBrainBrainBinding(): BrainBrainBinding {
  return { brain: getShownBrain(), dataPath: getBrainDataPath() };
}

export function takeBrainApiReadBinding(): BrainApiReadBinding {
  return { ...takeBrainBrainBinding(), brainId: publicApiBrainId() };
}

export function takeBrainRequestScope(): BrainRequestScope {
  return { ...takeBrainBrainBinding(), signal: getBrainScopeSignal() };
}

function pinnedBrainId(brain: ShownBrain | null, pageId: string | null): string | null {
  return brain?.kind === 'cloud' || (brain?.kind === 'local' && pageId !== LOCAL_BRAIN_ALIAS)
    ? brain.brain.brainId
    : pageId;
}

export function resolveBrainBrainPin({ scope, readBinding }: BrainBrainPin): BrainApiReadBinding {
  if (readBinding !== undefined)
    return {
      brain: readBinding.brain,
      dataPath: readBinding.dataPath,
      brainId: pinnedBrainId(readBinding.brain, readBinding.brainId),
    };
  if (scope !== undefined)
    return {
      brain: scope.brain,
      dataPath: scope.dataPath,
      brainId: pinnedBrainId(scope.brain, publicApiBrainId()),
    };
  return takeBrainApiReadBinding();
}

function scopeEndedReason(): DOMException {
  return publicApiScopeEnded(
    new DOMException('The brain this was started for is no longer shown.', 'AbortError'),
  );
}

export type ScopeCut = 'not-sent' | 'in-flight';

export function scopeCutOf(error: unknown): ScopeCut | null {
  if (!isPublicApiScopeEnded(error)) return null;
  return publicApiChangeMayHaveApplied(classifyPublicApiError(error)) ? 'in-flight' : 'not-sent';
}

export function cutInFlight(error: unknown): boolean {
  return scopeCutOf(error) === 'in-flight';
}

export function endedScopeInFlight(): DOMException {
  return scopeEndedReason();
}

export function endedScopeRefusal(): DOMException {
  return publicApiCallNotSent(scopeEndedReason());
}

export function refuseEndedScope(scope: BrainRequestScope): void {
  if (scope.signal.aborted) throw endedScopeRefusal();
}

export function sendWithinScope<T>(
  scope: BrainRequestScope,
  own: AbortSignal | null | undefined,
  send: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  try {
    refuseEndedScope(scope);
  } catch (error) {
    return Promise.reject(error);
  }
  const cut = new AbortController();
  const end = () => cut.abort(scopeEndedReason());
  scope.signal.addEventListener('abort', end, { once: true });
  const signal = own ? AbortSignal.any([own, cut.signal]) : cut.signal;
  return send(signal).finally(() => scope.signal.removeEventListener('abort', end));
}

function pageTimeoutMs(brain?: ShownBrain | null): number | undefined {
  return hasBrainServer() && localPageServer(brain) ? PUBLIC_API_CLIENT_TIMEOUT_MS : undefined;
}

function desktopAccountId(): string | null {
  const shown = getShownBrain();
  return shown?.kind === 'cloud' ? shown.brain.account.accountId : pageAccountId();
}

export type PublicApiConnectOutcome =
  | { readonly client: PublicApiClient }
  | { readonly missing: 'credential' | 'origin' };

export async function connectPublicApi(
  options: PublicApiConnectOptions,
): Promise<PublicApiClient | undefined> {
  const outcome = await connectPublicApiOutcome(options);
  return 'client' in outcome ? outcome.client : undefined;
}

export async function connectPublicApiOutcome({
  validation,
  cache,
  observe,
}: PublicApiConnectOptions): Promise<PublicApiConnectOutcome> {
  if (typeof window === 'undefined') return { missing: 'origin' };
  const { createPublicApiClient } = await import('@inkeep/openknowledge-core/public-api');
  if (window.okDesktop !== undefined) {
    const accountId = desktopAccountId();
    if (accountId === null) return { missing: 'credential' };
    const { transport } = configuredClients().account({
      server: configuredClients().cloudServer,
      accountId,
    });
    return {
      client: createPublicApiClient({
        connection: { connectionType: APP_CONNECTION_TYPE },
        validation,
        origin: transport.origin,
        fetch: withCallerOptions(transport.fetch, cache, observe),
      }),
    };
  }
  if (!/^https?:$/.test(window.location.protocol)) return { missing: 'origin' };
  return {
    client: createPublicApiClient({
      connection: { connectionType: APP_CONNECTION_TYPE },
      validation,
      origin: window.location.origin,
      credentials: 'same-origin',
      timeoutMs: pageTimeoutMs(),
      fetch: publicApiFetch('account', cache, observe),
    }),
  };
}

interface BrainPublicApiDestination {
  readonly origin: string;
  readonly basePath?: `/${string}`;
}

export function currentBrainPublicApiDestination(): BrainPublicApiDestination | undefined {
  if (typeof window === 'undefined') return undefined;
  const transport = shownBrainTransport();
  if (transport === undefined) return undefined;
  if (transport !== 'page')
    return {
      origin: transport.origin,
      ...(transport.basePath === undefined ? {} : { basePath: transport.basePath }),
    };
  const prefix = getBrainDataPath();
  return {
    origin: window.location.origin,
    ...(prefix ? { basePath: prefix as `/${string}` } : {}),
  };
}

export interface BrainPublicApiEndpoint {
  readonly base: string;
  readonly brainId: string;
  readonly fetch: PublicApiFetch;
}

export function shownBrainPublicApiEndpoint(): BrainPublicApiEndpoint | undefined {
  if (typeof window === 'undefined') return undefined;
  const { brain, dataPath, brainId } = takeBrainApiReadBinding();
  const transport = brainTransport(brain);
  if (transport === undefined || brainId === null) return undefined;
  if (transport === 'page')
    return {
      base: dataPath ?? '',
      brainId,
      fetch: publicApiFetch('project'),
    };
  return {
    base: `${transport.origin}${transport.basePath ?? ''}`,
    brainId,
    fetch: (url, init) => transport.fetch(url, init),
  };
}

export async function connectBrainPublicApi(
  options: BrainPublicApiConnectOptions,
): Promise<PublicApiClient | undefined> {
  const { validation, cache, observe, beforeSend, closingPage, scope } = options;
  if (typeof window === 'undefined') return undefined;
  if (scope !== undefined) refuseEndedScope(scope);
  const { brain, dataPath: prefix } = resolveBrainBrainPin(options);
  const transport = brainTransport(brain);
  if (transport === undefined) return undefined;
  const { createPublicApiClient } = await import('@inkeep/openknowledge-core/public-api');
  const request =
    transport === 'page'
      ? publicApiFetch('project', cache, observe)
      : withCallerOptions(transport.fetch, cache, observe);
  const send: PublicApiFetch = (url, init) => {
    try {
      beforeSend?.();
    } catch (error) {
      throw publicApiCallNotSent(error);
    }
    const options = closingPage ? { ...init, keepalive: true } : init;
    return scope === undefined
      ? request(url, options)
      : sendWithinScope(scope, options.signal, (signal) => request(url, { ...options, signal }));
  };
  if (transport === 'page') {
    return createPublicApiClient({
      connection: { connectionType: APP_CONNECTION_TYPE },
      validation,
      origin: window.location.origin,
      ...(prefix ? { basePath: prefix as `/${string}` } : {}),
      credentials: 'same-origin',
      timeoutMs: pageTimeoutMs(brain),
      fetch: send,
    });
  }
  return createPublicApiClient({
    connection: { connectionType: APP_CONNECTION_TYPE },
    validation,
    origin: transport.origin,
    timeoutMs: brain?.kind === 'cloud' ? undefined : PUBLIC_API_CLIENT_TIMEOUT_MS,
    ...(transport.basePath === undefined ? {} : { basePath: transport.basePath }),
    fetch: send,
  });
}
