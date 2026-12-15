import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import type { MenuAttention, MenuBarReply, MenuLayout } from '@inkeep/openknowledge-core/server';
import { SYNC_GRAY_AFTER_MS, SYNC_RED_AFTER_MS } from '@inkeep/openknowledge-core/sync-tone';
import { openLocalBrain, recordImportedBrain } from '@inkeep/openknowledge-local-brain';
import { afterEach, assert, beforeEach, expect, test, vi } from 'vitest';
import {
  type HeldRead,
  heldRead,
  inProcessHost,
  STAND_IN_HELPER,
} from '../../brain-checks/brain-checks.test-helper.ts';
import { STAND_IN_ENV } from '../../brain-checks/stand-in.test-helper.ts';
import { loadHostControl } from '../../commands/host-control.ts';
import { PACKAGE_VERSION } from '../../constants.ts';
import * as brainWatch from '../status/brain-watch.ts';
import { MENU_DISCOVERY_REUSE_MS, MENU_PUSH_COALESCE_MS } from '../status/menu-pushes.ts';
import { caseTimeLeft } from '../testing/case-time.test-helper.ts';
import { createHostHome, freePort, type HostHome } from '../testing/host-process.test-helper.ts';
import { createLocalFolderBrain } from '../testing/local-folder-brain.test-helper.ts';

const cloud = vi.hoisted(() => ({
  account: 'signed-in' as 'signed-in' | 'signed-out' | 'unknown',
  token: 'token' as string | 'none' | 'unreachable',
  lists: 0,
  tokenReads: 0,
  signInsOpened: 0,
  closedConnections: [] as number[],
  accountListeners: [] as ((origin?: string, signedIn?: boolean) => void)[],
}));

vi.mock('../auth/host-auth.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth/host-auth.ts')>()),
  startHostCloudAuth: async () => ({
    frontDoor: {
      onAccountChange: (listener: (origin?: string, signedIn?: boolean) => void) => {
        cloud.accountListeners.push(listener);
        return () => undefined;
      },
      accountStatus: async () => cloud.account,
      onSignedInAccountChange: () => () => undefined,
      apiToken: async () => {
        cloud.tokenReads++;
        if (cloud.token === 'none') return { kind: 'signed-out' as const };
        if (cloud.token === 'unreachable')
          throw Object.assign(new Error('account token failed (cloud-unreachable)'), {
            code: 'cloud-unreachable',
          });
        return { kind: 'token' as const, token: { accessToken: cloud.token } };
      },
      ensure: async () => {
        cloud.signInsOpened++;
        return false;
      },
    },
    cloudReachable: async () => ({ reachable: true }),
    trustedOrigin: 'https://cloud.example',
    keyringService: 'test',
    handlers: {},
    connectionClosed: (connection: { readonly id: number }) => {
      cloud.closedConnections.push(connection.id);
    },
    tokenSocket: undefined,
    passedOver: [],
    close: async () => undefined,
  }),
}));

const storeReads = vi.hoisted(() => ({
  held: undefined as
    | {
        readonly root: string;
        readonly engaged: PromiseWithResolvers<void>;
        readonly released: Promise<void>;
      }
    | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  const readdir = async (...args: Parameters<typeof original.readdir>) => {
    const held = storeReads.held;
    if (held !== undefined && args[0] === held.root) {
      storeReads.held = undefined;
      held.engaged.resolve();
      await held.released;
    }
    return original.readdir(...args);
  };
  return { ...original, readdir };
});

vi.mock('@inkeep/openknowledge-server/brain-mcp', async (importOriginal) => {
  const original = await importOriginal<typeof import('@inkeep/openknowledge-server/brain-mcp')>();
  return {
    ...original,
    loadFederatedTools: async () => ({
      ...(await original.loadFederatedTools()),
      forwardToolCall: async () => {
        cloud.lists++;
        return {
          structuredContent: {
            brains: [{ id: 'p-1', name: 'handbook', qualifiedName: 'acme/handbook' }],
          },
        };
      },
    }),
  };
});

import * as hostSync from '../sync/sync.ts';

const { runBackgroundHost } = await import('./run-host.ts');
const {
  connectControlSocket,
  GATEWAY_CLIENT_CWD_HEADER,
  HOLD_REQUEST,
  QUIT_REQUEST,
  readGatewayToken,
  writeFederatedMcpPointer,
} = await import('@inkeep/openknowledge-core/server');

type Client = Awaited<ReturnType<typeof connectControlSocket>>;
type Host = Exclude<Awaited<ReturnType<typeof runBackgroundHost>>, string>;
interface MenuViewReply {
  readonly reach: string;
  readonly local: readonly { readonly id: string; readonly name: string }[];
  readonly cloud: readonly { readonly id: string; readonly name: string }[];
  readonly agents: readonly { readonly id: string; readonly name: string }[];
  readonly folders?: readonly {
    readonly id: string;
    readonly name: string;
    readonly folder: string;
  }[];
  readonly openProjects?: readonly string[];
  readonly attention?: MenuAttention;
  readonly layout: MenuLayout;
}

const REPORTED_BRAIN = '7c2e5a10-3b4d-4e6f-8a9b-0c1d2e3f4a5b';

async function closedLoopbackOrigin() {
  return `http://127.0.0.1:${await freePort()}`;
}

let hostHome: HostHome;
let host: Host | undefined;
const clients: Client[] = [];
const heldReads: HeldRead[] = [];
const heldStoreReads: (() => void)[] = [];
const startingHosts: Promise<unknown>[] = [];

beforeEach(() => {
  hostHome = createHostHome();
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  vi.stubEnv('HOME', hostHome.home);
  cloud.account = 'signed-in';
  cloud.token = 'token';
  cloud.lists = 0;
  cloud.tokenReads = 0;
  cloud.closedConnections = [];
  cloud.signInsOpened = 0;
  cloud.accountListeners.length = 0;
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const read of heldReads) read.answerEveryRead();
  for (const client of clients.splice(0)) client.close();
  storeReads.held = undefined;
  for (const release of heldStoreReads.splice(0)) release();
  await Promise.allSettled(startingHosts.splice(0));
  if (host) await host.stop('stop');
  for (const read of heldReads.splice(0)) await read.close();
  host = undefined;
  hostHome.remove();
});

async function seedFolderBinding(brainUrl?: string) {
  const projectUrl = brainUrl ?? `${await closedLoopbackOrigin()}/brains/b-team`;
  const folder = join(hostHome.home, 'Team KB');
  mkdirSync(folder);
  mkdirSync(hostHome.paths.dataDir, { recursive: true });
  writeFileSync(
    join(hostHome.paths.dataDir, 'folder-bindings.json'),
    JSON.stringify({
      version: 1,
      bindings: [{ projectUrl, folder, principalId: null }],
    }),
  );
  return { folder, projectUrl };
}

function listingsLog(): string {
  return join(hostHome.home, 'listings.log');
}

function listings(): number {
  return existsSync(listingsLog()) ? readFileSync(listingsLog(), 'utf8').split('\n').length - 1 : 0;
}

async function startHost(
  options: {
    readonly kind?: 'app' | 'cli';
    readonly menuDiscoveryReuseMs?: number;
    readonly menuRedAfterMs?: number;
    readonly standIn?: Record<string, string>;
    readonly brainCheckBound?: () => Promise<void>;
  } = {},
) {
  const { standIn, ...hostOptions } = options;
  writeFederatedMcpPointer(hostHome.home, {
    resource: 'https://cloud.example/mcp',
    issuer: 'https://cloud.example/auth',
    keyringService: 'test',
  });
  const started = await runBackgroundHost({
    kind: 'app',
    trigger: 'login',
    home: hostHome.home,
    brainCheckHelper: STAND_IN_HELPER,
    env: {
      ...inProcessHost(hostHome.home).env,
      OPENKNOWLEDGE_CHANNEL: 'cloud',
      [STAND_IN_ENV.listings]: listingsLog(),
      ...standIn,
    },
    channel: 'cloud',
    port: 0,
    bundlePath: null,
    ...hostOptions,
  });
  if (typeof started === 'string') throw new Error(`the host did not start (${started})`);
  host = started;
  return started;
}

async function connect(started: Host) {
  const client = await connectControlSocket(started.paths.controlSocketPath, {
    client: 'tray',
    version: PACKAGE_VERSION,
  });
  clients.push(client);
  await client.request(HOLD_REQUEST, {});
  const pushes: Record<string, unknown>[] = [];
  await client.subscribe(['menu'], (_topic, event) => {
    pushes.push(event);
  });
  return {
    pushes,
    view: async (menuOpen = false): Promise<MenuViewReply> => {
      const view = (await client.request('menu-view', { menuOpen })) as Omit<
        MenuViewReply,
        'layout'
      >;
      const { layout } = (await client.request('menu-bar', {})) as MenuBarReply;
      return { ...view, layout };
    },
  };
}

const neverBound = () => new Promise<void>(() => {});

const START_NAMING = [
  {
    naming: 'left to finish at start',
    brainCheckBound: () => neverBound,
    settle: async (started: Host) => {
      expect(readFileSync(started.paths.logPath, 'utf8')).toContain('host serving');
    },
  },
  {
    naming: 'passed over at start and named on a retry',
    brainCheckBound: () => {
      let fired = false;
      return () => {
        if (fired) return neverBound();
        fired = true;
        return Promise.resolve();
      };
    },
    settle: async (started: Host, menu: Awaited<ReturnType<typeof connect>>) => {
      await vi.waitFor(
        () =>
          expect(
            readFileSync(started.paths.logPath, 'utf8')
              .split('\n')
              .some(
                (line) =>
                  line.includes('"event":"background-host.start-step.done"') &&
                  line.includes('"step":"brain-naming"'),
              ),
          ).toBe(true),
        { timeout: 10_000 },
      );
      await menu.view();
    },
  },
] as const;

const MENU_PUSH_WAIT_MS = 5_000;

const localNames = (view: MenuViewReply) => view.local.map((row) => row.name).toSorted();

const statusLines = (view: MenuViewReply) =>
  view.layout.items.flatMap((item) => (item.kind === 'status' ? [item.label] : []));

const viewPushes = (pushes: readonly Record<string, unknown>[]) =>
  pushes.filter((event) => event.kind === 'view').length;

const callBrain = (url: string, token: string, connection: string, agentName: string) =>
  fetch(`${url}/mcp`, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'openknowledge-session-id': connection,
      'openknowledge-session-name': agentName,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'exec', arguments: { brain: 'projects/notes', command: 'ls' } },
    }),
  });

const chat = (
  threadId: string,
  brainId: string,
  overrides: { readonly title?: string; readonly state?: 'working' | 'needs-you' | 'ready' } = {},
) => ({
  threadId,
  title: overrides.title ?? `Chat ${threadId}`,
  agentId: 'claude-code',
  agentName: 'Claude',
  brain: { kind: 'folder', projectId: brainId },
  state: overrides.state ?? 'ready',
  lastActivityAt: 1_000,
});

test('a host started from a packaged app opens imported brains with its packaged SQLite binding, never the default one', async () => {
  const folder = join(hostHome.home, 'wiki');
  mkdirSync(join(folder, '.openknowledge'), { recursive: true });
  writeFileSync(join(folder, '.openknowledge', 'config.yml'), '');
  writeFileSync(join(folder, 'note.md'), '# wiki\n');
  const brain = await openLocalBrain({
    projectDir: folder,
    folder,
    stateRoot: hostHome.paths.stateRoot,
  });
  brain.close();
  await recordImportedBrain({
    projectsRoot: join(hostHome.paths.stateRoot, 'brains'),
    projectId: brain.projectId,
    contentRoot: folder,
  });
  const resources = join(hostHome.home, 'OpenKnowledge Cloud.app', 'Contents', 'Resources');
  const dist = join(
    resources,
    'app.asar.unpacked',
    'node_modules',
    '@inkeep',
    'openknowledge',
    'dist',
  );
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(resources, 'app.asar'), '');
  const started = await runBackgroundHost({
    kind: 'app',
    trigger: 'login',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'cloud',
    port: await freePort(),
    bundlePath: null,
    cliEntry: join(dist, 'cli.mjs'),
  });
  if (typeof started === 'string') throw new Error(`the host did not start (${started})`);
  host = started;
  const menu = await connect(started);
  expect((await menu.view()).local).toEqual([]);
  const records = readFileSync(started.paths.logPath, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(records).toContainEqual(
    expect.objectContaining({
      msg: expect.stringContaining(
        `packaged SQLite binding at ${join(resources, 'cli', 'dist', 'sqlite-native')} was refused`,
      ),
    }),
  );
}, 40_000);

test('a view requested after a pushed event starts no Cloud list however stale it is; a menu open does', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const started = await startHost();
  const menu = await connect(started);
  await menu.view(true);
  await vi.waitFor(() => expect(cloud.lists).toBe(1));
  await vi.waitFor(() => expect(viewPushes(menu.pushes)).toBe(1), {
    timeout: MENU_PUSH_COALESCE_MS + 4_000,
  });
  const listed = await menu.view();
  expect(statusLines(listed)).toEqual([]);

  vi.setSystemTime(Date.now() + 60 * 60_000);
  cloud.account = 'signed-out';
  for (const listener of cloud.accountListeners) listener();
  await vi.waitFor(() => expect(viewPushes(menu.pushes)).toBe(2), { timeout: 5_000 });
  const pushed = await menu.view();
  expect(pushed.reach).toBe('signed-out');
  expect(cloud.lists).toBe(1);

  cloud.account = 'signed-in';
  await menu.view(true);
  await vi.waitFor(() => expect(cloud.lists).toBe(2));
  expect(cloud.signInsOpened).toBe(0);
}, 40_000);

test('a menu open never opens a browser sign-in, even when the Cloud sign-in has lapsed', async () => {
  cloud.token = 'none';
  cloud.account = 'unknown';
  const started = await startHost();
  const menu = await connect(started);
  await menu.view(true);
  await vi.waitFor(async () => expect((await menu.view()).reach).toBe('signed-out'));
  expect(cloud.lists).toBe(0);
  expect(cloud.signInsOpened).toBe(0);
}, 40_000);

test('a signed-out view keeps its synced folder from the local bindings and shows no Cloud group', async () => {
  await seedFolderBinding();
  cloud.account = 'signed-out';
  const started = await startHost();
  const menu = await connect(started);
  await menu.view(true);
  await vi.waitFor(async () => expect((await menu.view()).reach).toBe('signed-out'));
  const view = await menu.view();
  expect(view.folders?.map((row) => row.name)).toEqual(['Team KB']);
  expect(view.cloud).toEqual([]);
}, 40_000);

test('a view started offline keeps its synced folder from the local bindings, and says Offline once it has lasted', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  await seedFolderBinding();
  cloud.token = 'unreachable';
  const started = await startHost();
  const menu = await connect(started);
  await menu.view(true);
  await vi.waitFor(async () => expect((await menu.view()).reach).toBe('offline'));
  expect((await menu.view()).folders?.map((row) => row.name)).toEqual(['Team KB']);
  vi.setSystemTime(Date.now() + SYNC_GRAY_AFTER_MS);
  const view = await menu.view();
  expect(view.attention).toEqual({ tone: 'gray' });
  expect(statusLines(view)).toEqual(['Offline']);
  expect(view.layout.items).toContainEqual(
    expect.objectContaining({
      kind: 'status',
      label: 'Offline',
      toolTip: 'Edits are saved and will sync later.',
    }),
  );
  expect(view.layout.items).not.toContainEqual(
    expect.objectContaining({ action: { kind: 'sign-in' } }),
  );
}, 40_000);

test('a signed-in account whose list still reads signed out shows its synced folder by its sync state and asks no one to sign in', async () => {
  await seedFolderBinding();
  cloud.token = 'none';
  const started = await startHost();
  const menu = await connect(started);
  await menu.view(true);
  await vi.waitFor(() => expect(cloud.tokenReads).toBeGreaterThan(0));
  await vi.waitFor(() => expect(viewPushes(menu.pushes)).toBeGreaterThan(0), { timeout: 5_000 });
  const view = await menu.view();
  expect(view.reach).toBe('unknown');
  expect(view.folders?.map((row) => row.name)).toEqual(['Team KB']);
  expect(view.layout.items).not.toContainEqual(
    expect.objectContaining({ action: { kind: 'sign-in' } }),
  );
}, 40_000);

test('after a sign-out, the next sign-in shows none of the earlier Cloud brains even when its own list cannot reach the Cloud', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const started = await startHost();
  const menu = await connect(started);
  await menu.view(true);
  await vi.waitFor(
    async () => expect((await menu.view()).cloud.map((row) => row.name)).toEqual(['handbook']),
    { timeout: 5_000 },
  );

  cloud.account = 'signed-out';
  for (const listener of cloud.accountListeners) listener('https://cloud.example', false);
  await vi.waitFor(async () => expect((await menu.view()).reach).toBe('signed-out'), {
    timeout: 5_000,
  });
  cloud.account = 'signed-in';
  cloud.token = 'unreachable';
  for (const listener of cloud.accountListeners) listener('https://cloud.example', true);
  await vi.waitFor(async () => expect((await menu.view()).reach).toBe('offline'), {
    timeout: 5_000,
  });
  expect((await menu.view()).cloud).toEqual([]);
}, 40_000);

test('signed out, the menu asks to sign in once it has lasted, then shows Offline without the sign-in it cannot act on, and keeps no Cloud brain names', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  await seedFolderBinding();
  const started = await startHost();
  const menu = await connect(started);
  await menu.view(true);
  await vi.waitFor(async () => expect((await menu.view()).reach).toBe('online'), {
    timeout: 5_000,
  });
  expect((await menu.view()).cloud.map((row) => row.name)).toEqual(['handbook']);

  cloud.account = 'signed-out';
  cloud.token = 'unreachable';
  for (const listener of cloud.accountListeners) listener();
  await vi.waitFor(async () => expect((await menu.view()).reach).toBe('signed-out'), {
    timeout: 5_000,
  });
  expect(statusLines(await menu.view())).toEqual([]);
  vi.setSystemTime(Date.now() + SYNC_RED_AFTER_MS);
  const signedOut = await menu.view();
  expect(statusLines(signedOut)).toEqual([]);
  expect(signedOut.layout.items).toContainEqual(
    expect.objectContaining({
      kind: 'project',
      name: 'Sign In…',
      note: 'Signed out of Cloud',
      action: { kind: 'sign-in' },
    }),
  );

  vi.setSystemTime(Date.now() + 60_000);
  await menu.view(true);
  await vi.waitFor(async () => expect((await menu.view()).reach).toBe('offline'), {
    timeout: 5_000,
  });
  vi.setSystemTime(Date.now() + SYNC_GRAY_AFTER_MS);
  const offline = await menu.view();
  expect(statusLines(offline)).toEqual(['Offline']);
  expect(offline.layout.items).not.toContainEqual(
    expect.objectContaining({ action: { kind: 'sign-in' } }),
  );
  expect(offline.layout.items).not.toContainEqual(
    expect.objectContaining({ toolTip: 'Edits are saved and will sync later.' }),
  );
  expect(offline.cloud).toEqual([]);
  expect(cloud.signInsOpened).toBe(0);
}, 40_000);

test('the CLI ps request may start a Cloud list as before, while a view after a push does not', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const started = await startHost();
  const menu = await connect(started);
  const control = await loadHostControl(hostHome.home, PACKAGE_VERSION, () =>
    Promise.reject(new Error('the host is already running')),
  );

  await control.inventory();
  expect(cloud.tokenReads).toBe(1);
  await vi.waitFor(() => expect(viewPushes(menu.pushes)).toBeGreaterThan(0), { timeout: 5_000 });

  vi.setSystemTime(Date.now() + 60 * 60_000);
  await menu.view();
  expect(cloud.tokenReads).toBe(1);

  await control.inventory();
  expect(cloud.tokenReads).toBe(2);
  expect(cloud.signInsOpened).toBe(0);
}, 40_000);

test('a local brain created while the host runs reaches a silent subscriber as a push', async () => {
  const started = await startHost();
  const menu = await connect(started);
  expect((await menu.view()).local).toEqual([]);
  await createLocalFolderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
  await vi.waitFor(() => expect(viewPushes(menu.pushes)).toBeGreaterThan(0), { timeout: 10_000 });
  expect((await menu.view()).local.map((row) => row.name)).toEqual(['notes']);
}, 40_000);

test('the first brain published while the CLI host starts appears on the first passive menu read', async ({
  onTestFinished,
}) => {
  vi.stubEnv('OK_SQLITE_NATIVE_ROOT', undefined);
  const notes = await createLocalFolderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
  const brains = join(hostHome.paths.stateRoot, 'brains');
  const prepared = join(hostHome.home, 'prepared-brains');
  renameSync(brains, prepared);
  expect(existsSync(brains)).toBe(false);

  const watchLocalBrains = brainWatch.watchLocalBrains;
  const watch = vi.spyOn(brainWatch, 'watchLocalBrains').mockImplementationOnce((options) => {
    renameSync(prepared, brains);
    return watchLocalBrains(options);
  });
  onTestFinished(() => watch.mockRestore());

  const started = await startHost({ kind: 'cli', brainCheckBound: () => neverBound() });
  expect(watch).toHaveBeenCalledTimes(1);
  const menu = await connect(started);
  expect((await menu.view()).local).toEqual([
    expect.objectContaining({ id: notes.projectId, name: 'notes' }),
  ]);
});

function holdStoreReadAfterWatchStarts(
  onTestFinished: (cleanup: () => void) => void,
  beforeWatch: () => void = () => undefined,
) {
  const engaged = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const watchLocalBrains = brainWatch.watchLocalBrains;
  const watch = vi.spyOn(brainWatch, 'watchLocalBrains').mockImplementationOnce((options) => {
    beforeWatch();
    storeReads.held = { root: options.brainsRoot, engaged, released: released.promise };
    return watchLocalBrains(options);
  });
  heldStoreReads.push(() => released.resolve());
  onTestFinished(() => watch.mockRestore());
  return { engaged: engaged.promise, release: () => released.resolve() };
}

async function startCliHostUntilHeldOrStarted(held: Promise<void>) {
  const starting = startHost({ kind: 'cli', brainCheckBound: () => neverBound() });
  startingHosts.push(starting);
  await Promise.race([
    held,
    starting.then(
      () => undefined,
      () => undefined,
    ),
  ]);
  const client = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'tray',
    version: PACKAGE_VERSION,
  });
  clients.push(client);
  return { starting, client };
}

test('a Quit from the menu bar accepted while the CLI host with no brains is starting ends the host as a quit', async ({
  onTestFinished,
}) => {
  vi.stubEnv('OK_SQLITE_NATIVE_ROOT', undefined);
  const storeRead = holdStoreReadAfterWatchStarts(onTestFinished);
  const { starting, client } = await startCliHostUntilHeldOrStarted(storeRead.engaged);

  expect(await client.request(QUIT_REQUEST, { by: 'menu' })).toEqual({ outcome: 'quitting' });
  await vi.waitFor(
    () => expect(readFileSync(hostHome.paths.logPath, 'utf8')).toContain('host stopped'),
    { timeout: 10_000 },
  );
  storeRead.release();

  expect(await (await starting).stopped).toBe('quit');
}, 40_000);

test('a passive menu read made while the CLI host is starting lists the brain published before it began watching', async ({
  onTestFinished,
}) => {
  vi.stubEnv('OK_SQLITE_NATIVE_ROOT', undefined);
  const notes = await createLocalFolderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
  const brains = join(hostHome.paths.stateRoot, 'brains');
  const prepared = join(hostHome.home, 'prepared-brains');
  renameSync(brains, prepared);
  const storeRead = holdStoreReadAfterWatchStarts(onTestFinished, () =>
    renameSync(prepared, brains),
  );
  const { starting, client } = await startCliHostUntilHeldOrStarted(storeRead.engaged);

  const viewing = client.request('menu-view', { menuOpen: false });
  await client.request('processes', {});
  storeRead.release();

  expect(((await viewing) as MenuViewReply).local).toEqual([
    expect.objectContaining({ id: notes.projectId, name: 'notes' }),
  ]);
  await starting;
}, 40_000);

test('a listing that fails at start leaves no list that reads as fresh, so the menu lists again and shows its brains', async () => {
  await createLocalFolderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
  const started = await startHost({
    menuDiscoveryReuseMs: 60 * 60_000,
    standIn: {
      [STAND_IN_ENV.die]: 'records-once',
      [STAND_IN_ENV.diedOnce]: join(hostHome.home, 'died-once'),
    },
  });
  const menu = await connect(started);
  expect(existsSync(join(hostHome.home, 'died-once'))).toBe(true);

  await vi.waitFor(
    async () => expect((await menu.view()).local.map((row) => row.name)).toEqual(['notes']),
    { timeout: 10_000 },
  );
}, 40_000);

test('a host start moves the projects store an earlier version left to brains and lists its brains from there', async ({
  task,
}) => {
  const timeLeft = caseTimeLeft(task.timeout);
  const userHome = join(hostHome.home, DESKTOP_PRODUCTS.cloud.userHomeDirName);
  const notes = await createLocalFolderBrain('notes', { stateRoot: userHome });
  renameSync(join(userHome, 'brains'), join(userHome, 'projects'));

  const started = await startHost();
  const menu = await connect(started);

  expect(readdirSync(userHome)).toContain('brains');
  expect(existsSync(join(userHome, 'brains', notes.projectId, 'project.sqlite'))).toBe(true);
  expect(realpathSync(join(userHome, 'projects'))).toBe(realpathSync(join(userHome, 'brains')));
  await vi.waitFor(
    async () =>
      expect((await menu.view()).local).toEqual([
        expect.objectContaining({ id: notes.projectId, name: 'notes' }),
      ]),
    { timeout: timeLeft() },
  );
}, 40_000);

test('an outside agent that heartbeats and calls a brain adds no row to the menu', async () => {
  await createLocalFolderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
  const started = await startHost();
  const menu = await connect(started);
  const token = readGatewayToken(started.paths.tokenPath);
  assert.isNotNull(token);
  const beat = await fetch(`${started.url}/_ok/agent`, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      authorization: `Bearer ${token}`,
      'openknowledge-session-id': 'session-1',
      'openknowledge-session-name': 'claude-code',
      [GATEWAY_CLIENT_CWD_HEADER]: hostHome.home,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ pipePid: process.pid }),
  });
  expect(beat.status).toBe(204);
  const response = await callBrain(started.url, token, 'session-1', 'claude-code');
  expect(response.status).toBe(200);
  await response.text();
  const view = await menu.view();
  expect(view.agents).toEqual([]);
  expect(view.layout.items.some((item) => item.kind === 'agent')).toBe(false);
}, 40_000);

test.for(START_NAMING)(
  'an app chat report rebuilds the menu from the brains already discovered; a menu open discovers them again, with brain naming $naming',
  async ({ brainCheckBound, settle }) => {
    const notes = await createLocalFolderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
    const started = await startHost({ brainCheckBound: brainCheckBound() });
    const menu = await connect(started);
    await settle(started, menu);
    await menu.view();
    await vi.waitFor(() => expect(listings()).toBeGreaterThan(0), { timeout: 10_000 });
    const app = await connectControlSocket(started.paths.controlSocketPath, {
      client: 'app',
      version: 'test',
    });
    clients.push(app);
    const runs = listings();
    const pushed = viewPushes(menu.pushes);
    const report = (threadIds: readonly string[]) =>
      app.request('app-chats', {
        chats: threadIds.map((threadId) => chat(threadId, notes.projectId)),
      });
    await report(['t-1']);
    await vi.waitFor(() => expect(viewPushes(menu.pushes)).toBe(pushed + 1), { timeout: 5_000 });
    await report(['t-1', 't-2']);
    await vi.waitFor(() => expect(viewPushes(menu.pushes)).toBe(pushed + 2), { timeout: 5_000 });
    expect((await menu.view()).agents).toHaveLength(2);
    expect(listings()).toBe(runs);
    await menu.view(true);
    await vi.waitFor(() => expect(listings()).toBe(runs + 1), { timeout: 10_000 });
  },
  40_000,
);

test('a menu read made after a change waits for the listing that covers the change, and then lists the new brain', async ({
  onTestFinished,
  signal,
}) => {
  const watchLocalBrains = brainWatch.watchLocalBrains;
  const watchRegistered = Promise.withResolvers<() => void>();
  const watch = vi.spyOn(brainWatch, 'watchLocalBrains').mockImplementationOnce((options) => {
    watchRegistered.resolve(options.changed);
    return watchLocalBrains({ ...options, changed: () => undefined });
  });
  onTestFinished(() => {
    watch.mockRestore();
  });

  const read = await heldRead(hostHome.home);
  heldReads.push(read);
  const starting = startHost({
    standIn: {
      [STAND_IN_ENV.name]: '',
      [STAND_IN_ENV.kind]: 'records',
      [STAND_IN_ENV.hold]: read.path,
    },
  });
  (await read.engaged()).release();
  const client = await connectControlSocket((await starting).paths.controlSocketPath, {
    client: 'tray',
    version: 'test',
  });
  clients.push(client);

  const notifyBrainsChanged = await watchRegistered.promise;
  await createLocalFolderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
  signal.throwIfAborted();
  notifyBrainsChanged();
  await read.engaged();
  signal.throwIfAborted();
  let answered = false;
  const viewing = client.request('menu-view', { menuOpen: false }).then((view) => {
    answered = true;
    return view as { local: { name: string }[] };
  });
  const [view] = await Promise.all([
    viewing,
    client.request('processes', {}).then(() => {
      signal.throwIfAborted();
      expect(answered).toBe(false);
      read.answerEveryRead();
    }),
  ]);
  expect(view.local.map((row) => row.name)).toContain('notes');
});

test.for(START_NAMING)(
  'a pushed view discovers the local brains again once the last discovery is older than the reuse window, with brain naming $naming',
  async ({ brainCheckBound, settle }) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const started = await startHost({ brainCheckBound: brainCheckBound() });
    const menu = await connect(started);
    await settle(started, menu);
    const atStart = listings();
    await menu.view(true);
    await vi.waitFor(() => expect(listings()).toBe(atStart + 1), { timeout: 10_000 });
    const runs = listings();
    await menu.view();
    expect(listings()).toBe(runs);
    vi.setSystemTime(Date.now() + MENU_DISCOVERY_REUSE_MS);
    await menu.view();
    await vi.waitFor(() => expect(listings()).toBe(runs + 1), { timeout: 10_000 });
  },
  40_000,
);

test('once the discovery window passes, the host discovers the local brains again by itself, with no request or agent traffic', async () => {
  const started = await startHost({ menuDiscoveryReuseMs: 1_500 });
  const menu = await connect(started);
  const atStart = listings();
  await menu.view(true);
  await vi.waitFor(() => expect(listings()).toBeGreaterThan(atStart), { timeout: 10_000 });
  const runs = listings();
  await vi.waitFor(() => expect(listings()).toBeGreaterThan(runs), { timeout: 10_000 });
}, 40_000);

test('a brain whose check is still running when the start listing ends is left out of the first menu, and joins it with a push once its check answers', async ({
  task,
}) => {
  const timeLeft = caseTimeLeft(task.timeout);
  const notes = await createLocalFolderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
  const ideas = await createLocalFolderBrain('ideas', { stateRoot: hostHome.paths.stateRoot });
  const [answered, late] = notes.projectId < ideas.projectId ? [notes, ideas] : [ideas, notes];
  const read = await heldRead(hostHome.home);
  heldReads.push(read);
  let lateCheckEngaged = false;
  const lateCheckHeld = read.engaged().then(() => {
    lateCheckEngaged = true;
  });
  const started = await startHost({
    menuDiscoveryReuseMs: 60 * 60_000,
    brainCheckBound: () => (lateCheckEngaged ? neverBound() : lateCheckHeld),
    standIn: {
      [STAND_IN_ENV.name]: late.projectId,
      [STAND_IN_ENV.kind]: 'entry',
      [STAND_IN_ENV.hold]: read.path,
    },
  });
  expect(lateCheckEngaged).toBe(true);
  const menu = await connect(started);
  expect(localNames(await menu.view())).toEqual([answered.alias]);
  const before = viewPushes(menu.pushes);

  read.answerEveryRead();

  await vi.waitFor(
    async () => {
      expect(viewPushes(menu.pushes)).toBeGreaterThan(before);
      expect(localNames(await menu.view())).toEqual(['ideas', 'notes']);
    },
    { timeout: timeLeft() },
  );
}, 40_000);

test('the app reports its open brain windows; the menu lists them most recent first and pushes, and drops them when the app disconnects', async ({
  task,
}) => {
  const timeLeft = caseTimeLeft(task.timeout);
  const origin = await closedLoopbackOrigin();
  await seedFolderBinding(`${origin}/projects/${REPORTED_BRAIN}`);
  const notes = await createLocalFolderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
  await createLocalFolderBrain('ideas', { stateRoot: hostHome.paths.stateRoot });
  const started = await startHost();
  const menu = await connect(started);
  await vi.waitFor(async () => expect(localNames(await menu.view())).toEqual(['ideas', 'notes']), {
    timeout: timeLeft(2 * MENU_PUSH_WAIT_MS),
  });
  const before = viewPushes(menu.pushes);

  const app = await connectControlSocket(started.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(app);
  await app.request('app-windows', {
    projects: [
      { kind: 'cloud', origin, brainId: REPORTED_BRAIN },
      { kind: 'local', path: notes.contentRoot },
    ],
  });
  const reported = await vi.waitFor(
    async () => {
      expect(viewPushes(menu.pushes)).toBeGreaterThan(before);
      const view = await menu.view();
      expect(view.openProjects).toEqual([REPORTED_BRAIN, notes.projectId]);
      return view;
    },
    { timeout: MENU_PUSH_WAIT_MS },
  );
  const items = reported.layout.items;
  const heading = items.findIndex((item) => item.kind === 'heading' && item.label === 'Brains');
  expect(heading).toBeGreaterThan(0);
  expect(items.slice(heading + 1, heading + 3)).toEqual([
    expect.objectContaining({ kind: 'project', name: 'Team KB', enabled: true }),
    expect.objectContaining({
      kind: 'project',
      name: 'notes',
      action: {
        kind: 'open-link',
        link: `${DESKTOP_PRODUCTS.cloud.protocolScheme}://open?brain=${encodeURIComponent(notes.contentRoot)}`,
      },
    }),
  ]);

  const reportedPushes = viewPushes(menu.pushes);
  const closedBefore = cloud.closedConnections.length;
  app.close();
  const closed = await vi.waitFor(
    async () => {
      expect(viewPushes(menu.pushes)).toBeGreaterThan(reportedPushes);
      const view = await menu.view();
      expect(view.openProjects).toEqual([]);
      return view;
    },
    { timeout: MENU_PUSH_WAIT_MS },
  );
  expect(cloud.closedConnections.length).toBeGreaterThan(closedBefore);
  expect(
    closed.layout.items.some(
      (item) => item.kind === 'project' && (item.name === 'notes' || item.name === 'Team KB'),
    ),
  ).toBe(false);
}, 40_000);

test('a report that first lists a Cloud brain with a synced folder resumes that folder in the host', async () => {
  const origin = await closedLoopbackOrigin();
  const brainUrl = `${origin}/brains/${REPORTED_BRAIN}`;
  await seedFolderBinding(`${origin}/projects/${REPORTED_BRAIN}`);
  const started = await startHost();
  const app = await connectControlSocket(started.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(app);
  await app.request(HOLD_REQUEST, {});
  const lastError = async () =>
    (
      (await app.request('folder-states', {})) as {
        readonly projectUrl: string;
        readonly state: { readonly lastError: string | null } | null;
      }[]
    ).find((entry) => entry.projectUrl === brainUrl)?.state?.lastError;
  await vi.waitFor(async () => expect(await lastError()).toMatch(/no saved sync state/), {
    timeout: 20_000,
  });
  const resumed: unknown[] = [];
  await app.subscribe(['folders'], (_topic, event) => {
    if (event.kind === 'state' && event.projectUrl === brainUrl) resumed.push(event.state);
  });

  await app.request('app-windows', {
    projects: [{ kind: 'cloud', origin, brainId: REPORTED_BRAIN }],
  });

  await vi.waitFor(() => expect(resumed).not.toHaveLength(0), { timeout: 20_000 });
}, 60_000);

test('only the app can report open windows, and only as a list of brain keys', async () => {
  const started = await startHost();
  const tray = await connectControlSocket(started.paths.controlSocketPath, {
    client: 'tray',
    version: 'test',
  });
  clients.push(tray);
  await expect(tray.request('app-windows', { projects: [] })).rejects.toMatchObject({
    code: 'unsupported',
  });
  const app = await connectControlSocket(started.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(app);
  await expect(app.request('app-windows', { projects: 'notes' })).rejects.toMatchObject({
    code: 'bad-request',
  });
  await expect(app.request('app-windows', { projects: [1] })).rejects.toMatchObject({
    code: 'bad-request',
  });
}, 40_000);

test('the app reports its live chats; the menu lists one row per thread and pushes, and drops them when the app disconnects', async () => {
  const notes = await createLocalFolderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
  const started = await startHost();
  const menu = await connect(started);
  await vi.waitFor(async () => expect(localNames(await menu.view())).toEqual(['notes']), {
    timeout: 2 * MENU_PUSH_WAIT_MS,
  });
  const before = viewPushes(menu.pushes);
  const app = await connectControlSocket(started.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(app);
  await app.request('app-chats', {
    chats: [
      chat('t-1', notes.projectId, { title: 'Draft the plan', state: 'working' }),
      chat('t-2', notes.projectId, { title: 'Review notes', state: 'needs-you' }),
      chat('t-1', notes.projectId, { title: 'Draft the plan', state: 'working' }),
    ],
  });
  const reported = await vi.waitFor(
    async () => {
      expect(viewPushes(menu.pushes)).toBeGreaterThan(before);
      const view = await menu.view();
      expect(view.agents.map((agent) => agent.name).toSorted()).toEqual([
        'Draft the plan',
        'Review notes',
      ]);
      return view;
    },
    { timeout: MENU_PUSH_WAIT_MS },
  );
  expect(
    reported.layout.items.flatMap((item) =>
      item.kind === 'agent' ? [`${item.name}: ${item.icon} ${item.tone}`] : [],
    ),
  ).toEqual(
    expect.arrayContaining([
      'Draft the plan: agent-claude active',
      'Review notes: agent-claude warning',
    ]),
  );
  expect(statusLines(reported)).toEqual([]);

  const reportedPushes = viewPushes(menu.pushes);
  app.close();
  await vi.waitFor(
    async () => {
      expect(viewPushes(menu.pushes)).toBeGreaterThan(reportedPushes);
      expect((await menu.view()).agents).toEqual([]);
    },
    { timeout: MENU_PUSH_WAIT_MS },
  );
}, 40_000);

test('only the app can report its chats, and only as a list of chats', async () => {
  const started = await startHost();
  const tray = await connectControlSocket(started.paths.controlSocketPath, {
    client: 'tray',
    version: 'test',
  });
  clients.push(tray);
  await expect(tray.request('app-chats', { chats: [] })).rejects.toMatchObject({
    code: 'unsupported',
  });
  const app = await connectControlSocket(started.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(app);
  await expect(app.request('app-chats', { chats: 't-1' })).rejects.toMatchObject({
    code: 'bad-request',
  });
  await expect(
    app.request('app-chats', { chats: [{ ...chat('t-1', 'local-notes'), state: 'stopped' }] }),
  ).rejects.toMatchObject({ code: 'bad-request' });
  await expect(app.request('app-chats', { chats: [] })).resolves.toBeNull();
}, 40_000);

test('the host menu carries registration-only status over its real control socket', async () => {
  const { folder, projectUrl } = await seedFolderBinding();
  cloud.account = 'signed-out';
  let pending = 0;
  const actualStart = hostSync.startHostSync;
  let stateSpy: { mockRestore(): void } | undefined;
  const start = vi.spyOn(hostSync, 'startHostSync').mockImplementation((options) => {
    const sync = actualStart(options);
    stateSpy = vi.spyOn(sync.manager, 'getState').mockImplementation(() => ({
      projectUrl,
      folder,
      phase: 'paused',
      pauseReason: null,
      progress: null,
      pending: 0,
      stuck: [],
      reachable: true,
      unseen: 0,
      activity: [],
      lastError: null,
      lastSyncedAt: null,
      updatedAt: Date.now(),
      safety: {
        bindingId: 'binding',
        generation: 1,
        phase: 'paused',
        rescanRequired: false,
        holds: [
          {
            kind: 'outcome-checking',
            since: 1,
            detail: { pending, registrations: 1, cause: 'batch-registration' },
          },
        ],
      },
    }));
    return sync;
  });
  try {
    const started = await startHost();
    const menu = await connect(started);
    const registration = await menu.view();
    expect(registration.folders).toContainEqual(
      expect.objectContaining({
        sync: expect.objectContaining({ registrationPending: true }),
      }),
    );
    pending = 2;
    const checking = await menu.view();
    expect(checking.folders).toContainEqual(
      expect.objectContaining({
        sync: expect.objectContaining({ registrationPending: false }),
      }),
    );
  } finally {
    stateSpy?.mockRestore();
    start.mockRestore();
  }
}, 40_000);

test('a folder change that a menu read sees first is pushed, and so is its warning once due, with no further read', async () => {
  const redAfterMs = 3_000;
  const { folder, projectUrl } = await seedFolderBinding();
  let pauseReason: 'disk-full' | null = null;
  const actualStart = hostSync.startHostSync;
  let stateSpy: { mockRestore(): void } | undefined;
  const start = vi.spyOn(hostSync, 'startHostSync').mockImplementation((options) => {
    const sync = actualStart(options);
    stateSpy = vi.spyOn(sync.manager, 'getState').mockImplementation(() => ({
      projectUrl,
      folder,
      phase: 'paused',
      pauseReason,
      progress: null,
      pending: 0,
      stuck: [],
      reachable: true,
      unseen: 0,
      activity: [],
      lastError: null,
      lastSyncedAt: null,
      updatedAt: 1,
      safety: {
        bindingId: 'binding',
        generation: 1,
        phase: 'paused',
        rescanRequired: false,
        holds: [],
      },
    }));
    return sync;
  });
  try {
    const started = await startHost({
      menuRedAfterMs: redAfterMs,
      menuDiscoveryReuseMs: 60 * 60_000,
    });
    const menu = await connect(started);
    expect((await menu.view()).attention).toEqual({ tone: 'none' });
    const before = viewPushes(menu.pushes);

    pauseReason = 'disk-full';
    expect((await menu.view()).attention).toEqual({ tone: 'none' });

    await vi.waitFor(() => expect(viewPushes(menu.pushes)).toBe(before + 1), {
      timeout: MENU_PUSH_COALESCE_MS + 4_000,
    });
    await vi.waitFor(() => expect(viewPushes(menu.pushes)).toBe(before + 2), {
      timeout: redAfterMs + 4_000,
    });
    expect((await menu.view()).attention).toMatchObject({
      tone: 'red',
      needs: [expect.objectContaining({ kind: 'disk-full' })],
    });
  } finally {
    stateSpy?.mockRestore();
    start.mockRestore();
  }
}, 40_000);
