import { once } from 'node:events';
import { Agent, request as httpRequest } from 'node:http';
import { connect, type Socket } from 'node:net';
import { BRAIN_SERVER_QUIT_MARGIN_MS, DEFAULT_SIGTERM_GRACE_MS } from '@inkeep/openknowledge-core';
import { AcpThreadManager } from '@inkeep/openknowledge-server';
import { afterEach, expect, test, vi } from 'vitest';
import type { CloseStepEvent } from './close-steps.ts';
import { cleanUpImportAgain, notesFolder, startedHost } from './import-again.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';
import { upgradeOutcome } from './upgrade-outcome.test-helper.ts';

const SHUTDOWN_TIMEOUT_MS = 2_000;

const clients: Socket[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) client.destroy();
  await cleanUpImportAgain();
});

async function hostWatchingClose(onStep: (event: CloseStepEvent) => void) {
  return startedHost(await notesFolder(), {
    shutdownTimeoutMs: SHUTDOWN_TIMEOUT_MS,
    onCloseStep: (event) => {
      onStep(event);
    },
  });
}

function closeOf(socket: Socket): Promise<void> {
  return new Promise((resolve) => socket.once('close', () => resolve()));
}

async function acceptedSilentClient(host: LocalFolderHost): Promise<Socket> {
  const accepted = once(host.httpServer, 'connection');
  const client = connect(Number(new URL(host.url).port), '127.0.0.1');
  clients.push(client);
  client.on('error', () => undefined);
  await Promise.all([once(client, 'connect'), accepted]);
  return client;
}

test('close ends a connection that never sent a request instead of waiting out its HTTP bound', async () => {
  const host = await hostWatchingClose(() => undefined);
  const client = await acceptedSilentClient(host);
  const clientClosed = closeOf(client);

  await expect(host.close()).resolves.toBeUndefined();
  await clientClosed;
  expect(client.bytesRead).toBe(0);
});

test('close destroys a silent connection before the collaboration upgrade it sends later can reach the server', async () => {
  let client: Socket | undefined;
  let upgradeSent = false;
  const host = await hostWatchingClose((event) => {
    if (event.step !== 'shell.attachment.close' || event.phase !== 'end' || client === undefined)
      return;
    upgradeSent = true;
    client.write(
      'GET /collab HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
        'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    );
  });
  let upgrades = 0;
  host.httpServer.on('upgrade', () => {
    upgrades += 1;
  });
  client = await acceptedSilentClient(host);
  const clientClosed = closeOf(client);

  await expect(host.close()).resolves.toBeUndefined();
  await clientClosed;
  expect(upgradeSent).toBe(true);
  expect(upgrades).toBe(0);
});

test('a collaboration upgrade that arrives while close is stopping agent threads is refused, and close still finishes', async () => {
  const threadsStarted = Promise.withResolvers<void>();
  const threadsReleased = Promise.withResolvers<void>();
  const destroy = AcpThreadManager.prototype.destroy;
  vi.spyOn(AcpThreadManager.prototype, 'destroy').mockImplementation(async function (
    this: AcpThreadManager,
  ) {
    threadsStarted.resolve();
    await threadsReleased.promise;
    return destroy.call(this);
  });
  const host = await hostWatchingClose(() => undefined);
  expect(await upgradeOutcome(host.url, '/collab')).toBe('open');

  const closing = host.close();
  await threadsStarted.promise;
  const outcome = await upgradeOutcome(host.url, '/collab');
  threadsReleased.resolve();

  expect(outcome).toBe('refused');
  await expect(closing).resolves.toBeUndefined();
});

async function welcomeWriteUrl(host: LocalFolderHost): Promise<string> {
  const lookup = await fetch(`${host.url}/v1/brains/local/documents/lookup?path=welcome.md`, {
    headers: { 'openknowledge-connection-type': 'cli', origin: host.url },
  });
  expect(lookup.status, await lookup.clone().text()).toBe(200);
  const { id } = (await lookup.json()) as { id: string };
  return `${host.url}/v1/brains/local/documents/${encodeURIComponent(id)}/content/write`;
}

async function holdWriteRequest(host: LocalFolderHost): Promise<void> {
  const writeUrl = await welcomeWriteUrl(host);
  const received = once(host.httpServer, 'request');
  const request = httpRequest(writeUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': 1_000, origin: host.url },
  });
  request.on('error', () => undefined);
  request.write('{"content"');
  await received;
}

function httpCloseBoundsIn(error: unknown): number[] {
  if (error instanceof AggregateError) return error.errors.flatMap(httpCloseBoundsIn);
  if (!(error instanceof Error)) return [];
  const bound = /^HTTP listener shutdown did not finish in the (\d+)ms it had left;/.exec(
    error.message,
  )?.[1];
  return bound === undefined ? [] : [Number(bound)];
}

test('time close spends stopping agent threads comes out of the HTTP close allowance', async () => {
  const threadsHeldMs = 600;
  const destroy = AcpThreadManager.prototype.destroy;
  vi.spyOn(AcpThreadManager.prototype, 'destroy').mockImplementation(async function (
    this: AcpThreadManager,
  ) {
    await new Promise((resolve) => setTimeout(resolve, threadsHeldMs));
    return destroy.call(this);
  });
  const host = await hostWatchingClose(() => undefined);
  await holdWriteRequest(host);

  const failure = await host.close().then(
    () => undefined,
    (error: unknown) => error,
  );

  const bounds = httpCloseBoundsIn(failure);
  expect(bounds).toHaveLength(1);
  expect(bounds[0]).toBeLessThanOrEqual(SHUTDOWN_TIMEOUT_MS - threadsHeldMs);
});

test('with no shutdown timeout set, close gives the HTTP listener the desktop grace minus the quit margin, less the time spent before it', async () => {
  let httpCloseStartedAt: number | undefined;
  const host = await startedHost(await notesFolder(), {
    onCloseStep: (event) => {
      if (event.step === 'shell.http.close' && event.phase === 'start')
        httpCloseStartedAt = performance.now();
    },
  });
  await holdWriteRequest(host);

  const closeCalledAt = performance.now();
  const failure = await host.close().then(
    () => undefined,
    (error: unknown) => error,
  );

  if (httpCloseStartedAt === undefined) throw new Error('the HTTP close step never started');
  const allowance = DEFAULT_SIGTERM_GRACE_MS - BRAIN_SERVER_QUIT_MARGIN_MS;
  const spentBefore = Math.ceil(httpCloseStartedAt - closeCalledAt);
  const bounds = httpCloseBoundsIn(failure);
  expect(bounds).toHaveLength(1);
  expect(bounds[0]).toBeLessThanOrEqual(allowance);
  expect(bounds[0]).toBeGreaterThanOrEqual(allowance - spentBefore - 5);
});

test('a request in flight when close starts still gets its whole response before its connection ends', async () => {
  const httpCloseStarted = Promise.withResolvers<void>();
  const host = await hostWatchingClose((event) => {
    if (event.step === 'shell.http.close' && event.phase === 'start') httpCloseStarted.resolve();
  });
  const body = JSON.stringify({ content: '# Held\n', mode: 'replace' });
  const head = body.slice(0, 10);
  const agent = new Agent({ keepAlive: true });
  const writeUrl = await welcomeWriteUrl(host);
  const received = once(host.httpServer, 'request');
  const request = httpRequest(writeUrl, {
    method: 'POST',
    agent,
    headers: {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      origin: host.url,
    },
  });
  const connection = once(request, 'socket') as Promise<[Socket]>;
  const answered = new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    request.on('response', (incoming) => {
      let text = '';
      incoming.setEncoding('utf8');
      incoming.on('data', (chunk: string) => {
        text += chunk;
      });
      incoming.on('end', () => resolve({ status: incoming.statusCode, body: text }));
      incoming.on('error', reject);
    });
    request.on('error', reject);
  });
  request.write(head);
  const [socket] = await connection;
  const connectionClosed = closeOf(socket);
  await received;

  const closing = host.close();
  await httpCloseStarted.promise;
  request.end(body.slice(head.length));
  const response = await answered;

  expect(response.status).toBeTypeOf('number');
  expect(response.body.length).toBeGreaterThan(0);
  await expect(closing).resolves.toBeUndefined();
  await connectionClosed;
  expect(socket.closed).toBe(true);
  agent.destroy();
});
