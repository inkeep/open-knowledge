import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativeMcpResource } from '@inkeep/openknowledge-core/cloud-auth';
import { CLOUD_BRAIN_MCP_PATH, CLOUD_MCP_PATH } from '@inkeep/openknowledge-core/cloud-constants';
import {
  type ControlClient,
  connectControlSocket,
  GATEWAY_CLIENT_CWD_HEADER,
  HOLD_REQUEST,
  type ProcessHolds,
  ProcessHoldsSchema,
  QUIT_REQUEST,
  QUIT_WINDOWS_ASK,
  type QuitWindowsReply,
  readGatewayToken,
  writeFederatedMcpPointer,
  writeLaunchRequest,
} from '@inkeep/openknowledge-core/server';
import { bindingStateDir } from '@inkeep/openknowledge-daemon';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { inProcessHost } from '../../brain-checks/brain-checks.test-helper.ts';
import { runBrainCli } from '../../brain-cli.ts';
import { cliCloudPointerPath } from '../../commands/pointer.ts';
import {
  commandWord,
  FOLDER_SYNC_HOLD_REQUEST,
  FOLDER_SYNC_RUNNING_REQUEST,
} from '../sync/folder-sync-running.ts';
import { controlledClock } from '../testing/controlled-clock.test-helper.ts';
import {
  createHostHome,
  freePort,
  type HostHome,
  type HostProcess,
  startHostProcess,
} from '../testing/host-process.test-helper.ts';
import type { SteadyClock } from './holds.ts';
import { type BackgroundHost, runBackgroundHost } from './run-host.ts';

const SEEN_WITHIN = { timeout: 20_000, interval: 50 };
const BRAIN = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a41';
const PRINCIPAL = 'principal-folder-sync';
const ACCESS_TOKEN = [{ alg: 'none', typ: 'JWT' }, { sub: PRINCIPAL }]
  .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
  .concat('signature')
  .join('.');
const FOLDER_WORKER_STAND_IN = fileURLToPath(
  new URL('../testing/folder-worker-stand-in.test-helper.mjs', import.meta.url),
);

interface FakeCloud {
  readonly origin: string;
  readonly brainReads: () => number;
  holdNextCall(): () => void;
  close(): Promise<void>;
}

async function fakeCloud(): Promise<FakeCloud> {
  let brainReads = 0;
  let held: Promise<void> | undefined;
  const server: Server = createServer((request, response) => {
    const path = request.url ?? '';
    const json = (body: unknown) =>
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    if (path === '/auth/.well-known/openid-configuration')
      return json({
        issuer: `${origin}/auth`,
        authorization_endpoint: `${origin}/auth/authorize`,
        token_endpoint: `${origin}/auth/token`,
        code_challenge_methods_supported: ['S256'],
      });
    if (path === '/auth/token')
      return json({
        access_token: ACCESS_TOKEN,
        refresh_token: 'folder-sync-refresh',
        token_type: 'Bearer',
        expires_in: 3600,
      });
    if (
      request.method === 'POST' &&
      (path === CLOUD_MCP_PATH || path === `${CLOUD_BRAIN_MCP_PATH}/${BRAIN}`)
    ) {
      let body = '';
      request.on('data', (chunk) => {
        body += String(chunk);
      });
      request.on('end', async () => {
        const { id, params } = JSON.parse(body) as { id: unknown; params: { name?: string } };
        if (params.name === 'brains')
          return json({
            jsonrpc: '2.0',
            id,
            result: {
              content: [],
              structuredContent: {
                brains: [{ id: BRAIN, name: 'notes', qualifiedName: 'acme/notes' }],
              },
            },
          });
        const holding = held;
        held = undefined;
        await holding;
        json({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: 'answered by the cloud' }],
            structuredContent: {
              stdout: 'answered by the cloud',
              exitCode: 0,
              cwd: '/',
              enrichedPaths: [],
              wrote: [],
              unchanged: [],
              advisories: [],
            },
          },
        });
      });
      return;
    }
    if (path === `/v1/brains/${BRAIN}`) {
      brainReads++;
      return json({ kind: 'cloud', id: BRAIN, name: 'notes', status: 'ready', role: 'editor' });
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    brainReads: () => brainReads,
    holdNextCall: () => {
      const { promise, resolve: release } = Promise.withResolvers<void>();
      held = promise;
      return release;
    },
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

let hostHome: HostHome;
let cloud: FakeCloud;
let hosts: HostProcess[];
let inProcess: BackgroundHost | undefined;
let clients: ControlClient[];
let cleanups: (() => void)[];

beforeEach(async () => {
  hostHome = createHostHome();
  cloud = await fakeCloud();
  hosts = [];
  inProcess = undefined;
  clients = [];
  cleanups = [];
});

afterEach(async () => {
  for (const cleanup of cleanups) cleanup();
  for (const client of clients) client.close();
  await inProcess?.stop('stop');
  vi.unstubAllEnvs();
  for (const host of hosts) {
    host.sigkill();
    await host.exited;
  }
  await cloud.close();
  hostHome.remove();
}, 60_000);

function issuer(): string {
  return `${cloud.origin}/auth`;
}

function signedInEnv(): Record<string, string> {
  return {
    OK_DESKTOP_E2E_SMOKE: '1',
    OK_CLOUD_ISSUER: issuer(),
    OK_CLOUD_ORIGIN: cloud.origin,
    OK_CLOUD_TEST_CREDENTIAL_SEED: JSON.stringify([
      {
        issuer: issuer(),
        projectUrl: nativeMcpResource(cloud.origin),
        credential: {
          clientId: 'folder-sync-test',
          refreshToken: 'folder-sync-refresh',
          session: null,
          accessToken: null,
          accountId: 'usr_foldersynctest',
          accountEmail: null,
        },
      },
    ]),
  };
}

function inCloudHome<T>(run: () => T): T {
  vi.stubEnv('HOME', hostHome.home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  try {
    return run();
  } finally {
    vi.unstubAllEnvs();
  }
}

function linkFolder(signedIn: readonly ('app' | 'cli')[] = ['app']): {
  readonly projectUrl: string;
  readonly folder: string;
} {
  const brainUrl = `${cloud.origin}/brains/${BRAIN}`;
  const folder = join(hostHome.home, 'Notes');
  mkdirSync(folder);
  const pointer = {
    resource: nativeMcpResource(cloud.origin),
    issuer: issuer(),
    keyringService: 'folder-sync-test',
  };
  inCloudHome(() => {
    mkdirSync(bindingStateDir(brainUrl, folder), { recursive: true });
    if (signedIn.includes('app')) writeFederatedMcpPointer(hostHome.home, pointer);
    if (signedIn.includes('cli')) {
      mkdirSync(dirname(cliCloudPointerPath(hostHome.home)), { recursive: true });
      writeFileSync(cliCloudPointerPath(hostHome.home), JSON.stringify(pointer));
    }
  });
  mkdirSync(hostHome.paths.dataDir, { recursive: true });
  writeFileSync(
    join(hostHome.paths.dataDir, 'folder-bindings.json'),
    JSON.stringify({
      version: 1,
      imported: true,
      carried: true,
      bindings: [{ projectUrl: brainUrl, folder, principalId: PRINCIPAL }],
      retired: [],
    }),
  );
  return { projectUrl: brainUrl, folder };
}

async function startedByACall(kind: 'app' | 'cli' = 'app'): Promise<{
  readonly ps: ControlClient;
  readonly call: (folder?: string) => Promise<readonly unknown[]>;
}> {
  const host = startHostProcess({ ...hostHome, env: { ...hostHome.env, ...signedInEnv() } }, [
    '--port',
    String(await freePort()),
    '--host-kind',
    kind,
    '--trigger',
    'pipe',
  ]);
  hosts.push(host);
  const { control, discovery } = await host.confirmed();
  clients.push(control);
  const token = host.token();
  if (token === null) throw new Error('the host wrote no gateway token');
  return { ps: control, call: (folder) => brainCall(discovery.url, token, folder) };
}

function brainCall(url: string, token: string, folder?: string): Promise<readonly unknown[]> {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 'brain-call',
    method: 'tools/call',
    params: {
      name: 'exec',
      arguments: { command: 'ls', ...(folder === undefined ? { brain: 'acme/notes' } : {}) },
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'folder-sync-test', version: 'test' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  });
  return new Promise((done, fail) => {
    const sent = request(`${url}/mcp`, {
      method: 'POST',
      agent: false,
      headers: {
        'openknowledge-connection-type': 'local_mcp',
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-method': 'tools/call',
        'mcp-name': 'exec',
        'mcp-protocol-version': '2026-07-28',
        ...(folder === undefined ? {} : { [GATEWAY_CLIENT_CWD_HEADER]: folder }),
      },
    });
    sent.once('response', (response) => {
      let text = '';
      response.on('data', (chunk) => {
        text += String(chunk);
      });
      response.once('end', () => {
        const data = text.startsWith('{')
          ? text
          : (text
              .split('\n')
              .find((line) => line.startsWith('data: '))
              ?.slice('data: '.length) ?? '');
        const answer = JSON.parse(data) as { result?: { content?: unknown[] } };
        done(answer.result?.content ?? []);
      });
    });
    sent.once('error', fail);
    sent.end(body);
  });
}

async function attach(client: 'app' | 'tray'): Promise<ControlClient> {
  const connected = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client,
    version: 'test',
  });
  clients.push(connected);
  await connected.request(HOLD_REQUEST, {});
  return connected;
}

async function folderSyncWorkers(ps: ControlClient): Promise<number> {
  const processes = (await ps.request('processes')) as { kind: string }[];
  return processes.filter((entry) => entry.kind === 'folder-sync').length;
}

async function holdsOf(ps: ControlClient): Promise<ProcessHolds> {
  const status = (await ps.request('status')) as { holds?: unknown };
  return ProcessHoldsSchema.parse(status.holds);
}

const ANSWERED = { type: 'text', text: 'answered by the cloud' };

const notKeptInStep = (folder: string) => ({
  type: 'text',
  text: `Synced folder ${folder} is not being kept in step: the app is closed and the icon is off (setting: Show icon). Run \`openknowledge-cloud brains sync_folder --op.folder ${commandWord(folder)}\` to sync it now.`,
});

test('a process a call started keeps no folder in step and the call says so, until the app attaches and folder sync starts', async () => {
  const { folder } = linkFolder();
  const { ps, call } = await startedByACall();

  expect(await call()).toEqual([ANSWERED, notKeptInStep(folder)]);
  expect(await folderSyncWorkers(ps)).toBe(0);
  expect(cloud.brainReads()).toBe(0);

  await attach('app');
  await expect.poll(() => folderSyncWorkers(ps), SEEN_WITHIN).toBe(1);
  expect(cloud.brainReads()).toBeGreaterThan(0);
  expect(await call()).toEqual([ANSWERED]);
}, 90_000);

test('folder sync runs while the app or the icon holds and stops once the last of them lets go, while a call still holds the process', async () => {
  const { folder } = linkFolder();
  const { ps, call } = await startedByACall();

  const icon = await attach('tray');
  await expect.poll(() => folderSyncWorkers(ps), SEEN_WITHIN).toBe(1);
  const app = await attach('app');
  icon.close();
  await expect.poll(() => holdsOf(ps), SEEN_WITHIN).toEqual([{ kind: 'app', count: 1 }]);
  expect(await call()).toEqual([ANSWERED]);
  expect(await folderSyncWorkers(ps)).toBe(1);

  const release = cloud.holdNextCall();
  cleanups.push(release);
  const inProgress = call();
  await expect
    .poll(() => holdsOf(ps), SEEN_WITHIN)
    .toEqual([
      { kind: 'app', count: 1 },
      { kind: 'call', count: 1 },
    ]);
  app.close();
  await expect.poll(() => folderSyncWorkers(ps), SEEN_WITHIN).toBe(0);
  await expect.poll(() => holdsOf(ps), SEEN_WITHIN).toEqual([{ kind: 'call', count: 1 }]);
  release();
  expect(await inProgress).toEqual([ANSWERED, notKeptInStep(folder)]);
}, 90_000);

async function commandHoldingSync(): Promise<ControlClient> {
  const command = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'cli',
    version: 'test',
  });
  clients.push(command);
  await command.request(FOLDER_SYNC_HOLD_REQUEST, {});
  return command;
}

async function folderPhase(ps: ControlClient): Promise<string | null> {
  const listed = (await ps.request('folder-states')) as {
    state: { phase: string; pauseReason: string | null } | null;
  }[];
  const state = listed[0]?.state;
  return state ? `${state.phase}${state.pauseReason ? `:${state.pauseReason}` : ''}` : null;
}

test('a process a tool started with only the standalone CLI signed in syncs a recorded folder while a command holds sync, and stops when the command lets go', async () => {
  linkFolder(['cli']);
  const { ps } = await startedByACall('cli');
  expect(await folderSyncWorkers(ps)).toBe(0);

  const command = await commandHoldingSync();
  await expect.poll(() => folderSyncWorkers(ps), SEEN_WITHIN).toBe(1);
  expect(await holdsOf(ps)).toContainEqual({ kind: 'sync', count: 1 });
  expect(cloud.brainReads()).toBeGreaterThan(0);

  command.close();
  await expect.poll(() => folderSyncWorkers(ps), SEEN_WITHIN).toBe(0);
  await expect.poll(() => holdsOf(ps), SEEN_WITHIN).toEqual([]);
}, 90_000);

test('with the app signed in, a process the standalone CLI started does not sync with the CLI account', async () => {
  linkFolder(['app', 'cli']);
  const { ps } = await startedByACall('cli');

  await commandHoldingSync();
  await expect.poll(() => folderPhase(ps), SEEN_WITHIN).toBe('paused:signed-out');
  expect(await folderSyncWorkers(ps)).toBe(0);
  expect(cloud.brainReads()).toBe(0);
}, 90_000);

test.each(['qualified brain name', 'synced working folder'] as const)(
  'with the app signed in, a call from the standalone CLI using the %s explains that folder sync needs the app',
  async (selector) => {
    const { folder } = linkFolder(['app', 'cli']);
    writeFileSync(
      join(hostHome.paths.dataDir, 'brain-index.json'),
      JSON.stringify({
        catalogAccount: `${issuer()}|${nativeMcpResource(cloud.origin)}|${PRINCIPAL}`,
        projects: [{ id: BRAIN, name: 'Notes', qualifiedName: 'acme/notes' }],
      }),
    );
    const { call } = await startedByACall('cli');

    const answer = await call(selector === 'synced working folder' ? folder : undefined);
    const notice = answer.at(-1) as { readonly text: string };
    expect(notice.text).toContain(`Synced folder ${folder} is not being kept in step`);
    expect(notice.text).toContain('Ask the user to open the app.');
    expect(notice.text).not.toContain('brains sync_folder');
  },
  90_000,
);

async function ps(...args: string[]): Promise<string> {
  let out = '';
  const code = await runBrainCli(['ps', ...args], {
    cwd: hostHome.home,
    home: hostHome.home,
    env: {},
    io: {
      out: (text) => {
        out += text;
      },
      err: () => undefined,
    },
  });
  expect(code).toBe(0);
  return out;
}

async function startedWithStandInWorker(
  clock?: SteadyClock,
  bundlePath: string | null = null,
): Promise<{
  readonly status: ControlClient;
  readonly saving: string;
  readonly logPath: string;
}> {
  linkFolder();
  const saving = join(hostHome.home, 'saving');
  mkdirSync(saving);
  cleanups.push(() => writeFileSync(join(saving, 'saved'), ''));
  for (const [name, value] of Object.entries({
    ...signedInEnv(),
    HOME: hostHome.home,
    OPENKNOWLEDGE_CHANNEL: 'cloud',
    OK_TEST_FOLDER_EDIT_SAVE_DIR: saving,
  }))
    vi.stubEnv(name, value);
  const started = await runBackgroundHost({
    kind: 'app',
    trigger: 'pipe',
    channel: 'cloud',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    cliEntry: FOLDER_WORKER_STAND_IN,
    port: await freePort(),
    bundlePath,
    ...(clock === undefined ? {} : { clock }),
  });
  if (typeof started === 'string') throw new Error(`the host did not start (${started})`);
  inProcess = started;
  const status = await connectControlSocket(started.paths.controlSocketPath, {
    client: 'cli',
    version: 'test',
  });
  clients.push(status);
  return { status, saving, logPath: started.paths.logPath };
}

async function folderSyncWorkerPids(status: ControlClient): Promise<readonly number[]> {
  const processes = (await status.request('processes')) as { kind: string; pid: number }[];
  return processes.filter((entry) => entry.kind === 'folder-sync').map((entry) => entry.pid);
}

test('an edit folder sync has taken in and cannot save holds the process after the app lets go, ps names it, and the save gives the hold back', async () => {
  const { status, saving, logPath } = await startedWithStandInWorker();
  writeFileSync(join(saving, 'unsaved'), '');

  const app = await attach('app');
  await expect.poll(() => folderSyncWorkers(status), SEEN_WITHIN).toBe(1);
  app.close();
  await expect
    .poll(() => readFileSync(logPath, 'utf8'), SEEN_WITHIN)
    .toContain('background-host.folder-sync.stopped-with-unsaved-edits');
  expect(await holdsOf(status)).toEqual([{ kind: 'folder-edit', count: 1 }]);
  expect(await ps()).toContain('Kept running by\n  a folder edit not yet saved\n');

  writeFileSync(join(saving, 'saved'), '');
  await expect.poll(() => holdsOf(status), SEEN_WITHIN).toEqual([]);
  await expect.poll(() => folderSyncWorkers(status), SEEN_WITHIN).toBe(0);
}, 90_000);

test('an install replaced while the app holds the process stops folder sync through its own stop: an edit it cannot save holds the replaced process, ps names it as ending and what holds it, and it ends once the edit is saved', async () => {
  const bundle = join(hostHome.home, 'app.asar');
  writeFileSync(bundle, 'the installed build');
  const { status, saving, logPath } = await startedWithStandInWorker(undefined, bundle);
  const host = inProcess;
  if (host === undefined) throw new Error('the host did not start');
  writeFileSync(join(saving, 'unsaved'), '');
  await attach('app');
  await expect.poll(() => folderSyncWorkers(status), SEEN_WITHIN).toBe(1);
  let ended = false;
  void host.stopped.then(() => {
    ended = true;
  });

  writeFileSync(`${bundle}.next`, 'the next build');
  renameSync(`${bundle}.next`, bundle);
  await expect
    .poll(() => readFileSync(logPath, 'utf8'), SEEN_WITHIN)
    .toContain('background-host.folder-sync.stopped-with-unsaved-edits');
  expect(await holdsOf(status)).toContainEqual({ kind: 'folder-edit', count: 1 });
  expect(ended).toBe(false);
  const listed = await ps();
  expect(listed).toContain('Background process   ending');
  expect(listed).toContain('Kept running by\n  a folder edit not yet saved\n');
  const reported = JSON.parse(await ps('--format', 'json'));
  expect(reported).toMatchObject({
    lifetime: { state: 'ending' },
    stopping: { pid: reported.pid },
    leftoversScan: 'complete',
  });
  expect(reported.holds).toContainEqual({ kind: 'folder-edit', count: 1 });
  const verbose = JSON.parse(await ps('--format', 'json', '--verbose'));
  expect(verbose.stopping).toEqual({ pid: verbose.pid });
  expect(verbose.processes).not.toHaveProperty('stopping');

  writeFileSync(join(saving, 'saved'), '');
  expect(await host.stopped).toBe('bundle-replaced');
  expect(readFileSync(logPath, 'utf8')).not.toContain('host stop step sync failed');
}, 90_000);

test('a Quit that arrives while a replaced process waits on an edit folder sync cannot save is postponed, and the process still ends as replaced once the edit is saved', async () => {
  const bundle = join(hostHome.home, 'app.asar');
  writeFileSync(bundle, 'the installed build');
  const { status, saving, logPath } = await startedWithStandInWorker(undefined, bundle);
  const host = inProcess;
  if (host === undefined) throw new Error('the host did not start');
  writeFileSync(join(saving, 'unsaved'), '');
  const app = await attach('app');
  answeringWindows(app, () => ({ answer: 'agreed' }));
  const icon = await attach('tray');
  await expect.poll(() => folderSyncWorkers(status), SEEN_WITHIN).toBe(1);

  writeFileSync(`${bundle}.next`, 'the next build');
  renameSync(`${bundle}.next`, bundle);
  await expect
    .poll(() => readFileSync(logPath, 'utf8'), SEEN_WITHIN)
    .toContain('background-host.folder-sync.stopped-with-unsaved-edits');

  expect(await icon.request(QUIT_REQUEST, { by: 'menu' })).toEqual({ outcome: 'postponed' });
  expect(await holdsOf(status)).toContainEqual({ kind: 'folder-edit', count: 1 });

  writeFileSync(join(saving, 'saved'), '');
  expect(await host.stopped).toBe('bundle-replaced');
  inProcess = undefined;
}, 90_000);

test('a Quit that joins a replaced process held by an edit folder sync could not save before the replacement is postponed, and the process still ends as replaced once the edit is saved', async () => {
  const bundle = join(hostHome.home, 'app.asar');
  writeFileSync(bundle, 'the installed build');
  const { status, saving, logPath } = await startedWithStandInWorker(undefined, bundle);
  const host = inProcess;
  if (host === undefined) throw new Error('the host did not start');
  writeFileSync(join(saving, 'unsaved'), '');
  const app = await attach('app');
  await expect.poll(() => folderSyncWorkers(status), SEEN_WITHIN).toBe(1);
  app.close();
  await expect
    .poll(() => readFileSync(logPath, 'utf8'), SEEN_WITHIN)
    .toContain('background-host.folder-sync.stopped-with-unsaved-edits');
  expect(await holdsOf(status)).toEqual([{ kind: 'folder-edit', count: 1 }]);
  const icon = await attach('tray');

  writeFileSync(`${bundle}.next`, 'the next build');
  renameSync(`${bundle}.next`, bundle);
  await expect.poll(() => ps(), SEEN_WITHIN).toContain('Background process   ending');

  expect(await icon.request(QUIT_REQUEST, { by: 'menu' })).toEqual({ outcome: 'postponed' });
  expect(await holdsOf(status)).toContainEqual({ kind: 'folder-edit', count: 1 });

  writeFileSync(join(saving, 'saved'), '');
  expect(await host.stopped).toBe('bundle-replaced');
  inProcess = undefined;
}, 90_000);

test('a Quit that joins a replaced process while a call is still in progress leaves folder sync running until the call finishes, then the replaced end stops folder sync itself and the Quit is postponed by the edit it cannot save', async () => {
  const bundle = join(hostHome.home, 'app.asar');
  writeFileSync(bundle, 'the installed build');
  const { status, saving, logPath } = await startedWithStandInWorker(undefined, bundle);
  const host = inProcess;
  if (host === undefined) throw new Error('the host did not start');
  const token = readGatewayToken(hostHome.paths.tokenPath);
  if (token === null) throw new Error('the host wrote no gateway token');
  writeFileSync(join(saving, 'unsaved'), '');
  const app = await attach('app');
  const asked = answeringWindows(app, () => ({ answer: 'agreed' }));
  const icon = await attach('tray');
  await expect.poll(() => folderSyncWorkers(status), SEEN_WITHIN).toBe(1);
  const release = cloud.holdNextCall();
  cleanups.push(release);
  const inProgress = brainCall(host.url, token);
  await expect.poll(() => holdsOf(status), SEEN_WITHIN).toContainEqual({ kind: 'call', count: 1 });

  writeFileSync(`${bundle}.next`, 'the next build');
  renameSync(`${bundle}.next`, bundle);
  await expect.poll(() => ps(), SEEN_WITHIN).toContain('Background process   ending');
  let quitAnswered = false;
  const quitting = icon.request(QUIT_REQUEST, { by: 'menu' }).then((reply) => {
    quitAnswered = true;
    return reply;
  });
  await expect.poll(() => asked, SEEN_WITHIN).toContain(QUIT_WINDOWS_ASK);

  expect(await folderSyncRunning(app)).toEqual({ running: true });
  expect(await holdsOf(app)).not.toContainEqual({ kind: 'folder-edit', count: 1 });
  expect(quitAnswered).toBe(false);

  release();
  expect(await inProgress).toContainEqual(ANSWERED);
  expect(await quitting).toEqual({ outcome: 'postponed' });
  await expect
    .poll(() => readFileSync(logPath, 'utf8'), SEEN_WITHIN)
    .toContain('background-host.folder-sync.stopped-with-unsaved-edits');
  expect(await holdsOf(app)).toContainEqual({ kind: 'folder-edit', count: 1 });
  expect(await folderSyncRunning(app)).toEqual({ running: false });

  writeFileSync(join(saving, 'saved'), '');
  expect(await host.stopped).toBe('bundle-replaced');
  inProcess = undefined;
}, 90_000);

test('a folder worker that exits while it holds an edit it has not saved gives its hold back', async () => {
  const { status, saving, logPath } = await startedWithStandInWorker();
  writeFileSync(join(saving, 'unsaved'), '');

  const app = await attach('app');
  await expect.poll(() => folderSyncWorkers(status), SEEN_WITHIN).toBe(1);
  app.close();
  await expect
    .poll(() => readFileSync(logPath, 'utf8'), SEEN_WITHIN)
    .toContain('background-host.folder-sync.stopped-with-unsaved-edits');
  expect(await holdsOf(status)).toEqual([{ kind: 'folder-edit', count: 1 }]);
  expect(await folderSyncWorkers(status)).toBe(1);

  writeFileSync(join(saving, 'crashed'), '');
  await expect.poll(() => folderSyncWorkers(status), SEEN_WITHIN).toBe(0);
  await expect.poll(() => holdsOf(status), SEEN_WITHIN).toEqual([]);
}, 90_000);

test('folder sync holds the process from the last let-go until its stop settles, and gives the hold back when the stop settles with every edit saved', async () => {
  const { status, saving } = await startedWithStandInWorker();

  const app = await attach('app');
  await expect.poll(() => folderSyncWorkers(status), SEEN_WITHIN).toBe(1);
  app.close();
  await expect
    .poll(() => holdsOf(status), SEEN_WITHIN)
    .toEqual([{ kind: 'folder-edit', count: 1 }]);
  expect(await folderSyncWorkers(status)).toBe(1);

  writeFileSync(join(saving, 'saved'), '');
  await expect.poll(() => holdsOf(status), SEEN_WITHIN).toEqual([]);
  expect(await folderSyncWorkers(status)).toBe(0);
}, 90_000);

test('an app that attaches while folder sync is still stopping starts it again once the stop settles, and the stop leaves no hold behind', async () => {
  const { status, saving } = await startedWithStandInWorker();

  const first = await attach('app');
  await expect.poll(() => folderSyncWorkerPids(status), SEEN_WITHIN).toHaveLength(1);
  const [stopping] = await folderSyncWorkerPids(status);
  first.close();
  await expect
    .poll(() => holdsOf(status), SEEN_WITHIN)
    .toEqual([{ kind: 'folder-edit', count: 1 }]);
  await attach('app');
  expect(await holdsOf(status)).toEqual([
    { kind: 'app', count: 1 },
    { kind: 'folder-edit', count: 1 },
  ]);

  writeFileSync(join(saving, 'saved'), '');
  await expect.poll(() => holdsOf(status), SEEN_WITHIN).toEqual([{ kind: 'app', count: 1 }]);
  await expect
    .poll(
      async () => (await folderSyncWorkerPids(status)).filter((pid) => pid !== stopping),
      SEEN_WITHIN,
    )
    .toHaveLength(1);
  expect(await holdsOf(status)).toEqual([{ kind: 'app', count: 1 }]);
}, 90_000);

test('with the ten minutes over and the app gone, the process stays while folder sync withholds its save, the status answer names the hold, and it ends once the save is reported', async () => {
  const time = controlledClock();
  const { status, saving, logPath } = await startedWithStandInWorker(time.clock);
  writeFileSync(join(saving, 'unsaved'), '');
  const app = await attach('app');
  await expect.poll(() => folderSyncWorkerPids(status), SEEN_WITHIN).toHaveLength(1);
  const [worker] = await folderSyncWorkerPids(status);
  await expect.poll(() => existsSync(join(saving, `ready-${worker}`)), SEEN_WITHIN).toBe(true);
  time.advance(10 * 60_000);
  app.close();
  await expect
    .poll(() => readFileSync(logPath, 'utf8'), SEEN_WITHIN)
    .toContain('background-host.folder-sync.stopped-with-unsaved-edits');
  expect(await holdsOf(status)).toEqual([{ kind: 'folder-edit', count: 1 }]);
  expect(((await status.request('status')) as { lifetime?: unknown }).lifetime).toEqual({
    state: 'serving',
    waitEndsInMs: 0,
  });
  const running = inProcess;
  if (running === undefined) throw new Error('the host is not running');

  writeFileSync(join(saving, 'saved'), '');
  expect(await running.stopped).toBe('idle');
  inProcess = undefined;
}, 90_000);

async function folderSyncRunning(status: ControlClient): Promise<unknown> {
  return status.request(FOLDER_SYNC_RUNNING_REQUEST);
}

async function lifetimeOf(status: ControlClient): Promise<unknown> {
  return ((await status.request('status')) as { lifetime?: unknown }).lifetime;
}

function answeringWindows(
  app: ControlClient,
  reply: () => QuitWindowsReply | Promise<QuitWindowsReply>,
) {
  const asked: string[] = [];
  app.answer((kind) => {
    asked.push(kind);
    return kind === QUIT_WINDOWS_ASK ? reply() : null;
  });
  return asked;
}

test('a Quit with the app attached asks its windows first while the process and folder sync keep running, and a Stay ends it with nothing stopped', async () => {
  const { status } = await startedWithStandInWorker();
  const app = await attach('app');
  const answer = Promise.withResolvers<QuitWindowsReply>();
  const windowsAsked = Promise.withResolvers<void>();
  const asked = answeringWindows(app, () => {
    windowsAsked.resolve();
    return answer.promise;
  });
  await expect.poll(() => folderSyncWorkers(status), SEEN_WITHIN).toBe(1);
  const icon = await attach('tray');

  const quit = icon.request(QUIT_REQUEST, { by: 'menu' });
  await windowsAsked.promise;
  expect(await lifetimeOf(status)).toMatchObject({ state: 'serving' });
  expect(await folderSyncRunning(status)).toEqual({ running: true });
  expect(await folderSyncWorkers(status)).toBe(1);

  answer.resolve({ answer: 'stayed' });
  expect(await quit).toEqual({ outcome: 'stayed' });
  expect(asked).toEqual([QUIT_WINDOWS_ASK]);
  expect(await lifetimeOf(status)).toMatchObject({ state: 'serving' });
  expect(await folderSyncRunning(status)).toEqual({ running: true });
  expect(await folderSyncWorkers(status)).toBe(1);
  expect(await holdsOf(status)).toEqual([
    { kind: 'app', count: 1 },
    { kind: 'icon', count: 1 },
  ]);
}, 90_000);

test('a stop that closes the app connection while its windows are still asked keeps its own reason, and the unanswered Quit does not join it', async () => {
  const { status } = await startedWithStandInWorker();
  const app = await attach('app');
  const windowsAsked = Promise.withResolvers<void>();
  answeringWindows(app, () => {
    windowsAsked.resolve();
    return new Promise<QuitWindowsReply>(() => undefined);
  });
  await expect.poll(() => folderSyncWorkers(status), SEEN_WITHIN).toBe(1);
  const icon = await attach('tray');
  const running = inProcess;
  if (running === undefined) throw new Error('the host is not running');

  const quit = icon.request(QUIT_REQUEST, { by: 'menu' }).catch(() => undefined);
  await windowsAsked.promise;
  await running.stop('update');
  expect(await running.stopped).toBe('update');
  inProcess = undefined;
  await quit;
}, 90_000);

test('an app that goes away while its windows are asked lets the Quit go on and stop the process', async () => {
  const { status } = await startedWithStandInWorker();
  const app = await attach('app');
  const windowsAsked = Promise.withResolvers<void>();
  answeringWindows(app, () => {
    windowsAsked.resolve();
    return new Promise<QuitWindowsReply>(() => undefined);
  });
  await expect.poll(() => folderSyncWorkers(status), SEEN_WITHIN).toBe(1);
  const icon = await attach('tray');
  const running = inProcess;
  if (running === undefined) throw new Error('the host is not running');

  const quit = icon.request(QUIT_REQUEST, { by: 'menu' });
  await windowsAsked.promise;
  app.close();
  expect(await quit).toEqual({ outcome: 'quitting' });
  expect(await running.stopped).toBe('quit');
  inProcess = undefined;
}, 90_000);

test('once the windows agree, an edit folder sync cannot save postpones the Quit: nothing stops, nothing is announced, and folder sync carries on', async () => {
  const { status, saving } = await startedWithStandInWorker();
  const app = await attach('app');
  const events: Record<string, unknown>[] = [];
  await app.subscribe(['menu'], (_topic, event) => {
    events.push(event);
  });
  answeringWindows(app, () => ({ answer: 'agreed' }));
  await expect.poll(() => folderSyncWorkers(status), SEEN_WITHIN).toBe(1);
  writeFileSync(join(saving, 'unsaved'), '');
  writeLaunchRequest(hostHome.paths, { trigger: 'login' });
  const icon = await attach('tray');

  expect(await icon.request(QUIT_REQUEST, { by: 'menu' })).toEqual({ outcome: 'postponed' });
  expect(existsSync(hostHome.paths.launchRequestPath)).toBe(true);
  expect(await lifetimeOf(status)).toMatchObject({ state: 'serving' });
  await expect.poll(() => folderSyncRunning(status), SEEN_WITHIN).toEqual({ running: true });
  expect(events.filter((event) => event.kind === 'stopping')).toEqual([]);
  expect(inProcess).toBeDefined();
}, 90_000);

test('once the windows agree and every edit is saved, the Quit stops the process, announces a quit to the app, and records nothing', async () => {
  const { status } = await startedWithStandInWorker();
  const app = await attach('app');
  const events: Record<string, unknown>[] = [];
  await app.subscribe(['menu'], (_topic, event) => {
    events.push(event);
  });
  const asked = answeringWindows(app, () => ({ answer: 'agreed' }));
  await expect.poll(() => folderSyncWorkers(status), SEEN_WITHIN).toBe(1);
  const icon = await attach('tray');
  const running = inProcess;
  if (running === undefined) throw new Error('the host is not running');

  expect(await icon.request(QUIT_REQUEST, { by: 'menu' })).toEqual({ outcome: 'quitting' });
  expect(await running.stopped).toBe('quit');
  inProcess = undefined;
  expect(asked).toEqual([QUIT_WINDOWS_ASK]);
  expect(events).toContainEqual({ kind: 'stopping', reason: 'quit' });
}, 90_000);

test('with the app not running a Quit asks only folder sync: an edit it cannot save postpones it, and once saved the Quit stops the process', async () => {
  const { status, saving } = await startedWithStandInWorker();
  const icon = await attach('tray');
  const iconAsked: string[] = [];
  icon.answer((kind) => {
    iconAsked.push(kind);
    return null;
  });
  await expect.poll(() => folderSyncWorkers(status), SEEN_WITHIN).toBe(1);
  writeFileSync(join(saving, 'unsaved'), '');

  expect(await icon.request(QUIT_REQUEST, { by: 'tray' })).toEqual({ outcome: 'postponed' });
  expect(await lifetimeOf(status)).toMatchObject({ state: 'serving' });

  writeFileSync(join(saving, 'saved'), '');
  const running = inProcess;
  if (running === undefined) throw new Error('the host is not running');
  expect(await icon.request(QUIT_REQUEST, { by: 'tray' })).toEqual({ outcome: 'quitting' });
  expect(await running.stopped).toBe('quit');
  inProcess = undefined;
  expect(iconAsked).toEqual([]);
}, 90_000);
