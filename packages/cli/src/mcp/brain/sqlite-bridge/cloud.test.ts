import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { CloudAuthError } from '@inkeep/openknowledge-core/cloud-auth';
import { serveCloudTokens, writeFederatedMcpPointer } from '@inkeep/openknowledge-core/server';
import {
  type FederatedBrain,
  type FederatedServeOptions,
  type ForwardedToolCall,
  loadFederatedMcpFetch,
} from '@inkeep/openknowledge-server/brain-mcp';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  createLocalFolderBrain,
  startFolderBrainHost,
} from '../../../background-host/testing/local-folder-brain.test-helper.ts';
import { ossInstall } from '../../../brain/oss-install.test-helper.ts';
import { writeSyncedFolderRegistry } from '../../../brain/synced-folder-registry.test-helper.ts';
import { catalogAccount } from '../../../brain/token-subject.ts';
import {
  cliCloudPointerPath,
  cliCloudStateDirectory,
  readCliCloudPointer,
} from '../../../commands/pointer.ts';
import { writeBrainIndex } from '../../../integrations/discovery-skill-index.ts';
import { cloudTestToken } from '../cloud-token.test-helper.ts';
import { createFederatedLocalBrains } from '../federated-brains.ts';
import { createSqliteBrains } from './brains.ts';
import { type CloudBrainsOptions, createCloudBrains } from './cloud.ts';

const tokenOverride = vi.hoisted(() => ({ kind: undefined as string | undefined }));
vi.mock('@inkeep/openknowledge-core/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-core/server')>();
  return {
    ...actual,
    requestCloudTokenResult: (...args: Parameters<typeof actual.requestCloudTokenResult>) =>
      tokenOverride.kind === undefined
        ? actual.requestCloudTokenResult(...args)
        : Promise.resolve({ kind: tokenOverride.kind }),
  };
});

const cliStore = vi.hoisted(() => ({
  token: undefined as string | undefined,
  error: undefined as Error | undefined,
}));
vi.mock('../../../commands/cli-auth.ts', () => ({
  createCliCloudAuth: () => ({
    token: async () => {
      if (cliStore.error !== undefined) throw cliStore.error;
      return cliStore.token === undefined
        ? undefined
        : { token: cliStore.token, expiresAt: Date.now() + 600_000 };
    },
  }),
}));

const RESOURCE = 'https://cloud.example.com/mcp';
const IMPORTED = {
  skill: {
    name: 'normal',
    description: null,
    path: '.agents/skills/normal/SKILL.md',
    hosts: ['agents'],
    symlinkedHosts: [],
    forks: [],
    filePaths: [],
    size: null,
    unservableReason: null,
    managed: true,
    origin: null,
    modified: false,
    revertable: false,
    plugin: null,
  },
  outcome: 'created',
  warnings: [],
};
const cleanups: (() => Promise<void>)[] = [];

type ExactCloudBrain = FederatedBrain & {
  readonly status?: 'pending' | 'failed';
  readonly legacyId?: true;
};

function brainNotFound(): Response {
  const notFound = publicApiErrorEnvelope('NOT_FOUND', 'Brain not found');
  return new Response(notFound.body, notFound);
}

afterEach(async () => {
  cliStore.token = undefined;
  cliStore.error = undefined;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function frontDoor(
  cloudBrains: () => Promise<FederatedBrain[]> = async () => [
    { id: 'cloud-wine', scope: 'acme', name: 'wine' },
  ],
  exactCloudBrains: readonly ExactCloudBrain[] = [],
) {
  const served: { project: FederatedBrain; call: ForwardedToolCall }[] = [];
  const authorizations: (string | null)[] = [];
  const execHints: unknown[] = [];
  const sentArguments: unknown[] = [];
  const execPaths: string[] = [];
  const deletes: { path: string; arguments: unknown }[] = [];
  const exactReads: string[] = [];
  const lists = { count: 0 };
  let lastListed: FederatedBrain[] = [];
  const apiCalls: { method: string; path: string; body: unknown }[] = [];
  const apiConnectionTypes: (string | null)[] = [];
  const api = { status: 201 };
  const serve = await loadFederatedMcpFetch('0.0.0');
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    authorizations.push(request.headers.get('authorization'));
    const { pathname } = new URL(request.url);
    const brainId = /^\/v1\/brains\/([^/]+)$/.exec(pathname)?.[1];
    if (request.method === 'GET' && brainId !== undefined) {
      const id = decodeURIComponent(brainId);
      exactReads.push(id);
      const brain = exactCloudBrains.find((entry) => entry.id === id);
      if (brain !== undefined)
        return Response.json({
          ...(brain.legacyId === true ? { brainId: id } : { id }),
          name: brain.name,
          alias: brain.name,
          workspaceId: brain.scope,
          kind: 'cloud',
          status: brain.status ?? 'ready',
        });
      return brainNotFound();
    }
    const workspaceId = /^\/v1\/workspaces\/([^/]+)$/.exec(pathname)?.[1];
    if (request.method === 'GET' && workspaceId !== undefined)
      return Response.json({ alias: decodeURIComponent(workspaceId) });
    if (pathname !== '/mcp' && !pathname.startsWith('/mcp/brains/')) {
      apiConnectionTypes.push(request.headers.get(CONNECTION_TYPE_HEADER));
      apiCalls.push({ method: request.method, path: pathname, body: await request.json() });
      const creatingIn = /^\/v1\/workspaces\/([^/]+)\/brains$/.exec(pathname)?.[1];
      if (request.method === 'POST' && creatingIn !== undefined)
        return Response.json(
          { id: 'brn_01m94hvfs4fkmtec5b6f2kkcbr', status: 'pending', workspaceId: creatingIn },
          { status: api.status },
        );
      return Response.json(IMPORTED, { status: api.status });
    }
    const body = (await request.clone().json()) as {
      method?: string;
      params?: {
        name?: string;
        arguments?: { op?: { kind?: string } };
        _meta?: Record<string, unknown>;
      };
    };
    if (body.method === 'tools/call' && body.params?.name === 'exec') {
      execPaths.push(pathname);
      execHints.push(body.params._meta?.['ai.openknowledge/skillsHint']);
      sentArguments.push(body.params.arguments);
    }
    const kind = body.params?.arguments?.op?.kind;
    if (body.method === 'tools/call' && body.params?.name === 'brains' && kind === 'delete')
      deletes.push({ path: pathname, arguments: body.params.arguments });
    if (
      body.method === 'tools/call' &&
      body.params?.name === 'brains' &&
      (kind === undefined || kind === 'list')
    )
      lists.count += 1;
    return serve(request, body, {
      list: async () => {
        lastListed = await cloudBrains();
        return lastListed;
      },
      findById: async (id) => {
        const project = [...exactCloudBrains, ...lastListed].find((entry) => entry.id === id);
        return project && { ok: true, project };
      },
      callApi: async ({ path, input }) => {
        if (path.join('.') === 'brains.delete') {
          const brain = lastListed.find((entry) =>
            isDeepStrictEqual(input.params, { brainId: entry.id }),
          );
          if (!brain) throw new Error('Expected the selected brain ID for deletion');
          return { brainId: brain.id };
        }
        const brain = exactCloudBrains.find((entry) => entry.id === input.brainId);
        if (brain === undefined) throw new Error('Expected a known exact brain ID');
        return { id: brain.id, status: brain.status ?? 'ready' };
      },
      call: async (brain, call) => {
        served.push({ project: brain, call });
        const error = { code: 'served', message: `served ${brain.id}` };
        return {
          content: [{ type: 'text', text: JSON.stringify({ error }) }],
          structuredContent: { error },
          isError: true,
        };
      },
    });
  }) as typeof fetch;
  return {
    fetchStub,
    served,
    authorizations,
    execHints,
    sentArguments,
    execPaths,
    deletes,
    exactReads,
    lists,
    apiCalls,
    apiConnectionTypes,
    api,
  };
}

async function bridge(
  token: string | undefined,
  options: {
    readonly cloud?: () => Promise<FederatedBrain[]>;
    readonly exactCloudBrains?: readonly ExactCloudBrain[];
    readonly readToken?: () => Promise<string | undefined>;
    readonly inSyncedFolder?: boolean;
    readonly syncedFolder?: CloudBrainsOptions['syncedFolder'];
    readonly pinned?: string;
    readonly pinnedId?: string;
    readonly serve?: FederatedServeOptions;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'ok-cloud-bridge-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await createLocalFolderBrain('notes', { stateRoot: root });
  writeFederatedMcpPointer(root, {
    resource: RESOURCE,
    issuer: 'https://cloud.example.com/auth',
    keyringService: 'openknowledge-cloud-host',
  });
  const door = await frontDoor(options.cloud, options.exactCloudBrains);
  const synced = join(root, 'synced');
  await mkdir(join(synced, 'notes'), { recursive: true });
  writeSyncedFolderRegistry(root, [
    { folder: synced, projectUrl: 'https://cloud.example.com/projects/cloud-wine' },
  ]);
  const cloud = createCloudBrains({
    home: root,
    fetch: door.fetchStub,
    ...(options.syncedFolder && { syncedFolder: options.syncedFolder }),
    readToken:
      options.readToken ?? (async () => (token === undefined ? undefined : cloudTestToken(token))),
    openSignIn: async () => false,
  });
  const brains = createSqliteBrains({
    startupCwd: options.inSyncedFolder === true ? join(synced, 'notes') : root,
    ...(options.pinned !== undefined ? { pinned: options.pinned } : {}),
    ...(options.pinnedId !== undefined ? { pinnedId: options.pinnedId } : {}),
    brainsRoot: join(root, 'projects'),
    cloud,
  });
  cleanups.push(() => brains.close());
  const serve = await loadFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient(
    'https://bridge.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return serve(request, await request.clone().json(), brains, options.serve);
    },
    { era: 'modern' },
  );
  cleanups.push(() => client.close());
  return { client, door, cloud };
}

test('OSS lists and calls a Cloud brain through the signed-in bridge', async () => {
  ossInstall(new URL(RESOURCE).origin);
  const brainId = 'brn_01m9vht5hheccsq2g7kt50t2eb';
  const { client, door } = await bridge('owner', {
    cloud: async () => [{ id: brainId, scope: 'acme', name: 'wine' }],
  });
  const listed = await client.callTool({ name: 'brains', arguments: {} });
  expect(listed.structuredContent).toMatchObject({
    brains: expect.arrayContaining([
      expect.objectContaining({ id: brainId, qualifiedName: 'acme/wine' }),
    ]),
  });
  const result = await client.callTool({
    name: 'brains',
    arguments: { brain: 'wine', op: { kind: 'delete', expectedWorkspaceId: 'our-workspace' } },
  });
  expect(result.structuredContent).toMatchObject({ brainId });
  expect(door.deletes).toEqual([
    {
      path: '/mcp',
      arguments: { brain: brainId, op: { kind: 'delete', expectedWorkspaceId: 'our-workspace' } },
    },
  ]);
});

test('one bridge lists local SQLite and cloud brains together', async () => {
  const { client, door } = await bridge('front-door-token');
  const listed = await client.callTool({ name: 'brains', arguments: {} });
  expect(listed.structuredContent).toEqual({
    brains: [
      { id: 'cloud-wine', name: 'wine', displayName: 'wine', qualifiedName: 'acme/wine' },
      {
        id: expect.any(String),
        name: 'notes',
        displayName: 'notes',
        qualifiedName: 'this-device/notes',
      },
    ],
  });
  expect(
    door.authorizations.every((value) => value === `Bearer ${cloudTestToken('front-door-token')}`),
  ).toBe(true);
}, 60_000);

test('a cloud brain is forwarded to the front door under its stable ID', async () => {
  const { client, door } = await bridge('front-door-token');
  const result = await client.callTool({
    name: 'exec',
    arguments: { command: 'ls', brain: 'wine' },
  });
  expect(JSON.stringify(result)).toContain('served cloud-wine');
  expect(door.sentArguments).toEqual([{ command: 'ls', brain: 'cloud-wine' }]);
  expect(door.execPaths).toEqual(['/mcp/brains/cloud-wine']);
  expect(door.served[0]?.project.id).toBe('cloud-wine');
}, 60_000);

test('deleting through the gateway stops the selected account’s sync and sends its brain ID to the account Cloud MCP', async () => {
  const brainId = 'brn_01m9vht5hheccsq2g7kt50t2eb';
  const stopped: string[][] = [];
  const { client, door, cloud } = await bridge('owner', {
    cloud: async () => [
      { id: brainId, scope: 'acme', name: 'wine' },
      { id: 'cloud-other', scope: 'acme', name: 'other' },
    ],
    syncedFolder: (url, account) => ({
      path: '/notes',
      withSyncOff: async (run) => {
        stopped.push([url, account]);
        return run();
      },
      probe: async () => 'present',
      moveToTrash: null,
    }),
  });
  const deleted = await client.callTool({
    name: 'brains',
    arguments: { brain: 'wine', op: { kind: 'delete', expectedWorkspaceId: 'our-workspace' } },
  });
  expect(deleted.structuredContent).toEqual({
    brainId,
    folder: { path: '/notes', outcome: 'kept' },
  });
  expect(stopped).toEqual([[`https://cloud.example.com/brains/${brainId}`, 'owner']]);
  expect(cloud.committed().map((item) => item.projectId)).toEqual(['cloud-other']);
  expect(door.deletes).toEqual([
    {
      path: '/mcp',
      arguments: { brain: brainId, op: { kind: 'delete', expectedWorkspaceId: 'our-workspace' } },
    },
  ]);
  expect(door.served).toEqual([]);
}, 60_000);

test('a signed-in device creates a Cloud brain through the account Cloud API', async () => {
  const { client, door } = await bridge('owner');
  const op = {
    kind: 'create',
    workspaceId: 'wsp_01jcx3r7m8e9fq2v5w6yz0abcd',
    name: 'fresh-notes',
    alias: 'fresh-notes',
    audience: 'restricted',
    idempotencyKey: 'key-0001',
  };
  const created = await client.callTool({ name: 'brains', arguments: { op } });
  expect(created.isError, JSON.stringify(created)).toBeFalsy();
  expect(created.structuredContent).toMatchObject({
    id: 'brn_01m94hvfs4fkmtec5b6f2kkcbr',
    status: 'pending',
    workspaceId: 'wsp_01jcx3r7m8e9fq2v5w6yz0abcd',
  });
  expect(door.apiCalls).toEqual([
    {
      method: 'POST',
      path: '/v1/workspaces/wsp_01jcx3r7m8e9fq2v5w6yz0abcd/brains',
      body: {
        name: 'fresh-notes',
        alias: 'fresh-notes',
        audience: 'restricted',
        idempotencyKey: 'key-0001',
      },
    },
  ]);
  expect(door.authorizations.at(-1)).toBe(`Bearer ${cloudTestToken('owner')}`);
  expect(door.served).toEqual([]);
}, 60_000);

test('a skill import into a cloud brain goes to the Cloud API, not through the Cloud MCP', async () => {
  const { client, door } = await bridge('front-door-token');
  const imported = await client.callTool({
    name: 'skills',
    arguments: {
      brain: 'wine',
      op: { kind: 'import', source: 'acme/normal' },
    },
  });
  expect(imported.isError, JSON.stringify(imported)).toBeFalsy();
  expect(imported.structuredContent).toEqual(IMPORTED);
  expect(door.apiCalls).toEqual([
    {
      method: 'POST',
      path: '/brains/cloud-wine/v1/brains/cloud-wine/skills/import',
      body: { source: 'acme/normal' },
    },
  ]);
  expect(door.authorizations.at(-1)).toBe(`Bearer ${cloudTestToken('front-door-token')}`);
  expect(door.served).toEqual([]);
}, 60_000);

test('a skill import relayed for a caller that sent no connection type reaches the Cloud API without one', async () => {
  const { client, door } = await bridge('front-door-token', {
    serve: { identity: { agentName: 'claude-code' } },
  });
  const imported = await client.callTool({
    name: 'skills',
    arguments: {
      brain: 'wine',
      op: { kind: 'import', source: 'acme/normal' },
    },
  });
  expect(imported.isError, JSON.stringify(imported)).toBeFalsy();
  expect(door.apiConnectionTypes).toEqual([null]);
}, 60_000);

test('a Cloud API that refuses the sign-in on a skill import asks for a new sign-in and stops reusing the brain list', async () => {
  const { client, door } = await bridge('front-door-token');
  await client.callTool({ name: 'brains', arguments: {} });
  const listed = door.lists.count;
  door.api.status = 401;
  const imported = await client.callTool({
    name: 'skills',
    arguments: {
      brain: 'wine',
      op: { kind: 'import', source: 'acme/normal' },
    },
  });
  expect(imported.structuredContent).toEqual({
    error: {
      code: 'cloud-sign-in-refused',
      message:
        "OpenKnowledge Cloud refused this computer's sign-in (HTTP 401), so nothing ran. Signing in again in OpenKnowledge renews it.",
      retryable: true,
    },
  });
  await client.callTool({ name: 'exec', arguments: { command: 'ls', brain: 'wine' } });
  expect(door.lists.count).toBe(listed + 1);
}, 60_000);

const wineAndCheese = async () => [
  { id: 'cloud-wine', scope: 'acme', name: 'wine' },
  { id: 'cloud-cheese', scope: 'acme', name: 'cheese' },
];

test('the bridge reads an unlisted brain ID and forwards it instead of its alias', async () => {
  const { client, door } = await bridge('front-door-token', {
    cloud: async () => [
      { id: 'different-brain', scope: 'acme', name: 'wine' },
      { id: 'new-alias-owner', scope: 'acme', name: 'exact' },
    ],
    exactCloudBrains: [{ id: 'wine', scope: 'acme', name: 'exact', legacyId: true }],
  });

  await client.callTool({ name: 'exec', arguments: { command: 'ls', brain: 'wine' } });

  expect(door.served.map(({ project }) => project.id)).toEqual(['wine']);
  expect(door.exactReads).toEqual(['wine']);
  expect(door.sentArguments).toEqual([{ command: 'ls', brain: 'wine' }]);
  expect(door.lists.count).toBe(0);
});

test('the bridge ignores a stale exact ID after the Cloud API confirms it is missing', async () => {
  const { client, door } = await bridge('front-door-token', {
    cloud: async () => [
      { id: 'wine', scope: 'acme', name: 'former' },
      { id: 'cloud-wine', scope: 'acme', name: 'wine' },
    ],
  });

  await client.callTool({ name: 'exec', arguments: { command: 'ls', brain: 'wine' } });

  expect(door.exactReads).toEqual(['wine']);
  expect(door.served.map(({ project }) => project.id)).toEqual(['cloud-wine']);
});

test('the bridge refuses a Cloud alias when the broker could not issue the exact lookup credential', async () => {
  let failNext = false;
  const { client, door } = await bridge(undefined, {
    readToken: async () => {
      if (!failNext) return cloudTestToken('user');
      failNext = false;
      throw new Error('The account broker was unavailable');
    },
  });
  await client.callTool({ name: 'brains', arguments: {} });
  failNext = true;

  const result = await client.callTool({
    name: 'exec',
    arguments: { command: 'ls', brain: 'wine' },
  });

  expect(result.structuredContent).toMatchObject({ error: { code: 'cloud-unavailable' } });
  expect(door.served).toEqual([]);
  expect(door.exactReads).toEqual([]);
});

test('a saved Cloud ID blocks a matching local alias while the app is closed', async () => {
  const home = await pointedHome('ok-cloud-saved-exact-');
  const product = DESKTOP_PRODUCTS.stable;
  const brainId = 'cloud-wine';
  const issuer = 'https://cloud.example.com/auth';
  writeBrainIndex(
    home,
    {
      kind: 'complete',
      account: catalogAccount({ issuer, resource: RESOURCE }, 'user'),
      projects: [{ id: brainId, name: 'wine', qualifiedName: 'acme/wine' }],
    },
    product,
  );
  const root = join(home, product.userHomeDirName);
  await createLocalFolderBrain(brainId, { stateRoot: root });
  await createLocalFolderBrain('wine', { stateRoot: root });
  await createLocalFolderBrain('unverified', { stateRoot: root });
  const folder = join(home, 'synced');
  await mkdir(folder);
  writeSyncedFolderRegistry(root, [
    { folder, projectUrl: `https://cloud.example.com/brains/${brainId}` },
  ]);
  const door = await frontDoor();
  let appRunning = false;
  const cloud = createCloudBrains({
    home,
    product,
    readToken: async () => {
      if (appRunning) return cloudTestToken('user');
      throw Object.assign(new Error('The account broker is not running'), {
        code: 'app-not-running',
      });
    },
    fetch: door.fetchStub,
  });
  const brains = createSqliteBrains({ startupCwd: home, brainsRoot: join(root, 'brains'), cloud });
  cleanups.push(() => brains.close());

  const appClosed = {
    ok: false,
    error: {
      code: 'cloud-unavailable',
      message: expect.stringContaining('Open the app'),
      retryable: true,
    },
  };
  for (const selector of [brainId, 'acme/wine', 'unverified'])
    expect(await brains.resolve?.(selector)).toMatchObject(appClosed);
  expect(await brains.resolve?.('this-device/wine')).toMatchObject({
    ok: true,
    project: { scope: 'this-device', name: 'wine' },
  });
  expect(cloud.committed()).toMatchObject([{ projectId: brainId, name: 'wine' }]);
  expect(cloud.complete()).toBe(false);
  expect(cloud.bound(brainId)).toBeUndefined();

  const sharedName = createSqliteBrains({
    startupCwd: home,
    brainsRoot: join(root, 'brains'),
    pinned: 'wine',
    cloud,
  });
  const synced = createSqliteBrains({
    startupCwd: folder,
    brainsRoot: join(root, 'brains'),
    cloud,
  });
  cleanups.push(
    () => sharedName.close(),
    () => synced.close(),
  );
  expect(await sharedName.resolve?.(undefined)).toMatchObject({
    ok: false,
    error: { code: 'ambiguous-brain' },
  });
  expect(await synced.resolve?.(undefined)).toMatchObject(appClosed);

  const pinned = createSqliteBrains({
    startupCwd: home,
    brainsRoot: join(root, 'brains'),
    pinnedId: brainId,
    cloud,
  });
  cleanups.push(() => pinned.close());
  appRunning = true;
  expect(await pinned.current?.()).toMatchObject({ projectId: brainId });
  expect(door.lists.count).toBe(1);
});

test('confirmed sign-out supersedes an already pending brain list', async () => {
  const home = await pointedHome('ok-cloud-signed-out-probe-');
  const door = await frontDoor();
  const requestStarted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  onTestFinished(() => release.resolve());
  let token: string | undefined = cloudTestToken('user');
  const cloud = createCloudBrains({
    home,
    readToken: async () => token,
    fetch: async (input, init) => {
      requestStarted.resolve();
      await release.promise;
      return door.fetchStub(input, init);
    },
  });
  const listing = cloud.list();
  await requestStarted.promise;
  token = undefined;
  expect(await cloud.findById?.('cloud-wine')).toBe('signed-out');
  release.resolve();

  expect(await listing).toEqual([]);
  expect(cloud.settled()).toMatchObject({ reach: 'signed-out' });
  expect(cloud.bound('cloud-wine')).toBeUndefined();
});

test.each([
  [{ pinnedId: 'cloud-wine' }, 'cloud-incompatible', 'client-outdated', false],
  [{ pinned: 'acme/wine' }, 'cloud-incompatible', 'client-outdated', false],
  [{ pinned: 'acme/wine' }, 'unknown', 'cloud-unavailable', true],
  [
    { inSyncedFolder: true },
    'cloud-token-permission-denied',
    'cloud-token-permission-denied',
    false,
  ],
  [{ inSyncedFolder: true }, 'unknown', 'cloud-unavailable', true],
] as const)(
  'an omitted selector with default %j returns the Cloud refusal for %s',
  async (selection, cause, code, retryable) => {
    const { client, door } = await bridge(undefined, {
      ...selection,
      readToken: async () => {
        throw Object.assign(new Error('The Cloud credential could not be read.'), { code: cause });
      },
    });

    const result = await client.callTool({ name: 'exec', arguments: { command: 'ls' } });

    expect(result.structuredContent).toMatchObject({ error: { code, retryable } });
    expect(door.served).toEqual([]);
  },
);

test('the first exact lookup can observe the same account before a pending list', async () => {
  const door = await frontDoor(undefined, [{ id: 'cloud-wine', scope: 'acme', name: 'wine' }]);
  const listCredential = Promise.withResolvers<string>();
  onTestFinished(() => listCredential.resolve(cloudTestToken('user')));
  let reads = 0;
  const cloud = createCloudBrains({
    home: await pointedHome('ok-cloud-first-lookup-'),
    fetch: door.fetchStub,
    readToken: () => {
      reads++;
      return reads === 1 ? listCredential.promise : Promise.resolve(cloudTestToken('user'));
    },
  });

  const listing = cloud.list();
  expect(await cloud.findById?.('cloud-wine')).toMatchObject({
    ok: true,
    project: { projectId: 'cloud-wine' },
  });
  listCredential.resolve(cloudTestToken('user'));

  expect(await listing).toEqual([wine]);
  expect(cloud.bound('cloud-wine')).toEqual(wine);
});

test.each([
  ['list', 'app-not-running', []],
  ['list', 'broker-timeout', []],
  ['lookup', 'app-not-running', 'app-away'],
] as const)(
  'a pending %s credential failure (%s) cannot publish over a newer successful lookup',
  async (operation, code, result) => {
    const door = await frontDoor(undefined, [{ id: 'cloud-wine', scope: 'acme', name: 'wine' }]);
    const olderCredential = Promise.withResolvers<string>();
    const token = cloudTestToken('user');
    onTestFinished(() => olderCredential.resolve(token));
    let reads = 0;
    const cloud = createCloudBrains({
      home: await pointedHome('ok-cloud-late-failure-'),
      fetch: door.fetchStub,
      readToken: () => (++reads === 1 ? olderCredential.promise : Promise.resolve(token)),
    });

    const pending = operation === 'list' ? cloud.list() : cloud.findById?.('cloud-wine');
    expect(await cloud.findById?.('cloud-wine')).toMatchObject({
      ok: true,
      project: { projectId: 'cloud-wine' },
    });
    olderCredential.reject(Object.assign(new Error('The credential read failed.'), { code }));

    expect(await pending).toEqual(result);
    expect(cloud.settled()).toBeUndefined();
    expect(cloud.notice()).toBeUndefined();
    expect(door.lists.count).toBe(0);
    expect(door.exactReads).toEqual(['cloud-wine']);
  },
);

test('a lookup after the broker recovers clears the closed-app notice without relisting', async () => {
  const door = await frontDoor(undefined, [{ id: 'cloud-wine', scope: 'acme', name: 'wine' }]);
  let appRunning = false;
  const cloud = createCloudBrains({
    home: await pointedHome('ok-cloud-app-recovers-'),
    fetch: door.fetchStub,
    readToken: async () => {
      if (appRunning) return cloudTestToken('user');
      throw Object.assign(new Error('The account broker is not running'), {
        code: 'app-not-running',
      });
    },
  });
  expect(await cloud.findById?.('cloud-wine')).toBe('app-away');
  expect(cloud.notice()).toContain('Open the app and retry');
  appRunning = true;

  expect(await cloud.findById?.('cloud-wine')).toMatchObject({
    ok: true,
    project: { projectId: 'cloud-wine' },
  });
  expect(cloud.notice()).toBeUndefined();
  expect(cloud.settled()).toBeUndefined();
  expect(door.lists.count).toBe(0);
});

test.each([
  ['refused at connect reports nothing ran', 'ECONNREFUSED', 'cloud-offline'],
  ['cut off after sending does not claim nothing ran', 'ECONNRESET', undefined],
] as const)('a device Cloud brain create %s', async (_, code, expected) => {
  const door = await frontDoor();
  const cloud = createCloudBrains({
    home: await pointedHome('ok-cloud-create-transport-'),
    product: DESKTOP_PRODUCTS.stable,
    readToken: async () => cloudTestToken('user'),
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname.startsWith('/v1/workspaces/'))
        throw new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
      return door.fetchStub(input, init);
    },
  });
  const answer = await cloud.callAccount?.({
    tool: 'brains',
    arguments: {
      op: { kind: 'create', workspaceId: 'wsp_01jcx3r7m8e9fq2v5w6yz0abcd', name: 'n', alias: 'n' },
    },
    readOnly: false,
    signal: new AbortController().signal,
  });
  const error = (answer?.structuredContent as { error?: { code?: string } } | undefined)?.error;
  if (expected === undefined) {
    expect(answer?.isError, JSON.stringify(answer)).toBe(true);
    expect(error?.code).not.toBe('cloud-offline');
  } else expect(error).toMatchObject({ code: expected, retryable: true });
});

test('a Cloud API that refuses the sign-in on a device Cloud brain create asks for a new sign-in', async () => {
  const { client, door } = await bridge('front-door-token');
  door.api.status = 401;
  const created = await client.callTool({
    name: 'brains',
    arguments: {
      op: { kind: 'create', workspaceId: 'wsp_01jcx3r7m8e9fq2v5w6yz0abcd', name: 'n', alias: 'n' },
    },
  });
  expect(created.structuredContent).toMatchObject({
    error: { code: 'cloud-sign-in-refused', retryable: true },
  });
}, 60_000);

test('a Cloud brain create whose sign-in was read for the previous account sends nothing', async () => {
  const home = await pointedHome('ok-cloud-late-create-');
  const door = await frontDoor();
  const oldCredential = Promise.withResolvers<string | undefined>();
  const listingStarted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const oldCredentialAsked = Promise.withResolvers<void>();
  onTestFinished(() => release.resolve());
  let first = true;
  const cloud = createCloudBrains({
    home,
    product: DESKTOP_PRODUCTS.stable,
    readToken: async () => {
      if (!first) return cloudTestToken('user');
      first = false;
      oldCredentialAsked.resolve();
      return oldCredential.promise;
    },
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === '/mcp') {
        listingStarted.resolve();
        await release.promise;
      }
      return door.fetchStub(input, init);
    },
  });
  const created = cloud.callAccount?.({
    tool: 'brains',
    arguments: {
      op: { kind: 'create', workspaceId: 'wsp_01jcx3r7m8e9fq2v5w6yz0abcd', name: 'n', alias: 'n' },
    },
    readOnly: false,
    signal: new AbortController().signal,
  });
  await oldCredentialAsked.promise;
  const listing = cloud.list();
  await listingStarted.promise;
  oldCredential.resolve(cloudTestToken('old-user'));
  expect((await created)?.structuredContent).toMatchObject({
    error: { code: 'cloud-unavailable', retryable: true },
  });
  expect(door.apiCalls).toEqual([]);
  release.resolve();
  expect(await listing).toEqual([wine]);
});

test.each([
  ['signed out', undefined],
  ['for the previous account', cloudTestToken('old-user')],
] as const)(
  'a delayed lookup %s cannot displace a newer authenticated list',
  async (_, oldToken) => {
    const home = await pointedHome('ok-cloud-late-signout-');
    const door = await frontDoor();
    const oldCredential = Promise.withResolvers<string | undefined>();
    const listingStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    onTestFinished(() => release.resolve());
    let first = true;
    let appRunning = true;
    const cloud = createCloudBrains({
      home,
      product: DESKTOP_PRODUCTS.stable,
      readToken: async () => {
        if (!appRunning)
          throw Object.assign(new Error('The account broker is not running'), {
            code: 'app-not-running',
          });
        if (!first) return cloudTestToken('user');
        first = false;
        return oldCredential.promise;
      },
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname === '/mcp') {
          listingStarted.resolve();
          await release.promise;
        }
        return door.fetchStub(input, init);
      },
    });
    const older = cloud.findById?.('cloud-wine');
    const listing = cloud.list();
    await listingStarted.promise;
    oldCredential.resolve(oldToken);
    expect(await older).toMatchObject({ ok: false, error: { code: 'cloud-unavailable' } });
    expect(door.exactReads).toEqual([]);
    release.resolve();

    expect(await listing).toEqual([wine]);
    expect(cloud.bound('cloud-wine')).toEqual(wine);
    writeBrainIndex(
      home,
      {
        kind: 'complete',
        account: catalogAccount(
          { resource: RESOURCE, issuer: 'https://cloud.example.com/auth' },
          'user',
        ),
        projects: [{ id: 'saved-only', name: 'saved', qualifiedName: 'acme/saved' }],
      },
      DESKTOP_PRODUCTS.stable,
    );
    appRunning = false;
    expect(await cloud.findById?.('saved-only')).toBe('app-away');
    expect(cloud.committed()).toMatchObject([{ projectId: 'saved-only' }]);
  },
);

test('a newer exact lookup retires both the old account and its pending list', async () => {
  const home = await pointedHome('ok-cloud-account-probe-');
  const door = await frontDoor(undefined, [{ id: 'other-id', scope: 'acme', name: 'other' }]);
  const listingStarted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  onTestFinished(() => release.resolve());
  const published = vi.fn();
  let token = cloudTestToken('old-user');
  let holdList = false;
  const cloud = createCloudBrains({
    home,
    onListed: published,
    readToken: async () => token,
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (holdList && url.pathname === '/mcp') {
        listingStarted.resolve();
        await release.promise;
      }
      return door.fetchStub(input, init);
    },
  });
  expect(await cloud.list()).toEqual([wine]);
  holdList = true;
  const listing = cloud.list({ fresh: true });
  await listingStarted.promise;
  token = cloudTestToken('new-user');
  expect(await cloud.findById?.('other-id')).toMatchObject({
    ok: true,
    project: { projectId: 'other-id' },
  });
  expect(cloud.bound('cloud-wine')).toBeUndefined();
  release.resolve();

  expect(await listing).toEqual([]);
  expect(cloud.bound('cloud-wine')).toBeUndefined();
  expect(published).toHaveBeenCalledTimes(1);
});

test('the exact lookup preserves the Cloud status and support reference', async () => {
  const requestId = '6320aaa8-6a03-4fb3-bd3d-20aa4d3832a0';
  const refusal = publicApiErrorEnvelope('INTERNAL_SERVER_ERROR', 'Lookup failed', {
    headers: { 'x-request-id': requestId },
  });
  const cloud = createCloudBrains({
    home: await pointedHome('ok-cloud-exact-refused-'),
    readToken: async () => cloudTestToken('user'),
    fetch: async () => new Response(refusal.body, refusal),
  });

  expect(await cloud.findById?.('cloud-wine')).toMatchObject({
    ok: false,
    error: { code: 'internal', status: 500, reference: requestId },
  });
});

test.each(['pending', 'failed'] as const)(
  'brains get through the bridge can read a %s brain by ID',
  async (status) => {
    const id = 'creation-in-progress';
    const { client, door } = await bridge('front-door-token', {
      cloud: async () => [],
      exactCloudBrains: [{ id, status, scope: 'acme', name: 'new-brain' }],
    });

    const result = await client.callTool({
      name: 'brains',
      arguments: { brain: id, op: { kind: 'get' } },
    });

    expect(result.structuredContent).toMatchObject({ id, status });
    expect(door.exactReads).toEqual([id]);
    expect(door.lists.count).toBe(0);
  },
);

test('a bridge started in a synced folder asks cloud to omit the hint for that brain only', async () => {
  const { client, door } = await bridge('front-door-token', {
    cloud: wineAndCheese,
    inSyncedFolder: true,
  });
  for (const brain of [undefined, 'wine', 'cheese'])
    await client.callTool({
      name: 'exec',
      arguments: { command: 'ls', ...(brain === undefined ? {} : { brain }) },
    });
  expect(door.served.map((entry) => entry.project.id)).toEqual([
    'cloud-wine',
    'cloud-wine',
    'cloud-cheese',
  ]);
  expect(door.execHints).toEqual([
    { kind: 'omit', reason: 'folder-bound' },
    { kind: 'omit', reason: 'folder-bound' },
    { kind: 'attach' },
  ]);
}, 60_000);

test('a bridge pinned elsewhere keeps the hint for the synced folder it started in', async () => {
  const { client, door } = await bridge('front-door-token', {
    cloud: wineAndCheese,
    inSyncedFolder: true,
    pinned: 'cheese',
  });
  for (const brain of [undefined, 'wine'])
    await client.callTool({
      name: 'exec',
      arguments: { command: 'ls', ...(brain === undefined ? {} : { brain }) },
    });
  expect(door.served.map((entry) => entry.project.id)).toEqual(['cloud-cheese', 'cloud-wine']);
  expect(door.execHints).toEqual([{ kind: 'attach' }, { kind: 'attach' }]);
}, 60_000);

test('a bare --brain pin decides the skills hint without listing cloud brains again', async () => {
  const run = async (serve: FederatedServeOptions) => {
    const { client, door } = await bridge('front-door-token', {
      cloud: wineAndCheese,
      pinned: 'wine',
      serve,
    });
    for (const brain of [undefined, 'wine', 'cheese', undefined])
      await client.callTool({
        name: 'exec',
        arguments: { command: 'ls', ...(brain === undefined ? {} : { brain }) },
      });
    expect(door.served.map((entry) => entry.project.id)).toEqual([
      'cloud-wine',
      'cloud-wine',
      'cloud-cheese',
      'cloud-wine',
    ]);
    return door;
  };
  const hinted = await run({});
  const unhinted = await run({ skillsHints: false });
  expect(hinted.execHints).toEqual([
    { kind: 'attach' },
    { kind: 'attach' },
    { kind: 'attach' },
    { kind: 'attach' },
  ]);
  expect(unhinted.lists.count).toBeGreaterThan(0);
  expect(hinted.lists.count).toBe(unhinted.lists.count);
}, 60_000);

test('a bridge with hints off asks cloud to omit every hint', async () => {
  const { client, door } = await bridge('front-door-token', {
    cloud: wineAndCheese,
    serve: { skillsHints: false },
  });
  await client.callTool({ name: 'exec', arguments: { command: 'ls', brain: 'cheese' } });
  expect(door.served.map((entry) => entry.project.id)).toEqual(['cloud-cheese']);
  expect(door.execHints).toEqual([{ kind: 'omit', reason: 'in-app' }]);
}, 60_000);

test('without a front-door login, only local brains are listed', async () => {
  const { client, door } = await bridge(undefined);
  const listed = await client.callTool({ name: 'brains', arguments: {} });
  expect(listed.structuredContent).toEqual({
    brains: [
      {
        id: expect.any(String),
        name: 'notes',
        displayName: 'notes',
        qualifiedName: 'this-device/notes',
      },
    ],
    notices: [expect.stringContaining('sign-in on this computer needs renewing')],
  });
  expect(door.authorizations).toEqual([]);
}, 60_000);

test('when a local brain cannot start, the bridge still serves cloud brains', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ok-cloud-bridge-nodriver-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await createLocalFolderBrain('notes', { stateRoot: root });
  writeFederatedMcpPointer(root, {
    resource: RESOURCE,
    issuer: 'https://cloud.example.com/auth',
    keyringService: 'openknowledge-cloud-host',
  });
  const door = await frontDoor();
  const brains = createSqliteBrains({
    startupCwd: root,
    brainsRoot: join(root, 'brains'),
    cloud: createCloudBrains({
      home: root,
      fetch: door.fetchStub,
      readToken: async () => cloudTestToken('user'),
    }),
    startFolder: async () => {
      throw new Error("Cannot find package 'better-sqlite3'");
    },
  });
  cleanups.push(() => brains.close());
  expect(await brains.list({ fresh: true })).toEqual([
    expect.objectContaining({ scope: 'this-device', name: 'notes' }),
    {
      id: 'cloud:acme/wine',
      projectId: 'cloud-wine',
      scope: 'acme',
      name: 'wine',
      displayName: 'wine',
    },
  ]);
  const [notes] = await brains.list({ fresh: false });
  if (!notes) throw new Error('Expected the local brain to be listed');
  const refused = await brains.call(notes, {
    tool: 'exec',
    arguments: { command: 'ls' },
    client: undefined,
    signal: new AbortController().signal,
  });
  expect(refused.isError).toBe(true);
  expect(JSON.stringify(refused.content)).toContain('better-sqlite3');
}, 60_000);

async function unsignedBridge(pin: { pinnedId?: string }, opens: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'ok-cloud-bridge-unsigned-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await createLocalFolderBrain('notes', { stateRoot: root });
  let signInOpens = 0;
  const brains = createSqliteBrains({
    startupCwd: root,
    brainsRoot: join(root, 'brains'),
    startFolder: async (entry) => {
      const started = await startFolderBrainHost(entry, { stateRoot: root });
      cleanups.push(() => started.close());
      return started.url;
    },
    cloud: createCloudBrains({
      home: root,
      readToken: async () => cloudTestToken('user'),
      openSignIn: async () => {
        signInOpens += 1;
        return opens;
      },
    }),
    ...pin,
  });
  cleanups.push(() => brains.close());
  return { projects: brains, signInOpens: () => signInOpens };
}

test.each([
  ['pinned to a cloud brain', { pinnedId: 'wine-id' }],
  ['not pinned to one', {}],
])(
  'without a sign-in, a bridge %s asks the Cloud app to sign in only to list brains, once per session and again on each fresh listing',
  async (_, pin) => {
    const { projects: brains, signInOpens } = await unsignedBridge(pin, true);
    await brains.current?.();
    expect(signInOpens()).toBe(0);
    await brains.list({ fresh: false });
    await brains.list({ fresh: false });
    expect(signInOpens()).toBe(1);
    await brains.list({ fresh: true });
    expect(signInOpens()).toBe(2);
    expect(brains.notices?.()).toEqual([
      expect.stringContaining('the OpenKnowledge app was asked to sign in'),
    ]);
  },
  60_000,
);

test.each([
  ['pinned to a cloud brain', { pinnedId: 'wine-id' }],
  ['not pinned to one', {}],
])(
  'when the Cloud app cannot be asked, a bridge %s still says it is not signed in',
  async (_, pin) => {
    const { projects: brains } = await unsignedBridge(pin, false);
    expect(await brains.current?.()).toBeUndefined();
    await brains.list({ fresh: true });
    expect(brains.notices?.()).toEqual([
      expect.stringContaining('not signed in to OpenKnowledge Cloud'),
    ]);
  },
  60_000,
);

test('without a sign-in, the first tool call that cannot pick a brain says why and opens nothing', async () => {
  const { projects: brains, signInOpens } = await unsignedBridge({}, true);
  const serve = await loadFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient(
    'https://bridge.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return serve(request, await request.clone().json(), brains);
    },
    { era: 'modern' },
  );
  cleanups.push(() => client.close());
  const result = await client.callTool({ name: 'exec', arguments: { command: 'ls' } });
  expect(result.structuredContent).toMatchObject({ error: { code: 'brain-required' } });
  expect(JSON.stringify(result.structuredContent)).toContain(
    'this computer is not signed in to OpenKnowledge Cloud',
  );
  expect(signInOpens()).toBe(0);
}, 60_000);

test('without a sign-in, a local brain named by its short name runs, says once that nothing is signed in, and opens nothing', async () => {
  const { projects: brains, signInOpens } = await unsignedBridge({}, true);
  const serve = await loadFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient(
    'https://bridge.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return serve(request, await request.clone().json(), brains);
    },
    { era: 'modern' },
  );
  cleanups.push(() => client.close());
  const call = (brain: string) =>
    client.callTool({ name: 'exec', arguments: { command: 'ls', brain } });
  const first = await call('notes');
  expect(first.isError, JSON.stringify(first)).not.toBe(true);
  expect(JSON.stringify(first.content)).toContain(
    'this computer is not signed in to OpenKnowledge Cloud',
  );
  const second = JSON.stringify((await call('projects/notes')).content);
  expect(second).not.toContain('OpenKnowledge Cloud');
  expect(signInOpens()).toBe(0);
}, 60_000);

test('without a sign-in, naming a brain that is neither local nor saved opens nothing and says nothing is signed in', async () => {
  const { projects: brains, signInOpens } = await unsignedBridge({}, true);
  const serve = await loadFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient(
    'https://bridge.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return serve(request, await request.clone().json(), brains);
    },
    { era: 'modern' },
  );
  cleanups.push(() => client.close());
  const run = (brain: string) =>
    client.callTool({ name: 'exec', arguments: { command: 'ls', brain } });
  expect((await run('wine')).structuredContent).toMatchObject({
    error: {
      code: 'unknown-brain',
      message: expect.stringMatching(
        /Not signed in to OpenKnowledge on this computer\. The app, or `openknowledge login` in a terminal, signs this computer in\.$/,
      ),
    },
  });
  expect((await run('acme/wine')).structuredContent).toMatchObject({
    error: { message: expect.stringContaining('not signed in to OpenKnowledge Cloud') },
  });
  expect(signInOpens()).toBe(0);
}, 60_000);

test('signed in with no cloud brains, the bridge says the account has none yet', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ok-cloud-bridge-empty-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await createLocalFolderBrain('notes', { stateRoot: root });
  writeFederatedMcpPointer(root, {
    resource: RESOURCE,
    issuer: 'https://cloud.example.com/auth',
    keyringService: 'openknowledge-cloud-host',
  });
  const door = await frontDoor(async () => []);
  const brains = createSqliteBrains({
    startupCwd: root,
    brainsRoot: join(root, 'projects'),
    cloud: createCloudBrains({
      home: root,
      fetch: door.fetchStub,
      readToken: async () => cloudTestToken('user'),
    }),
  });
  cleanups.push(() => brains.close());
  await brains.list({ fresh: true });
  expect(brains.notices?.()).toEqual([expect.stringContaining('no cloud brains yet')]);
}, 60_000);

async function signedInBridge(options: {
  cloudProjects?: () => Promise<FederatedBrain[]>;
  readToken: () => Promise<string | undefined>;
  openSignIn: () => Promise<boolean>;
}) {
  const root = await mkdtemp(join(tmpdir(), 'ok-cloud-bridge-renew-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await createLocalFolderBrain('notes', { stateRoot: root });
  writeFederatedMcpPointer(root, {
    resource: RESOURCE,
    issuer: 'https://cloud.example.com/auth',
    keyringService: 'openknowledge-cloud-host',
  });
  const door = await frontDoor(options.cloudProjects);
  const brains = createSqliteBrains({
    startupCwd: root,
    brainsRoot: join(root, 'projects'),
    cloud: createCloudBrains({
      home: root,
      fetch: door.fetchStub,
      readToken: options.readToken,
      openSignIn: options.openSignIn,
    }),
  });
  cleanups.push(() => brains.close());
  return brains;
}

test('a sign-in that needs renewing opens nothing when brains are listed and says that signing in again renews it', async () => {
  let asks = 0;
  const brains = await signedInBridge({
    readToken: async () => undefined,
    openSignIn: async () => {
      asks += 1;
      return true;
    },
  });
  expect(await brains.list({ fresh: true })).not.toContainEqual(
    expect.objectContaining({ id: 'cloud:acme/wine' }),
  );
  expect(asks).toBe(0);
  expect(brains.notices?.()).toEqual([
    'Cloud brains are not listed: the OpenKnowledge Cloud sign-in on this computer needs renewing. Signing in again in OpenKnowledge renews it.',
  ]);
}, 60_000);

test('a front-door refusal is passed on in the notice rather than hidden', async () => {
  const brains = await signedInBridge({
    cloudProjects: async () => {
      throw new Error('The control plane answered 401.');
    },
    readToken: async () => cloudTestToken('user'),
    openSignIn: async () => true,
  });
  await brains.list({ fresh: true });
  expect(brains.notices?.()).toEqual([expect.stringContaining('The control plane answered 401.')]);
}, 60_000);

test('a broker outage neither reads the keychain nor opens browser sign-in', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ok-cloud-outage-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  writeFederatedMcpPointer(root, {
    resource: RESOURCE,
    issuer: 'https://cloud.example.com/auth',
    keyringService: 'unused',
  });
  const server = await serveCloudTokens(root, async () => {
    throw new Error('issuer down');
  });
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const openSignIn = vi.fn(async () => true);
  const cloud = createCloudBrains({ home: root, openSignIn });
  expect(await cloud.list()).toEqual([]);
  expect(cloud.notice()).toContain('temporarily unavailable');
  expect(openSignIn).not.toHaveBeenCalled();
});

test('a refused mutation invalidates its exact token and is never replayed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ok-cloud-reject-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const pointer = {
    resource: RESOURCE,
    issuer: 'https://cloud.example.com/auth',
    keyringService: 'unused',
  };
  writeFederatedMcpPointer(root, pointer);
  const rejectToken = vi.fn(async () => true);
  const door = await frontDoor();
  const fetchImpl = vi.fn(door.fetchStub);
  const token = cloudTestToken('user');
  const cloud = createCloudBrains({
    home: root,
    readToken: async () => token,
    rejectToken,
    fetch: fetchImpl,
  });
  const [brain] = await cloud.list();
  if (!brain) throw new Error('Expected a listed brain');
  fetchImpl.mockClear().mockResolvedValue(new Response('', { status: 401 }));
  const result = await cloud.call(brain, { ...exec(), arguments: { command: 'mkdir folder' } });
  expect(result.structuredContent).toMatchObject({
    error: { code: 'cloud-sign-in-refused', retryable: true },
  });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(rejectToken).toHaveBeenCalledWith(pointer, token);
});

test('the running app hands the bridge its token, so the keychain is never read', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ok-cloud-bridge-app-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  writeFederatedMcpPointer(root, {
    resource: RESOURCE,
    issuer: 'https://cloud.example.com/auth',
    keyringService: 'openknowledge-cloud-host-test-absent',
  });
  const asked: string[] = [];
  const server = await serveCloudTokens(root, async (resource) => {
    asked.push(resource);
    return { token: 'from-app', expiresAt: Date.now() + 600_000 };
  });
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const door = await frontDoor();
  const cloud = createCloudBrains({
    home: root,
    fetch: door.fetchStub,
    openSignIn: async () => false,
  });
  expect((await cloud.list()).map((brain) => brain.name)).toEqual(['wine']);
  expect(asked).toEqual([RESOURCE]);
  expect(door.authorizations.every((value) => value === 'Bearer from-app')).toBe(true);
}, 60_000);

test.each([
  { brains: [{ id: 'one', name: 'one', qualifiedName: 42 }] },
  { brains: [{ name: 'one', displayName: 'one', qualifiedName: 'acme/one' }] },
  { brains: [{ id: 'one', qualifiedName: 'acme/one' }] },
  {
    brains: [{ id: 'one', name: 'one', displayName: 'one', qualifiedName: 'acme/one' }],
    notices: [42],
  },
  { brains: [{ projectId: 'one', workspaceId: 'acme', alias: 'one' }], nextCursor: null },
  { projects: [{ id: 'one', name: 'one', qualifiedName: 42 }] },
])(
  'rejects malformed federated tool output before binding brains: %j',
  async (structuredContent) => {
    const root = await mkdtemp(join(tmpdir(), 'ok-cloud-catalog-invalid-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    writeFederatedMcpPointer(root, {
      resource: RESOURCE,
      issuer: 'https://cloud.example.com/auth',
      keyringService: 'openknowledge-cloud-host',
    });
    const cloud = createCloudBrains({
      home: root,
      readToken: async () => cloudTestToken('user'),
      fetch: async () =>
        Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: { content: [], structuredContent },
        }),
    });
    expect(await cloud.list()).toEqual([]);
    expect(cloud.bound('one')).toBeUndefined();
    expect(cloud.notice()).toContain('cannot read');
    expect(cloud.notice()).not.toContain('could not be reached');
    expect(cloud.notice()).not.toContain('Try again');
  },
);

test('a Cloud list from a release before display names still lists its brains', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ok-cloud-catalog-before-display-names-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  writeFederatedMcpPointer(root, {
    resource: RESOURCE,
    issuer: 'https://cloud.example.com/auth',
    keyringService: 'openknowledge-cloud-host',
  });
  const cloud = createCloudBrains({
    home: root,
    readToken: async () => cloudTestToken('user'),
    fetch: async () =>
      Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [],
          structuredContent: {
            brains: [{ id: 'cloud-wine', name: 'wine', qualifiedName: 'acme/wine' }],
          },
        },
      }),
  });
  expect(await cloud.list()).toEqual([
    { id: 'cloud:acme/wine', projectId: 'cloud-wine', scope: 'acme', name: 'wine' },
  ]);
});

test('a Cloud brain keeps the description it is listed with, and one listed without leaves it out', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ok-cloud-catalog-descriptions-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  writeFederatedMcpPointer(root, {
    resource: RESOURCE,
    issuer: 'https://cloud.example.com/auth',
    keyringService: 'openknowledge-cloud-host',
  });
  const cloud = createCloudBrains({
    home: root,
    readToken: async () => cloudTestToken('user'),
    fetch: async () =>
      Response.json({
        jsonrpc: '2.0',
        id: 1,
        result: {
          content: [],
          structuredContent: {
            brains: [
              {
                id: 'cloud-wine',
                name: 'wine',
                displayName: 'Wine',
                description: 'Tasting notes and cellar records',
                qualifiedName: 'acme/wine',
              },
              {
                id: 'cloud-beer',
                name: 'beer',
                displayName: 'Beer',
                description: '',
                qualifiedName: 'acme/beer',
              },
            ],
          },
        },
      }),
  });
  expect(await cloud.list()).toEqual([
    {
      id: 'cloud:acme/wine',
      projectId: 'cloud-wine',
      scope: 'acme',
      name: 'wine',
      displayName: 'Wine',
      description: 'Tasting notes and cellar records',
    },
    {
      id: 'cloud:acme/beer',
      projectId: 'cloud-beer',
      scope: 'acme',
      name: 'beer',
      displayName: 'Beer',
    },
  ]);
});

test('an unreachable front door is reported as unreachable, not unreadable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ok-cloud-catalog-unreachable-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  writeFederatedMcpPointer(root, {
    resource: RESOURCE,
    issuer: 'https://cloud.example.com/auth',
    keyringService: 'openknowledge-cloud-host',
  });
  const cloud = createCloudBrains({
    home: root,
    readToken: async () => cloudTestToken('user'),
    fetch: async () => {
      throw new TypeError('fetch failed');
    },
  });
  expect(await cloud.list()).toEqual([]);
  expect(cloud.notice()).toContain('could not be reached');
});

test.each([
  [
    'a gateway page',
    () =>
      new Response('<html>Bad gateway</html>', {
        status: 502,
        headers: { 'content-type': 'text/html' },
      }),
    'Cloud brains are not listed: OpenKnowledge Cloud answered: The request returned HTTP 502: <html>Bad gateway</html>. Try again shortly.',
  ],
  [
    'a 5xx JSON-RPC error that does not say nothing ran',
    () =>
      Response.json(
        {
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32000, message: 'The catalog is busy', data: { code: 'catalog-busy' } },
        },
        { status: 503 },
      ),
    "Cloud brains are not listed: OpenKnowledge Cloud answered: The catalog is busy. The answer's code `catalog-busy` is not one this version of OpenKnowledge knows. Try again shortly.",
  ],
])(
  'a listing answered by %s offers a retry and never asks to read the state first',
  async (_name, answer, notice) => {
    const root = await mkdtemp(join(tmpdir(), 'ok-cloud-catalog-failed-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    writeFederatedMcpPointer(root, {
      resource: RESOURCE,
      issuer: 'https://cloud.example.com/auth',
      keyringService: 'openknowledge-cloud-host',
    });
    const cloud = createCloudBrains({
      home: root,
      readToken: async () => cloudTestToken('user'),
      fetch: async () => answer(),
    });
    expect(await cloud.list()).toEqual([]);
    expect(cloud.notice()).toBe(notice);
    expect(cloud.notice()).not.toContain('may already have run');
    expect(cloud.notice()).not.toContain('read the current state');
  },
);

async function refusedPort(): Promise<number> {
  const { createServer } = await import('node:net');
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

test.each([['acme/wine'], ['wine']])(
  'a Cloud that answers the brain list with a failure reports that for %s, not an unknown brain',
  async (selector) => {
    const root = await mkdtemp(join(tmpdir(), 'ok-cloud-list-failed-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    writeFederatedMcpPointer(root, {
      resource: RESOURCE,
      issuer: 'https://cloud.example.com/auth',
      keyringService: 'openknowledge-cloud-host',
    });
    const brains = createSqliteBrains({
      startupCwd: root,
      brainsRoot: join(root, 'projects'),
      cloud: createCloudBrains({
        home: root,
        fetch: async (input, init) =>
          new Request(input, init).method === 'GET'
            ? brainNotFound()
            : new Response('', { status: 503 }),
        readToken: async () => cloudTestToken('user'),
        openSignIn: async () => false,
      }),
    });
    cleanups.push(() => brains.close());
    const resolved = await brains.resolve?.(selector);
    expect(resolved).toMatchObject({
      ok: false,
      error: {
        code: 'cloud-unavailable',
        retryable: true,
        message: expect.stringContaining(`\`${selector}\` could not be looked up`),
      },
    });
  },
);

test.each([['acme/wine'], ['wine']])(
  'a brain list refused for the app version reports client-outdated for %s, not an outage',
  async (selector) => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    onTestFinished(() => vi.unstubAllEnvs());
    const root = await mkdtemp(join(tmpdir(), 'ok-cloud-list-outdated-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    writeFederatedMcpPointer(root, {
      resource: RESOURCE,
      issuer: 'https://cloud.example.com/auth',
      keyringService: 'openknowledge-cloud-host',
    });
    const hosted =
      'This OpenKnowledge app (0.80.0-cloud.1) is older than this Cloud brain supports (0.90.0 or newer), so nothing ran. Update the app (run `openknowledge update`, or download it from https://openknowledge.ai/download).';
    const brains = createSqliteBrains({
      startupCwd: root,
      brainsRoot: join(root, 'projects'),
      cloud: createCloudBrains({
        home: root,
        fetch: async (input, init) =>
          new Request(input, init).method === 'GET'
            ? brainNotFound()
            : Response.json({
                jsonrpc: '2.0',
                id: 1,
                error: {
                  code: -32000,
                  message: hosted,
                  data: {
                    code: 'client-outdated',
                    retryable: false,
                    appliedNothing: true,
                    appVersion: '0.80.0-cloud.1',
                    minAppVersion: '0.90.0',
                  },
                },
              }),
        readToken: async () => cloudTestToken('user'),
        openSignIn: async () => false,
      }),
    });
    cleanups.push(() => brains.close());
    expect(await brains.resolve?.(selector)).toMatchObject({
      ok: false,
      error: {
        code: 'client-outdated',
        retryable: false,
        message: expect.stringContaining(
          'This OpenKnowledge app (0.80.0-cloud.1) is older than this Cloud brain supports (0.90.0 or newer), so nothing ran. Update the app (run `openknowledge-cloud update`, or download it from https://openknowledge.ai/download/cloud)',
        ),
      },
    });
  },
);

test('a brain list refused by the account broker for the app version reports client-outdated', async () => {
  const advice = 'OpenKnowledge Cloud needs version 9.0.0 or newer of this app. Update the app.';
  const root = await pointedHome('ok-cloud-broker-outdated-');
  const brains = createSqliteBrains({
    startupCwd: root,
    brainsRoot: join(root, 'projects'),
    cloud: createCloudBrains({
      home: root,
      readToken: async () => {
        throw new CloudAuthError('cloud-incompatible', advice);
      },
    }),
  });
  cleanups.push(() => brains.close());
  expect(await brains.resolve?.('acme/wine')).toMatchObject({
    ok: false,
    error: { code: 'client-outdated', retryable: false, message: expect.stringContaining(advice) },
  });
});

test('an unknown brain is told to call brains for the names it can use', () => {
  const brains = createFederatedLocalBrains({ discover: () => [] });
  cleanups.push(() => brains.close());
  expect(brains.unknownProjectHint).toBe('Call `brains` for the names you can use.');
});

test('a folder that is not a brain yet is pointed at create_local with its fields under op, never at start', async () => {
  const folder = '/Users/me/My `notes`';
  const brains = createFederatedLocalBrains({
    discover: () => [],
    startupCwd: folder,
    startingPlace: { ask: async (cwd) => ({ cwd, unimported: folder }), generation: () => 'one' },
  });
  cleanups.push(() => brains.close());
  await brains.current();
  expect(brains.notices()).toContain(
    `${folder} is not one of your brains yet. To make it one when the user asks, call \`brains\` with \`op.kind\` \`create_local\`, \`op.source\` \`existing\` and this folder as \`op.folder\`.`,
  );
});

test('an unreachable Cloud answers cloud-offline with the synced folder while local brains keep working', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ok-cloud-offline-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await createLocalFolderBrain('notes', { stateRoot: root });
  writeFederatedMcpPointer(root, {
    resource: RESOURCE,
    issuer: 'https://cloud.example.com/auth',
    keyringService: 'openknowledge-cloud-host',
  });
  const door = await frontDoor();
  const dead = `http://127.0.0.1:${await refusedPort()}/mcp`;
  let cut = false;
  const send = (async (input: RequestInfo | URL, init?: RequestInit) =>
    cut ? fetch(dead, init) : door.fetchStub(input, init)) as typeof fetch;
  const syncedAt = Date.UTC(2026, 9, 8, 12, 0, 0);
  const brains = createSqliteBrains({
    startupCwd: root,
    brainsRoot: join(root, 'brains'),
    startFolder: async (entry) => {
      const started = await startFolderBrainHost(entry, { stateRoot: root });
      cleanups.push(() => started.close());
      return started.url;
    },
    cloud: createCloudBrains({
      home: root,
      fetch: send,
      readToken: async () => cloudTestToken('user'),
      openSignIn: async () => false,
      folderFor: (brainId) =>
        brainId === 'cloud-wine'
          ? { syncedFolder: '/Users/me/Wine', lastSyncedAt: syncedAt }
          : undefined,
    }),
  });
  cleanups.push(() => brains.close());
  const serve = await loadFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient(
    'https://bridge.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return serve(request, await request.clone().json(), brains);
    },
    { era: 'modern' },
  );
  cleanups.push(() => client.close());

  const online = JSON.stringify(await client.callTool({ name: 'brains', arguments: {} }));
  expect(online).toContain('acme/wine');

  cut = true;
  const offline = (await client.callTool({
    name: 'exec',
    arguments: { brain: 'acme/wine', command: 'ls' },
  })) as { isError?: boolean; structuredContent?: unknown };
  expect(offline.isError).toBe(true);
  expect(offline.structuredContent).toMatchObject({
    error: { code: 'cloud-offline', retryable: true },
    data: {
      project: 'acme/wine',
      syncedFolder: '/Users/me/Wine',
      lastSyncedAt: '2026-10-08T12:00:00.000Z',
    },
  });

  const local = JSON.stringify(
    await client.callTool({
      name: 'exec',
      arguments: { brain: 'projects/notes', command: 'ls' },
    }),
  );
  expect(local).not.toContain('cloud-offline');

  const listed = JSON.stringify(await client.callTool({ name: 'brains', arguments: {} }));
  expect(listed).toContain('this-device/notes');
  expect(listed).toContain('cloud-offline');
}, 60_000);

async function pointedHome(prefix: string, pointed = true) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  if (pointed)
    writeFederatedMcpPointer(root, {
      resource: RESOURCE,
      issuer: 'https://cloud.example.com/auth',
      keyringService: 'unused',
    });
  return root;
}

const wine = {
  id: 'cloud:acme/wine',
  projectId: 'cloud-wine',
  scope: 'acme',
  name: 'wine',
  displayName: 'wine',
};
const exec = () => ({
  tool: 'exec',
  arguments: { command: 'ls' },
  client: undefined,
  signal: new AbortController().signal,
});

test.each([
  { account: 'never signed in', pointed: false },
  { account: 'signed in with an expired sign-in', pointed: true },
])(
  'a list that may not ask for sign-in reports signed out without opening sign-in, and a listing opens it only when nothing is signed in ($account)',
  async ({ pointed }) => {
    const openSignIn = vi.fn(async () => false);
    const cloud = createCloudBrains({
      home: await pointedHome('ok-cloud-quiet-', pointed),
      readToken: async () => undefined,
      openSignIn,
    });
    expect(await cloud.list({ signIn: 'never' })).toEqual([]);
    expect(cloud.snapshot?.().reach).toBe('signed-out');
    expect(openSignIn).not.toHaveBeenCalled();

    await cloud.list();
    expect(openSignIn).toHaveBeenCalledTimes(pointed ? 0 : 1);
  },
);

test('an unreachable Cloud during host sign-in answers cloud-offline and logs its code', async () => {
  const logged: string[] = [];
  const openSignIn = vi.fn(async () => true);
  const cloud = createCloudBrains({
    home: await pointedHome('ok-cloud-auth-offline-'),
    readToken: async () => {
      throw new CloudAuthError('cloud-unreachable', 'Could not reach cloud.example.com.');
    },
    openSignIn,
    log: (message) => logged.push(message),
  });
  expect(await cloud.list()).toEqual([]);
  expect(cloud.notice()).toContain('(cloud-offline)');
  expect(cloud.snapshot?.().reach).toBe('offline');
  expect((await cloud.call(wine, exec())).structuredContent).toMatchObject({
    error: { code: 'cloud-offline', retryable: true },
  });
  expect(openSignIn).not.toHaveBeenCalled();
  expect(logged).toEqual([
    'cloud credential unavailable (cloud-unreachable)',
    'cloud credential unavailable (cloud-unreachable)',
  ]);
});

test('an app below the Cloud floor gets update advice that retrying will not fix', async () => {
  const logged: string[] = [];
  const advice = 'OpenKnowledge Cloud needs version 9.0.0 or newer of this app. Update the app.';
  const cloud = createCloudBrains({
    home: await pointedHome('ok-cloud-auth-incompatible-'),
    readToken: async () => {
      throw new CloudAuthError('cloud-incompatible', advice);
    },
    log: (message) => logged.push(message),
  });
  expect(cloud.snapshot?.().reach).toBe('unknown');
  expect(await cloud.list()).toEqual([]);
  expect(cloud.notice()).toContain(advice);
  expect(cloud.snapshot?.().reach).toBe('unavailable');
  expect((await cloud.call(wine, exec())).structuredContent).toMatchObject({
    error: { code: 'client-outdated', message: advice, retryable: false },
  });
  expect(logged).toContain('cloud credential unavailable (cloud-incompatible)');
});

test('any other credential failure is generic and never says to keep the app running', async () => {
  const logged: string[] = [];
  const cloud = createCloudBrains({
    home: await pointedHome('ok-cloud-auth-generic-'),
    readToken: async () => {
      throw new Error('keychain locked');
    },
    log: (message) => logged.push(message),
  });
  await cloud.list();
  const result = (await cloud.call(wine, exec())).structuredContent as {
    error: { code: string; message: string; retryable: boolean };
  };
  expect(result.error).toMatchObject({ code: 'cloud-unavailable', retryable: true });
  for (const text of [cloud.notice(), result.error.message])
    expect(text).not.toMatch(/keep the app/i);
  expect(logged).toEqual([
    'cloud credential unavailable (unknown)',
    'cloud credential unavailable (unknown)',
  ]);
});

test('with no desktop pointer, a CLI sign-in lists Cloud brains and no desktop sign-in opens', async () => {
  const door = await frontDoor();
  const openSignIn = vi.fn(async () => true);
  const home = await pointedHome('ok-cloud-cli-sign-in-', false);
  await cliLogin(home, RESOURCE);
  const cloud = createCloudBrains({
    home,
    fetch: door.fetchStub,
    openSignIn,
    cliSignIn: cliSignInFrom(home),
  });
  expect(await cloud.list()).toContainEqual(wine);
  expect(door.authorizations).toEqual([`Bearer ${cloudTestToken('cli-user')}`]);
  expect(openSignIn).not.toHaveBeenCalled();
});

test('with a desktop pointer the app answers as signed out, the CLI sign-in is not used: nothing is listed and no sign-in opens', async () => {
  const door = await frontDoor();
  const openSignIn = vi.fn(async () => true);
  const cliSignIn = vi.fn(async () => ({
    pointer: {
      resource: RESOURCE,
      issuer: 'https://cloud.example.com/auth',
      keyringService: 'cli',
    },
    token: cloudTestToken('cli-user'),
  }));
  const home = await pointedHome('ok-cloud-cli-not-beside-');
  await cliLogin(home, RESOURCE);
  const cloud = createCloudBrains({
    home,
    fetch: door.fetchStub,
    readToken: async () => undefined,
    openSignIn,
    cliSignIn,
  });
  expect(await cloud.list()).toEqual([]);
  expect(cloud.snapshot?.()).toMatchObject({ reach: 'signed-out', brains: [] });
  expect((await cloud.call(wine, exec())).structuredContent).toMatchObject({
    error: { code: 'cloud-sign-in-required' },
  });
  expect(cliSignIn).not.toHaveBeenCalled();
  expect(door.authorizations).toEqual([]);
  expect(openSignIn).not.toHaveBeenCalled();
});

test('a fresh list made with the CLI sign-in is not reused after a CLI login or logout', async () => {
  const door = await frontDoor();
  const home = await pointedHome('ok-cloud-cli-relist-', false);
  const cloud = createCloudBrains({
    home,
    fetch: door.fetchStub,
    cliSignIn: async () => ({
      pointer: {
        resource: RESOURCE,
        issuer: 'https://cloud.example.com/auth',
        keyringService: 'cli',
      },
      token: cloudTestToken('cli-user'),
    }),
  });
  const account = join(cliCloudStateDirectory(home), 'account.json');
  const cliLogin = async () => {
    await mkdir(cliCloudStateDirectory(home), { recursive: true });
    await writeFile(
      account,
      JSON.stringify({
        resource: RESOURCE,
        issuer: 'https://cloud.example.com/auth',
        keyringService: 'cli',
      }),
    );
  };
  await cliLogin();
  await cloud.list();
  await cloud.list();
  expect(door.lists.count).toBe(1);
  await rm(account);
  await cloud.list();
  expect(door.lists.count).toBe(2);
  await cliLogin();
  await cloud.list();
  expect(door.lists.count).toBe(3);
});

test('without any usable sign-in, the host still asks the app to sign in', async () => {
  const openSignIn = vi.fn(async () => true);
  const cloud = createCloudBrains({
    home: await pointedHome('ok-cloud-no-sign-in-', false),
    openSignIn,
    cliSignIn: async () => undefined,
  });
  expect(await cloud.list()).toEqual([]);
  expect(openSignIn).toHaveBeenCalledTimes(1);
  expect((await cloud.call(wine, exec())).structuredContent).toMatchObject({
    error: { code: 'cloud-sign-in-required' },
  });
});

test('a completed listing settles Cloud online, and a pointer with no usable sign-in settles it signed out', async () => {
  const door = await frontDoor();
  const online = createCloudBrains({
    home: await pointedHome('ok-cloud-settled-online-'),
    readToken: async () => cloudTestToken('user'),
    fetch: door.fetchStub,
  });
  expect(online.snapshot?.().reach).toBe('unknown');
  expect(await online.list()).toEqual([
    {
      id: 'cloud:acme/wine',
      projectId: 'cloud-wine',
      scope: 'acme',
      name: 'wine',
      displayName: 'wine',
    },
  ]);
  expect(online.snapshot?.()).toMatchObject({ reach: 'online', listedAt: expect.any(Number) });

  const signedOut = createCloudBrains({
    home: await pointedHome('ok-cloud-settled-signed-out-'),
    readToken: async () => undefined,
  });
  expect(signedOut.snapshot?.().reach).toBe('unknown');
  expect(await signedOut.list()).toEqual([]);
  expect(signedOut.snapshot?.().reach).toBe('signed-out');
});

test('a no-app-pointer first deferred listing reports loading before Cloud settles signed out', async () => {
  const home = await pointedHome('ok-cloud-no-app-pointer-deferred-', false);
  const signIn = Promise.withResolvers<boolean>();
  const cloud = createCloudBrains({
    home,
    openSignIn: () => signIn.promise,
    readToken: async () => undefined,
  });
  const brains = createFederatedLocalBrains({
    deferRemoteCatalog: true,
    discover: () => [
      {
        kind: 'imported',
        scope: 'this-device',
        alias: 'notes',
        projectId: 'notes-id',
        directory: '/tmp/notes',
        databasePath: '/tmp/notes/project.sqlite',
        contentRoot: '/tmp/notes',
        projectRoot: '/tmp/notes',
        lockDir: '/tmp/notes/.openknowledge/local',
      },
    ],
    cloud,
  });
  cleanups.push(() => brains.close());
  expect(await brains.list({ fresh: true })).toEqual([expect.objectContaining({ name: 'notes' })]);
  expect(brains.notices?.()).toContain(
    'Cloud brains are not listed yet: the catalog is still loading. Call `brains` again to include them.',
  );
  signIn.resolve(false);
  await vi.waitFor(() =>
    expect(brains.notices?.()).toEqual([expect.stringContaining('Cloud brains are not listed:')]),
  );
  expect(cloud.settled()).toEqual({ reach: 'signed-out' });
  expect(brains.notices?.()).not.toContain(
    'Cloud brains are not listed yet: the catalog is still loading. Call `brains` again to include them.',
  );
});

const offlineErrors = [
  [
    'a refused connection',
    () =>
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      }),
  ],
  [
    'a port fetch blocks before connecting',
    () => new TypeError('fetch failed', { cause: new Error('bad port') }),
  ],
] as const;

async function offlineBridge(fetchImpl: typeof fetch) {
  const root = await mkdtemp(join(tmpdir(), 'ok-cloud-9221-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await createLocalFolderBrain('notes', { stateRoot: root });
  writeFederatedMcpPointer(root, {
    resource: RESOURCE,
    issuer: 'https://cloud.example.com/auth',
    keyringService: 'openknowledge-cloud-host',
  });
  const brains = createSqliteBrains({
    startupCwd: root,
    brainsRoot: join(root, 'projects'),
    cloud: createCloudBrains({
      home: root,
      fetch: fetchImpl,
      readToken: async () => cloudTestToken('user'),
      openSignIn: async () => false,
    }),
  });
  cleanups.push(() => brains.close());
  const serve = await loadFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient(
    'https://bridge.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return serve(request, await request.clone().json(), brains);
    },
    { era: 'modern' },
  );
  cleanups.push(() => client.close());
  return client;
}

test.each(offlineErrors)(
  'fully offline (%s), a forwarded call says Cloud could not be reached and that retrying is safe',
  async (_name, offline) => {
    const client = await offlineBridge((async () => {
      throw offline();
    }) as typeof fetch);
    for (const brain of ['wine', 'acme/wine']) {
      const result = (await client.callTool({
        name: 'exec',
        arguments: { brain, command: 'ls' },
      })) as { isError?: boolean; structuredContent?: { error?: Record<string, unknown> } };
      expect(result.isError).toBe(true);
      expect(result.structuredContent?.error).toMatchObject({
        code: 'cloud-offline',
        retryable: true,
      });
      const message = String(result.structuredContent?.error?.message);
      expect(message).toMatch(/^OpenKnowledge Cloud (cannot|could not) be reached/);
      expect(message).toContain('Retrying is safe');
      expect(message).not.toContain('No reachable brain');
      expect(message).not.toContain(' start`');
    }
  },
  60_000,
);

test.each(offlineErrors)(
  'a connection lost after the brain list (%s) reports the call as not sent and retryable',
  async (_name, offline) => {
    const door = await frontDoor();
    let cut = false;
    const client = await offlineBridge((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (cut) throw offline();
      return door.fetchStub(input, init);
    }) as typeof fetch);
    expect(JSON.stringify(await client.callTool({ name: 'brains', arguments: {} }))).toContain(
      'acme/wine',
    );
    cut = true;
    const result = (await client.callTool({
      name: 'exec',
      arguments: { brain: 'acme/wine', command: 'ls' },
    })) as { structuredContent?: { error?: Record<string, unknown> } };
    expect(result.structuredContent?.error).toMatchObject({
      code: 'cloud-offline',
      message: expect.stringContaining('nothing ran'),
      retryable: true,
    });
    expect(JSON.stringify(result)).not.toContain('may already have run');
  },
  60_000,
);

test.each(offlineErrors)(
  'a skill import that never reached the Cloud API (%s) gives the offline answer a forwarded call gives, synced folder included',
  async (_name, offline) => {
    const root = await mkdtemp(join(tmpdir(), 'ok-cloud-api-offline-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    await createLocalFolderBrain('notes', { stateRoot: root });
    writeFederatedMcpPointer(root, {
      resource: RESOURCE,
      issuer: 'https://cloud.example.com/auth',
      keyringService: 'openknowledge-cloud-host',
    });
    const door = await frontDoor();
    let cut = false;
    const brains = createSqliteBrains({
      startupCwd: root,
      brainsRoot: join(root, 'projects'),
      cloud: createCloudBrains({
        home: root,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          if (cut) throw offline();
          return door.fetchStub(input, init);
        }) as typeof fetch,
        readToken: async () => cloudTestToken('user'),
        openSignIn: async () => false,
        folderFor: (brainId) =>
          brainId === 'cloud-wine'
            ? { syncedFolder: '/Users/me/Wine', lastSyncedAt: Date.UTC(2026, 9, 8, 12, 0, 0) }
            : undefined,
      }),
    });
    cleanups.push(() => brains.close());
    const serve = await loadFederatedMcpFetch('0.0.0');
    const client = await connectFetchMcpClient(
      'https://bridge.invalid/mcp',
      async (url, init) => {
        const request = new Request(String(url), init as RequestInit);
        return serve(request, await request.clone().json(), brains);
      },
      { era: 'modern' },
    );
    cleanups.push(() => client.close());
    expect(JSON.stringify(await client.callTool({ name: 'brains', arguments: {} }))).toContain(
      'acme/wine',
    );
    cut = true;
    const forwarded = (await client.callTool({
      name: 'exec',
      arguments: { brain: 'acme/wine', command: 'ls' },
    })) as { structuredContent?: unknown };
    expect(forwarded.structuredContent).toMatchObject({
      error: { code: 'cloud-offline', retryable: true },
      data: { syncedFolder: '/Users/me/Wine' },
    });
    const imported = (await client.callTool({
      name: 'skills',
      arguments: {
        brain: 'acme/wine',
        op: { kind: 'import', source: 'acme/normal' },
      },
    })) as { structuredContent?: unknown };
    expect(imported.structuredContent).toEqual(forwarded.structuredContent);
    expect(door.apiCalls).toEqual([]);
  },
  60_000,
);

test('forwarded calls reuse a fresh brain list, and brains or an unknown brain lists again', async () => {
  const { client, door } = await bridge('front-door-token');
  await client.callTool({ name: 'exec', arguments: { command: 'ls', brain: 'acme/wine' } });
  const listed = door.lists.count;
  expect(listed).toBeGreaterThan(0);
  for (const brain of ['acme/wine', 'wine', 'acme/wine'])
    await client.callTool({ name: 'exec', arguments: { command: 'ls', brain } });
  expect(door.lists.count).toBe(listed);
  expect(door.served).toHaveLength(4);
  await client.callTool({ name: 'exec', arguments: { command: 'ls', brain: 'acme/gone' } });
  expect(door.lists.count).toBeGreaterThan(listed);
  const afterUnknown = door.lists.count;
  await client.callTool({ name: 'brains', arguments: {} });
  expect(door.lists.count).toBe(afterUnknown + 1);
}, 60_000);

test.each([
  ['blocked', 'local-connection-blocked', /denied.*nothing ran/],
  ['permission-denied', 'cloud-token-permission-denied', /safety check/],
] as const)(
  'a %s sign-in socket is explained, not reported as a temporary outage',
  async (kind, code, says) => {
    const root = await mkdtemp(join(tmpdir(), 'ok-cloud-bridge-blocked-'));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    writeFederatedMcpPointer(root, {
      resource: RESOURCE,
      issuer: 'https://cloud.example.com/auth',
      keyringService: 'unused',
    });
    tokenOverride.kind = kind;
    try {
      const cloud = createCloudBrains({ home: root, openSignIn: async () => false });
      const result = await cloud.call(
        {
          id: 'cloud:acme/wine',
          projectId: 'cloud-wine',
          scope: 'acme',
          name: 'wine',
          displayName: 'wine',
        },
        {
          tool: 'exec',
          arguments: { command: 'ls' },
          client: undefined,
          signal: new AbortController().signal,
        },
      );
      expect(result.structuredContent).toMatchObject({ error: { code, retryable: false } });
      expect(JSON.stringify(result.structuredContent)).toMatch(says);
      expect(await cloud.list()).toEqual([]);
      expect(cloud.notice()).toMatch(says);
      expect(cloud.notice()).not.toContain('temporarily unavailable');
      if (kind === 'permission-denied') expect(cloud.notice()).toContain(code);
    } finally {
      tokenOverride.kind = undefined;
    }
  },
);

test('a sign-out drops the Cloud brains listed for that account, so neither the snapshot nor the offline fallback returns them', async () => {
  const door = await frontDoor();
  const dead = `http://127.0.0.1:${await refusedPort()}/mcp`;
  let cut = false;
  const send = (async (input: RequestInfo | URL, init?: RequestInit) =>
    cut ? fetch(dead, init) : door.fetchStub(input, init)) as typeof fetch;
  const cloud = createCloudBrains({
    home: await pointedHome('ok-cloud-forget-'),
    readToken: async () => cloudTestToken('user'),
    fetch: send,
    openSignIn: async () => false,
  });
  expect(await cloud.list()).toEqual([wine]);
  cut = true;
  expect(await cloud.list()).toEqual([wine]);
  cloud.forget();
  expect(cloud.snapshot?.()).toMatchObject({ reach: 'unknown', listedAt: null, brains: [] });
  expect(await cloud.list()).toEqual([]);
  expect(cloud.snapshot?.()).toMatchObject({ reach: 'offline', brains: [] });
}, 30_000);

const OTHER_RESOURCE = 'https://other.example.com/mcp';

const cliLogin = async (home: string, resource: string) => {
  await mkdir(cliCloudStateDirectory(home), { recursive: true });
  await writeFile(
    cliCloudPointerPath(home),
    JSON.stringify({ resource, issuer: new URL('/auth', resource).href, keyringService: 'cli' }),
  );
};

const cliLogout = (home: string) => rm(cliCloudPointerPath(home), { force: true });

const cliSignInFrom = (home: string) => async () => {
  const pointer = readCliCloudPointer(home);
  return pointer && { pointer, token: cloudTestToken('cli-user') };
};

test('a standalone credential renewal failure leaves the previously confirmed Cloud account intact', async () => {
  const door = await frontDoor();
  const home = await pointedHome('ok-cloud-cli-renewal-', false);
  await cliLogin(home, RESOURCE);
  cliStore.token = cloudTestToken('cli-user');
  const published = vi.fn();
  const cloud = createCloudBrains({ home, fetch: door.fetchStub, onListed: published });
  const listed = await cloud.list();
  expect(listed).toEqual([wine]);
  const selected = listed[0];
  if (selected === undefined) throw new Error('Expected a listed brain');

  cliStore.error = new CloudAuthError(
    'token-refresh-failed',
    'Account access is temporarily unavailable.',
  );
  expect(await cloud.findById?.('wine')).toMatchObject({
    ok: false,
    error: {
      code: 'cloud-cli-auth-unavailable',
      message: expect.stringContaining('renew the CLI'),
      retryable: true,
      data: { appliedNothing: true },
    },
  });
  expect((await cloud.call(selected, exec())).structuredContent).toMatchObject({
    error: { code: 'cloud-cli-auth-unavailable', data: { appliedNothing: true } },
  });
  expect(cloud.committed()).toEqual([wine]);
  expect(cloud.settled()).toMatchObject({ reach: 'online' });
  expect(door.exactReads).toEqual([]);
  expect(await cloud.list({ fresh: true })).toEqual([]);
  expect(cloud.committed()).toEqual([wine]);
  expect(cloud.settled()).toMatchObject({
    reach: 'unavailable',
    code: 'cloud-cli-auth-unavailable',
  });
  const pinned = createSqliteBrains({
    startupCwd: home,
    brainsRoot: join(home, 'brains'),
    pinned: 'acme/wine',
    cloud,
  });
  cleanups.push(() => pinned.close());
  expect(await pinned.resolve?.(undefined)).toMatchObject({
    ok: false,
    error: {
      code: 'cloud-cli-auth-unavailable',
      retryable: true,
      data: { appliedNothing: true },
    },
  });
  expect(published).toHaveBeenCalledTimes(1);
});

test('with only the CLI signed in, Cloud brains built without a CLI sign-in option list and call as the CLI sign-in without opening the app sign-in', async () => {
  const door = await frontDoor();
  const home = await pointedHome('ok-cloud-cli-own-', false);
  await cliLogin(home, RESOURCE);
  cliStore.token = cloudTestToken('cli-user');
  const openSignIn = vi.fn(async () => false);
  const cloud = createCloudBrains({ listReuseMs: 0, home, fetch: door.fetchStub, openSignIn });
  const [brain] = await cloud.list();
  expect(brain).toEqual(wine);
  if (!brain) throw new Error('Expected a listed brain');
  await cloud.call(brain, exec());
  expect(door.served.map((entry) => entry.project.id)).toEqual(['cloud-wine']);
  expect(new Set(door.authorizations)).toEqual(new Set([`Bearer ${cliStore.token}`]));
  expect(openSignIn).not.toHaveBeenCalled();
});

const dropsWhenCut = async () => {
  const door = await frontDoor();
  const dead = `http://127.0.0.1:${await refusedPort()}/mcp`;
  const state = { cut: false, failing: false };
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (state.failing) return new Response('busy', { status: 500 });
    return state.cut ? fetch(dead, init) : door.fetchStub(input, init);
  }) as typeof fetch;
  return { state, fetchStub };
};

test('a list that finds no sign-in drops the Cloud brains listed before it, so an offline list for the next sign-in returns none of them', async () => {
  const { state, fetchStub } = await dropsWhenCut();
  const home = await pointedHome('ok-cloud-cli-logout-', false);
  await cliLogin(home, RESOURCE);
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home,
    fetch: fetchStub,
    openSignIn: async () => false,
    cliSignIn: cliSignInFrom(home),
  });
  expect(await cloud.list()).toEqual([wine]);
  await cliLogout(home);
  expect(await cloud.list({ signIn: 'never' })).toEqual([]);
  await cliLogin(home, RESOURCE);
  state.cut = true;
  expect(await cloud.list()).toEqual([]);
  expect(cloud.notice()).toContain('offline');
  expect(cloud.snapshot?.()).toMatchObject({ brains: [] });
}, 30_000);

test('an offline list under a different Cloud sign-in than the one that listed returns none of the earlier brains, and the same sign-in still gets them', async () => {
  const { state, fetchStub } = await dropsWhenCut();
  const home = await pointedHome('ok-cloud-cli-switch-', false);
  await cliLogin(home, RESOURCE);
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home,
    fetch: fetchStub,
    openSignIn: async () => false,
    cliSignIn: cliSignInFrom(home),
  });
  expect(await cloud.list()).toEqual([wine]);
  state.cut = true;
  expect(await cloud.list()).toEqual([wine]);
  expect(cloud.snapshot?.()).toMatchObject({
    brains: [{ backendId: 'cloud-wine', brain: wine }],
  });
  await cliLogin(home, OTHER_RESOURCE);
  expect(await cloud.list()).toEqual([]);
  expect(cloud.snapshot?.()).toMatchObject({ brains: [] });
}, 30_000);

test('a sign-in read that cannot reach the Cloud under a different sign-in than the one that listed returns none of the earlier brains', async () => {
  const door = await frontDoor();
  const home = await pointedHome('ok-cloud-app-offline-', false);
  await cliLogin(home, RESOURCE);
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home,
    fetch: door.fetchStub,
    openSignIn: async () => false,
    readToken: async () => {
      throw Object.assign(new Error('unreachable'), { code: 'cloud-unreachable' });
    },
    cliSignIn: cliSignInFrom(home),
  });
  expect(await cloud.list()).toEqual([wine]);
  pointTo(home, RESOURCE);
  expect(await cloud.list()).toEqual([]);
  expect(cloud.snapshot?.()).toMatchObject({ reach: 'offline', brains: [] });
});

test.each([
  ['a CLI logout', (home: string) => cliLogout(home)],
  ['a CLI login to another Cloud', (home: string) => cliLogin(home, OTHER_RESOURCE)],
] as const)(
  'after %s, the Cloud brains the earlier CLI sign-in listed are gone from the snapshot and the bindings before any list runs',
  async (_change, change) => {
    const door = await frontDoor();
    const home = await pointedHome('ok-cloud-cli-snapshot-', false);
    await cliLogin(home, RESOURCE);
    const cloud = createCloudBrains({
      listReuseMs: 0,
      home,
      fetch: door.fetchStub,
      openSignIn: async () => false,
      cliSignIn: cliSignInFrom(home),
    });
    expect(await cloud.list()).toEqual([wine]);
    expect(cloud.bound('cloud-wine')).toEqual(wine);
    await change(home);
    expect(cloud.bound('cloud-wine')).toBeUndefined();
    expect(cloud.snapshot?.()).toMatchObject({ listedAt: null, brains: [] });
    expect(door.lists.count).toBe(1);
  },
);

test('after the app moves to another Cloud, a list that fails there shows none of the earlier Cloud brains', async () => {
  const { state, fetchStub } = await dropsWhenCut();
  const home = await pointedHome('ok-cloud-app-moved-');
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home,
    fetch: fetchStub,
    readToken: async () => cloudTestToken('user'),
    openSignIn: async () => false,
  });
  expect(await cloud.list()).toEqual([wine]);
  writeFederatedMcpPointer(home, {
    resource: OTHER_RESOURCE,
    issuer: 'https://other.example.com/auth',
    keyringService: 'unused',
  });
  state.failing = true;
  expect(await cloud.list()).toEqual([]);
  expect(cloud.snapshot?.()).toMatchObject({ origin: 'https://other.example.com', brains: [] });
}, 30_000);

test('a list that was running when the account signed out does not bring its brains back', async () => {
  let release: (brains: FederatedBrain[]) => void = () => undefined;
  const door = await frontDoor(() => {
    const { promise, resolve } = Promise.withResolvers<FederatedBrain[]>();
    release = resolve;
    return promise;
  });
  let token: string | undefined = 'tok';
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home: await pointedHome('ok-cloud-forget-running-'),
    readToken: async () => token,
    fetch: door.fetchStub,
    openSignIn: async () => false,
  });
  const listing = cloud.list({ signIn: 'never' });
  await vi.waitFor(() => expect(door.lists.count).toBe(1));
  token = undefined;
  cloud.forget();
  release([{ id: 'cloud-wine', scope: 'acme', name: 'wine' }]);
  expect(await listing).toEqual([]);
  expect(cloud.snapshot?.()).toMatchObject({ reach: 'signed-out', listedAt: null, brains: [] });
  expect(cloud.notice()).toContain('sign-in');
});

test.each([
  ['answers with the earlier sign-in', async () => 'tok'],
  [
    'cannot reach the Cloud',
    async (): Promise<string> => {
      throw Object.assign(new Error('unreachable'), { code: 'cloud-unreachable' });
    },
  ],
] as const)(
  'a sign-in read that %s after the account signed out lists for the account now signed in, not the earlier one',
  async (_name, earlier) => {
    const door = await frontDoor();
    let answer: (read: () => Promise<string>) => void = () => undefined;
    let reads = 0;
    const cloud = createCloudBrains({
      listReuseMs: 0,
      home: await pointedHome('ok-cloud-forget-reading-'),
      fetch: door.fetchStub,
      openSignIn: async () => false,
      readToken: () => {
        reads += 1;
        if (reads > 1) return Promise.resolve(undefined);
        return new Promise<string>((resolve, reject) => {
          answer = (read) => void read().then(resolve, reject);
        });
      },
    });
    const listing = cloud.list({ signIn: 'never' });
    await vi.waitFor(() => expect(reads).toBe(1));
    cloud.forget();
    answer(earlier);
    expect(await listing).toEqual([]);
    expect(door.lists.count).toBe(0);
    expect(cloud.snapshot?.()).toMatchObject({ reach: 'signed-out', brains: [] });
    expect(cloud.notice()).toContain('sign-in');
  },
);

const supersededAfterSignOut = async (now: 'signed-in' | 'signed-out') => {
  let account: 'earlier' | 'now' = 'earlier';
  const door = await frontDoor(async () =>
    account === 'earlier'
      ? [{ id: 'cloud-wine', scope: 'acme', name: 'wine' }]
      : [{ id: 'cloud-cheese', scope: 'acme', name: 'cheese' }],
  );
  const openSignIn = vi.fn(async () => true);
  let answer: () => void = () => undefined;
  let reads = 0;
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home: await pointedHome('ok-cloud-superseded-'),
    fetch: door.fetchStub,
    openSignIn,
    readToken: () => {
      reads += 1;
      if (reads === 1)
        return new Promise<string>((resolve) => {
          answer = () => resolve('tok-earlier');
        });
      return Promise.resolve(now === 'signed-in' ? 'tok-now' : undefined);
    },
  });
  const listing = cloud.list();
  await vi.waitFor(() => expect(reads).toBe(1));
  cloud.forget();
  account = 'now';
  answer();
  return { cloud, door, openSignIn, listed: await listing };
};

test('a list superseded by a sign-out answers with the brains of the account signed in now', async () => {
  const { door, listed } = await supersededAfterSignOut('signed-in');
  expect(listed).toEqual([
    {
      id: 'cloud:acme/cheese',
      projectId: 'cloud-cheese',
      scope: 'acme',
      name: 'cheese',
      displayName: 'cheese',
    },
  ]);
  expect(door.authorizations).toEqual(['Bearer tok-now']);
});

test('a list superseded by a sign-out that leaves no account opens no sign-in and waits for no renewal, even when its caller allowed both', async () => {
  const { cloud, door, openSignIn, listed } = await supersededAfterSignOut('signed-out');
  expect(listed).toEqual([]);
  expect(openSignIn).not.toHaveBeenCalled();
  expect(door.lists.count).toBe(0);
  expect(cloud.snapshot?.()).toMatchObject({ reach: 'signed-out', brains: [] });
});

test('a Cloud call whose sign-in cannot give a token opens nothing and says nothing is signed in', async () => {
  const door = await frontDoor();
  const openSignIn = vi.fn(async () => true);
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home: await pointedHome('ok-cloud-call-never-'),
    fetch: door.fetchStub,
    openSignIn,
    readToken: async () => undefined,
  });
  const result = await cloud.call(
    { id: 'cloud:acme/wine', scope: 'acme', name: 'wine' },
    {
      tool: 'exec',
      arguments: { command: 'cat a.md' },
      client: undefined,
      readOnly: true,
      signal: AbortSignal.timeout(5_000),
    },
  );
  expect(result.structuredContent).toMatchObject({
    error: {
      code: 'cloud-sign-in-required',
      message:
        'Not signed in to OpenKnowledge on this computer. The app, or `openknowledge login` in a terminal, signs this computer in.',
    },
  });
  expect(openSignIn).not.toHaveBeenCalled();
});

test('each listing stamps its catalog with the user its own token names, also after the account changes mid-list', async () => {
  const jwt = (sub: string) => `h.${Buffer.from(JSON.stringify({ sub })).toString('base64url')}.s`;
  const { cloud, door } = await (async () => {
    let account: 'earlier' | 'now' = 'earlier';
    const door = await frontDoor(async () =>
      account === 'earlier'
        ? [{ id: 'cloud-wine', scope: 'acme', name: 'wine' }]
        : [{ id: 'cloud-cheese', scope: 'acme', name: 'cheese' }],
    );
    let answer: () => void = () => undefined;
    let reads = 0;
    const catalogs: unknown[] = [];
    const cloud = createCloudBrains({
      listReuseMs: 0,
      home: await pointedHome('ok-cloud-principal-'),
      fetch: door.fetchStub,
      onListed: (catalog) => catalogs.push(catalog),
      readToken: () => {
        reads += 1;
        if (reads === 1)
          return new Promise<string>((resolve) => {
            answer = () => resolve(jwt('user-a'));
          });
        return Promise.resolve(jwt('user-b'));
      },
    });
    const listing = cloud.list();
    await vi.waitFor(() => expect(reads).toBe(1));
    cloud.forget();
    account = 'now';
    answer();
    await listing;
    return { cloud: { catalogs }, door };
  })();
  expect(door.authorizations).toEqual([`Bearer ${jwt('user-b')}`]);
  expect(cloud.catalogs).toEqual([
    expect.objectContaining({
      kind: 'complete',
      account: expect.stringMatching(/\|user-b$/),
      projects: [expect.objectContaining({ name: 'cheese' })],
    }),
  ]);
});

test('after an app sign-in to another Cloud, the brains a CLI sign-in listed are gone from the bindings and the snapshot before any list runs, and the snapshot no longer reads as listed', async () => {
  const door = await frontDoor();
  const home = await pointedHome('ok-cloud-cli-app-elsewhere-', false);
  await cliLogin(home, RESOURCE);
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home,
    fetch: door.fetchStub,
    openSignIn: async () => false,
    cliSignIn: cliSignInFrom(home),
  });
  expect(await cloud.list()).toEqual([wine]);
  expect(cloud.complete()).toBe(true);
  writeFederatedMcpPointer(home, {
    resource: OTHER_RESOURCE,
    issuer: 'https://other.example.com/auth',
    keyringService: 'unused',
  });
  expect(cloud.bound('cloud-wine')).toBeUndefined();
  expect(cloud.complete()).toBe(false);
  expect(cloud.snapshot?.()).toEqual({
    reach: 'unknown',
    listedAt: null,
    origin: 'https://other.example.com',
    brains: [],
  });
  expect(door.lists.count).toBe(1);
});

test('an offline list that ends after an earlier sign-in’s list wrote its brains returns none of them, and the earlier list, whose sign-in has since moved, returns none either', async () => {
  let releaseFirst: (brains: FederatedBrain[]) => void = () => undefined;
  const door = await frontDoor(() => {
    const { promise, resolve } = Promise.withResolvers<FederatedBrain[]>();
    releaseFirst = resolve;
    return promise;
  });
  const dead = `http://127.0.0.1:${await refusedPort()}/mcp`;
  const { promise: secondHeld, resolve: releaseSecond } = Promise.withResolvers<void>();
  let cut = false;
  let secondReached = false;
  const home = await pointedHome('ok-cloud-offline-race-', false);
  await cliLogin(home, RESOURCE);
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!cut) return door.fetchStub(input, init);
      secondReached = true;
      await secondHeld;
      return fetch(dead, init);
    }) as typeof fetch,
    openSignIn: async () => false,
    cliSignIn: cliSignInFrom(home),
  });
  const first = cloud.list({ signIn: 'never' });
  await vi.waitFor(() => expect(door.lists.count).toBe(1));
  await cliLogin(home, OTHER_RESOURCE);
  cut = true;
  const second = cloud.list({ signIn: 'never' });
  await vi.waitFor(() => expect(secondReached).toBe(true));
  releaseFirst([{ id: 'cloud-wine', scope: 'acme', name: 'wine' }]);
  expect(await first).toEqual([]);
  releaseSecond();
  expect(await second).toEqual([]);
  expect(cloud.notice()).toContain('offline');
}, 30_000);

test('a list after the app answers that it is signed out drops the brains the app sign-in listed and does not list as the CLI sign-in on the same Cloud', async () => {
  const { fetchStub } = await frontDoor();
  const home = await pointedHome('ok-cloud-app-to-cli-');
  await cliLogin(home, RESOURCE);
  let appToken: string | undefined = cloudTestToken('app-user');
  const cliSignIn = vi.fn(cliSignInFrom(home));
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home,
    fetch: fetchStub,
    readToken: async () => appToken,
    openSignIn: async () => false,
    cliSignIn,
  });
  expect(await cloud.list()).toEqual([wine]);
  expect(cloud.bound('cloud-wine')).toEqual(wine);
  appToken = undefined;
  expect(await cloud.list({ signIn: 'never' })).toEqual([]);
  expect(cloud.bound('cloud-wine')).toBeUndefined();
  expect(cloud.snapshot?.()).toMatchObject({ reach: 'signed-out', brains: [] });
  expect(cliSignIn).not.toHaveBeenCalled();
}, 30_000);

const pointTo = (home: string, resource: string) =>
  writeFederatedMcpPointer(home, {
    resource,
    issuer: new URL('/auth', resource).href,
    keyringService: 'unused',
  });

test('a list that is first to see the app sign-in move drops the earlier reach with the earlier brains, so a snapshot taken while it runs reads unknown, not online', async () => {
  let hold = false;
  let release: (brains: FederatedBrain[]) => void = () => undefined;
  const door = await frontDoor(async () => {
    if (!hold) return [{ id: 'cloud-wine', scope: 'acme', name: 'wine' }];
    const { promise, resolve } = Promise.withResolvers<FederatedBrain[]>();
    release = resolve;
    return promise;
  });
  const home = await pointedHome('ok-cloud-list-first-');
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home,
    fetch: door.fetchStub,
    readToken: async () => cloudTestToken('user'),
    openSignIn: async () => false,
  });
  expect(await cloud.list()).toEqual([wine]);
  expect(cloud.snapshot?.()).toMatchObject({ reach: 'online' });
  pointTo(home, OTHER_RESOURCE);
  hold = true;
  const listing = cloud.list({ signIn: 'never' });
  await vi.waitFor(() => expect(door.lists.count).toBe(2));
  expect(cloud.snapshot?.()).toEqual({
    reach: 'unknown',
    listedAt: null,
    origin: 'https://other.example.com',
    brains: [],
  });
  release([]);
  await listing;
});

const SIGN_IN_MOVES = [
  [
    'the app sign-in that listed moves to another Cloud',
    { cliListed: false, move: (home: string) => pointTo(home, OTHER_RESOURCE) },
  ],
  [
    'the app signs in to the Cloud a CLI sign-in listed, so the app sign-in is now the one selected',
    { cliListed: true, move: (home: string) => pointTo(home, RESOURCE) },
  ],
] as const;

const READERS = [
  [
    'the bindings',
    async (cloud: ReturnType<typeof createCloudBrains>) =>
      expect(cloud.bound('cloud-wine')).toBeUndefined(),
  ],
  [
    'the completeness',
    async (cloud: ReturnType<typeof createCloudBrains>) => expect(cloud.complete()).toBe(false),
  ],
  [
    'the snapshot',
    async (cloud: ReturnType<typeof createCloudBrains>) =>
      expect(cloud.snapshot?.()).toMatchObject({ listedAt: null, brains: [] }),
  ],
  [
    'a call to the earlier selection',
    async (cloud: ReturnType<typeof createCloudBrains>, selection: FederatedBrain) => {
      expect(cloud.snapshot?.().brains).toEqual([]);
      const answered = await cloud.call(selection, exec());
      expect(answered).toMatchObject({ structuredContent: { error: { code: 'unknown-brain' } } });
      expect(JSON.stringify(answered)).not.toContain('/Users/me/Wine');
    },
  ],
] as const;

test.each(
  SIGN_IN_MOVES.flatMap(([move, scene]) =>
    READERS.map(([reader, read]) => [reader, move, scene, read] as const),
  ),
)(
  '%s, read first after %s, no longer serves the brains listed before it',
  async (_reader, _move, scene, read) => {
    const { state, fetchStub } = await dropsWhenCut();
    const home = await pointedHome('ok-cloud-first-reader-', !scene.cliListed);
    if (scene.cliListed) await cliLogin(home, RESOURCE);
    const cloud = createCloudBrains({
      listReuseMs: 0,
      home,
      fetch: fetchStub,
      readToken: async () => cloudTestToken('app-user'),
      openSignIn: async () => false,
      cliSignIn: async () => {
        const signedIn = await cliSignInFrom(home)();
        return signedIn && { ...signedIn, token: cloudTestToken('cli-user') };
      },
      folderFor: (brainId) =>
        brainId === 'cloud-wine' ? { syncedFolder: '/Users/me/Wine' } : undefined,
    });
    const [selection] = await cloud.list();
    expect(selection).toEqual(wine);
    if (!selection) throw new Error('Expected a listed brain');
    expect(cloud.bound('cloud-wine')).toBe(selection);
    await scene.move(home);
    state.cut = true;
    await read(cloud, selection);
  },
  30_000,
);

test.each(['list', 'exact'] as const)(
  'a %s selection survives token renewal under its subject, then is refused after a subject change',
  async (lookup) => {
    const home = await pointedHome('ok-cloud-selection-subject-');
    const door = await frontDoor(undefined, [{ id: 'cloud-wine', scope: 'acme', name: 'wine' }]);
    let token = cloudTestToken('user-one');
    const cloud = createCloudBrains({ home, fetch: door.fetchStub, readToken: async () => token });
    const exact = lookup === 'exact' ? await cloud.findById?.('cloud-wine') : undefined;
    const [selection] =
      lookup === 'list'
        ? await cloud.list()
        : typeof exact === 'object' && exact.ok
          ? [exact.project]
          : [];
    if (!selection) throw new Error('Expected a Cloud selection');

    token = cloudTestToken('user-one', 'renewed');
    await cloud.call(selection, exec());
    expect(door.served.map(({ project }) => project.id)).toEqual(['cloud-wine']);

    const sent = door.authorizations.length;
    token = cloudTestToken('user-two');
    const refused = await cloud.call(selection, exec());
    expect(refused.structuredContent).toMatchObject({ error: { code: 'unknown-brain' } });
    expect(door.authorizations).toHaveLength(sent);
    expect(cloud.bound('cloud-wine')).toBeUndefined();
    await cloud.list();
    const refreshed = cloud.bound('cloud-wine');
    if (refreshed === undefined) throw new Error('Expected a selection for the current account');
    await cloud.call(refreshed, exec());
    expect(door.served.map(({ project }) => project.id)).toEqual(['cloud-wine', 'cloud-wine']);
  },
);

test('after the app sign-in moves to another Cloud, the earlier account’s no-brains notice is gone before any list runs', async () => {
  const door = await frontDoor(async () => []);
  const home = await pointedHome('ok-cloud-notice-moved-');
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home,
    fetch: door.fetchStub,
    readToken: async () => cloudTestToken('user'),
    openSignIn: async () => false,
  });
  expect(await cloud.list()).toEqual([]);
  expect(cloud.notice()).toContain('no cloud brains yet');
  pointTo(home, OTHER_RESOURCE);
  expect(cloud.notice()).toBeUndefined();
  expect(door.lists.count).toBe(1);
});

const brokerDown = () =>
  Object.assign(new Error('broker down'), { code: 'cloud-broker-unavailable' });

test('a sign-in read that fails for the app sign-in now selected drops the brains a CLI sign-in listed before it records the failure', async () => {
  const door = await frontDoor();
  const home = await pointedHome('ok-cloud-cli-then-broken-app-', false);
  await cliLogin(home, RESOURCE);
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home,
    fetch: door.fetchStub,
    readToken: async () => {
      throw brokerDown();
    },
    openSignIn: async () => false,
    cliSignIn: cliSignInFrom(home),
  });
  expect(await cloud.list()).toEqual([wine]);
  pointTo(home, RESOURCE);
  expect(await cloud.list({ signIn: 'never' })).toEqual([]);
  expect(cloud.snapshot?.()).toMatchObject({ reach: 'unavailable', brains: [] });
  expect(cloud.notice()).toContain('temporarily unavailable');
});

test('a sign-in read that fails after the app sign-in moved keeps its own failure: a later read does not wipe it for the earlier sign-in', async () => {
  const door = await frontDoor();
  const home = await pointedHome('ok-cloud-moved-then-broken-');
  let broken = false;
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home,
    fetch: door.fetchStub,
    readToken: async () => {
      if (broken) throw brokerDown();
      return 'tok';
    },
    openSignIn: async () => false,
  });
  expect(await cloud.list()).toEqual([wine]);
  pointTo(home, OTHER_RESOURCE);
  broken = true;
  expect(await cloud.list({ signIn: 'never' })).toEqual([]);
  expect(cloud.snapshot?.()).toMatchObject({
    reach: 'unavailable',
    retryable: true,
    brains: [],
  });
  expect(cloud.notice()).toContain('temporarily unavailable');
});

test('a held list whose CLI sign-in ends before it fails offline returns none of the brains that sign-in listed earlier', async () => {
  const door = await frontDoor();
  const dead = `http://127.0.0.1:${await refusedPort()}/mcp`;
  let hold: Promise<void> | undefined;
  let reached = false;
  const home = await pointedHome('ok-cloud-held-logout-', false);
  await cliLogin(home, RESOURCE);
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (hold === undefined) return door.fetchStub(input, init);
      reached = true;
      await hold;
      return fetch(dead, init);
    }) as typeof fetch,
    openSignIn: async () => false,
    cliSignIn: cliSignInFrom(home),
  });
  expect(await cloud.list()).toEqual([wine]);
  const { promise, resolve: release } = Promise.withResolvers<void>();
  hold = promise;
  const listing = cloud.list({ signIn: 'never' });
  await vi.waitFor(() => expect(reached).toBe(true));
  await cliLogout(home);
  release();
  expect(await listing).toEqual([]);
  expect(cloud.snapshot?.()).toMatchObject({ brains: [] });
}, 30_000);

test('a CLI pointer that turns unreadable after a CLI list drops the brains it listed without throwing, and logs why once', async () => {
  const door = await frontDoor();
  const home = await pointedHome('ok-cloud-cli-unreadable-', false);
  await cliLogin(home, RESOURCE);
  const log = vi.fn();
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home,
    fetch: door.fetchStub,
    openSignIn: async () => false,
    cliSignIn: cliSignInFrom(home),
    log,
  });
  expect(await cloud.list()).toEqual([wine]);
  await writeFile(cliCloudPointerPath(home), '{');
  expect(cloud.snapshot?.()).toMatchObject({ listedAt: null, brains: [] });
  expect(cloud.bound('cloud-wine')).toBeUndefined();
  expect(
    log.mock.calls.filter(([line]) => String(line).startsWith('cloud CLI sign-in unreadable')),
  ).toEqual([
    [
      `cloud CLI sign-in unreadable (SyntaxError) at ${cliCloudPointerPath(home)}; dropping the Cloud brains it listed`,
    ],
  ]);
});

test('a list that fails after an earlier sign-in’s list wrote its brains keeps none of them, and a later read keeps its failure, while the earlier list, whose sign-in has since moved, returns none', async () => {
  let releaseFirst: (brains: FederatedBrain[]) => void = () => undefined;
  const door = await frontDoor(() => {
    const { promise, resolve } = Promise.withResolvers<FederatedBrain[]>();
    releaseFirst = resolve;
    return promise;
  });
  const { promise: secondHeld, resolve: releaseSecond } = Promise.withResolvers<void>();
  let failing = false;
  let secondReached = false;
  const home = await pointedHome('ok-cloud-failure-race-', false);
  await cliLogin(home, RESOURCE);
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!failing) return door.fetchStub(input, init);
      secondReached = true;
      await secondHeld;
      return new Response('busy', { status: 500 });
    }) as typeof fetch,
    openSignIn: async () => false,
    cliSignIn: cliSignInFrom(home),
  });
  const first = cloud.list({ signIn: 'never' });
  await vi.waitFor(() => expect(door.lists.count).toBe(1));
  await cliLogin(home, OTHER_RESOURCE);
  failing = true;
  const second = cloud.list({ signIn: 'never' });
  await vi.waitFor(() => expect(secondReached).toBe(true));
  releaseFirst([{ id: 'cloud-wine', scope: 'acme', name: 'wine' }]);
  expect(await first).toEqual([]);
  releaseSecond();
  expect(await second).toEqual([]);
  expect(cloud.snapshot?.()).toMatchObject({ brains: [] });
  expect(cloud.notice()).toContain('Cloud brains are not listed');
}, 30_000);

test.each(['answers', 'fails'] as const)(
  'a list under the CLI sign-in that %s after a newer list under the app sign-in has committed returns that committed list’s brains, the only ones held',
  async (outcome) => {
    const beer = {
      id: 'cloud:other-acct/beer',
      projectId: 'cloud-beer',
      scope: 'other-acct',
      name: 'beer',
      displayName: 'beer',
    };
    const cliDoor = await frontDoor();
    const appDoor = await frontDoor(async () => [
      { id: 'cloud-beer', scope: 'other-acct', name: 'beer' },
    ]);
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    let cliReached = false;
    const home = await pointedHome('ok-cloud-overlap-', false);
    await cliLogin(home, RESOURCE);
    let appToken: string | undefined;
    const cloud = createCloudBrains({
      listReuseMs: 0,
      home,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
        if (headers.get('authorization') !== `Bearer ${cloudTestToken('cli-user')}`)
          return appDoor.fetchStub(input, init);
        cliReached = true;
        await held;
        return outcome === 'answers'
          ? cliDoor.fetchStub(input, init)
          : new Response('busy', { status: 500 });
      }) as typeof fetch,
      readToken: async () => appToken,
      openSignIn: async () => false,
      cliSignIn: cliSignInFrom(home),
    });
    const older = cloud.list({ signIn: 'never' });
    await vi.waitFor(() => expect(cliReached).toBe(true));
    pointTo(home, RESOURCE);
    appToken = cloudTestToken('app-user');
    expect(await cloud.list({ signIn: 'never' })).toEqual([beer]);
    release();
    expect(await older).toEqual([beer]);
    expect(cloud.bound('cloud-wine')).toBeUndefined();
    expect(cloud.bound('cloud-beer')).toEqual(beer);
    expect(cloud.snapshot?.()).toMatchObject({
      reach: 'online',
      brains: [{ backendId: 'cloud-beer', brain: beer }],
    });
    expect(cloud.notice()).toBeUndefined();
  },
  30_000,
);

const beer = {
  id: 'cloud:acme/beer',
  projectId: 'cloud-beer',
  scope: 'acme',
  name: 'beer',
  displayName: 'beer',
};

const opened = () => {
  const { promise: gate, resolve: open } = Promise.withResolvers<void>();
  return { gate, open };
};

type ListEnd = 'answers' | 'fails' | 'offline';

async function twoListsUnderOneSignIn(older: ListEnd, newer: ListEnd = 'answers', listReuseMs = 0) {
  const olderDoor = await frontDoor();
  const newerDoor = await frontDoor(async () => [
    { id: 'cloud-beer', scope: 'acme', name: 'beer' },
  ]);
  const dead = `http://127.0.0.1:${await refusedPort()}/mcp`;
  const gates = { older: opened(), newer: opened() };
  const reached = { older: false, newer: false };
  const requests = { count: 0 };
  let reads = 0;
  const cloud = createCloudBrains({
    listReuseMs,
    home: await pointedHome('ok-cloud-two-lists-'),
    readToken: async () => {
      reads += 1;
      return reads === 1
        ? cloudTestToken('app-user', 'older')
        : cloudTestToken('app-user', 'newer');
    },
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.count += 1;
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      if (headers.get('authorization') === `Bearer ${cloudTestToken('app-user', 'older')}`) {
        reached.older = true;
        await gates.older.gate;
        if (older === 'answers') return olderDoor.fetchStub(input, init);
        if (older === 'fails') return new Response('busy', { status: 500 });
        return fetch(dead, init);
      }
      reached.newer = true;
      await gates.newer.gate;
      if (newer === 'answers') return newerDoor.fetchStub(input, init);
      if (newer === 'fails') return new Response('busy', { status: 500 });
      return fetch(dead, init);
    }) as typeof fetch,
    openSignIn: async () => false,
  });
  const olderList = cloud.list({ signIn: 'never' });
  await vi.waitFor(() => expect(reached.older).toBe(true));
  const newerList = cloud.list({ signIn: 'never' });
  await vi.waitFor(() => expect(reached.newer).toBe(true));
  return { cloud, olderList, newerList, gates, requests };
}

const OLDER_OUTCOMES = {
  answers: { returned: [wine], reach: 'online', complete: true, wine: true, notice: undefined },
  fails: { returned: [], reach: 'unavailable', complete: false, wine: false, notice: 'not listed' },
  offline: { returned: [], reach: 'offline', complete: false, wine: false, notice: 'offline' },
} as const;

const OLDER_LABELS = [
  ['answers', 'answers'],
  ['fails', 'fails'],
  ['cannot reach the Cloud', 'offline'],
] as const;

test.each(OLDER_LABELS)(
  'an older list that %s while a newer one is still in flight commits its outcome, so its caller reads it, and the newer list then replaces it',
  async (_, older) => {
    const { cloud, olderList, newerList, gates } = await twoListsUnderOneSignIn(older);
    const expected = OLDER_OUTCOMES[older];
    gates.older.open();
    expect(await olderList).toEqual(expected.returned);
    expect(cloud.complete()).toBe(expected.complete);
    expect(cloud.bound('cloud-wine')).toEqual(expected.wine ? wine : undefined);
    expect(cloud.snapshot?.()).toMatchObject({ reach: expected.reach });
    if (expected.notice === undefined) expect(cloud.notice()).toBeUndefined();
    else expect(cloud.notice()).toContain(expected.notice);
    gates.newer.open();
    expect(await newerList).toEqual([beer]);
    expect(cloud.complete()).toBe(true);
    expect(cloud.bound('cloud-wine')).toBeUndefined();
    expect(cloud.bound('cloud-beer')).toEqual(beer);
    expect(cloud.snapshot?.()).toMatchObject({ reach: 'online' });
    expect(cloud.notice()).toBeUndefined();
  },
  30_000,
);

test.each(OLDER_LABELS)(
  'an older list that %s after a newer one has committed returns the committed outcome, the newer list’s, which its caller then reads',
  async (_, older) => {
    const { cloud, olderList, newerList, gates } = await twoListsUnderOneSignIn(older);
    gates.newer.open();
    expect(await newerList).toEqual([beer]);
    gates.older.open();
    expect(await olderList).toEqual([beer]);
    expect(cloud.complete()).toBe(true);
    expect(cloud.bound('cloud-wine')).toBeUndefined();
    expect(cloud.bound('cloud-beer')).toEqual(beer);
    expect(cloud.snapshot?.()).toMatchObject({ reach: 'online' });
    expect(cloud.notice()).toBeUndefined();
  },
  30_000,
);

test.each([
  ['reads a token', async () => cloudTestToken('app-user', 'older')],
  ['finds no sign-in', async () => undefined],
  [
    'cannot read the sign-in',
    async (): Promise<string> => {
      throw brokerDown();
    },
  ],
] as const)(
  'an older list held while it reads the sign-in, which %s after a newer list committed, returns the newer list’s committed brains and leaves them held',
  async (_, olderRead) => {
    const olderDoor = await frontDoor();
    const newerDoor = await frontDoor(async () => [
      { id: 'cloud-beer', scope: 'acme', name: 'beer' },
    ]);
    const held = opened();
    let reads = 0;
    const home = await pointedHome('ok-cloud-held-read-');
    const cloud = createCloudBrains({
      listReuseMs: 0,
      home,
      readToken: async () => {
        reads += 1;
        if (reads > 1) return cloudTestToken('app-user', 'newer');
        await held.gate;
        return olderRead();
      },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
        return headers.get('authorization') === `Bearer ${cloudTestToken('app-user', 'newer')}`
          ? newerDoor.fetchStub(input, init)
          : olderDoor.fetchStub(input, init);
      }) as typeof fetch,
      openSignIn: async () => false,
    });
    const olderList = cloud.list({ signIn: 'never' });
    await vi.waitFor(() => expect(reads).toBe(1));
    expect(await cloud.list({ signIn: 'never' })).toEqual([beer]);
    held.open();
    expect(await olderList).toEqual([beer]);
    expect(cloud.bound('cloud-beer')).toEqual(beer);
    expect(cloud.snapshot?.()).toMatchObject({ reach: 'online' });
    expect(cloud.notice()).toBeUndefined();
  },
  30_000,
);

test('an interactive list that finds no sign-in still asks the app to sign in when a newer non-interactive list committed first', async () => {
  const olderSignIn = opened();
  let cliReads = 0;
  const openSignIn = vi.fn(async () => true);
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home: await pointedHome('ok-cloud-superseded-sign-in-', false),
    openSignIn,
    cliSignIn: async () => {
      cliReads += 1;
      if (cliReads === 1) await olderSignIn.gate;
      return undefined;
    },
  });
  const interactive = cloud.list();
  await vi.waitFor(() => expect(cliReads).toBe(1));
  expect(await cloud.list({ signIn: 'never' })).toEqual([]);
  expect(openSignIn).not.toHaveBeenCalled();
  olderSignIn.open();
  expect(await interactive).toEqual([]);
  expect(openSignIn).toHaveBeenCalledTimes(1);
  expect(cloud.notice()).toContain('was asked to sign in');
});

test.each([
  ['fails', [], 'unavailable', 'not listed'],
  ['cannot reach the Cloud', [wine], 'offline', 'offline'],
] as const)(
  'a newer list that %s after an older list committed commits its own outcome over it, and keeps the older names held under the same sign-in',
  async (label, returned, reach, notice) => {
    const newer = label === 'fails' ? 'fails' : 'offline';
    const { cloud, olderList, newerList, gates } = await twoListsUnderOneSignIn('answers', newer);
    gates.older.open();
    expect(await olderList).toEqual([wine]);
    expect(cloud.complete()).toBe(true);
    gates.newer.open();
    expect(await newerList).toEqual(returned);
    expect(cloud.complete()).toBe(false);
    expect(cloud.notice()).toContain(notice);
    expect(cloud.snapshot?.()).toMatchObject({
      reach,
      brains: [{ backendId: 'cloud-wine', brain: wine }],
    });
  },
  30_000,
);

test('a newer list that fails after an older list’s success committed ends the reuse window, so the next list asks the Cloud again', async () => {
  const { cloud, olderList, newerList, gates, requests } = await twoListsUnderOneSignIn(
    'answers',
    'fails',
    60_000,
  );
  gates.older.open();
  expect(await olderList).toEqual([wine]);
  gates.newer.open();
  expect(await newerList).toEqual([]);
  const before = requests.count;
  await cloud.list({ signIn: 'never' });
  expect(requests.count).toBeGreaterThan(before);
}, 30_000);

test('after the app sign-in moves to another issuer on the same Cloud, the next list asks the Cloud again instead of reusing the earlier one', async () => {
  const door = await frontDoor();
  const home = await pointedHome('ok-cloud-reuse-issuer-');
  const cloud = createCloudBrains({
    listReuseMs: 60_000,
    home,
    readToken: async () => cloudTestToken('app-user'),
    fetch: door.fetchStub,
    openSignIn: async () => false,
  });
  expect(await cloud.list({ signIn: 'never' })).toEqual([wine]);
  expect(await cloud.list({ signIn: 'never' })).toEqual([wine]);
  expect(door.lists.count).toBe(1);
  writeFederatedMcpPointer(home, {
    resource: RESOURCE,
    issuer: 'https://other-issuer.example.com/auth',
    keyringService: 'unused',
  });
  expect(await cloud.list({ signIn: 'never' })).toEqual([wine]);
  expect(door.lists.count).toBe(2);
});

test('a CLI account switch discards a list in flight so the next list asks the Cloud again', async () => {
  const door = await frontDoor();
  const home = await pointedHome('ok-cloud-cli-switch-in-flight-', false);
  const held = opened();
  let reached = false;
  const cloud = createCloudBrains({
    listReuseMs: 60_000,
    home,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      reached = true;
      await held.gate;
      return door.fetchStub(input, init);
    }) as typeof fetch,
    cliSignIn: cliSignInFrom(home),
  });
  await cliLogin(home, RESOURCE);
  const first = cloud.list({ signIn: 'never' });
  await vi.waitFor(() => expect(reached).toBe(true));
  await writeFile(
    cliCloudPointerPath(home),
    JSON.stringify({
      resource: RESOURCE,
      issuer: new URL('/auth', RESOURCE).href,
      keyringService: 'cli-other-account',
    }),
  );
  held.open();
  expect(await first).toEqual([]);
  const before = door.lists.count;
  expect(await cloud.list({ signIn: 'never' })).toEqual([wine]);
  expect(door.lists.count).toBe(before + 1);
}, 30_000);

test('a CLI account switch discards a pending credential read before sending a list', async () => {
  const door = await frontDoor();
  const home = await pointedHome('ok-cloud-cli-switch-in-read-', false);
  const held = opened();
  let reads = 0;
  const cloud = createCloudBrains({
    listReuseMs: 60_000,
    home,
    fetch: door.fetchStub,
    cliSignIn: async () => {
      const pointer = readCliCloudPointer(home);
      reads += 1;
      if (reads === 1) await held.gate;
      return pointer ? { pointer, token: cloudTestToken('cli-user') } : undefined;
    },
  });
  await cliLogin(home, RESOURCE);
  const first = cloud.list({ signIn: 'never' });
  await vi.waitFor(() => expect(reads).toBe(1));
  await writeFile(
    cliCloudPointerPath(home),
    JSON.stringify({
      resource: RESOURCE,
      issuer: new URL('/auth', RESOURCE).href,
      keyringService: 'cli-other-account',
    }),
  );
  const before = door.lists.count;
  held.open();
  expect(await first).toEqual([]);
  expect(door.lists.count).toBe(before);
  expect(await cloud.list({ signIn: 'never' })).toEqual([wine]);
  expect(door.lists.count).toBe(before + 1);
}, 30_000);

test('a list that starts after another committed leaves that outcome, notice included, in place while it runs', async () => {
  let listed: FederatedBrain[] = [];
  const door = await frontDoor(async () => listed);
  const hold = opened();
  let holding = false;
  let reached = false;
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home: await pointedHome('ok-cloud-start-keeps-outcome-'),
    readToken: async () => cloudTestToken('user'),
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (holding) {
        reached = true;
        await hold.gate;
      }
      return door.fetchStub(input, init);
    }) as typeof fetch,
    openSignIn: async () => false,
  });
  expect(await cloud.list()).toEqual([]);
  const notice = cloud.notice();
  expect(notice).toContain('no cloud brains yet');
  listed = [{ id: 'cloud-wine', scope: 'acme', name: 'wine' }];
  holding = true;
  const running = cloud.list({ signIn: 'never' });
  await vi.waitFor(() => expect(reached).toBe(true));
  expect(cloud.notice()).toBe(notice);
  expect(cloud.complete()).toBe(true);
  expect(cloud.snapshot?.()).toMatchObject({ reach: 'online' });
  hold.open();
  expect(await running).toEqual([wine]);
  expect(cloud.notice()).toBeUndefined();
}, 30_000);

test.each([
  ['fails', [], 'unavailable'],
  ['cannot reach the Cloud', [wine], 'offline'],
] as const)(
  'a newer list that %s while an older one is in flight returns the same brains to both callers',
  async (label, returned, reach) => {
    const door = await frontDoor();
    const dead = `http://127.0.0.1:${await refusedPort()}/mcp`;
    const gates = { older: opened(), newer: opened() };
    const reached = { older: false, newer: false };
    let reads = 0;
    const cloud = createCloudBrains({
      listReuseMs: 0,
      home: await pointedHome('ok-cloud-shared-failure-'),
      readToken: async () => {
        reads += 1;
        return reads === 1
          ? cloudTestToken('app-user', 'first')
          : reads === 2
            ? cloudTestToken('app-user', 'older')
            : cloudTestToken('app-user', 'newer');
      },
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
        const authorization = headers.get('authorization');
        if (authorization === `Bearer ${cloudTestToken('app-user', 'older')}`) {
          reached.older = true;
          await gates.older.gate;
        }
        if (authorization === `Bearer ${cloudTestToken('app-user', 'newer')}`) {
          reached.newer = true;
          await gates.newer.gate;
          return label === 'fails' ? new Response('busy', { status: 500 }) : fetch(dead, init);
        }
        return door.fetchStub(input, init);
      }) as typeof fetch,
      openSignIn: async () => false,
    });
    expect(await cloud.list()).toEqual([wine]);
    const olderList = cloud.list({ signIn: 'never' });
    await vi.waitFor(() => expect(reached.older).toBe(true));
    const newerList = cloud.list({ signIn: 'never' });
    await vi.waitFor(() => expect(reached.newer).toBe(true));
    gates.newer.open();
    expect(await newerList).toEqual(returned);
    gates.older.open();
    expect(await olderList).toEqual(returned);
    expect(cloud.snapshot?.()).toMatchObject({
      reach,
      brains: [{ backendId: 'cloud-wine', brain: wine }],
    });
  },
  30_000,
);

test('a list overtaken by one that committed under an app sign-in that has since moved returns no brains', async () => {
  const cliDoor = await frontDoor();
  const appDoor = await frontDoor(async () => [
    { id: 'cloud-beer', scope: 'other-acct', name: 'beer' },
  ]);
  const held = opened();
  let cliReached = false;
  const home = await pointedHome('ok-cloud-overtaken-moved-', false);
  await cliLogin(home, RESOURCE);
  let appToken: string | undefined;
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
      if (headers.get('authorization') !== `Bearer ${cloudTestToken('cli-user')}`)
        return appDoor.fetchStub(input, init);
      cliReached = true;
      await held.gate;
      return cliDoor.fetchStub(input, init);
    }) as typeof fetch,
    readToken: async () => appToken,
    openSignIn: async () => false,
    cliSignIn: cliSignInFrom(home),
  });
  const older = cloud.list({ signIn: 'never' });
  await vi.waitFor(() => expect(cliReached).toBe(true));
  pointTo(home, RESOURCE);
  appToken = cloudTestToken('app-user');
  expect(await cloud.list({ signIn: 'never' })).toHaveLength(1);
  pointTo(home, OTHER_RESOURCE);
  held.open();
  expect(await older).toEqual([]);
  expect(cloud.snapshot?.()).toMatchObject({ brains: [] });
}, 30_000);

const promptHeld = (opens: boolean) => {
  const prompt = opened();
  const state = { asked: false };
  const openSignIn = async () => {
    state.asked = true;
    await prompt.gate;
    return opens;
  };
  return { prompt, state, openSignIn };
};

test('an interactive list whose sign-in prompt opens after a newer list committed under a CLI sign-in leaves that online outcome as it is', async () => {
  const door = await frontDoor();
  const home = await pointedHome('ok-cloud-prompt-after-cli-', false);
  const { prompt, state, openSignIn } = promptHeld(true);
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home,
    fetch: door.fetchStub,
    openSignIn,
    cliSignIn: cliSignInFrom(home),
  });
  const interactive = cloud.list();
  await vi.waitFor(() => expect(state.asked).toBe(true));
  await cliLogin(home, RESOURCE);
  expect(await cloud.list({ signIn: 'never' })).toEqual([wine]);
  prompt.open();
  expect(await interactive).toEqual([wine]);
  expect(cloud.notice()).toBeUndefined();
  expect(cloud.complete()).toBe(true);
}, 30_000);

test('an interactive list whose sign-in prompt opens after the user finished signing in leaves the newer list’s notice', async () => {
  const home = await pointedHome('ok-cloud-prompt-after-sign-in-', false);
  const { prompt, state, openSignIn } = promptHeld(true);
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home,
    openSignIn,
  });
  const interactive = cloud.list();
  await vi.waitFor(() => expect(state.asked).toBe(true));
  expect(await cloud.list({ signIn: 'never' })).toEqual([]);
  const notice = cloud.notice();
  expect(notice).toContain('is not signed in');
  writeFederatedMcpPointer(home, {
    resource: RESOURCE,
    issuer: 'https://cloud.example.com/auth',
    keyringService: 'unused',
  });
  prompt.open();
  expect(await interactive).toEqual([]);
  expect(cloud.notice()).toBe(notice);
});

test('an interactive list whose sign-in prompt could not open leaves the newer list’s notice', async () => {
  const home = await pointedHome('ok-cloud-prompt-failed-', false);
  const { prompt, state, openSignIn } = promptHeld(false);
  const cloud = createCloudBrains({
    listReuseMs: 0,
    home,
    openSignIn,
  });
  const interactive = cloud.list();
  await vi.waitFor(() => expect(state.asked).toBe(true));
  expect(await cloud.list({ signIn: 'never' })).toEqual([]);
  const notice = cloud.notice();
  prompt.open();
  expect(await interactive).toEqual([]);
  expect(cloud.notice()).toBe(notice);
  expect(notice).not.toContain('was asked to sign in');
});

test.for([
  { outcome: 'confirmed', confirms: true },
  { outcome: 'confirmed while the sign-in changed', confirms: true },
  { outcome: 'refused', confirms: false },
  { outcome: 'unavailable', confirms: false },
] as const)(
  'a delete call Cloud answers as $outcome reports the brain deleted: $confirms',
  async ({ outcome, confirms }) => {
    const brainId = 'brn_01m9vht5hheccsq2g7kt50t2eb';
    const door = await frontDoor(async () => [{ id: brainId, scope: 'acme', name: 'wine' }]);
    const deleted: string[] = [];
    let deleting = false;
    const cloud = createCloudBrains({
      home: await pointedHome('ok-cloud-deletion-'),
      readToken: async () => cloudTestToken('user'),
      openSignIn: async () => false,
      onBrainDeleted: (brainUrl) => deleted.push(brainUrl),
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (deleting && outcome === 'unavailable') return new Response(null, { status: 503 });
        if (deleting && outcome === 'refused') return brainNotFound();
        const answer = await door.fetchStub(input, init);
        if (deleting && outcome === 'confirmed while the sign-in changed') cloud.forget();
        return answer;
      }) as typeof fetch,
    });
    const [brain] = await cloud.list();
    if (brain === undefined) throw new Error('Expected a listed brain');
    await cloud.call(brain, exec());
    expect(deleted).toEqual([]);
    deleting = true;
    const result = await cloud.call(brain, {
      ...exec(),
      tool: 'brains',
      readOnly: false,
      arguments: { op: { kind: 'delete' } },
    });
    expect(result.isError === true).toBe(!confirms);
    expect(deleted).toEqual(confirms ? [`https://cloud.example.com/brains/${brainId}`] : []);
  },
);
