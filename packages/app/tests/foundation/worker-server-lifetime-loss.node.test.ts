import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  closeServerLog,
  createViteStartupRequest,
  openServerLog,
} from '../stress/_helpers/server-process.ts';
import {
  acquireWorkerServer,
  completeWorkerServerRelease,
  stopWorkerServer,
  workerServerLifetimeHistory,
} from '../stress/_helpers/worker-server-lifetime.ts';

const LIFETIME_LOSS =
  'worker server lifetime closed without completed release (code=1, signal=null)';
const RELEASE_LOSS = 'worker server lifetime closed before release completed';
const REAP_MS = 10_000;
const saved = { TMPDIR: process.env.TMPDIR, NODE_OPTIONS: process.env.NODE_OPTIONS };
const scratchDirs: string[] = [];

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function lostOwnerLaunch() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-lifetime-loss-')));
  scratchDirs.push(root);
  const tmp = join(root, 'tmp');
  mkdirSync(tmp);
  const sandbox = {
    root: join(root, 'sandbox'),
    contentDir: join(root, 'sandbox', 'content'),
    stateRoot: join(root, 'sandbox', 'state'),
  };
  mkdirSync(sandbox.contentDir, { recursive: true });
  mkdirSync(sandbox.stateRoot);
  const viteCacheDir = join(root, 'vite-cache');
  mkdirSync(viteCacheDir);
  process.env.TMPDIR = tmp;
  const request = createViteStartupRequest('127.0.0.1');
  const serverLog = openServerLog('lifetime-loss');
  process.env.NODE_OPTIONS = `--require=${join(root, 'no-such-preload.cjs')}`;
  const proc = acquireWorkerServer(
    request,
    {},
    sandbox,
    viteCacheDir,
    serverLog,
    { kind: 'dev-server' },
    REAP_MS,
  );
  const cleanup = () => {
    closeServerLog(serverLog);
    request.dispose();
    rmSync(serverLog.path, { force: true });
  };
  return { proc, cleanup, tmp };
}

describe('a worker server lifetime whose owner is lost, with no caller listening for errors', () => {
  test('the bounded lifetime history retains ordered owner and command events', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-lifetime-history-')));
    scratchDirs.push(root);
    const sandbox = {
      root: join(root, 'sandbox'),
      contentDir: join(root, 'sandbox', 'content'),
      stateRoot: join(root, 'sandbox', 'state'),
    };
    mkdirSync(sandbox.contentDir, { recursive: true });
    mkdirSync(sandbox.stateRoot);
    const viteCacheDir = join(root, 'vite-cache');
    mkdirSync(viteCacheDir);
    const request = createViteStartupRequest('127.0.0.1');
    const serverLog = openServerLog('lifetime-history');
    const proc = acquireWorkerServer(
      request,
      {},
      sandbox,
      viteCacheDir,
      serverLog,
      {
        kind: 'production-shell',
        launch: {
          mode: 'production',
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
        },
      },
      REAP_MS,
    );
    const exited = once(proc, 'exit');
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      closeServerLog(serverLog);
      request.dispose();
      rmSync(serverLog.path, { force: true });
    };
    let released = false;

    try {
      expect(await exited).toEqual([0, null]);
      await stopWorkerServer(proc, REAP_MS);
      const stoppedEvents = workerServerLifetimeHistory(proc).map(({ event }) => event);
      expect(stoppedEvents).toContain('message:started');
      expect(stoppedEvents).toContain('message:command-exit');
      expect(stoppedEvents).toContain('message:stopped');
      expect(stoppedEvents.indexOf('message:started')).toBeLessThan(
        stoppedEvents.indexOf('message:command-exit'),
      );
      expect(stoppedEvents.indexOf('message:command-exit')).toBeLessThan(
        stoppedEvents.indexOf('message:stopped'),
      );

      for (let i = 0; i < 16; i += 1) await stopWorkerServer(proc, REAP_MS);
      const bounded = workerServerLifetimeHistory(proc);
      expect(bounded).toHaveLength(12);
      expect(bounded.some(({ event }) => event === 'message:started')).toBe(false);

      await completeWorkerServerRelease(proc, cleanup);
      released = true;
      const finalHistory = workerServerLifetimeHistory(proc);
      const events = finalHistory.map(({ event }) => event);
      expect(finalHistory.length).toBeLessThanOrEqual(12);
      expect(events).toContain('owner-control:release');
      expect(events).toContain('message:released');
      expect(events).toContain('lifetime-ipc-disconnect');
      expect(events.indexOf('owner-control:release')).toBeLessThan(
        events.indexOf('message:released'),
      );
    } finally {
      if (!released) {
        await stopWorkerServer(proc, REAP_MS).catch(() => undefined);
        await completeWorkerServerRelease(proc, cleanup).catch(() => undefined);
      }
    }
  });

  test('the loss reaches the release that follows, and never surfaces as an unhandled error', async () => {
    const { proc, cleanup, tmp } = lostOwnerLaunch();

    const release = await completeWorkerServerRelease(proc, cleanup).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(release).toBeInstanceOf(Error);
    expect((release as Error).message).toBe(RELEASE_LOSS);
    expect(readdirSync(tmp)).toEqual([]);
  });

  test('a stop after the loss reports the same loss instead of waiting out its bound', async () => {
    const { proc, cleanup } = lostOwnerLaunch();
    const release = await completeWorkerServerRelease(proc, cleanup).then(
      () => undefined,
      (error: unknown) => error,
    );

    const stop = await stopWorkerServer(proc, REAP_MS).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect((release as Error).message).toBe(RELEASE_LOSS);
    expect(stop).toBeInstanceOf(Error);
    expect((stop as Error).message).toBe(LIFETIME_LOSS);
  });
});
