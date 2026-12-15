import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  INSTANCE_SECRET_HEADER,
  LOCAL_SERVER_RETIRE_PATH,
} from '@inkeep/openknowledge-core/local-api';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  admitLocalRetireRequest,
  createLocalRetireEndpoint,
  publishRetireSecret,
  readRetireSecret,
  readShutdownReceipt,
  removeRetireSecret,
  retireSecretPath,
  shutdownReceiptPath,
  writeShutdownReceipt,
} from './local-retire.ts';

let lockDir: string;
let server: Server | undefined;

beforeEach(async () => {
  lockDir = await mkdtemp(join(tmpdir(), 'ok-local-retire-'));
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
  await rm(lockDir, { recursive: true, force: true });
});

interface Reply {
  readonly status: number;
  readonly body: string;
}

function send(
  port: number,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: LOCAL_SERVER_RETIRE_PATH,
        method: options.method ?? 'POST',
        headers: { host: `127.0.0.1:${port}`, ...options.headers },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function serveRetire(onAccepted: () => void): Promise<{ port: number; secret: string }> {
  const secret = await publishRetireSecret(lockDir);
  const endpoint = createLocalRetireEndpoint({ secret, onAccepted });
  server = createServer((req, res) => {
    if (admitLocalRetireRequest(req, res)) void endpoint.handle(req, res);
  });
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
  return { port: address.port, secret };
}

test('the retire secret is private to the owner and replaces a stale receipt', async () => {
  await writeShutdownReceipt(lockDir, { phaseErrors: [] });
  const secret = await publishRetireSecret(lockDir);
  expect(secret).toMatch(/^[0-9a-f]{64}$/);
  expect((await stat(retireSecretPath(lockDir))).mode & 0o777).toBe(0o600);
  expect(await readRetireSecret(lockDir)).toBe(secret);
  expect(await readShutdownReceipt(lockDir)).toBeNull();
  await removeRetireSecret(lockDir);
  expect(await readRetireSecret(lockDir)).toBeNull();
});

test('retire requests without the secret, from a foreign page or host, or by GET are refused', async () => {
  let accepted = 0;
  const { port, secret } = await serveRetire(() => {
    accepted++;
  });
  expect((await send(port)).status).toBe(403);
  expect((await send(port, { headers: { [INSTANCE_SECRET_HEADER]: `${secret}0` } })).status).toBe(
    403,
  );
  expect(
    (await send(port, { method: 'GET', headers: { [INSTANCE_SECRET_HEADER]: secret } })).status,
  ).toBe(404);
  expect(
    (
      await send(port, {
        headers: { [INSTANCE_SECRET_HEADER]: secret, origin: 'https://evil.example' },
      })
    ).status,
  ).toBe(403);
  expect(
    (await send(port, { headers: { [INSTANCE_SECRET_HEADER]: secret, host: 'evil.example' } }))
      .status,
  ).toBe(403);
  expect(
    (
      await send(port, {
        headers: { [INSTANCE_SECRET_HEADER]: secret, 'x-forwarded-for': '203.0.113.9' },
      })
    ).status,
  ).toBe(403);
  expect(accepted).toBe(0);
});

test('a retire request with the secret is accepted once and triggers shutdown after replying', async () => {
  let accepted = 0;
  const { port, secret } = await serveRetire(() => {
    accepted++;
  });
  const first = await send(port, { headers: { [INSTANCE_SECRET_HEADER]: secret } });
  expect(first).toEqual({ status: 200, body: JSON.stringify({ accepted: true }) });
  const again = await send(port, {
    headers: { [INSTANCE_SECRET_HEADER]: secret, origin: `http://127.0.0.1:${port}` },
  });
  expect(again.status).toBe(200);
  expect(accepted).toBe(1);
});

test('shutdown starts only after the accepted answer has been sent', async () => {
  const { port, secret } = await serveRetire(() => server?.closeAllConnections());
  expect(await send(port, { headers: { [INSTANCE_SECRET_HEADER]: secret } })).toEqual({
    status: 200,
    body: JSON.stringify({ accepted: true }),
  });
});

test('the shutdown receipt records whether every phase finished cleanly', async () => {
  expect(await writeShutdownReceipt(lockDir, { phaseErrors: [] })).toMatchObject({
    version: 1,
    clean: true,
    reason: 'retire',
  });
  await writeShutdownReceipt(lockDir, { phaseErrors: ['collaboration-drain: timed out'] });
  expect(await readShutdownReceipt(lockDir)).toEqual({
    version: 1,
    clean: false,
    reason: 'retire',
    at: expect.any(String),
    phaseErrors: ['collaboration-drain: timed out'],
  });
  expect((await stat(shutdownReceiptPath(lockDir))).mode & 0o777).toBe(0o600);
  await writeFile(shutdownReceiptPath(lockDir), '{"version":2}');
  expect(await readShutdownReceipt(lockDir)).toBeNull();
});
