import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  connectControlSocket,
  ensurePrivateRunDir,
  GATEWAY_CONFLICT,
  GATEWAY_DISCOVERY_VERSION,
  QUIT_REQUEST,
  takeStartFailure,
  writeStartFailure,
} from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { z } from 'zod';
import { GatewayRefusedError } from '../../brain/connection-errors.ts';
import {
  CLI_ENTRY,
  createHostHome,
  freePort,
  type HostHome,
  type HostProcess,
  holdStopBeforeExit,
  STOP_HOST_AND_SERVERS_HOOK_MS,
  startHostProcess,
  stopHostAndServers,
} from '../testing/host-process.test-helper.ts';
import { createGatewayClient } from './gateway-client.ts';
import { type LaunchedHost, launchBackgroundHost } from './launch.ts';

let hostHome: HostHome;
let hosts: HostProcess[];

beforeEach(() => {
  hostHome = createHostHome();
  hosts = [];
});

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const host of hosts) {
    host.sigkill();
    await host.exited;
  }
  hostHome.remove();
});

function client(launch: () => LaunchedHost | undefined = () => undefined) {
  return createGatewayClient({
    paths: hostHome.paths,
    productName: DESKTOP_PRODUCTS.cloud.productName,
    version: 'test',
    client: 'cli',
    launch,
    waitMs: 20_000,
  });
}

test.skipIf(process.platform === 'win32')(
  'a live host whose control socket an agent sandbox cannot reach is confirmed over HTTP without sending the token first',
  async () => {
    const host = startHostProcess(hostHome);
    hosts.push(host);
    const { discovery, control } = await host.confirmed();
    control.close();
    const socket = hostHome.paths.controlSocketPath;
    renameSync(socket, `${socket}.hidden`);
    try {
      const live = await client().live();
      expect(live?.url).toBe(discovery.url);
      expect(live?.token).toBeTruthy();
    } finally {
      renameSync(`${socket}.hidden`, socket);
    }
  },
  60_000,
);

test.skipIf(process.platform === 'win32')(
  'a live host the agent sandbox refuses to reach is reported blocked at once, without launching another',
  async () => {
    const host = startHostProcess(hostHome);
    hosts.push(host);
    const { control } = await host.confirmed();
    control.close();
    const socket = hostHome.paths.controlSocketPath;
    renameSync(socket, `${socket}.hidden`);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('Proxy response (403) !== 200 when HTTP Tunneling'), {
          code: 'UND_ERR_ABORTED',
        }),
      }),
    );
    let launches = 0;
    try {
      const started = await client(() => {
        launches++;
        return undefined;
      }).start();
      expect(started).toMatchObject({ kind: 'failed', code: 'blocked' });
      expect(launches).toBe(0);
    } finally {
      vi.restoreAllMocks();
      renameSync(`${socket}.hidden`, socket);
    }
  },
  60_000,
);

test.skipIf(process.platform === 'win32')(
  'a host the agent sandbox cannot reach after launching it is reported blocked as soon as it appears, not after the start window',
  async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('Proxy response (403) !== 200 when HTTP Tunneling'), {
          code: 'UND_ERR_ABORTED',
        }),
      }),
    );
    const startedAt = Date.now();
    try {
      const started = await createGatewayClient({
        paths: { ...hostHome.paths, controlSocketPath: '/nonexistent/ok-host.sock' },
        productName: DESKTOP_PRODUCTS.cloud.productName,
        version: 'test',
        client: 'cli',
        launch: () => {
          hosts.push(startHostProcess(hostHome));
          return { failure: () => undefined, logWriteError: () => undefined };
        },
        waitMs: 60_000,
      }).start();
      expect(started).toMatchObject({ kind: 'failed', code: 'blocked' });
      expect(Date.now() - startedAt).toBeLessThan(55_000);
    } finally {
      vi.restoreAllMocks();
    }
  },
  90_000,
);

test.skipIf(process.platform === 'win32')(
  'a host that died without cleaning up is not trusted again, so a squatter on its port gets no token',
  async () => {
    const host = startHostProcess(hostHome, ['--port', '0']);
    hosts.push(host);
    const { discovery, control } = await host.confirmed();
    control.close();
    const gateways = client();
    expect(await gateways.live()).not.toBeNull();

    host.sigkill();
    await host.exited;
    const seen: string[] = [];
    const squatter = createServer((request, response) => {
      seen.push(String(request.headers.authorization));
      response.end('{}');
    });
    squatter.listen(discovery.port, '127.0.0.1');
    await once(squatter, 'listening');
    try {
      expect(await gateways.live()).toBeNull();
      expect(seen).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => squatter.close(() => resolve()));
    }
  },
  60_000,
);

test.skipIf(process.platform === 'win32')(
  'callers that arrive while the host is starting share the one launch and its outcome',
  async () => {
    let launches = 0;
    const { promise: launchEntered, resolve: enterLaunch } = Promise.withResolvers<void>();
    const gateways = client(() => {
      launches++;
      enterLaunch();
      return { failure: () => undefined, logWriteError: () => undefined };
    });
    const initiating = gateways.start();
    await Promise.race([launchEntered, initiating]);
    expect(launches).toBe(1);
    const secondStart = gateways.start();
    const thirdStart = gateways.start();
    hosts.push(startHostProcess(hostHome));
    const [first, second, third] = await Promise.all([initiating, secondStart, thirdStart]);
    expect(launches).toBe(1);
    if (first.kind !== 'live') throw new Error(first.cause);
    if (second.kind !== 'live') throw new Error(second.cause);
    if (third.kind !== 'live') throw new Error(third.cause);
    expect(second.gateway).toEqual(first.gateway);
    expect(third.gateway).toEqual(first.gateway);
    expect([first.launchRequested, second.launchRequested, third.launchRequested]).toEqual([
      true,
      false,
      false,
    ]);
  },
  60_000,
);

test.skipIf(process.platform === 'win32')(
  'a live host writing a newer discovery format is reported, and no second host is launched',
  async () => {
    ensurePrivateRunDir(hostHome.paths);
    writeFileSync(
      hostHome.paths.discoveryPath,
      JSON.stringify({ discoveryVersion: GATEWAY_DISCOVERY_VERSION + 1, pid: process.pid }),
      { mode: 0o600 },
    );
    let launches = 0;
    const started = await client(() => {
      launches++;
      return undefined;
    }).start();
    expect(started).toMatchObject({
      kind: 'failed',
      code: 'too-new',
      cause: expect.stringContaining('newer background process'),
    });
    expect(launches).toBe(0);
  },
);

test.skipIf(process.platform === 'win32')(
  'after a Quit from the icon nothing is left to refuse a call, and the next call starts the process again',
  async () => {
    const host = startHostProcess(hostHome, ['--port', String(await freePort())]);
    hosts.push(host);
    (await host.confirmed()).control.close();
    const icon = await connectControlSocket(hostHome.paths.controlSocketPath, {
      client: 'tray',
      version: 'test',
    });
    try {
      expect(await icon.request(QUIT_REQUEST, { by: 'menu' })).toEqual({ outcome: 'quitting' });
    } finally {
      icon.close();
    }
    expect(await host.exited).toBe(0);
    let launches = 0;
    const gateways = client(() => {
      launches++;
      return launchBackgroundHost({
        cliEntry: CLI_ENTRY,
        trigger: 'cli',
        env: hostHome.env,
        accountHome: hostHome.home,
        updateInstalling: () => false,
      });
    });
    try {
      expect((await gateways.start()).kind).toBe('live');
      expect(launches).toBe(1);
    } finally {
      await stopHostAndServers(hostHome.paths);
    }
  },
  60_000 + STOP_HOST_AND_SERVERS_HOOK_MS,
);

test('a launch refused before anything started is reported as is, without pointing at a host log', async () => {
  const refusal = 'OpenKnowledge Cloud was not started here.';
  expect(await client(() => ({ refused: refusal })).start()).toEqual({
    kind: 'failed',
    code: 'refused',
    cause: refusal,
  });
});

test('a launch that exits early is reported with its cause and its log', async () => {
  const failure = "OpenKnowledge Cloud couldn't start (exit 1).";
  expect(
    await client(() => ({ failure: () => failure, logWriteError: () => undefined })).start(),
  ).toEqual({
    kind: 'failed',
    code: 'not-started',
    cause: `${failure} Details: ${hostHome.paths.logPath}`,
  });
});

test('callers waiting for the same launch receive its failure and details', async () => {
  let launches = 0;
  const gateways = client(() => {
    launches++;
    return { failure: () => 'The host exited.', logWriteError: () => undefined };
  });

  const [first, second] = await Promise.all([gateways.start(), gateways.start()]);
  expect(launches).toBe(1);
  expect(first).toEqual({
    kind: 'failed',
    code: 'not-started',
    cause: `The host exited. Details: ${hostHome.paths.logPath}`,
  });
  expect(second).toEqual(first);
});

test('a launch that never becomes ready is reported with the wait and its log', async () => {
  const gateways = createGatewayClient({
    paths: hostHome.paths,
    productName: DESKTOP_PRODUCTS.cloud.productName,
    version: 'test',
    client: 'cli',
    launch: () => ({ failure: () => undefined, logWriteError: () => undefined }),
    waitMs: 300,
  });
  const started = await gateways.start();
  expect(started).toMatchObject({ kind: 'failed', code: 'not-started' });
  expect(started.kind === 'failed' && started.cause).toMatch(
    `didn't start within 0 seconds. Details: ${hostHome.paths.logPath}`,
  );
});

test('a launch whose own reads take longer than the start wait still gives the process the whole wait to come up', async () => {
  const waitMs = 5_000;
  const port = await freePort();
  const gateways = createGatewayClient({
    paths: hostHome.paths,
    productName: DESKTOP_PRODUCTS.cloud.productName,
    version: 'test',
    client: 'cli',
    launch: () => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
      hosts.push(startHostProcess(hostHome, ['--port', String(port)]));
      return { failure: () => undefined, logWriteError: () => undefined };
    },
    waitMs,
  });
  expect(await gateways.start()).toMatchObject({ kind: 'live' });
}, 60_000);

function installedApp(root: string) {
  const contents = join(root, 'OpenKnowledge Cloud.app', 'Contents');
  const resources = join(contents, 'Resources');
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
  return {
    cliEntry: join(dist, 'cli.mjs'),
    serverBundle: join(contents, 'Frameworks', 'OpenKnowledge Cloud Server.app'),
  };
}

function launchFromInstalledApp(app: { readonly cliEntry: string }, launcher: string) {
  return launchBackgroundHost({
    cliEntry: app.cliEntry,
    trigger: 'pipe',
    env: { ...hostHome.env, OPENKNOWLEDGE_CHANNEL: 'cloud' },
    accountHome: hostHome.home,
    platform: 'darwin',
    uid: 501,
    desktopSession: () => true,
    updateInstalling: () => false,
    launcher,
    log: () => undefined,
  });
}

function startFromInstalledApp(app: { readonly cliEntry: string }, launcher: string) {
  return client(() => launchFromInstalledApp(app, launcher)).start();
}

function appLauncherStandIn() {
  const dir = join(hostHome.home, 'launcher');
  mkdirSync(dir);
  const asked = join(dir, 'asked.json');
  const launcher = join(dir, 'open');
  writeFileSync(
    launcher,
    `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(asked)}, JSON.stringify(process.argv.slice(2)));\n`,
    { mode: 0o755 },
  );
  return {
    launcher,
    async startWhatItWasAskedFor() {
      const args = await vi.waitFor(() =>
        z.array(z.string()).parse(JSON.parse(readFileSync(asked, 'utf8'))),
      );
      const hostArgs = args.slice(args.indexOf('--host-kind'));
      const host = startHostProcess(hostHome, hostArgs);
      hosts.push(host);
      return { host, startId: z.uuid().parse(hostArgs[hostArgs.indexOf('--start-id') + 1]) };
    },
  };
}

function startupPhases(): string[] {
  return readFileSync(hostHome.paths.logPath, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .flatMap((line) => {
      const parsed = z
        .object({ source: z.literal('host'), phase: z.string() })
        .safeParse(JSON.parse(line));
      return parsed.success ? [parsed.data.phase] : [];
    });
}

test.skipIf(process.platform === 'win32')(
  "a start whose app launcher fails is answered at once with the launcher's own words",
  async () => {
    const app = installedApp(hostHome.home);
    const bin = join(hostHome.home, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'open'),
      '#!/bin/sh\necho "The application $4 cannot be opened for an unexpected reason" >&2\nexit 1\n',
      { mode: 0o755 },
    );
    expect(await startFromInstalledApp(app, join(bin, 'open'))).toEqual({
      kind: 'failed',
      code: 'not-started',
      cause: `OpenKnowledge Cloud couldn't start (exit 1): The application ${app.serverBundle} cannot be opened for an unexpected reason. Details: ${hostHome.paths.logPath}`,
    });
  },
  60_000,
);

test.skipIf(process.platform === 'win32')(
  "a start whose app launcher cannot be run is answered with the system's own error",
  async () => {
    const app = installedApp(hostHome.home);
    const missing = join(hostHome.home, 'empty-bin', 'open');
    const started = await startFromInstalledApp(app, missing);
    expect(started).toMatchObject({ kind: 'failed', code: 'not-started' });
    expect(started.kind === 'failed' && started.cause).toContain(`spawn ${missing} ENOENT`);
  },
  60_000,
);

test.skipIf(process.platform === 'win32')(
  "a start whose process fails before it serves is answered with that process's own error as soon as it has failed",
  async () => {
    const app = installedApp(hostHome.home);
    ensurePrivateRunDir(hostHome.paths);
    mkdirSync(join(hostHome.paths.tokenPath, 'in-the-way'), { recursive: true });
    const stand = appLauncherStandIn();
    const answer = startFromInstalledApp(app, stand.launcher);
    const { host, startId } = await stand.startWhatItWasAskedFor();
    expect(await host.exited).not.toBe(0);
    const started = await answer;
    expect(started).toMatchObject({ kind: 'failed', code: 'not-started' });
    const cause = started.kind === 'failed' ? started.cause : '';
    const said = "OpenKnowledge Cloud couldn't start: ";
    const details = ` Details: ${hostHome.paths.logPath}`;
    expect(cause.slice(0, said.length)).toBe(said);
    expect(cause).toContain(`'${hostHome.paths.tokenPath}'`);
    expect(cause.slice(-details.length)).toBe(details);
    expect(takeStartFailure(hostHome.paths, startId)).toBeNull();
  },
  60_000,
);

test.skipIf(process.platform === 'win32')(
  'a start that loses the owner lock to another start records nothing, and its starter is answered by the start that won',
  async () => {
    const winner = startHostProcess(hostHome);
    hosts.push(winner);
    const { discovery, control } = await winner.confirmed();
    control.close();
    try {
      const stand = appLauncherStandIn();
      const launched = launchFromInstalledApp(installedApp(hostHome.home), stand.launcher);
      const { host: loser, startId } = await stand.startWhatItWasAskedFor();
      expect(await loser.exited).toBe(0);
      expect(startupPhases()).toContain('host-process-lock-already-running');
      expect(launched.refused === undefined && launched.failure()).toBeUndefined();
      expect(takeStartFailure(hostHome.paths, startId)).toBeNull();
      expect(await client(() => launched).start()).toMatchObject({
        kind: 'live',
        gateway: { url: discovery.url },
      });
    } finally {
      await stopHostAndServers(hostHome.paths);
    }
  },
  60_000 + STOP_HOST_AND_SERVERS_HOOK_MS,
);

test.skipIf(process.platform === 'win32')(
  "a starter is not answered by another start's failure, and leaves that start's record where it is",
  async () => {
    const other = randomUUID();
    writeStartFailure(hostHome.paths, other, 'another start failed');
    const stand = appLauncherStandIn();
    try {
      const answer = startFromInstalledApp(installedApp(hostHome.home), stand.launcher);
      await stand.startWhatItWasAskedFor();
      expect(await answer).toMatchObject({ kind: 'live' });
      expect(takeStartFailure(hostHome.paths, other)).toBe('another start failed');
    } finally {
      await stopHostAndServers(hostHome.paths);
    }
  },
  60_000 + STOP_HOST_AND_SERVERS_HOOK_MS,
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a start whose state folder cannot be written answers with the system error and no log, and the next start once it can be written is answered',
  async () => {
    const gateways = client(() =>
      launchBackgroundHost({
        cliEntry: CLI_ENTRY,
        trigger: 'cli',
        env: hostHome.env,
        accountHome: hostHome.home,
        updateInstalling: () => false,
      }),
    );
    try {
      chmodSync(hostHome.paths.stateRoot, 0o500);
      let refused: Awaited<ReturnType<typeof gateways.start>>;
      try {
        refused = await gateways.start();
      } finally {
        chmodSync(hostHome.paths.stateRoot, 0o700);
      }
      expect(refused).toMatchObject({ kind: 'failed', code: 'not-started' });
      const cause = refused.kind === 'failed' ? refused.cause : '';
      expect(cause).toContain(
        `EACCES: permission denied, mkdir '${dirname(hostHome.paths.logPath)}'`,
      );
      expect(cause).not.toContain(hostHome.paths.logPath);
      expect((await gateways.start()).kind).toBe('live');
    } finally {
      await stopHostAndServers(hostHome.paths);
    }
  },
  60_000 + STOP_HOST_AND_SERVERS_HOOK_MS,
);

test('a start asked for while the background process is stopping launches nothing until that process has exited, then launches one', async () => {
  const host = startHostProcess(hostHome, ['--port', String(await freePort())]);
  hosts.push(host);
  const pid = host.child.pid;
  const held = await holdStopBeforeExit(hostHome, host);
  const nextPort = await freePort();
  let launches = 0;
  const gateways = client(() => {
    launches++;
    hosts.push(startHostProcess(hostHome, ['--port', String(nextPort)]));
    return { failure: () => undefined, logWriteError: () => undefined };
  });
  const probes = vi.spyOn(process, 'kill');
  const started = gateways.start();
  try {
    await vi.waitFor(
      () =>
        expect(
          probes.mock.calls.filter(([probed, signal]) => probed === pid && signal === 0).length,
        ).toBeGreaterThan(0),
      { timeout: 30_000 },
    );
  } finally {
    probes.mockRestore();
  }
  await held.assertSecondPart();
  expect(launches).toBe(0);
  await held.release();
  expect(await host.exited).toBe(0);
  expect((await started).kind).toBe('live');
  expect(launches).toBe(1);
}, 60_000);

test('a start cancelled while it waits for a stopping background process launches nothing once that process has exited', async () => {
  const host = startHostProcess(hostHome, ['--port', String(await freePort())]);
  hosts.push(host);
  const pid = host.child.pid;
  const held = await holdStopBeforeExit(hostHome, host);
  let launches = 0;
  const gateways = createGatewayClient({
    paths: hostHome.paths,
    productName: DESKTOP_PRODUCTS.cloud.productName,
    version: 'test',
    client: 'cli',
    launch: () => {
      launches++;
      return { refused: 'the launch was reached' } as LaunchedHost;
    },
    endingWaitMs: 30_000,
    waitMs: 30_000,
  });
  const cancel = new AbortController();
  const probes = vi.spyOn(process, 'kill');
  const started = gateways.start(cancel.signal);
  try {
    await vi.waitFor(
      () =>
        expect(
          probes.mock.calls.filter(([probed, signal]) => probed === pid && signal === 0).length,
        ).toBeGreaterThanOrEqual(2),
      { timeout: 30_000 },
    );
  } finally {
    probes.mockRestore();
  }
  await held.assertSecondPart();
  cancel.abort('caller cancelled');
  await held.release();
  expect(await host.exited).toBe(0);
  expect(await started).toEqual({
    kind: 'failed',
    code: 'not-started',
    cause: 'caller cancelled',
  });
  expect(launches).toBe(0);
}, 60_000);

test('a start that finds the process still ending waits for it on a limit of its own, answers that it is still ending when that runs out and launches nothing, and a start after it has exited launches one', async () => {
  const host = startHostProcess(hostHome, ['--port', String(await freePort())]);
  hosts.push(host);
  const held = await holdStopBeforeExit(hostHome, host);
  let launches = 0;
  const gateways = createGatewayClient({
    paths: hostHome.paths,
    productName: DESKTOP_PRODUCTS.cloud.productName,
    version: 'test',
    client: 'cli',
    launch: () => {
      launches++;
      return { failure: () => undefined, logWriteError: () => undefined };
    },
    endingWaitMs: 300,
    waitMs: 1_000,
  });
  const first = await gateways.start();
  expect(first).toEqual({
    kind: 'failed',
    code: 'still-ending',
    cause: `${DESKTOP_PRODUCTS.cloud.productName} was still ending after 0 seconds, so the call was not sent to it. Try again in a moment.`,
  });
  await held.assertSecondPart();
  expect(launches).toBe(0);
  await held.release();
  expect(await host.exited).toBe(0);
  await gateways.start();
  expect(launches).toBe(1);
}, 60_000);

function ossClient(launch: () => LaunchedHost | undefined, waitMs: number) {
  return createGatewayClient({
    paths: hostHome.paths,
    productName: DESKTOP_PRODUCTS.cloud.productName,
    version: 'test',
    client: 'cli',
    expectation: { slot: 'oss', buildId: 'a'.repeat(64) },
    launch,
    waitMs,
  });
}

function writeUnreadableDiscovery() {
  mkdirSync(dirname(hostHome.paths.discoveryPath), { recursive: true, mode: 0o700 });
  writeFileSync(hostHome.paths.discoveryPath, '', { mode: 0o600 });
}

test('an OSS start waits out a discovery record that is still being written instead of refusing it as a conflict', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  onTestFinished(() => vi.useRealTimers());
  writeUnreadableDiscovery();
  const launch = vi.fn((): LaunchedHost => ({ refused: 'the launch was reached' }) as LaunchedHost);
  const started = ossClient(launch, 6_000).start();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(launch).not.toHaveBeenCalled();
  rmSync(hostHome.paths.discoveryPath);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await started).toEqual({
    kind: 'failed',
    code: 'refused',
    cause: 'the launch was reached',
  });
  expect(launch).toHaveBeenCalledOnce();
});

test('an OSS start whose discovery record stays unreadable past its wait is refused with the conflict message and launches nothing', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  onTestFinished(() => vi.useRealTimers());
  writeUnreadableDiscovery();
  const launch = vi.fn((): LaunchedHost | undefined => undefined);
  const started = ossClient(launch, 2_000).start();
  await vi.advanceTimersByTimeAsync(2_500);
  expect(await started).toEqual({
    kind: 'failed',
    code: 'refused',
    cause: expect.stringContaining(GATEWAY_CONFLICT),
  });
  expect(await started).toEqual(
    expect.objectContaining({ cause: expect.stringContaining(hostHome.paths.discoveryPath) }),
  );
  expect(launch).not.toHaveBeenCalled();
});

test('an OSS live check whose discovery record stays unreadable past its wait refuses with the same discovery cause a start gives', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  onTestFinished(() => vi.useRealTimers());
  writeUnreadableDiscovery();
  const launch = vi.fn((): LaunchedHost | undefined => undefined);
  const gateways = ossClient(launch, 2_000);
  const observed = gateways.live().catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(2_500);
  const refused = await observed;
  expect(refused).toBeInstanceOf(GatewayRefusedError);
  const started = gateways.start();
  await vi.advanceTimersByTimeAsync(2_500);
  expect((refused as GatewayRefusedError).refusal).toEqual(await started);
  expect((refused as GatewayRefusedError).refusal.cause).toContain(hostHome.paths.discoveryPath);
  expect(launch).not.toHaveBeenCalled();
});

test('an OSS live check waits out a discovery record that is still being written instead of throwing it as a conflict', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  onTestFinished(() => vi.useRealTimers());
  writeUnreadableDiscovery();
  const launch = vi.fn((): LaunchedHost | undefined => undefined);
  const observed = ossClient(launch, 6_000).live();
  const settled = vi.fn();
  observed.then(settled, settled);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(settled).not.toHaveBeenCalled();
  rmSync(hostHome.paths.discoveryPath);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await observed).toBeNull();
  expect(launch).not.toHaveBeenCalled();
});

test('an OSS start cancelled while it waits out an unreadable discovery record launches nothing', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
  onTestFinished(() => vi.useRealTimers());
  writeUnreadableDiscovery();
  const launch = vi.fn((): LaunchedHost | undefined => undefined);
  const cancel = new AbortController();
  const started = ossClient(launch, 6_000).start(cancel.signal);
  const settled = vi.fn();
  started.then(settled, settled);
  await vi.advanceTimersByTimeAsync(1_000);
  cancel.abort();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(settled).toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
  expect(await started).toEqual(expect.objectContaining({ kind: 'failed' }));
});

test('an in-flight OSS inspection started before the client pinned refuses a host on another service', async () => {
  const buildId = 'a'.repeat(64);
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { createConnection, createServer: createNetServer } = await import('node:net');
  const { backgroundHostPaths, ensureGatewayToken, serveControlSocket } = await import(
    '@inkeep/openknowledge-core/server'
  );
  const shortHome = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'okgc-'));
  onTestFinished(() => rmSync(shortHome, { recursive: true, force: true }));
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.oss, shortHome);
  ensurePrivateRunDir(paths);
  ensureGatewayToken(paths);
  const firstReached = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const sock = (name: string) =>
    process.platform === 'win32'
      ? `\\\\.\\pipe\\ok-gc-${name}-${randomUUID()}`
      : join(paths.runDir, `${name}.sock`);
  const deviceReal = sock('dr');
  const cloudReal = sock('cr');
  let deviceHelloSent = false;
  const serveSocket = async (
    controlSocketPath: string,
    service: { kind: 'device' } | { kind: 'configured'; server: string },
  ) => {
    const control = await serveControlSocket(
      { ...paths, controlSocketPath },
      {
        hello: () => {
          if (service.kind === 'device') deviceHelloSent = true;
          return {
            host: 'app',
            version: 'test',
            pid: process.pid,
            port: 24821,
            slot: 'oss',
            instance: 'current',
            service,
            buildId,
          };
        },
        handlers: {},
      },
    );
    onTestFinished(async () => {
      if (control.server.listening) await control.close();
    });
  };
  await serveSocket(deviceReal, { kind: 'device' });
  await serveSocket(cloudReal, { kind: 'configured', server: 'https://cloud.example' });
  let count = 0;
  const proxySockets = new Set<import('node:net').Socket>();
  const proxy = createNetServer((incoming) => {
    count += 1;
    proxySockets.add(incoming);
    if (count === 1) {
      incoming.pause();
      firstReached.resolve();
      void releaseFirst.promise.then(() => {
        const upstream = createConnection(deviceReal);
        proxySockets.add(upstream);
        incoming.pipe(upstream);
        upstream.pipe(incoming);
        incoming.resume();
      });
      return;
    }
    const upstream = createConnection(cloudReal);
    proxySockets.add(upstream);
    incoming.pipe(upstream);
    upstream.pipe(incoming);
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen({ path: paths.controlSocketPath }, () => {
      proxy.off('error', reject);
      resolve();
    });
  });
  if (process.platform !== 'win32') chmodSync(paths.controlSocketPath, 0o600);
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        for (const s of proxySockets) s.destroy();
        proxy.close(() => resolve());
      }),
  );
  writeFileSync(
    paths.discoveryPath,
    JSON.stringify({
      discoveryVersion: GATEWAY_DISCOVERY_VERSION,
      pid: process.pid,
      port: 24821,
      url: 'http://127.0.0.1:24821',
      startedAt: new Date().toISOString(),
      host: 'app',
      tokenPath: paths.tokenPath,
      controlSocket: paths.controlSocketPath,
    }),
    { mode: 0o600 },
  );
  const gateways = createGatewayClient({
    paths,
    productName: DESKTOP_PRODUCTS.oss.productName,
    version: 'test',
    client: 'cli',
    expectation: { slot: 'oss', buildId },
    launch: () => undefined,
    waitMs: 2_000,
  });
  const inflight = gateways.start();
  await firstReached.promise;
  const pinned = await gateways.start();
  expect(pinned).toMatchObject({
    kind: 'live',
    gateway: { owner: { service: { kind: 'configured', server: 'https://cloud.example' } } },
  });
  releaseFirst.resolve();
  expect(await inflight).toEqual({
    kind: 'failed',
    code: 'refused',
    cause: GATEWAY_CONFLICT,
  });
  expect(deviceHelloSent).toBe(true);
  expect(count).toBe(2);
});
