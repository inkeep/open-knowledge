import type { callBrainFiles } from '@/lib/brain-api-fetch';
import { fetchWithinScope } from '@/lib/client-fetch';
import { type BrainRequestScope, sendWithinScope } from '@/lib/public-api-client';

const BRAIN_ROUTE = /^(?:\/projects\/[^/]+)?\/v1\/brains\/[^/]+\/(.+)$/;
const LOCAL_ROUTE = /^\/v1\/local\/(.+)$/;

function requestUrl(input: RequestInfo | URL): URL {
  return new URL(input instanceof Request ? input.url : String(input), 'http://localhost');
}

export function brainApiRoute(input: RequestInfo | URL): string | null {
  return BRAIN_ROUTE.exec(requestUrl(input).pathname)?.[1] ?? null;
}

export function localApiRoute(input: RequestInfo | URL): string | null {
  return LOCAL_ROUTE.exec(requestUrl(input).pathname)?.[1] ?? null;
}

export function brainApiQuery(input: RequestInfo | URL): URLSearchParams {
  return requestUrl(input).searchParams;
}

const PATH_DOWNLOAD_ROUTE = /\/v1\/brains\/([^/]+)\/assets\/download$/;

export function assetRoutePath(input: RequestInfo | URL): string | null {
  const url = requestUrl(input);
  return PATH_DOWNLOAD_ROUTE.test(url.pathname) ? url.searchParams.get('path') : null;
}

export function assetRouteBrainId(input: RequestInfo | URL): string | null {
  const brainId = PATH_DOWNLOAD_ROUTE.exec(requestUrl(input).pathname)?.[1];
  return brainId === undefined ? null : decodeURIComponent(brainId);
}

export function publicApiError(
  status: number,
  code: string,
  message: string,
  data?: unknown,
): Response {
  return Response.json({ code, message, ...(data === undefined ? {} : { data }) }, { status });
}

export function trashRestoreEntryId(input: RequestInfo | URL): string | null {
  const id = /^trash\/([^/]+)\/restore$/.exec(brainApiRoute(input) ?? '')?.[1];
  return id === undefined ? null : decodeURIComponent(id);
}

export const callBrainFilesByFetch: typeof callBrainFiles = (operation, { body, signal }) =>
  fetch(`brain:${operation}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });

export function fetchBrainFixture(
  path: string,
  { signal, scope }: { signal?: AbortSignal | null; scope?: BrainRequestScope } = {},
): Promise<Response> {
  return scope === undefined
    ? fetch(path, { signal })
    : sendWithinScope(scope, signal, (signal) => fetchWithinScope(path, { signal }, scope));
}
