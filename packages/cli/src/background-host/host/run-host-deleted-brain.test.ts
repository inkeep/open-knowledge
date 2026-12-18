import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { inProcessHost } from '../../brain-checks/brain-checks.test-helper.ts';
import { cloudTestToken } from '../../mcp/brain/cloud-token.test-helper.ts';
import type { EndpointAccount } from '../endpoint/cloud.ts';
import { type CloudStandIn, startCloudStandIn } from '../endpoint/cloud-stand-in.test-helper.ts';
import { openPageSession, type PageSession } from '../endpoint/page-stand-in.test-helper.ts';
import { createHostHome, freePort, type HostHome } from '../testing/host-process.test-helper.ts';

const cloudAuth = vi.hoisted(() => ({ trustedOrigin: '' }));

vi.mock('../auth/host-auth.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/host-auth.ts')>()),
  startHostCloudAuth: async () => ({
    trustedOrigin: cloudAuth.trustedOrigin,
    frontDoor: {
      onAccountChange: () => () => undefined,
      onSignedInAccountChange: () => () => undefined,
      rejectToken: () => undefined,
      endRefusedSession: async () => undefined,
      signedInAccount: async () => ({
        status: 'signed-in',
        accountId: 'user',
        email: null,
        saved: true,
      }),
      apiToken: async () => ({
        kind: 'token',
        token: {
          accessToken: cloudTestToken('user'),
          expiresAt: Date.now() + 3_600_000,
          clientId: 'test-desktop',
          issuer: 'https://issuer.example',
        },
      }),
    } satisfies EndpointAccount,
    cloudReachable: async () => ({ reachable: true }),
    keyringService: 'test',
    handlers: {},
    connectionClosed: () => undefined,
    tokenSocket: undefined,
    passedOver: [],
    close: async () => undefined,
  }),
}));

const BRAIN_ID = 'brn_01m9vht5hheccsq2g7kt50t2eb';

vi.mock('@inkeep/openknowledge-server/brain-mcp', async (importOriginal) => {
  const original = await importOriginal<typeof import('@inkeep/openknowledge-server/brain-mcp')>();
  const federatedTools = await original.loadFederatedTools();
  const forwardToolCall: typeof federatedTools.forwardToolCall = async (
    _fetch,
    _url,
    _headers,
    call,
  ) => ({
    content: [],
    structuredContent:
      call.arguments.op === undefined
        ? { brains: [{ id: BRAIN_ID, name: 'notes', qualifiedName: 'acme/notes' }] }
        : { brainId: BRAIN_ID },
  });
  return { ...original, loadFederatedTools: async () => ({ ...federatedTools, forwardToolCall }) };
});

const { runBackgroundHost } = await import('./run-host.ts');
const {
  connectControlSocket,
  LOCAL_ENDPOINT_REQUEST,
  LocalEndpointReplySchema,
  writeFederatedMcpPointer,
} = await import('@inkeep/openknowledge-core/server');

let hostHome: HostHome;
let cloud: CloudStandIn;
let host: Awaited<ReturnType<typeof runBackgroundHost>> | undefined;
let app: Awaited<ReturnType<typeof connectControlSocket>> | undefined;
let page: PageSession | undefined;

beforeEach(async () => {
  hostHome = createHostHome();
  cloud = await startCloudStandIn();
  cloudAuth.trustedOrigin = cloud.origin;
});

afterEach(async () => {
  await page?.close();
  page = undefined;
  app?.close();
  app = undefined;
  if (host && typeof host !== 'string') await host.stop('stop');
  host = undefined;
  await cloud.down();
  hostHome.remove();
});

async function startHost() {
  mkdirSync(hostHome.paths.dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    registry(),
    JSON.stringify({ version: 1, imported: true, carried: true, bindings: [], retired: [] }),
  );
  writeFederatedMcpPointer(hostHome.home, {
    resource: `${cloud.origin}/mcp`,
    issuer: 'https://issuer.example',
    keyringService: 'test',
  });
  const started = await runBackgroundHost({
    kind: 'app',
    trigger: 'app',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'cloud',
    port: await freePort(),
    bundlePath: null,
  });
  host = started;
  if (typeof started === 'string') throw new Error(`the host did not start (${started})`);
  return started;
}

const registry = () => join(hostHome.paths.dataDir, 'folder-bindings.json');

const deletedBrains = () => JSON.parse(readFileSync(registry(), 'utf8')).deletedBrains;

test('a brain deleted in an app window is recorded as deleted by the background process', async () => {
  cloud.answerApi((_call, reply) =>
    reply.send(200, JSON.stringify({ brainId: BRAIN_ID }), { 'content-type': 'application/json' }),
  );
  await startHost();
  app = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  page = await openPageSession(
    LocalEndpointReplySchema.parse(await app.request(LOCAL_ENDPOINT_REQUEST, {})),
  );
  const answer = await page.request({ method: 'DELETE', path: `/v1/brains/${BRAIN_ID}` });
  expect(answer.status).toBe(200);
  expect(deletedBrains()).toEqual([`${cloud.origin}/brains/${BRAIN_ID}`]);
}, 40_000);

test('a brain an agent deletes through the gateway is recorded as deleted by the background process', async () => {
  const { url } = await startHost();
  const token = readFileSync(hostHome.paths.tokenPath, 'utf8').trim();
  const agent = await connectFetchMcpClient(`${url}/mcp`, (input, init) =>
    fetch(input, {
      ...init,
      headers: {
        'openknowledge-connection-type': 'cli',
        ...init?.headers,
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
    }),
  );
  onTestFinished(() => agent.close());
  const deleted = await agent.callTool({
    name: 'brains',
    arguments: { brain: 'acme/notes', op: { kind: 'delete' } },
  });
  expect(deleted.structuredContent).toEqual({ brainId: BRAIN_ID, folder: null });
  expect(deletedBrains()).toEqual([`${cloud.origin}/brains/${BRAIN_ID}`]);
}, 40_000);
