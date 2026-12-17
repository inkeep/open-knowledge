import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ControlClient,
  ControlError,
  connectControlSocket,
  ensurePrivateRunDir,
  GATEWAY_DISCOVERY_VERSION,
  type GatewayDiscovery,
  HOLD_REQUEST,
  ICON_CLOSE_ASK,
  inspectGatewayOwner,
  LOCAL_HOST_SANDBOX_MARKER,
  OK_TEST_STATE_ROOT_ENV,
} from '@inkeep/openknowledge-core/server';
import { acquireProcessLock } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  createHostHome,
  type HostHome,
  type HostProcess,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../background-host/testing/host-process.test-helper.ts';
import { buildUninstallPlan, runRemoval } from './removal-plan.ts';
import { stopBackgroundHostForRemoval } from './stop-background-host-for-removal.ts';

vi.mock('@inkeep/openknowledge-core/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-core/server')>();
  return { ...actual, inspectGatewayOwner: vi.fn(actual.inspectGatewayOwner) };
});

let hostHome: HostHome;
let hosts: HostProcess[];

beforeEach(() => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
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
    vi.unstubAllEnvs();
  }
  hostHome.remove();
}, STOP_HOST_AND_SERVERS_HOOK_MS);

test.skipIf(process.platform === 'win32')(
  'uninstall stops a background process that runs no brain server through its control socket before removing its run folder',
  async () => {
    const host = startHostProcess(hostHome, ['--port', '0']);
    hosts.push(host);
    const { control, discovery } = await host.confirmed();
    control.close();
    expect(discovery.pid).toBe(host.child.pid);
    expect(existsSync(hostHome.paths.tokenPath)).toBe(true);

    const outcome = await runRemoval(
      buildUninstallPlan({
        home: hostHome.home,
        platform: process.platform,
        env: {},
        host: 'github.com',
        lockDirs: [],
        markers: [],
        selectedBrainRoots: [],
        purgeContent: false,
      }),
      {
        env: {},
        clearToken: async () => ({ touched: [] }),
        clearHostSignIn: async () => ({ removed: 0 }),
      },
    );

    expect(
      outcome.results.find((result) => result.op.kind === 'stop-background-host'),
    ).toMatchObject({ status: 'removed' });
    expect(await host.exited).toBe(0);
    expect(existsSync(hostHome.paths.runDir)).toBe(false);
  },
  60_000,
);

describe('what the stop request answers', () => {
  function answers(pid: number, stop: () => Promise<unknown>): void {
    const discovery = {
      discoveryVersion: 1,
      pid,
      port: 4100,
      url: 'http://127.0.0.1:4100',
      startedAt: '2026-12-01T00:00:00.000Z',
      host: 'app',
      tokenPath: 'token',
      controlSocket: 'control.sock',
    } satisfies GatewayDiscovery;
    const control = {
      hello: { protocol: 1, pid, port: 4100, version: 'test', host: 'app' },
      request: (kind: string) =>
        kind === 'stop' ? stop() : Promise.reject(new Error(`unexpected ${kind} request`)),
      subscribe: async () => {},
      answer: () => {},
      onClose: () => {},
      close: () => {},
    } satisfies ControlClient;
    vi.mocked(inspectGatewayOwner).mockResolvedValueOnce({ kind: 'owner', discovery, control });
  }

  function exitedPid(): number {
    const { pid, status } = spawnSync(process.execPath, ['-e', '']);
    expect(status).toBe(0);
    return pid;
  }

  test.for([
    ['busy', 'Some unsaved edits remain.'],
    ['unsupported', 'Unknown request stop.'],
  ] as const)(
    'a background process that answers %s is reported as refusing, with its pid and its answer',
    async ([code, message]) => {
      answers(process.pid, () => Promise.reject(new ControlError(code, message)));

      expect(await stopBackgroundHostForRemoval(hostHome.home, 200)).toEqual({
        kind: 'refused',
        pid: process.pid,
        cause: message,
      });
    },
  );

  const lostConnections = [
    ['the control connection closes', new ControlError('failed', 'Control socket closed.')],
    ['the control socket errors', new Error('read ECONNRESET')],
  ] as const;

  test.for(lostConnections)(
    'when %s before an answer, a background process that has exited is reported stopped',
    async ([, lost]) => {
      answers(exitedPid(), () => Promise.reject(lost));

      expect(await stopBackgroundHostForRemoval(hostHome.home, 200)).toEqual({ kind: 'stopped' });
    },
  );

  test.for(lostConnections)(
    'when %s before an answer, a background process still running at the deadline is reported unanswered',
    async ([, lost]) => {
      answers(process.pid, () => Promise.reject(lost));

      expect(await stopBackgroundHostForRemoval(hostHome.home, 200)).toEqual({
        kind: 'unanswered',
        pid: process.pid,
        cause: lost.message,
      });
    },
  );

  test.for([
    ['accepts the stop', () => Promise.resolve(null)],
    [
      'answers that it is already ending',
      () => Promise.reject(new ControlError('ending', 'It is ending.')),
    ],
  ] as const)(
    'a background process that %s and is still running at the deadline is reported still stopping',
    async ([, stop]) => {
      answers(process.pid, stop);

      expect(await stopBackgroundHostForRemoval(hostHome.home, 200)).toEqual({
        kind: 'still-stopping',
        pid: process.pid,
        waitedMs: 200,
      });
    },
  );

  test('a background process uninstall cannot verify is reported as not asked, with its pid and why', async () => {
    const cause = 'Its discovery record names a different control socket.';
    vi.mocked(inspectGatewayOwner).mockResolvedValueOnce({
      kind: 'unverified',
      pid: process.pid,
      cause,
      category: 'different-control-socket',
    });

    expect(await stopBackgroundHostForRemoval(hostHome.home, 200)).toEqual({
      kind: 'not-asked',
      pid: process.pid,
      cause,
    });
  });

  test('a background process older than this CLI is reported as older, without its protocol range', async () => {
    vi.mocked(inspectGatewayOwner).mockResolvedValueOnce({
      kind: 'unverified',
      pid: process.pid,
      cause:
        'It is older than this build: it accepts control protocols 2 through 2, and this build uses 3.',
      category: 'unsupported-control-protocol',
      olderProtocol: true,
    });

    expect(await stopBackgroundHostForRemoval(hostHome.home, 200)).toEqual({
      kind: 'older',
      pid: process.pid,
    });
  });
});

function acquireStartingGatewayLock() {
  ensurePrivateRunDir(hostHome.paths);
  return acquireProcessLock({
    lockName: 'gateway',
    lockDir: hostHome.paths.runDir,
    metadata: {
      port: 0,
      worktreeRoot: hostHome.paths.stateRoot,
      host: 'app',
      tokenPath: hostHome.paths.tokenPath,
      controlSocket: hostHome.paths.controlSocketPath,
      discoveryVersion: GATEWAY_DISCOVERY_VERSION,
    },
  });
}

test('a background process that is still starting is reported as not asked, with its pid', async () => {
  const lock = acquireStartingGatewayLock();
  try {
    expect(await stopBackgroundHostForRemoval(hostHome.home, 200)).toMatchObject({
      kind: 'not-asked',
      pid: process.pid,
    });
  } finally {
    lock.release();
  }
});

test.for([
  ['takes gateway.lock just before discovery reads it', 'before', false],
  [
    'takes gateway.lock just before discovery reads it and publishes its port after',
    'before',
    true,
  ],
  ['takes gateway.lock after discovery reads it', 'after', false],
  ['takes gateway.lock and publishes its port after discovery reads it', 'after', true],
] as const)(
  'a background process that %s is reported as not asked, with its pid',
  async ([, takesLock, publishes]) => {
    const actual = await vi.importActual<typeof import('@inkeep/openknowledge-core/server')>(
      '@inkeep/openknowledge-core/server',
    );
    let lock: ReturnType<typeof acquireStartingGatewayLock> | undefined;
    let discovered: string | undefined;
    onTestFinished(() => {
      vi.mocked(inspectGatewayOwner).mockReset();
      lock?.release();
    });
    vi.mocked(inspectGatewayOwner).mockImplementationOnce(async (...args) => {
      if (takesLock === 'before') lock = acquireStartingGatewayLock();
      const answer = await actual.inspectGatewayOwner(...args);
      lock ??= acquireStartingGatewayLock();
      if (publishes) expect(lock.updatePort(4100, 'http://127.0.0.1:4100')).toBe(true);
      discovered = answer.kind;
      return answer;
    });

    const stop = await stopBackgroundHostForRemoval(hostHome.home, 200);

    expect(discovered).toBe('none');
    expect(stop).toMatchObject({ kind: 'not-asked', pid: process.pid });
  },
);

test.skipIf(process.platform === 'win32')(
  'a starting record that other users can read is not trusted as a background process',
  async () => {
    const lock = acquireStartingGatewayLock();
    try {
      chmodSync(lock.lockPath, 0o644);
      expect(await stopBackgroundHostForRemoval(hostHome.home, 200)).toEqual({
        kind: 'not-running',
      });
    } finally {
      lock.release();
    }
  },
);

test('the record a background process left when it ended while starting is reported as not running', async () => {
  const lock = acquireStartingGatewayLock();
  const record = JSON.parse(readFileSync(lock.lockPath, 'utf8'));
  lock.release();
  const ended = spawnSync(process.execPath, ['-e', '']);
  expect(ended.status).toBe(0);
  writeFileSync(lock.lockPath, JSON.stringify({ ...record, pid: ended.pid }), { mode: 0o600 });

  expect(await stopBackgroundHostForRemoval(hostHome.home, 200)).toEqual({ kind: 'not-running' });
});

test.skipIf(process.platform === 'win32')(
  'uninstall closes a connected icon client via ICON_CLOSE_ASK and waits for it to disconnect before exiting without announcing quit to open windows',
  async () => {
    const host = startHostProcess(hostHome, ['--port', '0']);
    hosts.push(host);
    const { control } = await host.confirmed();
    control.close();

    const icon = await connectControlSocket(hostHome.paths.controlSocketPath, {
      client: 'tray',
      version: 'test',
    });
    const reasons: unknown[] = [];
    const asked: string[] = [];
    let iconClosedAt: number | undefined;
    let hostExitedAt: number | undefined;
    const iconClosed = new Promise<void>((resolve) =>
      icon.onClose(() => {
        iconClosedAt ??= performance.now();
        resolve();
      }),
    );
    const exited = host.exited.then((code) => {
      hostExitedAt = performance.now();
      return code;
    });
    icon.answer((kind) => {
      asked.push(kind);
      if (kind === ICON_CLOSE_ASK) {
        setTimeout(() => {
          iconClosedAt ??= performance.now();
          icon.close();
        }, 150);
      }
      return {};
    });
    await icon.request(HOLD_REQUEST, {});
    await icon.subscribe(['menu'], (_topic, event) => {
      if (event.kind === 'stopping') reasons.push(event.reason);
    });

    try {
      expect(await stopBackgroundHostForRemoval(hostHome.home)).toEqual({ kind: 'stopped' });
      expect(await exited).toBe(0);
      await iconClosed;
      expect(reasons).toEqual(['stop']);
      expect(asked).toContain(ICON_CLOSE_ASK);
      expect(iconClosedAt).toBeDefined();
      expect(hostExitedAt).toBeDefined();
      expect(iconClosedAt as number).toBeLessThanOrEqual(hostExitedAt as number);
    } finally {
      icon.close();
    }
  },
  60_000,
);

test.skipIf(process.platform === 'win32')(
  'macOS uninstall without a local helper unregisters Start at login through the running host before stopping it',
  async () => {
    const stateFile = join(hostHome.home, 'host-login-state.txt');
    const tool = join(hostHome.home, 'host-login-tool.mjs');
    writeFileSync(join(hostHome.home, LOCAL_HOST_SANDBOX_MARKER), '');
    writeFileSync(stateFile, 'registered');
    writeFileSync(
      tool,
      [
        "import { readFileSync, writeFileSync } from 'node:fs';",
        'const action = process.argv[2];',
        `const stateFile = ${JSON.stringify(stateFile)};`,
        'if (action === "unregister") writeFileSync(stateFile, "not_registered");',
        'const state = readFileSync(stateFile, "utf8").trim();',
        'process.stdout.write(JSON.stringify({ system: state }) + "\\n");',
      ].join('\n'),
    );
    const host = startHostProcess(
      {
        ...hostHome,
        env: {
          ...hostHome.env,
          [OK_TEST_STATE_ROOT_ENV]: hostHome.home,
          OK_TEST_LOGIN_ITEM_TOOL: tool,
        },
      },
      ['--host-kind', 'app', '--port', '0'],
    );
    hosts.push(host);
    const { control } = await host.confirmed();
    control.close();

    const outcome = await runRemoval(
      buildUninstallPlan({
        home: hostHome.home,
        platform: 'darwin',
        channel: 'cloud',
        env: {},
        host: 'github.com',
        lockDirs: [],
        markers: [],
        selectedBrainRoots: [],
        purgeContent: false,
      }),
      {
        env: {},
        selfChannel: 'cloud',
        clearToken: async () => ({ touched: [] }),
        clearHostSignIn: async () => ({ removed: 0 }),
      },
    );

    expect(outcome.results.find((result) => result.op.kind === 'start-at-login')).toMatchObject({
      status: 'removed',
    });
    expect(readFileSync(stateFile, 'utf8').trim()).toBe('not_registered');
    expect(await host.exited).toBe(0);
  },
  60_000,
);
