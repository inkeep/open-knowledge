import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  ensurePrivateRunDir,
  readGatewayDiscovery,
  readGatewayToken,
} from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { buildManagedServerEntry } from '../../commands/editors.ts';
import { createCloudPipe } from '../../mcp/brain/pipe.ts';
import {
  installFakeCloudApp,
  startHarnessSession,
} from '../testing/harness-simulator.test-helper.ts';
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

let hostHome: HostHome;
let hosts: HostProcess[];

const brainsRoot = () => join(hostHome.home, DESKTOP_PRODUCTS.cloud.userHomeDirName, 'brains');

function start(args: readonly string[] = []) {
  const host = startHostProcess(hostHome, args);
  hosts.push(host);
  return host;
}

beforeEach(() => {
  hostHome = createHostHome();
  hosts = [];
});

afterEach(async () => {
  for (const host of hosts) {
    host.sigkill();
    await host.exited;
  }
  await stopHostAndServers(hostHome.paths, [join(brainsRoot(), 'notes')]);
  hostHome.remove();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

const hasLsof = spawnSync('lsof', ['-v'], { stdio: 'ignore' }).error === undefined;

test.skipIf(!hasLsof)(
  'GW-3: the gateway listens on loopback only',
  async () => {
    const host = start(['--port', '0']);
    const { discovery, control } = await host.confirmed();
    control.close();
    const { pid, port } = discovery;
    expect(pid).toBe(host.child.pid);
    const lsof = spawnSync(
      'lsof',
      ['-nP', '-a', '-p', String(pid), `-iTCP:${port}`, '-sTCP:LISTEN'],
      {
        encoding: 'utf8',
      },
    );
    expect(lsof.error).toBeUndefined();
    expect(lsof.status, lsof.stderr).toBe(0);
    const listing = lsof.stdout;
    expect(listing).toContain(`127.0.0.1:${port}`);
    expect(listing).not.toMatch(new RegExp(`(\\*|0\\.0\\.0\\.0|\\[::\\]):${port}`));
  },
  60_000,
);

test('GW-6: a same-user squatter on the discovery port never receives the token', async () => {
  const seen: string[] = [];
  const squatter = createServer((request, response) => {
    seen.push(String(request.headers.authorization));
    response.end('{}');
  });
  await new Promise<void>((resolve) => squatter.listen(0, '127.0.0.1', resolve));
  const address = squatter.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  try {
    ensurePrivateRunDir(hostHome.paths);
    writeFileSync(hostHome.paths.tokenPath, 'a'.repeat(64), { mode: 0o600 });
    writeFileSync(
      hostHome.paths.discoveryPath,
      JSON.stringify({
        pid: process.pid,
        port: address.port,
        url: `http://127.0.0.1:${address.port}`,
        startedAt: new Date().toISOString(),
        host: 'cli',
        tokenPath: hostHome.paths.tokenPath,
        controlSocket: hostHome.paths.controlSocketPath,
      }),
      { mode: 0o600 },
    );
    const pipe = createCloudPipe({
      startupCwd: hostHome.home,
      paths: hostHome.paths,
      cliEntry: CLI_ENTRY,
      launch: () => undefined,
      waitMs: 300,
      createFallback: () => ({
        list: async () => [],
        call: async () => ({ content: [] }),
        close: async () => undefined,
      }),
    });
    const result = await pipe.relay.call({
      tool: 'brains',
      arguments: {},
      client: undefined,
      readOnly: true,
      signal: new AbortController().signal,
    });
    await pipe.brains.close();
    expect(result).toBeUndefined();
    expect(seen).toEqual([]);
  } finally {
    await new Promise<void>((resolve) => squatter.close(() => resolve()));
  }
});

test('GW-8: a corrupt discovery file is replaced by the next host', async () => {
  ensurePrivateRunDir(hostHome.paths);
  writeFileSync(hostHome.paths.discoveryPath, '{not json', { mode: 0o600 });
  const host = start(['--port', String(await freePort())]);
  const { discovery, control } = await host.confirmed();
  control.close();
  expect(discovery.pid).toBe(host.child.pid);
});

test('GW-9: two hosts started at once end with exactly one owner', async ({ signal }) => {
  const port = String(await freePort());
  const [first, second] = [start(['--port', port]), start(['--port', port])];
  const cancellation = new AbortController();
  const confirmationSignal = AbortSignal.any([signal, cancellation.signal]);
  const confirmations = [
    first.confirmed(undefined, confirmationSignal),
    second.confirmed(undefined, confirmationSignal),
  ];
  const owner = await Promise.any(confirmations).finally(() => cancellation.abort());
  for (const confirmation of await Promise.allSettled(confirmations)) {
    if (confirmation.status === 'fulfilled') confirmation.value.control.close();
  }
  const loser = owner.discovery.pid === first.child.pid ? second : first;
  expect(await loser.exited).toBe(0);
  expect(readGatewayDiscovery(hostHome.paths)?.pid).toBe(owner.discovery.pid);
}, 60_000);

test.skipIf(process.platform === 'win32')(
  'GW-10: token, discovery and control files are private and the token stays out of entries and brains',
  async () => {
    const notes = await createLocalFolderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
    const { control } = await start(['--port', String(await freePort())]).confirmed();
    control.close();
    const mode = (path: string) => statSync(path).mode & 0o777;
    expect(mode(hostHome.paths.tokenPath)).toBe(0o600);
    expect(mode(hostHome.paths.discoveryPath)).toBe(0o600);
    expect(mode(hostHome.paths.controlSocketPath)).toBe(0o600);
    expect(mode(hostHome.paths.runDir)).toBe(0o700);
    const token = readGatewayToken(hostHome.paths.tokenPath) ?? '';
    expect(token.length).toBeGreaterThan(20);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    const entry = JSON.stringify(buildManagedServerEntry({ platformName: process.platform }));
    vi.unstubAllEnvs();
    expect(entry).not.toContain(token);
    const scan = (dir: string): boolean =>
      readdirSync(dir, { withFileTypes: true }).some((item) => {
        const path = join(dir, item.name);
        if (item.isDirectory()) return scan(path);
        return item.isFile() && readFileSync(path).includes(token);
      });
    expect(scan(notes.directory)).toBe(false);
    expect(scan(notes.contentRoot)).toBe(false);
  },
  60_000,
);

test.skipIf(process.platform !== 'darwin')(
  'PP-2: a host killed mid-session leaves the session working, and its next local call starts nothing',
  async () => {
    await createLocalFolderBrain('notes', { stateRoot: hostHome.paths.stateRoot });
    installFakeCloudApp(hostHome.home, CLI_ENTRY);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    const entry = buildManagedServerEntry({ platformName: process.platform }) as unknown as {
      command: string;
      args: string[];
    };
    vi.unstubAllEnvs();
    const env = Object.fromEntries(
      Object.entries(hostHome.env).filter(
        (item): item is [string, string] => item[1] !== undefined,
      ),
    );
    const host = start();
    await host.confirmed();
    const killed = host.child.pid;
    const session = await startHarnessSession(entry, { cwd: hostHome.home, env });
    try {
      const exec = { brain: 'projects/notes', command: 'ls' };
      expect(await session.call('exec', exec)).not.toContain('"isError":true');
      expect(readGatewayDiscovery(hostHome.paths)?.pid).toBe(killed);
      host.sigkill();
      await host.exited;
      const first = await session.call('exec', exec);
      expect(first).not.toContain('"isError":true');
      expect([undefined, killed]).toContain(readGatewayDiscovery(hostHome.paths)?.pid);
    } finally {
      await session.close();
    }
  },
  120_000,
);

test('DS-1: a stop request with no brain servers ends the host within 20 s', async () => {
  const host = start(['--port', String(await freePort())]);
  const { control } = await host.confirmed();
  const started = Date.now();
  await control.request('stop');
  control.close();
  expect(await host.exited).toBe(0);
  expect(Date.now() - started).toBeLessThan(20_000);
}, 60_000);
