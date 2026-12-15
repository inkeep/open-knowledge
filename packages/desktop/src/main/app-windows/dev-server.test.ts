import { once } from 'node:events';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { type AppAddressRequest, createDevServerForwarder } from './dev-server.ts';

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly accept: string | undefined;
  readonly body: string;
}

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolveClosed) => {
          server.closeAllConnections();
          server.close(() => resolveClosed());
        }),
    ),
  );
});

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

async function devServer(): Promise<{ origin: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    void readBody(request).then((body) => {
      seen.push({
        method: request.method ?? '',
        url: request.url ?? '',
        accept: request.headers.accept,
        body,
      });
      if (request.url?.startsWith('/src/')) {
        response.writeHead(200, { 'content-type': 'text/javascript' });
        response.end('export {};');
        return;
      }
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><title>dev page</title>');
    });
  });
  return { origin: await listen(server), seen };
}

function appRequest(
  url: string,
  init: { method?: string; accept?: string; body?: string; initiatorOrigin?: string } = {},
): AppAddressRequest {
  const request = new Request(url, {
    method: init.method ?? 'GET',
    headers: init.accept === undefined ? {} : { accept: init.accept },
    ...(init.body === undefined ? {} : { body: init.body }),
  });
  return init.initiatorOrigin === undefined
    ? request
    : Object.assign(request, { initiatorOrigin: init.initiatorOrigin });
}

function forwarder(origin: string, warnings: unknown[] = []) {
  return createDevServerForwarder({
    devServerUrl: origin,
    fetch: (url, init) => fetch(url, init),
    log: { warn: (data) => warnings.push(data) },
  });
}

describe('the app address in a run from source', () => {
  it('forwards a deep route with its query and Accept header to the development server', async () => {
    const { origin, seen } = await devServer();
    const response = await forwarder(origin)(
      appRequest('ok-app://localhost/brains/b1/docs/page?x=1', { accept: 'text/html' }),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<!doctype html><title>dev page</title>');
    expect(seen).toEqual([
      { method: 'GET', url: '/brains/b1/docs/page?x=1', accept: 'text/html', body: '' },
    ]);
  });

  it('forwards a request body', async () => {
    const { origin, seen } = await devServer();
    const response = await forwarder(origin)(
      appRequest('ok-app://localhost/__probe', { method: 'POST', body: 'payload' }),
    );
    await response.body?.cancel();
    expect(seen.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
      { method: 'POST', url: '/__probe', body: 'payload' },
    ]);
  });

  it('loads an app module when the dev server does not allow the app origin', async () => {
    const { origin } = await devServer();
    const appOrigin = 'ok-app://localhost';
    const forward = createDevServerForwarder({
      devServerUrl: origin,
      fetch: async (url, init) => {
        const response = await fetch(url, init);
        const origin = new Headers(init.headers).get('origin');
        if (origin !== null && response.headers.get('access-control-allow-origin') !== origin) {
          await response.body?.cancel();
          throw new Error('net::ERR_FAILED');
        }
        return response;
      },
      log: { warn: () => {} },
    });
    const request = Object.assign(
      new Request(`${appOrigin}/src/main.tsx`, { headers: { accept: '*/*', origin: appOrigin } }),
      { initiatorOrigin: appOrigin },
    );

    const response = await forward(request);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('export {};');
  });

  it('logs which app request failed and the network error without logging credentials', async () => {
    const origin = await listen(createServer((_request, response) => response.destroy()));
    const warnings: { data: Record<string, unknown>; message: string }[] = [];
    const forward = createDevServerForwarder({
      devServerUrl: origin,
      fetch: (url, init) => fetch(url, init),
      log: { warn: (data, message) => warnings.push({ data, message }) },
    });
    const credential = 'Bearer dev-forwarder-test';
    const request = new Request('ok-app://localhost/src/main.tsx?t=source-version', {
      headers: { authorization: credential },
    });

    await expect(forward(request)).rejects.toMatchObject({ cause: { code: 'UND_ERR_SOCKET' } });

    expect(warnings).toEqual([
      expect.objectContaining({
        data: { method: 'GET', pathname: '/src/main.tsx', errCode: 'UND_ERR_SOCKET' },
      }),
    ]);
    expect(JSON.stringify(warnings)).not.toContain(credential);
  });

  it('answers a page only to no requester or to the app itself', async () => {
    const { origin } = await devServer();
    const warnings: unknown[] = [];
    const forward = forwarder(origin, warnings);
    const answers = await Promise.all([
      forward(appRequest('ok-app://localhost/')),
      forward(appRequest('ok-app://localhost/', { initiatorOrigin: 'ok-app://localhost' })),
      forward(appRequest('ok-app://localhost/', { initiatorOrigin: 'https://www.example.com' })),
      forward(appRequest('ok-app://localhost/', { initiatorOrigin: 'null' })),
      forward(
        appRequest('ok-app://localhost/src/main.tsx', {
          initiatorOrigin: 'https://www.example.com',
        }),
      ),
    ]);
    await Promise.all(answers.map((answer) => answer.body?.cancel()));
    expect(answers.map((answer) => answer.type === 'error')).toEqual([
      false,
      false,
      true,
      true,
      false,
    ]);
    expect(warnings).toHaveLength(2);
    expect(warnings).toEqual(
      expect.arrayContaining([
        { initiatorOrigin: 'https://www.example.com' },
        { initiatorOrigin: 'null' },
      ]),
    );
  });

  it('answers an address that is not the app’s with not found, without asking the server', async () => {
    const { origin, seen } = await devServer();
    const response = await forwarder(origin)(appRequest('ok-app://elsewhere/index.html'));
    expect(response.status).toBe(404);
    expect(seen).toEqual([]);
  });
});
