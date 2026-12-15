import dc from 'node:diagnostics_channel';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { getLogger } from '@inkeep/openknowledge-server';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { OPAQUE_ORIGIN_REFUSAL_DETAIL } from '../../server/src/ingress-policy.ts';
import { bootNodeBrain, type NodeBrain, startNodeBrain } from './boot.ts';
import { attachNodeBrain, REFUSED_BODY_DRAIN_BYTES, REFUSED_BODY_DRAIN_MS } from './listener.ts';
import { rawRequest } from './raw-http.test-helper.ts';
import { localTokenResolver } from './token-resolver.ts';

const STOPPED_DRAINING = 'Node brain stopped draining a refused request body';
const serverReads = new Map<string, Promise<number>>();
const serverSockets = new Map<string, Promise<Socket>>();
dc.subscribe('http.server.request.start', (message) => {
  const { request } = message as { request: { socket: Socket; headers: Record<string, unknown> } };
  const tag = request.headers['x-read-probe'];
  if (typeof tag !== 'string' || serverReads.has(tag)) return;
  const socket = request.socket;
  serverReads.set(
    tag,
    new Promise((resolve) => socket.once('close', () => resolve(socket.bytesRead))),
  );
  serverSockets.set(tag, Promise.resolve(socket));
});
let directory: string;
let host: NodeBrain;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'refused-request-body-'));
  host = await bootNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId: '12345678-1234-4234-8234-123456789012',
    principalResolver: localTokenResolver('refusal-secret', 'local-person'),
  });
});

afterAll(async () => {
  await host?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

afterEach(() => {
  vi.restoreAllMocks();
});

function crossOriginPost(declaredBytes: number) {
  return [
    'POST /api/upload HTTP/1.1',
    'Authorization: Bearer refusal-secret',
    'Origin: https://elsewhere.example',
    'Content-Type: application/octet-stream',
    `Content-Length: ${declaredBytes}`,
  ];
}

function drainStops(info: { mock: { calls: [data: unknown, message: unknown][] } }) {
  return info.mock.calls
    .filter(([, message]) => message === STOPPED_DRAINING)
    .map(([data]) => data as Record<string, unknown>);
}

test('a refusal outside MCP that is sent before the body is read also closes the connection', async () => {
  const declared = 9 * 1024 * 1024;
  const { responses, socketErrors } = await rawRequest(
    host.url,
    crossOriginPost(declared),
    Buffer.alloc(declared, 'a'),
    [
      'GET /v1/brains/12345678-1234-4234-8234-123456789012/documents/content?path=reused.md HTTP/1.1',
      'Host: 127.0.0.1',
      'Authorization: Bearer refusal-secret',
      '',
      '',
    ].join('\r\n'),
  );
  expect(responses).toHaveLength(1);
  expect(responses[0]?.head).toMatch(/^HTTP\/1\.1 403 /);
  expect(responses[0]?.head.toLowerCase().split('\r\n')).toContain('connection: close');
  expect(responses[0]?.body).toBe('Origin not allowed');
  expect(socketErrors).toEqual([]);
});

function pipelinedUpgrade(path: string) {
  return [
    `GET ${path} HTTP/1.1`,
    'Host: 127.0.0.1',
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    '',
    '',
  ].join('\r\n');
}

for (const path of ['/collab', '/elsewhere']) {
  test(`an upgrade to ${path} pipelined behind a refusal, with more input after it, neither switches protocols nor cuts the refusal short`, async () => {
    const info = vi.spyOn(getLogger('node-brain'), 'info');
    const declared = 9 * 1024 * 1024;
    const { responses, socketErrors } = await rawRequest(
      host.url,
      crossOriginPost(declared),
      Buffer.alloc(declared, 'a'),
      Buffer.concat([Buffer.from(pipelinedUpgrade(path)), Buffer.alloc(1024 * 1024, 'c')]),
    );
    expect(drainStops(info)).toEqual([]);
    expect(responses.map((response) => response.head.split('\r\n')[0])).toEqual([
      'HTTP/1.1 403 Forbidden',
    ]);
    expect(responses[0]?.body).toBe('Origin not allowed');
    expect(socketErrors).toEqual([]);
  });
}

async function attachWithoutFallbackUpgrade() {
  const brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'bare.sqlite'),
    brainId: '12345678-1234-4234-8234-123456789012',
    principalResolver: localTokenResolver('refusal-secret', 'local-person'),
  });
  const server = createServer();
  const attachment = attachNodeBrain(server, brain);
  server.on('request', (request, response) =>
    attachment.middleware(request, response, () => {
      response.writeHead(404);
      response.end();
    }),
  );
  const upgraded: Duplex[] = [];
  server.on('upgrade', (_request, socket) => {
    upgraded.push(socket);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TCP listener required');
  return {
    url: `http://127.0.0.1:${address.port}`,
    upgraded,
    async close() {
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await Promise.all([closed, attachment.close()]);
      await brain.close();
    },
  };
}

for (const path of ['/collab', '/elsewhere']) {
  test(`a client that resets its socket after its upgrade to ${path} is parsed behind a refusal leaves a host with no fallback upgrade listener running`, async () => {
    const bare = await attachWithoutFallbackUpgrade();
    const info = vi.spyOn(getLogger('node-brain'), 'info');
    const uncaught: unknown[] = [];
    const record = (error: unknown) => {
      uncaught.push(error);
    };
    process.on('uncaughtException', record);
    try {
      const declared = 9 * 1024 * 1024;
      const tag = `reset-${path.slice(1)}`;
      const { hostname, port } = new URL(bare.url);
      const socket = connect(Number(port), hostname);
      socket.on('error', () => undefined);
      socket.once('connect', () => {
        socket.write(
          [
            ...crossOriginPost(declared),
            `Host: ${hostname}:${port}`,
            `X-Read-Probe: ${tag}`,
            '',
            '',
          ].join('\r\n'),
        );
        socket.write(Buffer.alloc(declared, 'a'));
        socket.write(pipelinedUpgrade(path));
      });
      await vi.waitFor(
        () => expect(serverSockets.has(tag), 'the refused request reached the server').toBe(true),
        { timeout: 10_000 },
      );
      const held = await serverSockets.get(tag);
      if (held === undefined) throw new Error('The refused request recorded no server socket');
      await vi.waitFor(
        () =>
          expect(bare.upgraded, 'the pipelined upgrade was parsed on that socket').toContain(held),
        { timeout: 10_000 },
      );
      expect(drainStops(info), 'the refused body drained to its end').toEqual([]);
      const closed = new Promise((resolve) => held.once('close', resolve));
      socket.resetAndDestroy();
      await closed;
      expect(uncaught).toEqual([]);
      const fresh = await fetch(
        `${bare.url}/v1/brains/12345678-1234-4234-8234-123456789012/documents/content?path=after-reset.md`,
        {
          headers: {
            'openknowledge-connection-type': 'cli',
            authorization: 'Bearer refusal-secret',
          },
        },
      );
      expect(fresh.status).toBe(404);
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', record);
      await bare.close();
    }
  });
}

test('a refused body drained to its end leaves no record', async () => {
  const info = vi.spyOn(getLogger('node-brain'), 'info');
  const declared = 1024 * 1024;
  const { responses } = await rawRequest(
    host.url,
    crossOriginPost(declared),
    Buffer.alloc(declared, 'a'),
  );
  expect(responses[0]?.head).toMatch(/^HTTP\/1\.1 403 /);
  expect(drainStops(info)).toEqual([]);
});

test('a refused body held open past the drain deadline is recorded once, with what was discarded', async () => {
  const info = vi.spyOn(getLogger('node-brain'), 'info');
  const { responses } = await rawRequest(
    host.url,
    crossOriginPost(9 * 1024 * 1024),
    Buffer.alloc(1024, 'a'),
  );
  expect(responses[0]?.head).toMatch(/^HTTP\/1\.1 403 /);
  expect(drainStops(info)).toEqual([{ reason: 'deadline', discardedBytes: 1024, status: 403 }]);
});

test('a sender that keeps going past the drain allowance is cut off there, inside the deadline', async () => {
  const info = vi.spyOn(getLogger('node-brain'), 'info');
  const declared = REFUSED_BODY_DRAIN_BYTES * 4;
  const started = Date.now();
  const { responses } = await rawRequest(
    host.url,
    [...crossOriginPost(declared), 'X-Read-Probe: past-the-allowance'],
    Buffer.alloc(declared, 'a'),
  );
  const elapsed = Date.now() - started;
  const serverRead = await serverReads.get('past-the-allowance');
  const [stop, ...rest] = drainStops(info);
  expect(rest).toEqual([]);
  expect(stop).toMatchObject({ reason: 'byte-limit', status: 403 });
  expect(stop?.discardedBytes).toBeGreaterThan(REFUSED_BODY_DRAIN_BYTES);
  expect(stop?.discardedBytes).toBeLessThanOrEqual(REFUSED_BODY_DRAIN_BYTES + 64 * 1024);
  expect(serverRead).toBeLessThanOrEqual(REFUSED_BODY_DRAIN_BYTES + 4 * 1024 * 1024);
  expect(elapsed).toBeLessThan(REFUSED_BODY_DRAIN_MS);
  expect(responses.map((response) => response.head.split('\r\n')[0])).toEqual([
    'HTTP/1.1 403 Forbidden',
  ]);
});

test('an MCP refusal of an opaque origin sent before the body is read is cut off at the drain allowance and keeps its detail', async () => {
  const info = vi.spyOn(getLogger('node-brain'), 'info');
  const declared = REFUSED_BODY_DRAIN_BYTES * 4;
  const { responses } = await rawRequest(
    host.url,
    [
      'POST /mcp HTTP/1.1',
      'Authorization: Bearer refusal-secret',
      'Origin: null',
      'Content-Type: text/plain',
      `Content-Length: ${declared}`,
      'X-Read-Probe: opaque-origin-mcp',
    ],
    Buffer.alloc(declared, 'a'),
  );
  const serverRead = await serverReads.get('opaque-origin-mcp');
  const [stop, ...rest] = drainStops(info);
  expect(rest).toEqual([]);
  expect(stop).toMatchObject({ reason: 'byte-limit', status: 403 });
  expect(serverRead).toBeLessThanOrEqual(REFUSED_BODY_DRAIN_BYTES + 4 * 1024 * 1024);
  expect(responses).toHaveLength(1);
  expect(responses[0]?.head.toLowerCase().split('\r\n')).toContain('connection: close');
  expect(JSON.parse(responses[0]?.body ?? '')).toMatchObject({
    type: 'urn:openknowledge:error:invalid-origin',
    detail: OPAQUE_ORIGIN_REFUSAL_DETAIL,
  });
});

test('input pipelined behind a drained refused body shares the one drain allowance', async () => {
  const info = vi.spyOn(getLogger('node-brain'), 'info');
  const declared = 8 * 1024 * 1024;
  const pipelined = REFUSED_BODY_DRAIN_BYTES * 4;
  const { hostname, port } = new URL(host.url);
  await rawRequest(
    host.url,
    [...crossOriginPost(declared), 'X-Read-Probe: pipelined-past-the-allowance'],
    Buffer.alloc(declared, 'a'),
    Buffer.concat([
      Buffer.from(
        [
          'POST /api/upload HTTP/1.1',
          `Host: ${hostname}:${port}`,
          'Authorization: Bearer refusal-secret',
          'Content-Type: application/octet-stream',
          `Content-Length: ${pipelined}`,
          '',
          '',
        ].join('\r\n'),
      ),
      Buffer.alloc(pipelined, 'b'),
    ]),
  );
  const serverRead = await serverReads.get('pipelined-past-the-allowance');
  const [stop, ...rest] = drainStops(info);
  expect(rest).toEqual([]);
  expect(stop).toMatchObject({ reason: 'byte-limit', status: 403 });
  expect(stop?.discardedBytes).toBeGreaterThan(REFUSED_BODY_DRAIN_BYTES);
  expect(stop?.discardedBytes).toBeLessThanOrEqual(REFUSED_BODY_DRAIN_BYTES + 64 * 1024);
  expect(serverRead).toBeLessThanOrEqual(REFUSED_BODY_DRAIN_BYTES + 4 * 1024 * 1024);
});

test('a request pipelined behind a served request still gets its response', async () => {
  const documentPath =
    '/v1/brains/12345678-1234-4234-8234-123456789012/documents/content?path=control.md';
  const { hostname, port } = new URL(host.url);
  const { responses } = await rawRequest(
    host.url,
    [
      `GET ${documentPath} HTTP/1.1`,
      'Authorization: Bearer refusal-secret',
      'openknowledge-connection-type: cli',
    ],
    Buffer.alloc(0),
    [
      `GET ${documentPath} HTTP/1.1`,
      `Host: ${hostname}:${port}`,
      'Authorization: Bearer refusal-secret',
      'openknowledge-connection-type: cli',
      'Connection: close',
      '',
      '',
    ].join('\r\n'),
  );
  expect(responses).toHaveLength(2);
  expect(responses[0]?.head).toMatch(/^HTTP\/1\.1 404 /);
  expect(responses[1]?.head).toMatch(/^HTTP\/1\.1 404 /);
});
