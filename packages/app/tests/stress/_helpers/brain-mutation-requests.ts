import type { Page, Request, Response, Route } from '@playwright/test';
import { fileActionsByPath } from '../../../../server/src/file-actions-by-path.test-helper.ts';
import { runsOnConvergedHost } from './converged-host.ts';

export type BrainMutation = 'create-page' | 'create-folder' | 'delete-path' | 'rename-path';

const CONVERGED_REQUESTS: Readonly<
  Record<BrainMutation, { readonly method: string; readonly path: RegExp }>
> = {
  'create-page': { method: 'POST', path: /^\/v1\/brains\/[^/]+\/documents$/ },
  'create-folder': { method: 'POST', path: /^\/v1\/brains\/[^/]+\/folders$/ },
  'delete-path': {
    method: 'DELETE',
    path: /^\/v1\/brains\/[^/]+\/(documents|folders|assets|symlinks)\/[^/]+$/,
  },
  'rename-path': {
    method: 'POST',
    path: /^\/v1\/brains\/[^/]+\/(documents|folders|assets)\/[^/]+\/move$/,
  },
};

function servesPath(mutation: BrainMutation, pathname: string): boolean {
  return runsOnConvergedHost()
    ? CONVERGED_REQUESTS[mutation].path.test(pathname)
    : pathname === `/api/${mutation}`;
}

function method(mutation: BrainMutation): string {
  return runsOnConvergedHost() ? CONVERGED_REQUESTS[mutation].method : 'POST';
}

export function isBrainMutationRequest(
  mutation: BrainMutation,
  request: Pick<Request, 'url' | 'method'>,
): boolean {
  return (
    request.method() === method(mutation) && servesPath(mutation, new URL(request.url()).pathname)
  );
}

export function isBrainMutationResponse(
  mutation: BrainMutation,
): (response: Pick<Response, 'request'>) => boolean {
  return (response) => isBrainMutationRequest(mutation, response.request());
}

export async function routeBrainMutation(
  page: Page,
  mutation: BrainMutation,
  handler: (route: Route) => Promise<void> | void,
  { times = Number.POSITIVE_INFINITY }: { readonly times?: number } = {},
): Promise<() => Promise<void>> {
  let remaining = times;
  const matches = (url: URL) => servesPath(mutation, url.pathname);
  const routed = (route: Route) => {
    if (remaining === 0 || !isBrainMutationRequest(mutation, route.request()))
      return route.fallback();
    remaining -= 1;
    return handler(route);
  };
  await page.route(matches, routed);
  return () => page.unroute(matches, routed);
}

export function brainFileActions(baseURL: string) {
  return fileActionsByPath(async (requestMethod, path, body) => {
    const response = await fetch(`${baseURL}/v1/brains/local/${path}`, {
      method: requestMethod,
      headers: { 'openknowledge-connection-type': 'browser', 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    const json = response.headers.get('content-type')?.includes('json') === true;
    return { status: response.status, body: json && text !== '' ? JSON.parse(text) : text };
  });
}

export async function deleteBrainPath(
  baseURL: string,
  kind: 'file' | 'folder',
  path: string,
): Promise<void> {
  if (runsOnConvergedHost()) {
    const answer = await brainFileActions(baseURL).delete({ kind, path, permanent: true });
    if (answer.status === 200 || answer.status === 404) return;
    throw new Error(
      `deleting ${kind} ${path} failed: ${answer.status} ${JSON.stringify(answer.body)}`,
    );
  }
  const res = await fetch(`${baseURL}/api/delete-path`, {
    method: method('delete-path'),
    headers: { 'openknowledge-connection-type': 'browser', 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind, path, permanent: true }),
  });
  if (res.ok || res.status === 404) return;
  throw new Error(`deleting ${kind} ${path} failed: ${res.status} ${await res.text()}`);
}
