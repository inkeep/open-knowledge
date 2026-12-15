import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  connectControlSocket,
  GATEWAY_BRAIN_HEADER,
  GATEWAY_CLIENT_CWD_HEADER,
  isProcessAlive,
  QUIT_REQUEST,
} from '@inkeep/openknowledge-core/server';
import type { ImportedLocalBrain } from '@inkeep/openknowledge-local-brain';
import type { ForwardedToolCall } from '@inkeep/openknowledge-server/brain-forwarding';
import { deviceSettingsTool } from '@inkeep/openknowledge-server/brain-mcp-device-settings';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  createGatewayClient,
  type GatewayStart,
  type LiveGateway,
} from '../background-host/host/gateway-client.ts';
import type { LaunchedHost } from '../background-host/host/launch.ts';
import {
  createHostHome,
  freePort,
  type HostHome,
  type HostProcess,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../background-host/testing/host-process.test-helper.ts';
import { createLocalFolderBrain } from '../background-host/testing/local-folder-brain.test-helper.ts';
import { createGatewayRoute, loadGatewayClient, loadGatewayRoute } from './gateway-route.ts';
import { createBrainDispatcher } from './routing.ts';
import { brainCliSubprocesses } from './subprocess.test-helper.ts';

const { runBrainCliProcess } = brainCliSubprocesses();

let hostHome: HostHome;
let hosts: HostProcess[];
let port: number;
let notes: ImportedLocalBrain;

function startHost() {
  const host = startHostProcess(hostHome, ['--port', String(port)]);
  hosts.push(host);
  return host;
}

function dispatcher(launch: () => LaunchedHost | undefined, waitMs = 30_000) {
  const client = createGatewayClient({
    paths: hostHome.paths,
    productName: DESKTOP_PRODUCTS.cloud.productName,
    version: 'test',
    client: 'cli',
    launch,
    waitMs,
  });
  return createBrainDispatcher({
    startupCwd: hostHome.home,
    home: hostHome.home,
    env: {},
    brain: 'projects/notes',
    gateway: async () =>
      createGatewayRoute({
        client,
        startupCwd: hostHome.home,
        clientCwdHeader: GATEWAY_CLIENT_CWD_HEADER,
        brainHeader: GATEWAY_BRAIN_HEADER,
        callerHeaders: { 'openknowledge-connection-type': 'cli' },
      }),
  });
}

const exec = (command: string): ForwardedToolCall => ({
  tool: 'exec',
  arguments: { command },
  client: undefined,
  readOnly: false,
  signal: new AbortController().signal,
});

beforeEach(async () => {
  hostHome = createHostHome();
  hosts = [];
  port = await freePort();
  vi.stubEnv('HOME', hostHome.home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  notes = await createLocalFolderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const host of hosts) {
    host.sigkill();
    await host.exited;
  }
  await stopHostAndServers(hostHome.paths, [notes.lockDir]);
  hostHome.remove();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

test('a CLI command starts the host when absent and runs through its gateway', async () => {
  let launches = 0;
  const dispatch = dispatcher(() => {
    launches++;
    startHost();
    return undefined;
  });
  const ran = await dispatch(exec('ls'));
  expect(JSON.stringify(ran)).not.toContain('"isError":true');
  expect(launches).toBe(1);
  const [host] = hosts;
  if (!host) throw new Error('the host was not started');
  const { control } = await host.confirmed();
  expect(await control.request('status')).toMatchObject({
    children: [expect.objectContaining({ alias: 'notes', owner: 'spawned' })],
  });
  control.close();
}, 120_000);

test('a Quit leaves running the brain’s server a call started', async () => {
  const dispatch = dispatcher(() => {
    startHost();
    return undefined;
  });
  expect(JSON.stringify(await dispatch(exec('ls')))).not.toContain('"isError":true');
  const [first] = hosts;
  if (!first) throw new Error('the host was not started');
  const { control } = await first.confirmed();
  const processes = (await control.request('processes')) as { kind: string; pid: number }[];
  control.close();
  const server = processes.find((entry) => entry.kind === 'project-server')?.pid;
  if (server === undefined) throw new Error('the host reported no server for the brain');

  const icon = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'tray',
    version: 'test',
  });
  try {
    expect(await icon.request(QUIT_REQUEST, { by: 'menu' })).toEqual({ outcome: 'quitting' });
  } finally {
    icon.close();
  }
  expect(await first.exited).toBe(0);
  expect(isProcessAlive(server)).toBe(true);
}, 120_000);

test('when the host cannot start a local brain with no server names the real cause', async () => {
  const dispatch = dispatcher(
    () => ({
      failure: () => "OpenKnowledge Cloud couldn't start (exit 1).",
      logWriteError: () => undefined,
    }),
    2_000,
  );
  const failed = JSON.stringify(await dispatch(exec('ls')));
  expect(failed).toContain('gateway-unavailable');
  expect(failed).toContain("OpenKnowledge Cloud couldn't start (exit 1).");
  expect(failed).toContain(hostHome.paths.logPath);
  expect(failed).not.toContain('Open this brain in OpenKnowledge Cloud');
}, 60_000);

test('the openknowledge-cloud command starts a real host and runs a brain command through it', async () => {
  const { OPENKNOWLEDGE_CHANNEL: _channel, ...env } = hostHome.env;
  const result = await runBrainCliProcess(
    hostHome.home,
    ['exec', '--brain', 'projects/notes', 'ls'],
    { ...env, OK_NO_BACKGROUND_HOST: '0' },
  );
  expect(result.code, result.err).toBe(0);
  const confirmed = await createGatewayClient({
    paths: hostHome.paths,
    productName: DESKTOP_PRODUCTS.cloud.productName,
    version: 'test',
    client: 'cli',
    launch: () => undefined,
  }).live();
  expect(confirmed).not.toBeNull();
}, 120_000);

const NO_WINE =
  'unknown-brain: No reachable brain is named `wine`. Use one of: this-device/notes. ';

test.skipIf(process.platform === 'win32')(
  'with a real background process running and nothing signed in, exec, brains get_space and members on a brain name that is nowhere open no sign-in and answer unknown-brain with the local names',
  async () => {
    const opened = join(hostHome.home, 'opened-urls');
    const bin = join(hostHome.home, 'bin');
    mkdirSync(bin);
    for (const opener of ['open', 'xdg-open'])
      writeFileSync(join(bin, opener), `#!/bin/sh\necho "$@" >> '${opened}'\n`, { mode: 0o755 });
    const openedUrls = () =>
      existsSync(opened) ? readFileSync(opened, 'utf8').split('\n').filter(Boolean) : [];
    const env = { ...hostHome.env, PATH: `${bin}${delimiter}${hostHome.env.PATH ?? ''}` };
    const host = startHostProcess({ ...hostHome, env }, ['--port', String(port)]);
    hosts.push(host);
    (await host.confirmed()).control.close();
    const { OPENKNOWLEDGE_CHANNEL: _channel, OK_LOCAL_DEV_PROFILE: _profile, ...cliEnv } = env;
    const run = (argv: string[]) =>
      runBrainCliProcess(hostHome.home, argv, { ...cliEnv, OK_NO_BACKGROUND_HOST: '0' });

    for (const argv of [
      ['exec', '--brain', 'wine', 'ls'],
      ['brains', 'get_space', '--brain', 'wine'],
      ['members', 'list', '--brain', 'wine'],
    ]) {
      const answer = await run(argv);
      expect(answer.code, `${argv.join(' ')}: ${answer.err}`).toBe(64);
      expect(answer.err, argv.join(' ')).toContain(NO_WINE);
    }
    expect(openedUrls()).toEqual([]);

    const needsCloud = await run([
      'brains',
      'create',
      '--op.alias',
      'x',
      '--op.workspaceId',
      'w',
      '--op.name',
      'x',
    ]);
    expect(needsCloud.out).toBe('');
    expect(needsCloud.err).toContain('cloud-sign-in-required');
    expect(openedUrls()).toEqual([expect.stringMatching(/:\/\/agents-sign-in$/)]);
  },
  120_000,
);

const stubGateway: LiveGateway = {
  url: 'http://127.0.0.1:1',
  token: 't',
  version: undefined,
  host: 'cli',
};

function stubDispatch(options: {
  readonly errors: readonly unknown[];
  readonly probes?: readonly (LiveGateway | null)[];
  readonly start?: GatewayStart;
}) {
  let sends = 0;
  let probes = 0;
  let starts = 0;
  const dispatch = createBrainDispatcher({
    startupCwd: hostHome.home,
    home: hostHome.home,
    env: {},
    brain: 'projects/notes',
    gateway: async () =>
      createGatewayRoute({
        client: {
          live: async () => {
            const probed = options.probes?.[probes++];
            return probed === undefined ? stubGateway : probed;
          },
          start: async () => {
            starts++;
            return options.start ?? { kind: 'live', gateway: stubGateway };
          },
        },
        startupCwd: '/tmp',
        clientCwdHeader: GATEWAY_CLIENT_CWD_HEADER,
        brainHeader: GATEWAY_BRAIN_HEADER,
        fetch: async () => {
          throw options.errors[sends++] ?? options.errors.at(-1);
        },
      }),
  });
  return {
    dispatch: () => dispatch(exec('ls')),
    sends: () => sends,
    starts: () => starts,
  };
}

const refused = new TypeError('fetch failed', {
  cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
});

function deviceDispatcher(launch: () => LaunchedHost | undefined, brain?: string) {
  const deviceSettings = deviceSettingsTool();
  const client = createGatewayClient({
    paths: hostHome.paths,
    productName: DESKTOP_PRODUCTS.cloud.productName,
    version: 'test',
    client: 'cli',
    launch,
    waitMs: 2_000,
  });
  return createBrainDispatcher({
    startupCwd: hostHome.home,
    home: hostHome.home,
    env: {},
    ...(brain === undefined ? {} : { brain }),
    deviceSettings,
    gateway: async () =>
      createGatewayRoute({
        client,
        startupCwd: hostHome.home,
        clientCwdHeader: GATEWAY_CLIENT_CWD_HEADER,
        brainHeader: GATEWAY_BRAIN_HEADER,
        callerHeaders: { 'openknowledge-connection-type': 'cli' },
        deviceSettings,
      }),
  });
}

const device = (op: Record<string, unknown>): ForwardedToolCall => ({
  tool: 'settings',
  arguments: { op },
  client: undefined,
  readOnly: op.kind === 'get_device',
  signal: new AbortController().signal,
});

test('a device call that cannot reach the background process ends as unavailable, never at an account or a brain', async () => {
  const dispatch = deviceDispatcher(() => ({
    failure: () => "OpenKnowledge Cloud couldn't start (exit 1).",
    logWriteError: () => undefined,
  }));
  const result = await dispatch(device({ kind: 'get_device' }));
  expect(result.structuredContent).toMatchObject({
    error: {
      code: 'gateway-unavailable',
      message: `The settings kept on this computer could not be read or changed. OpenKnowledge Cloud couldn't start (exit 1). Details: ${hostHome.paths.logPath}`,
    },
  });
}, 60_000);

test('device calls reach an app-kind background process through the command route, with a brain pinned', async () => {
  const host = startHostProcess(
    {
      ...hostHome,
      env: { ...hostHome.env, OK_DESKTOP_E2E_SMOKE: '1', OK_CLOUD_TEST_CREDENTIAL_SEED: '[]' },
    },
    ['--port', String(port), '--host-kind', 'app'],
  );
  hosts.push(host);
  (await host.confirmed()).control.close();
  const dispatch = deviceDispatcher(() => undefined, 'projects/notes');
  const before = await dispatch(device({ kind: 'get_device' }));
  expect(before.structuredContent).toMatchObject({
    settings: { 'diagnostics.record': { value: true, source: 'default' } },
  });
  const changed = await dispatch(
    device({ kind: 'update_device', set: { 'diagnostics.record': false } }),
  );
  expect(changed.structuredContent).toMatchObject({
    settings: { 'diagnostics.record': { value: false, source: 'chosen' } },
  });
  const after = await dispatch(device({ kind: 'get_device' }));
  expect(after.structuredContent).toMatchObject({
    settings: { 'diagnostics.record': { value: false, source: 'chosen' } },
  });
}, 120_000);

const timedOut = new TypeError('fetch failed', {
  cause: Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }),
});

test('the route the open-knowledge-cloud command loads words a lost device answer by whether it read or changed', async () => {
  const appEnv = { OK_DESKTOP_E2E_SMOKE: '1', OK_CLOUD_TEST_CREDENTIAL_SEED: '[]' };
  const host = startHostProcess({ ...hostHome, env: { ...hostHome.env, ...appEnv } }, [
    '--port',
    String(port),
    '--host-kind',
    'app',
  ]);
  hosts.push(host);
  (await host.confirmed()).control.close();
  onTestFinished(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  for (const [name, value] of Object.entries({
    HOME: hostHome.home,
    USERPROFILE: hostHome.home,
    OK_LOCAL_DEV_PROFILE: hostHome.home,
    ...appEnv,
  }))
    vi.stubEnv(name, value);
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith('/mcp')) throw timedOut;
    return realFetch(input, init);
  });
  const route = await loadGatewayRoute({
    startupCwd: hostHome.home,
    home: hostHome.home,
    version: 'test',
    brainEntry: fileURLToPath(new URL('../brain-cli.ts', import.meta.url)),
    deviceSettings: deviceSettingsTool(),
  });
  const gateway = await route.live();
  if (!gateway) throw new Error('the app-kind background process is not live');
  const read = await route.send(gateway, device({ kind: 'get_device' }), undefined);
  const changed = await route.send(
    gateway,
    device({ kind: 'update_device', set: { 'diagnostics.record': false } }),
    undefined,
  );
  expect(read).toMatchObject({
    kind: 'answered',
    result: { structuredContent: { error: { code: 'local-request-interrupted' } } },
  });
  expect(JSON.stringify(read)).toContain(
    'The connection ended before this computer’s settings could be read. Nothing was changed, and the call was not sent again.',
  );
  expect(changed).toMatchObject({
    kind: 'answered',
    result: { structuredContent: { error: { code: 'local-request-interrupted' } } },
  });
  expect(JSON.stringify(changed)).toContain(
    'The connection ended before it was known whether this computer’s settings change was saved. The change may already be saved, and it was not sent again.',
  );
}, 120_000);

test('every failed start on the command line route names the product it starts when the calling process names no channel', async () => {
  onTestFinished(() => vi.unstubAllEnvs());
  for (const [name, value] of Object.entries({
    HOME: hostHome.home,
    USERPROFILE: hostHome.home,
    OK_LOCAL_DEV_PROFILE: hostHome.home,
    OPENKNOWLEDGE_CHANNEL: undefined,
  }))
    vi.stubEnv(name, value);
  expect(process.env.OPENKNOWLEDGE_CHANNEL).toBeUndefined();
  const cliEntry = join(hostHome.home, 'stand-in-cli', 'dist', 'cli.mjs');
  mkdirSync(dirname(cliEntry), { recursive: true });
  const { client } = await loadGatewayClient({
    home: hostHome.home,
    version: 'test',
    brainEntry: join(hostHome.home, 'stand-in-cli', 'src', 'brain-cli.mjs'),
  });
  const { productName } = DESKTOP_PRODUCTS.stable;
  const details = `Details: ${backgroundHostPaths(DESKTOP_PRODUCTS.stable, hostHome.home).logPath}`;

  writeFileSync(cliEntry, 'process.exit(1);\n');
  expect(await client.start()).toEqual({
    kind: 'failed',
    code: 'not-started',
    cause: `${productName} couldn't start (exit 1). ${details}`,
  });

  writeFileSync(cliEntry, 'process.exit(0);\n');
  const waited = await client.start();
  expect(waited).toMatchObject({ kind: 'failed', code: 'not-started' });
  expect(waited.kind === 'failed' && waited.cause).toMatch(
    new RegExp(`^${productName} didn't start within \\d+ seconds\\. `),
  );
  expect(waited.kind === 'failed' && waited.cause).toContain(details);
}, 60_000);

test('a background app the agent sandbox refuses to reach is reported as blocked, not as unavailable', async () => {
  const route = stubDispatch({
    errors: [new Error('no request should be sent')],
    probes: [null],
    start: {
      kind: 'failed',
      code: 'blocked',
      cause: 'An agent sandbox refused the connection to OpenKnowledge Cloud on this computer.',
    },
  });
  expect((await route.dispatch()).structuredContent).toMatchObject({
    error: { code: 'local-connection-blocked' },
  });
  expect(route.sends()).toBe(0);
});

test('a background app older than this CLI is reported as server-outdated that is not retryable, and nothing is sent to it', async () => {
  const cause =
    'The OpenKnowledge Cloud background process (pid 4242) is older than this CLI, so nothing ran.';
  const route = stubDispatch({
    errors: [new Error('no request should be sent')],
    probes: [null],
    start: { kind: 'failed', code: 'older', cause },
  });
  expect((await route.dispatch()).structuredContent).toEqual({
    error: { code: 'server-outdated', message: cause, retryable: false },
  });
  expect(route.sends()).toBe(0);
});

test('a background app that restarts out of the sandbox allowance mid-chat is reported as blocked on the retry', async () => {
  const route = stubDispatch({
    errors: [refused],
    probes: [stubGateway, null],
    start: { kind: 'failed', code: 'blocked', cause: 'An agent sandbox refused the connection.' },
  });
  expect((await route.dispatch()).structuredContent).toMatchObject({
    error: { code: 'local-connection-blocked' },
  });
  expect(route.sends()).toBe(1);
  expect(route.starts()).toBe(1);
});

test('a gateway that refuses twice is reported unavailable after one retry', async () => {
  const route = stubDispatch({ errors: [refused, refused] });
  expect((await route.dispatch()).structuredContent).toEqual({
    error: {
      code: 'gateway-unavailable',
      message: 'The background process stopped answering.',
      retryable: true,
    },
  });
  expect(route.sends()).toBe(2);
});

test('a gateway call fetch blocked before connecting is retried and then reported unavailable, never as possibly run', async () => {
  const blocked = new TypeError('fetch failed', { cause: new Error('bad port') });
  const route = stubDispatch({ errors: [blocked, blocked] });
  expect((await route.dispatch()).structuredContent).toEqual({
    error: {
      code: 'gateway-unavailable',
      message: 'The background process stopped answering.',
      retryable: true,
    },
  });
  expect(route.sends()).toBe(2);
});

test('an interrupted gateway call is reported as possibly run, without a retry', async () => {
  const route = stubDispatch({ errors: [timedOut] });
  expect(JSON.stringify(await route.dispatch())).toContain('local-request-interrupted');
  expect(route.sends()).toBe(1);
});

test('a sandbox-blocked gateway connection says so instead of reporting an interruption', async () => {
  const route = stubDispatch({
    errors: [
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect EPERM 127.0.0.1:24819'), { code: 'EPERM' }),
      }),
    ],
  });
  const outcome = await route.dispatch();
  expect(outcome.structuredContent).toMatchObject({ error: { code: 'local-connection-blocked' } });
  expect(JSON.stringify(outcome)).toContain('sandbox');
  expect(JSON.stringify(outcome)).not.toContain('interrupted');
  expect(route.sends()).toBe(1);
});

test('a connect blocked after a restart is still reported as blocked, not as possibly run', async () => {
  const route = stubDispatch({
    errors: [
      refused,
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect EPERM 127.0.0.1:24819'), { code: 'EPERM' }),
      }),
    ],
  });
  expect((await route.dispatch()).structuredContent).toMatchObject({
    error: { code: 'local-connection-blocked' },
  });
  expect(route.sends()).toBe(2);
});

test('a brain pinned by the environment reaches the background app when no brain is named', async () => {
  const routed: { project: string | undefined; projectId: string | undefined }[] = [];
  const pinned = (env: Record<string, string>, brain?: string) =>
    createBrainDispatcher({
      startupCwd: hostHome.home,
      home: hostHome.home,
      env,
      ...(brain ? { brain } : {}),
      gateway: async () => ({
        live: async () => stubGateway,
        start: async () => ({ kind: 'live', gateway: stubGateway }),
        send: async (_gateway, _call, routedBrain, brainId) => {
          routed.push({ project: routedBrain, projectId: brainId });
          return { kind: 'answered', result: { content: [] } };
        },
      }),
    });
  await pinned({ OK_BRAIN: 'projects/notes' })(exec('ls'));
  await pinned({ OK_BRAIN_ID: 'cloud-id' })(exec('ls'));
  await pinned({ OK_BRAIN_ID: 'cloud-id' }, 'projects/notes')(exec('ls'));
  expect(routed).toEqual([
    { project: 'projects/notes', projectId: undefined },
    { project: undefined, projectId: 'cloud-id' },
    { project: 'projects/notes', projectId: undefined },
  ]);
});

test('an earlier OK_PROJECT pin alone is refused before the background app is reached, and a brain name or pin still routes', async () => {
  const routed: (string | undefined)[] = [];
  const pinned = (env: Record<string, string>, project?: string) =>
    createBrainDispatcher({
      startupCwd: hostHome.home,
      home: hostHome.home,
      env,
      ...(project ? { brain: project } : {}),
      gateway: async () => ({
        live: async () => stubGateway,
        start: async () => ({ kind: 'live', gateway: stubGateway }),
        send: async (_gateway, _call, routedProject) => {
          routed.push(routedProject);
          return { kind: 'answered', result: { content: [] } };
        },
      }),
    });
  for (const env of [
    { OK_PROJECT: 'projects/notes' },
    { OK_PROJECT_ID: 'cloud-id' },
    { OK_PROJECT: 'projects/notes', OK_BRAIN_ID: '  ' },
    { OK_PROJECT_ID: 'cloud-id', OK_BRAIN: ' ' },
  ]) {
    const refused = await pinned(env)(exec('ls'));
    expect(refused.structuredContent, JSON.stringify(env)).toMatchObject({
      error: {
        code: 'invalid-brain',
        message: expect.stringContaining('OK_BRAIN or OK_BRAIN_ID'),
        data: { appliedNothing: true },
      },
    });
  }
  expect(routed).toEqual([]);
  await pinned({ OK_PROJECT: 'projects/other' }, 'projects/notes')(exec('ls'));
  await pinned({ OK_BRAIN: 'projects/notes', OK_PROJECT: 'projects/other' })(exec('ls'));
  expect(routed).toEqual(['projects/notes', 'projects/notes']);
});

test('an earlier OK_PROJECT pin alone still lets explicitly targeted folder and device calls through, and a list it reaches names no default brain', async () => {
  const sent: string[] = [];
  const dispatch = createBrainDispatcher({
    startupCwd: hostHome.home,
    home: hostHome.home,
    env: { OK_PROJECT: 'projects/notes' },
    deviceSettings: deviceSettingsTool(),
    gateway: async () => ({
      live: async () => stubGateway,
      start: async () => ({ kind: 'live', gateway: stubGateway }),
      send: async (_gateway, call) => {
        sent.push(JSON.stringify(call.arguments.op ?? null));
        return {
          kind: 'answered',
          result: {
            content: [],
            structuredContent: {
              brains: [
                { qualifiedName: 'projects/notes', pinned: true, folder: hostHome.home },
                { qualifiedName: 'projects/other' },
              ],
            },
          },
        };
      },
    }),
  });
  const brains = (op?: Record<string, unknown>): ForwardedToolCall => ({
    tool: 'brains',
    arguments: op === undefined ? {} : { op },
    client: undefined,
    readOnly: false,
    signal: new AbortController().signal,
  });
  const calls = [
    brains({ kind: 'sync_folder', folder: hostHome.home }),
    brains({ kind: 'create_local', name: 'fresh', folder: hostHome.home }),
    brains({ kind: 'create_from_folder', folder: hostHome.home }),
    device({ kind: 'get_device' }),
  ];
  for (const call of calls)
    expect(JSON.stringify((await dispatch(call)).structuredContent)).not.toContain('OK_PROJECT');
  expect(sent).toHaveLength(calls.length);
  expect((await dispatch(brains())).structuredContent).toEqual({
    brains: [{ qualifiedName: 'projects/notes' }, { qualifiedName: 'projects/other' }],
  });
});

test('the gateway route sends a pinned brain id to the background app under the brain pin header only', async () => {
  const sent: (string | null)[][] = [];
  const { brainIdHeader } = await loadGatewayClient({
    home: hostHome.home,
    version: 'test',
    brainEntry: join(hostHome.home, 'stand-in-cli', 'src', 'brain-cli.mjs'),
  });
  const route = createGatewayRoute({
    client: {
      live: async () => stubGateway,
      start: async () => ({ kind: 'live', gateway: stubGateway }),
    },
    startupCwd: hostHome.home,
    clientCwdHeader: GATEWAY_CLIENT_CWD_HEADER,
    brainHeader: GATEWAY_BRAIN_HEADER,
    brainIdHeader,
    fetch: async (input) => {
      const { headers } = input as Request;
      sent.push([headers.get('openknowledge-pinned-brain-id'), headers.get('x-ok-project-id')]);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [] } }), {
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  await route.send(stubGateway, exec('ls'), undefined, 'cloud-id');
  expect(sent.at(-1)).toEqual(['cloud-id', null]);
});
