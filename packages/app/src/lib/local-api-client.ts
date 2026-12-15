import type { LocalApiClient, LocalApiClientOptions } from '@inkeep/openknowledge-core/local-api';
import { localPageServer } from './brain-scope';
import { nameLocalBrainRequest } from './local-brain-request';
import {
  type BrainRequestScope,
  publicApiFetch,
  refuseEndedScope,
  sendWithinScope,
} from './public-api-client';

interface LocalApiConnectOptions extends Pick<LocalApiClientOptions, 'validation' | 'timeoutMs'> {
  readonly keepalive?: boolean;
  readonly scope?: BrainRequestScope;
  readonly observe?: (response: Response) => void;
}

export function localServerOrigin(): string | undefined {
  return localPageServer()?.origin;
}

export async function connectLocalApi({
  validation,
  timeoutMs,
  keepalive = false,
  scope,
  observe,
}: LocalApiConnectOptions): Promise<LocalApiClient | undefined> {
  if (scope !== undefined) refuseEndedScope(scope);
  const server = localPageServer(scope?.brain);
  if (server === undefined) return undefined;
  const { createLocalApiClient } = await import('@inkeep/openknowledge-core/local-api');
  const page = publicApiFetch('project', undefined, observe);
  const send: typeof page =
    scope === undefined
      ? page
      : (url, init) =>
          sendWithinScope(scope, init?.signal, (signal) => page(url, { ...init, signal }));
  return createLocalApiClient({
    validation,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    origin: server.origin,
    credentials: 'same-origin',
    fetch: (url, init) => {
      const options = keepalive ? { ...init, keepalive: true } : init;
      return send(
        url,
        server.brainId === undefined ? options : nameLocalBrainRequest(options, server.brainId),
      );
    },
  });
}
