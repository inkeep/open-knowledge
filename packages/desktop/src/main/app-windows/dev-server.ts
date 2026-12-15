import { APP_SHELL_ORIGIN, isAppShellAddress } from '@inkeep/openknowledge-core';
import type { AppSchemeRequest } from '../app-scheme.ts';
import { boundedCauseFacts } from '../ipc-log.ts';

export interface AppAddressRequest extends AppSchemeRequest {
  readonly headers: Headers;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export type AppAddressHandler = (request: AppAddressRequest) => Promise<Response>;

export type DevServerFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface DevServerForwarderDeps {
  readonly devServerUrl: string;
  readonly fetch: DevServerFetch;
  readonly log: { warn(data: Record<string, unknown>, message: string): void };
}

const HTML_CONTENT_TYPE = /^\s*text\/html\s*(;|$)/i;

function isHtml(response: Response): boolean {
  return HTML_CONTENT_TYPE.test(response.headers.get('content-type') ?? '');
}

function isAdmittedHtmlRequester(initiatorOrigin: string | undefined): boolean {
  return initiatorOrigin === undefined || initiatorOrigin === APP_SHELL_ORIGIN;
}

function carriesBody(method: string): boolean {
  return method !== 'GET' && method !== 'HEAD';
}

function fetchErrorCode(error: unknown): string {
  if (error instanceof Error) {
    const chromiumCode = /^net::ERR_[A-Z0-9_]+$/u.exec(error.message);
    if (chromiumCode !== null) return chromiumCode[0];
  }
  const { errCode } = boundedCauseFacts(error);
  return /^[A-Z0-9_]{1,64}$/u.exec(errCode ?? '')?.[0] ?? 'unknown';
}

export function createDevServerForwarder(deps: DevServerForwarderDeps): AppAddressHandler {
  const devServerOrigin = new URL(deps.devServerUrl).origin;
  return async (request) => {
    if (!isAppShellAddress(request.url)) return new Response(null, { status: 404 });
    const { pathname, search } = new URL(request.url);
    let headers = request.headers;
    if (
      request.method === 'GET' &&
      request.initiatorOrigin === APP_SHELL_ORIGIN &&
      headers.get('origin') === APP_SHELL_ORIGIN
    ) {
      headers = new Headers(headers);
      headers.delete('origin');
    }
    const init = {
      method: request.method,
      headers,
      ...(carriesBody(request.method) ? { body: await request.arrayBuffer() } : {}),
    };
    let response: Response;
    try {
      response = await deps.fetch(`${devServerOrigin}${pathname}${search}`, init);
    } catch (error) {
      deps.log.warn(
        { method: request.method, pathname, errCode: fetchErrorCode(error) },
        'could not forward a request to the development server',
      );
      throw error;
    }
    if (isHtml(response) && !isAdmittedHtmlRequester(request.initiatorOrigin)) {
      await response.body?.cancel();
      deps.log.warn(
        { initiatorOrigin: request.initiatorOrigin },
        'refused a development page to a requester outside the app',
      );
      return Response.error();
    }
    return response;
  };
}
