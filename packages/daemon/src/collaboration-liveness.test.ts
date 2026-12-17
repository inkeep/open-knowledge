import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { afterEach, expect, test, vi } from 'vitest';
import {
  createDaemonLiveness,
  discoverDaemonLiveness,
  trackDaemonProvider,
} from './collaboration-liveness.ts';
import { createAuthenticatedTransport, DaemonAuthenticationError } from './transport.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test.each([
  [{ collaborationKeepAlive: 'ping' }, true],
  [{}, false],
  [{ collaborationKeepAlive: 'unknown' }, false],
  [null, false],
])('discovers only the advertised ping capability from %j', async (config, enabled) => {
  const liveness = createDaemonLiveness();
  const fetch = vi.fn(async () => Response.json(config));
  expect(await discoverDaemonLiveness(liveness, 'https://cloud.test/projects/p/', { fetch })).toBe(
    true,
  );
  expect(liveness.enabled).toBe(enabled);
  expect(fetch).toHaveBeenCalledWith(
    'https://cloud.test/brains/p/v1/brains/p/server',
    expect.objectContaining({
      signal: expect.any(AbortSignal),
      redirect: 'error',
    }),
  );
});

test.each([401, 403])('does not downgrade authentication status %i to fallback', async (status) => {
  await expect(
    discoverDaemonLiveness(createDaemonLiveness(), 'https://cloud.test/projects/p', {
      fetch: async () => new Response(null, { status }),
    }),
  ).rejects.toBeInstanceOf(DaemonAuthenticationError);
});

test('preserves transport authentication errors and falls back for ordinary failures', async () => {
  const liveness = createDaemonLiveness();
  const error = new DaemonAuthenticationError();
  await expect(
    discoverDaemonLiveness(liveness, 'https://cloud.test/projects/p', {
      fetch: async () => {
        throw error;
      },
    }),
  ).rejects.toBe(error);
  for (const fetch of [
    async () => {
      throw new TypeError('offline');
    },
    async () => new Response('invalid json'),
    async () => new Response(null, { status: 404 }),
  ]) {
    await discoverDaemonLiveness(liveness, 'https://cloud.test/projects/p', { fetch });
    expect(liveness.enabled).toBe(false);
  }
});

test('bounds a stalled discovery and ignores a capability that arrives late', async () => {
  vi.useFakeTimers();
  const liveness = createDaemonLiveness();
  const response = Promise.withResolvers<Response>();
  const discovery = discoverDaemonLiveness(liveness, 'https://cloud.test/projects/p', {
    fetch: () => response.promise,
  });
  await vi.advanceTimersByTimeAsync(5_000);
  await discovery;
  expect(liveness.enabled).toBe(false);
  response.resolve(Response.json({ collaborationKeepAlive: 'ping' }));
  await response.promise;
  expect(liveness.enabled).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

test('a paced folder that waits longer than the discovery deadline for its turn still learns the ping capability', async () => {
  vi.useFakeTimers();
  const liveness = createDaemonLiveness();
  const transport = createAuthenticatedTransport(
    'https://cloud.test/brains/p',
    async () => ({}),
    async () => Response.json({ collaborationKeepAlive: 'ping' }),
    undefined,
    undefined,
    undefined,
    {
      wait: () => new Promise((resolve) => setTimeout(resolve, 6_000)),
      deferUntil: () => {},
    },
  );
  const discovery = discoverDaemonLiveness(liveness, 'https://cloud.test/brains/p', transport);
  await vi.advanceTimersByTimeAsync(6_000);
  expect(await discovery).toBe(true);
  expect(liveness.enabled).toBe(true);
});

test('a paced capability read the server never answers after its turn ends within the discovery deadline', async () => {
  vi.useFakeTimers();
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    const deadline = new AbortController();
    setTimeout(
      () => deadline.abort(new DOMException('The operation timed out.', 'TimeoutError')),
      ms,
    );
    return deadline.signal;
  });
  const liveness = createDaemonLiveness();
  const transport = createAuthenticatedTransport(
    'https://cloud.test/brains/p',
    async () => ({}),
    (_input, init) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      return promise;
    },
    undefined,
    undefined,
    undefined,
    {
      wait: () => new Promise((resolve) => setTimeout(resolve, 6_000)),
      deferUntil: () => {},
    },
  );
  let outcome: boolean | undefined;
  void discoverDaemonLiveness(liveness, 'https://cloud.test/brains/p', transport).then(
    (settled) => {
      outcome = settled;
    },
  );
  await vi.advanceTimersByTimeAsync(6_000 + 4_999);
  expect(outcome).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(outcome).toBe(false);
  expect(liveness.enabled).toBe(false);
});

test('destroying a tracked provider removes its listeners and stops the Node ticker', () => {
  vi.useFakeTimers();
  const socket = new HocuspocusProviderWebsocket({ url: 'ws://localhost', autoConnect: false });
  const provider = new HocuspocusProvider({
    websocketProvider: socket,
    name: 'quiet',
    awareness: null,
  });
  const liveness = createDaemonLiveness();
  const before = vi.getTimerCount();
  trackDaemonProvider(liveness, provider);
  trackDaemonProvider(liveness, provider);
  expect(vi.getTimerCount()).toBe(before + 1);
  liveness.setMode('ping');
  expect(vi.getTimerCount()).toBe(before + 1);
  provider.destroy();
  expect(vi.getTimerCount()).toBe(before);
  expect(Object.values(provider.callbacks).every((listeners) => listeners.length === 0)).toBe(true);
  socket.destroy();
  provider.document.destroy();
});

function quietProvider() {
  const socket = new HocuspocusProviderWebsocket({ url: 'ws://localhost', autoConnect: false });
  const provider = new HocuspocusProvider({
    websocketProvider: socket,
    name: 'quiet',
    awareness: null,
  });
  provider.attach();
  const close = vi.fn();
  const sent: Uint8Array[] = [];
  socket.webSocket = {
    identifier: 'quiet',
    readyState: 1,
    send: (data: Uint8Array) => sent.push(data),
    close,
    removeEventListener: () => {},
  } as unknown as WebSocket;
  socket.webSocketHandlers.quiet = {};
  socket.lastMessageReceived = Date.now() - 20_000;
  provider.synced = true;
  const emitSocket = (event: string, payload: unknown): void => {
    (socket as unknown as { emit(event: string, payload: unknown): void }).emit(event, payload);
  };
  const destroy = (): void => {
    provider.destroy();
    socket.destroy();
    provider.document.destroy();
  };
  const sentTypes = (): number[] => sent.map((frame) => frame[1 + (frame[0] ?? 0)] ?? -1);
  return { provider, socket, close, sentTypes, emitSocket, destroy };
}

const SYNC_MESSAGE = 0;
const AUTH_MESSAGE = 2;
const CLOSE_MESSAGE = 7;

test('a socket that closes before answering a probe leaves a clean document clean', () => {
  const liveness = createDaemonLiveness();
  const { provider, emitSocket, destroy } = quietProvider();
  trackDaemonProvider(liveness, provider);
  try {
    liveness.tick();
    expect(provider.hasUnsyncedChanges).toBe(true);
    emitSocket('close', { event: { code: 1006 } });
    expect(provider.hasUnsyncedChanges).toBe(false);
  } finally {
    destroy();
  }
});

test('a write made during an unanswered probe stays unsynced after the socket closes', () => {
  const liveness = createDaemonLiveness();
  const { provider, emitSocket, destroy } = quietProvider();
  trackDaemonProvider(liveness, provider);
  try {
    liveness.tick();
    provider.incrementUnsyncedChanges();
    provider.decrementUnsyncedChanges();
    emitSocket('close', { event: { code: 1006 } });
    expect(provider.hasUnsyncedChanges).toBe(true);
  } finally {
    destroy();
  }
});

test('a temporarily unavailable rejection reconnects even before the provider has synced', () => {
  const liveness = createDaemonLiveness();
  const { provider, close, destroy } = quietProvider();
  provider.synced = false;
  trackDaemonProvider(liveness, provider);
  try {
    provider.permissionDeniedHandler('temporarily-unavailable');
    expect(close).toHaveBeenCalledTimes(1);
    provider.permissionDeniedHandler('forbidden');
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    destroy();
  }
});

test('an authenticated provider answers a hibernation rejoin on the same socket', async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(1);
  const liveness = createDaemonLiveness();
  const { provider, socket, close, sentTypes, destroy } = quietProvider();
  Object.assign(socket, { status: 'connected', receivedOnOpenPayload: {} });
  const webSocket = socket.webSocket;
  trackDaemonProvider(liveness, provider);
  try {
    provider.authenticatedHandler('read-write');
    provider.permissionDeniedHandler('temporarily-unavailable');
    provider.permissionDeniedHandler('temporarily-unavailable');
    await vi.advanceTimersByTimeAsync(249);
    expect(sentTypes()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sentTypes()).toEqual([CLOSE_MESSAGE, AUTH_MESSAGE, SYNC_MESSAGE]);
    expect(close).not.toHaveBeenCalled();
    expect(socket.webSocket).toBe(webSocket);
    expect(provider.isAttached).toBe(true);

    provider.authenticatedHandler('read-write');
    provider.permissionDeniedHandler('temporarily-unavailable');
    await vi.advanceTimersByTimeAsync(499);
    expect(sentTypes()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(sentTypes()).toHaveLength(6);

    provider.authenticatedHandler('read-write');
    provider.synced = true;
    provider.permissionDeniedHandler('temporarily-unavailable');
    await vi.advanceTimersByTimeAsync(250);
    expect(sentTypes().slice(6)).toEqual([CLOSE_MESSAGE, AUTH_MESSAGE, SYNC_MESSAGE]);
    expect(close).not.toHaveBeenCalled();
  } finally {
    destroy();
  }
});

test('a refusal on a socket the provider never authenticated on still reconnects', () => {
  const liveness = createDaemonLiveness();
  const { provider, socket, close, sentTypes, destroy } = quietProvider();
  trackDaemonProvider(liveness, provider);
  try {
    provider.authenticatedHandler('read-write');
    const replacement = vi.fn();
    socket.webSocket = { ...socket.webSocket, close: replacement } as unknown as WebSocket;
    provider.permissionDeniedHandler('temporarily-unavailable');
    expect(replacement).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    expect(sentTypes()).toEqual([]);
  } finally {
    destroy();
  }
});

test('destroying a provider cancels its pending rejoin', () => {
  vi.useFakeTimers();
  const baseline = vi.getTimerCount();
  const liveness = createDaemonLiveness();
  const { provider, destroy } = quietProvider();
  trackDaemonProvider(liveness, provider);
  provider.authenticatedHandler('read-write');
  const tracked = vi.getTimerCount();
  provider.permissionDeniedHandler('temporarily-unavailable');
  expect(vi.getTimerCount()).toBe(tracked + 1);
  destroy();
  expect(vi.getTimerCount()).toBe(baseline);
});

test('an unreachable or failing config read keeps the known mode and reports it unsettled', async () => {
  const liveness = createDaemonLiveness();
  await discoverDaemonLiveness(liveness, 'https://cloud.test/projects/p', {
    fetch: async () => Response.json({ collaborationKeepAlive: 'ping' }),
  });
  expect(liveness.enabled).toBe(true);
  for (const fetch of [
    async () => {
      throw new TypeError('offline');
    },
    async () => new Response(null, { status: 503 }),
  ]) {
    await expect(
      discoverDaemonLiveness(liveness, 'https://cloud.test/projects/p', { fetch }),
    ).resolves.toBe(false);
    expect(liveness.enabled).toBe(true);
  }
  await expect(
    discoverDaemonLiveness(liveness, 'https://cloud.test/projects/p', {
      fetch: async () => Response.json({}),
    }),
  ).resolves.toBe(true);
  expect(liveness.enabled).toBe(false);
});

test('a missing server-facts operation settles discovery and disables a previously enabled mode', async () => {
  const liveness = createDaemonLiveness();
  liveness.setMode('ping');
  expect(
    await discoverDaemonLiveness(liveness, 'https://cloud.test/projects/p', {
      fetch: async () => new Response(null, { status: 404 }),
    }),
  ).toBe(true);
  expect(liveness.enabled).toBe(false);
});
