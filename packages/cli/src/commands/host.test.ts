import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  CONTROL_PROTOCOL_VERSION,
  connectControlSocket,
  ensurePrivateRunDir,
  GATEWAY_DISCOVERY_VERSION,
  inspectGatewayOwner,
  QUIT_REQUEST,
  readGatewayDiscovery,
  readGatewayToken,
  readRegisteredProcesses,
  readStartBrainServerReply,
  registerHostProcess,
  START_BRAIN_SERVER_REQUEST,
  writeHostSafetyDiagnostic,
} from '@inkeep/openknowledge-core/server';
import {
  assessLockHolder,
  isProcessAlive,
  readProcessLockDetailed,
  readProcessTable,
  verdictHoldsLock,
} from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, expect, onTestFailed, onTestFinished, test, vi } from 'vitest';
import { z } from 'zod';
import { outsideTempDir } from '../../../../test-support/temp-dir.test-helper.ts';
import {
  createHostProcessRegistry,
  readRegisteredProcessStart,
} from '../background-host/registry/host-registry.ts';
import { inventoryPreload } from '../background-host/testing/brain-check-inventory.test-helper.ts';
import {
  CLI_ENTRY,
  createHostHome,
  freePort,
  type HostHome,
  type HostProcess,
  holdStopBeforeExit,
  pointRecordWrittenBeforeTheLastRestartAt,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../background-host/testing/host-process.test-helper.ts';
import { createLocalFolderBrain } from '../background-host/testing/local-folder-brain.test-helper.ts';
import { earlierBackgroundProcessAdvice } from '../brain/running-product.ts';
import { runBrainCli } from '../brain-cli.ts';
import { registerWindowsProcessStartReader } from './windows-process-start-reader.ts';

let hostHome: HostHome;
let hosts: HostProcess[];

async function cli(argv: string[], env: NodeJS.ProcessEnv = {}) {
  let out = '';
  let err = '';
  const code = await runBrainCli(argv, {
    cwd: hostHome.home,
    home: hostHome.home,
    env,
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

beforeEach(() => {
  hostHome = createHostHome();
  vi.stubEnv('HOME', hostHome.home);
  vi.stubEnv('USERPROFILE', hostHome.home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', hostHome.env.OPENKNOWLEDGE_CHANNEL);
  hosts = [];
});

afterEach(async () => {
  vi.unstubAllEnvs();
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

test('the command line has no background or host group, and rotate-token and stop are top-level commands', async () => {
  const help = await cli(['--help']);
  expect(help.code, help.err).toBe(0);
  const commands = help.out.split('\n').flatMap((line) => {
    const name = /^ {2}([a-z][a-z-]*)\b/.exec(line)?.[1];
    return name === undefined ? [] : [name];
  });
  expect(commands).toEqual(expect.arrayContaining(['ps', 'stop', 'rotate-token']));
  expect(commands).not.toContain('background');
  expect(commands).not.toContain('host');
  for (const removed of [
    ['background', 'stop'],
    ['background', 'start'],
    ['host', 'stop'],
    ['host', 'start'],
  ]) {
    const result = await cli(removed);
    expect(result.code, removed.join(' ')).not.toBe(0);
    expect(readGatewayDiscovery(hostHome.paths), removed.join(' ')).toBeNull();
  }
  const stopHelp = await cli(['stop', '--help']);
  expect(stopHelp.out.replace(/\s+/g, ' ')).toContain(
    "`stop all` stops every local brain's server OpenKnowledge Cloud runs on this computer, one an earlier run left behind included; a server started another way that OpenKnowledge Cloud is not using keeps running.",
  );
});

test('named stop distinguishes a missing alias from an unreadable catalog', async () => {
  vi.stubEnv('OK_TEST_STATE_ROOT', undefined);
  const claims = join(hostHome.paths.stateRoot, 'brains', '.aliases');
  const stop = async () => {
    const result = await cli(['stop', 'notes', '--format', 'json']);
    expect(result.code, result.err).toBe(69);
    return JSON.parse(result.out).error.code;
  };
  expect(await stop()).toBe('brain-not-running');
  mkdirSync(dirname(claims), { recursive: true });
  writeFileSync(claims, '');
  expect(await stop()).toBe('brain-stop-failed');
  rmSync(claims);
  mkdirSync(claims);
  writeFileSync(join(claims, 'notes'), '');
  expect(await stop()).toBe('brain-not-running');
});

test('rotate-token replaces the gateway token and prints the new one, so the old one is refused and the new one admitted', async () => {
  const host = startHostProcess(hostHome, ['--port', String(await freePort())]);
  hosts.push(host);
  const { control, discovery } = await host.confirmed();
  control.close();
  const before = readGatewayToken(hostHome.paths.tokenPath);
  const call = (token: string | null) =>
    fetch(`${discovery.url}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
  const rotated = await cli(['rotate-token', '--format', 'json']);
  expect(rotated.code, rotated.err).toBe(0);
  const after = readGatewayToken(hostHome.paths.tokenPath);
  expect(after).not.toBe(before);
  expect(JSON.parse(rotated.out)).toEqual({ rotated: true, token: after });
  expect((await call(before)).status).toBe(401);
  expect((await call(after)).status).not.toBe(401);
  const text = await cli(['rotate-token']);
  expect(text.code, text.err).toBe(0);
  expect(text.out).toBe(
    `The token for agents that connect by URL was replaced. Agents connected by URL need the new token: ${readGatewayToken(hostHome.paths.tokenPath)}\n`,
  );
}, 60_000);

test('rotate-token with nothing running starts the background process and answers with the token it holds', async () => {
  mkdirSync(join(hostHome.paths.stateRoot, 'brains', '.aliases'), { recursive: true });
  expect(readGatewayDiscovery(hostHome.paths)).toBeNull();
  const rotated = await cli(['rotate-token', '--format', 'json'], {
    ...hostHome.env,
    OK_SQLITE_NATIVE_ROOT: undefined,
    NODE_DEBUG: undefined,
  });
  expect(rotated.code, rotated.err).toBe(0);
  const discovery = readGatewayDiscovery(hostHome.paths);
  expect(discovery).not.toBeNull();
  const token = readGatewayToken(hostHome.paths.tokenPath);
  expect(JSON.parse(rotated.out)).toEqual({ rotated: true, token });
  const answered = await fetch(`${discovery?.url}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  expect(answered.status).not.toBe(401);
  const startupLog = hostLogLines();
  const serving = startupLog.findIndex((line) => line.phase === 'gateway-serving');
  expect(serving).toBeGreaterThanOrEqual(0);
  expect(startupLog.slice(0, serving).map((line) => line.event)).not.toContain(
    'brain-checks.helper-started',
  );
}, 90_000);

test('a newer background host is reported as running but out of reach for stop, stop all and rotate-token', async () => {
  ensurePrivateRunDir(hostHome.paths);
  writeFileSync(
    hostHome.paths.discoveryPath,
    JSON.stringify({ discoveryVersion: GATEWAY_DISCOVERY_VERSION + 1, pid: process.pid }),
    { mode: 0o600 },
  );
  chmodSync(hostHome.paths.discoveryPath, 0o600);
  for (const command of [['stop', 'notes'], ['stop', 'all'], ['rotate-token']]) {
    const text = await cli(command);
    expect(text.code, command.join(' ')).toBe(69);
    expect(text.err).toContain('newer OpenKnowledge Cloud background process is running');
    expect(text.err).toContain('cannot be controlled from this build');
    const json = await cli([...command, '--format', 'json']);
    expect(json.code, command.join(' ')).toBe(69);
    expect(JSON.parse(json.out)).toMatchObject({ error: { code: 'host-too-new' } });
    expect(await cli([...command, '--json'])).toEqual(json);
  }
});

test.skipIf(process.platform === 'win32')(
  'a live background host that refuses this build’s protocol is reported as a newer host, not as unverified, for stop, stop all, rotate-token and ps',
  async () => {
    ensurePrivateRunDir(hostHome.paths);
    mkdirSync(dirname(hostHome.paths.controlSocketPath), { recursive: true, mode: 0o700 });
    const refusing = createServer((socket) =>
      socket.once('data', (chunk) => {
        const { id } = JSON.parse(chunk.toString('utf8')) as { id: number };
        socket.write(
          `${JSON.stringify({ id, ok: false, error: { code: 'unsupported', message: 'Protocol not supported.', accepts: { min: CONTROL_PROTOCOL_VERSION + 1, max: CONTROL_PROTOCOL_VERSION + 1 } } })}\n`,
        );
      }),
    );
    await new Promise<void>((resolve) =>
      refusing.listen({ path: hostHome.paths.controlSocketPath }, resolve),
    );
    try {
      chmodSync(hostHome.paths.controlSocketPath, 0o600);
      writeFileSync(
        hostHome.paths.discoveryPath,
        JSON.stringify({
          discoveryVersion: GATEWAY_DISCOVERY_VERSION,
          pid: process.pid,
          port: 24819,
          url: 'http://127.0.0.1:24819',
          startedAt: new Date().toISOString(),
          host: 'app',
          tokenPath: hostHome.paths.tokenPath,
          controlSocket: hostHome.paths.controlSocketPath,
        }),
        { mode: 0o600 },
      );
      chmodSync(hostHome.paths.discoveryPath, 0o600);
      for (const command of [['stop', 'notes'], ['stop', 'all'], ['rotate-token'], ['ps']]) {
        const text = await cli(command);
        expect(text.code, command.join(' ')).toBe(69);
        expect(text.err, command.join(' ')).toContain(
          'newer OpenKnowledge Cloud background process is running',
        );
        expect(text.err, command.join(' ')).not.toContain('could not be verified');
        const json = await cli([...command, '--format', 'json']);
        expect(json.code, command.join(' ')).toBe(69);
        expect(JSON.parse(json.out)).toMatchObject({ error: { code: 'host-too-new' } });
      }
    } finally {
      await new Promise((resolve) => refusing.close(resolve));
      rmSync(dirname(hostHome.paths.controlSocketPath), { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === 'win32')(
  'a live background host older than this build reports verification facts without advising forced shutdown',
  async () => {
    ensurePrivateRunDir(hostHome.paths);
    mkdirSync(dirname(hostHome.paths.controlSocketPath), { recursive: true, mode: 0o700 });
    const refusing = createServer((socket) =>
      socket.once('data', (chunk) => {
        const { id } = JSON.parse(chunk.toString('utf8')) as { id: number };
        socket.write(
          `${JSON.stringify({ id, ok: false, error: { code: 'unsupported', message: 'Protocol 1 is not supported; this host accepts 0 through 0. Restart the client so it matches the running host.', accepts: { min: 0, max: 0 } } })}\n`,
        );
      }),
    );
    await new Promise<void>((resolve) =>
      refusing.listen({ path: hostHome.paths.controlSocketPath }, resolve),
    );
    try {
      chmodSync(hostHome.paths.controlSocketPath, 0o600);
      writeFileSync(
        hostHome.paths.discoveryPath,
        JSON.stringify({
          discoveryVersion: GATEWAY_DISCOVERY_VERSION,
          pid: process.pid,
          port: 24819,
          url: 'http://127.0.0.1:24819',
          startedAt: new Date().toISOString(),
          host: 'app',
          tokenPath: hostHome.paths.tokenPath,
          controlSocket: hostHome.paths.controlSocketPath,
        }),
        { mode: 0o600 },
      );
      chmodSync(hostHome.paths.discoveryPath, 0o600);
      const text = await cli(['rotate-token']);
      expect(text.code).toBe(69);
      expect(text.err).toBe(
        `An OpenKnowledge Cloud background process (pid ${process.pid}) is running but could not be verified, so this build cannot control it. It is older than this build: it accepts control protocols 0 through 0, and this build uses ${CONTROL_PROTOCOL_VERSION}. Check it with \`openknowledge-cloud ps --verbose\`. Keep it running and check the background process log before trying again. Forcing it to quit can lose unsaved edits. Log: ${hostHome.paths.logPath}. An agent should ask the user to do this instead of running it.\n`,
      );
      expect(JSON.parse(readFileSync(hostHome.paths.logPath, 'utf8').trim())).toMatchObject({
        observer: 'cli',
        pid: process.pid,
        phase: 'owner-verification',
        cause: 'unsupported-control-protocol',
      });
    } finally {
      await new Promise((resolve) => refusing.close(resolve));
      rmSync(dirname(hostHome.paths.controlSocketPath), { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === 'win32')(
  'a live background host on an earlier control protocol is reported older than this CLI, with the advice to restart or update it rather than to keep it running',
  async () => {
    const older = CONTROL_PROTOCOL_VERSION - 1;
    ensurePrivateRunDir(hostHome.paths);
    mkdirSync(dirname(hostHome.paths.controlSocketPath), { recursive: true, mode: 0o700 });
    const refusing = createServer((socket) =>
      socket.once('data', (chunk) => {
        const { id } = JSON.parse(chunk.toString('utf8')) as { id: number };
        socket.write(
          `${JSON.stringify({ id, ok: false, error: { code: 'unsupported', message: 'Protocol not supported.', accepts: { min: older, max: older } } })}\n`,
        );
      }),
    );
    await new Promise<void>((resolve) =>
      refusing.listen({ path: hostHome.paths.controlSocketPath }, resolve),
    );
    try {
      chmodSync(hostHome.paths.controlSocketPath, 0o600);
      writeFileSync(
        hostHome.paths.discoveryPath,
        JSON.stringify({
          discoveryVersion: GATEWAY_DISCOVERY_VERSION,
          pid: process.pid,
          port: 24819,
          url: 'http://127.0.0.1:24819',
          startedAt: new Date().toISOString(),
          host: 'app',
          tokenPath: hostHome.paths.tokenPath,
          controlSocket: hostHome.paths.controlSocketPath,
        }),
        { mode: 0o600 },
      );
      chmodSync(hostHome.paths.discoveryPath, 0o600);
      const olderHost = `The OpenKnowledge Cloud background process (pid ${process.pid}) is older than this CLI, so this build cannot control it. ${earlierBackgroundProcessAdvice()}`;
      const rotated = await cli(['rotate-token']);
      expect(rotated.code).toBe(69);
      expect(rotated.err).toBe(`${olderHost}\n`);
      const listed = await cli(['ps']);
      expect(listed.code, listed.err).toBe(69);
      expect(listed.out).toContain(olderHost);
      expect(listed.out).not.toContain('Forcing it to quit');
      const listedJson = await cli(['ps', '--format', 'json']);
      expect(JSON.parse(listedJson.out)).toMatchObject({
        unverified: { pid: process.pid, older: true },
      });
      for (const command of [['stop', 'notes'], ['stop', 'all'], ['rotate-token']]) {
        const json = await cli([...command, '--format', 'json']);
        expect(json.code, command.join(' ')).toBe(69);
        expect(JSON.parse(json.out)).toMatchObject({
          error: { code: 'host-too-old', message: olderHost },
        });
      }
    } finally {
      await new Promise((resolve) => refusing.close(resolve));
      rmSync(dirname(hostHome.paths.controlSocketPath), { recursive: true, force: true });
    }
  },
);

test('a live background host that answers the hello in a form this build cannot read is reported as unverified, never as stopped or not running', async () => {
  ensurePrivateRunDir(hostHome.paths);
  mkdirSync(dirname(hostHome.paths.controlSocketPath), { recursive: true, mode: 0o700 });
  const refusing = createServer((socket) =>
    socket.once('data', (chunk) => {
      const { id } = JSON.parse(chunk.toString('utf8')) as { id: number };
      socket.write(`${JSON.stringify({ id, ok: true, result: 'hello' })}\n`);
    }),
  );
  await new Promise<void>((resolve) =>
    refusing.listen({ path: hostHome.paths.controlSocketPath }, resolve),
  );
  const leftover = await startLeftover();
  try {
    registerLeftover(leftover.pid, {});
    chmodSync(hostHome.paths.controlSocketPath, 0o600);
    writeFileSync(
      hostHome.paths.discoveryPath,
      JSON.stringify({
        discoveryVersion: GATEWAY_DISCOVERY_VERSION,
        pid: process.pid,
        port: 24819,
        url: 'http://127.0.0.1:24819',
        startedAt: new Date().toISOString(),
        host: 'app',
        tokenPath: hostHome.paths.tokenPath,
        controlSocket: hostHome.paths.controlSocketPath,
      }),
      { mode: 0o600 },
    );
    chmodSync(hostHome.paths.discoveryPath, 0o600);
    for (const command of [['stop', 'notes'], ['stop', 'all'], ['rotate-token']]) {
      const text = await cli(command);
      expect(text.code, command.join(' ')).toBe(69);
      expect(text.err).toContain(`(pid ${process.pid}) is running but could not be verified`);
      expect(text.err).toContain('Malformed hello.');
      const json = await cli([...command, '--format', 'json']);
      expect(json.code, command.join(' ')).toBe(69);
      expect(JSON.parse(json.out)).toMatchObject({ error: { code: 'host-unverified' } });
    }
    const rotated = await cli(['rotate-token']);
    expect(rotated.err).toContain(
      `Check it with \`openknowledge-cloud ps --verbose\`. Keep it running and check the background process log before trying again. Forcing it to quit can lose unsaved edits. Log: ${hostHome.paths.logPath}. An agent should ask the user to do this instead of running it.`,
    );
    const listed = await cli(['ps', '--verbose', '--format', 'json']);
    expect(listed.code, listed.err).toBe(69);
    expect(JSON.parse(listed.out)).toMatchObject({
      unverified: { pid: process.pid, cause: expect.stringContaining('Malformed hello') },
      host: null,
      leftovers: [],
      leftoversScan: { undetermined: 'the running background process could not be verified' },
    });
    const listedText = await cli(['ps', '--verbose']);
    expect(listedText.code, listedText.err).toBe(69);
    expect(listedText.out).toContain(`(pid ${process.pid}) is running but could not be verified`);
    expect(listedText.out).toContain(
      'Could not determine whether background processes from an earlier run are still running: the running background process could not be verified.',
    );
    expect(listedText.out).not.toMatch(new RegExp(`^\\s+${leftover.pid}\\s`, 'm'));
    for (const argv of [['ps', '--verbose'], ['ps']]) {
      const named = await cli(argv);
      expect(named.code, argv.join(' ')).toBe(69);
      expect(named.out).toContain(`(pid ${process.pid}) is running but could not be verified`);
      expect(named.out).toContain('Background process: not running');
    }
    const namedJson = await cli(['ps', '--verbose', '--format', 'json']);
    expect(namedJson.code).toBe(69);
    expect(JSON.parse(namedJson.out)).toMatchObject({
      unverified: { pid: process.pid },
      host: null,
    });
  } finally {
    await endLeftover(leftover);
    await new Promise((resolve) => refusing.close(resolve));
    if (process.platform !== 'win32')
      rmSync(dirname(hostHome.paths.controlSocketPath), { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32')(
  'a background process that answers the hello and then drops the connection on a request gets each command’s own refusal in text and in JSON',
  async () => {
    ensurePrivateRunDir(hostHome.paths);
    mkdirSync(dirname(hostHome.paths.controlSocketPath), { recursive: true, mode: 0o700 });
    const dropping = createServer((socket) => {
      const lines = createInterface({ input: socket });
      lines.on('line', (line) => {
        const { id, kind } = JSON.parse(line) as { id: number; kind: string };
        if (kind === 'hello')
          socket.write(
            `${JSON.stringify({ id, ok: true, result: { protocol: CONTROL_PROTOCOL_VERSION, pid: process.pid, port: 24819, version: 'test', host: 'app' } })}\n`,
          );
        else socket.destroy();
      });
    });
    await new Promise<void>((resolve) =>
      dropping.listen({ path: hostHome.paths.controlSocketPath }, resolve),
    );
    try {
      chmodSync(hostHome.paths.controlSocketPath, 0o600);
      writeFileSync(
        hostHome.paths.discoveryPath,
        JSON.stringify({
          discoveryVersion: GATEWAY_DISCOVERY_VERSION,
          pid: process.pid,
          port: 24819,
          url: 'http://127.0.0.1:24819',
          startedAt: new Date().toISOString(),
          host: 'app',
          tokenPath: hostHome.paths.tokenPath,
          controlSocket: hostHome.paths.controlSocketPath,
        }),
        { mode: 0o600 },
      );
      chmodSync(hostHome.paths.discoveryPath, 0o600);
      for (const [command, code] of [
        [['stop', 'notes'], 'brain-stop-failed'],
        [['stop', 'all'], 'brains-stop-incomplete'],
        [['rotate-token'], 'token-rotate-failed'],
      ] as const) {
        const text = await cli([...command]);
        expect(text.code, command.join(' ')).toBe(69);
        expect(text.err, command.join(' ')).toContain('Control socket closed.');
        const json = await cli([...command, '--format', 'json']);
        expect(json.code, command.join(' ')).toBe(69);
        expect(JSON.parse(json.out), command.join(' ')).toMatchObject({
          error: { code, message: expect.stringContaining('Control socket closed.') },
        });
      }
      const rotated = await cli(['rotate-token']);
      expect(rotated.err).not.toContain("Couldn't replace the token");
    } finally {
      await new Promise((resolve) => dropping.close(resolve));
      rmSync(dirname(hostHome.paths.controlSocketPath), { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === 'win32')(
  'stop all reports a listed brain server as not confirmed stopped when the background process no longer knows it at the stop, and does not exit 0',
  async () => {
    ensurePrivateRunDir(hostHome.paths);
    mkdirSync(dirname(hostHome.paths.controlSocketPath), { recursive: true, mode: 0o700 });
    const listedPid = 2_147_483_000;
    const startedAt = new Date().toISOString();
    const stopRequests: unknown[] = [];
    const forgetting = createServer((socket) => {
      const lines = createInterface({ input: socket });
      lines.on('line', (line) => {
        const { id, kind, params } = JSON.parse(line) as {
          id: number;
          kind: string;
          params: unknown;
        };
        const result =
          kind === 'hello'
            ? {
                protocol: CONTROL_PROTOCOL_VERSION,
                pid: process.pid,
                port: 24819,
                version: 'test',
                host: 'app',
              }
            : kind === 'processes'
              ? [
                  { pid: process.pid, kind: 'gateway-host', startedAt },
                  { pid: listedPid, kind: 'brain-server', brain: 'notes', startedAt },
                ]
              : kind === 'stop-brain'
                ? { kind: 'unknown', running: [] }
                : null;
        if (kind === 'stop-brain') stopRequests.push(params);
        socket.write(`${JSON.stringify({ id, ok: true, result })}\n`);
      });
    });
    await new Promise<void>((resolve) =>
      forgetting.listen({ path: hostHome.paths.controlSocketPath }, resolve),
    );
    try {
      chmodSync(hostHome.paths.controlSocketPath, 0o600);
      writeFileSync(
        hostHome.paths.discoveryPath,
        JSON.stringify({
          discoveryVersion: GATEWAY_DISCOVERY_VERSION,
          pid: process.pid,
          port: 24819,
          url: 'http://127.0.0.1:24819',
          startedAt,
          host: 'app',
          tokenPath: hostHome.paths.tokenPath,
          controlSocket: hostHome.paths.controlSocketPath,
        }),
        { mode: 0o600 },
      );
      chmodSync(hostHome.paths.discoveryPath, 0o600);
      const json = await cli(['stop', 'all', '--format', 'json']);
      expect(stopRequests).toEqual([{ name: 'notes' }]);
      expect(json.code, json.out).toBe(69);
      expect(JSON.parse(json.out)).toMatchObject({
        error: {
          code: 'brains-stop-incomplete',
          message: expect.stringContaining('Not confirmed stopped: `notes` ('),
        },
        brains: [],
        left: [{ brain: 'notes', pid: listedPid, endManually: false }],
      });
      const text = await cli(['stop', 'all']);
      expect(text.code).toBe(69);
      expect(text.err).toContain('Not confirmed stopped: `notes` (');
    } finally {
      await new Promise((resolve) => forgetting.close(resolve));
      rmSync(dirname(hostHome.paths.controlSocketPath), { recursive: true, force: true });
    }
  },
);

test('ps shows the running background process, and once it has ended says it is not running, with nothing to start', async ({
  signal,
}) => {
  const { host, pids } = await observeInventoryHost('cloud', signal);
  const json = await cli(['ps', '--format', 'json']);
  expect(json.code, json.err).toBe(0);
  expect(JSON.parse(json.out)).toMatchObject({
    running: true,
    pid: host.child.pid,
    cloud: 'signed-out',
    folders: [],
    localBrains: [],
    agents: [],
  });
  expect(readRegisteredProcesses(hostHome.paths).map((entry) => entry.pid)).toContain(
    host.child.pid,
  );
  expect(JSON.parse(json.out)).toMatchObject({ leftovers: [], leftoversScan: 'complete' });
  const text = await cli(['ps']);
  expect(text.out).toContain(`Background process   running · `);
  expect(text.out).toContain(`pid ${host.child.pid}`);
  expect(text.out).toContain('Chats in the app\n  No chats in the app');
  expect(text.out).toContain(
    "Stop every local brain's server OpenKnowledge Cloud runs: openknowledge-cloud stop all. An agent should ask the user to do this instead of running it.",
  );
  const verbose = await cli(['ps', '--verbose', '--format', 'json']);
  expect(JSON.parse(verbose.out).processes.host).toMatchObject({ pid: host.child.pid });
  const hostRow = new RegExp(`^\\s*${host.child.pid}\\s+gateway-host\\b`, 'm');
  const verboseText = await cli(['ps', '--verbose']);
  expect(verboseText.code, verboseText.err).toBe(0);
  expect(hostRow.test(verboseText.out)).toBe(true);
  expect
    .soft(Object.hasOwn(JSON.parse(json.out), 'processes'), 'plain ps JSON process list')
    .toBe(false);
  expect.soft(hostRow.test(text.out)).toBe(false);
  for (const pid of survivingHelpers(pids))
    expect
      .soft(new RegExp(`^\\s*${pid}\\s+`, 'm').test(text.out), 'plain ps helper row')
      .toBe(false);

  await stopHostAndServers(hostHome.paths);
  expect(await host.exited).toBe(0);
  const after = await cli(['ps']);
  expect(after.code).toBe(0);
  expect(after.out).toBe('The OpenKnowledge Cloud background process is not running.\n');
  expect(JSON.parse((await cli(['ps', '--format', 'json'])).out)).toEqual({
    running: false,
    leftovers: [],
    leftoversScan: 'complete',
  });
}, 60_000);

test('stop needs a target, explains an unknown brain when none runs, and stop all leaves the background process running', async () => {
  const host = startHostProcess(hostHome, ['--port', String(await freePort())]);
  hosts.push(host);
  (await host.confirmed()).control.close();
  const bare = await cli(['stop']);
  expect(bare.code).toBe(69);
  expect(bare.err).toBe(
    "Name a local brain to stop, or run `openknowledge-cloud stop all` to stop every local brain's server OpenKnowledge Cloud runs. An agent should ask the user to do this instead of running it.\n",
  );
  const unknown = await cli(['stop', 'nope', '--format', 'json']);
  expect(unknown.code).toBe(69);
  expect(JSON.parse(unknown.out)).toEqual({
    error: {
      code: 'brain-not-running',
      message: 'No local brain is running here, so `nope` has nothing to stop.',
    },
  });
  const all = await cli(['stop', 'all']);
  expect(all.code, all.err).toBe(0);
  expect(all.out).toBe('No local brain is running here, so there is nothing to stop.\n');
  expect(JSON.parse((await cli(['stop', 'all', '--format', 'json'])).out)).toEqual({
    stopped: true,
    brains: [],
  });
  expect(readGatewayDiscovery(hostHome.paths)?.pid).toBe(host.child.pid);
  expect(host.child.exitCode).toBeNull();
}, 60_000);

const INVENTORY_TIMEOUT_MS = 60_000;
const OTHER_PROCESS_ROLE =
  /^(?:gateway-host|project-server|folder-sync|menu-bar|tray|pipe)(?:\s|$)/;

function survivingHelpers(pids: readonly number[]): number[] {
  const live = pids.filter(isProcessAlive);
  expect(
    live.length,
    `the fixture has a live brain check among recorded PIDs [${pids.join(', ')}]`,
  ).toBeGreaterThan(0);
  return live;
}

async function observeInventoryHost(channel: 'cloud' | 'dev', signal: AbortSignal, hold = false) {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS[channel], hostHome.home);
  const host = startHostProcess({ ...hostHome, paths }, ['--port', '0'], {
    ipc: true,
    env: {
      HOME: hostHome.home,
      USERPROFILE: hostHome.home,
      SystemRoot: process.env.SystemRoot,
      PATH: process.env.PATH,
      OPENKNOWLEDGE_CHANNEL: channel,
      OK_LOCAL_DEV_PROFILE: hostHome.home,
      NODE_OPTIONS: inventoryPreload(hold ? INVENTORY_TIMEOUT_MS : 0),
    },
  });
  hosts.push(host);
  const { control, discovery } = await host.confirmed(undefined, signal);
  const record = join(hostHome.home, `inventory-helper-${discovery.pid}-`);
  try {
    await control.request('menu-view', { menuOpen: true });
    const pattern = new RegExp(`^inventory-helper-${discovery.pid}-(\\d+)$`);
    const recorded = () =>
      readdirSync(hostHome.home).flatMap((file) => {
        const match = pattern.exec(file);
        return match ? [Number(match[1])] : [];
      });
    let recordedPids = recorded();
    if (recordedPids.length === 0) {
      onTestFailed(() => {
        if (signal.aborted && recordedPids.length === 0) {
          throw new Error(
            `Waiting for a brain-check helper record from host ${discovery.pid}: the last scan found none.`,
          );
        }
      });
    }
    while (recordedPids.length === 0) {
      if (host.child.exitCode !== null || host.child.signalCode !== null) {
        throw new Error(
          `Host ${discovery.pid} exited (${host.child.signalCode ?? host.child.exitCode}) before any brain-check helper record appeared.`,
        );
      }
      await delay(25, undefined, { signal });
      recordedPids = recorded();
    }
    const pids = survivingHelpers(recordedPids);
    const report = await control.request('processes');
    return { host, pids, record, report, parent: discovery.pid };
  } finally {
    control.close();
  }
}

async function processInventories() {
  const args = ['ps', '--verbose'];
  const json = await cli([...args, '--format', 'json']);
  expect(json.code, json.err).toBe(0);
  const text = await cli(args);
  expect(text.code, text.err).toBe(0);
  return [{ name: args.join(' '), inventory: JSON.parse(json.out).processes, text: text.out }];
}

function checkHelperInventory(
  views: Awaited<ReturnType<typeof processInventories>>,
  pid: number,
  command: string | undefined,
  parent: number | null,
) {
  const membership = parent === null ? 'orphans' : 'children';
  if (command !== undefined)
    expect(
      [process.execPath, CLI_ENTRY].filter((path) => /\s/.test(path)),
      'Cloud ps identifies a brain-check helper only when its runtime and CLI entry paths contain no whitespace',
    ).toEqual([]);
  for (const { name, inventory, text } of views) {
    expect(inventory.scan, `${name} JSON orphan scan (ps listing)`).toBe(
      command === undefined ? 'unavailable' : 'complete',
    );
    if (parent === null) expect(inventory.host).toBeNull();
    else expect(inventory.host).toMatchObject({ pid: parent, role: 'gateway-host' });
    const rows = inventory[membership].filter((row: { pid: number }) => row.pid === pid);
    expect.soft(rows, `${name} JSON`).toEqual([
      expect.objectContaining({
        pid,
        [membership === 'children' ? 'role' : 'kind']:
          expect.not.stringMatching(OTHER_PROCESS_ROLE),
        ...(command === undefined ? {} : { command }),
        ...(membership === 'orphans' ? { cleanup: 'information-only' } : {}),
      }),
    ]);
    const orphanPids = inventory.orphans.map((row: { pid: number }) => row.pid);
    if (parent !== null) {
      expect(orphanPids).not.toContain(parent);
      expect(orphanPids).not.toContain(pid);
      expect
        .soft(
          inventory.children.filter(
            (row: { role: string }) => row.role === 'project-server' || row.role === 'folder-sync',
          ),
        )
        .toEqual([]);
    } else {
      expect
        .soft((inventory.killCommand ?? '').split(/\s+/), `${name} manual stop command`)
        .not.toContain(String(pid));
      expect
        .soft(text, `${name} manual stop advice`)
        .not.toMatch(new RegExp(`^To stop .*then run: .*\\b${pid}\\b`, 'm'));
    }
    if (parent !== null) expect(text).toContain(`Background process: pid ${parent}`);
    expect(
      text.includes('Orphan scan: not available'),
      `${name} text orphan scan (ps listing)`,
    ).toBe(command === undefined);
    const [ownedText, orphanText = ''] = text.split(/^Orphans\b/m);
    const listing = parent === null ? orphanText : ownedText;
    const rowStart = new RegExp(`^\\s*${pid}\\s+(?=\\S)`);
    const helperLines = listing
      .split('\n')
      .filter(
        (line) => rowStart.test(line) && !OTHER_PROCESS_ROLE.test(line.replace(rowStart, '')),
      );
    expect
      .soft(helperLines, `${name} text`)
      .toEqual([command === undefined ? expect.any(String) : expect.stringContaining(command)]);
  }
}

test(
  'ps --verbose reports the running host from its own process list',
  async ({ signal }) => {
    const { pids, parent, report } = await observeInventoryHost('cloud', signal);
    const views = await processInventories();
    const registryFiles = readdirSync(hostHome.paths.runDir);
    expect(registryFiles).toContain(`process-${parent}.json`);
    const registered = readRegisteredProcesses(hostHome.paths).map((entry) => entry.pid);
    expect(registered).toContain(parent);
    assert(Array.isArray(report));
    const encodedHome = JSON.stringify(hostHome.home).slice(1, -1);
    expect(report).toContainEqual(expect.objectContaining({ pid: parent, kind: 'gateway-host' }));
    const table = await readProcessTable();
    for (const pid of survivingHelpers(pids)) {
      expect.soft(registryFiles, 'persisted helper record').not.toContain(`process-${pid}.json`);
      expect(registered).not.toContain(pid);
      const helperRows = report.filter((entry) => entry.pid === pid);
      expect.soft(JSON.stringify(helperRows), 'raw helper report').not.toContain(encodedHome);
      expect
        .soft(report, 'processes control reply')
        .toContainEqual(
          expect.objectContaining({ pid, kind: expect.not.stringMatching(OTHER_PROCESS_ROLE) }),
        );
      const child = table?.find((row) => row.pid === pid);
      if (process.platform !== 'win32') expect(child).toMatchObject({ ppid: parent });
      if (child) expect.soft(child.command, 'helper command line').not.toContain(hostHome.home);
      checkHelperInventory(views, pid, child?.command, parent);
    }
  },
  INVENTORY_TIMEOUT_MS,
);

test(
  'a control client from before brain names is refused at hello, the process report for a CLI client lists the live brain check, and the one for an app client leaves it out',
  async ({ signal }) => {
    const { parent, pids } = await observeInventoryHost('cloud', signal);
    const report = async (client: 'cli' | 'app') => {
      const socket = createConnection({ path: hostHome.paths.controlSocketPath, signal });
      const lines = createInterface({ input: socket });
      const replies = lines[Symbol.asyncIterator]();
      const nextReply = async (): Promise<unknown> => {
        const next = await replies.next();
        if (next.done) throw new Error('The host closed the control socket before its reply');
        return JSON.parse(next.value);
      };
      try {
        const hello = (id: number, protocol: number) => ({
          id,
          kind: 'hello',
          params: { protocol, client, version: 'test' },
        });
        socket.write(`${JSON.stringify(hello(1, CONTROL_PROTOCOL_VERSION - 1))}\n`);
        expect(await nextReply()).toMatchObject({
          id: 1,
          ok: false,
          error: {
            code: 'unsupported',
            accepts: { min: CONTROL_PROTOCOL_VERSION, max: CONTROL_PROTOCOL_VERSION },
          },
        });
        socket.write(`${JSON.stringify(hello(2, CONTROL_PROTOCOL_VERSION))}\n`);
        expect(await nextReply()).toMatchObject({
          id: 2,
          ok: true,
          result: { protocol: CONTROL_PROTOCOL_VERSION, pid: parent },
        });
        socket.write(`${JSON.stringify({ id: 3, kind: 'processes', params: {} })}\n`);
        const reply = z
          .object({
            id: z.literal(3),
            ok: z.literal(true),
            result: z.array(z.object({ pid: z.number().int(), kind: z.string() })),
          })
          .parse(await nextReply());
        survivingHelpers(pids);
        return reply.result;
      } finally {
        lines.close();
        socket.destroy();
      }
    };
    const forCli = await report('cli');
    expect(forCli).toContainEqual(expect.objectContaining({ pid: parent, kind: 'gateway-host' }));
    expect(forCli.filter((row) => pids.includes(row.pid)).map((row) => row.kind)).toContain(
      'brain-check-helper',
    );
    const forApp = await report('app');
    expect(forApp).toContainEqual(expect.objectContaining({ pid: parent, kind: 'gateway-host' }));
    expect(forApp.map((row) => row.kind)).not.toContain('brain-check-helper');
  },
  INVENTORY_TIMEOUT_MS,
);

test.runIf(process.platform === 'darwin' || process.platform === 'linux')(
  'process inventories identify a reparented Cloud brain check apart from a Dev brain check',
  async ({ signal }) => {
    const cloud = await observeInventoryHost('cloud', signal, true);
    const dev = await observeInventoryHost('dev', signal, true);
    const before = await readProcessTable();
    const observed = [cloud, dev].map(({ parent, record, pids }) => {
      const children = before?.filter((row) => row.ppid === parent && pids.includes(row.pid)) ?? [];
      expect(children.length, 'the OS sees this host’s helper').toBeGreaterThan(0);
      return children.map((child) => ({ ...child, record: record + child.pid }));
    });
    const hold = new DatabaseSync(join(hostHome.home, 'inventory-hold.sqlite'));
    const release = () => {
      if (hold.isOpen) hold.close();
    };
    signal.addEventListener('abort', release, { once: true });
    try {
      hold.exec('BEGIN IMMEDIATE');
      for (const { host } of [cloud, dev]) host.sigkill();
      await Promise.all([cloud.host.exited, dev.host.exited]);
      const [cloudSurvivors, devSurvivors] = await Promise.all(
        observed.map(async (children) => {
          while (
            children.some(
              ({ pid, record }) => isProcessAlive(pid) && !existsSync(`${record}.disconnected`),
            )
          )
            await delay(25, undefined, { signal });
          const held = children.filter(({ record }) => existsSync(`${record}.disconnected`));
          expect(held.length, 'a real helper survived its parent').toBeGreaterThan(0);
          return held;
        }),
      );
      const after = await readProcessTable();
      for (const { pid, ppid, command } of [...cloudSurvivors, ...devSurvivors]) {
        const row = after?.find((entry) => entry.pid === pid);
        expect(row).toMatchObject({ command });
        expect(row?.ppid).not.toBe(ppid);
      }
      const views = await processInventories();
      for (const { pid, command } of cloudSurvivors)
        checkHelperInventory(views, pid, command, null);
      for (const { pid } of devSurvivors) {
        for (const { name, inventory, text } of views) {
          expect
            .soft(
              inventory.orphans.some((row: { pid: number }) => row.pid === pid),
              `${name} attributed a Dev orphan to Cloud`,
            )
            .toBe(false);
          const [, orphanText = ''] = text.split(/^Orphans\b/m);
          expect
            .soft(new RegExp(`^\\s*${pid}\\s+`, 'm').test(orphanText), `${name} Dev orphan row`)
            .toBe(false);
        }
      }
    } finally {
      signal.removeEventListener('abort', release);
      release();
      for (const { pid, record } of observed.flat())
        while (isProcessAlive(pid) && !existsSync(`${record}.exit`))
          await delay(25, undefined, { signal });
    }
  },
  INVENTORY_TIMEOUT_MS,
);

test.skipIf(process.platform === 'win32')(
  'ps never lists an unverified running background process as an orphan or puts it in the kill command',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-host-unverified-'));
    const entry = join(dir, 'cli.mjs');
    writeFileSync(entry, 'setInterval(() => {}, 1000);\n');
    const unverifiedHost = spawn(
      process.execPath,
      [entry, 'host', '--host-kind', 'app', '--trigger', 'login'],
      { stdio: 'ignore' },
    );
    ensurePrivateRunDir(hostHome.paths);
    mkdirSync(dirname(hostHome.paths.controlSocketPath), { recursive: true, mode: 0o700 });
    const refusing = createServer((socket) =>
      socket.once('data', (chunk) => {
        const { id } = JSON.parse(chunk.toString('utf8')) as { id: number };
        socket.write(`${JSON.stringify({ id, ok: true, result: 'hello' })}\n`);
      }),
    );
    await new Promise<void>((resolve) =>
      refusing.listen({ path: hostHome.paths.controlSocketPath }, resolve),
    );
    try {
      chmodSync(hostHome.paths.controlSocketPath, 0o600);
      writeFileSync(
        hostHome.paths.discoveryPath,
        JSON.stringify({
          discoveryVersion: GATEWAY_DISCOVERY_VERSION,
          pid: unverifiedHost.pid,
          port: 24819,
          url: 'http://127.0.0.1:24819',
          startedAt: new Date().toISOString(),
          host: 'app',
          tokenPath: hostHome.paths.tokenPath,
          controlSocket: hostHome.paths.controlSocketPath,
        }),
        { mode: 0o600 },
      );
      chmodSync(hostHome.paths.discoveryPath, 0o600);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const listed = await cli(['ps', '--verbose', '--format', 'json']);
      expect(listed.code, listed.err).toBe(69);
      const parsed = JSON.parse(listed.out);
      expect(parsed.unverified).toMatchObject({ pid: unverifiedHost.pid });
      expect(parsed.orphans.map((orphan: { pid: number }) => orphan.pid)).not.toContain(
        unverifiedHost.pid,
      );
      expect(parsed.killCommand ?? '').not.toMatch(new RegExp(`\\b${unverifiedHost.pid}\\b`));
    } finally {
      unverifiedHost.kill('SIGKILL');
      await new Promise((resolve) => refusing.close(resolve));
      rmSync(dir, { recursive: true, force: true });
      rmSync(dirname(hostHome.paths.controlSocketPath), { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(process.platform === 'win32')(
  'ps --verbose lists a stray marked process with the command to stop it, and never signals any process',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-host-ps-'));
    const entry = join(dir, 'cli.mjs');
    writeFileSync(entry, 'setInterval(() => {}, 1000);\n');
    const stray = spawn(
      process.execPath,
      [entry, 'host', 'folder-sync', '--ok-cloud-host-child=2'],
      {
        stdio: 'ignore',
      },
    );
    const kill = vi.spyOn(process, 'kill');
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const listed = await cli(['ps', '--verbose', '--format', 'json']);
      expect(listed.code, listed.err).toBe(0);
      const parsed = JSON.parse(listed.out).processes;
      expect(parsed.orphans).toContainEqual(
        expect.objectContaining({ pid: stray.pid, kind: 'folder-sync' }),
      );
      expect(parsed.killCommand).toMatch(new RegExp(`^kill (\\d+ )*${stray.pid}( \\d+)*$`));
      const text = await cli(['ps', '--verbose']);
      expect(text.out).toMatch(
        new RegExp(
          `then run: kill (\\d+ )*${stray.pid}( \\d+)*\nAn agent should ask the user to do this instead of running it\\.$`,
          'm',
        ),
      );
      expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
      expect(stray.exitCode).toBeNull();
    } finally {
      kill.mockRestore();
      stray.kill('SIGKILL');
      rmSync(dir, { recursive: true, force: true });
    }
  },
  60_000,
);

test.skipIf(process.platform === 'win32')(
  'ps --verbose lists a live background process from another home folder apart and never offers to stop it',
  async () => {
    const otherHome = createHostHome();
    const other = startHostProcess(otherHome, ['--port', String(await freePort())]);
    try {
      (await other.confirmed()).control.close();
      const pid = other.child.pid;
      const listed = await cli(['ps', '--verbose', '--format', 'json']);
      expect(listed.code, listed.err).toBe(0);
      const parsed = JSON.parse(listed.out).processes;
      expect(parsed.host).toBeNull();
      expect(parsed.otherHosts).toContainEqual(
        expect.objectContaining({ pid, role: 'gateway-host' }),
      );
      expect(parsed.orphans.map((orphan: { pid: number }) => orphan.pid)).not.toContain(pid);
      expect(parsed.killCommand ?? '').not.toMatch(new RegExp(`\\b${pid}\\b`));
      const text = await cli(['ps', '--verbose']);
      expect(text.out).toContain('Other background processes (');
      expect(text.out).not.toMatch(new RegExp(`then run: .*\\b${pid}\\b`));
    } finally {
      try {
        await stopHostAndServers(otherHome.paths);
      } finally {
        other.sigkill();
        await other.exited;
      }
      otherHome.remove();
    }
  },
  90_000,
);

async function startLeftover() {
  const child = spawn(
    process.execPath,
    [
      '-e',
      `process.stdout.write('ready'); const owner = process.ppid; setInterval(() => { if (process.ppid !== owner) process.exit(); try { process.kill(owner, 0); } catch { process.exit(); } }, 500);`,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  await new Promise<void>((resolve) => child.stdout?.once('data', () => resolve()));
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  return { child, pid: child.pid ?? -1, exited };
}

async function endLeftover(leftover: Awaited<ReturnType<typeof startLeftover>>) {
  if (leftover.child.exitCode === null && leftover.child.signalCode === null)
    leftover.child.kill('SIGKILL');
  await leftover.exited;
}

test('a Quit sent to the host, as the menu bar sends it, ends a folder sync an earlier host left behind and leaves its brain server running', async () => {
  const server = await startLeftover();
  const folder = await startLeftover();
  try {
    const registry = createHostProcessRegistry(hostHome.paths, () => undefined);
    registry.add(server.pid, 'project-server', { alias: 'old-project', root: null });
    registry.add(folder.pid, 'folder-sync');
    const host = startHostProcess(hostHome, ['--port', String(await freePort())]);
    hosts.push(host);
    const { control } = await host.confirmed();
    expect(await control.request(QUIT_REQUEST, { by: 'tray' })).toEqual({ outcome: 'quitting' });
    control.close();
    expect(await host.exited).toBe(0);
    await folder.exited;
    expect(isProcessAlive(folder.pid)).toBe(false);
    expect(isProcessAlive(server.pid)).toBe(true);
    expect(readRegisteredProcesses(hostHome.paths).map((entry) => entry.pid)).toEqual([server.pid]);
  } finally {
    await endLeftover(server);
    await endLeftover(folder);
  }
}, 60_000);

test('after the host is killed, ps says what ends each process it left behind, and stop all ends the brain server and starts nothing', async () => {
  const host = startHostProcess(hostHome, ['--port', String(await freePort())]);
  hosts.push(host);
  (await host.confirmed()).control.close();
  const folder = await startLeftover();
  const server = await startLeftover();
  try {
    const registry = createHostProcessRegistry(hostHome.paths, () => undefined);
    registry.add(folder.pid, 'folder-sync');
    registry.add(server.pid, 'project-server', { alias: 'old-project', root: null });
    host.sigkill();
    await host.exited;
    const listed = await cli(['ps', '--format', 'json']);
    expect(listed.code, listed.err).toBe(0);
    const leftovers: { pid: number }[] = JSON.parse(listed.out).leftovers;
    expect(leftovers).toHaveLength(2);
    expect(leftovers).toEqual(
      expect.arrayContaining([
        { pid: folder.pid, kind: 'folder-sync', hostPid: process.pid },
        { pid: server.pid, kind: 'project-server', brain: 'old-project', hostPid: process.pid },
      ]),
    );
    const verbose = await cli(['ps', '--verbose', '--format', 'json']);
    expect(verbose.code, verbose.err).toBe(0);
    const verboseJson = JSON.parse(verbose.out);
    expect(verboseJson.processes.killCommand).toMatch(new RegExp(`\\b${folder.pid}\\b`));
    expect(
      JSON.stringify({
        ...verboseJson,
        processes: { ...verboseJson.processes, killCommand: null },
      }).match(new RegExp(`\\b${folder.pid}\\b`, 'g')),
    ).toHaveLength(1);
    expect(verboseJson.processes).not.toHaveProperty('leftovers');
    const text = await cli(['ps']);
    expect(text.out).toContain(
      `\`openknowledge-cloud stop all\` ends project-server pid ${server.pid} for brain old-project. Check each one, then run: \``,
    );
    expect(text.out).toMatch(new RegExp(`then run: \`[^\`]*\\b${folder.pid}\\b[^\`]*\``));
    const deadRecord = readFileSync(hostHome.paths.discoveryPath, 'utf8');
    const stopped = await cli(['stop', 'all', '--format', 'json']);
    expect(stopped.code, stopped.err).toBe(0);
    expect(JSON.parse(stopped.out)).toEqual({
      stopped: true,
      brains: [{ brain: 'old-project', forced: true }],
    });
    expect(readFileSync(hostHome.paths.discoveryPath, 'utf8')).toBe(deadRecord);
    await server.exited;
    expect(isProcessAlive(server.pid)).toBe(false);
    expect(isProcessAlive(folder.pid)).toBe(true);
    expect(readRegisteredProcesses(hostHome.paths).map((entry) => entry.pid)).toEqual([folder.pid]);
  } finally {
    await endLeftover(folder);
    await endLeftover(server);
  }
}, 60_000);

function brainMidRebase(): string {
  const brainRoot = join(hostHome.home, 'notes');
  mkdirSync(join(brainRoot, '.git', 'rebase-merge'), { recursive: true });
  writeFileSync(join(brainRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  return brainRoot;
}

function registerLeftover(
  pid: number,
  fields: Partial<Parameters<typeof registerHostProcess>[1]> & Record<string, unknown>,
) {
  registerHostProcess(hostHome.paths, {
    pid,
    kind: 'folder-sync',
    hostPid: process.pid,
    osStartedAt: readRegisteredProcessStart(pid),
    startedAt: new Date().toISOString(),
    ...fields,
  });
}

test('stop all and stop BRAIN leave a leftover brain server running while its folder has a git operation in progress', async () => {
  const leftover = await startLeftover();
  try {
    const brainRoot = brainMidRebase();
    registerLeftover(leftover.pid, {
      kind: 'project-server',
      project: 'notes',
      projectRoot: brainRoot,
    });
    const listed = await cli(['ps']);
    expect(listed.code, listed.err).toBe(0);
    expect(listed.out).toContain(
      `still running: project-server pid ${leftover.pid} in ${brainRoot}. project-server pid ${leftover.pid} in ${brainRoot} (a git operation is in progress in its folder) stays running. Run \`openknowledge-cloud stop all\` again after the git operation finishes. An agent should ask the user to do this instead of running it.`,
    );
    expect(outsideTempDir(listed.out)).not.toContain('ends it');
    const stopped = await cli(['stop', 'all', '--format', 'json']);
    expect(stopped.code).toBe(69);
    expect(isProcessAlive(leftover.pid)).toBe(true);
    expect(readRegisteredProcesses(hostHome.paths).map((entry) => entry.pid)).toEqual([
      leftover.pid,
    ]);
    expect(JSON.parse(stopped.out)).toEqual({
      brains: [],
      left: [
        {
          brain: 'notes',
          pid: leftover.pid,
          reason: 'a git operation is in progress in its folder',
          endManually: false,
          wait: 'git',
        },
      ],
      killCommand: null,
      error: {
        code: 'brains-stop-incomplete',
        message:
          'Not confirmed stopped: `notes` (a git operation is in progress in its folder). Run `openknowledge-cloud stop all` again after the git operation finishes. An agent should ask the user to do this instead of running it.',
      },
    });
    const one = await cli(['stop', 'notes']);
    expect(one.code).not.toBe(0);
    expect(one.err).toBe(
      '`notes` is still running. A git operation is in progress in its folder. Run `openknowledge-cloud stop notes` again after the git operation finishes.\n',
    );
    const oneJson = await cli(['stop', 'notes', '--format', 'json']);
    expect(oneJson.code).toBe(69);
    expect(JSON.parse(oneJson.out)).toMatchObject({
      error: { code: 'brain-stop-refused' },
      wait: 'git',
    });
    expect(isProcessAlive(leftover.pid)).toBe(true);
  } finally {
    await endLeftover(leftover);
  }
}, 60_000);

test('stop all and stop BRAIN tell a brain server the running background process serves to wait for the git operation in its folder, as they tell a leftover', async () => {
  const host = startHostProcess(hostHome, ['--port', String(await freePort())]);
  hosts.push(host);
  const { control } = await host.confirmed(60_000);
  const app = await connectControlSocket(hostHome.paths.controlSocketPath, {
    client: 'app',
    version: 'test',
  });
  const brainRoot = join(hostHome.home, 'notes');
  mkdirSync(brainRoot, { recursive: true });
  writeFileSync(join(brainRoot, 'hello.md'), '# Hello\n');
  try {
    const opened = readStartBrainServerReply(
      await app.request(START_BRAIN_SERVER_REQUEST, {
        mode: 'start-or-reuse',
        waiterId: 'git-wait',
        target: { kind: 'folder', folder: brainRoot },
        serverOptions: { terminalAuthAvailable: false },
      }),
    );
    expect(opened.kind, JSON.stringify(opened)).toBe('ready');
    brainMidRebase();
    const all = await cli(['stop', 'all', '--format', 'json']);
    expect(all.code, all.out).toBe(69);
    const answer = JSON.parse(all.out);
    expect(answer.left).toEqual([
      expect.objectContaining({ brain: 'notes', endManually: false, wait: 'git' }),
    ]);
    expect(answer.error.message).toContain(
      'Run `openknowledge-cloud stop all` again after the git operation finishes.',
    );
    expect(answer.error.message).not.toContain('again later');
    const one = await cli(['stop', 'notes']);
    expect(one.code).toBe(69);
    expect(one.err).toBe(
      '`notes` is still running. A git operation is in progress in its folder. Run `openknowledge-cloud stop notes` again after the git operation finishes.\n',
    );
    const oneJson = await cli(['stop', 'notes', '--format', 'json']);
    expect(oneJson.code).toBe(69);
    expect(JSON.parse(oneJson.out)).toMatchObject({
      error: { code: 'brain-stop-refused' },
      wait: 'git',
    });
    expect(await control.request('status')).toMatchObject({
      children: [expect.objectContaining({ alias: 'notes', serving: 'running' })],
    });
  } finally {
    rmSync(join(brainRoot, '.git', 'rebase-merge'), { recursive: true, force: true });
    app.close();
    control.close();
  }
}, 120_000);

test('ps --verbose tells a git-held leftover to wait and a folder-unrecorded one to be killed, instead of promising stop all ends them', async () => {
  const gitHeld = await startLeftover();
  const unrecorded = await startLeftover();
  try {
    const brainRoot = brainMidRebase();
    registerLeftover(gitHeld.pid, {
      kind: 'project-server',
      project: 'notes',
      projectRoot: brainRoot,
    });
    registerLeftover(unrecorded.pid, { kind: 'project-server', project: 'harbor' });
    const listed = await cli(['ps', '--verbose']);
    expect(listed.code, listed.err).toBe(0);
    expect(listed.out).toContain('Leftovers (2) from an earlier run');
    expect(outsideTempDir(listed.out)).not.toMatch(/ends (it|them)\b/);
    expect(listed.out).toMatch(
      new RegExp(`\\b${gitHeld.pid}\\b.*a git operation is in progress in its folder`),
    );
    expect(listed.out).toMatch(
      new RegExp(
        `\\b${unrecorded.pid}\\b.*its brain folder was not recorded, so it was not signalled`,
      ),
    );
    expect(listed.out).toContain(
      'Run `openknowledge-cloud stop all` again after the git operation finishes.',
    );
    const kill = /check each one above, then run: (.*)$/m.exec(listed.out)?.[1] ?? '';
    expect(kill).toMatch(new RegExp(`\\b${unrecorded.pid}\\b`));
    expect(kill).not.toMatch(new RegExp(`\\b${gitHeld.pid}\\b`));
    expect(listed.out).toContain('An agent should ask the user to do this instead of running it.');
  } finally {
    await endLeftover(gitHeld);
    await endLeftover(unrecorded);
  }
}, 60_000);

test('ps --verbose names each leftover by its folder, and its stop sentences name only the pids each one covers', async () => {
  const endable = await startLeftover();
  const gitHeld = await startLeftover();
  const unrecorded = await startLeftover();
  try {
    const docsRoot = join(hostHome.home, 'docs');
    mkdirSync(docsRoot, { recursive: true });
    const heldRoot = brainMidRebase();
    registerLeftover(endable.pid, {
      kind: 'project-server',
      project: 'docs',
      projectRoot: docsRoot,
    });
    registerLeftover(gitHeld.pid, {
      kind: 'project-server',
      project: 'notes',
      projectRoot: heldRoot,
    });
    registerLeftover(unrecorded.pid, { kind: 'project-server', project: 'harbor' });
    const listed = await cli(['ps', '--verbose']);
    expect(listed.code, listed.err).toBe(0);
    expect(listed.out).toContain('Leftovers (3) from an earlier run');
    expect(listed.out).toContain(
      `\`openknowledge-cloud stop all\` ends project-server pid ${endable.pid} in ${docsRoot}.`,
    );
    const heldRow = listed.out
      .split('\n')
      .find((row) => row.includes('a git operation is in progress in its folder ·'));
    expect(heldRow).toMatch(new RegExp(`^\\s+${gitHeld.pid}\\s`));
    expect(heldRow).toContain(`in ${heldRoot}`);
    const closing = /^To stop (.*), check each one above, then run: (.*)$/m.exec(listed.out);
    expect(closing?.[1]).toContain(`project-server pid ${unrecorded.pid} for brain harbor`);
    for (const pid of [endable.pid, gitHeld.pid]) {
      expect(closing?.[1]).not.toMatch(new RegExp(`\\b${pid}\\b`));
      expect(closing?.[2]).not.toMatch(new RegExp(`\\b${pid}\\b`));
    }
    expect(closing?.[2]).toMatch(new RegExp(`\\b${unrecorded.pid}\\b`));
    const json = await cli(['ps', '--verbose', '--format', 'json']);
    expect(json.code, json.err).toBe(0);
    const { processes, leftovers } = JSON.parse(json.out);
    expect(leftovers).toHaveLength(3);
    const leftover = (pid: number) => leftovers.find((entry: { pid: number }) => entry.pid === pid);
    expect(leftover(endable.pid)).toMatchObject({ brain: 'docs', brainRoot: docsRoot });
    expect(leftover(endable.pid)).not.toHaveProperty('project');
    expect(leftover(endable.pid)).not.toHaveProperty('reason');
    expect(leftover(gitHeld.pid)).toMatchObject({
      brain: 'notes',
      brainRoot: heldRoot,
      reason: 'a git operation is in progress in its folder',
      endManually: false,
    });
    expect(leftover(unrecorded.pid)).toMatchObject({ brain: 'harbor' });
    expect(leftover(unrecorded.pid)).not.toHaveProperty('brainRoot');
    expect(processes).not.toHaveProperty('held');
  } finally {
    await endLeftover(endable);
    await endLeftover(gitHeld);
    await endLeftover(unrecorded);
  }
}, 60_000);

test('stop BRAIN and stop all leave running a brain server the live background process registered after its process list', async () => {
  const host = startHostProcess(hostHome, ['--port', String(await freePort())]);
  hosts.push(host);
  (await host.confirmed()).control.close();
  const spawned = await startLeftover();
  try {
    registerLeftover(spawned.pid, {
      kind: 'project-server',
      project: 'notes',
      projectRoot: null,
      hostPid: host.child.pid ?? -1,
    });
    await cli(['stop', 'notes', '--format', 'json']);
    expect(isProcessAlive(spawned.pid)).toBe(true);
    const all = await cli(['stop', 'all', '--format', 'json']);
    expect(all.code, all.err).toBe(0);
    expect(isProcessAlive(spawned.pid)).toBe(true);
    expect(readRegisteredProcesses(hostHome.paths).map((entry) => entry.pid)).toContain(
      spawned.pid,
    );
  } finally {
    await endLeftover(spawned);
  }
}, 60_000);

test('stop BRAIN and stop all signal nothing to a brain server a live background process runs when they cannot find that process', async () => {
  const host = startHostProcess(hostHome, ['--port', String(await freePort())]);
  hosts.push(host);
  (await host.confirmed()).control.close();
  const hostPid = host.child.pid ?? -1;
  expect(
    readRegisteredProcesses(hostHome.paths).some(
      (entry) => entry.pid === hostPid && entry.kind === 'gateway-host',
    ),
  ).toBe(true);
  const spawned = await startLeftover();
  const discovery = hostHome.paths.discoveryPath;
  const hidden = `${discovery}.hidden`;
  const sent: [number, NodeJS.Signals | number | undefined][] = [];
  const realKill = process.kill.bind(process);
  try {
    registerLeftover(spawned.pid, {
      kind: 'project-server',
      project: 'notes',
      projectRoot: null,
      hostPid,
    });
    renameSync(discovery, hidden);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0) return realKill(pid, 0);
      sent.push([pid, signal]);
      return true;
    });
    const one = await cli(['stop', 'notes', '--format', 'json']);
    const all = await cli(['stop', 'all', '--format', 'json']);
    vi.mocked(process.kill).mockRestore();
    expect(sent).toEqual([]);
    expect(isProcessAlive(spawned.pid)).toBe(true);
    expect(one.code).not.toBe(0);
    expect(all.code).not.toBe(0);
    const refusal = JSON.parse(one.out).error;
    expect(refusal.code).toBe('brain-stop-refused');
    expect(refusal.message).toContain(`background process (pid ${hostPid}) still runs it`);
    expect(refusal.message).not.toContain('Check it, then run');
    const bulk = JSON.parse(all.out);
    expect(bulk.error.code).toBe('brains-stop-incomplete');
    expect(bulk.left).toEqual([
      expect.objectContaining({ brain: 'notes', pid: spawned.pid, endManually: false }),
    ]);
    expect(bulk.killCommand).toBeNull();
    expect(readRegisteredProcesses(hostHome.paths).map((entry) => entry.pid)).toContain(
      spawned.pid,
    );
  } finally {
    try {
      vi.restoreAllMocks();
      await endLeftover(spawned);
    } finally {
      if (existsSync(hidden)) renameSync(hidden, discovery);
    }
  }
}, 60_000);

test('a named stop that finds its brain not running names each running brain by a name stop accepts for it', async () => {
  vi.stubEnv('OK_TEST_STATE_ROOT', undefined);
  const first = await createLocalFolderBrain(join('one', 'notes'), {
    stateRoot: hostHome.paths.stateRoot,
  });
  const second = await createLocalFolderBrain(join('two', 'notes'), {
    stateRoot: hostHome.paths.stateRoot,
  });
  expect(first.alias).toBe('notes');
  expect(second.alias).not.toBe('notes');
  const running = await startLeftover();
  try {
    registerLeftover(running.pid, {
      kind: 'project-server',
      project: 'notes',
      projectRoot: second.projectRoot,
      lockDir: second.lockDir,
    });
    const stopped = await cli(['stop', 'notes', '--format', 'json']);
    expect(stopped.code, stopped.err).toBe(69);
    expect(JSON.parse(stopped.out)).toEqual({
      error: {
        code: 'brain-not-running',
        message: `No local brain named \`notes\` is running here. Running: ${second.alias}.`,
      },
    });
    expect(isProcessAlive(running.pid)).toBe(true);
  } finally {
    await endLeftover(running);
  }
}, 60_000);

test('stop BRAIN and stop all with nothing running stop leftover brain servers directly and start no background process', async () => {
  const notes = await startLeftover();
  const docs = await startLeftover();
  try {
    registerLeftover(notes.pid, { kind: 'project-server', project: 'notes', projectRoot: null });
    registerLeftover(docs.pid, { kind: 'project-server', project: 'docs', projectRoot: null });
    const one = await cli(['stop', 'notes', '--format', 'json'], hostHome.env);
    expect(one.code, one.err).toBe(0);
    expect(JSON.parse(one.out)).toEqual({ stopped: true, brain: 'notes', forced: true });
    await notes.exited;
    expect(isProcessAlive(docs.pid)).toBe(true);
    const unknown = await cli(['stop', 'nope', '--format', 'json'], hostHome.env);
    expect(unknown.code).toBe(69);
    expect(JSON.parse(unknown.out)).toEqual({
      error: {
        code: 'brain-not-running',
        message: 'No local brain named `nope` is running here. Running: docs.',
      },
    });
    const all = await cli(['stop', 'all'], hostHome.env);
    expect(all.code, all.err).toBe(0);
    expect(all.out).toBe(
      'Stopped `docs`. `docs` did not shut down on request, so it was ended. Each starts again the next time an agent uses it.\n',
    );
    await docs.exited;
    expect(readRegisteredProcesses(hostHome.paths)).toEqual([]);
    expect(readGatewayDiscovery(hostHome.paths)).toBeNull();
    expect(
      await inspectGatewayOwner(hostHome.paths, {
        client: 'cli',
        version: 'test',
        lock: { assess: assessLockHolder, holds: verdictHoldsLock },
      }),
    ).toMatchObject({ kind: 'none' });
  } finally {
    await endLeftover(notes);
    await endLeftover(docs);
  }
}, 60_000);

test('ps gives a leftover it cannot verify the manual stop command, and says it stays running', async () => {
  const leftover = await startLeftover();
  try {
    registerLeftover(leftover.pid, { osStartedAt: null });
    const verbose = await cli(['ps', '--verbose', '--format', 'json']);
    expect(verbose.code, verbose.err).toBe(0);
    const parsed = { ...JSON.parse(verbose.out).processes, ...JSON.parse(verbose.out) };
    expect(parsed.leftovers).toEqual([
      expect.objectContaining({ pid: leftover.pid, kind: 'folder-sync', startTimeUnknown: true }),
    ]);
    expect(parsed.orphans.map((orphan: { pid: number }) => orphan.pid)).not.toContain(leftover.pid);
    expect(parsed.killCommand).toContain(String(leftover.pid));
    const listed = await cli(['ps', '--format', 'json']);
    expect(JSON.parse(listed.out).leftovers).toEqual([
      expect.objectContaining({ pid: leftover.pid, kind: 'folder-sync', startTimeUnknown: true }),
    ]);
    const text = await cli(['ps']);
    expect(text.out).toMatch(
      new RegExp(
        `folder-sync pid ${leftover.pid} could not be verified, so it stays running\\. Check each one, then run: \`[^\`]*\\b${leftover.pid}\\b[^\`]*\`\\. An agent should ask the user to do this instead of running it\\.`,
      ),
    );
    expect(isProcessAlive(leftover.pid)).toBe(true);
  } finally {
    await endLeftover(leftover);
  }
}, 60_000);

test('ps and stop all name an unverified leftover brain server with no recorded folder by its brain, and leave it running', async () => {
  const leftover = await startLeftover();
  try {
    registerLeftover(leftover.pid, {
      kind: 'project-server',
      project: 'harbor',
      projectRoot: null,
      osStartedAt: null,
    });
    const listed = await cli(['ps', '--format', 'json']);
    expect(listed.code, listed.err).toBe(0);
    expect(JSON.parse(listed.out).leftovers).toEqual([
      expect.objectContaining({
        pid: leftover.pid,
        kind: 'project-server',
        startTimeUnknown: true,
        brain: 'harbor',
      }),
    ]);
    const text = await cli(['ps']);
    expect(text.out).toContain(
      `still running: project-server pid ${leftover.pid} for brain harbor. project-server pid ${leftover.pid} for brain harbor could not be verified, so it stays running.`,
    );
    const stopped = await cli(['stop', 'all', '--format', 'json']);
    expect(stopped.code).toBe(69);
    expect(JSON.parse(stopped.out).error.message).toMatch(
      new RegExp(
        `^Not confirmed stopped: \`harbor\` \\(the OS process-start query failed or is unavailable, so it was not signalled\\)\\. Check each one, then run: \`[^\`]*\\b${leftover.pid}\\b[^\`]*\`\\. An agent should ask the user to do this instead of running it\\.$`,
      ),
    );
    expect(isProcessAlive(leftover.pid)).toBe(true);
  } finally {
    await endLeftover(leftover);
  }
}, 60_000);

test('a Quit sent to the host leaves running what it must not end, logs each one with the reason, and leaves brain servers to their own rule', async () => {
  const gitHeld = await startLeftover();
  const owned = await startLeftover();
  const unverifiable = await startLeftover();
  try {
    registerLeftover(gitHeld.pid, {
      kind: 'project-server',
      project: 'notes',
      projectRoot: brainMidRebase(),
    });
    registerLeftover(unverifiable.pid, { osStartedAt: null });
    const host = startHostProcess(hostHome, ['--port', String(await freePort())]);
    hosts.push(host);
    const { control } = await host.confirmed();
    registerLeftover(owned.pid, { hostPid: host.child.pid ?? -1 });
    expect(await control.request(QUIT_REQUEST, { by: 'tray' })).toEqual({ outcome: 'quitting' });
    control.close();
    expect(await host.exited).toBe(0);
    for (const leftover of [gitHeld, owned, unverifiable])
      expect(isProcessAlive(leftover.pid)).toBe(true);
    expect(
      readRegisteredProcesses(hostHome.paths)
        .map((entry) => entry.pid)
        .sort(),
    ).toEqual([gitHeld.pid, owned.pid, unverifiable.pid].sort());
    const log = readFileSync(hostHome.paths.logPath, 'utf8');
    expect(log).not.toContain(`project-server pid ${gitHeld.pid} was not ended`);
    expect(log).toContain(
      `folder-sync pid ${owned.pid} was not ended: this background process did not stop it`,
    );
    expect(log).toContain(
      `folder-sync pid ${unverifiable.pid} was not ended: the OS process-start query failed or is unavailable, so it was not signalled`,
    );
  } finally {
    for (const leftover of [gitHeld, owned, unverifiable]) await endLeftover(leftover);
  }
}, 60_000);

const stoppingText = (pid: number | undefined) =>
  `The OpenKnowledge Cloud background process (pid ${pid}) is stopping.`;

function hostLogLines(): Record<string, unknown>[] {
  return readFileSync(hostHome.paths.logPath, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test('a background process between closing its control connection and exiting is reported as stopping, the commands that need it refuse, and nothing calls it unverified', async () => {
  const host = startHostProcess(hostHome, ['--port', String(await freePort())]);
  hosts.push(host);
  const pid = host.child.pid;
  const held = await holdStopBeforeExit(hostHome, host);
  const listed = await cli(['ps', '--format', 'json']);
  expect(listed.code, listed.err).toBe(0);
  expect(JSON.parse(listed.out)).toEqual({
    running: false,
    stopping: { pid },
    leftovers: [],
    leftoversScan: { undetermined: 'the background process is stopping' },
  });
  const processes = await cli(['ps', '--verbose', '--format', 'json']);
  expect(processes.code, processes.err).toBe(0);
  const parsed = { ...JSON.parse(processes.out), ...JSON.parse(processes.out).processes };
  expect(parsed).toMatchObject({
    stopping: { pid },
    host: null,
    leftovers: [],
    leftoversScan: { undetermined: 'the background process is stopping' },
  });
  expect(parsed.orphans.map((orphan: { pid: number }) => orphan.pid)).not.toContain(pid);
  expect(parsed.killCommand ?? '').not.toMatch(new RegExp(`\\b${pid}\\b`));
  const verbose = await cli(['ps', '--verbose']);
  expect(verbose.out).toContain(stoppingText(pid));
  expect(verbose.out).toContain(`Background process: pid ${pid}, stopping`);
  for (const argv of [
    ['stop', 'notes'],
    ['stop', 'all'],
    ['rotate-token'],
    ['folder-sync', 'branches'],
  ]) {
    const refused = await cli([...argv, '--format', 'json']);
    expect(refused.code, argv.join(' ')).toBe(69);
    expect(JSON.parse(refused.out), argv.join(' ')).toEqual({
      error: { code: 'host-stopping', message: stoppingText(pid) },
    });
  }
  await held.assertSecondPart();
  const ownerVerifications = () =>
    hostLogLines().filter((line) => line.phase === 'owner-verification');
  expect(ownerVerifications()).toEqual([]);
  writeHostSafetyDiagnostic(hostHome.paths, {
    observer: 'cli',
    pid: pid ?? -1,
    state: 'unverified',
    phase: 'owner-verification',
    cause: 'control-failure',
  });
  expect(ownerVerifications()).toHaveLength(1);
  await held.release();
  expect(await host.exited).toBe(0);
}, 60_000);

const ownerVerificationLines = () =>
  hostLogLines().filter((line) => line.phase === 'owner-verification');

function readProcessStartsAsTheCommandLineToolDoes() {
  if (process.platform === 'win32') onTestFinished(registerWindowsProcessStartReader());
}

test('a record left by a killed background process whose process id now belongs to another live process reads as nothing running, and rotate-token starts a background process that takes the record over', async () => {
  readProcessStartsAsTheCommandLineToolDoes();
  const first = startHostProcess(hostHome, ['--port', String(await freePort())]);
  hosts.push(first);
  (await first.confirmed()).control.close();
  first.sigkill();
  await first.exited;
  const other = await startLeftover();
  try {
    pointRecordWrittenBeforeTheLastRestartAt(hostHome.paths, other.pid);
    expect(readGatewayDiscovery(hostHome.paths)).toBeNull();
    expect(
      readProcessLockDetailed({ lockName: 'gateway', lockDir: hostHome.paths.runDir }),
    ).toMatchObject({ status: 'stale', lock: { pid: other.pid } });
    const status = await cli(['ps', '--format', 'json']);
    expect(status.code, status.err).toBe(0);
    expect(JSON.parse(status.out)).toMatchObject({ running: false });
    expect(JSON.parse(status.out)).not.toHaveProperty('stopping');
    const previous = readProcessLockDetailed({
      lockName: 'gateway',
      lockDir: hostHome.paths.runDir,
    });
    if (previous.status !== 'stale') throw new Error('the record did not name the previous holder');
    const listed = previous.lock;
    const startUnreadable = { readProcessStart: () => null };
    expect(verdictHoldsLock(assessLockHolder(listed, startUnreadable).verdict)).toBe(true);
    expect(
      await inspectGatewayOwner(hostHome.paths, {
        client: 'cli',
        version: 'test',
        lock: {
          assess: (holder) => assessLockHolder(holder, startUnreadable),
          holds: verdictHoldsLock,
        },
      }),
    ).toMatchObject({ kind: 'unverified', pid: other.pid });
    const started = await cli(['rotate-token', '--format', 'json'], hostHome.env);
    expect(started.code, started.err).toBe(0);
    expect(JSON.parse(started.out)).toMatchObject({ rotated: true });
    expect(isProcessAlive(other.pid)).toBe(true);
    const serving = readGatewayDiscovery(hostHome.paths);
    expect(serving?.pid).not.toBe(other.pid);
    expect(serving?.pid).not.toBe(first.child.pid);
    const phases = hostLogLines().map((line) => line.phase);
    expect(phases.filter((phase) => phase === 'host-process-lock')).toHaveLength(2);
    expect(phases).not.toContain('host-process-lock-already-running');
    expect(ownerVerificationLines()).toEqual([]);
    writeHostSafetyDiagnostic(hostHome.paths, {
      observer: 'cli',
      pid: other.pid,
      state: 'unverified',
      phase: 'owner-verification',
      cause: 'control-unanswered',
    });
    expect(ownerVerificationLines()).toHaveLength(1);
  } finally {
    await endLeftover(other);
  }
}, 90_000);

test('a draining record left by a background process killed during its stop, whose process id now belongs to another live process, reads as nothing running and not as stopping, and rotate-token starts one without waiting for that process', async () => {
  readProcessStartsAsTheCommandLineToolDoes();
  const first = startHostProcess(hostHome, ['--port', String(await freePort())]);
  hosts.push(first);
  const held = await holdStopBeforeExit(hostHome, first);
  first.sigkill();
  await first.exited;
  await held.release();
  const other = await startLeftover();
  try {
    pointRecordWrittenBeforeTheLastRestartAt(hostHome.paths, other.pid);
    expect(readGatewayDiscovery(hostHome.paths)).toBeNull();
    expect(
      readProcessLockDetailed({ lockName: 'gateway', lockDir: hostHome.paths.runDir }),
    ).toMatchObject({ status: 'stale', lock: { pid: other.pid, draining: true } });
    const status = await cli(['ps', '--format', 'json']);
    expect(status.code, status.err).toBe(0);
    expect(JSON.parse(status.out)).toMatchObject({ running: false });
    expect(JSON.parse(status.out)).not.toHaveProperty('stopping');
    const started = await cli(['rotate-token', '--format', 'json'], hostHome.env);
    expect(started.code, started.err).toBe(0);
    expect(JSON.parse(started.out)).toMatchObject({ rotated: true });
    expect(readGatewayDiscovery(hostHome.paths)?.pid).not.toBe(other.pid);
    expect(isProcessAlive(other.pid)).toBe(true);
    expect(ownerVerificationLines()).toEqual([]);
  } finally {
    await endLeftover(other);
  }
}, 90_000);
