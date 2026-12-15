import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo, Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCAL_ENDPOINT_HOST } from '@inkeep/openknowledge-core/local-api';
import {
  certificateFingerprint256,
  type LocalEndpointCertificate,
  makeLocalEndpointCertificate,
} from '@inkeep/openknowledge-core/server';
import { _electron as electron, expect, type Page, test } from '@playwright/test';
import { PLATFORM_SKIP_REASON, PLATFORM_SUPPORTED, SMOKE_ENABLED } from './_helpers/platform-gate';
import { PIN_LAUNCH_ENV } from './local-endpoint-certificate-pin-launch.test-helper.ts';

const PIN_LAUNCH_MAIN = fileURLToPath(
  new URL('./local-endpoint-certificate-pin-main.test-helper.ts', import.meta.url),
);

const WEBSOCKET_ACCEPT_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

interface Observed {
  connections: number;
  requests: number;
  upgrades: number;
}

interface LoopbackServer {
  readonly port: number;
  readonly observed: Observed;
  close(): Promise<void>;
}

type Fetched = { readonly reached: true; readonly answer: string } | { readonly reached: false };

async function startLoopback(serve: (observed: Observed) => Server): Promise<LoopbackServer> {
  const observed: Observed = { connections: 0, requests: 0, upgrades: 0 };
  const server = serve(observed);
  const sockets = new Set<Socket>();
  server.on('connection', (socket: Socket) => {
    observed.connections += 1;
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, LOCAL_ENDPOINT_HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    port,
    observed,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

function servingCertificate(
  certificate: LocalEndpointCertificate,
  answer: string,
  observed: Observed,
): Server {
  const server = createHttpsServer(
    { cert: certificate.certificatePem, key: certificate.keyPem },
    (_request, response) => {
      observed.requests += 1;
      response.writeHead(200, { 'access-control-allow-origin': '*', 'content-type': 'text/plain' });
      response.end(answer);
    },
  );
  server.on('upgrade', (request, socket) => {
    observed.upgrades += 1;
    const accept = createHash('sha1')
      .update(`${String(request.headers['sec-websocket-key'])}${WEBSOCKET_ACCEPT_GUID}`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
  });
  return server;
}

function servingPage(): Server {
  return createHttpServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<!doctype html><title>certificate pin</title>');
  });
}

function fetchFrom(page: Page, url: string): Promise<Fetched> {
  return page.evaluate(async (target) => {
    try {
      const response = await fetch(target, { cache: 'no-store' });
      return { reached: true as const, answer: await response.text() };
    } catch {
      return { reached: false as const };
    }
  }, url);
}

function openSocketFrom(page: Page, url: string): Promise<'open' | 'refused'> {
  return page.evaluate(
    (target) =>
      new Promise<'open' | 'refused'>((resolve) => {
        const socket = new WebSocket(target);
        socket.addEventListener('open', () => {
          socket.close();
          resolve('open');
        });
        socket.addEventListener('error', () => resolve('refused'));
      }),
    url,
  );
}

test.describe('local endpoint certificate pin in a real Electron session', () => {
  test.skip(!SMOKE_ENABLED, 'Set OK_DESKTOP_E2E_SMOKE=1 to run Electron smoke tests.');
  test.skip(!PLATFORM_SUPPORTED, PLATFORM_SKIP_REASON);

  const releases: Array<() => Promise<void>> = [];

  test.afterEach(async () => {
    const failures: unknown[] = [];
    for (const release of releases.splice(0).reverse()) {
      try {
        await release();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'certificate pin cleanup failed');
  });

  test('on the endpoint host only the delivered certificate is accepted, for fetches and sockets, and under no other host name', async () => {
    const deliveredCertificate = makeLocalEndpointCertificate();
    const delivered = await startLoopback((observed) =>
      servingCertificate(deliveredCertificate, 'delivered', observed),
    );
    releases.push(delivered.close);
    const other = await startLoopback((observed) =>
      servingCertificate(makeLocalEndpointCertificate(), 'other', observed),
    );
    releases.push(other.close);
    const pageServer = await startLoopback(() => servingPage());
    releases.push(pageServer.close);
    const userData = mkdtempSync(join(tmpdir(), 'ok-certificate-pin-'));
    releases.push(async () => rmSync(userData, { recursive: true, force: true }));

    const { ELECTRON_RUN_AS_NODE: _runAsNode, ...inherited } = process.env;
    const app = await electron.launch({
      args: [PIN_LAUNCH_MAIN],
      env: {
        ...inherited,
        [PIN_LAUNCH_ENV.deliveredFingerprint]: certificateFingerprint256(
          deliveredCertificate.certificatePem,
        ),
        [PIN_LAUNCH_ENV.userData]: userData,
      },
    });
    releases.push(() => app.close());
    const page = await app.firstWindow();
    await page.goto(`http://${LOCAL_ENDPOINT_HOST}:${pageServer.port}/`);

    await test.step('the server holding the delivered certificate answers a fetch and opens a socket', async () => {
      expect(await fetchFrom(page, `https://${LOCAL_ENDPOINT_HOST}:${delivered.port}/`)).toEqual({
        reached: true,
        answer: 'delivered',
      });
      expect(await openSocketFrom(page, `wss://${LOCAL_ENDPOINT_HOST}:${delivered.port}/`)).toBe(
        'open',
      );
      expect(delivered.observed).toMatchObject({ requests: 1, upgrades: 1 });
    });

    await test.step('a server holding another certificate is reached and refused before any request', async () => {
      expect(await fetchFrom(page, `https://${LOCAL_ENDPOINT_HOST}:${other.port}/`)).toEqual({
        reached: false,
      });
      expect(await openSocketFrom(page, `wss://${LOCAL_ENDPOINT_HOST}:${other.port}/`)).toBe(
        'refused',
      );
      expect(other.observed.connections).toBeGreaterThan(0);
      expect(other.observed).toMatchObject({ requests: 0, upgrades: 0 });
    });

    await test.step('the delivered certificate is refused under another host name', async () => {
      const before = { ...delivered.observed };
      expect(await fetchFrom(page, `https://localhost:${delivered.port}/`)).toEqual({
        reached: false,
      });
      expect(await openSocketFrom(page, `wss://localhost:${delivered.port}/`)).toBe('refused');
      expect(delivered.observed.connections).toBeGreaterThan(before.connections);
      expect(delivered.observed).toMatchObject({
        requests: before.requests,
        upgrades: before.upgrades,
      });
    });
  });
});
