import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FSWatcher } from 'chokidar';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import {
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { seedCloudDocument } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { manualTime } from './settler-time.test-helper.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

const silent = vi.hoisted(() => ({ watchers: [] as FSWatcher[] }));

vi.mock('chokidar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('chokidar')>();
  const watch: typeof actual.watch = (_paths, options) => {
    const watcher = new actual.FSWatcher(options);
    silent.watchers.push(watcher);
    queueMicrotask(() => watcher.emit('ready'));
    return watcher;
  };
  return { ...actual, watch };
});

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

test(
  'a page the daemon wrote is read again after the replace gap with no watcher event, so an edit made in that gap reaches the server',
  async () => {
    const docName = `replace-recheck-${crypto.randomUUID()}`;
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-replace-recheck-folder-')));
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-replace-recheck-state-')));
    const relPath = `${docName}.md`;
    const absPath = join(folder, relPath);
    const base = `# ${docName}\n\nfrom the server\n`;
    const edited = `${base}edited right after the rename\n`;
    const time = manualTime();
    let coordinator: SyncCoordinator | undefined;
    onTestFinished(async () => {
      await coordinator?.stop();
      rmSync(folder, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    });
    await seedCloudDocument(server, docName, base);
    const started = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      folder,
      stateDir,
      serverUrl: server.baseUrl,
      workspaceId: docName,
      changeDriven: false,
      reconcileIntervalMs: 600_000,
      inventoryIntervalMs: 600_000,
      docFilter: (name) => name === docName,
      logger: createDaemonLogger('replace-recheck-test', { level: 'silent' }),
      settlerClock: time.clock,
      settlerTimers: time.timers,
    });
    coordinator = started;
    time.advance(1_000);
    await started.initialScanSettled;
    await started.bindExisting(docName, relPath);
    expect(readFileSync(absPath, 'utf8')).toBe(base);

    writeFileSync(absPath, edited);
    const before = started.settlingDetail().generation;
    time.advance(250);
    await expect
      .poll(
        () => {
          const detail = started.settlingDetail();
          return detail.generation > before && detail.pendingRelevance === 0;
        },
        { timeout: 15_000 },
      )
      .toBe(true);
    time.advance(1_000);
    await started.settled;

    await expect
      .poll(() => getServerState(server, docName)?.ytext.toString(), { timeout: 15_000 })
      .toBe(edited);
    for (const watcher of silent.watchers) expect(watcher.getWatched()).toEqual({});
  },
  HARNESS_BOOT_TIMEOUT_MS,
);
