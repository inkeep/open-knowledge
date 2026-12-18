import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const slidevLog = vi.hoisted(() => {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => logger,
  };
  return logger;
});
vi.mock('./desktop-logger.ts', () => ({ getLogger: () => slidevLog }));

function slidevWarnRecords(): Record<string, unknown>[] {
  return slidevLog.warn.mock.calls.map(([attrs]) => attrs as Record<string, unknown>);
}

import { OK_DESKTOP_TERMINAL_ENV } from '@inkeep/openknowledge-core';
import {
  excludeWorkingDirectoryFromProgramLookup,
  isProgramLookupSwitch,
} from '@inkeep/openknowledge-core/util/windows-program-lookup';
import {
  okChildEnvOptionsFromProcess,
  okChildPathEntries,
  okManagedBinDirs,
} from '../shared/ok-child-env.ts';
import {
  adaptSlidevChild,
  buildSlidevInvocation,
  bundledCompilerEnv,
  composeSlidevSpawnEnv,
  findFreePort,
  probeSlidevReady,
  type ReadinessProbe,
  realSpawnSlidev,
  type SlidevProcess,
  type StartSlidevDeps,
  signalSlidevChild,
  slidevSpawnEnv,
  startSlidevServer,
} from './slidev-server.ts';

function fakeChildProcess(pid: number | undefined): ChildProcess {
  return Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    kill: vi.fn(() => true),
  }) as unknown as ChildProcess;
}

function fakeProcess(opts: { exitImmediately?: boolean } = {}) {
  let exitCb: ((code: number | null) => void) | null = null;
  let alive = true;
  const signals: Array<'SIGTERM' | 'SIGKILL'> = [];
  const proc: SlidevProcess = {
    onExit: (cb) => {
      exitCb = cb;
      if (opts.exitImmediately) {
        alive = false;
        cb(null);
      }
    },
    signal: (sig) => {
      signals.push(sig);
      return Promise.resolve();
    },
    onDeckCheck: () => () => undefined,
    isAlive: () => alive,
    pid: 4242,
  };
  return {
    proc,
    emitExit: (code: number | null = null) => {
      alive = false;
      exitCb?.(code);
    },
    signals: () => signals,
  };
}

function makeDeps(overrides: {
  probes: ReadinessProbe[];
  process?: ReturnType<typeof fakeProcess>;
  freePort?: number;
  spawn?: (port: number) => SlidevProcess;
  findFreePort?: () => Promise<number>;
  timeoutMs?: number;
  pollIntervalMs?: number;
}) {
  const proc = overrides.process ?? fakeProcess();
  const spawnCalls: number[] = [];
  let clock = 0;
  let probeIndex = 0;
  const probeQueries: number[] = [];
  const deps: StartSlidevDeps = {
    findFreePort: overrides.findFreePort ?? (() => Promise.resolve(overrides.freePort ?? 3030)),
    spawnSlidev:
      overrides.spawn ??
      ((port) => {
        spawnCalls.push(port);
        return proc.proc;
      }),
    probeReady: (port) => {
      probeQueries.push(port);
      const probe = overrides.probes[Math.min(probeIndex, overrides.probes.length - 1)];
      probeIndex += 1;
      return Promise.resolve(probe);
    },
    now: () => clock,
    delay: (ms) => {
      clock += ms;
      return Promise.resolve();
    },
    timeoutMs: overrides.timeoutMs ?? 1_000,
    pollIntervalMs: overrides.pollIntervalMs ?? 250,
  };
  return { deps, proc, spawnCalls, probeQueries };
}

describe('startSlidevServer', () => {
  it('fails closed and reaps a private child that never reports its listener, without probing another process', async () => {
    const { deps, proc, probeQueries } = makeDeps({ freePort: 0, probes: [] });
    deps.portFromProcess = true;
    expect(await startSlidevServer(deps)).toEqual({ ok: false, reason: 'timeout' });
    expect(probeQueries).toEqual([]);
    expect(proc.signals()).toEqual(['SIGKILL']);
  });
  it('does not probe or disclose a credential before its owned child reports a bound listener', async () => {
    let bound: number | undefined;
    const proc = fakeProcess();
    Object.defineProperty(proc.proc, 'listenerPort', { get: () => bound });
    const { deps, probeQueries, spawnCalls } = makeDeps({
      process: proc,
      freePort: 0,
      probes: [{ reachable: true, hasVersionMeta: true }],
    });
    deps.portFromProcess = true;
    deps.delay = async () => {
      expect(probeQueries).toEqual([]);
      bound = 45137;
    };
    expect(await startSlidevServer(deps)).toEqual({ ok: true, port: 45137, process: proc.proc });
    expect(spawnCalls).toEqual([0]);
    expect(probeQueries).toEqual([45137]);
  });
  it('reports success on the free port once the server serves a slidev deck', async () => {
    const { deps, proc, spawnCalls } = makeDeps({
      freePort: 5137,
      probes: [{ reachable: false }, { reachable: true, hasVersionMeta: true }],
    });
    const result = await startSlidevServer(deps);
    expect(result).toEqual({ ok: true, port: 5137, process: proc.proc });
    expect(spawnCalls).toEqual([5137]);
    expect(proc.signals()).toEqual([]);
  });

  it('keeps polling while the server is not yet reachable', async () => {
    const { deps, probeQueries } = makeDeps({
      probes: [
        { reachable: false },
        { reachable: false },
        { reachable: true, hasVersionMeta: true },
      ],
    });
    const result = await startSlidevServer(deps);
    expect(result.ok).toBe(true);
    expect(probeQueries.length).toBe(3);
  });

  it('reports unsupported-server and reaps when a 200 lacks the version meta tag', async () => {
    const { deps, proc } = makeDeps({
      probes: [{ reachable: true, hasVersionMeta: false }],
    });
    const result = await startSlidevServer(deps);
    expect(result).toEqual({ ok: false, reason: 'unsupported-server' });
    expect(proc.signals()).toEqual(['SIGKILL']);
  });

  it('reports timeout and reaps when the server never becomes reachable', async () => {
    const { deps, proc } = makeDeps({
      probes: [{ reachable: false }],
      timeoutMs: 1_000,
      pollIntervalMs: 250,
    });
    const result = await startSlidevServer(deps);
    expect(result).toEqual({ ok: false, reason: 'timeout' });
    expect(proc.signals()).toEqual(['SIGKILL']);
  });

  it('reports exited-early when the process dies before it observes readiness', async () => {
    const proc = fakeProcess({ exitImmediately: true });
    const { deps, probeQueries } = makeDeps({
      process: proc,
      probes: [{ reachable: true, hasVersionMeta: true }],
    });
    const result = await startSlidevServer(deps);
    expect(result).toEqual({ ok: false, reason: 'exited-early' });
    expect(probeQueries.length).toBe(0);
    expect(proc.signals()).toEqual([]);
  });

  it('reports exited-early when the process dies during a poll', async () => {
    const proc = fakeProcess();
    let probed = false;
    const { deps } = makeDeps({
      process: proc,
      probes: [{ reachable: false }],
      spawn: () => proc.proc,
    });
    deps.probeReady = () => {
      if (!probed) {
        probed = true;
        proc.emitExit(1);
      }
      return Promise.resolve({ reachable: false });
    };
    const result = await startSlidevServer(deps);
    expect(result).toEqual({ ok: false, reason: 'exited-early' });
  });

  it('reports spawn-error and logs the OS error code when the spawn throws', async () => {
    slidevLog.warn.mockClear();
    const emfile: NodeJS.ErrnoException = Object.assign(new Error('spawn EMFILE'), {
      code: 'EMFILE',
    });
    const { deps } = makeDeps({
      probes: [{ reachable: true, hasVersionMeta: true }],
      spawn: () => {
        throw emfile;
      },
    });
    const result = await startSlidevServer(deps);
    expect(result).toEqual({ ok: false, reason: 'spawn-error' });
    expect(slidevWarnRecords()).toHaveLength(1);
    expect(slidevWarnRecords()[0]).toMatchObject({ event: 'slides-spawn-error', code: 'EMFILE' });
  });

  it('reports spawn-error when a free port cannot be found, under its own event', async () => {
    slidevLog.warn.mockClear();
    const proc = fakeProcess();
    let spawned = false;
    const { deps } = makeDeps({
      process: proc,
      probes: [{ reachable: true, hasVersionMeta: true }],
      findFreePort: () => Promise.reject(new Error('bind failed')),
      spawn: () => {
        spawned = true;
        return proc.proc;
      },
    });
    const result = await startSlidevServer(deps);
    expect(result).toEqual({ ok: false, reason: 'port-error' });
    expect(spawned).toBe(false);
    expect(slidevWarnRecords()).toHaveLength(1);
    expect(slidevWarnRecords()[0]).toMatchObject({ event: 'slides-port-error', code: null });
  });
});

describe('slide compile reports', () => {
  const digest = 'a'.repeat(64);
  it('reads an admitted and a refused deck check from the compiler', () => {
    const child = fakeChildProcess(4321);
    const process = adaptSlidevChild(child);
    const seen = vi.fn();
    const stop = process.onDeckCheck(seen);
    child.emit('message', { type: 'ok-slidev-checked/1', digest, refusal: null });
    child.emit('message', { type: 'ok-slidev-checked/1', digest, refusal: { sourceIndex: 3 } });
    stop();
    child.emit('message', { type: 'ok-slidev-checked/1', digest, refusal: null });
    expect(seen.mock.calls).toEqual([
      [{ digest, admitted: true }],
      [{ digest, admitted: false, sourceIndex: 3 }],
    ]);
    expect(process.deckCheck).toEqual({ digest, admitted: true });
  });
  it.each([
    { type: 'ok-slidev-checked/1', digest: 'A'.repeat(64), refusal: null },
    { type: 'ok-slidev-checked/1', digest, refusal: { sourceIndex: -1 } },
    { type: 'ok-slidev-checked/1', digest, refusal: { sourceIndex: 0, extra: true } },
    { type: 'ok-slidev-checked/1', digest },
    { type: 'ok-slidev-listening/1', port: 54321 },
  ])('ignores a malformed compile report: %j', (message) => {
    const child = fakeChildProcess(4321);
    const process = adaptSlidevChild(child);
    const seen = vi.fn();
    process.onDeckCheck(seen);
    child.emit('message', message);
    expect(seen).not.toHaveBeenCalled();
    expect(process.deckCheck).toBeUndefined();
  });
  it('reports a refused deck as its own start outcome and reaps the compiler', async () => {
    const { deps, proc, probeQueries } = makeDeps({ freePort: 0, probes: [] });
    deps.portFromProcess = true;
    Object.defineProperty(proc.proc, 'deckCheck', {
      get: () => ({ digest, admitted: false, sourceIndex: 2 }),
    });
    expect(await startSlidevServer(deps)).toEqual({
      ok: false,
      reason: 'refused',
      sourceIndex: 2,
    });
    expect(probeQueries).toEqual([]);
    expect(proc.signals()).toEqual(['SIGKILL']);
  });
});

describe('adaptSlidevChild', () => {
  it.each([0, null] as const)('marks the process dead and forwards exit code %s', (code) => {
    const child = fakeChildProcess(4321);
    const process = adaptSlidevChild(child);
    const onExit = vi.fn();
    process.onExit(onExit);

    child.emit('exit', code, code === null ? 'SIGTERM' : null);

    expect(process.isAlive()).toBe(false);
    expect(onExit).toHaveBeenCalledExactlyOnceWith(code);
  });

  it('keeps a spawned process alive and tracked after a child error', () => {
    const child = fakeChildProcess(4321);
    const process = adaptSlidevChild(child);
    const onExit = vi.fn();
    process.onExit(onExit);

    child.emit('error', new Error('late pipe error'));

    expect(process.isAlive()).toBe(true);
    expect(process.spawnError).toBeUndefined();
    expect(onExit).not.toHaveBeenCalled();
  });

  it('reports an error before a pid is assigned as a spawn failure', () => {
    const child = fakeChildProcess(undefined);
    const process = adaptSlidevChild(child);
    const onExit = vi.fn();
    process.onExit(onExit);
    const error = Object.assign(new Error('not found'), { code: 'ENOENT' });

    child.emit('error', error);
    child.emit('exit', null, null);

    expect(process.isAlive()).toBe(false);
    expect(process.spawnError).toBe(error);
    expect(onExit).toHaveBeenCalledExactlyOnceWith(null);
  });
});

describe('buildSlidevInvocation', () => {
  it('runs the bundled toolchain without a shell, remote control or public binding', () => {
    expect(
      buildSlidevInvocation(
        {
          projectRoot: '/owned/cache',
          docPath: '/owned/cache/deck.md',
          nodeExecutable: '/owned/electron',
          runnerScript: '/owned/runner/native-preview.mjs',
          payloadRoot: '/owned/toolchain',
        },
        4300,
      ),
    ).toEqual({
      file: '/owned/electron',
      args: [
        '/owned/runner/native-preview.mjs',
        '/owned/cache/deck.md',
        '--payload',
        '/owned/toolchain',
        '--port',
        '4300',
      ],
    });
  });
});

describe('findFreePort', () => {
  it('returns a port that is actually bindable', async () => {
    const port = await findFreePort();
    expect(port).toBeGreaterThan(0);
    await new Promise<void>((resolve, reject) => {
      const s = createServer();
      s.once('error', reject);
      s.listen(port, '127.0.0.1', () => s.close(() => resolve()));
    });
  });
});

describe('probeSlidevReady', () => {
  const token = 'fixture-compiler-credential';
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
  });

  function serve(body: string, status = 200): Promise<number> {
    const server = createHttpServer((_req, res) => {
      res.writeHead(status, { 'content-type': 'text/html' });
      res.end(body);
    });
    servers.push(server);
    return new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        resolve(addr !== null && typeof addr !== 'string' ? addr.port : 0);
      });
    });
  }

  it('reports reachable with the version meta present on a real slidev-shaped page', async () => {
    const port = await serve(
      '<html><head><meta property="slidev:version" content="52.18.1"></head><body></body></html>',
    );
    expect(await probeSlidevReady(port, token)).toEqual({ reachable: true, hasVersionMeta: true });
  });

  it('reports reachable without the version meta for a 200 that is not slidev', async () => {
    const port = await serve('<html><head><title>not slidev</title></head></html>');
    expect(await probeSlidevReady(port, token)).toEqual({ reachable: true, hasVersionMeta: false });
  });

  it('sends the native compiler credential only to the IPv4 compiler, never a sibling IPv6 listener', async () => {
    const received: string[] = [];
    const compiler = createHttpServer((req, res) => {
      received.push(String(req.headers['openknowledge-slidev-compiler']));
      res.end('<meta property="slidev:version" content="53.0.0">');
    });
    servers.push(compiler);
    await new Promise<void>((resolve) => compiler.listen(0, '127.0.0.1', resolve));
    const address = compiler.address();
    if (!address || typeof address === 'string') throw new Error('Missing compiler address');
    const sibling = createHttpServer(() => {
      throw new Error('Credential reached IPv6 sibling');
    });
    servers.push(sibling);
    await new Promise<void>((resolve, reject) => {
      sibling.once('error', reject);
      sibling.listen({ port: address.port, host: '::1', ipv6Only: true }, resolve);
    });
    expect(await probeSlidevReady(address.port, token)).toEqual({
      reachable: true,
      hasVersionMeta: true,
    });
    expect(received).toEqual([token]);
  });

  it('reports not-reachable for a non-200 response (still booting)', async () => {
    const port = await serve('<html>service unavailable</html>', 503);
    expect(await probeSlidevReady(port, token)).toEqual({ reachable: false });
  });

  it('reports not-reachable when nothing is listening on the port', async () => {
    const port = await findFreePort();
    expect(await probeSlidevReady(port, token)).toEqual({ reachable: false });
  });
});

describe('signalSlidevChild', () => {
  function fakeChild() {
    const kill = vi.fn(() => true);
    return {
      child: { pid: 4321, exitCode: null, signalCode: null, kill } as unknown as ChildProcess,
      kill,
    };
  }

  it('terminates the complete compiler process tree on Windows', async () => {
    const { child, kill } = fakeChild();
    const treeKills: number[] = [];

    await signalSlidevChild(child, 'SIGKILL', {
      platform: 'win32',
      killWindowsTree: async (pid) => {
        treeKills.push(pid);
      },
    });

    expect(treeKills).toEqual([4321]);
    expect(kill).not.toHaveBeenCalled();
  });

  it('logs a failed Windows tree kill without retrying a bare PID', async () => {
    slidevLog.warn.mockClear();
    const { child, kill } = fakeChild();
    const killWindowsTree = vi.fn(() => Promise.reject(new Error('taskkill failed')));

    await signalSlidevChild(child, 'SIGKILL', { platform: 'win32', killWindowsTree });

    expect(slidevWarnRecords()).toHaveLength(1);
    expect(killWindowsTree).toHaveBeenCalledTimes(1);
    expect(kill).not.toHaveBeenCalled();
    expect(slidevWarnRecords()[0]).toMatchObject({
      event: 'slides-tree-kill-failed',
      pid: 4321,
      signal: 'SIGKILL',
      err: new Error('taskkill failed'),
    });
  });

  it('waits for the Windows tree kill to settle', async () => {
    const { child } = fakeChild();
    let release: (() => void) | undefined;
    const killWindowsTree = vi.fn(() => {
      const { promise, resolve } = Promise.withResolvers<void>();
      release = resolve;
      return promise;
    });
    let settled = false;

    const signal = signalSlidevChild(child, 'SIGTERM', {
      platform: 'win32',
      killWindowsTree,
    }).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    release?.();
    await signal;
    expect(settled).toBe(true);
  });

  it('bounds a hanging Windows tree kill', async () => {
    vi.useFakeTimers();
    slidevLog.warn.mockClear();
    try {
      const { child } = fakeChild();
      const signal = signalSlidevChild(child, 'SIGTERM', {
        platform: 'win32',
        killWindowsTree: () => new Promise<void>(() => {}),
        timeoutMs: 5_000,
      });

      await vi.advanceTimersByTimeAsync(5_000);
      await signal;

      expect(slidevWarnRecords()[0]).toMatchObject({
        event: 'slides-tree-kill-failed',
        err: new Error('taskkill timed out'),
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('composeSlidevSpawnEnv', () => {
  const alwaysDir = () => true;

  it('strips the Electron and GDK markers the terminal strips', () => {
    const env = composeSlidevSpawnEnv(
      {
        PATH: '/usr/bin',
        HOME: '/home/alice',
        OK_ELECTRON_PROTOCOL_HOST: '1',
        OK_LOCK_KIND: 'interactive',
        ELECTRON_RUN_AS_NODE: '1',
        GDK_PIXBUF_MODULEDIR: '/app/lib/gdk-pixbuf',
        GDK_PIXBUF_MODULE_FILE: '/app/lib/loaders.cache',
        GDK_THEME: 'Adwaita',
      },
      { platform: 'linux', home: '/home/alice' },
      () => false,
    );
    expect(env.OK_ELECTRON_PROTOCOL_HOST).toBeUndefined();
    expect(env.OK_LOCK_KIND).toBeUndefined();
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(env.GDK_PIXBUF_MODULEDIR).toBeUndefined();
    expect(env.GDK_PIXBUF_MODULE_FILE).toBeUndefined();
    expect(env.GDK_THEME).toBe('Adwaita');
  });

  it('does not mark the slidev child as the OK Desktop terminal', () => {
    const env = composeSlidevSpawnEnv(
      { PATH: '/usr/bin', HOME: '/home/alice' },
      { platform: 'linux', home: '/home/alice' },
      () => false,
    );
    expect(env[OK_DESKTOP_TERMINAL_ENV]).toBeUndefined();
  });

  it('leads PATH with the OK-managed bin dir, ahead of the appended tool dirs', () => {
    const env = composeSlidevSpawnEnv(
      { PATH: '/usr/bin', HOME: '/Users/alice' },
      { platform: 'darwin', home: '/Users/alice' },
      alwaysDir,
    );
    const entries = (env.PATH ?? '').split(':');
    expect(entries[0]).toBe('/Users/alice/.openknowledge/bin');
    expect(entries).toContain('/opt/homebrew/bin');
    expect(entries.indexOf('/usr/bin')).toBeLessThan(entries.indexOf('/opt/homebrew/bin'));
  });

  it('writes through the inherited PATH key casing on win32 rather than adding a second key', () => {
    const env = composeSlidevSpawnEnv(
      { Path: 'C:\\Windows\\System32', HOME: 'C:\\Users\\alice' },
      { platform: 'win32', home: 'C:\\Users\\alice', cliBinDir: 'C:\\ok\\resources\\cli\\bin' },
      alwaysDir,
    );
    expect(env.PATH).toBeUndefined();
    expect((env.Path ?? '').split(';')[0]).toBe('C:\\ok\\resources\\cli\\bin');
  });
});

describe('bundledCompilerEnv', () => {
  it('passes the program lookup switch the app set, and only the keys the compiler is allowed', () => {
    const appEnv: Record<string, string | undefined> = {
      Path: 'C:\\Windows\\System32',
      SystemRoot: 'C:\\Windows',
      UNRELATED: 'kept out',
    };
    excludeWorkingDirectoryFromProgramLookup(appEnv, 'win32');
    const env = bundledCompilerEnv(appEnv, {
      compilerToken: 'a'.repeat(64),
      previewPreset: 'default',
    });
    expect(Object.keys(env).filter(isProgramLookupSwitch)).toHaveLength(1);
    expect(env).toMatchObject({
      Path: 'C:\\Windows\\System32',
      SystemRoot: 'C:\\Windows',
      ELECTRON_RUN_AS_NODE: '1',
      OK_SLIDEV_COMPILER_TOKEN: 'a'.repeat(64),
      OK_SLIDEV_PRESET: 'default',
    });
    expect(env.UNRELATED).toBeUndefined();
  });
});

describe('missing Slidev child home', () => {
  it.each([undefined, ''])('warns without probing root tool directories for home %s', (home) => {
    slidevLog.warn.mockClear();
    const isDir = vi.fn(() => true);
    const env = composeSlidevSpawnEnv({ PATH: '/usr/bin' }, { platform: 'linux', home }, isDir);
    expect(env.PATH).toBe('/usr/bin');
    expect(isDir).not.toHaveBeenCalled();
    expect(slidevLog.warn).toHaveBeenCalledWith(
      { event: 'slides-no-ok-managed-home', platform: 'linux' },
      expect.any(String),
    );
  });
});

describe('slidevSpawnEnv', () => {
  function withParentEnv(overrides: Record<string, string>, run: () => void): void {
    const prior = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
    Object.assign(process.env, overrides);
    try {
      run();
    } finally {
      for (const [key, value] of prior) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  it('runs the launch through the shared composer, so the markers the terminal strips are stripped here too', () => {
    withParentEnv(
      {
        OK_LOCK_KIND: 'interactive',
        ELECTRON_RUN_AS_NODE: '1',
        OK_ELECTRON_PROTOCOL_HOST: '1',
        GDK_PIXBUF_MODULEDIR: '/app/lib/gdk-pixbuf',
      },
      () => {
        const env = slidevSpawnEnv();
        expect(env.OK_LOCK_KIND).toBeUndefined();
        expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
        expect(env.OK_ELECTRON_PROTOCOL_HOST).toBeUndefined();
        expect(env.GDK_PIXBUF_MODULEDIR).toBeUndefined();
      },
    );
  });

  it.skipIf(process.platform === 'win32')(
    'puts the OK-managed bin dir its own options resolve onto the launch PATH',
    () => {
      const options = okChildEnvOptionsFromProcess();
      const dirs = okManagedBinDirs(options);
      expect(dirs).toHaveLength(1);
      expect(okChildPathEntries(slidevSpawnEnv(), options)).toContain(dirs[0]);
    },
  );
});

describe('realSpawnSlidev', () => {
  const RECORDING_RUNNER = [
    "import { writeFileSync } from 'node:fs';",
    "writeFileSync('launch.json', JSON.stringify({ argv: process.argv.slice(1), cwd: process.cwd(), env: process.env }));",
    "process.stderr.write('compiler failed for ' + process.env.OK_SLIDEV_COMPILER_TOKEN + '\\n');",
    "process.send({ type: 'ok-slidev-listening/1', port: 54321 }, () => process.disconnect());",
  ].join('\n');
  const token = 'c'.repeat(64);

  async function launchRecordingRunner() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-slidev-runner-')));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const runnerScript = join(root, 'native-preview.mjs');
    writeFileSync(runnerScript, RECORDING_RUNNER);
    vi.stubEnv('OK_SLIDEV_UNRELATED_FIXTURE', 'kept out');
    onTestFinished(() => vi.unstubAllEnvs());
    const child = realSpawnSlidev(
      {
        projectRoot: root,
        docPath: join(root, 'deck.md'),
        nodeExecutable: process.execPath,
        runnerScript,
        payloadRoot: join(root, 'payload'),
        compilerToken: token,
        previewPreset: 'none',
      },
      0,
    );
    onTestFinished(async () => {
      if (child.isAlive()) await child.signal('SIGKILL');
    });
    const exitCode = await new Promise<number | null>((resolve) => child.onExit(resolve));
    const launch = JSON.parse(readFileSync(join(root, 'launch.json'), 'utf8')) as {
      argv: string[];
      cwd: string;
      env: Record<string, string | undefined>;
    };
    return { root, runnerScript, child, exitCode, launch };
  }

  it('runs only the managed runner: the bundled executable with the runner script, deck, payload and port, under the compiler environment', async () => {
    const { root, runnerScript, child, exitCode, launch } = await launchRecordingRunner();
    expect(exitCode).toBe(0);
    expect(launch.argv).toEqual([
      runnerScript,
      join(root, 'deck.md'),
      '--payload',
      join(root, 'payload'),
      '--port',
      '0',
    ]);
    expect(launch.cwd).toBe(root);
    expect(launch.env).toMatchObject({
      ELECTRON_RUN_AS_NODE: '1',
      OK_SLIDEV_COMPILER_TOKEN: token,
      OK_SLIDEV_PRESET: 'none',
    });
    expect(launch.env.OK_SLIDEV_UNRELATED_FIXTURE).toBeUndefined();
    await vi.waitFor(() => {
      expect(child.listenerPort).toBe(54321);
      expect(child.failureOutput).toContain('compiler failed for <redacted>');
    });
    expect(child.failureOutput).not.toContain(token);
  });

  it.skipIf(process.platform === 'win32')(
    'leads the compiler PATH with the OK-managed bin dir',
    async () => {
      const { launch } = await launchRecordingRunner();
      expect((launch.env.PATH ?? '').split(':')[0]).toBe(
        okManagedBinDirs(okChildEnvOptionsFromProcess())[0],
      );
    },
  );
});
