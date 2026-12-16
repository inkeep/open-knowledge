import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudAuthError } from '@inkeep/openknowledge-core/cloud-auth';
import { writeFederatedMcpPointer } from '@inkeep/openknowledge-core/server';
import type { LocalBrainEntry } from '@inkeep/openknowledge-local-brain';
import { resolveFederated } from '@inkeep/openknowledge-server/brain-forwarding';
import {
  type FederatedBrain,
  type FederatedBrains,
  loadFederatedMcpFetch,
} from '@inkeep/openknowledge-server/brain-mcp';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { writeSyncedFolderRegistry } from '../../brain/synced-folder-registry.test-helper.ts';
import { PRE_RENAME_NPM_PACKAGE } from '../../npm-package.ts';
import { cloudTestToken } from './cloud-token.test-helper.ts';
import type { AskStartingPlace } from './federated-brains.ts';
import { createGatewayBrains } from './gateway-brains.ts';
import { createLocalBrains } from './local-brains.ts';
import { createCloudBrains } from './sqlite-bridge/cloud.ts';
import type { StartingPlace } from './starting-place.ts';

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function cloudFrontDoor(catalog: readonly FederatedBrain[]) {
  const serve = await loadFederatedMcpFetch('0.0.0');
  const lists = { count: 0 };
  const skillsHints: unknown[] = [];
  const send = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = (await request.clone().json()) as {
      method?: string;
      params?: { name?: string; _meta?: Record<string, unknown> };
    };
    if (body.method === 'tools/call' && body.params?.name === 'brains') lists.count += 1;
    else if (body.method === 'tools/call')
      skillsHints.push(body.params?._meta?.['ai.openknowledge/skillsHint']);
    return serve(request, body, {
      list: async () => [...catalog],
      call: async () => ({ content: [] }),
    });
  }) as typeof fetch;
  return { send, lists, skillsHints };
}

async function backgroundHostView(
  catalog: readonly FederatedBrain[],
  startingPlace?: AskStartingPlace,
  signInReadable: () => boolean = () => true,
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-gateway-cloud-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  writeFederatedMcpPointer(root, {
    resource: 'https://cloud.example.com/mcp',
    issuer: 'https://cloud.example.com/auth',
    keyringService: 'openknowledge-cloud-host',
  });
  const directory = join(root, 'projects', 'notes');
  mkdirSync(directory, { recursive: true });
  const notes: LocalBrainEntry = {
    kind: 'imported',
    scope: 'this-device',
    alias: 'notes',
    projectId: 'id-notes',
    directory,
    databasePath: join(directory, 'project.sqlite'),
    contentRoot: directory,
    projectRoot: directory,
    lockDir: join(directory, 'local'),
  };
  const listLocalBrains = vi.fn(() => [notes]);
  const door = await cloudFrontDoor(catalog);
  const cloud = createCloudBrains({
    home: root,
    fetch: door.send,
    readToken: async () => (signInReadable() ? cloudTestToken('user') : undefined),
    openSignIn: async () => false,
  });
  const callerScopes: (AbortSignal | undefined)[] = [];
  const brains = createGatewayBrains({
    local: createLocalBrains({
      discover: listLocalBrains,
      keepalive: false,
      log: () => undefined,
    }),
    discover: listLocalBrains,
    stateRoot: root,
    cloud: {
      ...cloud,
      call: (brain, call, callOptions) => {
        callerScopes.push(callOptions?.callerScope);
        return cloud.call(brain, call, callOptions);
      },
    },
    deferRemoteCatalog: true,
    ...(startingPlace === undefined ? {} : { startingPlace }),
  });
  cleanups.push(() => brains.close());
  return {
    root,
    projects: brains,
    view: brains.brainsFor({ cwd: root, connectionId: 'agent' }),
    listLocalBrains,
    door,
    callerScopes,
  };
}

test('a Cloud brain named by scope/name resolves from the online catalog without listing local brains, and a miss still lists them', async () => {
  const { view, listLocalBrains, door } = await backgroundHostView([
    { id: 'cloud-wine', scope: 'acme', name: 'wine' },
  ]);

  expect(await resolveFederated(view, 'acme/wine')).toEqual({
    ok: true,
    project: {
      id: 'cloud:acme/wine',
      projectId: 'cloud-wine',
      scope: 'acme',
      name: 'wine',
      displayName: 'wine',
    },
  });
  expect(door.lists.count).toBe(1);
  expect(listLocalBrains).not.toHaveBeenCalled();

  expect(await resolveFederated(view, 'acme/gone')).toMatchObject({
    ok: false,
    error: {
      code: 'unknown-brain',
      message: expect.stringContaining('Use one of: acme/wine, this-device/notes.'),
    },
  });
  expect(listLocalBrains).toHaveBeenCalled();
});

test('two online Cloud brains listed under one scope/name stay ambiguous', async () => {
  const { view } = await backgroundHostView([
    { id: 'cloud-wine-1', scope: 'acme', name: 'wine' },
    { id: 'cloud-wine-2', scope: 'acme', name: 'wine' },
  ]);

  expect(await resolveFederated(view, 'acme/wine')).toMatchObject({
    ok: false,
    error: { code: 'ambiguous-brain' },
  });
});

test('a Cloud brain resolved before the starting folder is checked waits for that check, so the first answer carries its notice', async () => {
  const place = Promise.withResolvers<StartingPlace | undefined>();
  const {
    root,
    projects: brains,
    view,
    door,
  } = await backgroundHostView([{ id: 'cloud-wine', scope: 'acme', name: 'wine' }], {
    ask: () => place.promise,
    generation: () => 'bindings',
  });
  expect(
    await resolveFederated(brains.brainsFor({ connectionId: 'catalog' }), 'acme/wine'),
  ).toMatchObject({ ok: true });

  const answered = resolveFederated(view, 'acme/wine').then((resolution) => ({
    resolution,
    notices: view.takeNotices?.() ?? [],
  }));
  await new Promise((resolve) => setImmediate(resolve));
  const drafts = join(root, 'drafts');
  place.resolve({ cwd: root, unimported: drafts });

  const { resolution, notices } = await answered;
  expect(resolution).toMatchObject({ ok: true, project: { id: 'cloud:acme/wine' } });
  expect(door.lists.count).toBe(1);
  expect(notices).toContainEqual(
    expect.stringContaining(`${drafts} is not one of your brains yet.`),
  );
});

async function agentConnectedTo(view: FederatedBrains) {
  const serve = await loadFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient(
    'https://gateway.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return serve(request, await request.clone().json(), view);
    },
    { era: 'modern' },
  );
  cleanups.push(() => client.close());
  return client;
}

test('a Cloud call from a folder not synced with that brain attaches the skills hint without listing local brains, and one from its synced folder still checks them', async () => {
  const {
    root,
    projects: brains,
    listLocalBrains,
    door,
  } = await backgroundHostView([{ id: 'cloud-wine', scope: 'acme', name: 'wine' }]);
  const synced = join(root, 'Wine');
  mkdirSync(synced);
  writeSyncedFolderRegistry(root, [
    { folder: synced, projectUrl: 'https://cloud.example.com/projects/cloud-wine' },
  ]);
  const exec = { name: 'exec', arguments: { command: 'ls', brain: 'acme/wine' } };

  const elsewhere = await agentConnectedTo(brains.brainsFor({ cwd: root, connectionId: 'a' }));
  await elsewhere.callTool(exec);
  expect(door.skillsHints).toEqual([{ kind: 'attach' }]);
  expect(listLocalBrains).not.toHaveBeenCalled();

  const inside = await agentConnectedTo(brains.brainsFor({ cwd: synced, connectionId: 'b' }));
  await inside.callTool(exec);
  expect(door.skillsHints).toEqual([{ kind: 'attach' }, { kind: 'omit', reason: 'folder-bound' }]);
  expect(listLocalBrains).toHaveBeenCalled();
});

test('a Cloud call from a local brain inside that Cloud brain synced folder attaches the skills hint', async () => {
  const {
    root,
    projects: brains,
    door,
  } = await backgroundHostView([{ id: 'cloud-wine', scope: 'acme', name: 'wine' }]);
  writeSyncedFolderRegistry(root, [
    { folder: join(root, 'projects'), projectUrl: 'https://cloud.example.com/projects/cloud-wine' },
  ]);

  const nested = await agentConnectedTo(
    brains.brainsFor({ cwd: join(root, 'projects', 'notes'), connectionId: 'nested' }),
  );
  await nested.callTool({ name: 'exec', arguments: { command: 'ls', brain: 'acme/wine' } });
  expect(door.skillsHints).toEqual([{ kind: 'attach' }]);
});

const brainlessExec = { name: 'exec', arguments: { command: 'ls' } };

describe('an agent whose default Cloud brain one unreadable sign-in leaves unresolved', () => {
  test.each([
    {
      defaultFrom: 'the synced folder it started in',
      scope: (root: string) => {
        const synced = join(root, 'Wine');
        mkdirSync(synced);
        writeSyncedFolderRegistry(root, [
          { folder: synced, projectUrl: 'https://cloud.example.com/projects/cloud-wine' },
        ]);
        return { cwd: synced, connectionId: 'agent' };
      },
    },
    {
      defaultFrom: 'its --brain pin',
      scope: () => ({ pinned: 'acme/wine', connectionId: 'agent' }),
    },
  ])(
    'keeps its caller scope when the default from $defaultFrom comes back as the same brain',
    async ({ scope }) => {
      let readable = true;
      const {
        root,
        projects: brains,
        callerScopes,
      } = await backgroundHostView(
        [{ id: 'cloud-wine', scope: 'acme', name: 'wine' }],
        undefined,
        () => readable,
      );
      const view = brains.brainsFor(scope(root));
      const agent = await agentConnectedTo(view);

      await agent.callTool(brainlessExec);
      expect(callerScopes).toHaveLength(1);
      const [first] = callerScopes;
      expect(first).toBeInstanceOf(AbortSignal);

      readable = false;
      await view.list({ fresh: true });
      expect(await view.current?.()).toBeUndefined();

      readable = true;
      await agent.callTool(brainlessExec);
      expect(callerScopes).toHaveLength(2);
      expect(first?.aborted).toBe(false);
      expect(callerScopes[1]).toBe(first);
    },
  );

  test('retires its caller scope when the default comes back as a different brain', async () => {
    let readable = true;
    const catalog: FederatedBrain[] = [{ id: 'cloud-wine', scope: 'acme', name: 'wine' }];
    const { projects: brains, callerScopes } = await backgroundHostView(
      catalog,
      undefined,
      () => readable,
    );
    const view = brains.brainsFor({ pinned: 'acme/wine', connectionId: 'agent' });
    const agent = await agentConnectedTo(view);

    await agent.callTool(brainlessExec);
    expect(callerScopes).toHaveLength(1);
    const [first] = callerScopes;
    expect(first).toBeInstanceOf(AbortSignal);

    readable = false;
    await view.list({ fresh: true });
    expect(await view.current?.()).toBeUndefined();

    catalog.splice(0, 1, { id: 'cloud-wine-recreated', scope: 'acme', name: 'wine' });
    readable = true;
    await agent.callTool(brainlessExec);
    expect(callerScopes).toHaveLength(2);
    expect(first?.aborted).toBe(true);
    expect(callerScopes[1]).toBeInstanceOf(AbortSignal);
    expect(callerScopes[1]).not.toBe(first);
    expect(callerScopes[1]?.aborted).toBe(false);
  });
});

const migrationGuide = 'https://openknowledge.com/docs/migrate/v0-to-v1';
const listBrains = { name: 'brains', arguments: { op: { kind: 'list' } } };

async function upgradingGateway(
  signedIn: boolean,
  catalog: readonly FederatedBrain[] | 'offline' | 'unavailable' | 'needs-renewal' = [],
) {
  const home = mkdtempSync(join(tmpdir(), 'ok-upgrade-'));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, '.ok'));
  writeFileSync(join(home, '.ok/config.yml'), '');
  if (signedIn) {
    writeFederatedMcpPointer(home, {
      resource: 'https://cloud.example.com/mcp',
      issuer: 'https://cloud.example.com/auth',
      keyringService: 'openknowledge-cloud-host',
    });
  }
  const door = await cloudFrontDoor(typeof catalog === 'string' ? [] : catalog);
  const cloud = createCloudBrains({
    home,
    fetch: door.send,
    readToken: async () => {
      if (catalog === 'offline') throw new CloudAuthError('cloud-unreachable', 'offline');
      if (catalog === 'unavailable')
        throw new CloudAuthError('cloud-incompatible', 'update required');
      if (catalog === 'needs-renewal') return undefined;
      return cloudTestToken('user');
    },
    openSignIn: async () => false,
  });
  const release = Promise.withResolvers<void>();
  const discover = () => [];
  const pending: Promise<FederatedBrain[]>[] = [];
  const gateway = createGatewayBrains({
    local: createLocalBrains({ discover, keepalive: false }),
    discover,
    stateRoot: join(home, '.openknowledge'),
    deferRemoteCatalog: true,
    cloud: {
      ...cloud,
      list(options) {
        const work = release.promise.then(() => cloud.list(options));
        pending.push(work);
        return work;
      },
    },
  });
  const settle = async () => {
    release.resolve();
    await Promise.all(pending);
  };
  cleanups.push(() => gateway.close(), settle);
  const view = gateway.brainsFor({ connectionId: 'agent' });
  return { agent: await agentConnectedTo(view), view, cloud, settle };
}

test('the first signed-out gateway list offers v0 guidance while Cloud is loading', async () => {
  const { agent, cloud, view } = await upgradingGateway(false);
  const reply = await agent.callTool(listBrains);
  expect(cloud.settled()).toBeUndefined();
  expect(reply.structuredContent).toMatchObject({
    brains: [],
    notices: expect.arrayContaining([
      expect.stringContaining('still loading'),
      expect.stringContaining(migrationGuide),
      expect.stringContaining(`npx -y ${PRE_RENAME_NPM_PACKAGE}@0 mcp --no-bundle-proxy`),
    ]),
  });
  expect(view.notices?.('acme/wiki')).toEqual(view.takeNotices?.());
});

test.each([0, 1])(
  'signed-in v0 guidance waits for an online catalog with %i brains',
  async (count) => {
    const catalog = count === 0 ? [] : [{ id: 'cloud-wine', scope: 'acme', name: 'wine' }];
    const { agent, cloud, settle } = await upgradingGateway(true, catalog);
    const first = await agent.callTool(listBrains);
    expect(cloud.settled()).toBeUndefined();
    expect(first.structuredContent?.notices).toContainEqual(
      expect.stringContaining('still loading'),
    );
    expect(first.structuredContent?.notices).not.toContainEqual(
      expect.stringContaining(migrationGuide),
    );
    await settle();
    expect(cloud.settled()?.reach).toBe('online');
    const next = await agent.callTool(listBrains);
    expect(next.structuredContent?.brains).toHaveLength(count);
    if (count === 0)
      expect(next.structuredContent?.notices).toContainEqual(
        expect.stringContaining(migrationGuide),
      );
    else
      expect(next.structuredContent?.notices ?? []).not.toContainEqual(
        expect.stringContaining(migrationGuide),
      );
  },
);

test.each(['offline', 'unavailable'] as const)(
  'an %s catalog cannot establish v0 migration eligibility',
  async (reach) => {
    const { agent, cloud, settle, view } = await upgradingGateway(true, reach);
    await agent.callTool(listBrains);
    await settle();
    expect(cloud.settled()?.reach).toBe(reach);
    expect(view.notices?.()).not.toContainEqual(expect.stringContaining(migrationGuide));
  },
);

test('a Cloud sign-in that needs renewing is not an empty Cloud library', async () => {
  const { agent, cloud, settle } = await upgradingGateway(true, 'needs-renewal');
  await agent.callTool(listBrains);
  await settle();
  expect(cloud.settled()?.reach).toBe('signed-out');
  const reply = await agent.callTool(listBrains);
  expect(reply.structuredContent?.notices).toContainEqual(
    expect.stringContaining('needs renewing'),
  );
  expect(reply.structuredContent?.notices).not.toContainEqual(
    expect.stringContaining(migrationGuide),
  );
});

test('a first unresolved gateway exec includes the v0 migration routes', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ok-empty-gateway-'));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, 'notes');
  mkdirSync(join(cwd, '.ok'), { recursive: true });
  const discover = () => [];
  const gateway = createGatewayBrains({
    local: createLocalBrains({ discover, keepalive: false }),
    discover,
    stateRoot: join(home, '.openknowledge'),
  });
  cleanups.push(() => gateway.close());
  const agent = await agentConnectedTo(gateway.brainsFor({ cwd }));
  const result = await agent.callTool(brainlessExec);
  expect(result.structuredContent).toMatchObject({
    error: { code: 'brain-required', message: expect.stringContaining(migrationGuide) },
  });
  expect(result.structuredContent).toMatchObject({
    error: {
      message: expect.stringContaining(`npx -y ${PRE_RENAME_NPM_PACKAGE}@0 mcp --no-bundle-proxy`),
    },
  });
});
