import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Dispatcher } from 'undici';
import { expect, onTestFinished, vi } from 'vitest';

export interface TunnelRecorder {
  url: string;
  tunnelTargets: string[];
}

export async function startTunnelRecorder(): Promise<TunnelRecorder> {
  const tunnelTargets: string[] = [];
  const proxy = createServer();
  proxy.on('connect', (request, socket) => {
    tunnelTargets.push(request.url ?? '');
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => new Promise<void>((resolve) => proxy.close(() => resolve())));
  return { url: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, tunnelTargets };
}

export async function expectTunnelledThrough(
  dispatcher: Dispatcher | undefined,
  proxy: TunnelRecorder,
): Promise<void> {
  expect(dispatcher).toBeDefined();
  const init: RequestInit & { dispatcher?: Dispatcher } = { dispatcher };
  await expect(fetch('https://127.0.0.1:65000/', init)).rejects.toThrow();
  expect(proxy.tunnelTargets).toEqual(['127.0.0.1:65000']);
}

export function stubProxyEnv(proxyUrl: string): void {
  for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
    vi.stubEnv(name, proxyUrl);
  }
  vi.stubEnv('NO_PROXY', '');
  vi.stubEnv('no_proxy', '');
  vi.stubEnv('NODE_USE_ENV_PROXY', undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
}

export function recordingDispatchers(fetchImpl: typeof fetch): {
  fetchImpl: typeof fetch;
  dispatchers: Map<string, Dispatcher | undefined>;
} {
  const dispatchers = new Map<string, Dispatcher | undefined>();
  return {
    dispatchers,
    fetchImpl: (async (
      input: RequestInfo | URL,
      init?: RequestInit & { dispatcher?: Dispatcher },
    ) => {
      dispatchers.set(String(input), init?.dispatcher);
      return fetchImpl(input, init);
    }) as typeof fetch,
  };
}
