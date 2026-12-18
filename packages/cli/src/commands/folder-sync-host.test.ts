import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ControlClient,
  connectControlSocket,
  HOLD_REQUEST,
  inspectGatewayDiscovery,
  writeFederatedMcpPointer,
} from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import pkg from '../../package.json' with { type: 'json' };
import { readRegistry } from '../background-host/sync/sync.ts';
import {
  createHostHome,
  freePort,
  type HostHome,
  type HostProcess,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../background-host/testing/host-process.test-helper.ts';
import { runBrainCli } from '../brain-cli.ts';
import { loadFolderSyncControl } from './host-control.ts';

const starts = vi.hoisted(() => ({
  asked: 0,
  run: undefined as (() => Promise<void>) | undefined,
  installKind: undefined as 'app' | 'cli' | undefined,
}));
vi.mock('../brain/gateway-route.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../brain/gateway-route.ts')>();
  return {
    ...original,
    cliInstallKind: async (brainEntry: string) =>
      starts.installKind ?? original.cliInstallKind(brainEntry),
    loadGatewayClient: async () => ({
      client: {
        start: async () => {
          starts.asked++;
          await starts.run?.();
          return { kind: 'live', gateway: {} };
        },
      },
    }),
  };
});

const BRAIN_URL = 'https://app.openknowledge.com/projects/44444444-4444-4444-8444-444444444444';
const LINKED_URL = 'https://app.openknowledge.com/brains/55555555-5555-4555-8555-555555555555';
const NOT_RUNNING =
  'Folder sync is not running now: the app is closed and the icon is off. It runs while the app is open or the icon is on (setting: Show icon). Without the app open, `brains sync_folder` in the CLI runs it for about two minutes after it answers, and `brains sync_folder --watch` until Ctrl-C.';
const NOT_RUNNING_APP_ACCOUNT =
  'Folder sync is not running now: the app is closed and the icon is off. The app is signed in on this computer, so folder sync runs with its account, while the app is open or the icon is on (setting: Show icon). Open the app.';

let hostHome: HostHome;
let hosts: HostProcess[];
let clients: ControlClient[];

async function cli(argv: string[]) {
  let out = '';
  let err = '';
  const code = await runBrainCli(argv, {
    cwd: hostHome.home,
    home: hostHome.home,
    env: {},
    io: {
      out: (text) => {
        out += text;
      },
      err: (text) => {
        err += text;
      },
    },
  });
  return { code, out, err };
}

async function startHost(kind: 'app' | 'cli' = 'app'): Promise<void> {
  const host = startHostProcess(
    {
      ...hostHome,
      env: { ...hostHome.env, OK_DESKTOP_E2E_SMOKE: '1', OK_CLOUD_TEST_CREDENTIAL_SEED: '[]' },
    },
    ['--port', String(await freePort()), '--host-kind', kind, '--trigger', 'pipe'],
  );
  hosts.push(host);
  const { control } = await host.confirmed();
  control.close();
}

async function attachApp(): Promise<void> {
  const app = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  clients.push(app);
  await app.request(HOLD_REQUEST, {});
}

function linkFolder(): string {
  const folder = join(hostHome.home, 'Linked');
  mkdirSync(folder);
  mkdirSync(hostHome.paths.dataDir, { recursive: true });
  writeFileSync(
    join(hostHome.paths.dataDir, 'folder-bindings.json'),
    JSON.stringify({
      version: 1,
      imported: true,
      carried: true,
      bindings: [{ projectUrl: LINKED_URL, folder, principalId: null }],
      retired: [],
    }),
  );
  return folder;
}

beforeEach(() => {
  hostHome = createHostHome();
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', hostHome.env.OPENKNOWLEDGE_CHANNEL);
  hosts = [];
  clients = [];
  starts.asked = 0;
  starts.run = undefined;
  starts.installKind = undefined;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const client of clients) client.close();
  try {
    await stopHostAndServers(hostHome.paths);
  } finally {
    for (const host of hosts) {
      host.sigkill();
      await host.exited;
    }
  }
  hostHome.remove();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

test('folder-sync reads a real background host: an unbound brain reads as off and acting on it is refused as not bound', async () => {
  await startHost();
  await attachApp();
  const status = await cli(['folder-sync', 'status', '--brain', BRAIN_URL, '--format', 'json']);
  expect(status.code, status.err).toBe(0);
  expect(JSON.parse(status.out)).toEqual({
    brainUrl: BRAIN_URL,
    folder: null,
    sync: 'off',
    syncState: null,
    safety: null,
    review: null,
    retired: [],
    next: expect.stringContaining(
      'brains bind_folder --brain 44444444-4444-4444-8444-444444444444 --op.folder <folder>',
    ),
  });
  const reconnect = await cli([
    'folder-sync',
    'reconnect',
    '--brain',
    BRAIN_URL,
    '--format',
    'json',
  ]);
  expect(reconnect.code, reconnect.out + reconnect.err).toBe(65);
  expect(JSON.parse(reconnect.out).error.code).toBe('not-bound');
}, 90_000);

test('the host relay refuses malformed folder sync arguments before the manager sees them', async () => {
  await startHost();
  await attachApp();
  const control = await loadFolderSyncControl(hostHome.home, pkg.version, async () => {
    throw new Error('the process is already running, so nothing starts it');
  });
  expect(await control.call('safetyStatus', [BRAIN_URL])).toEqual({
    value: { ok: false, reason: 'not-bound', message: expect.any(String), status: null },
  });
  await expect(
    control.call('reconnectRoot', [BRAIN_URL, { bindingId: '', generation: -1 }]),
  ).rejects.toMatchObject({ code: 'bad-request' });
  expect(
    await control.call('reconnectRoot', [BRAIN_URL, { bindingId: 'binding-1', generation: 1 }]),
  ).toEqual({
    value: { ok: false, reason: 'not-bound', message: expect.any(String), status: null },
  });
  await expect(
    control.call('confirmGitCoverage', [
      BRAIN_URL,
      { bindingId: 'binding-1', generation: 1, coverageRevision: '', selections: [] },
    ]),
  ).rejects.toMatchObject({ code: 'bad-request' });
  await expect(control.call('branchProposal', ['relative/folder'])).rejects.toMatchObject({
    code: 'bad-request',
  });
  const plain = join(hostHome.home, 'plain-folder');
  mkdirSync(plain);
  expect(await control.call('branchProposal', [plain])).toEqual({
    value: { confirmable: true, repositories: [], blockers: [] },
  });
}, 90_000);

test('a background host the CLI started has folder sync, off until something holds it: status reads, and a command that needs folder sync says it is not running now', async () => {
  await startHost('cli');
  const status = await cli(['folder-sync', 'status', '--brain', BRAIN_URL, '--format', 'json']);
  expect(status.code, status.err).toBe(0);
  expect(JSON.parse(status.out)).toMatchObject({
    brainUrl: BRAIN_URL,
    folder: null,
    sync: 'off',
  });
  const reconnect = await cli([
    'folder-sync',
    'reconnect',
    '--brain',
    BRAIN_URL,
    '--format',
    'json',
  ]);
  expect({ code: reconnect.code, error: JSON.parse(reconnect.out).error.code }).toEqual({
    code: 69,
    error: 'folder-sync-not-running',
  });
}, 90_000);

test('with no app or icon attached, status names the linked folder and says no folder is kept in step, the commands that need folder sync say it is not running now and when it runs, and off turns the folder off', async () => {
  const folder = linkFolder();
  await startHost();

  const status = await cli(['folder-sync', 'status', '--brain', LINKED_URL]);
  expect(status.code, status.err).toBe(0);
  expect(status.out).toBe(
    `Folder sync for ${LINKED_URL}\nFolder: ${folder}\nNo folder is being kept in step: the app is closed and the icon is off.\n`,
  );
  const json = await cli(['folder-sync', 'status', '--brain', LINKED_URL, '--format', 'json']);
  expect(JSON.parse(json.out)).toEqual({
    brainUrl: LINKED_URL,
    folder,
    sync: 'on',
    running: false,
    syncState: null,
    safety: null,
    review: null,
    retired: [],
  });

  for (const command of [
    ['reconnect'],
    ['replace-root', '--confirm'],
    ['branches'],
    ['branch'],
    ['on'],
    ['review'],
    ['review', 'list'],
    ['conflicts', 'unstage', 'notes'],
    ['off', '--generation', '1'],
  ]) {
    const refused = await cli(['folder-sync', ...command, '--brain', LINKED_URL]);
    expect({ command, code: refused.code, err: refused.err }).toEqual({
      command,
      code: 69,
      err: `${NOT_RUNNING}\n`,
    });
  }
  const refusedJson = await cli(['folder-sync', 'reconnect', '--brain', LINKED_URL, '--json']);
  expect(JSON.parse(refusedJson.out)).toEqual({
    error: { code: 'folder-sync-not-running', message: NOT_RUNNING },
  });

  const off = await cli(['folder-sync', 'off', '--brain', LINKED_URL]);
  expect(off.code, off.err).toBe(0);
  expect(off.out).toContain('Folder sync is off. The folder keeps its files.');
  expect(readRegistry(hostHome.paths).bindings).toEqual([]);
  expect(starts.asked).toBe(0);
}, 120_000);

test.for([
  ['an npm-installed CLI', 'cli', NOT_RUNNING_APP_ACCOUNT],
  ["the app's own CLI", 'app', NOT_RUNNING],
] as const)(
  'with the app signed in and nothing running, %s answers a command that needs folder sync with its own not-running message',
  async ([, installKind, message]) => {
    linkFolder();
    writeFederatedMcpPointer(hostHome.home, {
      resource: 'https://cloud.example/mcp',
      issuer: 'https://cloud.example/auth',
      keyringService: 'synthetic-folder-sync',
    });
    starts.installKind = installKind;

    const reconnect = await cli(['folder-sync', 'reconnect', '--brain', LINKED_URL]);
    expect({ code: reconnect.code, err: reconnect.err }).toEqual({ code: 69, err: `${message}\n` });
    expect(starts.asked).toBe(0);
  },
);

test('with nothing running, status starts the process to answer, and a command that needs folder sync starts nothing', async () => {
  linkFolder();
  starts.run = startHost;

  const reconnect = await cli(['folder-sync', 'reconnect', '--brain', LINKED_URL]);
  expect({ code: reconnect.code, err: reconnect.err }).toEqual({
    code: 69,
    err: `${NOT_RUNNING}\n`,
  });
  expect(starts.asked).toBe(0);
  expect(inspectGatewayDiscovery(hostHome.paths).kind).toBe('none');

  const status = await cli(['folder-sync', 'status', '--brain', LINKED_URL, '--json']);
  expect(status.code, status.err).toBe(0);
  expect(JSON.parse(status.out)).toMatchObject({ brainUrl: LINKED_URL, running: false });
  expect(starts.asked).toBe(1);
}, 120_000);
