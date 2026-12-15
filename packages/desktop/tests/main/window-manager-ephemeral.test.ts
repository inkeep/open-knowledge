import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import {
  DEFAULT_SIGTERM_GRACE_MS,
  formatSpawnAttemptHeader,
  SPAWN_ERROR_LOG,
} from '@inkeep/openknowledge-core';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import {
  acquireServerAuthority,
  getLocalDir,
  prepareSingleFileOpen,
  recordSingleFileSessionSettled,
  ServerAuthorityCollisionError,
} from '@inkeep/openknowledge-server';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { singleFileParentStop } from '../../src/main/spawned-server-stop.ts';
import {
  type BrainContext,
  type BrowserWindowLike,
  type EphemeralOpenIdentity,
  heldChildServer,
  RESTART_SIGTERM_GRACE_MS,
  type ServerLockMetadataLike,
  SPAWN_WAIT_HEARTBEAT_MS,
  type SpawnedServer,
  WindowManager,
  type WindowManagerDeps,
} from '../../src/main/window-manager.ts';
import { type HeldChildDeps, heldChild } from './held-child.test-helper.ts';
import { startHeldIpcChild } from './held-ipc-child.test-helper.ts';
import { recordPidSignals } from './pid-signals.test-helper.ts';

const pidSignalsSent = recordPidSignals();

interface FakeWindow extends BrowserWindowLike {
  isDestroyed(): boolean;
  fireClose: () => void;
  fireDomReady: () => void;
  sent: Array<{ channel: string; payload: unknown }>;
}

function makeWindow(): FakeWindow {
  const closeHandlers: Array<() => void> = [];
  let domReadyHandler: (() => void) | null = null;
  let destroyed = false;
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const fireClose = () => {
    for (const h of closeHandlers) h();
  };
  return {
    focus: vi.fn(() => {}),
    show: vi.fn(() => {}),
    restore: vi.fn(() => {}),
    isMinimized: vi.fn(() => false),
    isDestroyed: vi.fn(() => destroyed),
    isVisible: vi.fn(() => true),
    on: vi.fn((_event: 'closed', cb: () => void) => {
      closeHandlers.push(cb);
    }) as BrowserWindowLike['on'],
    once: vi.fn(() => {}) as BrowserWindowLike['once'],
    close: vi.fn(() => {
      destroyed = true;
      fireClose();
    }),
    destroy: vi.fn(() => {
      destroyed = true;
      fireClose();
    }),
    webContents: {
      send: vi.fn((channel: string, payload: unknown) => {
        sent.push({ channel, payload });
      }),
      once: vi.fn((event: 'dom-ready' | 'did-finish-load', cb: () => void) => {
        if (event === 'dom-ready') domReadyHandler = cb;
      }),
      executeJavaScript: async () => {
        throw new Error('unexpected renderer execution in the ephemeral window fixture');
      },
      setWindowOpenHandler: () => {
        throw new Error('unexpected window-open handler in the ephemeral window fixture');
      },
      on: () => {
        throw new Error('unexpected navigation handler in the ephemeral window fixture');
      },
    },
    loadURL: vi.fn(() => Promise.resolve()),
    fireClose,
    fireDomReady: () => domReadyHandler?.(),
    sent,
  };
}

interface EphemeralEnv {
  deps: WindowManagerDeps & HeldChildDeps;
  windows: FakeWindow[];
  createWindowOpts: Array<{ title: string }>;
  spawnCalls: Array<{
    contentDir: string;
    reactShellDistDir: string;
    singleFile?: string;
    projectDir?: string;
  }>;
  createTempCalls: string[];
  removedDirs: string[];
  effectLog: string[];
  killCalls: Array<{ pid: number; signal: number | NodeJS.Signals }>;
  publishLock: boolean;
  killServer: (pid: number) => void;
}

function buildEphemeralEnv(): EphemeralEnv {
  const windows: FakeWindow[] = [];
  const createWindowOpts: Array<{ title: string }> = [];
  const spawnCalls: EphemeralEnv['spawnCalls'] = [];
  const createTempCalls: string[] = [];
  const removedDirs: string[] = [];
  const effectLog: string[] = [];
  const killCalls: EphemeralEnv['killCalls'] = [];
  const locks = new Map<string, ServerLockMetadataLike>();
  const killedPids = new Set<number>();
  let tempCounter = 0;
  let pidCounter = 42000;

  const env: EphemeralEnv = {
    windows,
    createWindowOpts,
    spawnCalls,
    createTempCalls,
    removedDirs,
    effectLog,
    killCalls,
    publishLock: true,
    killServer: (pid) => {
      killedPids.add(pid);
      for (const [dir, lock] of locks) {
        if (lock.pid === pid) locks.delete(dir);
      }
    },
    deps: {
      createLoneFileWindow: (opts) => {
        createWindowOpts.push({ title: opts.title });
        const w = makeWindow();
        windows.push(w);
        return { window: w, loaded: w.loadURL('ok-app://localhost/') };
      },
      rendererEntryPath: '/fake/renderer/index.html',
      spawnLockPollDeadlineMs: 5_000,
      setTimeout: () => null,
      killProbe: (pid, signal) => {
        killCalls.push({ pid, signal });
        if (signal === 'SIGTERM') {
          effectLog.push(`sigterm:${pid}`);
          killedPids.add(pid);
          for (const [dir, lock] of locks) {
            if (lock.pid === pid) locks.delete(dir);
          }
        }
      },
      isProcessAlive: (pid) => !killedPids.has(pid),
      readServerLock: (lockDir) => locks.get(lockDir) ?? null,
      createEphemeralProjectDir: (contentDir) => {
        createTempCalls.push(contentDir);
        return `/tmp/ok-ephemeral-${++tempCounter}`;
      },
      removeDir: async (dir) => {
        removedDirs.push(dir);
        effectLog.push(`rm:${dir}`);
      },
      spawnSingleFileServer: async (opts) => {
        spawnCalls.push(opts);
        const pid = ++pidCounter;
        if (env.publishLock && opts.projectDir !== undefined) {
          locks.set(getLocalDir(opts.projectDir), {
            pid,
            hostname: 'testhost',
            port: 52000 + spawnCalls.length,
            startedAt: '2026-06-05T00:00:00.000Z',
            worktreeRoot: opts.projectDir,
            kind: 'interactive',
            capabilities: ['ws'],
          });
        }
        return heldChild(env.deps, pid);
      },
    },
  };
  return env;
}

function assertOwnedFixtureContext(
  context: BrainContext | undefined,
  windows: readonly FakeWindow[],
): asserts context is BrainContext & { window: FakeWindow } {
  if (context === undefined || !windows.some((window) => window === context.window))
    throw new Error('expected a context holding an owned fixture window');
}

const FILE = resolve('/Users/me/notes/todo.md');
const PARENT = dirname(FILE);

interface FakeInterval {
  cb: () => void;
  cleared: boolean;
}
function wireIntervalTimers(deps: WindowManagerDeps): FakeInterval[] {
  const intervals: FakeInterval[] = [];
  deps.setInterval = (cb: () => void) => {
    const rec: FakeInterval = { cb, cleared: false };
    intervals.push(rec);
    return rec;
  };
  deps.clearInterval = (handle: unknown) => {
    (handle as FakeInterval).cleared = true;
  };
  return intervals;
}
function tick(intervals: FakeInterval[], rounds: number): void {
  for (let r = 0; r < rounds; r++) {
    for (const rec of intervals) {
      if (!rec.cleared) rec.cb();
    }
  }
}

function stageSpawnErrorLog(stderr: string): {
  contentDir: string;
  projectDir: string;
  projectTarget: string;
  spawnErrorLogPath: string;
} {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'ok-ephemeral-stderr-'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(fixtureRoot, { recursive: true, force: true });
  });
  const home = join(fixtureRoot, 'home');
  const contentDir = join(fixtureRoot, 'notes');
  const brainTarget = join(fixtureRoot, 'project-target');
  const brainDir = join(fixtureRoot, 'project-link');
  mkdirSync(contentDir);
  mkdirSync(brainTarget);
  symlinkSync(brainTarget, brainDir, process.platform === 'win32' ? 'junction' : 'dir');
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  const brainHash = createHash('sha256').update(realpathSync.native(brainDir)).digest('hex');
  const logsDir = join(openKnowledgeUserHomeDir(home), 'logs', 'brains', brainHash);
  mkdirSync(logsDir, { recursive: true });
  const spawnErrorLogPath = join(logsDir, SPAWN_ERROR_LOG);
  writeFileSync(spawnErrorLogPath, `${formatSpawnAttemptHeader(new Date(), 42001)}${stderr}\n`);
  return { contentDir, projectDir: brainDir, projectTarget: brainTarget, spawnErrorLogPath };
}

async function loneFileStartFailure(
  env: EphemeralEnv,
  staged: { contentDir: string; projectDir: string },
): Promise<Error & { stderrTail?: string }> {
  env.deps.createEphemeralProjectDir = () => staged.projectDir;
  env.deps.readServerLock = () => null;
  env.deps.spawnLockPollDeadlineMs = 0;
  const wm = new WindowManager(env.deps);
  return wm
    .createEphemeralWindow({
      canonicalFilePath: join(staged.contentDir, 'todo.md'),
      contentDir: staged.contentDir,
      documentPath: 'todo.md',
    })
    .then(
      () => {
        throw new Error('the lone file opened although its server never bound a port');
      },
      (err: unknown) => err as Error & { stderrTail?: string },
    );
}

describe('createEphemeralWindow', () => {
  let env: EphemeralEnv;
  beforeEach(() => {
    env = buildEphemeralEnv();
  });

  test('spawns the ephemeral shape (--single-file + --brain-dir) and opens the doc', async () => {
    const wm = new WindowManager(env.deps);
    const ctx = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });

    expect(env.createTempCalls).toEqual([PARENT]);
    expect(env.spawnCalls).toHaveLength(1);
    expect(env.spawnCalls[0]).toMatchObject({
      contentDir: PARENT,
      singleFile: FILE,
      projectDir: '/tmp/ok-ephemeral-1',
      reactShellDistDir: '/fake/renderer',
    });

    expect(ctx.port).toBe(52001);
    expect(env.createWindowOpts[0]?.title).toBe('todo.md — OpenKnowledge');

    expect(ctx.ephemeral).toEqual({
      projectDir: '/tmp/ok-ephemeral-1',
      server: expect.objectContaining({ pid: 42001 }),
      lockDir: getLocalDir('/tmp/ok-ephemeral-1'),
      file: FILE,
    });

    env.windows[0]?.fireDomReady();
    expect(env.windows[0]?.sent.some((m) => m.channel === 'ok:deep-link')).toBe(false);
  });

  test('two `open-knowledge <samefile>` opens dedup to one server + one temp dir (C4); focus creates no temp dir', async () => {
    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    const second = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });

    expect(second).toBe(first);
    expect(env.spawnCalls).toHaveLength(1);
    expect(env.createTempCalls).toHaveLength(1);
    expect(env.windows).toHaveLength(1);
    expect(env.windows[0]?.focus).toHaveBeenCalledTimes(1);
  });

  test('case-insensitive spellings of one file reuse one server and one window', async ({
    skip,
  }) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-ephemeral-case-')));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const storedPath = join(root, 'CaseFile.md');
    const lowerPath = join(root, 'casefile.md');
    const upperPath = join(root, 'CASEFILE.md');
    writeFileSync(storedPath, '# Case file\n');
    if (!existsSync(lowerPath) || !existsSync(upperPath)) {
      skip('the test volume distinguishes filename case');
      return;
    }

    const lowerPlan = prepareSingleFileOpen(lowerPath);
    const upperPlan = prepareSingleFileOpen(upperPath);
    if (lowerPlan.mode !== 'ephemeral' || upperPlan.mode !== 'ephemeral') {
      throw new Error('expected ephemeral mode');
    }

    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: lowerPlan.canonicalFilePath,
      contentDir: lowerPlan.contentDir,
      documentPath: lowerPlan.path,
    });
    const second = await wm.createEphemeralWindow({
      canonicalFilePath: upperPlan.canonicalFilePath,
      contentDir: upperPlan.contentDir,
      documentPath: upperPlan.path,
    });

    expect(second).toBe(first);
    expect(env.spawnCalls).toHaveLength(1);
    expect(env.createTempCalls).toHaveLength(1);
    expect(env.windows).toHaveLength(1);
  });

  test('CONCURRENT `open-knowledge <samefile>` opens (TOCTOU) still dedup to one server + one temp dir', async () => {
    const wm = new WindowManager(env.deps);
    const [first, second] = await Promise.all([
      wm.createEphemeralWindow({
        canonicalFilePath: FILE,
        contentDir: PARENT,
        documentPath: 'todo.md',
      }),
      wm.createEphemeralWindow({
        canonicalFilePath: FILE,
        contentDir: PARENT,
        documentPath: 'todo.md',
      }),
    ]);

    expect(second).toBe(first);
    expect(env.spawnCalls).toHaveLength(1);
    expect(env.createTempCalls).toHaveLength(1);
    expect(env.windows).toHaveLength(1);
    expect(env.windows[0]?.focus).toHaveBeenCalledTimes(1);
    const third = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    expect(third).toBe(first);
    expect(env.spawnCalls).toHaveLength(1);
  });

  test('window close terminates the server THEN removes the temp dir (sequential)', async () => {
    const wm = new WindowManager(env.deps);
    await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });

    env.windows[0]?.fireClose();
    await wait(20);

    expect(env.killCalls).toContainEqual({ pid: 42001, signal: 'SIGTERM' });
    expect(env.removedDirs).toEqual(['/tmp/ok-ephemeral-1']);
    expect(env.effectLog).toEqual(['sigterm:42001', 'rm:/tmp/ok-ephemeral-1']);
  });

  test('a session folder that recorded its edits landed is removed on teardown', async () => {
    const sessionDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-ephemeral-wm-')));
    env.deps.createEphemeralProjectDir = () => sessionDir;
    env.deps.removeDir = async (dir) => {
      env.removedDirs.push(dir);
      await rmSync(dir, { recursive: true, force: true });
    };
    const wm = new WindowManager(env.deps);
    await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    await recordSingleFileSessionSettled(sessionDir, { warn: () => {} });

    env.windows[0]?.fireClose();
    await wait(20);

    expect(env.removedDirs).toEqual([sessionDir]);
    expect(existsSync(sessionDir)).toBe(false);
  });

  test('a session folder with no record that its edits landed is kept, and the file is named', async () => {
    const sessionDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-ephemeral-wm-')));
    const warn = vi.fn();
    env.deps.createEphemeralProjectDir = () => sessionDir;
    env.deps.log = { info: vi.fn(), warn, error: vi.fn() };
    let requestedPid: number | undefined;
    let cooperativeExited = false;
    const requestStop = vi.fn((pid: number) => {
      requestedPid = pid;
    });
    const spawn = env.deps.spawnSingleFileServer;
    if (!spawn) throw new Error('spawnSingleFileServer is not wired');
    env.deps.spawnSingleFileServer = async (opts) => {
      const server = await spawn(opts);
      return heldChild(env.deps, server.pid, server.readExit, {
        mode: 'parent-ipc',
        request: async () => requestStop(server.pid),
      });
    };
    const wm = new WindowManager(env.deps);
    try {
      await wm.createEphemeralWindow({
        canonicalFilePath: FILE,
        contentDir: PARENT,
        documentPath: 'todo.md',
      });

      let elapsed = 0;
      const began = Date.now();
      const cooperativeExitAt = (RESTART_SIGTERM_GRACE_MS + DEFAULT_SIGTERM_GRACE_MS) / 2;
      const originalTimer = env.deps.setTimeout;
      const now = vi.spyOn(Date, 'now').mockImplementation(() => began + elapsed);
      env.deps.setTimeout = (cb, ms) => {
        elapsed += ms;
        if (requestedPid !== undefined && elapsed >= cooperativeExitAt) {
          env.killServer(requestedPid);
          cooperativeExited = true;
        }
        cb();
        return null;
      };
      try {
        env.windows[0]?.fireClose();
        await wm.drainEphemeralSessions();
      } finally {
        now.mockRestore();
        env.deps.setTimeout = originalTimer;
      }

      expect(requestStop).toHaveBeenCalledExactlyOnceWith(42001);
      expect(cooperativeExited).toBe(true);
      expect(env.killCalls).toEqual([]);
      expect(env.removedDirs).toEqual([]);
      expect(existsSync(sessionDir)).toBe(true);
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ outcome: 'kept-unsettled' }),
        expect.stringContaining(FILE),
      );
    } finally {
      rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  test('startup failure drains its owned child and keeps unsettled session bytes', async () => {
    const sessionDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-ephemeral-start-stop-')));
    onTestFinished(() => rmSync(sessionDir, { recursive: true, force: true }));
    const pending = join(sessionDir, 'pending-session.bin');
    const bytes = Buffer.from([0, 255, 13, 10, 42]);
    writeFileSync(pending, bytes);
    env.deps.createEphemeralProjectDir = () => sessionDir;
    env.deps.removeDir = async (dir) => {
      env.removedDirs.push(dir);
      await rm(dir, { recursive: true, force: true });
    };
    env.publishLock = false;
    env.deps.spawnLockPollDeadlineMs = 0;
    const stopRequests: number[] = [];
    const spawn = env.deps.spawnSingleFileServer;
    if (spawn === undefined) throw new Error('spawnSingleFileServer is not wired');
    env.deps.spawnSingleFileServer = async (opts) => {
      const server = await spawn(opts);
      return Object.assign(server, {
        stopMode: 'parent-ipc' as const,
        requestStop: () => {
          stopRequests.push(server.pid);
          env.killServer(server.pid);
          return Promise.resolve();
        },
      });
    };
    const wm = new WindowManager(env.deps);

    await expect(
      wm.createEphemeralWindow({
        canonicalFilePath: FILE,
        contentDir: PARENT,
        documentPath: 'todo.md',
      }),
    ).rejects.toMatchObject({ kind: 'spawn-lock-timeout' });

    expect(existsSync(sessionDir)).toBe(true);
    expect(readFileSync(pending)).toEqual(bytes);
    expect(stopRequests).toEqual([42001]);
    expect(env.killCalls).toEqual([]);
    expect(env.removedDirs).toEqual([]);
    expect(env.windows).toHaveLength(0);
  });

  test('an accepted hard kill without held exit keeps even a settled session', async () => {
    const sessionDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-ephemeral-held-exit-')));
    onTestFinished(() => rmSync(sessionDir, { recursive: true, force: true }));
    const pending = join(sessionDir, 'pending-session.bin');
    const bytes = Buffer.from([255, 0, 42, 13, 10]);
    writeFileSync(pending, bytes);
    env.deps.createEphemeralProjectDir = () => sessionDir;
    env.deps.removeDir = async (dir) => {
      env.removedDirs.push(dir);
      await rm(dir, { recursive: true, force: true });
    };
    env.deps.killProbe = (pid, signal) => {
      env.killCalls.push({ pid, signal });
    };
    const stopRequests: number[] = [];
    const spawn = env.deps.spawnSingleFileServer;
    if (spawn === undefined) throw new Error('spawnSingleFileServer is not wired');
    env.deps.spawnSingleFileServer = async (opts) => {
      const server = await spawn(opts);
      return Object.assign(server, {
        stopMode: 'parent-ipc' as const,
        requestStop: () => {
          stopRequests.push(server.pid);
          return Promise.resolve();
        },
      });
    };
    const wm = new WindowManager(env.deps);
    const opened = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    expect(await recordSingleFileSessionSettled(sessionDir, { warn: () => {} })).toBe(true);
    let elapsed = 0;
    const began = Date.now();
    const now = vi.spyOn(Date, 'now').mockImplementation(() => began + elapsed);
    onTestFinished(() => now.mockRestore());
    env.deps.setTimeout = (callback, ms) => {
      elapsed += ms;
      callback();
      return null;
    };

    env.windows[0]?.fireClose();
    await wm.drainEphemeralSessions();

    expect(existsSync(sessionDir)).toBe(true);
    expect(readFileSync(pending)).toEqual(bytes);
    expect(opened.ephemeral?.server.readExit()).toBeNull();
    expect(elapsed).toBe(DEFAULT_SIGTERM_GRACE_MS);
    expect(stopRequests).toEqual([42001]);
    expect(env.killCalls).toEqual([{ pid: 42001, signal: 'SIGKILL' }]);
    expect(env.removedDirs).toEqual([]);
  });

  test.each([true, false])(
    'a delayed held SIGKILL exit removes only a settled session (settled=%s)',
    async (settled) => {
      const owned = await startHeldIpcChild('SIGKILL');
      const sessionDir = realpathSync.native(
        mkdtempSync(join(tmpdir(), 'ok-ephemeral-delayed-kill-')),
      );
      onTestFinished(() => rmSync(sessionDir, { recursive: true, force: true }));
      const pending = join(sessionDir, 'pending-session.bin');
      const bytes = Buffer.from([0, 255, 42, 13, 10]);
      writeFileSync(pending, bytes);
      const signals = vi.spyOn(owned.child, 'kill');
      onTestFinished(() => signals.mockRestore());
      const warn = vi.fn();
      env.deps.log = { info: vi.fn(), warn, error: vi.fn() };
      env.deps.createEphemeralProjectDir = () => sessionDir;
      env.deps.removeDir = async (dir) => {
        env.removedDirs.push(dir);
        await rm(dir, { recursive: true, force: true });
      };
      env.deps.isProcessAlive = (pid) => pid === owned.pid && owned.readExit() === null;
      env.deps.readServerLock = () => ({
        pid: owned.pid,
        hostname: 'testhost',
        port: 52001,
        startedAt: '2026-06-05T00:00:00.000Z',
        worktreeRoot: sessionDir,
        kind: 'interactive',
        capabilities: ['ws'],
      });
      const stopRequests: number[] = [];
      const exitAtKill: Array<ReturnType<SpawnedServer['readExit']>> = [];
      let hardKillRequested = false;
      env.deps.spawnSingleFileServer = async (opts) => {
        env.spawnCalls.push(opts);
        const server = heldChildServer(owned.child, owned.pid, owned.readExit, {
          mode: 'parent-ipc',
          request: async () => {
            stopRequests.push(owned.pid);
          },
        });
        return {
          ...server,
          signal: (signal) => {
            server.signal(signal);
            if (signal === 'SIGKILL') {
              exitAtKill.push(owned.readExit());
              hardKillRequested = true;
            }
          },
        };
      };
      const wm = new WindowManager(env.deps);
      await wm.createEphemeralWindow({
        canonicalFilePath: FILE,
        contentDir: PARENT,
        documentPath: 'todo.md',
      });
      if (settled)
        expect(await recordSingleFileSessionSettled(sessionDir, { warn: () => {} })).toBe(true);
      expect(owned.readExit()).toBeNull();
      let elapsed = 0;
      const began = Date.now();
      const now = vi.spyOn(Date, 'now').mockImplementation(() => began + elapsed);
      onTestFinished(() => now.mockRestore());
      env.deps.setTimeout = (callback, ms) => {
        const resume = () => {
          elapsed += ms;
          callback();
        };
        if (hardKillRequested) void owned.joined.then(resume, resume);
        else resume();
        return null;
      };

      env.windows[0]?.fireClose();
      await wm.drainEphemeralSessions();
      await owned.joined;

      expect(stopRequests).toEqual([owned.pid]);
      expect(signals).toHaveBeenCalledExactlyOnceWith('SIGKILL');
      expect(exitAtKill).toEqual([null]);
      expect(owned.readExit()).toEqual({ code: null, signal: 'SIGKILL' });
      expect(elapsed).toBeLessThanOrEqual(DEFAULT_SIGTERM_GRACE_MS);
      if (settled) {
        expect(env.removedDirs).toEqual([sessionDir]);
        expect(existsSync(sessionDir)).toBe(false);
      } else {
        expect(env.removedDirs).toEqual([]);
        expect(readFileSync(pending)).toEqual(bytes);
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ outcome: 'kept-unsettled' }),
          expect.stringContaining(FILE),
        );
      }
    },
  );

  test('a native stop delivery failure names its brain and still joins the live held child', async () => {
    const owned = await startHeldIpcChild();
    await owned.disconnect();
    expect(owned.child.connected).toBe(false);
    expect(owned.readExit()).toBeNull();
    const sessionDir = realpathSync.native(
      mkdtempSync(join(tmpdir(), 'ok-ephemeral-native-stop-')),
    );
    onTestFinished(() => rmSync(sessionDir, { recursive: true, force: true }));
    const warn = vi.fn();
    const signals = vi.spyOn(owned.child, 'kill');
    onTestFinished(() => signals.mockRestore());
    env.deps.log = { info: vi.fn(), warn, error: vi.fn() };
    env.deps.createEphemeralProjectDir = () => sessionDir;
    env.deps.removeDir = async (dir) => {
      env.removedDirs.push(dir);
      await rm(dir, { recursive: true, force: true });
    };
    env.deps.setTimeout = (callback, ms) => setTimeout(callback, ms);
    env.deps.isProcessAlive = (pid) => pid === owned.pid && owned.readExit() === null;
    env.deps.readServerLock = () => ({
      pid: owned.pid,
      hostname: 'testhost',
      port: 52001,
      startedAt: '2026-06-05T00:00:00.000Z',
      worktreeRoot: sessionDir,
      kind: 'interactive',
      capabilities: ['ws'],
    });
    const request = singleFileParentStop(owned.child, () => owned.readExit() !== null);
    let releasedAfterDelivery: Promise<void> | undefined;
    env.deps.spawnSingleFileServer = async (opts) => {
      env.spawnCalls.push(opts);
      return heldChildServer(owned.child, owned.pid, owned.readExit, {
        mode: 'parent-ipc',
        request: () => {
          const pending = request();
          releasedAfterDelivery = pending.then(
            () => undefined,
            () => owned.release(),
          );
          void releasedAfterDelivery.catch(() => undefined);
          return pending;
        },
      });
    };
    const wm = new WindowManager(env.deps);
    await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    expect(await recordSingleFileSessionSettled(sessionDir, { warn: () => {} })).toBe(true);

    env.windows[0]?.fireClose();
    await wm.drainEphemeralSessions();
    await releasedAfterDelivery;

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'desktop-spawned-server-stop-failed',
        code: 'ERR_IPC_CHANNEL_CLOSED',
        pid: owned.pid,
        projectPath: sessionDir,
      }),
      expect.any(String),
    );
    expect(owned.readExit()).toEqual({ code: 0, signal: null });
    expect(signals).not.toHaveBeenCalled();
    expect(env.removedDirs).toEqual([sessionDir]);
    expect(existsSync(sessionDir)).toBe(false);
  });

  test('a spawn-lock timeout SIGTERMs the orphan AND removes the temp dir, then throws', async () => {
    env.publishLock = false;
    env.deps.spawnLockPollDeadlineMs = 0;
    const wm = new WindowManager(env.deps);

    await expect(
      wm.createEphemeralWindow({
        canonicalFilePath: FILE,
        contentDir: PARENT,
        documentPath: 'todo.md',
      }),
    ).rejects.toThrow(/did not bind a port/);

    expect(env.killCalls).toContainEqual({ pid: 42001, signal: 'SIGTERM' });
    expect(env.removedDirs).toEqual(['/tmp/ok-ephemeral-1']);
    expect(env.windows).toHaveLength(0);
  });

  test('ephemeral cleanup preserves the user-namespace stderr tail', async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'ok-ephemeral-stderr-'));
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(fixtureRoot, { recursive: true, force: true });
    });
    const home = join(fixtureRoot, 'home');
    const contentDir = join(fixtureRoot, 'notes');
    const brainTarget = join(fixtureRoot, 'project-target');
    const brainDir = join(fixtureRoot, 'project-link');
    mkdirSync(contentDir);
    mkdirSync(brainTarget);
    symlinkSync(brainTarget, brainDir, process.platform === 'win32' ? 'junction' : 'dir');
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const brainHash = createHash('sha256').update(realpathSync.native(brainDir)).digest('hex');
    const logsDir = join(openKnowledgeUserHomeDir(home), 'logs', 'brains', brainHash);
    mkdirSync(logsDir, { recursive: true });
    expect(await recordSingleFileSessionSettled(brainDir, { warn: () => {} })).toBe(true);
    const stderr = 'Error: ephemeral server failed before binding';
    const spawnErrorLogPath = join(logsDir, SPAWN_ERROR_LOG);
    writeFileSync(spawnErrorLogPath, `${formatSpawnAttemptHeader(new Date(), 42001)}${stderr}\n`);
    env.deps.createEphemeralProjectDir = () => brainDir;
    env.deps.spawnSingleFileServer = async () =>
      heldChild(env.deps, 42001, () => ({ code: 1, signal: null }));
    env.deps.readServerLock = () => null;
    env.deps.spawnLockPollDeadlineMs = 0;
    env.deps.removeDir = async (dir) => {
      env.removedDirs.push(dir);
      await rm(dir, { recursive: true, force: true });
      await rm(brainTarget, { recursive: true, force: true });
    };

    const wm = new WindowManager(env.deps);
    await expect(
      wm.createEphemeralWindow({
        canonicalFilePath: join(contentDir, 'todo.md'),
        contentDir,
        documentPath: 'todo.md',
      }),
    ).rejects.toMatchObject({
      kind: 'spawn-lock-timeout',
      exitCode: 1,
      stderrTail: stderr,
      message: expect.stringContaining('--- stderr ---'),
    });
    expect(env.removedDirs).toEqual([brainDir]);
    expect(existsSync(brainDir)).toBe(false);
    expect(existsSync(brainTarget)).toBe(false);
    expect(existsSync(spawnErrorLogPath)).toBe(true);
    expect(env.windows).toHaveLength(0);
  });

  test("a still-running child's startup output is shown but not labelled as the cause", async () => {
    const stderr = 'listening soon; warming the search index';
    const staged = stageSpawnErrorLog(stderr);
    env.deps.spawnSingleFileServer = async () => heldChild(env.deps, 42001);

    const failure = await loneFileStartFailure(env, staged);

    expect(failure.stderrTail).toBe(stderr);
    expect(failure.message).toContain(stderr);
    expect(failure.message).not.toContain('--- stderr ---');
  });

  test('a long startup output is cut to its end', async () => {
    const stderr = `${'still starting\n'.repeat(1000)}Error: the last line names the failure`;
    const staged = stageSpawnErrorLog(stderr);
    env.deps.spawnSingleFileServer = async () =>
      heldChild(env.deps, 42001, () => ({ code: 1, signal: null }));

    const failure = await loneFileStartFailure(env, staged);

    expect(failure.stderrTail?.length).toBeLessThan(stderr.length);
    expect(failure.stderrTail?.endsWith(stderr.slice(-200))).toBe(true);
  });

  test('a live child that binds after the startup deadline is not SIGTERMd', async () => {
    env.publishLock = false;
    env.deps.setTimeout = (cb: () => void) => {
      cb();
      return null;
    };
    const spawnedAt = Date.now();
    const BINDS_AFTER_MS = 150;
    env.deps.readServerLock = () =>
      Date.now() - spawnedAt >= BINDS_AFTER_MS
        ? {
            pid: 42001,
            hostname: 'testhost',
            port: 52001,
            startedAt: '2026-06-05T00:00:00.000Z',
            worktreeRoot: '/tmp/ok-ephemeral-1',
            kind: 'interactive',
            capabilities: ['ws'],
          }
        : null;
    env.deps.spawnLockPollDeadlineMs = 5;
    env.deps.spawnLockProgressDeadlineMs = 30_000;

    const wm = new WindowManager(env.deps);
    await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });

    expect(env.windows).toHaveLength(1);
    expect(env.killCalls).toEqual([]);
    expect(env.removedDirs).toEqual([]);
  });

  test('a slow child killed by our own SIGTERM is not reported as having crashed', async () => {
    env.publishLock = false;
    env.deps.spawnLockPollDeadlineMs = 0;

    let exitRecord: { code: number | null; signal: string | null } | null = null;
    const recordingKill = env.deps.killProbe;
    env.deps.killProbe = (pid, signal) => {
      recordingKill(pid, signal);
      if (signal === 'SIGTERM') exitRecord = { code: null, signal: 'SIGTERM' };
    };
    env.deps.spawnSingleFileServer = async () => heldChild(env.deps, 42001, () => exitRecord);

    const wm = new WindowManager(env.deps);
    const err = await wm
      .createEphemeralWindow({
        canonicalFilePath: FILE,
        contentDir: PARENT,
        documentPath: 'todo.md',
      })
      .then(
        () => null,
        (e: unknown) => e as Error,
      );

    expect(err?.message).toMatch(/did not bind a port/);
    expect(err?.message).not.toMatch(/killed by SIGTERM/);
    expect(err?.message).not.toMatch(/exited before binding/);
    expect(env.killCalls).toContainEqual({ pid: 42001, signal: 'SIGTERM' });
    expect(env.removedDirs).toEqual(['/tmp/ok-ephemeral-1']);
  });

  test('a spawn failure removes the temp dir before rethrowing (no leak)', async () => {
    env.deps.spawnSingleFileServer = async () => {
      throw Object.assign(new Error('spawn boom'), { kind: 'spawn-error' });
    };
    const wm = new WindowManager(env.deps);

    await expect(
      wm.createEphemeralWindow({
        canonicalFilePath: FILE,
        contentDir: PARENT,
        documentPath: 'todo.md',
      }),
    ).rejects.toThrow('spawn boom');
    expect(env.removedDirs).toEqual(['/tmp/ok-ephemeral-1']);
  });

  test('a renderer-load failure reaps the spawned server + temp dir and destroys the window', async () => {
    env.deps.createLoneFileWindow = (opts) => {
      env.createWindowOpts.push({ title: opts.title });
      const w = makeWindow();
      w.loadURL = vi.fn(() => Promise.reject(new Error('renderer load boom')));
      env.windows.push(w);
      return { window: w, loaded: w.loadURL('ok-app://localhost/') };
    };
    const wm = new WindowManager(env.deps);

    await expect(
      wm.createEphemeralWindow({
        canonicalFilePath: FILE,
        contentDir: PARENT,
        documentPath: 'todo.md',
      }),
    ).rejects.toThrow('renderer load boom');

    expect(env.killCalls).toContainEqual({ pid: 42001, signal: 'SIGTERM' });
    expect(env.removedDirs).toEqual(['/tmp/ok-ephemeral-1']);
    expect(env.windows[0]?.destroy).toHaveBeenCalled();
    expect(env.killCalls.filter((k) => k.signal === 'SIGTERM')).toHaveLength(1);
    const failed = env.windows[0];
    if (!failed) throw new Error('window was never created');
    expect(wm.getContextForBrowserWindow(failed)).toBeUndefined();
  });

  test('an ephemeral window resolves to its content dir while its renderer loads', async () => {
    let releaseLoad: (() => void) | undefined;
    env.deps.createLoneFileWindow = (opts) => {
      env.createWindowOpts.push({ title: opts.title });
      const w = makeWindow();
      w.loadURL = vi.fn(() => {
        const { promise, resolve } = Promise.withResolvers<void>();
        releaseLoad = resolve;
        return promise;
      });
      env.windows.push(w);
      return { window: w, loaded: w.loadURL('ok-app://localhost/') };
    };

    const wm = new WindowManager(env.deps);
    const pending = wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    await vi.waitFor(() => {
      expect(releaseLoad).toBeDefined();
    });

    const loading = env.windows[0];
    if (!loading) throw new Error('window was never created');
    expect(wm.getContextForBrowserWindow(loading)?.projectPath).toBe(PARENT);
    expect(wm.getEphemeralIdentityForWindow(loading)).toEqual({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });

    releaseLoad?.();
    expect(wm.getContextForBrowserWindow(loading)).toBe(await pending);
  });

  test("the 'closed' ownership guard makes teardown single-pass", async () => {
    const wm = new WindowManager(env.deps);
    await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });

    env.windows[0]?.fireClose();
    await wait(20);
    env.windows[0]?.fireClose();
    await wait(20);

    expect(env.killCalls.filter((k) => k.signal === 'SIGTERM')).toHaveLength(1);
    expect(env.removedDirs).toEqual(['/tmp/ok-ephemeral-1']);
  });

  test('closing the window after its ephemeral server exited signals nothing to the reused pid', async () => {
    let exit: { code: number | null; signal: string | null } | null = null;
    const handleSignals: NodeJS.Signals[] = [];
    const requestStop = vi.fn(async () => {});
    const spawn = env.deps.spawnSingleFileServer;
    if (!spawn) throw new Error('spawnSingleFileServer is not wired');
    env.deps.spawnSingleFileServer = async (opts) => ({
      ...(await spawn(opts)),
      readExit: () => exit,
      stopMode: 'parent-ipc',
      requestStop,
      signal: (signal) => {
        handleSignals.push(signal);
      },
    });
    const wm = new WindowManager(env.deps);
    await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    exit = { code: 1, signal: null };

    env.windows[0]?.fireClose();
    await wm.drainEphemeralSessions();

    expect(requestStop).not.toHaveBeenCalled();
    expect(handleSignals).toEqual([]);
    expect(pidSignalsSent()).toEqual([]);
    expect(env.removedDirs).toEqual(['/tmp/ok-ephemeral-1']);
  });

  test('stopAllOwnedServers reaps an open ephemeral session (server + temp dir)', async () => {
    const wm = new WindowManager(env.deps);
    await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });

    await wm.stopAllOwnedServers();

    expect(env.killCalls).toContainEqual({ pid: 42001, signal: 'SIGTERM' });
    expect(env.removedDirs).toEqual(['/tmp/ok-ephemeral-1']);
  });

  test('signalStopAllOwnedServers (before-quit-for-update) SIGTERMs the lone file server', async () => {
    const wm = new WindowManager(env.deps);
    await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });

    wm.signalStopAllOwnedServers();

    expect(env.killCalls).toContainEqual({ pid: 42001, signal: 'SIGTERM' });
  });

  test('requires the ephemeral deps to be wired', async () => {
    const partial = buildEphemeralEnv();
    partial.deps.createEphemeralProjectDir = undefined;
    const wm = new WindowManager(partial.deps);
    await expect(
      wm.createEphemeralWindow({
        canonicalFilePath: FILE,
        contentDir: PARENT,
        documentPath: 'todo.md',
      }),
    ).rejects.toThrow(/requires createEphemeralProjectDir/);
  });

  test('re-open after the ephemeral server dies spawns a FRESH live session, not the dead one', async () => {
    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    expect(env.spawnCalls).toHaveLength(1);
    const deadApiOrigin = first.apiOrigin;
    const deadPid = first.ephemeral?.server.pid;
    expect(deadPid).toBeDefined();

    env.killServer(deadPid as number);

    const second = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    await wait(20);

    expect(env.spawnCalls).toHaveLength(2);
    expect(second.apiOrigin).not.toBe(deadApiOrigin);
    expect(second.ephemeral?.server.pid).not.toBe(deadPid);
    expect(wm.getWindowFor(FILE)?.apiOrigin).toBe(second.apiOrigin);
    expect(env.removedDirs).toContain(first.ephemeral?.projectDir);
  });

  test('a live re-open still focus-dedups (server-liveness gate does not break the healthy path)', async () => {
    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    const second = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    expect(second).toBe(first);
    expect(env.spawnCalls).toHaveLength(1);
    expect(env.removedDirs).toEqual([]);
    expect(env.windows[0]?.focus).toHaveBeenCalledTimes(1);
  });

  test('reopening a lone file behind other windows brings it forward and activates the app', async () => {
    const activateApp = vi.fn(() => {});
    const wm = new WindowManager({ ...env.deps, activateApp });
    await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    const window = env.windows[0];
    if (window === undefined) throw new Error('the lone file opened no window');
    window.isFocused = () => false;
    activateApp.mockClear();

    await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });

    expect(window.focus).toHaveBeenCalledOnce();
    expect(activateApp).toHaveBeenCalledOnce();
  });

  test('reopening a lone file whose window is already frontmost focuses it without activating the app', async () => {
    const activateApp = vi.fn(() => {});
    const wm = new WindowManager({ ...env.deps, activateApp });
    await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    const window = env.windows[0];
    if (window === undefined) throw new Error('the lone file opened no window');
    window.isFocused = () => true;
    activateApp.mockClear();

    await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });

    expect(window.focus).toHaveBeenCalledOnce();
    expect(activateApp).not.toHaveBeenCalled();
  });

  test('exit-watch reaps the dead server temp dir but keeps the window in the restore set', async () => {
    const intervals = wireIntervalTimers(env.deps);
    const wm = new WindowManager(env.deps);
    const ctx = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    const pid = ctx.ephemeral?.server.pid as number;
    expect(wm.getWindowFor(FILE)).toBe(ctx);

    tick(intervals, 1);
    expect(wm.getWindowFor(FILE)).toBe(ctx);
    expect(env.removedDirs).toEqual([]);

    env.killServer(pid);
    tick(intervals, 1);
    await wait(20);
    expect(env.removedDirs).toContain(ctx.ephemeral?.projectDir);

    expect(wm.getWindowFor(FILE)).toBe(ctx);
    expect(wm.getBrainContexts()).toContain(ctx);

    const rmCount = env.removedDirs.length;
    tick(intervals, 3);
    await wait(20);
    expect(env.removedDirs).toHaveLength(rmCount);
  });

  test('a server mid-graceful-shutdown (lock draining, pid still alive) is treated as dead on re-open', async () => {
    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    expect(env.spawnCalls).toHaveLength(1);

    const lockDir = first.ephemeral?.lockDir as string;
    const realReader = env.deps.readServerLock as NonNullable<WindowManagerDeps['readServerLock']>;
    const original = realReader(lockDir) as ServerLockMetadataLike;
    env.deps.readServerLock = (dir) =>
      dir === lockDir ? { ...original, draining: true } : realReader(dir);

    const second = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    await wait(20);
    expect(env.spawnCalls).toHaveLength(2);
    expect(second).not.toBe(first);
  });

  test('a dead pid whose lock was never cleaned up (SIGKILL) is treated as dead on re-open', async () => {
    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    const lockDir = first.ephemeral?.lockDir as string;
    const realReader = env.deps.readServerLock as NonNullable<WindowManagerDeps['readServerLock']>;
    const stale = realReader(lockDir) as ServerLockMetadataLike;

    env.killServer(first.ephemeral?.server.pid as number);
    env.deps.readServerLock = (dir) => (dir === lockDir ? stale : realReader(dir));

    const second = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    await wait(20);
    expect(env.spawnCalls).toHaveLength(2);
    expect(second).not.toBe(first);
  });

  test('a stale exit-watch from a superseded session does not act on the fresh re-open', async () => {
    const intervals = wireIntervalTimers(env.deps);
    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    env.killServer(first.ephemeral?.server.pid as number);
    const second = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    await wait(20);
    expect(second).not.toBe(first);
    expect(wm.getWindowFor(FILE)).toBe(second);

    const rmBefore = env.removedDirs.length;
    tick(intervals, 1);
    expect(wm.getWindowFor(FILE)).toBe(second);
    expect(intervals[0]?.cleared).toBe(true);
    expect(intervals[1]?.cleared).toBe(false);
    expect(env.removedDirs).toHaveLength(rmBefore);
  });

  test('exit-watch stops once the window closes (no invalidation churn on a closed window)', async () => {
    const intervals = wireIntervalTimers(env.deps);
    const wm = new WindowManager(env.deps);
    await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });

    env.windows[0]?.fireClose();
    await wait(20);
    expect(intervals[0]?.cleared).toBe(true);
    const rmAfterClose = env.removedDirs.length;
    const sigtermsAfterClose = env.killCalls.filter((k) => k.signal === 'SIGTERM').length;

    tick(intervals, 10);
    await wait(20);
    expect(env.removedDirs).toHaveLength(rmAfterClose);
    expect(env.killCalls.filter((k) => k.signal === 'SIGTERM')).toHaveLength(sigtermsAfterClose);
  });

  test('closing the stale window after dedup-repair does not tear down the live replacement', async () => {
    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    env.killServer(first.ephemeral?.server.pid as number);
    const second = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    await wait(20);
    expect(second).not.toBe(first);
    expect(wm.getWindowFor(FILE)).toBe(second);

    env.windows[0]?.fireClose();
    await wait(20);

    expect(wm.getWindowFor(FILE)).toBe(second);
    expect(env.removedDirs).not.toContain(second.ephemeral?.projectDir);
    expect(env.killCalls.filter((k) => k.pid === second.ephemeral?.server.pid)).toEqual([]);
  });
});

describe('ephemeral keepalive lifecycle', () => {
  let env: EphemeralEnv;
  beforeEach(() => {
    env = buildEphemeralEnv();
  });

  function makeKeepaliveMock() {
    const calls: Array<{ lockDir: string }> = [];
    const handles: Array<{ closed: boolean }> = [];
    const create = vi.fn((opts: { lockDir: string }) => {
      calls.push(opts);
      const handle = { closed: false };
      handles.push(handle);
      return {
        close: () => {
          handle.closed = true;
        },
        isConnected: () => !handle.closed,
      };
    });
    return { create, calls, handles };
  }

  test('opens a keepalive against the ephemeral lock when the window mounts', async () => {
    const ka = makeKeepaliveMock();
    env.deps.createKeepalive = ka.create as unknown as WindowManagerDeps['createKeepalive'];
    const wm = new WindowManager(env.deps);
    const ctx = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });

    expect(ka.calls).toHaveLength(1);
    expect(ka.calls[0]?.lockDir).toBe(getLocalDir('/tmp/ok-ephemeral-1'));
    expect(ka.calls[0]?.lockDir).toBe(ctx.ephemeral?.lockDir);
    expect(ka.handles[0]?.closed).toBe(false);
  });

  test('the keepalive is open before the renderer starts loading', async () => {
    const ka = makeKeepaliveMock();
    env.deps.createKeepalive = ka.create;
    const keepalivesAtLoad: number[] = [];
    env.deps.createLoneFileWindow = (opts) => {
      env.createWindowOpts.push({ title: opts.title });
      const w = makeWindow();
      w.loadURL = vi.fn(() => {
        keepalivesAtLoad.push(ka.calls.length);
        return Promise.resolve();
      });
      env.windows.push(w);
      return { window: w, loaded: w.loadURL('ok-app://localhost/') };
    };
    const wm = new WindowManager(env.deps);

    await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });

    expect(keepalivesAtLoad).toEqual([1]);
    expect(ka.calls).toHaveLength(1);
  });

  test('a renderer-load failure closes the keepalive it opened', async () => {
    const ka = makeKeepaliveMock();
    env.deps.createKeepalive = ka.create;
    env.deps.createLoneFileWindow = (opts) => {
      env.createWindowOpts.push({ title: opts.title });
      const w = makeWindow();
      w.loadURL = vi.fn(() => Promise.reject(new Error('renderer load boom')));
      env.windows.push(w);
      return { window: w, loaded: w.loadURL('ok-app://localhost/') };
    };
    const wm = new WindowManager(env.deps);

    await expect(
      wm.createEphemeralWindow({
        canonicalFilePath: FILE,
        contentDir: PARENT,
        documentPath: 'todo.md',
      }),
    ).rejects.toThrow('renderer load boom');

    expect(ka.calls).toHaveLength(1);
    expect(ka.handles.map((h) => h.closed)).toEqual([true]);
  });

  test('closes the keepalive when the window closes', async () => {
    const ka = makeKeepaliveMock();
    env.deps.createKeepalive = ka.create as unknown as WindowManagerDeps['createKeepalive'];
    const wm = new WindowManager(env.deps);
    await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    expect(ka.handles[0]?.closed).toBe(false);

    env.windows[0]?.fireClose();
    await wait(20);
    expect(ka.handles[0]?.closed).toBe(true);
  });

  test('re-open after the server died replaces the keepalive (old closed, fresh open)', async () => {
    const ka = makeKeepaliveMock();
    env.deps.createKeepalive = ka.create as unknown as WindowManagerDeps['createKeepalive'];
    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    env.killServer(first.ephemeral?.server.pid as number);
    await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    await wait(20);

    expect(ka.calls).toHaveLength(2);
    expect(ka.handles[0]?.closed).toBe(true);
    expect(ka.handles[1]?.closed).toBe(false);
  });

  test('no createKeepalive dep → no keepalive opened (back-compat)', async () => {
    const wm = new WindowManager(env.deps);
    await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    expect(env.windows).toHaveLength(1);
  });

  test('exit-watch closes the keepalive when the server dies out-of-band', async () => {
    const ka = makeKeepaliveMock();
    env.deps.createKeepalive = ka.create as unknown as WindowManagerDeps['createKeepalive'];
    const intervals = wireIntervalTimers(env.deps);

    const wm = new WindowManager(env.deps);
    const ctx = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    expect(ka.handles[0]?.closed).toBe(false);

    env.killServer(ctx.ephemeral?.server.pid as number);
    tick(intervals, 1);
    await wait(20);

    expect(ka.handles[0]?.closed).toBe(true);
    expect(wm.getWindowFor(FILE)).toBe(ctx);
  });

  test('a re-open whose respawn fails still closes the dead session keepalive (no orphan loop)', async () => {
    const ka = makeKeepaliveMock();
    env.deps.createKeepalive = ka.create as unknown as WindowManagerDeps['createKeepalive'];
    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    expect(ka.handles[0]?.closed).toBe(false);

    env.killServer(first.ephemeral?.server.pid as number);
    env.deps.spawnSingleFileServer = async () => {
      throw Object.assign(new Error('spawn boom'), { kind: 'spawn-error' });
    };
    await expect(
      wm.createEphemeralWindow({
        canonicalFilePath: FILE,
        contentDir: PARENT,
        documentPath: 'todo.md',
      }),
    ).rejects.toThrow('spawn boom');

    expect(ka.handles[0]?.closed).toBe(true);
    expect(ka.calls).toHaveLength(1);
  });
});

describe('restartEphemeralServer', () => {
  let env: EphemeralEnv;
  beforeEach(() => {
    env = buildEphemeralEnv();
  });

  const identityOf = (wm: WindowManager, win: BrowserWindowLike): EphemeralOpenIdentity => {
    const id = wm.getEphemeralIdentityForWindow(win);
    if (!id) throw new Error('expected an ephemeral identity for the window');
    return id;
  };

  test('dead server (no re-open): restart respawns a fresh session and retires the dead window', async () => {
    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    const deadPid = first.ephemeral?.server.pid as number;
    const deadOrigin = first.apiOrigin;
    const deadTempDir = first.ephemeral?.projectDir as string;

    env.killServer(deadPid);

    const outcome = await wm.restartEphemeralServer(identityOf(wm, first.window), first.window);
    await wait(20);

    expect(outcome).toEqual({ ok: true });
    expect(env.spawnCalls).toHaveLength(2);
    const live = wm.getWindowFor(FILE);
    assertOwnedFixtureContext(live, env.windows);
    expect(live).toBeDefined();
    expect(live).not.toBe(first);
    expect(live?.apiOrigin).not.toBe(deadOrigin);
    expect(env.windows[0]?.isDestroyed()).toBe(true);
    expect(env.removedDirs).toContain(deadTempDir);
    expect(live?.window.isDestroyed()).toBe(false);
  });

  test('live session (restart raced a healthy server): terminates it and respawns fresh — a restart must restart', async () => {
    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    const livePid = first.ephemeral?.server.pid as number;
    const liveTempDir = first.ephemeral?.projectDir as string;
    const liveOrigin = first.apiOrigin;

    const outcome = await wm.restartEphemeralServer(identityOf(wm, first.window), first.window);
    await wait(20);

    expect(outcome).toEqual({ ok: true });
    expect(env.spawnCalls).toHaveLength(2);
    expect(env.killCalls.some((k) => k.pid === livePid && k.signal === 'SIGTERM')).toBe(true);
    expect(env.removedDirs).toContain(liveTempDir);
    expect(env.windows[0]?.isDestroyed()).toBe(true);
    const live = wm.getWindowFor(FILE);
    assertOwnedFixtureContext(live, env.windows);
    expect(live).not.toBe(first);
    expect(live?.apiOrigin).not.toBe(liveOrigin);
    expect(live?.window.isDestroyed()).toBe(false);
  });

  test("ownership gate: a genuine orphan's restart converges onto the live sibling without killing it", async () => {
    const wm = new WindowManager(env.deps);
    const orphan = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    const orphanClose = vi.fn();
    (env.windows[0] as FakeWindow).close = orphanClose as unknown as FakeWindow['close'];

    env.killServer(orphan.ephemeral?.server.pid as number);
    const live = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    await wait(20);
    const livePid = live.ephemeral?.server.pid as number;
    expect(wm.getWindowFor(FILE)).toBe(live);
    expect(orphanClose).toHaveBeenCalled();
    expect(wm.getEphemeralIdentityForWindow(orphan.window)).toBeDefined();

    orphanClose.mockClear();
    const spawnsBefore = env.spawnCalls.length;
    const outcome = await wm.restartEphemeralServer(identityOf(wm, orphan.window), orphan.window);
    await wait(20);

    expect(outcome).toEqual({ ok: true });
    expect(env.spawnCalls).toHaveLength(spawnsBefore);
    expect(env.killCalls.some((k) => k.pid === livePid)).toBe(false);
    expect(wm.getWindowFor(FILE)).toBe(live);
    expect(orphanClose).toHaveBeenCalled();
  });

  test('the retire sweep closes EVERY stale window in one pass (stale.length > 1)', async () => {
    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    const firstClose = vi.fn();
    (env.windows[0] as FakeWindow).close = firstClose as unknown as FakeWindow['close'];
    env.killServer(first.ephemeral?.server.pid as number);

    const second = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    await wait(20);
    const secondClose = vi.fn();
    (env.windows[1] as FakeWindow).close = secondClose as unknown as FakeWindow['close'];
    env.killServer(second.ephemeral?.server.pid as number);
    firstClose.mockClear();
    secondClose.mockClear();

    const third = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    await wait(20);

    expect(wm.getWindowFor(FILE)).toBe(third);
    expect(firstClose).toHaveBeenCalled();
    expect(secondClose).toHaveBeenCalled();
    assertOwnedFixtureContext(third, env.windows);
    expect(third.window.isDestroyed()).toBe(false);
  });

  test('re-open after server death auto-retires the dead window (converges to one)', async () => {
    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    env.killServer(first.ephemeral?.server.pid as number);

    const reopened = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    await wait(20);

    expect(reopened).not.toBe(first);
    expect(env.spawnCalls).toHaveLength(2);
    expect(env.windows[0]?.isDestroyed()).toBe(true);
    assertOwnedFixtureContext(reopened, env.windows);
    expect(reopened.window.isDestroyed()).toBe(false);
    expect(wm.getWindowFor(FILE)).toBe(reopened);
    expect(wm.getEphemeralIdentityForWindow(first.window)).toBeUndefined();
    expect(wm.getEphemeralIdentityForWindow(reopened.window)).toBeDefined();
  });

  test('re-open then all servers die: restart respawns once and retires every stale window', async () => {
    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    env.killServer(first.ephemeral?.server.pid as number);
    const reopened = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    await wait(20);
    expect(env.windows[0]?.isDestroyed()).toBe(true);

    env.killServer(reopened.ephemeral?.server.pid as number);

    const outcome = await wm.restartEphemeralServer(
      identityOf(wm, reopened.window),
      reopened.window,
    );
    await wait(20);

    expect(outcome).toEqual({ ok: true });
    expect(env.spawnCalls).toHaveLength(3);
    expect(env.windows[1]?.isDestroyed()).toBe(true);
    const live = wm.getWindowFor(FILE);
    assertOwnedFixtureContext(live, env.windows);
    expect(live?.window.isDestroyed()).toBe(false);
    expect(wm.getEphemeralIdentityForWindow(reopened.window)).toBeUndefined();
    expect(live && wm.getEphemeralIdentityForWindow(live.window)).toBeDefined();
  });

  test('respawn failure: returns {ok:false} and leaves the originating window open', async () => {
    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    const identity = identityOf(wm, first.window);
    env.killServer(first.ephemeral?.server.pid as number);
    env.deps.spawnSingleFileServer = async () => {
      throw Object.assign(new Error('spawn boom'), { kind: 'spawn-error' });
    };

    const outcome = await wm.restartEphemeralServer(identity, first.window);

    expect(outcome).toEqual({ ok: false, reason: 'other' });
    expect(env.windows[0]?.isDestroyed()).toBe(false);
  });

  test('getEphemeralIdentityForWindow: present for an ephemeral window, absent for others, cleared on close', async () => {
    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });

    expect(wm.getEphemeralIdentityForWindow(first.window)).toEqual({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    const strangerWindow = makeWindow();
    expect(wm.getEphemeralIdentityForWindow(strangerWindow)).toBeUndefined();

    assertOwnedFixtureContext(first, env.windows);
    first.window.fireClose();
    await wait(20);
    expect(wm.getEphemeralIdentityForWindow(first.window)).toBeUndefined();
  });
});

describe('spawn-wait heartbeat (the contract the smoke stall bound relies on)', () => {
  test('narrates progress at least every SPAWN_WAIT_HEARTBEAT_MS while the lock is pending', async () => {
    const env = buildEphemeralEnv();
    const wm = new WindowManager(env.deps);
    const lines: { event: string; atMs: number }[] = [];
    let clock = 1_000_000;
    let flushes = 0;
    env.deps.flushLog = () => {
      flushes += 1;
    };
    env.deps.log = {
      info: (obj: Record<string, unknown>) => {
        if (typeof obj.event === 'string') lines.push({ event: obj.event, atMs: clock });
      },
      warn: () => {},
      error: () => {},
      debug: () => {},
    } as unknown as WindowManagerDeps['log'];
    const realNow = Date.now;
    Date.now = () => clock;
    env.deps.setTimeout = ((cb: () => void) => {
      clock += 50;
      cb();
      return null;
    }) as unknown as WindowManagerDeps['setTimeout'];
    env.deps.spawnLockPollDeadlineMs = 60_000;
    const spawnAt = clock;
    env.deps.readServerLock = () =>
      clock - spawnAt >= 22_000
        ? {
            pid: 4242,
            hostname: 'testhost',
            port: 51234,
            startedAt: '2026-06-05T00:00:00.000Z',
            worktreeRoot: '/tmp/ok-ephemeral-1',
            kind: 'interactive',
            url: 'http://127.0.0.1:51234',
          }
        : null;
    try {
      await wm.createEphemeralWindow({
        canonicalFilePath: FILE,
        contentDir: PARENT,
        documentPath: 'todo.md',
      });
    } finally {
      Date.now = realNow;
    }
    expect(flushes).toBeGreaterThanOrEqual(4);
    const beats = lines.filter((l) => l.event === 'desktop-spawn-wait-progress');
    expect(beats.length).toBeGreaterThanOrEqual(4);
    const stamps = [spawnAt, ...beats.map((b) => b.atMs)];
    const gaps = stamps.slice(1).map((s, i) => s - (stamps[i] ?? 0));
    expect(Math.max(...gaps)).toBeLessThanOrEqual(SPAWN_WAIT_HEARTBEAT_MS + 200);
  });
});

describe('a file reopened or quit while its previous session is closing', () => {
  let env: EphemeralEnv;
  let finishShutdown: (pid: number) => Promise<void>;
  const pidsOf = (ctx: { ephemeral?: { server: SpawnedServer } }): number => {
    const pid = ctx.ephemeral?.server.pid;
    if (pid === undefined) throw new Error('not a lone-file session');
    return pid;
  };

  beforeEach(() => {
    env = buildEphemeralEnv();
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'ok-wm-authority-')));
    onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
    const registryPath = join(scratch, 'server-authority.sqlite');
    const releases = new Map<number, { release: () => void; sessionDir: string }>();
    let sessionDirs = 0;
    env.deps.createEphemeralProjectDir = (contentDir) => {
      env.createTempCalls.push(contentDir);
      const dir = join(scratch, `ok-ephemeral-${++sessionDirs}`);
      mkdirSync(dir);
      return dir;
    };
    env.deps.setTimeout = (cb) => setTimeout(cb, 1);
    env.deps.sigtermGraceMs = 60_000;
    env.deps.killProbe = (pid, signal) => {
      env.killCalls.push({ pid, signal });
    };
    const spawn = env.deps.spawnSingleFileServer;
    if (!spawn) throw new Error('spawnSingleFileServer is not wired');
    env.deps.spawnSingleFileServer = async (opts) => {
      if (opts.singleFile === undefined || opts.projectDir === undefined)
        throw new Error('a lone-file spawn names its file and session folder');
      const claim = acquireServerAuthority({
        scope: { kind: 'file', path: opts.singleFile },
        projectDir: opts.projectDir,
        serverInstanceId: `fake-${env.spawnCalls.length + 1}`,
        registryPath,
      });
      const server = await spawn(opts);
      releases.set(server.pid, { release: claim.release, sessionDir: opts.projectDir });
      return server;
    };
    finishShutdown = async (pid) => {
      const held = releases.get(pid);
      if (held === undefined) throw new Error(`pid ${pid} holds no claim`);
      await recordSingleFileSessionSettled(held.sessionDir, { warn: () => {} });
      held.release();
      releases.delete(pid);
      env.killServer(pid);
    };
    onTestFinished(() => {
      for (const held of releases.values()) held.release();
    });
  });

  test('a second claim on the same file is refused while the first server holds it', () => {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'ok-wm-authority-')));
    onTestFinished(() => rmSync(scratch, { recursive: true, force: true }));
    const registryPath = join(scratch, 'server-authority.sqlite');
    const first = acquireServerAuthority({
      scope: { kind: 'file', path: FILE },
      projectDir: join(scratch, 'a'),
      serverInstanceId: 'a',
      registryPath,
    });
    onTestFinished(() => first.release());
    expect(() =>
      acquireServerAuthority({
        scope: { kind: 'file', path: FILE },
        projectDir: join(scratch, 'b'),
        serverInstanceId: 'b',
        registryPath,
      }),
    ).toThrow(ServerAuthorityCollisionError);
  });

  test('reopening the file right after its window closes waits for the old server, then opens it', async () => {
    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    const oldPid = pidsOf(first);

    env.windows[0]?.fireClose();
    const reopened = wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    await expect.poll(() => env.killCalls).toContainEqual({ pid: oldPid, signal: 'SIGTERM' });
    expect(env.spawnCalls).toHaveLength(1);

    await finishShutdown(oldPid);
    const ctx = await reopened;

    expect(ctx).not.toBe(first);
    expect(env.spawnCalls).toHaveLength(2);
    expect(ctx.window.isDestroyed?.()).toBe(false);
  });

  test('reopening the file while its open window’s server is draining waits for that server to exit', async () => {
    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    const oldPid = pidsOf(first);
    const lockDir = first.ephemeral?.lockDir as string;
    const realReader = env.deps.readServerLock as NonNullable<WindowManagerDeps['readServerLock']>;
    env.deps.readServerLock = (dir) => {
      const lock = realReader(dir);
      return dir === lockDir && lock !== null ? { ...lock, draining: true } : lock;
    };

    const reopened = wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    await expect.poll(() => env.killCalls).toContainEqual({ pid: oldPid, signal: 'SIGTERM' });
    expect(env.spawnCalls).toHaveLength(1);

    await finishShutdown(oldPid);
    const ctx = await reopened;

    expect(ctx).not.toBe(first);
    expect(env.spawnCalls).toHaveLength(2);
  });

  test('the quit drain resolves only after a closed window’s server exited and its folder was removed', async () => {
    const wm = new WindowManager(env.deps);
    const first = await wm.createEphemeralWindow({
      canonicalFilePath: FILE,
      contentDir: PARENT,
      documentPath: 'todo.md',
    });
    const oldPid = pidsOf(first);
    const sessionDir = first.ephemeral?.projectDir as string;

    env.windows[0]?.fireClose();
    let drained = false;
    const drain = wm.drainEphemeralSessions().then(() => {
      drained = true;
    });
    await expect.poll(() => env.killCalls).toContainEqual({ pid: oldPid, signal: 'SIGTERM' });
    expect(drained).toBe(false);
    expect(env.removedDirs).toEqual([]);

    await finishShutdown(oldPid);
    await drain;

    expect(env.removedDirs).toEqual([sessionDir]);
  });

  test('the quit drain resolves at once when no lone-file session is closing', async () => {
    const wm = new WindowManager(env.deps);
    await expect(wm.drainEphemeralSessions()).resolves.toBeUndefined();
  });
});
