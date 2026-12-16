import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ASSET_DELIVERY_HEADER, CLIENT_VERSION_HEADER } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  APP_PAGE_ORIGIN,
  OTHER_PORT_PAGE_ORIGINS,
  ownPageOrigins,
  REFUSED_PAGE_ORIGINS,
} from '../../server/src/page-origin-cases.test-helper.ts';
import { type RawResponse, rawRequest } from '../../server/src/synthetic-http.test-helper.ts';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';
import { upgradeOutcome } from './upgrade-outcome.test-helper.ts';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const UPLOAD_CREATE = JSON.stringify({
  target: { kind: 'new', name: 'origin-check.png', parentDocumentPath: 'alpha.md' },
  size: PNG.byteLength,
  contentType: 'image/png',
});

interface HttpSurface {
  readonly name: string;
  readonly path: string;
  readonly method: 'GET' | 'PATCH' | 'POST';
  readonly body?: string | (() => FormData);
  readonly admittedStatus: number;
  readonly cors: 'admitted-pages' | 'app-only' | 'none';
}

const HTTP_SURFACES: readonly HttpSurface[] = [
  {
    name: 'project /v1 create',
    path: '/v1/brains/local/documents',
    method: 'POST',
    body: '{}',
    admittedStatus: 400,
    cors: 'app-only',
  },
  {
    name: 'project /v1',
    path: '/v1/brains/local/documents/content?path=alpha.md',
    method: 'GET',
    admittedStatus: 200,
    cors: 'app-only',
  },
  {
    name: 'brain settings change over /v1',
    path: '/v1/brains/local/settings',
    method: 'PATCH',
    body: '{"set":{"validation.links":"off"}}',
    admittedStatus: 200,
    cors: 'app-only',
  },
  {
    name: '/v1/local',
    path: '/v1/local/metrics/reconciliation',
    method: 'GET',
    admittedStatus: 200,
    cors: 'admitted-pages',
  },
  {
    name: '/v1/local loopback procedures',
    path: '/v1/local/metrics/agent-presence',
    method: 'GET',
    admittedStatus: 200,
    cors: 'admitted-pages',
  },
  {
    name: 'API documents',
    path: '/v1/docs',
    method: 'GET',
    admittedStatus: 200,
    cors: 'none',
  },
  {
    name: '/brain-mcp',
    path: '/brain-mcp',
    method: 'GET',
    admittedStatus: 405,
    cors: 'admitted-pages',
  },
  {
    name: 'asset reads',
    path: '/v1/brains/local/assets/download?path=pic.svg',
    method: 'GET',
    admittedStatus: 200,
    cors: 'app-only',
  },
  {
    name: 'file uploads',
    path: '/v1/brains/local/uploads',
    method: 'POST',
    body: UPLOAD_CREATE,
    admittedStatus: 201,
    cors: 'app-only',
  },
  {
    name: 'brain bootstrap config',
    path: '/v1/brains/local/bootstrap',
    method: 'GET',
    admittedStatus: 200,
    cors: 'app-only',
  },
];

const UNGATED_SURFACES = [
  { name: 'a served file', path: '/pic.svg' },
  { name: 'the liveness probe', path: '/healthz' },
] as const;

const UPGRADE_SURFACES = ['/collab', '/collab/keepalive', '/collab/thread'] as const;

const DEV_PAGE_ORIGIN = 'http://localhost:5173';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';

let server: FolderHostRig;
let devServer: FolderHostRig;
let home: string;
const realHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), 'ok-page-origin-home-')));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  server = await bootFolderHostRig({ 'alpha.md': '# Alpha\n', 'pic.svg': SVG });
  devServer = await bootFolderHostRig(
    { 'alpha.md': '# Alpha\n', 'pic.svg': SVG },
    { devPageOrigin: DEV_PAGE_ORIGIN },
  );
  await Promise.all([server.host.opening, devServer.host.opening]);
}, 60_000);

afterAll(async () => {
  try {
    await Promise.all([server?.close(), devServer?.close()]);
  } finally {
    for (const [name, value] of Object.entries(realHome)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(home, { recursive: true, force: true });
  }
});

async function encodedBody(
  body: HttpSurface['body'],
): Promise<{ readonly type: string; readonly bytes: string | Buffer } | undefined> {
  if (body === undefined) return undefined;
  if (typeof body === 'string') return { type: 'application/json', bytes: body };
  const encoded = new Request('http://localhost/', {
    headers: { 'openknowledge-connection-type': 'cli' },
    method: 'POST',
    body: body(),
  });
  return {
    type: encoded.headers.get('content-type') ?? '',
    bytes: Buffer.from(await encoded.arrayBuffer()),
  };
}

async function send(
  rig: FolderHostRig,
  surface: HttpSurface,
  origin: string | undefined,
  host?: string,
): Promise<RawResponse> {
  const body = await encodedBody(surface.body);
  return rawRequest(rig.port, surface.path, {
    method: surface.method,
    headers: {
      ...(host === undefined ? {} : { Host: host }),
      ...(origin === undefined ? {} : { Origin: origin }),
      ...(body === undefined
        ? {}
        : {
            'Content-Type': body.type,
            'Content-Length': String(Buffer.byteLength(body.bytes)),
          }),
    },
    ...(body === undefined ? {} : { body: body.bytes }),
  });
}

describe.each(HTTP_SURFACES)('$name admits exactly the local page origins', (surface) => {
  test.each([...REFUSED_PAGE_ORIGINS, ...OTHER_PORT_PAGE_ORIGINS])('refuses %s', async (origin) => {
    const res = await send(server, surface, origin);
    expect(res.status).toBe(403);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  test('admits a request with no Origin', async () => {
    const res = await send(server, surface, undefined);
    expect(res.status).toBe(surface.admittedStatus);
  });

  test('refuses a page on its port whose spelling differs from the Host', async () => {
    const [numeric, named] = ownPageOrigins(server.port);
    for (const [origin, host] of [
      [named, new URL(numeric).host],
      [numeric, new URL(named).host],
    ] as const) {
      const res = await send(server, surface, origin, host);
      expect(res.status, `${origin} to ${host}`).toBe(403);
    }
  });

  test('admits its own page under the spelling it was loaded from', async () => {
    for (const origin of ownPageOrigins(server.port)) {
      const res = await send(server, surface, origin, new URL(origin).host);
      expect(res.status, origin).toBe(surface.admittedStatus);
      expect(res.headers['access-control-allow-origin'], origin).toBe(
        surface.cors === 'admitted-pages' ? origin : undefined,
      );
    }
  });

  test('admits the app origin and grants CORS to exactly it', async () => {
    const res = await send(server, surface, APP_PAGE_ORIGIN);
    expect(res.status).toBe(surface.admittedStatus);
    expect(res.headers['access-control-allow-origin']).toBe(
      surface.cors === 'none' ? undefined : APP_PAGE_ORIGIN,
    );
  });

  test(`${surface.cors === 'none' ? 'grants the app origin preflight no CORS' : 'answers the app origin preflight with a grant for exactly it'}`, async () => {
    const res = await rawRequest(server.port, surface.path, {
      method: 'OPTIONS',
      headers: {
        Origin: APP_PAGE_ORIGIN,
        'Access-Control-Request-Method': surface.method === 'GET' ? 'POST' : surface.method,
        'Access-Control-Request-Headers': 'content-type',
      },
    });
    if (surface.cors === 'none') {
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      expect(res.headers['access-control-allow-methods']).toBeUndefined();
    } else {
      expect(res.status).toBeLessThan(300);
      expect(res.headers['access-control-allow-origin']).toBe(APP_PAGE_ORIGIN);
    }
  });

  test('admits the development page origin only on the server started with it', async () => {
    const admitted = await send(devServer, surface, DEV_PAGE_ORIGIN);
    expect(admitted.status).toBe(surface.admittedStatus);
    expect(admitted.headers['access-control-allow-origin']).toBe(
      surface.cors === 'admitted-pages' ? DEV_PAGE_ORIGIN : undefined,
    );
    expect((await send(server, surface, DEV_PAGE_ORIGIN)).status).toBe(403);
  });
});

describe.each(UNGATED_SURFACES)('$name grants CORS to exactly the app origin', ({ path }) => {
  const read = (origin: string | undefined) =>
    rawRequest(server.port, path, { headers: origin === undefined ? {} : { Origin: origin } });

  test('answers the app origin with a grant for exactly it', async () => {
    const res = await read(APP_PAGE_ORIGIN);
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(APP_PAGE_ORIGIN);
  });

  test.each([...REFUSED_PAGE_ORIGINS, ...OTHER_PORT_PAGE_ORIGINS])(
    'grants %s nothing',
    async (origin) => {
      const res = await read(origin);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    },
  );

  test('answers a request with no Origin with no grant', async () => {
    const res = await read(undefined);
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers.vary).toBeUndefined();
  });
});

test('the app origin preflight of an asset read allows every header the app sends on it', async () => {
  const requested = [ASSET_DELIVERY_HEADER, ...Object.values(CLIENT_VERSION_HEADER)].map((name) =>
    name.toLowerCase(),
  );
  const res = await rawRequest(server.port, '/v1/brains/local/assets/download?path=pic.svg', {
    method: 'OPTIONS',
    headers: {
      Origin: APP_PAGE_ORIGIN,
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': requested.join(', '),
    },
  });
  expect(res.status).toBeLessThan(300);
  expect(res.headers['access-control-allow-origin']).toBe(APP_PAGE_ORIGIN);
  const allowed = String(res.headers['access-control-allow-headers'] ?? '')
    .split(',')
    .map((name) => name.trim().toLowerCase());
  expect(allowed).toEqual(expect.arrayContaining(requested));
});

test('grants the app origin nothing on a path that serves no brain file', async () => {
  const res = await rawRequest(server.port, '/no-such-page', {
    headers: { Origin: APP_PAGE_ORIGIN },
  });
  expect(res.status).toBe(404);
  expect(res.headers['access-control-allow-origin']).toBeUndefined();
});

describe.each(UPGRADE_SURFACES)('the %s upgrade admits exactly the local page origins', (path) => {
  test.each([...REFUSED_PAGE_ORIGINS, ...OTHER_PORT_PAGE_ORIGINS])('refuses %s', async (origin) => {
    await expect(upgradeOutcome(server.url, path, origin)).resolves.toBe('refused');
  });

  test.each([undefined, APP_PAGE_ORIGIN])('opens for %s', async (origin) => {
    await expect(upgradeOutcome(server.url, path, origin)).resolves.toBe('open');
  });

  test('opens for its own page and refuses it under the other spelling', async () => {
    const [numeric, named] = ownPageOrigins(server.port);
    await expect(upgradeOutcome(server.url, path, numeric)).resolves.toBe('open');
    await expect(upgradeOutcome(server.url, path, named)).resolves.toBe('refused');
  });

  test('opens for the development page origin only on the server started with it', async () => {
    await expect(upgradeOutcome(devServer.url, path, DEV_PAGE_ORIGIN)).resolves.toBe('open');
    await expect(upgradeOutcome(server.url, path, DEV_PAGE_ORIGIN)).resolves.toBe('refused');
  });
});
