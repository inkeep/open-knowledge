import { readFileSync } from 'node:fs';
import type { MenuBarReply } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { inProcessHost } from '../../brain-checks/brain-checks.test-helper.ts';
import { createHostHome, freePort, type HostHome } from '../testing/host-process.test-helper.ts';

type ListedBrain = { id: string; name: string; qualifiedName: string };

const apiToken = vi.hoisted(() => ({
  fail: 'discovery-failed' as string | null,
  asked: 0,
  answered: Promise.resolve(),
}));
type CloudAnsweredError = { code: string; message: string; retryable: boolean };

const account = vi.hoisted(() => ({
  status: 'unknown' as 'signed-in' | 'signed-out' | 'unknown',
  listeners: [] as ((origin: string, signedIn: boolean) => void)[],
}));

const cloudList = vi.hoisted(() => ({
  projects: [] as ListedBrain[] | string,
  error: undefined as CloudAnsweredError | undefined,
}));

vi.mock('../auth/host-auth.ts', async (importOriginal) => ({
  hostCloudOrigin: (await importOriginal<typeof import('../auth/host-auth.ts')>()).hostCloudOrigin,
  startHostCloudAuth: async () => ({
    trustedOrigin: 'https://cloud.example',
    frontDoor: {
      onAccountChange: (listener: (origin: string, signedIn: boolean) => void) => {
        account.listeners.push(listener);
        return () => undefined;
      },
      accountStatus: async () => account.status,
      onSignedInAccountChange: () => () => undefined,
      apiToken: async () => {
        apiToken.asked++;
        await apiToken.answered;
        if (apiToken.fail === null)
          return { kind: 'token' as const, token: { accessToken: 'token' } };
        throw Object.assign(new Error(`account token failed (${apiToken.fail})`), {
          code: apiToken.fail,
        });
      },
    },
    cloudReachable: async () => ({ reachable: true }),
    keyringService: 'test',
    handlers: {},
    connectionClosed: () => undefined,
    tokenSocket: undefined,
    passedOver: [],
    close: async () => undefined,
  }),
}));

vi.mock('@inkeep/openknowledge-server/brain-mcp', async (importOriginal) => {
  const original = await importOriginal<typeof import('@inkeep/openknowledge-server/brain-mcp')>();
  return {
    ...original,
    loadFederatedTools: async () => ({
      ...(await original.loadFederatedTools()),
      forwardToolCall: async () => ({
        structuredContent:
          cloudList.error === undefined
            ? { brains: cloudList.projects }
            : { error: cloudList.error },
      }),
    }),
  };
});

const { runBackgroundHost } = await import('./run-host.ts');
const { menuViewSchema } = await import('../../commands/ps.ts');
const { connectControlSocket, writeFederatedMcpPointer } = await import(
  '@inkeep/openknowledge-core/server'
);

type Client = Awaited<ReturnType<typeof connectControlSocket>>;
type CloudState = {
  fail: string | null;
  projects: ListedBrain[] | string;
  error?: CloudAnsweredError;
};

const RETRYING = 'unknown · 0 · unavailable';
const ONE_LISTED = 'online · 1 · online';
const TWO_LISTED = 'online · 2 · online';
const OFFLINE = 'offline · 0 · offline';
const ONE_BRAIN = [{ id: 'p-1', name: 'handbook', qualifiedName: 'acme/handbook' }];
const TWO_BRAINS = [...ONE_BRAIN, { id: 'p-2', name: 'runbooks', qualifiedName: 'acme/runbooks' }];

let hostHome: HostHome;
let host: Awaited<ReturnType<typeof runBackgroundHost>> | undefined;
let releaseCloud: () => void = () => undefined;
const clients: Client[] = [];

beforeEach(() => {
  hostHome = createHostHome();
  apiToken.fail = 'discovery-failed';
  apiToken.asked = 0;
  apiToken.answered = Promise.resolve();
  cloudList.projects = [];
  cloudList.error = undefined;
  account.status = 'unknown';
  account.listeners = [];
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(async () => {
  vi.useRealTimers();
  releaseCloud();
  for (const client of clients.splice(0)) client.close();
  if (host && host !== 'already-running') await host.stop('stop');
  host = undefined;
  hostHome.remove();
});

const setCloud = (state: CloudState) => {
  apiToken.fail = state.fail;
  cloudList.projects = state.projects;
  cloudList.error = state.error;
};

const holdCloudAnswers = () => {
  ({ promise: apiToken.answered, resolve: releaseCloud } = Promise.withResolvers<void>());
  return apiToken.asked;
};

const cloudState = async (client: Client, menuOpen = true) => {
  const view = (await client.request('menu-view', { menuOpen })) as {
    reach: string;
    cloud: readonly unknown[];
  };
  const { cloudReach } = (await client.request('status')) as { cloudReach: string };
  return `${view.reach} · ${view.cloud.length} · ${cloudReach}`;
};

async function startHostAtLogin() {
  writeFederatedMcpPointer(hostHome.home, {
    resource: 'https://cloud.example/mcp',
    issuer: 'https://cloud.example/auth',
    keyringService: 'test',
  });
  host = await runBackgroundHost({
    kind: 'app',
    trigger: 'login',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'cloud',
    port: await freePort(),
    bundlePath: null,
  });
  if (host === 'already-running') throw new Error('a host was already running');
  const probe = await connectControlSocket(host.paths.controlSocketPath, {
    client: 'cli',
    version: 'test',
  });
  clients.push(probe);
  return {
    socketPath: host.paths.controlSocketPath,
    hostCloud: () => cloudState(probe),
  };
}

async function connectMenu(socketPath: string) {
  const client = await connectControlSocket(socketPath, { client: 'tray', version: 'test' });
  clients.push(client);
  const eventRefreshes = new Set<Promise<void>>();
  const menu = {
    cloud: '',
    connected: Promise.resolve(),
    async load(menuOpen: boolean) {
      try {
        menu.cloud = await cloudState(client, menuOpen);
      } catch (error) {
        menu.cloud = `menu-view failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    },
    refresh: () => menu.load(true),
    async quiet() {
      await client.request('status');
      await Promise.all(eventRefreshes);
    },
  };
  await client.subscribe(['folders', 'menu'], (_topic, event) => {
    if (event.kind === 'stopping') return;
    const refresh: Promise<void> = menu.load(false).finally(() => eventRefreshes.delete(refresh));
    eventRefreshes.add(refresh);
  });
  menu.connected = menu.refresh();
  return menu;
}

test('a Cloud list that failed at login is tried again within a minute, not five', async () => {
  writeFederatedMcpPointer(hostHome.home, {
    resource: 'https://cloud.example/mcp',
    issuer: 'https://cloud.example/auth',
    keyringService: 'test',
  });
  host = await runBackgroundHost({
    kind: 'app',
    trigger: 'login',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'cloud',
    port: await freePort(),
    bundlePath: null,
  });
  if (host === 'already-running') throw new Error('a host was already running');
  const client = await connectControlSocket(host.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  const cloud = async () => cloudState(client);

  await vi.waitFor(async () => expect(await cloud()).toBe(RETRYING));

  apiToken.fail = 'cloud-unreachable';
  vi.setSystemTime(Date.now() + 61_000);
  await vi.waitFor(async () => expect(await cloud()).toBe(OFFLINE), { timeout: 3_000 });
  client.close();
}, 40_000);

test.each([
  {
    change: 'a failed list recovers with a project',
    before: { fail: 'discovery-failed', projects: [] },
    beforeCloud: RETRYING,
    after: { fail: null, projects: ONE_BRAIN },
    laterMs: 3 * 60_000,
    afterCloud: ONE_LISTED,
    logged: 'cloud project list changed: unavailable -> online, 1 project(s)',
  },
  {
    change: 'a failed list finds Cloud offline',
    before: { fail: 'discovery-failed', projects: [] },
    beforeCloud: RETRYING,
    after: { fail: 'cloud-unreachable', projects: [] },
    laterMs: 61_000,
    afterCloud: OFFLINE,
    logged: 'cloud project list changed: unavailable -> offline, 0 project(s)',
  },
  {
    change: 'a listed account gains a project',
    before: { fail: null, projects: ONE_BRAIN },
    beforeCloud: ONE_LISTED,
    after: { fail: null, projects: TWO_BRAINS },
    laterMs: 5 * 60_000 + 1_000,
    afterCloud: TWO_LISTED,
    logged: 'cloud project list changed: online -> online, 2 project(s)',
  },
])(
  'an open menu shows the Cloud list it started once that list settles ($change)',
  async ({ before, beforeCloud, after, laterMs, afterCloud, logged }) => {
    setCloud(before);
    const { socketPath, hostCloud } = await startHostAtLogin();
    const menu = await connectMenu(socketPath);
    await vi.waitFor(async () => expect(await hostCloud()).toBe(beforeCloud), {
      timeout: 5_000,
    });
    await menu.connected;
    await menu.quiet();

    setCloud(after);
    const asked = holdCloudAnswers();
    vi.setSystemTime(Date.now() + laterMs);
    void menu.refresh();
    await vi.waitFor(() => expect(apiToken.asked).toBeGreaterThan(asked), { timeout: 5_000 });
    await menu.quiet();
    releaseCloud();

    await vi.waitFor(async () => expect(await hostCloud()).toBe(afterCloud), {
      timeout: 5_000,
    });
    await vi.waitFor(() => expect(menu.cloud).toBe(afterCloud), { timeout: 5_000 });
    if (typeof host !== 'object') throw new Error('the host did not start');
    const { logPath } = host.paths;
    await vi.waitFor(() => expect(readFileSync(logPath, 'utf8')).toContain(logged), {
      timeout: 5_000,
    });
    expect(readFileSync(logPath, 'utf8')).not.toMatch(/handbook|runbooks|p-1|p-2/);
  },
  40_000,
);

test.each([
  {
    outcome: 'finds a project',
    cloud: { fail: null, projects: ONE_BRAIN },
    settledCloud: ONE_LISTED,
  },
  {
    outcome: 'cannot be read',
    cloud: { fail: 'discovery-failed', projects: [] },
    settledCloud: RETRYING,
  },
])(
  'a menu shows the first Cloud list its first open started once that list settles (the list $outcome)',
  async ({ cloud, settledCloud }) => {
    setCloud(cloud);
    const { socketPath, hostCloud } = await startHostAtLogin();
    const asked = holdCloudAnswers();
    const menu = await connectMenu(socketPath);
    await vi.waitFor(() => expect(apiToken.asked).toBeGreaterThan(asked), { timeout: 5_000 });
    await menu.quiet();
    releaseCloud();

    await vi.waitFor(async () => expect(await hostCloud()).toBe(settledCloud), {
      timeout: 5_000,
    });
    await vi.waitFor(() => expect(menu.cloud).toBe(settledCloud), { timeout: 5_000 });
  },
  40_000,
);

test.each([
  {
    failure: 'the account broker is briefly down',
    cloud: { fail: 'discovery-failed', projects: [] },
    retriedAfter30s: true,
  },
  {
    failure: 'Cloud needs a newer app',
    cloud: { fail: 'cloud-incompatible', projects: [] },
    retriedAfter30s: false,
  },
  {
    failure: 'Cloud sent a project list this version cannot read',
    cloud: { fail: null, projects: 'not a project list' },
    retriedAfter30s: false,
  },
  {
    failure: 'Cloud answers that retrying will help',
    cloud: {
      fail: null,
      projects: [],
      error: { code: 'cloud-unavailable', message: 'Cloud is busy.', retryable: true },
    },
    retriedAfter30s: true,
  },
  {
    failure: 'Cloud answers that retrying will not help',
    cloud: {
      fail: null,
      projects: [],
      error: { code: 'forbidden', message: 'This account cannot list projects.', retryable: false },
    },
    retriedAfter30s: false,
  },
])(
  'a menu view lists Cloud again 30 s after a failure only when retrying can help ($failure)',
  async ({ cloud, retriedAfter30s }) => {
    setCloud(cloud);
    const { hostCloud } = await startHostAtLogin();
    await vi.waitFor(async () => expect(await hostCloud()).toBe(RETRYING), { timeout: 5_000 });
    const failedAt = Date.now();
    const askedAtFailure = apiToken.asked;
    expect(askedAtFailure).toBeGreaterThan(0);

    vi.setSystemTime(failedAt + 31_000);
    expect(await hostCloud()).toBe(RETRYING);
    expect(apiToken.asked > askedAtFailure).toBe(retriedAfter30s);

    const askedBeforeFiveMinutes = apiToken.asked;
    vi.setSystemTime(failedAt + 5 * 60_000 + 31_000);
    expect(await hostCloud()).toBe(RETRYING);
    expect(apiToken.asked).toBeGreaterThan(askedBeforeFiveMinutes);
  },
  40_000,
);

test('the menu follows the account the app reads: signing in with no account event shows Cloud brains on the first open after the 30 s recheck, not five minutes later', async () => {
  setCloud({ fail: null, projects: ONE_BRAIN });
  account.status = 'signed-out';
  host = await runBackgroundHost({
    kind: 'app',
    trigger: 'login',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'cloud',
    port: await freePort(),
    bundlePath: null,
  });
  if (host === 'already-running') throw new Error('a host was already running');
  const menu = await connectMenu(host.paths.controlSocketPath);
  await menu.connected;
  await vi.waitFor(
    async () => {
      await menu.refresh();
      expect(menu.cloud).toMatch(/^signed-out · 0 · /);
    },
    { timeout: 5_000 },
  );
  await menu.quiet();

  writeFederatedMcpPointer(hostHome.home, {
    resource: 'https://cloud.example/mcp',
    issuer: 'https://cloud.example/auth',
    keyringService: 'test',
  });
  account.status = 'signed-in';
  vi.setSystemTime(Date.now() + 31_000);
  await vi.waitFor(
    async () => {
      await menu.refresh();
      expect(menu.cloud).toBe(ONE_LISTED);
    },
    { timeout: 5_000 },
  );
}, 40_000);

test('a menu view carries no menu layout even when asked for one, and the menu bar’s own reply carries only the rows it reads, so an account the uncapped brains submenu admits fits in one reply either way', async () => {
  setCloud({
    fail: null,
    projects: Array.from({ length: 600 }, (_, index) => ({
      id: `p-${index}`,
      name: `handbook-and-runbooks-${index}`,
      qualifiedName: `acme/handbook-and-runbooks-${index}`,
    })),
  });
  const { socketPath } = await startHostAtLogin();
  const cli = await connectControlSocket(socketPath, { client: 'cli', version: 'test' });
  clients.push(cli);
  await vi.waitFor(
    async () => {
      const view = menuViewSchema.parse(await cli.request('menu-view', { menuOpen: true }));
      expect(view.cloud).toHaveLength(600);
    },
    { timeout: 5_000 },
  );
  expect(await cli.request('menu-view', { menuOpen: true })).not.toHaveProperty('layout');
  const flagged = await cli.request('menu-view', { layout: true });
  expect(flagged).not.toHaveProperty('layout');
  expect(menuViewSchema.parse(flagged).cloud).toHaveLength(600);
  const menuBar = (await cli.request('menu-bar', {})) as MenuBarReply;
  expect(menuBar.cloud).toHaveLength(600);
  expect(Object.keys(menuBar.cloud[0] ?? {}).sort()).toEqual(['id', 'name', 'tone']);
  expect(menuBar.layout.submenus.projects.length).toBeGreaterThan(600);
}, 40_000);

test('a first sign-in on a host no menu has opened lists Cloud, so a tray that never opens a menu shows the Cloud brains', async () => {
  setCloud({ fail: null, projects: ONE_BRAIN });
  account.status = 'signed-out';
  host = await runBackgroundHost({
    kind: 'app',
    trigger: 'login',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'cloud',
    port: await freePort(),
    bundlePath: null,
  });
  if (host === 'already-running') throw new Error('a host was already running');
  const tray = await connectControlSocket(host.paths.controlSocketPath, {
    client: 'tray',
    version: 'test',
  });
  clients.push(tray);
  expect(await cloudState(tray, false)).toMatch(/^signed-out · 0 · /);
  const asked = apiToken.asked;

  writeFederatedMcpPointer(hostHome.home, {
    resource: 'https://cloud.example/mcp',
    issuer: 'https://cloud.example/auth',
    keyringService: 'test',
  });
  account.status = 'signed-in';
  for (const listener of account.listeners) listener('https://cloud.example', true);

  await vi.waitFor(() => expect(apiToken.asked).toBeGreaterThan(asked), { timeout: 5_000 });
  await vi.waitFor(async () => expect(await cloudState(tray, false)).toBe(ONE_LISTED), {
    timeout: 5_000,
  });
}, 40_000);

test('the menu bar’s own request lists Cloud only when it says a menu just opened', async () => {
  setCloud({ fail: null, projects: ONE_BRAIN });
  const { socketPath } = await startHostAtLogin();
  const menuBar = await connectControlSocket(socketPath, { client: 'tray', version: 'test' });
  clients.push(menuBar);
  const before = apiToken.asked;
  expect(((await menuBar.request('menu-bar', {})) as MenuBarReply).cloud).toEqual([]);
  expect(apiToken.asked).toBe(before);

  await menuBar.request('menu-bar', { menuOpen: true });
  await vi.waitFor(() => expect(apiToken.asked).toBeGreaterThan(before), { timeout: 5_000 });
  await vi.waitFor(
    async () =>
      expect(((await menuBar.request('menu-bar', {})) as MenuBarReply).cloud).toHaveLength(1),
    { timeout: 5_000 },
  );
}, 40_000);

test('a menu bar reply over the frame limit is logged once while it stays too large, and again once it fits', async () => {
  const many = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      id: `p-${index}`,
      name: `handbook-and-runbooks-${index}`,
      qualifiedName: `acme/handbook-and-runbooks-${index}`,
    }));
  setCloud({ fail: null, projects: many(1_500) });
  const { socketPath } = await startHostAtLogin();
  const menuBar = await connectControlSocket(socketPath, { client: 'tray', version: 'test' });
  clients.push(menuBar);
  if (typeof host !== 'object') throw new Error('the host did not start');
  const { logPath } = host.paths;
  await vi.waitFor(
    async () => {
      await menuBar.request('menu-bar', { menuOpen: true }).catch(() => undefined);
      expect(readFileSync(logPath, 'utf8')).toContain('control reply to menu-bar is');
    },
    { timeout: 5_000 },
  );
  for (let request = 0; request < 3; request++)
    await expect(menuBar.request('menu-bar', {})).rejects.toMatchObject({
      message: 'Reply too large.',
    });
  const tooLarge = () =>
    readFileSync(logPath, 'utf8').split('control reply to menu-bar is').length - 1;
  expect(tooLarge()).toBe(1);

  setCloud({ fail: null, projects: ONE_BRAIN });
  vi.setSystemTime(Date.now() + 5 * 60_000 + 1_000);
  await vi.waitFor(
    async () => {
      await menuBar.request('menu-bar', { menuOpen: true }).catch(() => undefined);
      expect(readFileSync(logPath, 'utf8')).toContain('control reply to menu-bar fits again');
    },
    { timeout: 5_000 },
  );
  expect(tooLarge()).toBe(1);
}, 40_000);
