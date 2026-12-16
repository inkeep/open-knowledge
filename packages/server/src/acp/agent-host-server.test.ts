import { channel } from 'node:diagnostics_channel';
import { addAbortListener } from 'node:events';
import { Server as HttpServer } from 'node:http';
import { Socket } from 'node:net';
import { afterEach, describe, expect, test, vi } from 'vitest';
import WebSocket from 'ws';
import type { PinoLogger } from '../logger.ts';
import {
  APP_PAGE_ORIGIN,
  OTHER_PORT_PAGE_ORIGINS,
  REFUSED_PAGE_ORIGINS,
} from '../page-origin-cases.test-helper.ts';
import { requestTargetStatus } from '../request-target.test-helper.ts';
import { getLogger } from '../runtime-logger.ts';
import { type AgentHostServer, startAgentHostServer } from './agent-host-server.ts';
import type { AcpThreadManager } from './thread-manager.ts';

let host: AgentHostServer | undefined;

afterEach(async () => {
  await host?.close();
  host = undefined;
});

const idleManager = {} as AcpThreadManager;

const CATALOG = '/v1/local/agents/catalog';
const MODELS = '/v1/local/agents/models';
const AUTHORIZED = { authorization: 'Bearer secret' };

async function start(
  manager: AcpThreadManager | undefined = undefined,
  log?: PinoLogger,
): Promise<AgentHostServer> {
  host = await startAgentHostServer({
    token: 'secret',
    log: log ?? getLogger('agent-host-test'),
    manager: async () => manager,
    catalog: async () => ({ agents: [], stale: false, registryUnreachable: false, maxThreads: 8 }),
    models: async (agentId) => ({ agentId, candidates: [], reason: 'unsupported' }),
  });
  return host;
}

function opens(url: string, headers?: Record<string, string>): Promise<boolean> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => {
      ws.close();
      resolve(true);
    });
    ws.once('error', () => resolve(false));
  });
}

describe('startAgentHostServer', () => {
  test('closes a connection that has not sent a request', async ({ signal }) => {
    const server = await start();
    const port = Number(new URL(server.url).port);
    const accepted = Promise.withResolvers<void>();
    const client = new Socket();
    client.on('error', accepted.reject);
    const closed = new Promise<void>((resolve) => client.once('close', () => resolve()));
    using _abortWait = addAbortListener(signal, () => accepted.reject(signal.reason));
    const connections = channel('net.server.socket');
    const observeConnection = (event: unknown) => {
      if (typeof event !== 'object' || event === null || !('socket' in event)) return;
      if (event.socket instanceof Socket && event.socket.localPort === port) accepted.resolve();
    };
    connections.subscribe(observeConnection);

    let closing: Promise<void> | undefined;
    try {
      client.connect(port, '127.0.0.1');
      await accepted.promise;
      expect(client.closed).toBe(false);
      closing = server.close();
      await expect.poll(() => client.closed).toBe(true);
    } finally {
      connections.unsubscribe(observeConnection);
      client.destroy();
      await closed;
      if (closing !== undefined) {
        await closing;
        host = undefined;
      }
    }
  });

  test('finishes a catalog response in flight when shutdown starts', async ({ signal }) => {
    const requestStarted = Promise.withResolvers<void>();
    const expected = { agents: [], stale: true, registryUnreachable: false, maxThreads: 8 };
    const catalog = Promise.withResolvers<typeof expected>();
    const server = await startAgentHostServer({
      token: 'secret',
      log: getLogger('agent-host-test'),
      manager: async () => undefined,
      catalog: () => {
        requestStarted.resolve();
        return catalog.promise;
      },
      models: async (agentId) => ({ agentId, candidates: [], reason: 'unsupported' }),
    });
    host = server;
    const port = Number(new URL(server.url).port);
    const listenerClosing = Promise.withResolvers<void>();
    const close = HttpServer.prototype.close;
    using _observeClose = vi.spyOn(HttpServer.prototype, 'close').mockImplementation(function (
      this: HttpServer,
      callback,
    ) {
      const address = this.address();
      const result = close.call(this, callback);
      if (typeof address === 'object' && address?.port === port) listenerClosing.resolve();
      return result;
    });

    const response = fetch(`${server.url}${CATALOG}`, {
      headers: { ...AUTHORIZED, connection: 'close' },
      signal,
    });
    let closing: Promise<void> | undefined;
    try {
      await Promise.race([requestStarted.promise, response]);
      closing = server.close();
      await Promise.race([listenerClosing.promise, response]);
      catalog.resolve(expected);
      await expect(
        response.then(async (result) => ({
          status: result.status,
          catalog: await result.json(),
        })),
      ).resolves.toEqual({ status: 200, catalog: expected });
    } finally {
      catalog.resolve(expected);
      if (closing !== undefined) {
        await closing;
        host = undefined;
      }
    }
  });

  test('refuses a malformed HTTP target and serves the next valid request', async () => {
    const { url } = await start();
    expect(await requestTargetStatus(url, 'http://[')).toBe(400);
    const response = await fetch(`${url}${CATALOG}`, { headers: AUTHORIZED });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      agents: [],
      stale: false,
      registryUnreachable: false,
      maxThreads: 8,
    });
  });

  test('closes a malformed upgrade target and serves the next valid request', async () => {
    const { url } = await start();
    await expect(
      requestTargetStatus(url, 'http://[', { connection: 'Upgrade', upgrade: 'websocket' }),
    ).rejects.toMatchObject({ code: 'ECONNRESET' });
    const response = await fetch(`${url}${CATALOG}`, { headers: AUTHORIZED });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      agents: [],
      stale: false,
      registryUnreachable: false,
      maxThreads: 8,
    });
  });

  test('serves the catalog and model list only with the token', async () => {
    const { url } = await start();
    expect((await fetch(`${url}${CATALOG}`)).status).toBe(401);
    const catalog = await fetch(`${url}${CATALOG}`, { headers: AUTHORIZED });
    expect((await fetch(`${url}${CATALOG}?token=secret`)).status).toBe(401);
    expect(await catalog.json()).toEqual({
      agents: [],
      stale: false,
      registryUnreachable: false,
      maxThreads: 8,
    });
    const models = await fetch(`${url}${MODELS}?agent=codex-acp`, { headers: AUTHORIZED });
    expect(await models.json()).toEqual({
      agentId: 'codex-acp',
      reason: 'unsupported',
      items: [],
      nextCursor: null,
    });
    expect((await fetch(`${url}${MODELS}`, { headers: AUTHORIZED })).status).toBe(400);
  });

  test('a catalog that cannot be read answers 503 with a wait the app window can read', async () => {
    host = await startAgentHostServer({
      token: 'secret',
      log: getLogger('agent-host-test'),
      manager: async () => undefined,
      catalog: () => Promise.reject(new Error('registry offline')),
      models: async (agentId) => ({ agentId, candidates: [], reason: 'unsupported' }),
    });
    const response = await fetch(`${host.url}${CATALOG}`, {
      headers: { ...AUTHORIZED, origin: 'http://localhost:5173' },
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('2');
    expect(response.headers.get('access-control-expose-headers')?.split(', ')).toContain(
      'retry-after',
    );
    expect(await response.json()).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Agent registry unreachable.',
    });
  });

  test('refuses thread sockets without the token or for an unknown brain', async () => {
    const { url } = await start();
    const ws = url.replace('http', 'ws');
    expect(await opens(`${ws}/collab/thread?project=projects/a`)).toBe(false);
    expect(await opens(`${ws}/collab/thread?project=projects/a&token=secret`)).toBe(false);
  });

  test('a preflight allows reads only', async () => {
    const { url } = await start();
    const preflight = await fetch(`${url}${CATALOG}`, { method: 'OPTIONS' });
    expect(preflight.headers.get('access-control-allow-methods')).toBe('GET');
    expect(preflight.headers.get('access-control-allow-headers')).toBe(
      'authorization, content-type, openknowledge-connection-type',
    );
  });

  test('grants CORS to the app window origins by name and never to every origin', async () => {
    const { url } = await start();
    for (const origin of ['http://localhost:5173', 'http://127.0.0.1:4100']) {
      const read = await fetch(`${url}${CATALOG}`, {
        headers: { ...AUTHORIZED, origin },
      });
      expect(read.status).toBe(200);
      expect(read.headers.get('access-control-allow-origin')).toBe(origin);
      expect(read.headers.get('vary')).toBe('Origin');
      const preflight = await fetch(`${url}${CATALOG}`, {
        method: 'OPTIONS',
        headers: { origin, 'access-control-request-method': 'GET' },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe(origin);
    }
    const withoutOrigin = await fetch(`${url}${CATALOG}`, { headers: AUTHORIZED });
    expect(withoutOrigin.status).toBe(200);
    expect(withoutOrigin.headers.get('access-control-allow-origin')).toBeNull();
    expect(withoutOrigin.headers.get('vary')).toBe('Origin');
  });

  test('refuses requests and preflights from another origin, with the token or without', async () => {
    const { url } = await start();
    const origin = 'https://pages.example';
    const read = await fetch(`${url}${CATALOG}`, {
      headers: { ...AUTHORIZED, origin },
    });
    expect(read.status).toBe(403);
    expect(read.headers.get('access-control-allow-origin')).toBeNull();
    const preflight = await fetch(`${url}${CATALOG}`, {
      method: 'OPTIONS',
      headers: { origin, 'access-control-request-method': 'GET' },
    });
    expect(preflight.status).toBe(403);
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
  });

  test('opens thread sockets from app windows and refuses another origin', async () => {
    const { url } = await start(idleManager);
    const thread = `${url.replace('http', 'ws')}/collab/thread?project=projects/a&token=secret`;
    expect(await opens(thread)).toBe(true);
    expect(await opens(thread, { origin: 'ok-app://localhost' })).toBe(true);
    expect(await opens(thread, { origin: 'http://localhost:5173' })).toBe(true);
    expect(await opens(thread, { origin: 'https://pages.example' })).toBe(false);
    expect(await opens(thread, { origin: 'file://' })).toBe(false);
  });

  test('refuses a request or thread socket whose Host is not a loopback name', async () => {
    const { url } = await start(idleManager);
    const { port } = new URL(url);
    expect(
      await requestTargetStatus(url, CATALOG, {
        ...AUTHORIZED,
        host: `localhost:${port}`,
      }),
    ).toBe(200);
    expect(
      await requestTargetStatus(url, CATALOG, {
        ...AUTHORIZED,
        host: `pages.example:${port}`,
      }),
    ).toBe(403);
    const thread = `${url.replace('http', 'ws')}/collab/thread?project=projects/a&token=secret`;
    expect(await opens(thread, { host: `pages.example:${port}` })).toBe(false);
  });

  test('admits loopback pages on any port and the app origin, and refuses every other page', async () => {
    const { url } = await start();
    const path = CATALOG;
    for (const origin of [...OTHER_PORT_PAGE_ORIGINS, APP_PAGE_ORIGIN]) {
      const admitted = await fetch(`${url}${path}`, {
        headers: { ...AUTHORIZED, origin },
      });
      expect(admitted.status, `${path} from ${origin}`).toBe(200);
      expect(admitted.headers.get('access-control-allow-origin'), `${path} from ${origin}`).toBe(
        origin,
      );
    }
    for (const origin of REFUSED_PAGE_ORIGINS) {
      const refused = await fetch(`${url}${path}`, {
        headers: { ...AUTHORIZED, origin },
      });
      expect(refused.status, `${path} from ${origin}`).toBe(403);
      expect(refused.headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  test('records each host or origin refusal with the check that refused it, without the token', async () => {
    const warn = vi.fn();
    const { url } = await start(idleManager, { warn } as unknown as PinoLogger);
    const { port } = new URL(url);
    const origin = 'https://pages.example';
    expect(
      (
        await fetch(`${url}${CATALOG}`, {
          headers: { ...AUTHORIZED, origin },
        })
      ).status,
    ).toBe(403);
    expect(
      await requestTargetStatus(url, CATALOG, {
        ...AUTHORIZED,
        host: `pages.example:${port}`,
      }),
    ).toBe(403);
    const thread = `${url.replace('http', 'ws')}/collab/thread?project=projects/a&token=secret`;
    expect(await opens(thread, { origin })).toBe(false);
    expect(await opens(thread, { host: `pages.example:${port}` })).toBe(false);
    expect(warn.mock.calls.map(([fields]) => fields)).toEqual([
      expect.objectContaining({ refusal: 'invalid-origin', origin, path: CATALOG }),
      expect.objectContaining({ refusal: 'host-not-allowed', host: `pages.example:${port}` }),
      expect.objectContaining({ refusal: 'invalid-origin', origin, path: '/collab/thread' }),
      expect.objectContaining({ refusal: 'host-not-allowed', host: `pages.example:${port}` }),
    ]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });
});
