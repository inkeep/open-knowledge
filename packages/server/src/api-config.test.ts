import { createServer } from 'node:http';
import { afterEach, describe, expect, test } from 'vitest';
import { type ConfigApiProviders, createConfigApi } from './config-api.ts';
import { recordApiProblem } from './http/error-response.ts';
import { createHttpApp } from './http/http-app.ts';
import { listenOnLoopback } from './loopback-rig-test-helpers.ts';
import { rawRequest } from './synthetic-http.test-helper.ts';

const config = {
  collabUrl: 'ws://localhost:5173/collab',
  previewUrl: null,
  port: 5173,
  singleFile: false,
  runtimeProfile: 'store-backed' as const,
};

const openServers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(openServers.splice(0).map((close) => close()));
});

async function startConfigServer(providers: ConfigApiProviders) {
  const legacyCalls: string[] = [];
  const accessLogs: unknown[] = [];
  const errorLogs: unknown[] = [];
  const log = {
    error(fields: unknown) {
      errorLogs.push(fields);
    },
    warn() {},
    debug() {},
    info(fields: unknown) {
      accessLogs.push(fields);
    },
    child() {
      return this;
    },
  } as never;
  const { requestListener } = createHttpApp({
    configApi: createConfigApi({
      ...providers,
      onProblem: ({ cause, problem, request }) => {
        recordApiProblem(problem, {
          cause,
          handler: 'api-config',
          log,
          requestId: request.headers.get('x-request-id') ?? undefined,
        });
      },
    }),
    legacyDispatch: (req, res) => {
      legacyCalls.push(req.url ?? '');
      res.writeHead(299);
      res.end();
    },
    log,
  });
  const server = createServer(requestListener);
  const address = await listenOnLoopback(server);
  const close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => (error === undefined ? resolve() : reject(error)));
    });
  openServers.push(close);
  return { ...address, legacyCalls, accessLogs, errorLogs };
}

describe('config API on the production Node Hono root', () => {
  test('GET /api/config is owned directly by Hono and preserves wire headers', async () => {
    const rig = await startConfigServer({ config: () => config });
    const response = await rawRequest(rig.port, '/api/config');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('application/json');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['x-request-id']).toEqual(expect.any(String));
    expect(JSON.parse(response.body)).toEqual(config);
    expect(rig.legacyCalls).toEqual([]);
    expect(rig.accessLogs).toContainEqual(
      expect.objectContaining({
        event: 'api.access',
        method: 'GET',
        route: '/api/config',
        status: 200,
      }),
    );
  });

  test('HEAD /api/config returns the GET headers with an empty body', async () => {
    const rig = await startConfigServer({ config: () => config });
    const response = await rawRequest(rig.port, '/api/config', { method: 'HEAD' });

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('application/json');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toBe('');
  });

  test('unsupported methods return 405 without falling into legacy dispatch', async () => {
    const rig = await startConfigServer({ config: () => config });
    const response = await rawRequest(rig.port, '/api/config', { method: 'POST' });

    expect(response.status).toBe(405);
    expect(response.headers.allow).toBe('GET, HEAD');
    expect(response.headers['content-type']).toBe('application/problem+json');
    expect(JSON.parse(response.body)).toMatchObject({
      type: 'urn:openknowledge:error:method-not-allowed',
      status: 405,
    });
    expect(rig.legacyCalls).toEqual([]);
  });

  test('invalid provider output is rejected at runtime with Problem Details', async () => {
    const rig = await startConfigServer({ config: () => ({ ...config, port: '5173' }) });
    const response = await rawRequest(rig.port, '/api/config');

    expect(response.status).toBe(500);
    expect(response.headers['content-type']).toBe('application/problem+json');
    const problem = JSON.parse(response.body) as { instance: string };
    expect(problem).toMatchObject({
      type: 'urn:openknowledge:error:internal',
      status: 500,
    });
    expect(rig.errorLogs).toContainEqual(
      expect.objectContaining({
        event: 'api.error',
        handler: 'api-config',
        instance: problem.instance,
        requestId: response.headers['x-request-id'],
      }),
    );
  });

  test('the Node boundary keeps CORS preflight, origin, Host, and forwarding admission ahead of handlers', async () => {
    let calls = 0;
    const rig = await startConfigServer({
      config: () => {
        calls += 1;
        return config;
      },
    });
    const preflight = await rawRequest(rig.port, '/api/config', {
      method: 'OPTIONS',
      headers: { origin: `http://127.0.0.1:${rig.port}` },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(`http://127.0.0.1:${rig.port}`);
    expect(preflight.headers['access-control-allow-methods']).toBe('GET, HEAD, OPTIONS');
    expect(preflight.headers['access-control-expose-headers']).toContain('x-request-id');
    expect(calls).toBe(0);

    const allowedGet = await rawRequest(rig.port, '/api/config', {
      headers: { origin: `http://127.0.0.1:${rig.port}` },
    });
    expect(allowedGet.status).toBe(200);
    expect(allowedGet.headers['access-control-allow-origin']).toBe(`http://127.0.0.1:${rig.port}`);
    expect(allowedGet.headers['access-control-allow-methods']).toBe('GET, HEAD, OPTIONS');
    expect(calls).toBe(1);

    const hostileOrigin = await rawRequest(rig.port, '/api/config', {
      headers: { origin: 'https://evil.example' },
    });
    expect(hostileOrigin.status).toBe(403);
    expect(JSON.parse(hostileOrigin.body)).toMatchObject({
      type: 'urn:openknowledge:error:invalid-origin',
    });

    const hostileHost = await rawRequest(rig.port, '/api/config', {
      headers: { host: 'evil.example' },
    });
    expect(hostileHost.status).toBe(403);
    expect(JSON.parse(hostileHost.body)).toMatchObject({
      type: 'urn:openknowledge:error:host-not-allowed',
    });

    const forwarded = await rawRequest(rig.port, '/api/config', {
      headers: { forwarded: 'for=203.0.113.7;host=example.test' },
    });
    expect(forwarded.status).toBe(403);
    expect(JSON.parse(forwarded.body)).toMatchObject({
      type: 'urn:openknowledge:error:host-not-allowed',
    });
    expect(calls).toBe(1);
  });

  test.each(['/%61pi/config', '/x/../api/config'])(
    'normalized route %s cannot bypass the API admission boundary',
    async (path) => {
      let calls = 0;
      const rig = await startConfigServer({
        config: () => {
          calls += 1;
          return config;
        },
      });

      const response = await rawRequest(rig.port, path, {
        headers: { origin: 'https://evil.example' },
      });

      expect(response.status).toBe(403);
      expect(JSON.parse(response.body)).toMatchObject({
        type: 'urn:openknowledge:error:invalid-origin',
      });
      expect(response.headers['x-request-id']).toEqual(expect.any(String));
      expect(calls).toBe(0);
    },
  );
});
