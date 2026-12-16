import { createServer, type Server } from 'node:http';
import { expect, onTestFinished, test } from 'vitest';
import { ZodError } from 'zod';
import { browserTabSessionStorageKey } from '../stress/_helpers/tab-session-storage-key.ts';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
  return `http://127.0.0.1:${address.port}/nested/`;
}

function ownCleanup(server: Server): () => Promise<void> {
  let cleanup: Promise<void> | undefined;
  return () => {
    cleanup ??= new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
    return cleanup;
  };
}

async function expectLocatedCause(
  baseURL: string,
  operation: Promise<unknown>,
): Promise<Error & { cause?: unknown }> {
  const error: unknown = await operation.catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(Error);
  const failure = error as Error & { cause?: unknown };
  expect(failure.message).toContain(new URL('/v1/brains/local/bootstrap', baseURL).href);
  expect(failure.cause).toBeInstanceOf(Error);
  return failure;
}

async function withConfigResponse(
  status: number,
  body: string,
  use: (baseURL: string) => Promise<void>,
): Promise<void> {
  const requests: Array<{ method: string; path: string; accept: string }> = [];
  const server = createServer((request, response) => {
    requests.push({
      method: request.method ?? '',
      path: request.url ?? '',
      accept: request.headers.accept ?? '',
    });
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(body);
  });
  const baseURL = await listen(server);
  const close = ownCleanup(server);
  onTestFinished(close);
  try {
    await use(baseURL);
    expect(requests).toEqual([
      { method: 'GET', path: '/v1/brains/local/bootstrap', accept: 'application/json' },
    ]);
  } finally {
    await close();
  }
}

test.each(['b1058f9d-ef68-4ce4-88f1-02eab6d09ae4', '12345678-1234-4234-8234-123456789012'])(
  'uses the advertised browser brain %s',
  async (brainId) => {
    await withConfigResponse(200, JSON.stringify({ projectId: brainId }), async (baseURL) => {
      expect(await browserTabSessionStorageKey(baseURL)).toBe(`ok@local/${brainId}:editor-tabs-v3`);
    });
  },
);

test('names no tab record when the bootstrap advertises no brain', async () => {
  await withConfigResponse(200, '{}', async (baseURL) => {
    const failure = await expectLocatedCause(baseURL, browserTabSessionStorageKey(baseURL));
    expect(failure.message).toMatch(/advertises no brain/);
  });
});

test.each([404, 501])(
  'names no tab record when the bootstrap answers status %s',
  async (status) => {
    await withConfigResponse(status, 'not a JSON bootstrap response', async (baseURL) => {
      const failure = await expectLocatedCause(baseURL, browserTabSessionStorageKey(baseURL));
      expect(failure.message).toMatch(new RegExp(`HTTP ${status}$`));
    });
  },
);

test.each([401, 503])('does not guess a namespace after bootstrap status %s', async (status) => {
  await withConfigResponse(status, '{}', async (baseURL) => {
    const failure = await expectLocatedCause(baseURL, browserTabSessionStorageKey(baseURL));
    expect(failure.message).toMatch(new RegExp(`HTTP ${status}$`));
    expect(failure.cause).toMatchObject({ name: 'Error', message: `HTTP ${status}` });
  });
});

test.each([null, 42])('rejects a malformed advertised brain %s', async (brainId) => {
  await withConfigResponse(200, JSON.stringify({ projectId: brainId }), async (baseURL) => {
    const failure = await expectLocatedCause(baseURL, browserTabSessionStorageKey(baseURL));
    expect(failure.cause).toBeInstanceOf(ZodError);
  });
});

test('does not guess a namespace after malformed bootstrap JSON', async () => {
  await withConfigResponse(200, '{"projectId":', async (baseURL) => {
    const failure = await expectLocatedCause(baseURL, browserTabSessionStorageKey(baseURL));
    expect(failure.cause).toBeInstanceOf(SyntaxError);
  });
});

test.each(['headers', 'body'] as const)(
  'bounds the bootstrap request when the server stalls after %s',
  async (stallAt) => {
    const state = { requestReceived: false, headersSent: false };
    const server = createServer((_request, response) => {
      state.requestReceived = true;
      if (stallAt === 'body') {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.flushHeaders();
        response.write('{"projectId":');
        state.headersSent = true;
      }
    });
    const baseURL = await listen(server);
    const close = ownCleanup(server);
    onTestFinished(close);
    try {
      const failure = await expectLocatedCause(baseURL, browserTabSessionStorageKey(baseURL));
      expect(failure.cause).toBeInstanceOf(DOMException);
      expect(failure.cause).toMatchObject({ name: 'TimeoutError' });
      expect(state.requestReceived).toBe(true);
      if (stallAt === 'body') expect(state.headersSent).toBe(true);
    } finally {
      await close();
    }
  },
);

test('includes the request URL and cause when the loopback connection is reset', async () => {
  const state = { requestReceived: false };
  const server = createServer((request) => {
    state.requestReceived = true;
    request.socket.destroy(new Error('fixture connection reset'));
  });
  const baseURL = await listen(server);
  const close = ownCleanup(server);
  onTestFinished(close);
  try {
    await expectLocatedCause(baseURL, browserTabSessionStorageKey(baseURL));
    expect(state.requestReceived).toBe(true);
  } finally {
    await close();
  }
});
