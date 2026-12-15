import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs, { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  backgroundHostPaths,
  type ControlServer,
  ensurePrivateRunDir,
  GATEWAY_DISCOVERY_VERSION,
  HOST_STOP_WAIT_MS,
  isProcessAlive,
  LAUNCH_REQUEST_MAX_AGE_MS,
  QUIT_REQUEST,
  serveControlSocket,
  writeLaunchRequest,
} from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  backgroundAppProfile,
  backgroundAppServing,
  backgroundHostPortFallbacks,
  endBackgroundAppIfOutlived,
  endProcessByPid,
  hostLaunchPending,
  quitHostIfStartedBy,
  type RecordedProcess,
  recordProcess,
  stopBackgroundHostForHome,
  stopBackgroundHosts,
  stopBackgroundHostsBeforeRemoving,
} from './background-host-cleanup';

let home: string;
let server: ControlServer | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'ok-smoke-host-cleanup-'));
});

const spawned: ChildProcess[] = [];
const standInHosts: number[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await server?.close();
  server = undefined;
  rmSync(home, { recursive: true, force: true });
  for (const child of spawned.splice(0)) child.kill('SIGKILL');
  for (const host of standInHosts.splice(0)) {
    await expect
      .poll(() => isProcessAlive(host), {
        message: `the stand-in host ${host} outlived the tray that started it`,
      })
      .toBe(false);
  }
});

async function startHost(
  stop: (params: Record<string, unknown>, kind: string) => unknown,
  port = 24819,
) {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  ensurePrivateRunDir(paths);
  server = await serveControlSocket(paths, {
    hello: () => ({ pid: process.pid, port: 24819, version: 'test', host: 'app' }),
    handlers: {
      stop: (params) => stop(params, 'stop'),
      [QUIT_REQUEST]: (params) => stop(params, QUIT_REQUEST),
    },
  });
  writeFileSync(
    paths.discoveryPath,
    JSON.stringify({
      discoveryVersion: GATEWAY_DISCOVERY_VERSION,
      pid: process.pid,
      port,
      url: `http://127.0.0.1:${port}`,
      startedAt: new Date().toISOString(),
      host: 'app',
      tokenPath: paths.tokenPath,
      controlSocket: paths.controlSocketPath,
    }),
    { mode: 0o600 },
  );
  return paths;
}

test('stops the isolated host and waits for its discovery lock to be released', async () => {
  const stopping = Promise.withResolvers<void>();
  const paths = await startHost(() => {
    stopping.resolve();
    return null;
  });
  const lockObserved = Promise.withResolvers<void>();
  const originalRead = fs.readFileSync;
  let controlClosed = false;
  const lockReads = vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: unknown[]) => {
    if (controlClosed && args[0] === paths.discoveryPath) lockObserved.resolve();
    return (originalRead as (...forwarded: unknown[]) => unknown)(...args);
  }) as typeof fs.readFileSync);
  syncBuiltinESMExports();
  let settled = false;
  const cleanup = stopBackgroundHostForHome(home, 5_000).then(
    () => {
      settled = true;
      return { kind: 'completed' } as const;
    },
    (error: unknown) => {
      settled = true;
      return { kind: 'failed', error } as const;
    },
  );
  try {
    await stopping.promise;
    await server?.close();
    controlClosed = true;
    const observation = await Promise.race([
      lockObserved.promise.then(() => 'lock-observed' as const),
      cleanup,
    ]);
    expect(observation).toBe('lock-observed');
    expect(settled).toBe(false);
    rmSync(paths.discoveryPath);
    expect(await cleanup).toEqual({ kind: 'completed' });
  } finally {
    rmSync(paths.discoveryPath, { force: true });
    await cleanup;
    lockReads.mockRestore();
    syncBuiltinESMExports();
  }
});

test.skipIf(process.platform !== 'win32').for([
  {
    name: 'cleans up while Windows is deleting the stopped host discovery record',
    releaseOwnership: true,
  },
  {
    name: 'fails cleanup when the Windows discovery record is unreadable and the host still owns it',
    releaseOwnership: false,
  },
])('$name', async ({ releaseOwnership }, { onTestFinished }) => {
  const { FileLock } = await import('@inkeep/openknowledge-native-config');
  const windowsDeleteOnClose = 0x0040;
  let reader: number | undefined;
  const paths = await startHost(() => {
    reader = fs.openSync(paths.discoveryPath, 'r');
    fs.closeSync(fs.openSync(paths.discoveryPath, fs.constants.O_RDONLY | windowsDeleteOnClose));
    if (releaseOwnership) ownerLease.release();
    void server?.close();
    return { outcome: 'quitting' };
  });
  writeFileSync(paths.ownerLockPath, '');
  const ownerLease = new FileLock(paths.ownerLockPath);
  const now = Date.now;
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => {
    return !releaseOwnership && reader !== undefined ? now() + HOST_STOP_WAIT_MS : now();
  });
  const readFile = fs.readFileSync;
  let discoveryOpenError: unknown;
  const discoveryReads = releaseOwnership
    ? vi.spyOn(fs, 'readFileSync').mockImplementation((path, options) => {
        if (reader === undefined || path !== paths.discoveryPath) return readFile(path, options);
        try {
          return readFile(path, options);
        } catch (error) {
          discoveryOpenError = error;
          throw error;
        } finally {
          fs.closeSync(reader);
          reader = undefined;
        }
      })
    : undefined;
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clock.mockRestore();
    if (discoveryReads !== undefined) {
      discoveryReads.mockRestore();
      syncBuiltinESMExports();
    }
    if (reader !== undefined) {
      fs.closeSync(reader);
      reader = undefined;
    }
    ownerLease.release();
  };
  onTestFinished(dispose);

  try {
    if (discoveryReads !== undefined) syncBuiltinESMExports();
    const errors = await stopBackgroundHosts([home], 'quit');
    if (releaseOwnership) {
      expect(discoveryOpenError).toMatchObject({
        code: 'EPERM',
        syscall: 'open',
        path: paths.discoveryPath,
      });
      expect(errors).toEqual([]);
    } else {
      expect(() => fs.readFileSync(paths.discoveryPath, 'utf8')).toThrow(
        expect.objectContaining({ code: 'EPERM', syscall: 'open' }),
      );
      expect(() => new FileLock(paths.ownerLockPath).release()).toThrow('FILE_LOCKED');
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatchObject({
        message: expect.stringContaining('did not release'),
        cause: expect.objectContaining({
          code: 'EPERM',
          syscall: 'open',
          path: paths.discoveryPath,
        }),
      });
    }
  } finally {
    dispose();
  }
  expect(() => fs.readFileSync(paths.discoveryPath, 'utf8')).toThrow(
    expect.objectContaining({ code: 'ENOENT', syscall: 'open' }),
  );
});

test('fails when the recorded host and control socket disagree', async () => {
  await startHost(() => null, 24820);
  await expect(stopBackgroundHostForHome(home)).rejects.toThrow('different-owner');
});

test('fails when a host acknowledges shutdown but keeps its connection open', async () => {
  await startHost(() => null);
  await expect(stopBackgroundHostForHome(home, 100)).rejects.toThrow('did not close');
});

test('fails when the control connection closes but the host retains its discovery lock', async () => {
  await startHost(() => {
    void server?.close();
    return null;
  });
  await expect(stopBackgroundHostForHome(home, 100)).rejects.toThrow('did not release');
});

test('fails when the host disconnects without accepting the stop and keeps its discovery lock', async () => {
  await startHost(() => {
    void server?.close();
    return new Promise(() => {});
  });
  await expect(stopBackgroundHostForHome(home, 100)).rejects.toThrow('did not release');
});

test.for([
  {
    name: 'waits for exit when the host closes control during inspection',
    outcome: 'exit',
  },
  {
    name: 'fails at the stop deadline when control closes but the host stays alive',
    outcome: 'hello-deadline',
  },
  {
    name: 'recognizes the draining host when the control listener closes before connect',
    outcome: 'listener-deadline',
  },
  {
    name: 'fails at the stop deadline when discovery is released before connect',
    outcome: 'released-discovery-deadline',
  },
] as const)('$name', ({ outcome }, { onTestFinished, signal, task }) => {
  const testHome = mkdtempSync(join(tmpdir(), 'ok-smoke-control-close-'));
  const phaseTimeoutMs = task.timeout === 0 ? HOST_STOP_WAIT_MS : Math.floor(task.timeout / 3);
  const exercise = checkControlClosure(testHome, outcome, phaseTimeoutMs, signal);
  onTestFinished(async () => {
    await Promise.allSettled([exercise]);
    rmSync(testHome, { recursive: true, force: true });
  });
  return exercise;
});

async function checkControlClosure(
  home: string,
  outcome: 'exit' | 'hello-deadline' | 'listener-deadline' | 'released-discovery-deadline',
  phaseTimeoutMs: number,
  signal: AbortSignal,
) {
  const child = spawn(
    process.execPath,
    ['-e', "process.stdin.resume(); process.stdout.write('1');"],
    { env: {}, stdio: ['pipe', 'pipe', 'ignore'] },
  );
  const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
    child.once('close', (code, exitSignal) => resolve([code, exitSignal]));
  });
  const startup = new AbortController();
  const startupSignal = AbortSignal.any([
    signal,
    startup.signal,
    AbortSignal.timeout(phaseTimeoutMs),
  ]);
  let control: ControlServer | undefined;
  let closing: Promise<void> | undefined;
  let cleanup: Promise<{ exited: boolean } | { error: unknown }> | undefined;
  let restoreSpies: (() => void) | undefined;
  try {
    await once(child, 'spawn', { signal: startupSignal });
    const [ready] = await Promise.race([
      once(child.stdout, 'data', { signal: startupSignal }),
      exited.then(([code, exitSignal]) => {
        throw new Error(`The test host closed before readiness (${code}, ${exitSignal})`);
      }),
    ]).finally(() => startup.abort());
    expect(String(ready)).toBe('1');
    const pid = child.pid;
    if (pid === undefined) throw new Error('The test host has no PID');
    signal.throwIfAborted();

    const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
    ensurePrivateRunDir(paths);
    const discovery = {
      discoveryVersion: GATEWAY_DISCOVERY_VERSION,
      pid,
      port: 24819,
      url: 'http://127.0.0.1:24819',
      startedAt: new Date().toISOString(),
      host: 'app',
      tokenPath: paths.tokenPath,
      controlSocket: paths.controlSocketPath,
    };
    let fixtureError: Error | undefined;
    let greeted = false;
    let listenerClosedDuringRead = false;
    const releasesDiscovery = outcome === 'released-discovery-deadline';
    const closesBeforeConnect = outcome === 'listener-deadline' || releasesDiscovery;
    const liveness = vi.spyOn(process, 'kill');
    restoreSpies = () => liveness.mockRestore();
    const closeControl = (listener: ControlServer) => {
      try {
        if (outcome !== 'hello-deadline') {
          writeFileSync(paths.discoveryPath, JSON.stringify({ ...discovery, draining: true }));
        }
      } catch (error) {
        fixtureError = new Error('Could not publish the test host as draining', { cause: error });
      }
      liveness.mockClear();
      closing = listener.close();
    };
    const listener = await serveControlSocket(paths, {
      hello: () => {
        greeted = true;
        if (!closesBeforeConnect) closeControl(listener);
        return { pid, port: discovery.port, version: 'test', host: 'app' };
      },
      handlers: {},
    });
    control = listener;
    signal.throwIfAborted();
    writeFileSync(paths.discoveryPath, JSON.stringify(discovery), { mode: 0o600 });

    if (closesBeforeConnect) {
      const readFile = fs.readFileSync;
      const discoveryReads = vi.spyOn(fs, 'readFileSync').mockImplementation((path, options) => {
        const snapshot = readFile(path, options);
        if (path === paths.discoveryPath && closing === undefined) {
          closeControl(listener);
          if (releasesDiscovery) {
            try {
              rmSync(paths.discoveryPath);
            } catch (error) {
              fixtureError ??= new Error('Could not release the test host discovery record', {
                cause: error,
              });
            }
          }
          listenerClosedDuringRead =
            !listener.server.listening &&
            (process.platform === 'win32' || !fs.existsSync(paths.controlSocketPath));
        }
        return snapshot;
      });
      restoreSpies = () => {
        discoveryReads.mockRestore();
        syncBuiltinESMExports();
        liveness.mockRestore();
      };
      syncBuiltinESMExports();
    }

    let settled = false;
    cleanup = stopBackgroundHostForHome(home, outcome === 'exit' ? phaseTimeoutMs : 0).then(
      () => {
        settled = true;
        return { exited: !isProcessAlive(pid) };
      },
      (error: unknown) => {
        settled = true;
        return { error };
      },
    );
    if (outcome === 'exit') {
      const probing = vi.waitFor(
        () => {
          if (settled || signal.aborted || fixtureError !== undefined) return;
          expect(closing).toBeDefined();
          expect(liveness).toHaveBeenCalledWith(pid, 0);
        },
        { timeout: phaseTimeoutMs, message: 'Waiting for a liveness probe after control closed' },
      );
      const observed = await Promise.race([probing.then(() => 'probe' as const), cleanup]);
      await Promise.allSettled([probing]);
      if (fixtureError !== undefined) throw fixtureError;
      signal.throwIfAborted();
      if (observed !== 'probe' && 'error' in observed) throw observed.error;
      expect(observed).toBe('probe');
      child.stdin.end();
      await expect(exited).resolves.toEqual([0, null]);
      await expect(cleanup).resolves.toEqual({ exited: true });
      return;
    }

    const result = await cleanup;
    if (fixtureError !== undefined) throw fixtureError;
    expect(closing).toBeDefined();
    await closing;
    if (closesBeforeConnect) {
      expect(listenerClosedDuringRead).toBe(true);
      expect(greeted).toBe(false);
    }
    if (releasesDiscovery) {
      expect(() => fs.lstatSync(paths.discoveryPath)).toThrow(
        expect.objectContaining({ code: 'ENOENT' }),
      );
    }
    if (outcome === 'hello-deadline') {
      expect(fs.readFileSync(paths.discoveryPath, 'utf8')).toBe(JSON.stringify(discovery));
    }
    expect(isProcessAlive(pid)).toBe(true);
    expect(result).toEqual({
      error: expect.objectContaining({
        message: expect.stringContaining(
          `Background host ${pid} in ${home} did not finish stopping`,
        ),
      }),
    });
    if (outcome === 'hello-deadline') {
      expect(result).toEqual({
        error: expect.objectContaining({
          message: expect.stringContaining('Control socket closed.'),
        }),
      });
    }
  } finally {
    child.stdin?.destroy();
    try {
      const socketClosed = closing ?? control?.close();
      await Promise.allSettled([socketClosed, exited, cleanup]);
      await socketClosed;
    } finally {
      restoreSpies?.();
    }
  }
}

test('waits for a host that is stopping to exit, then accepts the home', async () => {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  ensurePrivateRunDir(paths);
  const stopping = spawn(
    process.execPath,
    ['-e', "process.stdout.write('ready'); setInterval(() => {}, 1000)"],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  spawned.push(stopping);
  const exited = new Promise((resolve) => stopping.once('exit', resolve));
  await new Promise((resolve) => stopping.stdout?.once('data', resolve));
  writeFileSync(
    paths.discoveryPath,
    JSON.stringify({
      discoveryVersion: GATEWAY_DISCOVERY_VERSION,
      pid: stopping.pid,
      port: 24819,
      url: 'http://127.0.0.1:24819',
      startedAt: new Date().toISOString(),
      host: 'app',
      tokenPath: paths.tokenPath,
      controlSocket: paths.controlSocketPath,
      draining: true,
    }),
    { mode: 0o600 },
  );
  const probes = vi.spyOn(process, 'kill');
  let settled = false;
  const cleanup = stopBackgroundHostForHome(home, 20_000).finally(() => {
    settled = true;
  });
  try {
    await vi.waitFor(
      () =>
        expect(
          probes.mock.calls.filter(([probed, signal]) => probed === stopping.pid && signal === 0)
            .length,
        ).toBeGreaterThan(0),
      { timeout: 10_000 },
    );
  } finally {
    probes.mockRestore();
  }
  expect(settled).toBe(false);
  rmSync(paths.discoveryPath);
  stopping.kill('SIGKILL');
  await exited;
  await expect(cleanup).resolves.toBeUndefined();
});

test('accepts an isolated home with no background host', async () => {
  await expect(stopBackgroundHostForHome(home)).resolves.toBeUndefined();
});

test('accepts an isolated home the test already removed', async () => {
  rmSync(home, { recursive: true, force: true });
  await expect(stopBackgroundHostForHome(home)).resolves.toBeUndefined();
});

test('refuses the real user home', async () => {
  await expect(stopBackgroundHostForHome(homedir())).rejects.toThrow('isolated test home');
});

test('stops the host in every test dir before they are removed, so none is stranded without its control socket', async () => {
  const stopped: string[] = [];
  const paths = await startHost((_params, kind) => {
    stopped.push(kind);
    void server?.close().then(() => rmSync(paths.discoveryPath, { force: true }));
    return null;
  });
  const otherDir = mkdtempSync(join(tmpdir(), 'ok-smoke-host-cleanup-other-'));
  try {
    await stopBackgroundHostsBeforeRemoving([otherDir, home]);
    expect(stopped).toEqual(['stop']);
    expect(fs.existsSync(paths.discoveryPath)).toBe(false);
  } finally {
    rmSync(otherDir, { recursive: true, force: true });
  }
});

async function recordingHost(asked: Record<string, unknown>[]) {
  const paths = await startHost((params, kind) => {
    asked.push({ kind, ...params });
    void server?.close().then(() => rmSync(paths.discoveryPath, { force: true }));
    return kind === QUIT_REQUEST ? { outcome: 'quitting' } : null;
  });
  return paths;
}

test('quits a host only when its pid is one the case saw start', async () => {
  const asked: Record<string, unknown>[] = [];
  const paths = await recordingHost(asked);
  expect(await quitHostIfStartedBy(home, new Set([process.pid + 1]))).toBe(false);
  expect(asked).toEqual([]);
  expect(hostLaunchPending(paths)).toBe(true);
  expect(await quitHostIfStartedBy(home, new Set([process.pid]))).toBe(true);
  expect(asked).toEqual([{ kind: QUIT_REQUEST, by: 'tray' }]);
});

test.skipIf(process.platform === 'win32')(
  'still asks the host to quit when the background app it serves cannot be looked up',
  async () => {
    const asked: Record<string, unknown>[] = [];
    await recordingHost(asked);
    vi.stubEnv('PATH', home);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await quitHostIfStartedBy(home, new Set([process.pid]))).toBe(true);
      expect(asked).toEqual([{ kind: QUIT_REQUEST, by: 'tray' }]);
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
        expect.stringContaining(
          `background app serving host pid ${process.pid} of ${home} could not be looked up`,
        ),
      ]);
    } finally {
      warn.mockRestore();
    }
  },
);

test('asks the host to quit as the icon’s Quit does when the test ends, so the tray and apps it serves quit too', async () => {
  const asked: Record<string, unknown>[] = [];
  await recordingHost(asked);
  expect(await stopBackgroundHosts([home], 'quit')).toEqual([]);
  expect(asked).toEqual([{ kind: QUIT_REQUEST, by: 'tray' }]);
});

test('a plain stop asks the host only to stop, so what it serves stays up', async () => {
  const asked: Record<string, unknown>[] = [];
  await recordingHost(asked);
  expect(await stopBackgroundHosts([home])).toEqual([]);
  expect(asked).toEqual([{ kind: 'stop' }]);
});

test('names the dir whose host would not stop', async () => {
  await startHost(() => null, 24821);
  await expect(stopBackgroundHostsBeforeRemoving([home])).rejects.toThrow(home);
});

const FALLBACK_LINE =
  '{"level":30,"msg":"fixed port 24819 is held by another process; direct URLs disabled"}';

function writeHostLog(text: string): string {
  const { logPath } = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  mkdirSync(join(logPath, '..'), { recursive: true });
  writeFileSync(logPath, text);
  return logPath;
}

test('reads the lines where a host could not take its fixed port', () => {
  writeHostLog(`{"level":30,"msg":"host starting kind=app trigger=app"}\n${FALLBACK_LINE}\n`);
  expect(backgroundHostPortFallbacks(home)).toEqual([FALLBACK_LINE]);
});

test('reads no fallback from a home whose host took its fixed port or never ran', () => {
  expect(backgroundHostPortFallbacks(home)).toEqual([]);
  writeHostLog('{"level":30,"msg":"host starting kind=app trigger=app"}\n');
  expect(backgroundHostPortFallbacks(home)).toEqual([]);
});

test('does not read an unreadable host log as one without a fallback', () => {
  mkdirSync(backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home).logPath, { recursive: true });
  expect(() => backgroundHostPortFallbacks(home)).toThrow();
});

test('prints each fallback once when it stops the hosts in a home', async () => {
  writeHostLog(`${FALLBACK_LINE}\n`);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await stopBackgroundHostForHome(home);
    await stopBackgroundHostForHome(home);
    const printed = warn.mock.calls.map((call) => String(call[0]));
    expect(printed.filter((line) => line.includes(FALLBACK_LINE))).toEqual([
      `[smoke-test] the background host in ${home} could not take its fixed port: ${FALLBACK_LINE}`,
    ]);
  } finally {
    warn.mockRestore();
  }
});

function afterReads(path: string, count: number) {
  const reached = Promise.withResolvers<void>();
  const original = fs.readFileSync;
  let seen = 0;
  const reads = vi.spyOn(fs, 'readFileSync').mockImplementation(((...args: unknown[]) => {
    if (args[0] === path) {
      seen += 1;
      if (seen === count) reached.resolve();
    }
    return (original as (...forwarded: unknown[]) => unknown)(...args);
  }) as typeof fs.readFileSync);
  syncBuiltinESMExports();
  return {
    reached: reached.promise,
    restore: () => {
      reads.mockRestore();
      syncBuiltinESMExports();
    },
  };
}

async function firstOf(observed: Promise<void>, cleanup: Promise<void>) {
  return Promise.race([
    observed.then(() => 'cleanup waiting' as const),
    cleanup.then(() => 'cleanup returned' as const),
  ]);
}

function stoppingHost(stopped: string[]) {
  return async () => {
    const paths = await startHost((_params, kind) => {
      stopped.push(kind);
      void server?.close().then(() => rmSync(paths.discoveryPath, { force: true }));
      return null;
    });
    return paths;
  };
}

test('waits for a host whose launch an app requested, then stops it', async () => {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  ensurePrivateRunDir(paths);
  writeLaunchRequest(paths, { trigger: 'app' });
  expect(hostLaunchPending(paths)).toBe(true);
  const stopped: string[] = [];
  const pendingCheck = afterReads(paths.launchRequestPath, 1);
  try {
    const cleanup = stopBackgroundHostForHome(home, 5_000);
    expect(await firstOf(pendingCheck.reached, cleanup)).toBe('cleanup waiting');
    await stoppingHost(stopped)();
    rmSync(paths.launchRequestPath, { force: true });
    await cleanup;
  } finally {
    pendingCheck.restore();
  }
  expect(stopped).toEqual(['stop']);
});

test('waits for a host that holds its lock but has not published where it serves', async () => {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  ensurePrivateRunDir(paths);
  writeFileSync(paths.discoveryPath, JSON.stringify({ pid: process.pid, port: 0 }), {
    mode: 0o600,
  });
  expect(hostLaunchPending(paths)).toBe(true);
  const stopped: string[] = [];
  const pendingCheck = afterReads(paths.discoveryPath, 2);
  try {
    const cleanup = stopBackgroundHostForHome(home, 5_000);
    expect(await firstOf(pendingCheck.reached, cleanup)).toBe('cleanup waiting');
    await stoppingHost(stopped)();
    await cleanup;
  } finally {
    pendingCheck.restore();
  }
  expect(stopped).toEqual(['stop']);
});

test('fails, naming the home, when a requested launch neither comes up nor goes away', async () => {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  ensurePrivateRunDir(paths);
  writeLaunchRequest(paths, { trigger: 'app' });
  await expect(stopBackgroundHostForHome(home, 300)).rejects.toThrow(home);
});

function writeExpiredLaunchRequest(paths: ReturnType<typeof backgroundHostPaths>) {
  return writeLaunchRequest(
    paths,
    { trigger: 'app' },
    new Date(Date.now() - LAUNCH_REQUEST_MAX_AGE_MS - 1_000),
  );
}

test('fails, naming the home and the request, when no host took a launch request in its lifetime', async () => {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  ensurePrivateRunDir(paths);
  const request = writeExpiredLaunchRequest(paths);
  expect(hostLaunchPending(paths)).toBe(false);
  const cleanup = stopBackgroundHostForHome(home);
  await expect(cleanup).rejects.toThrow(home);
  await expect(cleanup).rejects.toThrow(request.requestedAt);
});

test('fails when a launch request expires while the stop waits for its host', async () => {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  ensurePrivateRunDir(paths);
  const request = writeLaunchRequest(
    paths,
    { trigger: 'app' },
    new Date(Date.now() - LAUNCH_REQUEST_MAX_AGE_MS + 300),
  );
  expect(hostLaunchPending(paths)).toBe(true);
  await expect(stopBackgroundHostForHome(home)).rejects.toThrow(request.requestedAt);
});

test('reports an untaken launch request the same way on every stop', async () => {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  ensurePrivateRunDir(paths);
  writeExpiredLaunchRequest(paths);
  const first = await stopBackgroundHosts([home], 'quit');
  const second = await stopBackgroundHosts([home], 'quit');
  expect(first).toHaveLength(1);
  expect(second.map((error) => error.message)).toEqual(first.map((error) => error.message));
});

test('does not wait on a lock whose holder has exited', async () => {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, home);
  ensurePrivateRunDir(paths);
  const exited = spawnSync(process.execPath, ['-e', '0']);
  writeFileSync(paths.discoveryPath, JSON.stringify({ pid: exited.pid, port: 0 }), {
    mode: 0o600,
  });
  expect(hostLaunchPending(paths)).toBe(false);
  await expect(stopBackgroundHostForHome(home, 300)).resolves.toBeUndefined();
});

const POSIX = process.platform !== 'win32';
const IDLE =
  'const parent = Number(process.argv[1]); setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 100)';
const TRAY_WITH_HOST = `const { spawn } = require('node:child_process'); const host = spawn(process.execPath, ['-e', '${IDLE}', '--', String(process.pid)], { stdio: 'ignore' }); console.log(host.pid); ${IDLE}`;

function standIn(script: string): string[] {
  return ['-e', script, '--', String(process.pid), '--background'];
}

async function trayWithHost(): Promise<{ tray: number; host: number }> {
  const tray = spawn(process.execPath, standIn(TRAY_WITH_HOST), {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  spawned.push(tray);
  if (tray.pid === undefined) throw new Error('the stand-in tray did not start');
  const host = await new Promise<number>((resolve, reject) => {
    tray.stdout.once('data', (chunk: Buffer) => resolve(Number(String(chunk).trim())));
    tray.once('exit', (code) =>
      reject(new Error(`the stand-in tray exited with ${code} before it started its host`)),
    );
  });
  standInHosts.push(host);
  return { tray: tray.pid, host };
}

test.skipIf(!POSIX)(
  "finds the background app that started the case's host, and nothing else",
  async () => {
    const { tray, host } = await trayWithHost();
    expect(backgroundAppServing(host, () => true)).toEqual({
      pid: tray,
      command: expect.stringMatching(/ --background$/),
      startedAt: expect.any(Number),
    });
    expect(backgroundAppServing(host, () => false)).toBeNull();
    expect(backgroundAppServing(tray, () => true)).toBeNull();
  },
);

test.skipIf(!POSIX)(
  'ends a background app that outlives the quit by its pid, naming the home and the pid',
  async () => {
    const { tray, host } = await trayWithHost();
    const app = backgroundAppServing(host, () => true);
    if (app === null) throw new Error('no background app found for the stand-in host');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await endBackgroundAppIfOutlived(home, app, Date.now())).toBe(true);
      expect(isProcessAlive(tray)).toBe(false);
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual([
        expect.stringContaining(
          `background app outlived the quit: pid ${tray} served ${home} and the product's quit did not end it`,
        ),
      ]);
    } finally {
      warn.mockRestore();
    }
  },
);

test.skipIf(!POSIX)('leaves alone a background app that exits after the quit', async () => {
  const tray = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300)', '--', '--background'], {
    stdio: 'ignore',
  });
  spawned.push(tray);
  if (tray.pid === undefined) throw new Error('the stand-in tray did not start');
  const app = recorded(tray.pid);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    expect(await endBackgroundAppIfOutlived(home, app, Date.now() + HOST_STOP_WAIT_MS)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    warn.mockRestore();
  }
});

function recorded(pid: number): RecordedProcess & { readonly startedAt: number } {
  const app = recordProcess(pid);
  if (app === null || app.startedAt === null) {
    throw new Error(`the stand-in process ${pid} could not be recorded`);
  }
  return { ...app, startedAt: app.startedAt };
}

function stranger(): number {
  const process_ = spawn(process.execPath, standIn(IDLE), { stdio: 'ignore' });
  spawned.push(process_);
  if (process_.pid === undefined) throw new Error('the stand-in process did not start');
  return process_.pid;
}

function anEarlierProcessAt(app: RecordedProcess): RecordedProcess {
  return { ...app, startedAt: app.startedAt - 1_000 };
}

test.skipIf(!POSIX)(
  'leaves alone, with no line, a live background app whose pid now belongs to a process started at another time',
  async () => {
    const pid = stranger();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(
        await endBackgroundAppIfOutlived(home, anEarlierProcessAt(recorded(pid)), Date.now()),
      ).toBe(false);
      expect(warn).not.toHaveBeenCalled();
      expect(isProcessAlive(pid)).toBe(true);
    } finally {
      warn.mockRestore();
    }
  },
);

test.skipIf(!POSIX)(
  'signals a recorded pid only while its OS start time still matches the record',
  async () => {
    const pid = stranger();
    const app = recorded(pid);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await endProcessByPid(anEarlierProcessAt(app), 'not printed')).toBe('not-running');
      expect(isProcessAlive(pid)).toBe(true);
      expect(await endProcessByPid(app, 'the case ends it by pid')).toBe('ended');
      expect(isProcessAlive(pid)).toBe(false);
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual(['the case ends it by pid']);
    } finally {
      warn.mockRestore();
    }
  },
);

test.skipIf(!POSIX)(
  'reports a recorded pid that is gone by the time its signal is sent as not running, with no line',
  async () => {
    const pid = stranger();
    const app = recorded(pid);
    const realKill = process.kill.bind(process);
    const kill = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
      if (target === pid && signal === 'SIGTERM') {
        throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      }
      return realKill(target, signal);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await endProcessByPid(app, 'not printed')).toBe('not-running');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
      warn.mockRestore();
    }
  },
);

const unreadableStart = () => null;

function unreadableStartLines(warn: { mock: { calls: unknown[][] } }, app: RecordedProcess) {
  return warn.mock.calls
    .map((call) => String(call[0]))
    .filter((line) => line.includes(`pid ${app.pid} (${app.command})`))
    .filter((line) => line.includes('start time could not be read'));
}

test.skipIf(!POSIX)(
  'leaves alone, naming its pid and command, a live process whose OS start time could not be read when it was recorded',
  async () => {
    const pid = stranger();
    const app = recordProcess(pid, unreadableStart);
    if (app === null)
      throw new Error('a live process whose start time could not be read was skipped');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await endProcessByPid(app, 'not printed')).toBe('start-unreadable');
      expect(isProcessAlive(pid)).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(unreadableStartLines(warn, app)).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  },
);

test.skipIf(!POSIX)(
  'sends no SIGTERM, and names its pid and command, when a live recorded pid has an OS start time that cannot be read',
  async () => {
    const pid = stranger();
    const app = recorded(pid);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await endProcessByPid(app, 'not printed', unreadableStart)).toBe('start-unreadable');
      expect(isProcessAlive(pid)).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(unreadableStartLines(warn, app)).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  },
);

async function ignoringSigterm(): Promise<number> {
  const child = spawn(
    process.execPath,
    standIn(`process.on('SIGTERM', () => {}); console.log('ready'); ${IDLE}`),
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  spawned.push(child);
  if (child.pid === undefined) throw new Error('the stand-in process did not start');
  await new Promise<void>((resolve, reject) => {
    child.stdout.once('data', () => resolve());
    child.once('exit', (code) =>
      reject(new Error(`the stand-in process exited with ${code} before it ignored SIGTERM`)),
    );
  });
  return child.pid;
}

test.skipIf(!POSIX)(
  'sends no SIGKILL, and reports neither ended nor survived, when a pid SIGTERM did not end has an OS start time that can no longer be read',
  async () => {
    const pid = await ignoringSigterm();
    const app = recorded(pid);
    let reads = 0;
    const readableOnlyOnce = () => (++reads === 1 ? app.startedAt : null);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await endProcessByPid(app, 'the case ends it by pid', readableOnlyOnce)).toBe(
        'start-unreadable',
      );
      expect(isProcessAlive(pid)).toBe(true);
      const printed = warn.mock.calls.map((call) => String(call[0]));
      expect(printed[0]).toBe('the case ends it by pid');
      expect(printed).toHaveLength(2);
      expect(unreadableStartLines(warn, app)).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  },
);

test.skipIf(!POSIX)(
  'sends no SIGKILL to a pid SIGTERM did not end once its OS start time no longer matches the record',
  async () => {
    const pid = await ignoringSigterm();
    const app = recorded(pid);
    let reads = 0;
    const replacedAfterSigterm = () => (++reads === 1 ? app.startedAt : app.startedAt - 1_000);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await endProcessByPid(app, 'the case ends it by pid', replacedAfterSigterm)).toBe(
        'ended',
      );
      expect(reads).toBe(2);
      expect(isProcessAlive(pid)).toBe(true);
      expect(warn.mock.calls.map((call) => String(call[0]))).toEqual(['the case ends it by pid']);
    } finally {
      warn.mockRestore();
    }
  },
);

test.skipIf(!POSIX)(
  "finds the background profile whose single-instance lock names the app's pid, reading past plain files beside it",
  () => {
    const config = join(home, '.config');
    const other = join(config, 'Other App', 'background');
    mkdirSync(other, { recursive: true });
    symlinkSync('runner-host-1', join(other, 'SingletonLock'));
    writeFileSync(join(config, 'mimeapps.list'), '');
    expect(backgroundAppProfile(home, process.pid)).toBeNull();
    const profile = join(config, 'OpenKnowledge Cloud', 'background');
    mkdirSync(profile, { recursive: true });
    symlinkSync(`runner-host-${process.pid}`, join(profile, 'SingletonLock'));
    expect(backgroundAppProfile(home, process.pid)).toBe(profile);
  },
);
