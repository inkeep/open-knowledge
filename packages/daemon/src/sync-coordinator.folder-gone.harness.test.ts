import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import {
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import type { DaemonEvent } from './events.ts';
import type { DaemonLogger } from './logger.ts';
import { type RunningDaemon, runDaemon } from './run-daemon.ts';
import { FOLDER_MISSING, SyncCoordinator } from './sync-coordinator.ts';

vi.mock('./run-daemon.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./run-daemon.ts')>();
  return { ...actual, runDaemon: vi.fn(actual.runDaemon) };
});

const silent: DaemonLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

let server: TestServer;
let base: string;
let folder: string;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-folder-gone-')));
  folder = join(base, 'folder');
  mkdirSync(folder);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

test('a stop that arrives while the folder watch restarts leaves no daemon running', async () => {
  const actual = await vi.importActual<typeof import('./run-daemon.ts')>('./run-daemon.ts');
  const prefix = `gone-restart-${crypto.randomUUID()}`;
  const coordinator = await SyncCoordinator.start({
    folderSync: 'legacy-local',
    changeDriven: false,
    folder,
    serverUrl: server.baseUrl,
    workspaceId: `ws-${prefix}`,
    stateDir: join(base, 'state'),
    holdbackMs: 25,
    syncTimeoutMs: 15_000,
    reconcileIntervalMs: 60_000,
    logger: silent,
    docFilter: (name) => name.startsWith(prefix),
  });
  let stopped = false;
  onTestFinished(async () => {
    if (!stopped) await coordinator.stop();
  });
  await coordinator.initialScanSettled;
  const watched = vi.mocked(runDaemon).mock.calls.at(-1)?.[0];
  if (watched?.onFolderGone === undefined) throw new Error('the folder watch was not started');

  const restartMayRun = Promise.withResolvers<void>();
  const restartAsked = Promise.withResolvers<void>();
  const restarted: { daemon: RunningDaemon; stopCalled: boolean }[] = [];
  onTestFinished(async () => {
    for (const entry of restarted) if (!entry.stopCalled) await entry.daemon.stop();
  });
  vi.mocked(runDaemon).mockImplementationOnce(async (config) => {
    restartAsked.resolve();
    await restartMayRun.promise;
    const daemon = await actual.runDaemon(config);
    const entry = { daemon, stopCalled: false };
    restarted.push(entry);
    const stopDaemon = daemon.stop.bind(daemon);
    return {
      ...daemon,
      stopWatching: daemon.stopWatching.bind(daemon),
      refreshWatching: daemon.refreshWatching.bind(daemon),
      stop: async () => {
        entry.stopCalled = true;
        await stopDaemon();
      },
    };
  });

  watched.onFolderGone();
  await restartAsked.promise;
  const stopping = coordinator.stop();
  stopped = true;
  restartMayRun.resolve();
  await stopping;
  await vi.waitFor(() => expect(restarted).toHaveLength(1), { timeout: 10_000 });

  expect(restarted.map((entry) => entry.stopCalled)).toEqual([true]);
}, 120_000);

test('a folder removed while its watch restart waits gets no restart and no error beyond folder missing', async () => {
  const actual = await vi.importActual<typeof import('./run-daemon.ts')>('./run-daemon.ts');
  const prefix = `gone-queued-${crypto.randomUUID()}`;
  const events: DaemonEvent[] = [];
  const coordinator = await SyncCoordinator.start({
    folderSync: 'legacy-local',
    changeDriven: false,
    folder,
    serverUrl: server.baseUrl,
    workspaceId: `ws-${prefix}`,
    stateDir: join(base, 'state'),
    holdbackMs: 25,
    syncTimeoutMs: 15_000,
    reconcileIntervalMs: 60_000,
    logger: silent,
    docFilter: (name) => name.startsWith(prefix),
    onEvent: (event) => events.push(event),
  });
  onTestFinished(() => coordinator.stop());
  await coordinator.initialScanSettled;
  const watched = vi.mocked(runDaemon).mock.calls.at(-1)?.[0];
  if (watched?.onFolderGone === undefined) throw new Error('the folder watch was not started');

  const firstRestartMayFinish = Promise.withResolvers<void>();
  const firstRestartStarted = Promise.withResolvers<void>();
  vi.mocked(runDaemon).mockImplementationOnce(async (config) => {
    const daemon = await actual.runDaemon({ ...config, watch: false });
    firstRestartStarted.resolve();
    await firstRestartMayFinish.promise;
    return daemon;
  });

  watched.onFolderGone();
  await firstRestartStarted.promise;
  watched.onFolderGone();
  const callsBeforeRemoval = vi.mocked(runDaemon).mock.calls.length;
  rmSync(folder, { recursive: true, force: true });
  firstRestartMayFinish.resolve();
  await coordinator.releaseSettled;

  expect(events).toContainEqual({ kind: 'error', message: FOLDER_MISSING, docName: null });
  expect(vi.mocked(runDaemon).mock.calls).toHaveLength(callsBeforeRemoval);
  expect(
    events.filter((event) => event.kind === 'error' && event.message !== FOLDER_MISSING),
  ).toEqual([]);
}, 120_000);
