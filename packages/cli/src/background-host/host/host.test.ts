import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { requestCloudTokenResult } from '@inkeep/openknowledge-core/cloud-token-client';
import {
  BRAIN_STOP_WAIT_MS,
  backgroundHostPaths,
  type ControlClient,
  connectControlSocket,
  readClientInfo,
  readGatewayDiscovery,
  readStartBrainServerReply,
  START_BRAIN_SERVER_REQUEST,
  serveCloudTokens,
} from '@inkeep/openknowledge-core/server';
import { discoverLocalBrains, openLocalBrain } from '@inkeep/openknowledge-local-brain';
import { isProcessAlive, RUNTIME_VERSION, readServerLock } from '@inkeep/openknowledge-server';
import { afterEach, assert, beforeEach, describe, expect, test, vi } from 'vitest';
import { createServerStartHold } from '../../commands/ready-lock-hold.test-helper.ts';
import { PACKAGE_VERSION } from '../../constants.ts';
import { endRegisteredProcesses } from '../registry/end-registered.ts';
import { caseTimeLeft } from '../testing/case-time.test-helper.ts';
import {
  CLI_ENTRY,
  createHostHome,
  freePort,
  type HostHome,
  type HostProcess,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../testing/host-process.test-helper.ts';
import { createLocalFolderBrain } from '../testing/local-folder-brain.test-helper.ts';
import { START_RETRY_WAITS_MS } from './start-retries.ts';

const SHELL = resolve(import.meta.dirname, '../../../dist/public');

let hostHome: HostHome;
let hosts: HostProcess[];

function start(port = 0) {
  const host = startHostProcess(hostHome, ['--port', String(port)]);
  hosts.push(host);
  return host;
}

async function mcp(
  url: string,
  token: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const response = await fetch(`${url}/mcp`, {
    method: 'POST',
    headers: {
      'openknowledge-connection-type': 'cli',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text() };
}

const call = (name: string, args: Record<string, unknown>) => ({
  jsonrpc: '2.0',
  id: 2,
  method: 'tools/call',
  params: { name, arguments: args },
});

let brainLockDirs: string[];

async function folderBrain(alias: string, options: Parameters<typeof createLocalFolderBrain>[1]) {
  const brain = await createLocalFolderBrain(alias, options);
  if (brain.lockDir !== undefined) brainLockDirs.push(brain.lockDir);
  return brain;
}

beforeEach(() => {
  hostHome = createHostHome();
  hosts = [];
  brainLockDirs = [];
});

afterEach(async () => {
  for (const host of hosts) {
    host.sigkill();
    await host.exited;
  }
  await stopHostAndServers(hostHome.paths, brainLockDirs);
  hostHome.remove();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

describe('headless background host', () => {
  test('starts, owns the discovery file and reports status over the control socket', async () => {
    const explicitPort = await freePort();
    const host = start(explicitPort);
    const { discovery, control } = await host.confirmed();
    expect(discovery).toMatchObject({ port: explicitPort, host: 'cli', pid: host.child.pid });
    expect(await control.request('status')).toMatchObject({
      url: `http://127.0.0.1:${explicitPort}`,
      host: 'cli',
      portFallback: false,
      directUrls: 'enabled',
      children: [],
    });
    control.close();
  }, 60_000);

  test('a second start finds the live host and exits without taking over', async () => {
    const first = start();
    const { discovery, control } = await first.confirmed();
    control.close();
    const second = start();
    expect(await second.exited).toBe(0);
    const again = await first.confirmed();
    expect(again.discovery.pid).toBe(discovery.pid);
    again.control.close();
  }, 60_000);

  test('a held fixed port moves the gateway to a dynamic port, rotates the token and disables direct URLs', async ({
    onTestFinished,
  }) => {
    const squatter = createServer();
    const listening = once(squatter, 'listening');
    squatter.listen(0, '127.0.0.1');
    onTestFinished(() => new Promise<void>((resolve) => squatter.close(() => resolve())));
    await listening;
    const address = squatter.address();
    assert(address !== null && typeof address !== 'string');
    const requestedPort = address.port;
    const host = start(requestedPort);
    const { discovery, control } = await host.confirmed();
    expect(discovery.pid).toBe(host.child.pid);
    expect(discovery.port).not.toBe(requestedPort);
    expect(await control.request('status')).toMatchObject({
      portFallback: true,
      directUrls: 'disabled',
    });
    expect(await control.request('menu-view')).toMatchObject({
      mcp: { state: 'port-in-use', localUrl: null, port: requestedPort },
    });
    control.close();
    const log = readFileSync(hostHome.paths.logPath, 'utf8');
    expect(log).toContain('direct URLs disabled');
  }, 60_000);

  test('status counts only the app’s live chats, never agents calling through the gateway, admitted or refused', async () => {
    await folderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
    const host = start();
    const { discovery, control } = await host.confirmed();
    const token = host.token() ?? '';
    expect(await control.request('status')).toMatchObject({ agents: 0 });
    for (const [id, name] of [
      ['agent-a', 'claude-code'],
      ['agent-a', 'claude-code'],
      ['agent-b', 'codex'],
    ])
      expect(
        (
          await mcp(
            discovery.url,
            token,
            call('exec', { brain: 'projects/notes', command: 'ls' }),
            {
              'openknowledge-session-id': id,
              'openknowledge-session-name': name,
            },
          )
        ).status,
      ).toBe(200);
    const refused = await mcp(
      discovery.url,
      'wrong',
      call('exec', { brain: 'projects/notes', command: 'ls' }),
      {
        'openknowledge-session-id': 'intruder',
        'openknowledge-session-name': 'cursor',
      },
    );
    expect(refused.status).toBe(401);
    for (const target of [
      `/gateway-owner-proof?nonce=${'d'.repeat(64)}`,
      `/./gateway-owner-proof?nonce=${'d'.repeat(64)}`,
      `/x/../gateway-owner-proof?nonce=${'d'.repeat(64)}`,
      `${discovery.url}/gateway-owner-proof?nonce=${'d'.repeat(64)}`,
    ])
      expect(
        await rawGet(discovery.url, target, {
          'openknowledge-session-id': 'proof-forger',
          'openknowledge-session-name': 'cursor',
        }),
        target,
      ).toBe(200);
    for (const target of ['//', '//[', '//a:99999/'])
      expect(
        await rawGet(discovery.url, target, {
          'openknowledge-session-id': 'unparsable-forger',
          'openknowledge-session-name': 'cursor',
        }),
        target,
      ).toBe(400);
    expect(await control.request('status')).toMatchObject({ agents: 0 });
    control.close();
  }, 60_000);

  test('the menu model lists the brains agents can reach, and an agent using one adds no agent row', async ({
    task,
  }) => {
    const timeLeft = caseTimeLeft(task.timeout);
    await folderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
    await folderBrain('archive', { stateRoot: hostHome.paths.stateRoot });
    const host = start();
    const { discovery, control } = await host.confirmed();
    const token = host.token() ?? '';
    const idle = await vi.waitFor(
      async () => {
        const view = (await control.request('menu-view')) as {
          product: string;
          reach: string;
          agents: unknown[];
          local: { name: string }[];
          cloud: unknown[];
        };
        expect(view.local.map((brain) => brain.name)).toEqual(['archive', 'notes']);
        return view;
      },
      { timeout: timeLeft() },
    );
    expect(idle.product).toBe(DESKTOP_PRODUCTS.cloud.productName);
    expect(idle.agents).toEqual([]);
    expect(idle.reach).toBe('signed-out');
    expect(idle.cloud).toEqual([]);
    const ran = await mcp(
      discovery.url,
      token,
      call('exec', { brain: 'projects/notes', command: 'ls' }),
      { 'openknowledge-session-id': 'session-1', 'openknowledge-session-name': 'claude-code' },
    );
    expect(ran.status).toBe(200);
    const used = await vi.waitFor(
      async () => {
        const view = (await control.request('menu-view')) as { local: { name: string }[] };
        expect(view.local.map((brain) => brain.name).toSorted()).toEqual(['archive', 'notes']);
        return view;
      },
      { timeout: timeLeft() },
    );
    expect(used).toMatchObject({
      product: DESKTOP_PRODUCTS.cloud.productName,
      local: [
        expect.objectContaining({ name: 'notes', status: 'In use', tone: 'active' }),
        expect.anything(),
      ],
      agents: [],
    });
    control.close();
  }, 120_000);

  test('a silent menu client is pushed a view change when the app reports its chats and again when the app disconnects, and the next view shows each', async ({
    task,
  }) => {
    const timeLeft = caseTimeLeft(task.timeout);
    const notes = await folderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
    const host = start();
    const { control } = await host.confirmed();
    const pushes: Record<string, unknown>[] = [];
    await control.subscribe(['menu'], (_topic, event) => {
      pushes.push(event);
    });
    const viewPushes = () => pushes.filter((event) => event.kind === 'view').length;
    const chats = async () =>
      ((await control.request('menu-view')) as { agents: { name: string }[] }).agents.map(
        (agent) => agent.name,
      );
    const app = await connectControlSocket(hostHome.paths.controlSocketPath, {
      client: 'app',
      version: 'test',
    });
    const before = viewPushes();
    await app.request('app-chats', {
      chats: [
        {
          threadId: 't-1',
          title: 'Draft the plan',
          agentId: 'claude-code',
          agentName: 'Claude Code',
          brain: { kind: 'folder', projectId: notes.projectId },
          state: 'working',
          lastActivityAt: Date.now(),
        },
      ],
    });
    await vi.waitFor(() => expect(viewPushes()).toBeGreaterThan(before), { timeout: timeLeft() });
    expect(await chats()).toEqual(['Draft the plan']);
    const reported = viewPushes();
    app.close();
    await vi.waitFor(() => expect(viewPushes()).toBeGreaterThan(reported), {
      timeout: timeLeft(),
    });
    expect(await chats()).toEqual([]);
    control.close();
  }, 60_000);

  test('a tool call through the gateway starts the brain as a supervised child', async ({
    task,
  }) => {
    const timeLeft = caseTimeLeft(task.timeout);
    await folderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
    const host = start();
    const { discovery, control } = await host.confirmed();
    const token = host.token() ?? '';
    await vi.waitFor(
      async () => {
        const listed = await mcp(discovery.url, token, call('brains', {}));
        expect(listed.status).toBe(200);
        expect(listed.text).toContain('this-device/notes');
      },
      { timeout: timeLeft() },
    );
    const ran = await mcp(
      discovery.url,
      token,
      call('exec', { brain: 'projects/notes', command: 'ls' }),
    );
    expect(ran.status).toBe(200);
    expect(ran.text).not.toContain('"isError":true');
    expect(await control.request('status')).toMatchObject({
      children: [expect.objectContaining({ alias: 'notes', serving: 'running', owner: 'spawned' })],
    });
    control.close();
  }, 120_000);

  test('stop-brain stops one running brain by name and names the running ones for an unknown name', async () => {
    await folderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
    const host = start();
    const { discovery, control } = await host.confirmed();
    await mcp(
      discovery.url,
      host.token() ?? '',
      call('exec', { brain: 'projects/notes', command: 'ls' }),
    );
    expect(await control.request('stop-project', { name: 'nope' })).toEqual({
      kind: 'unknown',
      running: ['notes'],
    });
    expect(await control.request('stop-project', { name: 'notes' })).toEqual({
      kind: 'stopped',
      forced: false,
    });
    expect(await control.request('status')).toMatchObject({
      children: [expect.objectContaining({ alias: 'notes', serving: 'stopped', owner: null })],
    });
    expect(await control.request('stop-project', { name: 'notes' })).toEqual({
      kind: 'unknown',
      running: [],
    });
    control.close();
  }, 120_000);

  test.skipIf(process.platform === 'win32')(
    'stop-brain stops a brain whose server is listed while it is still starting',
    async () => {
      await folderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
      const held = createServerStartHold(join(hostHome.home, 'start-hold'));
      const host = startHostProcess(hostHome, ['--port', '0'], {
        env: {
          ...hostHome.env,
          ...held.env,
          NODE_OPTIONS: [hostHome.env.NODE_OPTIONS, ...held.nodeArgs].filter(Boolean).join(' '),
        },
      });
      hosts.push(host);
      const { discovery, control } = await host.confirmed();
      void mcp(
        discovery.url,
        host.token() ?? '',
        call('exec', { brain: 'projects/notes', command: 'ls' }),
      ).catch(() => undefined);
      await expect.poll(() => held.isHeld(), { timeout: 60_000 }).toBe(true);
      const listed = (await control.request('processes')) as {
        kind: string;
        project?: string;
        pid: number;
      }[];
      const childPid = listed.find(
        (entry) => entry.kind === 'project-server' && entry.project === 'notes',
      )?.pid;
      assert(childPid !== undefined);
      expect(await control.request('status')).toMatchObject({
        children: [expect.objectContaining({ alias: 'notes', serving: 'starting', owner: null })],
      });

      expect(
        await control.request('stop-project', { name: 'notes' }, { timeoutMs: BRAIN_STOP_WAIT_MS }),
      ).toMatchObject({ kind: 'stopped' });
      expect(isProcessAlive(childPid)).toBe(false);
      expect(await control.request('processes')).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ project: 'notes' })]),
      );
      control.close();
    },
    120_000,
  );

  test.skipIf(process.platform === 'win32')(
    'stop-brain-by-id stops a server still starting without a brain ID only at the folder the request names',
    async () => {
      const folder = join(hostHome.home, 'notes');
      mkdirSync(folder);
      writeFileSync(join(folder, 'hello.md'), '# Hello\n');
      const held = createServerStartHold(join(hostHome.home, 'start-hold'));
      const host = startHostProcess(hostHome, ['--port', '0'], {
        env: {
          ...hostHome.env,
          ...held.env,
          NODE_OPTIONS: [hostHome.env.NODE_OPTIONS, ...held.nodeArgs].filter(Boolean).join(' '),
        },
      });
      hosts.push(host);
      const { control } = await host.confirmed();
      const app = await connectControlSocket(hostHome.paths.controlSocketPath, {
        client: 'app',
        version: 'test',
      });
      void app
        .request(START_BRAIN_SERVER_REQUEST, {
          mode: 'start-or-reuse',
          waiterId: 'window-1',
          target: { kind: 'folder', folder },
          serverOptions: { reactShellDistDir: SHELL, terminalAuthAvailable: false },
        })
        .catch(() => undefined);
      await expect.poll(() => held.isHeld(), { timeout: 60_000 }).toBe(true);
      const { children } = (await control.request('status')) as {
        children: { lockDir: string; alias: string; serving: string; projectId?: string }[];
      };
      const [starting] = children;
      assert(starting !== undefined);
      brainLockDirs.push(starting.lockDir);
      expect(starting).toMatchObject({ serving: 'starting' });
      expect(starting.projectId).toBeUndefined();
      const brainId = 'brn_01jcx3r7m8e9fq2v5w6yz0abcd';
      const limits = { timeoutMs: BRAIN_STOP_WAIT_MS };
      expect(
        await control.request(
          'stop-brain-by-id',
          { brainId, lockDir: join(hostHome.home, 'elsewhere') },
          limits,
        ),
      ).toEqual({ kind: 'unknown', running: [starting.alias] });
      expect(
        await control.request('stop-brain-by-id', { brainId, lockDir: starting.lockDir }, limits),
      ).toMatchObject({ kind: 'stopped' });
      app.close();
      control.close();
    },
    120_000,
  );

  test('stop drains the host, releases the discovery file and leaves its brain servers running', async () => {
    const notes = await folderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
    const host = start();
    const { discovery, control } = await host.confirmed();
    await mcp(
      discovery.url,
      host.token() ?? '',
      call('exec', { brain: 'projects/notes', command: 'ls' }),
    );
    const childLockDir = notes.lockDir;
    const childPid = readServerLock(childLockDir)?.pid;
    assert(childPid !== undefined);
    const began = Date.now();
    await control.request('stop');
    expect(await host.exited).toBe(0);
    expect(Date.now() - began).toBeLessThan(20_000);
    expect(existsSync(hostHome.paths.discoveryPath)).toBe(false);
    expect([readServerLock(childLockDir)?.pid, isProcessAlive(childPid)]).toEqual([childPid, true]);
  }, 120_000);

  test('a drain before an app update exits the host, keeps brain servers, and the next host reports its version', async () => {
    const notes = await folderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
    const host = start();
    const { discovery, control } = await host.confirmed();
    await mcp(
      discovery.url,
      host.token() ?? '',
      call('exec', { brain: 'projects/notes', command: 'ls' }),
    );
    await control.request('drain');
    expect(await host.exited).toBe(0);
    const childLockDir = notes.lockDir;
    const childPid = readServerLock(childLockDir)?.pid;
    expect(childPid).toBeDefined();
    const next = start();
    const taken = await next.confirmed();
    expect(taken.discovery.runtimeVersion).toBe(RUNTIME_VERSION);
    const ran = await mcp(
      taken.discovery.url,
      next.token() ?? '',
      call('exec', { brain: 'projects/notes', command: 'ls' }),
    );
    expect(ran.status).toBe(200);
    const app = await connectControlSocket(hostHome.paths.controlSocketPath, {
      client: 'app',
      version: 'test',
    });
    try {
      const reply = readStartBrainServerReply(
        await app.request(START_BRAIN_SERVER_REQUEST, {
          mode: 'start-or-reuse',
          waiterId: 'adopt-after-drain',
          target: { kind: 'folder', folder: notes.contentRoot },
          serverOptions: { terminalAuthAvailable: false },
        }),
      );
      expect(reply).toMatchObject({ kind: 'ready', outcome: 'reused' });
    } finally {
      app.close();
    }
    expect(readServerLock(childLockDir)?.pid).toBe(childPid);
    expect(await taken.control.request('status')).toMatchObject({
      version: PACKAGE_VERSION,
      children: [expect.objectContaining({ alias: 'notes', owner: 'adopted' })],
    });
    taken.control.close();
  }, 120_000);

  test('a stop that cannot reach the host neither retires nor signals a brain server the next host adopted after a drain', async () => {
    const notes = await folderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
    const host = start();
    const { discovery, control } = await host.confirmed();
    const ran = await mcp(
      discovery.url,
      host.token() ?? '',
      call('exec', { brain: 'projects/notes', command: 'ls' }),
    );
    expect(ran.status).toBe(200);
    expect(ran.text).not.toContain('"isError":true');
    const childPid = readServerLock(notes.lockDir)?.pid;
    assert(childPid !== undefined);
    await control.request('drain');
    expect(await host.exited).toBe(0);
    expect({
      pid: readServerLock(notes.lockDir)?.pid,
      alive: isProcessAlive(childPid),
    }).toEqual({ pid: childPid, alive: true });
    const next = start();
    const taken = await next.confirmed();
    const app = await connectControlSocket(hostHome.paths.controlSocketPath, {
      client: 'app',
      version: 'test',
    });
    try {
      const reply = readStartBrainServerReply(
        await app.request(START_BRAIN_SERVER_REQUEST, {
          mode: 'start-or-reuse',
          waiterId: 'adopt-after-drain',
          target: { kind: 'folder', folder: notes.contentRoot },
          serverOptions: { terminalAuthAvailable: false },
        }),
      );
      expect(reply).toMatchObject({ kind: 'ready', outcome: 'reused' });
    } finally {
      app.close();
    }
    expect(readServerLock(notes.lockDir)?.pid).toBe(childPid);
    expect(await taken.control.request('status')).toMatchObject({
      children: [expect.objectContaining({ alias: 'notes', owner: 'adopted' })],
    });
    taken.control.close();
    const retired: string[] = [];
    const sent: [number, NodeJS.Signals][] = [];
    const swept = await endRegisteredProcesses(
      hostHome.paths,
      {
        retireWaitMs: 100,
        termGraceMs: 50,
        killWaitMs: 50,
        pollMs: 10,
        retire: async (lockDir) => {
          retired.push(lockDir);
          return { kind: 'refused', reason: 'not-asked', message: 'recorded, not sent' };
        },
        signal: (pid, signal) => {
          sent.push([pid, signal]);
        },
      },
      new Set([process.pid]),
      undefined,
      (entry) => entry.kind === 'project-server',
    );
    expect({ retired, sent }).toEqual({ retired: [], sent: [] });
    expect(swept.ended).toEqual([]);
    expect(swept.left).toEqual([
      {
        entry: expect.objectContaining({ pid: childPid, kind: 'project-server' }),
        reason: `its background process (pid ${taken.discovery.pid}) still runs it, so it was not signalled`,
        endManually: false,
      },
    ]);
    expect([readServerLock(notes.lockDir)?.pid, isProcessAlive(childPid)]).toEqual([
      childPid,
      true,
    ]);
  }, 120_000);

  test('a killed host leaves a stale discovery file that the next host takes over', async () => {
    const first = start();
    const { control } = await first.confirmed();
    control.close();
    first.sigkill();
    await first.exited;
    const second = start();
    const { discovery, control: next } = await second.confirmed();
    expect(discovery.pid).toBe(second.child.pid);
    next.close();
  }, 60_000);

  test('an app-install host serves the Cloud token socket', async () => {
    const appHost = startHostProcess(
      {
        ...hostHome,
        env: {
          ...hostHome.env,
          OK_DESKTOP_E2E_SMOKE: '1',
          OK_CLOUD_TEST_CREDENTIAL_SEED: '[]',
        },
      },
      ['--port', '0', '--host-kind', 'app'],
    );
    hosts.push(appHost);
    const { control } = await appHost.confirmed();
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    try {
      expect(await requestCloudTokenResult(hostHome.home, 'ftp://not-a-cloud')).toMatchObject({
        kind: 'bad-request',
      });
    } finally {
      vi.unstubAllEnvs();
    }
    control.close();
  }, 60_000);

  test.each(['stable', 'beta'] as const)(
    'the host runs on %s under its own channel home without touching Cloud',
    async (channel) => {
      const paths = backgroundHostPaths(DESKTOP_PRODUCTS[channel], hostHome.home);
      const host = startHostProcess(
        {
          ...hostHome,
          paths,
          env: {
            ...hostHome.env,
            OPENKNOWLEDGE_CHANNEL: channel,
            OK_DESKTOP_E2E_SMOKE: '1',
            OK_CLOUD_TEST_CREDENTIAL_SEED: '[]',
          },
        },
        ['--port', '0', '--host-kind', 'app'],
      );
      hosts.push(host);
      const { control, discovery } = await host.confirmed();
      expect(discovery.controlSocket).toBe(paths.controlSocketPath);
      expect(existsSync(paths.discoveryPath)).toBe(true);
      expect(
        existsSync(backgroundHostPaths(DESKTOP_PRODUCTS.cloud, hostHome.home).discoveryPath),
      ).toBe(false);
      control.close();
    },
    60_000,
  );

  test('the host refuses to run on an unknown channel', async () => {
    const child = spawn(process.execPath, [CLI_ENTRY, 'host'], {
      env: { ...hostHome.env, OPENKNOWLEDGE_CHANNEL: 'nightly' },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    const exited = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => child.once('close', (code, signal) => resolve({ code, signal })),
    );
    expect(exited.signal).toBeNull();
    expect(exited.code).not.toBeNull();
    expect(exited.code).not.toBe(0);
    expect(stderr).toContain('nightly');
    for (const product of Object.values(DESKTOP_PRODUCTS))
      expect(existsSync(backgroundHostPaths(product, hostHome.home).discoveryPath)).toBe(false);
  }, 60_000);
});

describe('start-up steps passed over at start', () => {
  const NEXT_ATTEMPT = { timeout: 2 * Math.max(...START_RETRY_WAITS_MS), interval: 200 };
  const RETRY_TEST_MS = 60_000 + NEXT_ATTEMPT.timeout;

  function startApp() {
    const host = startHostProcess(
      {
        ...hostHome,
        env: { ...hostHome.env, OK_DESKTOP_E2E_SMOKE: '1', OK_CLOUD_TEST_CREDENTIAL_SEED: '[]' },
      },
      ['--port', '0', '--host-kind', 'app'],
    );
    hosts.push(host);
    return host;
  }

  const listed = async (control: ControlClient) =>
    ((await control.request('menu-view', { menuOpen: true })) as { readonly local: unknown[] })
      .local;

  async function unnamedBrain(name: string, onTestFinished: (cleanup: () => void) => void) {
    for (const variable of ['OPENKNOWLEDGE_CHANNEL', 'HOME', 'USERPROFILE'] as const)
      vi.stubEnv(variable, hostHome.env[variable]);
    onTestFinished(() => vi.unstubAllEnvs());
    const folder = join(hostHome.home, name);
    mkdirSync(join(folder, '.openknowledge'), { recursive: true });
    writeFileSync(join(folder, '.openknowledge', 'config.yml'), '');
    writeFileSync(join(folder, 'note.md'), `# ${name}\n`);
    const brain = await openLocalBrain({
      projectDir: folder,
      folder,
      stateRoot: hostHome.paths.stateRoot,
    });
    brain.close();
    return { projectId: brain.projectId, folder };
  }

  async function heldPort(onTestFinished: (cleanup: () => Promise<void>) => void) {
    const holder = createServer();
    const listening = once(holder, 'listening');
    holder.listen(0, '127.0.0.1');
    await listening;
    const address = holder.address();
    assert(address !== null && typeof address !== 'string');
    let held = true;
    const letGo = () =>
      new Promise<void>((resolve) => {
        if (!held) return resolve();
        held = false;
        holder.close(() => resolve());
      });
    onTestFinished(letGo);
    return { port: address.port, letGo };
  }

  async function sameHost(host: HostProcess) {
    const { discovery, control } = await host.confirmed();
    control.close();
    expect(host.child.exitCode).toBeNull();
    expect(discovery.pid).toBe(host.child.pid);
  }

  test(
    'the sign-in listener held by another program at start is served once that program lets go, with no new start',
    async ({ onTestFinished }) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
      onTestFinished(() => vi.unstubAllEnvs());
      const holder = await serveCloudTokens(hostHome.home, async () => null);
      let held = true;
      const letGo = () =>
        new Promise<void>((resolve) => {
          if (!held) return resolve();
          held = false;
          holder.close(() => resolve());
        });
      onTestFinished(letGo);
      const asked = () => requestCloudTokenResult(hostHome.home, 'ftp://not-a-cloud');

      const host = startApp();
      const { control } = await host.confirmed();
      control.close();
      expect(readFileSync(hostHome.paths.logPath, 'utf8')).toContain('token socket not served');
      expect(await asked(), 'the other program still answers on the listener').toMatchObject({
        kind: 'signed-out',
      });

      await letGo();
      await expect.poll(async () => (await asked()).kind, NEXT_ATTEMPT).toBe('bad-request');
      await sameHost(host);
    },
    RETRY_TEST_MS,
  );

  test(
    'a brain left unnamed because its folder was away at start is named once the folder is back, with no new start',
    async ({ onTestFinished }) => {
      const brain = await unnamedBrain('Team Notes', onTestFinished);
      const away = join(hostHome.home, 'away');
      renameSync(brain.folder, away);
      expect(discoverLocalBrains({ stateRoot: hostHome.paths.stateRoot })).toMatchObject([
        { projectId: brain.projectId, kind: 'unavailable', reason: 'folder-missing' },
      ]);

      const host = start();
      const { control } = await host.confirmed();
      onTestFinished(() => control.close());
      expect(await listed(control)).toEqual([]);

      renameSync(away, brain.folder);
      await expect
        .poll(() => listed(control), NEXT_ATTEMPT)
        .toEqual([expect.objectContaining({ id: brain.projectId, name: 'Team Notes' })]);
      await sameHost(host);
    },
    RETRY_TEST_MS,
  );

  test(
    'a brain left unnamed while the process runs is named once a listing meets it, with no new start',
    async ({ onTestFinished }) => {
      const host = start();
      const { control } = await host.confirmed();
      onTestFinished(() => control.close());
      expect(await listed(control)).toEqual([]);

      const brain = await unnamedBrain('Field Notes', onTestFinished);
      await expect
        .poll(() => listed(control), NEXT_ATTEMPT)
        .toEqual([expect.objectContaining({ id: brain.projectId, name: 'Field Notes' })]);
      await sameHost(host);
    },
    RETRY_TEST_MS,
  );

  test(
    'the usual port held by another program at start is served once that program lets go, with no new start, while discovery keeps the port taken at start',
    async ({ onTestFinished }) => {
      const usual = await heldPort(onTestFinished);
      const host = start(usual.port);
      const { discovery, control } = await host.confirmed();
      onTestFinished(() => control.close());
      const token = host.token();
      const menuMcp = async () =>
        ((await control.request('menu-view')) as { readonly mcp: unknown }).mcp;
      const address = `http://127.0.0.1:${usual.port}/mcp`;
      expect(discovery.port).not.toBe(usual.port);
      expect(await menuMcp()).toMatchObject({
        state: 'port-in-use',
        localUrl: null,
        port: usual.port,
      });
      expect(await control.request('status')).toMatchObject({
        url: discovery.url,
        port: discovery.port,
        portFallback: true,
        directUrls: 'disabled',
      });
      expect(readClientInfo(hostHome.paths)?.localMcpUrl).toBeNull();

      await usual.letGo();
      await expect
        .poll(menuMcp, NEXT_ATTEMPT)
        .toMatchObject({ state: 'ready', localUrl: address, port: usual.port });
      expect(await control.request('status')).toMatchObject({
        pid: host.child.pid,
        url: discovery.url,
        port: discovery.port,
        portFallback: false,
        directUrls: 'enabled',
      });
      expect(readClientInfo(hostHome.paths)?.localMcpUrl).toBe(address);
      expect(readGatewayDiscovery(hostHome.paths)).toMatchObject({
        pid: discovery.pid,
        port: discovery.port,
        url: discovery.url,
      });
      expect(host.token()).toBe(token);
    },
    RETRY_TEST_MS,
  );

  test(
    'a request to the usual port once it is served meets the same checks as one to the port taken at start',
    async ({ onTestFinished }) => {
      const usual = await heldPort(onTestFinished);
      const host = start(usual.port);
      const { discovery, control } = await host.confirmed();
      control.close();
      const token = host.token() ?? '';
      const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
      const usualUrl = `http://127.0.0.1:${usual.port}`;

      await usual.letGo();
      await expect
        .poll(
          () =>
            mcp(usualUrl, 'wrong', list).then(
              ({ status }) => status,
              () => 0,
            ),
          NEXT_ATTEMPT,
        )
        .toBe(401);
      for (const url of [discovery.url, usualUrl]) {
        expect((await mcp(url, 'wrong', list)).status, url).toBe(401);
        expect((await mcp(url, token, list, { origin: 'https://evil.example' })).status, url).toBe(
          403,
        );
        expect((await mcp(url, token, list)).status, url).toBe(200);
      }
    },
    RETRY_TEST_MS,
  );
});

function rawGet(base: string, target: string, headers: Record<string, string>): Promise<number> {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: hostname, port, path: target, headers }, (response) => {
      response.resume();
      response.on('end', () => resolve(response.statusCode ?? 0));
    });
    request.on('error', reject);
    request.end();
  });
}
