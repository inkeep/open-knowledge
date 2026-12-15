import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import {
  ensurePrivateRunDir,
  QUIT_REQUEST,
  readClientInfo,
  writeLaunchRequest,
} from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  createHostHome,
  freePort,
  type HostHome,
  type HostProcess,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../testing/host-process.test-helper.ts';

let hostHome: HostHome;
let hosts: HostProcess[];

beforeEach(() => {
  hostHome = createHostHome();
  hosts = [];
});

afterEach(async () => {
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

function start(args: readonly string[] = [], env: Record<string, string> = {}, port = 0) {
  const host = startHostProcess({ ...hostHome, env: { ...hostHome.env, ...env } }, [
    '--port',
    String(port),
    ...args,
  ]);
  hosts.push(host);
  return host;
}

test.skipIf(process.platform === 'win32')(
  'the ready menu reports the bound port when an explicit port is requested, and client info survives its stop',
  async () => {
    const requestedPort = await freePort();
    const host = start([], {}, requestedPort);
    const { control, discovery } = await host.confirmed();
    expect(discovery.pid).toBe(host.child.pid);
    const info = readClientInfo(hostHome.paths);
    expect(info).toEqual({
      localMcpUrl: `${discovery.url}/mcp`,
      cloudMcpUrl: expect.stringMatching(/^https?:\/\/[^/]+\/mcp$/),
      cloudOrigin: expect.stringMatching(/^https?:\/\/[^/]+$/),
    });
    expect(info?.cloudMcpUrl).toBe(`${info?.cloudOrigin}/mcp`);
    const view = (await control.request('menu-view')) as Record<string, unknown>;
    expect(view.mcp).toEqual({
      state: 'ready',
      localUrl: `${discovery.url}/mcp`,
      port: Number(new URL(discovery.url).port),
      agents: 0,
    });
    expect(view.cloudMcpUrl).toBe(info?.cloudMcpUrl);
    expect(view.summary).toMatch(/^MCP server ready · /);
    await control.request('stop');
    control.close();
    expect(await host.exited).toBe(0);
    expect(readClientInfo(hostHome.paths)).toEqual(info);
  },
  60_000,
);

test.skipIf(process.platform === 'win32')(
  'a start that fails after taking the gateway exits non-zero, which its starter reads as a failed start',
  async () => {
    const failed = startHostProcess(hostHome, ['--port', '-1']);
    hosts.push(failed);
    expect(await failed.exited).not.toBe(0);
    expect(readFileSync(hostHome.paths.logPath, 'utf8')).toContain('options.port');
  },
  60_000,
);

test.skipIf(process.platform === 'win32')(
  'a start that fails before its fatal-error handlers are installed still exits non-zero',
  async () => {
    ensurePrivateRunDir(hostHome.paths);
    mkdirSync(hostHome.paths.tokenPath);
    const failed = start();
    expect(await failed.exited).not.toBe(0);
  },
  60_000,
);

test.skipIf(process.platform === 'win32')(
  'a launch request belongs to the start that takes the gateway: a colliding start leaves it, and a Quit discards it',
  async () => {
    const running = start();
    const { control } = await running.confirmed();
    writeLaunchRequest(hostHome.paths, { trigger: 'user', by: 'tray' });
    const colliding = start(['--trigger', 'login']);
    expect(await colliding.exited).toBe(0);
    expect(existsSync(hostHome.paths.launchRequestPath)).toBe(true);
    expect(await control.request(QUIT_REQUEST, { by: 'tray' })).toEqual({ outcome: 'quitting' });
    control.close();
    expect(await running.exited).toBe(0);
    expect(existsSync(hostHome.paths.launchRequestPath)).toBe(false);
  },
  90_000,
);

test.skipIf(process.platform === 'win32')(
  'a malformed launch request is logged, and the start falls back to its own trigger',
  async () => {
    ensurePrivateRunDir(hostHome.paths);
    writeFileSync(hostHome.paths.launchRequestPath, '{"trigger":"reboot"}', { mode: 0o600 });
    const host = start(['--trigger', 'login']);
    const { control } = await host.confirmed();
    expect(await control.request('status')).toMatchObject({ trigger: 'login' });
    control.close();
    expect(readFileSync(hostHome.paths.logPath, 'utf8')).toContain(
      `the launch request at ${hostHome.paths.launchRequestPath} could not be read`,
    );
  },
  60_000,
);
