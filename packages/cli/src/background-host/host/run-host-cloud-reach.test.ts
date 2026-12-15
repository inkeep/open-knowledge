import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import type { MenuBarReply } from '@inkeep/openknowledge-core/server';
import { SYNC_GRAY_AFTER_MS, SYNC_RED_AFTER_MS } from '@inkeep/openknowledge-core/sync-tone';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { inProcessHost } from '../../brain-checks/brain-checks.test-helper.ts';
import { createHostHome, freePort, type HostHome } from '../testing/host-process.test-helper.ts';

const { runBackgroundHost } = await import('./run-host.ts');
const { connectControlSocket, writeFederatedMcpPointer } = await import(
  '@inkeep/openknowledge-core/server'
);

type Client = Awaited<ReturnType<typeof connectControlSocket>>;
type Host = Exclude<Awaited<ReturnType<typeof runBackgroundHost>>, string>;
interface MenuViewReply {
  readonly reach: string;
}

interface FakeIssuer {
  readonly base: string;
  readonly discoveries: () => number;
  up(): Promise<void>;
  down(): Promise<void>;
}

async function fakeIssuer(): Promise<FakeIssuer> {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let discoveries = 0;
  let server: Server | undefined;
  const sockets = new Set<Socket>();
  const issuer = {
    base,
    discoveries: () => discoveries,
    async up() {
      server = createServer((request, response) => {
        if (request.url !== '/auth/.well-known/openid-configuration') {
          response.writeHead(404).end();
          return;
        }
        discoveries++;
        response.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            issuer: `${base}/auth`,
            authorization_endpoint: `${base}/auth/authorize`,
            token_endpoint: `${base}/auth/token`,
            code_challenge_methods_supported: ['S256'],
          }),
        );
      });
      server.on('connection', (socket) => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
      });
      const listening = server;
      await new Promise<void>((resolve) => listening.listen(port, '127.0.0.1', resolve));
    },
    async down() {
      const listening = server;
      server = undefined;
      if (!listening) return;
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => listening.close(resolve));
    },
  };
  await issuer.up();
  return issuer;
}

let hostHome: HostHome;
let host: Host | undefined;
let issuer: FakeIssuer | undefined;
const clients: Client[] = [];

beforeEach(() => {
  hostHome = createHostHome();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const client of clients.splice(0)) client.close();
  if (host) await host.stop('stop');
  host = undefined;
  await issuer?.down();
  issuer = undefined;
  hostHome.remove();
});

async function signedOutHost(cloud: FakeIssuer) {
  vi.stubEnv('OK_DESKTOP_E2E_SMOKE', '1');
  vi.stubEnv('OK_CLOUD_TEST_CREDENTIAL_SEED', '[]');
  vi.stubEnv('OK_CLOUD_ISSUER', `${cloud.base}/auth`);
  vi.stubEnv('OK_CLOUD_ORIGIN', cloud.base);
  writeFederatedMcpPointer(hostHome.home, {
    resource: `${cloud.base}/v1/mcp`,
    issuer: `${cloud.base}/auth`,
    keyringService: 'test',
  });
  const started = await runBackgroundHost({
    kind: 'app',
    trigger: 'login',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'cloud',
    port: await freePort(),
    bundlePath: null,
  });
  if (typeof started === 'string') throw new Error(`the host did not start (${started})`);
  host = started;
  const client = await connectControlSocket(started.paths.controlSocketPath, {
    client: 'tray',
    version: 'test',
  });
  clients.push(client);
  const pushes: Record<string, unknown>[] = [];
  await client.subscribe(['menu'], (_topic, event) => {
    pushes.push(event);
  });
  return {
    pushes,
    view: async (menuOpen = false) =>
      (await client.request('menu-view', { menuOpen })) as MenuViewReply,
    bar: async () => (await client.request('menu-bar', {})) as MenuBarReply,
  };
}

const status = (bar: MenuBarReply) =>
  bar.layout.items.find((item) => item.kind === 'status' && 'label' in item);

const signInRow = (bar: MenuBarReply) =>
  bar.layout.items.find((item) => item.kind === 'project' && item.name === 'Sign In…');

test('signed out, a menu opened after the network drops shows Offline without a sign-in it cannot act on, and a view after a push asks Cloud nothing', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  issuer = await fakeIssuer();
  const menu = await signedOutHost(issuer);
  await menu.view(true);
  await vi.waitFor(async () => expect((await menu.view()).reach).toBe('signed-out'), {
    timeout: 10_000,
  });
  expect(status(await menu.bar())).toBeUndefined();
  expect(signInRow(await menu.bar())).toBeUndefined();
  vi.setSystemTime(Date.now() + SYNC_RED_AFTER_MS);
  expect(signInRow(await menu.bar())).toMatchObject({
    note: 'Signed out of Cloud',
    action: { kind: 'sign-in' },
  });
  await vi.waitFor(() => expect(issuer?.discoveries()).toBeGreaterThan(0));
  const asked = issuer.discoveries();
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(issuer.discoveries()).toBe(asked);

  for (let pushed = 0; pushed < 3; pushed++) await menu.view();
  expect(issuer.discoveries()).toBe(asked);

  await issuer.down();
  vi.setSystemTime(Date.now() + 60_000);
  const pushesBefore = menu.pushes.length;
  await menu.view(true);
  await vi.waitFor(async () => expect((await menu.view()).reach).toBe('offline'), {
    timeout: 10_000,
  });
  await vi.waitFor(() => expect(menu.pushes.length).toBeGreaterThan(pushesBefore), {
    timeout: 5_000,
  });
  vi.setSystemTime(Date.now() + SYNC_GRAY_AFTER_MS);
  const offline = await menu.bar();
  expect(status(offline)).toMatchObject({ label: 'Offline' });
  expect(offline.layout.items).not.toContainEqual(
    expect.objectContaining({ action: { kind: 'sign-in' } }),
  );
  expect(offline.layout.items).not.toContainEqual(
    expect.objectContaining({ toolTip: 'Edits are saved and will sync later.' }),
  );

  await issuer.up();
  for (let pushed = 0; pushed < 3; pushed++) await menu.view();
  expect((await menu.view()).reach).toBe('offline');
  expect(issuer.discoveries()).toBe(asked);

  vi.setSystemTime(Date.now() + 60_000);
  await menu.view(true);
  await vi.waitFor(async () => expect((await menu.view()).reach).toBe('signed-out'), {
    timeout: 10_000,
  });
  vi.setSystemTime(Date.now() + SYNC_RED_AFTER_MS);
  expect(signInRow(await menu.bar())).toMatchObject({
    note: 'Signed out of Cloud',
    action: { kind: 'sign-in' },
  });
  expect(issuer.discoveries()).toBe(asked + 1);
}, 60_000);
