import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import {
  BRAIN_SERVER_HTTP_CLOSE_TIMEOUT_MS,
  BRAIN_SERVER_QUIT_MARGIN_MS,
  DEFAULT_SIGTERM_GRACE_MS,
} from '@inkeep/openknowledge-core';
import { expect, onTestFinished, test, vi } from 'vitest';
import { closeHttpServer, ShutdownTimeoutError } from './shutdown.ts';

async function serverHoldingRequest(): Promise<{ server: Server; clientClosed: Promise<void> }> {
  const server = createServer(() => undefined);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => {
    vi.useRealTimers();
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP listener');
  const client: Socket = connect(address.port, '127.0.0.1');
  client.on('error', () => undefined);
  const clientClosed = new Promise<void>((resolve) => client.once('close', () => resolve()));
  const received = once(server, 'request');
  client.write('GET /held HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
  await received;
  return { server, clientClosed };
}

function outcomeOf(closing: Promise<void>): () => unknown {
  let outcome: unknown = 'still closing';
  void closing.then(
    () => {
      outcome = 'closed';
    },
    (error: unknown) => {
      outcome = error;
    },
  );
  return () => outcome;
}

test('the brain server HTTP close allowance gives up on a held request and closes its connection with the quit margin still left in the desktop grace', async () => {
  const { server, clientClosed } = await serverHoldingRequest();

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const outcome = outcomeOf(closeHttpServer(server, BRAIN_SERVER_HTTP_CLOSE_TIMEOUT_MS));
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(DEFAULT_SIGTERM_GRACE_MS - BRAIN_SERVER_QUIT_MARGIN_MS);

  expect(outcome()).toBeInstanceOf(ShutdownTimeoutError);
  vi.useRealTimers();
  await clientClosed;
});

test('an HTTP close with no time left closes every connection at once and says no time was left', async () => {
  const { server, clientClosed } = await serverHoldingRequest();

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const outcome = outcomeOf(closeHttpServer(server, 0));
  await new Promise((resolve) => setImmediate(resolve));

  expect(vi.getTimerCount()).toBe(0);
  expect(outcome()).toBeInstanceOf(ShutdownTimeoutError);
  expect((outcome() as Error).message).toBe(
    'HTTP listener shutdown had no time left to run; cleanup is still pending.',
  );
  expect(server.listening).toBe(false);
  vi.useRealTimers();
  await clientClosed;
});
