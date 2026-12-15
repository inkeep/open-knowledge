import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  CLOUD_TOKEN_CLIENT_TIMEOUT_MS,
  CLOUD_TOKEN_LEGACY_TIMEOUT_MS,
  CLOUD_TOKEN_PROVIDER_TIMEOUT_MS,
  CLOUD_TOKEN_SERVER_TIMEOUT_MS,
} from './cloud-token-protocol.ts';
import {
  cloudTokenSocketPath,
  requestCloudToken,
  requestCloudTokenResult,
  serveCloudTokens,
} from './cloud-token-socket.ts';

const RESOURCE = 'https://example.com/mcp';
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function home() {
  const dir = await mkdtemp(join(tmpdir(), 'ok-frame-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
function track(server: Server) {
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
}
async function rawServer(onSocket: (socket: Socket) => void) {
  const dir = await home();
  const path = cloudTokenSocketPath(dir);
  if (process.platform !== 'win32') await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const server = createServer(onSocket);
  track(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  if (process.platform !== 'win32') await chmod(path, 0o600);
  return dir;
}
async function exchange(dir: string, chunks: Buffer[]) {
  return new Promise<string>((resolve, reject) => {
    const socket = connect(cloudTokenSocketPath(dir));
    const reply: Buffer[] = [];
    const timer = setTimeout(() => socket.destroy(new Error('fixture deadline')), 2000);
    socket.on('error', reject);
    socket.on('data', (chunk: Buffer) => reply.push(chunk));
    socket.once('end', () => resolve(Buffer.concat(reply).toString('utf8')));
    socket.once('close', () => clearTimeout(timer));
    socket.once('connect', () => {
      for (const chunk of chunks) socket.write(chunk);
    });
  });
}

test.each([
  `${JSON.stringify({ token: 'x', expiresAt: 1e3 })}`,
  '{"token":"x","expiresAt":1e999}\n',
  '{"token":"","expiresAt":42}\n',
  '{"error":"raw-provider-secret"}\n',
  'invalid-json\n',
  `${' '.repeat(4096)}\n`,
  `${JSON.stringify({ token: '🦊'.repeat(1100), expiresAt: 42 })}\n`,
])('refuses invalid, truncated or oversized response frames', async (reply) => {
  const dir = await rawServer((socket) => socket.once('data', () => socket.end(reply)));
  expect(await requestCloudTokenResult(dir, RESOURCE, { timeoutMs: 1000 })).toEqual({
    kind: 'invalid-response',
  });
});

test('splits UTF8 by bytes without corrupting a fragmented valid token', async () => {
  const token = { token: 'synthetic-🦊', expiresAt: 42 };
  const bytes = Buffer.from(`${JSON.stringify(token)}\n`);
  const dir = await rawServer((socket) =>
    socket.once('data', () => {
      for (const byte of bytes) socket.write(Buffer.from([byte]));
      socket.end();
    }),
  );
  expect(await requestCloudTokenResult(dir, RESOURCE)).toEqual({ kind: 'token', ...token });
});

test.each([
  Buffer.from(`${JSON.stringify({ resource: 'x'.repeat(4096) })}\n`),
  Buffer.from(JSON.stringify({ resource: '🦊'.repeat(1100) })),
  Buffer.from([0xff, 10]),
])('refuses oversized or invalid UTF8 requests without calling the provider', async (request) => {
  const dir = await home();
  let called = false;
  const server = await serveCloudTokens(dir, async () => {
    called = true;
    return null;
  });
  track(server);
  expect(JSON.parse(await exchange(dir, [request]))).toEqual({ error: 'bad-request' });
  expect(called).toBe(false);
});

test('answers once and projects only token/expiry from extra provider fields', async () => {
  const dir = await home();
  let calls = 0;
  const server = await serveCloudTokens(dir, async () => {
    calls++;
    return {
      kind: 'token',
      token: { token: 'synthetic-access', expiresAt: 42, refreshToken: 'synthetic-refresh' },
      projectToken: 'synthetic-project',
    };
  });
  track(server);
  const request = Buffer.from(`${JSON.stringify({ resource: RESOURCE })}\n`);
  const response = await exchange(dir, [request, request]);
  expect(response).toBe('{"token":"synthetic-access","expiresAt":42}\n');
  expect(calls).toBe(1);
});

test('a provider exception never writes raw error or synthetic secret text', async () => {
  const dir = await home();
  const server = await serveCloudTokens(dir, async () => {
    throw new Error('synthetic-secret');
  });
  track(server);
  expect(await exchange(dir, [Buffer.from(`${JSON.stringify({ resource: RESOURCE })}\n`)])).toBe(
    '{"error":"unavailable"}\n',
  );
});

test('client deadline is absolute despite a slow trickle of response bytes', async () => {
  const dir = await rawServer((socket) => {
    const timer = setInterval(() => socket.write(' '), 5);
    socket.once('close', () => clearInterval(timer));
  });
  expect(await requestCloudTokenResult(dir, RESOURCE, { timeoutMs: 60 })).toEqual({
    kind: 'timeout',
  });
});

test('server deadline is absolute despite a slow trickle of request bytes', async () => {
  const dir = await home();
  let calls = 0;
  const server = await serveCloudTokens(
    dir,
    async () => {
      calls++;
      return null;
    },
    { timeoutMs: 60 },
  );
  track(server);
  const result = await new Promise<string>((resolve, reject) => {
    const socket = connect(cloudTokenSocketPath(dir));
    const timer = setInterval(() => socket.write(' '), 5);
    let response = '';
    socket.on('error', reject);
    socket.on('data', (bytes: Buffer) => {
      response += bytes.toString('utf8');
    });
    socket.once('end', () => resolve(response));
    socket.once('close', () => clearInterval(timer));
  });
  expect(JSON.parse(result)).toEqual({ error: 'timeout' });
  expect(calls).toBe(0);
});

test('server timeout reaches the typed client before its own deadline', async () => {
  const dir = await home();
  const server = await serveCloudTokens(dir, () => new Promise(() => {}), { timeoutMs: 40 });
  track(server);
  expect(await requestCloudTokenResult(dir, RESOURCE, { timeoutMs: 1000 })).toEqual({
    kind: 'timeout',
  });
});

test('legacy fallback retains its two-second window while a typed caller can wait for renewal', async () => {
  expect(CLOUD_TOKEN_LEGACY_TIMEOUT_MS).toBe(2000);
  expect(CLOUD_TOKEN_PROVIDER_TIMEOUT_MS).toBeLessThan(CLOUD_TOKEN_SERVER_TIMEOUT_MS);
  expect(CLOUD_TOKEN_SERVER_TIMEOUT_MS).toBeLessThan(CLOUD_TOKEN_CLIENT_TIMEOUT_MS);
  const dir = await home();
  const { promise: ready, resolve: release } = Promise.withResolvers<void>();
  const server = await serveCloudTokens(dir, async () => {
    await ready;
    return { token: 'renewed', expiresAt: 42 };
  });
  track(server);
  const typed = requestCloudTokenResult(dir, RESOURCE, { timeoutMs: 5000 });
  expect(await requestCloudToken(dir, RESOURCE)).toBeUndefined();
  release();
  expect(await typed).toEqual({ kind: 'token', token: 'renewed', expiresAt: 42 });
}, 7000);
