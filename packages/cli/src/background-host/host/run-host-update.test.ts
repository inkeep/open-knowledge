import { channel } from 'node:diagnostics_channel';
import { addAbortListener } from 'node:events';
import { chmodSync, readFileSync } from 'node:fs';
import { connect, type Server, Socket } from 'node:net';
import { cloudTokenSocketPath, HOST_EXIT_BUDGET_MS } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { inProcessHost } from '../../brain-checks/brain-checks.test-helper.ts';
import { createHostHome, freePort, type HostHome } from '../testing/host-process.test-helper.ts';
import { type BackgroundHost, runBackgroundHost } from './run-host.ts';

const observedAuth = vi.hoisted(() => ({
  server: null as Server | null,
  closing: null as (() => void) | null,
}));
vi.mock('../auth/host-auth.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../auth/host-auth.ts')>();
  return {
    ...actual,
    startHostCloudAuth: async (...args: Parameters<typeof actual.startHostCloudAuth>) => {
      const created = await actual.startHostCloudAuth(...args);
      observedAuth.server = created.tokenSocket ?? null;
      return {
        ...created,
        close: () => {
          observedAuth.closing?.();
          return created.close();
        },
      };
    },
  };
});

let hostHome: HostHome;
let host: BackgroundHost | string | undefined;

beforeEach(() => {
  hostHome = createHostHome();
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (host && typeof host !== 'string') await host.stop('stop');
  host = undefined;
  hostHome.remove();
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a stop whose discovery record cannot be removed still ends, says the record is still there, and leaves it naming the process',
  async () => {
    host = await runBackgroundHost({
      kind: 'cli',
      trigger: 'cli',
      home: hostHome.home,
      ...inProcessHost(hostHome.home),
      channel: 'cloud',
      port: await freePort(),
      bundlePath: null,
    });
    if (typeof host === 'string') throw new Error(`the host did not start: ${host}`);
    const { discoveryPath, logPath, runDir } = hostHome.paths;
    chmodSync(runDir, 0o500);
    try {
      await host.stop('stop');
      expect(await host.stopped).toBe('stop');
    } finally {
      chmodSync(runDir, 0o700);
    }
    expect(JSON.parse(readFileSync(discoveryPath, 'utf8')).pid).toBe(process.pid);
    expect(readFileSync(logPath, 'utf8')).toContain(
      `host record ${discoveryPath} is still there after release`,
    );
  },
  40_000,
);

test('a client holding a half-sent request does not hold up the host stopping', async ({
  signal,
}) => {
  host = await runBackgroundHost({
    kind: 'cli',
    trigger: 'cli',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'cloud',
    port: 0,
    bundlePath: null,
  });
  if (typeof host === 'string') throw new Error(`the host did not start: ${host}`);
  signal.throwIfAborted();
  const { port } = host;
  const halfRequest = 'POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\n';
  const halfRequestBytes = Buffer.byteLength(halfRequest);
  const received = Promise.withResolvers<Socket>();
  const socket = new Socket();
  const closed = new Promise<void>((resolve) => {
    socket.once('close', () => {
      received.reject(new Error('Gateway socket closed before the half-sent request was read.'));
      resolve();
    });
  });
  socket.on('error', received.reject);
  const abortWait = addAbortListener(signal, () => received.reject(signal.reason));
  const connections = channel('net.server.socket');
  const observeConnection = (event: unknown) => {
    const { socket: peer } = event as { socket: Socket };
    if (peer.localAddress !== '127.0.0.1' || peer.localPort !== port) return;
    const observeBytes = () => {
      if (peer.remotePort !== socket.localPort || peer.bytesRead !== halfRequestBytes) return;
      peer.off('data', observeBytes);
      received.resolve(peer);
    };
    peer.on('data', observeBytes);
  };
  connections.subscribe(observeConnection);
  let outcome: string;
  try {
    socket.once('connect', () => socket.write(halfRequest));
    socket.connect(port, '127.0.0.1');
    const peer = await received.promise;
    expect(peer.destroyed).toBe(false);
    expect(socket.destroyed).toBe(false);
    const stopping = host.stop('stop').then(() => 'stopped');
    const deadline = Promise.withResolvers<string>();
    const timer = setTimeout(() => deadline.resolve('still stopping'), 5_000);
    outcome = await Promise.race([stopping, deadline.promise]).finally(() => clearTimeout(timer));
  } finally {
    abortWait[Symbol.dispose]();
    connections.unsubscribe(observeConnection);
    socket.destroy();
    await closed;
  }
  expect(outcome).toBe('stopped');
}, 40_000);

test('a requested stop is announced to menu subscribers with its reason before the host goes', async () => {
  host = await runBackgroundHost({
    kind: 'cli',
    trigger: 'cli',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'cloud',
    port: await freePort(),
    bundlePath: null,
  });
  if (typeof host === 'string') throw new Error(`the host did not start: ${host}`);
  const { connectControlSocket } = await import('@inkeep/openknowledge-core/server');
  const client = await connectControlSocket(host.paths.controlSocketPath, {
    client: 'cli',
    version: 'test',
  });
  const events: Record<string, unknown>[] = [];
  await client.subscribe(['menu'], (_topic, event) => {
    events.push(event);
  });
  await host.stop('stop');
  await vi.waitFor(() => expect(events).toContainEqual({ kind: 'stopping', reason: 'stop' }), {
    timeout: 5_000,
    interval: 5,
  });
  client.close();
}, 40_000);

test('a drain request is announced to menu subscribers as an update stop', async () => {
  host = await runBackgroundHost({
    kind: 'cli',
    trigger: 'cli',
    home: hostHome.home,
    ...inProcessHost(hostHome.home),
    channel: 'cloud',
    port: await freePort(),
    bundlePath: null,
  });
  if (typeof host === 'string') throw new Error(`the host did not start: ${host}`);
  const { connectControlSocket } = await import('@inkeep/openknowledge-core/server');
  const client = await connectControlSocket(host.paths.controlSocketPath, {
    client: 'cli',
    version: 'test',
  });
  const events: Record<string, unknown>[] = [];
  await client.subscribe(['menu'], (_topic, event) => {
    events.push(event);
  });
  await client.request('drain');
  expect(await host.stopped).toBe('update');
  await vi.waitFor(() => expect(events).toContainEqual({ kind: 'stopping', reason: 'update' }), {
    timeout: 5_000,
    interval: 5,
  });
  client.close();
}, 40_000);

test('a genuinely held token connection reaches the host-exit watchdog at its shared deadline', async () => {
  vi.stubEnv('OK_DESKTOP_E2E_SMOKE', '1');
  vi.stubEnv('OK_CLOUD_TEST_CREDENTIAL_SEED', '[]');
  const priorExitListeners = new Set(process.listeners('exit'));
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const closing = Promise.withResolvers<void>();
  let socket: ReturnType<typeof connect> | undefined;
  let stopping: Promise<void> | undefined;
  try {
    host = await runBackgroundHost({
      kind: 'app',
      trigger: 'app',
      home: hostHome.home,
      ...inProcessHost(hostHome.home),
      channel: 'cloud',
      port: await freePort(),
      bundlePath: null,
      exitProcess: true,
    });
    if (typeof host === 'string') throw new Error(`the host did not start: ${host}`);
    socket = connect(cloudTokenSocketPath(hostHome.home));
    await new Promise<void>((resolve, reject) => {
      socket?.once('connect', resolve);
      socket?.once('error', reject);
    });
    expect(observedAuth.server).not.toBeNull();
    const connections = () =>
      new Promise<number>((resolve, reject) => {
        observedAuth.server?.getConnections((error, count) =>
          error ? reject(error) : resolve(count),
        );
      });
    await vi.waitFor(async () => expect(await connections()).toBe(1));
    observedAuth.closing = closing.resolve;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldClearNativeTimers: true });
    let completed = false;
    stopping = host.stop('stop').then(() => {
      completed = true;
    });
    await closing.promise;
    await vi.advanceTimersByTimeAsync(HOST_EXIT_BUDGET_MS - 1);
    expect(exit).not.toHaveBeenCalled();
    expect(completed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledWith(1);
  } finally {
    vi.useRealTimers();
    socket?.destroy();
    await stopping;
    if (host && typeof host !== 'string') await host.stopped;
    await new Promise<void>((resolve) => setImmediate(resolve));
    host = undefined;
    for (const listener of process.listeners('exit'))
      if (!priorExitListeners.has(listener)) process.off('exit', listener);
    observedAuth.closing = null;
    observedAuth.server = null;
    exit.mockRestore();
    vi.unstubAllEnvs();
  }
}, 30_000);
