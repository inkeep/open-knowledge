import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createCollaborationHost, parseKeepaliveConnectionId } from './collaboration-host.ts';
import {
  __resetWarnedForwardedHeaderRefusalForTests,
  HOST_NOT_ADMITTED_REMEDIATION,
  OPAQUE_ORIGIN_REFUSAL_DETAIL,
  PAGE_NOT_ADMITTED_REMEDIATION,
} from './ingress-policy.ts';
import { MCP_SESSION_ID_HEADER } from './mcp/agent-identity.ts';
import { brainCaller } from './mcp/brain/shared/caller.ts';

test.each([61, 62, 63, 64])(
  'keepalive accepts the canonical MCP key for a valid %i-character raw connection',
  (length) => {
    const raw = 'a'.repeat(length);
    const canonical = brainCaller('principal', { [MCP_SESSION_ID_HEADER]: raw }).connectionId;
    expect(parseKeepaliveConnectionId(`/collab/keepalive?connectionId=${canonical}`)).toBe(
      canonical,
    );
  },
);

test.each([
  'a'.repeat(65),
  `mcp-${'a'.repeat(65)}`,
  `api-${'a'.repeat(64)}`,
  `other-${'a'.repeat(64)}`,
  `mcp-${'a'.repeat(61)}/`,
  `mcp-sign-in-${'a'.repeat(55)}`,
])('keepalive rejects oversized raw or unsanctioned derived identity %s', (id) => {
  expect(
    parseKeepaliveConnectionId(`/collab/keepalive?connectionId=${encodeURIComponent(id)}`),
  ).toBeNull();
});

test.each(['legacy', 'a'.repeat(64), 'mcp-existing'])(
  'legacy keepalive identity %s remains byte-identical',
  (id) => {
    expect(parseKeepaliveConnectionId(`/collab/keepalive?connectionId=${id}`)).toBe(id);
  },
);

function createLog() {
  return {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  } as never;
}

function createSocket() {
  const value = new EventEmitter() as EventEmitter & { destroy: ReturnType<typeof vi.fn> };
  value.destroy = vi.fn(() => value.emit('close'));
  return value;
}

function request(url: string, host = 'localhost', origin?: string, remoteAddress = '127.0.0.1') {
  return {
    url,
    headers: { host, ...(origin === undefined ? {} : { origin }) },
    socket: { remoteAddress },
  } as never;
}

function createHocuspocus() {
  return {
    handleConnection: vi.fn(() => ({ handleMessage: vi.fn(), handleClose: vi.fn() })),
    getConnectionsCount: vi.fn(() => 0),
  } as never;
}

function callbackUpgrade(host: ReturnType<typeof createCollaborationHost>, ws: EventEmitter): void {
  vi.spyOn(host.wss, 'handleUpgrade').mockImplementation((_req, _socket, _head, callback) => {
    callback(ws as never);
    return host.wss;
  });
}

async function withTimeout<T>(promise: Promise<T>, ms = 2_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.allSettled(closers.splice(0).map((close) => close()));
  vi.restoreAllMocks();
});

beforeEach(() => {
  __resetWarnedForwardedHeaderRefusalForTests();
});

describe('createCollaborationHost', () => {
  test('leaves non-collaboration upgrades completely untouched', () => {
    const log = createLog();
    const host = createCollaborationHost({ hocuspocus: createHocuspocus(), log });
    const raw = createSocket();

    expect(host.handleUpgrade(request('/vite-hmr'), raw as never, Buffer.alloc(0))).toBe(false);
    expect(raw.destroy).not.toHaveBeenCalled();
    expect(raw.listenerCount('error')).toBe(0);
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.info).not.toHaveBeenCalled();
    expect(log.debug).not.toHaveBeenCalled();
  });

  test('routes thread then keepalive before bare collaboration', () => {
    const log = createLog();
    const hocuspocus = createHocuspocus();
    const host = createCollaborationHost({ hocuspocus, log, acpThreadManager: null });
    const thread = createSocket();
    expect(host.handleUpgrade(request('/collab/thread'), thread as never, Buffer.alloc(0))).toBe(
      true,
    );
    expect(thread.destroy).toHaveBeenCalledOnce();

    const keepaliveWs = new EventEmitter();
    callbackUpgrade(host, keepaliveWs);
    const keepalive = createSocket();
    expect(
      host.handleUpgrade(request('/collab/keepalive'), keepalive as never, Buffer.alloc(0)),
    ).toBe(true);

    const bareWs = new EventEmitter();
    callbackUpgrade(host, bareWs);
    const bare = createSocket();
    expect(host.handleUpgrade(request('/collab'), bare as never, Buffer.alloc(0))).toBe(true);
    expect(hocuspocus.handleConnection).toHaveBeenCalledOnce();
  });

  test('routes an admitted thread socket without forwarding it to Hocuspocus', () => {
    const log = createLog();
    const hocuspocus = createHocuspocus();
    const host = createCollaborationHost({
      hocuspocus,
      log,
      acpThreadManager: {} as never,
    });
    const threadWs = new EventEmitter() as EventEmitter & {
      close: () => void;
      send: () => void;
    };
    threadWs.close = () => {};
    threadWs.send = () => {};
    callbackUpgrade(host, threadWs);

    expect(
      host.handleUpgrade(request('/collab/thread'), createSocket() as never, Buffer.alloc(0)),
    ).toBe(true);
    expect(threadWs.listenerCount('message')).toBe(1);
    expect(hocuspocus.handleConnection).not.toHaveBeenCalled();
  });

  test('refuses local bad Host and foreign thread Origin', () => {
    const log = createLog();
    const host = createCollaborationHost({
      hocuspocus: createHocuspocus(),
      log,
      acpThreadManager: {} as never,
    });
    const badThread = createSocket();
    const badKeepalive = createSocket();
    const foreignOrigin = createSocket();

    host.handleUpgrade(
      request('/collab/thread', 'evil.example'),
      badThread as never,
      Buffer.alloc(0),
    );
    host.handleUpgrade(
      request('/collab/keepalive', 'evil.example'),
      badKeepalive as never,
      Buffer.alloc(0),
    );
    host.handleUpgrade(
      request('/collab/thread', 'localhost', 'https://evil.example'),
      foreignOrigin as never,
      Buffer.alloc(0),
    );
    expect(badThread.destroy).toHaveBeenCalledOnce();
    expect(badKeepalive.destroy).toHaveBeenCalledOnce();
    expect(foreignOrigin.destroy).toHaveBeenCalledOnce();
  });

  test('refuses forwarded bare collaboration upgrades', () => {
    const log = createLog();
    const hocuspocus = createHocuspocus();
    const host = createCollaborationHost({ hocuspocus, log });
    const raw = createSocket();
    const forwardedRequest = request('/collab') as {
      headers: Record<string, string>;
    };
    forwardedRequest.headers['x-forwarded-for'] = '203.0.113.7';

    expect(host.handleUpgrade(forwardedRequest as never, raw as never, Buffer.alloc(0))).toBe(true);
    expect(raw.destroy).toHaveBeenCalledOnce();
    expect(hocuspocus.handleConnection).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      { url: '/collab', host: 'localhost' },
      '[ingress] refused proxied WS upgrade: a local server serves only this machine',
    );
    expect(log.warn).toHaveBeenCalledWith(
      { handler: 'collab-upgrade' },
      expect.stringContaining('serves only this machine'),
    );
  });

  test('a PURE-LOCAL /collab still refuses a foreign Origin (localhost CSWSH)', () => {
    const log = createLog();
    const hocuspocus = createHocuspocus();
    const host = createCollaborationHost({
      hocuspocus,
      log,
    });
    callbackUpgrade(host, new EventEmitter());

    const attacker = createSocket();
    expect(
      host.handleUpgrade(
        request('/collab', 'localhost', 'https://evil.example'),
        attacker as never,
        Buffer.alloc(0),
      ),
    ).toBe(true);
    expect(attacker.destroy).toHaveBeenCalledOnce();
    expect(hocuspocus.handleConnection).not.toHaveBeenCalled();

    const otherPort = createSocket();
    expect(
      host.handleUpgrade(
        request('/collab', 'localhost:4000', 'http://localhost:5173'),
        otherPort as never,
        Buffer.alloc(0),
      ),
    ).toBe(true);
    expect(otherPort.destroy).toHaveBeenCalledOnce();
    expect(hocuspocus.handleConnection).not.toHaveBeenCalled();

    const appWs = new EventEmitter();
    callbackUpgrade(host, appWs);
    const app = createSocket();
    expect(
      host.handleUpgrade(
        request('/collab', 'localhost:5173', 'http://localhost:5173'),
        app as never,
        Buffer.alloc(0),
      ),
    ).toBe(true);
    expect(app.destroy).not.toHaveBeenCalled();

    const nativeWs = new EventEmitter();
    callbackUpgrade(host, nativeWs);
    const native = createSocket();
    expect(
      host.handleUpgrade(request('/collab', 'localhost'), native as never, Buffer.alloc(0)),
    ).toBe(true);
    expect(native.destroy).not.toHaveBeenCalled();
    expect(hocuspocus.handleConnection).toHaveBeenCalledTimes(2);
  });

  test("every /collab upgrade decides its Origin with the HTTP surfaces' predicate and logs its detail", () => {
    const log = createLog();
    const hocuspocus = createHocuspocus();
    const host = createCollaborationHost({
      hocuspocus,
      log,
    });
    callbackUpgrade(host, new EventEmitter());

    const routes = ['/collab', '/collab/thread', '/collab/keepalive'] as const;
    const refusedOrigins = [
      { origin: 'null', remediation: OPAQUE_ORIGIN_REFUSAL_DETAIL },
      { origin: 'file://', remediation: OPAQUE_ORIGIN_REFUSAL_DETAIL },
      { origin: 'https://evil.example', remediation: PAGE_NOT_ADMITTED_REMEDIATION },
    ];
    for (const route of routes) {
      for (const { origin, remediation } of refusedOrigins) {
        const socket = createSocket();
        expect(
          host.handleUpgrade(request(route, 'localhost', origin), socket as never, Buffer.alloc(0)),
        ).toBe(true);
        expect(socket.destroy, `${route} ${origin}`).toHaveBeenCalledOnce();
        expect(log.warn).toHaveBeenLastCalledWith(
          expect.objectContaining({ refusal: 'invalid-origin', origin, remediation }),
          `[collab] ${route} upgrade refused`,
        );
      }
    }
    expect(log.warn).toHaveBeenCalledTimes(routes.length * refusedOrigins.length);

    const desktop = createSocket();
    host.handleUpgrade(
      request('/collab', 'localhost', 'ok-app://localhost'),
      desktop as never,
      Buffer.alloc(0),
    );
    expect(desktop.destroy).not.toHaveBeenCalled();
    expect(hocuspocus.handleConnection).toHaveBeenCalledOnce();
  });

  test('a PURE-LOCAL /collab refuses a non-loopback Host or peer and warns for every refusal', () => {
    const log = createLog();
    const hocuspocus = createHocuspocus();
    const host = createCollaborationHost({
      hocuspocus,
      log,
    });
    callbackUpgrade(host, new EventEmitter());

    const foreignPage = createSocket();
    host.handleUpgrade(
      request('/collab', 'localhost', 'https://evil.example'),
      foreignPage as never,
      Buffer.alloc(0),
    );
    expect(foreignPage.destroy).toHaveBeenCalledOnce();

    const rebound = createSocket();
    expect(
      host.handleUpgrade(
        request('/collab', 'rebind.example:4000'),
        rebound as never,
        Buffer.alloc(0),
      ),
    ).toBe(true);
    expect(rebound.destroy).toHaveBeenCalledOnce();

    const remotePeer = createSocket();
    expect(
      host.handleUpgrade(
        request('/collab', 'localhost', undefined, '203.0.113.9'),
        remotePeer as never,
        Buffer.alloc(0),
      ),
    ).toBe(true);
    expect(remotePeer.destroy).toHaveBeenCalledOnce();

    const sameHostPage = createSocket();
    host.handleUpgrade(
      request('/collab', 'notes.example.com', 'https://notes.example.com:8443'),
      sameHostPage as never,
      Buffer.alloc(0),
    );
    expect(sameHostPage.destroy).toHaveBeenCalledOnce();
    expect(hocuspocus.handleConnection).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(4);
    expect(log.warn).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        refusal: 'invalid-origin',
        origin: 'https://evil.example',
        remediation: PAGE_NOT_ADMITTED_REMEDIATION,
      }),
      '[collab] /collab upgrade refused',
    );
    expect(log.warn).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({
        refusal: 'invalid-origin',
        origin: 'https://notes.example.com:8443',
        remediation: PAGE_NOT_ADMITTED_REMEDIATION,
      }),
      '[collab] /collab upgrade refused',
    );
    expect(log.warn).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        refusal: 'host-not-allowed',
        host: 'rebind.example:4000',
        remediation: HOST_NOT_ADMITTED_REMEDIATION,
      }),
      '[collab] /collab upgrade refused',
    );
    expect(log.warn).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ refusal: 'loopback-required', remoteAddress: '203.0.113.9' }),
      '[collab] /collab upgrade refused',
    );
  });

  test.each(['/collab/thread', '/collab/keepalive'])(
    'a PURE-LOCAL %s refuses a foreign Origin, a rebound Host and a non-loopback peer, warning for each',
    (route) => {
      const log = createLog();
      const hocuspocus = createHocuspocus();
      const host = createCollaborationHost({
        hocuspocus,
        log,
        acpThreadManager: {} as never,
      });
      const upgraded = vi.spyOn(host.wss, 'handleUpgrade').mockImplementation(() => host.wss);

      const foreignPage = createSocket();
      host.handleUpgrade(
        request(route, 'localhost', 'https://evil.example'),
        foreignPage as never,
        Buffer.alloc(0),
      );
      expect(foreignPage.destroy).toHaveBeenCalledOnce();

      const rebound = createSocket();
      host.handleUpgrade(request(route, 'rebind.example:4000'), rebound as never, Buffer.alloc(0));
      expect(rebound.destroy).toHaveBeenCalledOnce();

      const remotePeer = createSocket();
      host.handleUpgrade(
        request(route, 'localhost', undefined, '203.0.113.9'),
        remotePeer as never,
        Buffer.alloc(0),
      );
      expect(remotePeer.destroy).toHaveBeenCalledOnce();

      const sameHostPage = createSocket();
      host.handleUpgrade(
        request(route, 'notes.example.com', 'https://notes.example.com:8443'),
        sameHostPage as never,
        Buffer.alloc(0),
      );
      expect(sameHostPage.destroy).toHaveBeenCalledOnce();
      expect(upgraded).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalledTimes(4);
      expect(log.warn).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          refusal: 'invalid-origin',
          origin: 'https://evil.example',
          remediation: PAGE_NOT_ADMITTED_REMEDIATION,
        }),
        `[collab] ${route} upgrade refused`,
      );
      expect(log.warn).toHaveBeenNthCalledWith(
        4,
        expect.objectContaining({
          refusal: 'invalid-origin',
          origin: 'https://notes.example.com:8443',
          remediation: PAGE_NOT_ADMITTED_REMEDIATION,
        }),
        `[collab] ${route} upgrade refused`,
      );
      expect(log.warn).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          refusal: 'host-not-allowed',
          host: 'rebind.example:4000',
          remediation: HOST_NOT_ADMITTED_REMEDIATION,
        }),
        `[collab] ${route} upgrade refused`,
      );
      expect(log.warn).toHaveBeenNthCalledWith(
        3,
        expect.objectContaining({ refusal: 'loopback-required', remoteAddress: '203.0.113.9' }),
        `[collab] ${route} upgrade refused`,
      );

      const localPage = createSocket();
      host.handleUpgrade(
        request(route, 'localhost:5173', 'http://localhost:5173'),
        localPage as never,
        Buffer.alloc(0),
      );
      expect(localPage.destroy).not.toHaveBeenCalled();
      expect(upgraded).toHaveBeenCalledOnce();
    },
  );

  test('bootstraps presence only for a complete valid keepalive identity', async () => {
    const log = createLog();
    const setPresence = vi.fn();
    const host = createCollaborationHost({
      hocuspocus: createHocuspocus(),
      log,
      agentPresenceBroadcaster: { setPresence, getPresenceMap: () => ({}) } as never,
    });
    const validWs = new EventEmitter();
    callbackUpgrade(host, validWs);
    host.handleUpgrade(
      request(
        '/collab/keepalive?connectionId=agent_1&displayName=Agent&clientName=Claude&colorSeed=seed',
      ),
      createSocket() as never,
      Buffer.alloc(0),
    );
    const invalidWs = new EventEmitter();
    callbackUpgrade(host, invalidWs);
    host.handleUpgrade(
      request('/collab/keepalive?connectionId=bad%0Aid&displayName=Agent&clientName=Claude'),
      createSocket() as never,
      Buffer.alloc(0),
    );
    expect(setPresence).toHaveBeenCalledOnce();
    expect(setPresence).toHaveBeenCalledWith(
      'agent-agent_1',
      expect.objectContaining({ displayName: 'Agent' }),
    );
    await host.shutdown();
    validWs.emit('close');
  });

  test('closes an oversized collaboration message with policy code 1009', () => {
    const handleMessage = vi.fn();
    const hocuspocus = {
      handleConnection: vi.fn(() => ({ handleMessage, handleClose: vi.fn() })),
      getConnectionsCount: vi.fn(() => 0),
    } as never;
    const host = createCollaborationHost({ hocuspocus, log: createLog() });
    const ws = new EventEmitter() as EventEmitter & {
      close: ReturnType<typeof vi.fn>;
      terminate: ReturnType<typeof vi.fn>;
    };
    ws.close = vi.fn();
    ws.terminate = vi.fn();
    callbackUpgrade(host, ws);

    host.handleUpgrade(request('/collab'), createSocket() as never, Buffer.alloc(0));
    ws.emit('message', Buffer.alloc(1024 * 1024 + 1));

    expect(ws.close).toHaveBeenCalledWith(1009, 'Message Too Big');
    expect(handleMessage).not.toHaveBeenCalled();
  });

  test('an unsupported-length WebSocket error is logged as an oversized message and left to the 1009 close ws already started', () => {
    const log = createLog();
    const host = createCollaborationHost({ hocuspocus: createHocuspocus(), log });
    const ws = new EventEmitter() as EventEmitter & {
      terminate: ReturnType<typeof vi.fn>;
    };
    ws.terminate = vi.fn();
    callbackUpgrade(host, ws);
    host.handleUpgrade(request('/collab'), createSocket() as never, Buffer.alloc(0));

    ws.emit(
      'error',
      Object.assign(new Error('Max payload size exceeded'), {
        code: 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH',
      }),
    );

    expect(log.warn).toHaveBeenCalledWith(
      {
        event: 'collab-message-too-large',
        limit: 1024 * 1024,
      },
      'Collab WebSocket frame rejected by ws maxPayload before Yjs processing',
    );
    expect(log.error).not.toHaveBeenCalled();
    expect(ws.terminate).not.toHaveBeenCalled();
  });

  test('cancels keepalive cleanup when the same connection reconnects during grace', async () => {
    vi.useFakeTimers();
    try {
      const closeAllForAgent = vi.fn();
      const host = createCollaborationHost({
        hocuspocus: createHocuspocus(),
        log: createLog(),
        sessionManager: { closeAllForAgent } as never,
        keepaliveGraceMs: 1_000,
      });
      const firstWs = new EventEmitter();
      callbackUpgrade(host, firstWs);
      host.handleUpgrade(
        request('/collab/keepalive?connectionId=agent1'),
        createSocket() as never,
        Buffer.alloc(0),
      );
      firstWs.emit('close');

      const secondWs = new EventEmitter();
      callbackUpgrade(host, secondWs);
      host.handleUpgrade(
        request('/collab/keepalive?connectionId=agent1'),
        createSocket() as never,
        Buffer.alloc(0),
      );
      await vi.advanceTimersByTimeAsync(1_000);

      expect(closeAllForAgent).not.toHaveBeenCalled();
      await host.shutdown();
      secondWs.emit('close');
    } finally {
      vi.useRealTimers();
    }
  });

  test('contains synchronous upgrade throws and destroys the raw socket', () => {
    const log = createLog();
    const host = createCollaborationHost({ hocuspocus: createHocuspocus(), log });
    vi.spyOn(host.wss, 'handleUpgrade').mockImplementation(() => {
      throw new Error('upgrade failed');
    });
    const raw = createSocket();

    expect(host.handleUpgrade(request('/collab'), raw as never, Buffer.alloc(0))).toBe(true);
    expect(raw.destroy).toHaveBeenCalledOnce();
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error) }),
      expect.any(String),
    );
  });

  test('shares shutdown, drains sockets, cancels grace work, and awaits active cleanup', async () => {
    const log = createLog();
    const closeAllForAgent = vi.fn();
    const cleanup = Promise.withResolvers<void>();
    closeAllForAgent.mockReturnValue(cleanup.promise);
    const host = createCollaborationHost({
      hocuspocus: createHocuspocus(),
      log,
      sessionManager: { closeAllForAgent } as never,
      keepaliveGraceMs: 0,
    });
    const keepaliveWs = new EventEmitter();
    callbackUpgrade(host, keepaliveWs);
    const keepaliveRaw = createSocket();
    host.handleUpgrade(
      request('/collab/keepalive?connectionId=agent1'),
      keepaliveRaw as never,
      Buffer.alloc(0),
    );
    const bareWs = new EventEmitter();
    callbackUpgrade(host, bareWs);
    const bareRaw = createSocket();
    host.handleUpgrade(request('/collab'), bareRaw as never, Buffer.alloc(0));

    keepaliveWs.emit('close');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(closeAllForAgent).toHaveBeenCalledOnce();
    const first = host.shutdown();
    expect(host.shutdown()).toBe(first);
    keepaliveWs.emit('close');
    expect(keepaliveRaw.destroy).toHaveBeenCalled();
    expect(bareRaw.destroy).toHaveBeenCalled();
    let settled = false;
    void first.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    cleanup.resolve();
    await first;
  });

  test('cancels a pending keepalive grace timer during shutdown', async () => {
    vi.useFakeTimers();
    const closeAllForAgent = vi.fn();
    const host = createCollaborationHost({
      hocuspocus: createHocuspocus(),
      log: createLog(),
      sessionManager: { closeAllForAgent } as never,
      keepaliveGraceMs: 1_000,
    });
    const keepaliveWs = new EventEmitter();
    callbackUpgrade(host, keepaliveWs);
    host.handleUpgrade(
      request('/collab/keepalive?connectionId=agent1'),
      createSocket() as never,
      Buffer.alloc(0),
    );

    keepaliveWs.emit('close');
    await host.shutdown();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(closeAllForAgent).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  test('allows HTTP and WSS close after draining a live upgraded socket', async () => {
    const log = createLog();
    const hocuspocus = createHocuspocus();
    const host = createCollaborationHost({ hocuspocus, log });
    const httpServer = createServer();
    httpServer.on('upgrade', (req, socket, head) => host.handleUpgrade(req, socket, head));
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const address = httpServer.address();
    if (typeof address !== 'object' || address === null) throw new Error('missing test port');
    const client = new WebSocket(`ws://127.0.0.1:${address.port}/collab`);
    await new Promise<void>((resolve, reject) => {
      client.once('open', resolve);
      client.once('error', reject);
    });
    closers.push(async () => {
      client.terminate();
      await host.shutdown();
      await new Promise<void>((resolve) => host.wss.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    });

    await withTimeout(host.shutdown());
    await withTimeout(new Promise<void>((resolve) => host.wss.close(() => resolve())));
    await withTimeout(new Promise<void>((resolve) => httpServer.close(() => resolve())));
    client.terminate();
    expect(hocuspocus.handleConnection).toHaveBeenCalledOnce();
  });
});
