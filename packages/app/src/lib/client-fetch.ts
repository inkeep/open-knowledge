import { CLIENT_RUNTIME_VERSION_FALLBACK } from '@inkeep/openknowledge-core/client-version';
import { isCloudBrainPath } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  CLOUD_AUTH_ERROR,
  CLOUD_REQUEST_HEADER,
  CLOUD_RESPONSE_HEADER,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  brainBootstrapPath,
  FILE_TRANSFER_UPLOAD_PART,
  FILE_TRANSFER_UPLOAD_USAGE,
  isBrainBootstrapPath,
  PUBLIC_API_BRAIN_NOT_FOUND_MESSAGE,
  publicApiAnswerEndsSession,
} from '@inkeep/openknowledge-core/public-api';
import * as z from 'zod';
import { BROWSER_RUNTIME_VERSION, browserClientVersionHeaders } from '@/lib/client-version';
import { reportAppUpdateRequired } from './app-update-required';
import { getBrowserBrainId, getBrowserBrainPrincipal, isCloudHost } from './brain-capabilities';
import {
  brainScopeFromPath,
  getBrainDataPath,
  getBrainScope,
  getBrainScopeGeneration,
  getShownBrain,
  initializeBrainScope,
  type LocalPageServer,
  localPageServer,
} from './brain-scope';
import { notifyConnectionRecovered } from './connectivity-retry';
import { nameLocalBrainRequest } from './local-brain-request';
import { pageAccountId } from './page-account';
import { type BrainRequestScope, routePublicApiRequests } from './public-api-client';
import {
  beginServerExchange,
  noteServerAnswered,
  type ServerExchange,
} from './server-reachability';

interface ClientFetchConfig {
  apiOrigin?: string;
  onBrainUnauthorized?: (brainPath: string) => void;
  onBrainAccessRefused?: () => void;
  onBrainEntered?: (brainPath: string) => void;
  onBrainAuthorized?: () => void;
  onBrainAccountChanged?: () => void;
  onPageAccountChanged?: () => void;
  getBrainSessionRevision?: () => number;
}

const FETCH_WRAPPER_MARKER = Symbol.for('ok.client.fetchWrapper');

type ResponseVerdict = (response: Response) => boolean | Promise<boolean>;

type ApiRequestKind = 'project' | 'account' | 'other';

const statusEndsBrainSession: ResponseVerdict = (response) => response.status === 401;

const desktopOwnsSession: ResponseVerdict = () => false;

const UPLOAD_FILE_TRANSFER_PATHS = [FILE_TRANSFER_UPLOAD_USAGE, FILE_TRANSFER_UPLOAD_PART].map(
  ({ path }) => new RegExp(`${path.replace(/\{[^}]+\}/g, '[^/]+')}$`),
);

const isUploadFileTransfer = (url: URL | string): boolean => {
  const { pathname } = new URL(url, window.location.href);
  return UPLOAD_FILE_TRANSFER_PATHS.some((route) => route.test(pathname));
};

const publicApiSessionVerdict = (url: URL | string): ResponseVerdict =>
  isUploadFileTransfer(url) ? statusEndsBrainSession : publicApiAnswerEndsSession;

const plainTextBrainRefusal: ResponseVerdict = (response) =>
  response.status === 404 &&
  response.headers.get('content-type')?.startsWith('text/plain') === true;

const BRAIN_NOT_FOUND_PROBLEM = 'urn:openknowledge:error:not-found';

function mediaTypeOf(response: Response): string | undefined {
  return response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
}

const TransferBrainNotFoundSchema = z.object({
  code: z.literal('NOT_FOUND'),
  data: z.object({ resource: z.literal('brain') }),
});

const fileTransferBrainRefusal: ResponseVerdict = async (response) => {
  if (plainTextBrainRefusal(response)) return true;
  if (response.status !== 404 || mediaTypeOf(response) !== 'application/json') return false;
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => undefined);
  return TransferBrainNotFoundSchema.safeParse(body).success;
};

const BootstrapNotFoundSchema = z.object({
  code: z.literal('NOT_FOUND'),
  message: z.literal(PUBLIC_API_BRAIN_NOT_FOUND_MESSAGE),
  data: z.object({ type: z.literal(BRAIN_NOT_FOUND_PROBLEM) }),
});

const bootstrapBrainRefusal: ResponseVerdict = async (response) => {
  if (response.status !== 404 || response.redirected) return false;
  if (mediaTypeOf(response) !== 'application/json') return false;
  let body: unknown;
  try {
    body = await response.clone().json();
  } catch {
    return false;
  }
  return BootstrapNotFoundSchema.safeParse(body).success;
};

const publicApiBrainRefusal = (url: URL | string): ResponseVerdict =>
  isUploadFileTransfer(url)
    ? fileTransferBrainRefusal
    : isBrainBootstrapPath(new URL(url, window.location.href).pathname)
      ? bootstrapBrainRefusal
      : plainTextBrainRefusal;

type ScopedApiFetch = (
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  scope: BrainRequestScope,
) => Promise<Response>;

type WrappedFetch = typeof fetch & {
  [FETCH_WRAPPER_MARKER]?: true;
};

// precedent #project-scope-as-one-unit app-wide: the page installs one fetch wrapper for its lifetime, and each request carries its own scope.
let installedScopedFetch: ScopedApiFetch | undefined;

export function fetchWithinScope(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  scope: BrainRequestScope,
): Promise<Response> {
  return installedScopedFetch === undefined
    ? fetch(input, init)
    : installedScopedFetch(input, init, scope);
}

export function currentBrainScopeId(): string | null {
  if (typeof window === 'undefined') return null;
  return getBrainScope().brainPath ?? getBrowserBrainId();
}

interface BrainPageFlags {
  readonly scopeGeneration: number;
  handlingUnauthorized: boolean;
  authorizationGeneration: number;
  accountChanged: boolean;
  brainEntered: boolean;
}

function brainPageFlags(scopeGeneration: number): BrainPageFlags {
  return {
    scopeGeneration,
    handlingUnauthorized: false,
    authorizationGeneration: 0,
    accountChanged: false,
    brainEntered: false,
  };
}

interface RequestScope {
  readonly generation: number;
  readonly brainPrefix: string | null;
  readonly apiOrigin: string | undefined;
  readonly local: LocalPageServer | undefined;
  readonly cloudBrain: boolean;
}

export function installClientFetchWrapper(config: ClientFetchConfig = {}): void {
  if (typeof window === 'undefined') return;

  const current = window.fetch as WrappedFetch;
  if (current[FETCH_WRAPPER_MARKER]) return;

  initializeBrainScope(brainScopeFromPath(window.location.pathname ?? ''));
  const desktop = window.okDesktop !== undefined;
  const requestScope = (binding?: BrainRequestScope): RequestScope => {
    const shown = binding === undefined ? getShownBrain() : binding.brain;
    const local = localPageServer(shown);
    return {
      generation: getBrainScopeGeneration(),
      brainPrefix: desktop ? null : binding === undefined ? getBrainDataPath() : binding.dataPath,
      apiOrigin: desktop ? local?.origin : undefined,
      local,
      cloudBrain: shown?.kind === 'cloud',
    };
  };
  const brainSession = (scope: RequestScope): boolean =>
    scope.brainPrefix !== null || scope.cloudBrain;
  const sessionVerdict = (scope: RequestScope, verdict: ResponseVerdict): ResponseVerdict =>
    scope.brainPrefix !== null ? verdict : desktopOwnsSession;
  const addressedToScope = (scope: RequestScope, url: URL | string): boolean => {
    if (scope.brainPrefix === null) return true;
    const { pathname } = new URL(url, window.location.origin);
    if (pathname.startsWith(`${scope.brainPrefix}/`)) return true;
    const alias = scope.brainPrefix.split('/');
    return (
      !isCloudBrainPath(scope.brainPrefix) &&
      alias.length === 3 &&
      alias[1] !== undefined &&
      alias[2] !== undefined &&
      pathname === brainBootstrapPath(alias[2], alias[1])
    );
  };

  const origFetch = window.fetch.bind(window);
  const versionHeaders = browserClientVersionHeaders();
  let page = brainPageFlags(getBrainScopeGeneration());
  const currentPage = (): BrainPageFlags => {
    const scopeGeneration = getBrainScopeGeneration();
    if (page.scopeGeneration !== scopeGeneration) page = brainPageFlags(scopeGeneration);
    return page;
  };
  const observeResponse = (
    response: Response,
    scope: RequestScope,
    kind: ApiRequestKind,
    principalChecked: boolean,
    requestGeneration: number,
    sessionRevision: number | undefined,
    sessionEnded: boolean,
    brainRefused: boolean,
    exchange: ServerExchange,
  ): Response => {
    if (
      kind === 'account' &&
      response.status === 409 &&
      response.headers.get(CLOUD_RESPONSE_HEADER.authError) === CLOUD_AUTH_ERROR.principalMismatch
    ) {
      config.onPageAccountChanged?.();
      return response;
    }
    const minAppVersion = response.headers.get(CLOUD_RESPONSE_HEADER.minAppVersion);
    if (response.status === 409 && minAppVersion !== null && isCloudHost())
      reportAppUpdateRequired({
        source: 'http-refusal',
        appVersion:
          BROWSER_RUNTIME_VERSION === CLIENT_RUNTIME_VERSION_FALLBACK
            ? undefined
            : BROWSER_RUNTIME_VERSION,
        minAppVersion,
      });
    if (scope.generation !== getBrainScopeGeneration()) return response;
    if (sessionRevision !== config.getBrainSessionRevision?.()) return response;
    const brainApi = kind === 'project';
    const flags = currentPage();
    const { brainPrefix } = scope;
    const answered = response.ok || response.status === 304;
    if (answered) {
      noteServerAnswered(exchange);
      notifyConnectionRecovered();
    }
    if (brainApi && answered && !flags.brainEntered) {
      flags.brainEntered = true;
      if (brainPrefix) config.onBrainEntered?.(getBrainScope().brainPath ?? brainPrefix);
    }
    if (brainApi && brainRefused) config.onBrainAccessRefused?.();
    if (
      brainApi &&
      requestGeneration === flags.authorizationGeneration &&
      response.status === 409 &&
      response.headers.get(CLOUD_RESPONSE_HEADER.authError) === CLOUD_AUTH_ERROR.principalMismatch
    ) {
      if (!flags.accountChanged) {
        flags.accountChanged = true;
        flags.authorizationGeneration++;
        config.onBrainAccountChanged?.();
      }
      return response;
    }
    if (
      sessionEnded &&
      requestGeneration === flags.authorizationGeneration &&
      !flags.handlingUnauthorized &&
      config.onBrainUnauthorized
    ) {
      flags.handlingUnauthorized = true;
      flags.authorizationGeneration++;
      config.onBrainUnauthorized(getBrainScope().brainPath ?? brainPrefix ?? '');
    } else if (
      brainApi &&
      principalChecked &&
      answered &&
      requestGeneration === flags.authorizationGeneration
    ) {
      if (flags.handlingUnauthorized || flags.accountChanged) flags.authorizationGeneration++;
      flags.handlingUnauthorized = false;
      flags.accountChanged = false;
      config.onBrainAuthorized?.();
    }
    return response;
  };

  const sendApiRequest = (
    scope: RequestScope,
    kind: ApiRequestKind,
    principalChecked: boolean,
    sessionVerdict: ResponseVerdict,
    brainRefusal: ResponseVerdict,
    existingHeaders: HeadersInit | undefined,
    request: (headers: Headers) => Promise<Response>,
  ): Promise<Response> => {
    const brainApi = kind === 'project';
    const requestGeneration = currentPage().authorizationGeneration;
    const sessionRevision = config.getBrainSessionRevision?.();
    const requestHeaders = { ...versionHeaders };
    if (brainApi && BROWSER_RUNTIME_VERSION !== CLIENT_RUNTIME_VERSION_FALLBACK)
      requestHeaders[CLOUD_REQUEST_HEADER.appVersion] = BROWSER_RUNTIME_VERSION;
    const expectedPrincipalId = brainApi
      ? (getBrowserBrainPrincipal()?.id ?? pageAccountId() ?? undefined)
      : kind === 'account'
        ? (pageAccountId() ?? getBrowserBrainPrincipal()?.id)
        : undefined;
    const callerNamedPrincipal = new Headers(existingHeaders).has(
      CLOUD_REQUEST_HEADER.expectedPrincipalId,
    );
    if (expectedPrincipalId !== undefined && !callerNamedPrincipal)
      requestHeaders[CLOUD_REQUEST_HEADER.expectedPrincipalId] = expectedPrincipalId;
    const headers = mergeHeaders(existingHeaders, requestHeaders);
    const exchange = beginServerExchange();
    return request(headers).then(async (response) => {
      const sessionEnded =
        (brainApi || (kind === 'account' && getBrowserBrainPrincipal() !== null)) &&
        (await sessionVerdict(response));
      const brainRefused = brainApi && (await brainRefusal(response));
      return observeResponse(
        response,
        scope,
        kind,
        principalChecked,
        requestGeneration,
        sessionRevision,
        sessionEnded,
        brainRefused,
        exchange,
      );
    });
  };

  const send = (
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    binding?: BrainRequestScope,
  ): Promise<Response> => {
    const scope = requestScope(binding);
    if (scope.local?.brainId !== undefined) {
      const url = new URL(input instanceof Request ? input.url : String(input), scope.local.origin);
      if (url.origin === scope.local.origin && url.pathname === brainBootstrapPath('local')) {
        return input instanceof Request
          ? origFetch(
              input,
              nameLocalBrainRequest(
                { ...init, headers: init?.headers ?? input.headers },
                scope.local.brainId,
              ),
            )
          : origFetch(input, nameLocalBrainRequest(init ?? {}, scope.local.brainId));
      }
    }
    const target = resolveApiTarget(input, scope.apiOrigin);
    if (!target.isApi) return origFetch(input, init);
    if (scope.brainPrefix !== null) {
      const url = new URL(target.url, window.location.origin);
      url.pathname = scope.brainPrefix + url.pathname;
      target.url = url.href;
    }

    const namingBrain = (options: RequestInit) =>
      scope.local?.brainId !== undefined &&
      new URL(target.url, scope.local.origin).origin === scope.local.origin
        ? nameLocalBrainRequest(options, scope.local.brainId)
        : options;
    if (input instanceof Request) {
      return sendApiRequest(
        scope,
        brainSession(scope) ? 'project' : 'other',
        true,
        sessionVerdict(scope, statusEndsBrainSession),
        plainTextBrainRefusal,
        input.headers,
        (headers) => origFetch(new Request(target.url, input), namingBrain({ headers })),
      );
    }
    return sendApiRequest(
      scope,
      brainSession(scope) ? 'project' : 'other',
      true,
      sessionVerdict(scope, statusEndsBrainSession),
      plainTextBrainRefusal,
      init?.headers,
      (headers) => origFetch(target.url, namingBrain({ ...init, headers })),
    );
  };
  const wrapped = ((input: RequestInfo | URL, init?: RequestInit) =>
    send(input, init)) as WrappedFetch;

  wrapped[FETCH_WRAPPER_MARKER] = true;
  installedScopedFetch = send;
  window.fetch = wrapped;
  routePublicApiRequests(window, (brainOrAccount, url, init, via) => {
    const scope = requestScope();
    const otherBrain = brainOrAccount === 'project' && !addressedToScope(scope, url);
    return sendApiRequest(
      scope,
      brainOrAccount === 'account'
        ? 'account'
        : brainOrAccount === 'project' && !otherBrain && brainSession(scope)
          ? 'project'
          : 'other',
      false,
      otherBrain ? desktopOwnsSession : sessionVerdict(scope, publicApiSessionVerdict(url)),
      publicApiBrainRefusal(url),
      init.headers,
      (headers) =>
        via === undefined
          ? window.fetch(url, { ...init, headers })
          : via(url, { ...init, headers }),
    );
  });
}

function mergeHeaders(existing: HeadersInit | undefined, extra: Record<string, string>): Headers {
  const headers = new Headers(existing);
  for (const [name, value] of Object.entries(extra)) headers.set(name, value);
  return headers;
}

interface ApiTarget {
  isApi: boolean;
  url: string;
}

function resolveApiTarget(input: RequestInfo | URL, apiOrigin: string | undefined): ApiTarget {
  if (typeof input === 'string') {
    if (input.startsWith('/api/')) {
      return { isApi: true, url: apiOrigin ? apiOrigin + input : input };
    }
    const parsed = tryParseUrl(input);
    if (parsed && isLocalApiUrl(parsed, apiOrigin)) {
      return { isApi: true, url: rewriteToApiOrigin(parsed, input, apiOrigin) };
    }
    return { isApi: false, url: input };
  }

  const parsed = input instanceof URL ? input : tryParseUrl(input.url, window.location.origin);
  if (parsed && isLocalApiUrl(parsed, apiOrigin)) {
    const original = input instanceof URL ? input.href : input.url;
    return { isApi: true, url: rewriteToApiOrigin(parsed, original, apiOrigin) };
  }
  return { isApi: false, url: input instanceof URL ? input.href : input.url };
}

function rewriteToApiOrigin(parsed: URL, original: string, apiOrigin: string | undefined): string {
  if (apiOrigin && (parsed.origin === window.location.origin || parsed.protocol === 'file:')) {
    return apiOrigin + parsed.pathname + parsed.search + parsed.hash;
  }
  return original;
}

function tryParseUrl(url: string, base?: string): URL | null {
  try {
    return new URL(url, base);
  } catch {
    return null;
  }
}

function isLocalApiUrl(url: URL, apiOrigin: string | undefined): boolean {
  if (!url.pathname.startsWith('/api/')) return false;
  if (url.origin === window.location.origin || url.protocol === 'file:') return true;
  if (apiOrigin) {
    const api = tryParseUrl(apiOrigin);
    if (api && url.origin === api.origin) return true;
  }
  return false;
}
