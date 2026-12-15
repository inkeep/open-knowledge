import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  createTestClient,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  type TestClient,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore, type DocKey } from './custody-store.ts';
import type { DaemonEvent } from './events.ts';
import { FolderLock, FolderLockedError } from './folder-lock.ts';
import * as folderWatcher from './folder-watcher.ts';
import { createDaemonLogger } from './logger.ts';
import { daemonFsAdapter, Materializer } from './materializer.ts';
import { PUBLICATION_OP_ID, publicationArtifactPath } from './publication.ts';
import * as daemonRunner from './run-daemon.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

const base = '# Note\n\nThe base paragraph.\n';
const incoming = '# Note\n\nThe peer paragraph.\n';
const encoder = new TextEncoder();
const silent = createDaemonLogger('startup-publication-test', { level: 'silent' });

function write(path: string, content: string): void {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error('Fixture writes refuse symlinks');
  writeFileSync(path, content);
}

async function advanceServer(peer: TestClient): Promise<void> {
  const state = getServerState(server, peer.docName);
  if (state === null) throw new Error('Expected the real server document');
  const advanced = Promise.withResolvers<void>();
  const observe = () => {
    if (state.ytext.toString() === incoming) advanced.resolve();
  };
  state.ytext.observe(observe);
  try {
    peer.doc.transact(() => {
      const offset = base.indexOf('base paragraph');
      peer.ytext.delete(offset, 'base paragraph'.length);
      peer.ytext.insert(offset, 'peer paragraph');
    });
    observe();
    await advanced.promise;
  } finally {
    state.ytext.unobserve(observe);
  }
}

async function fixture(label: string) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-startup-publication-folder-')));
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-startup-publication-state-')));
  const external = realpathSync(mkdtempSync(join(tmpdir(), 'ok-startup-publication-external-')));
  const workspaceId = `startup-${crypto.randomUUID()}`;
  const blockedDoc = `${workspaceId}-blocked`;
  const healthyDoc = `${workspaceId}-healthy`;
  const blockedPath = join(folder, `${blockedDoc}.md`);
  const healthyPath = join(folder, `${healthyDoc}.md`);
  const key: DocKey = { workspaceId, docId: blockedDoc };
  const healthyKey: DocKey = { workspaceId, docId: healthyDoc };
  const dbPath = join(stateDir, 'custody.db');
  const peers: TestClient[] = [];
  const events: DaemonEvent[] = [];
  const liveStores: { store: CustodyStore; closed: boolean }[] = [];
  const running: daemonRunner.RunningDaemon[] = [];
  const watcherStates: { closed: boolean }[] = [];
  const snapshots: Record<string, unknown>[] = [];
  let coordinator: SyncCoordinator | undefined;
  let cleanupPermissions: (() => void) | undefined;
  const seed = CustodyStore.open(dbPath);
  let seedClosed = false;
  const cleanupSpies: (() => void)[] = [];
  onTestFinished(async () => {
    for (const restore of cleanupSpies.reverse()) restore();
    for (const handle of running) await handle.stop();
    await coordinator?.stop();
    cleanupPermissions?.();
    for (const owned of liveStores) if (!owned.closed) owned.store.close();
    if (!seedClosed) seed.close();
    const rebound = FolderLock.acquire({ folder, stateDir });
    rebound.release();
    expect(watcherStates.every((watcher) => watcher.closed)).toBe(true);
    for (const peer of peers) await peer.cleanup();
    snapshots.push({
      phase: 'cleanup',
      allCapturedWatchersClosed: watcherStates.every((watcher) => watcher.closed),
      allCapturedCustodyClosed: liveStores.every((owned) => owned.closed),
      folderLockReacquiredAndReleased: true,
    });
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(external, { recursive: true, force: true });
    snapshots.push({
      phase: 'removed',
      folderExists: existsSync(folder),
      stateDirExists: existsSync(stateDir),
      externalExists: existsSync(external),
    });
    console.info(JSON.stringify({ label, snapshots }));
  });
  for (const docName of [blockedDoc, healthyDoc]) {
    write(join(server.contentDir, `${docName}.md`), base);
    const peer = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
    peers.push(peer);
    seed.commit({
      key: { workspaceId, docId: docName },
      seq: 1,
      replicaUpdate: Y.encodeStateAsUpdate(peer.doc),
      baseBytes: encoder.encode(base),
      mapping: { relPath: `${docName}.md` },
    });
    write(join(folder, `${docName}.md`), base);
    await advanceServer(peer);
  }
  const blockedPeer = peers[0];
  if (blockedPeer === undefined) throw new Error('Expected the blocked peer');
  const interruption = new Error('Interrupted after actual destination displacement');
  await expect(
    new Materializer({
      boundFolder: folder,
      custody: seed,
      fsAdapter: {
        ...daemonFsAdapter,
        rename: async (from, to) => {
          await daemonFsAdapter.rename(from, to);
          throw interruption;
        },
      },
    }).materialize({
      key,
      relPath: `${blockedDoc}.md`,
      absPath: blockedPath,
      content: incoming,
      replicaUpdate: Y.encodeStateAsUpdate(blockedPeer.doc),
      seq: 2,
      accountedBytes: encoder.encode(base),
    }),
  ).rejects.toBe(interruption);
  const intent = seed.readPublication(key);
  if (intent === null) throw new Error('Expected the durable interrupted publication');
  expect(readFileSync(publicationArtifactPath(blockedPath, intent, 'capture'), 'utf8')).toBe(base);
  expect(readFileSync(healthyPath, 'utf8')).toBe(base);
  expect(getServerState(server, healthyDoc)?.ytext.toString()).toBe(incoming);
  seed.close();
  seedClosed = true;
  const actualOpen = CustodyStore.open;
  const openSpy = vi.spyOn(CustodyStore, 'open').mockImplementation((path, options) => {
    const store = actualOpen(path, options);
    if (path === dbPath) {
      expect(store.readBase(healthyKey)?.seq).toBe(1);
      const owned = { store, closed: false };
      liveStores.push(owned);
      const close = store.close.bind(store);
      store.close = () => {
        close();
        owned.closed = true;
      };
    }
    return store;
  });
  cleanupSpies.push(() => openSpy.mockRestore());
  const actualWatch = folderWatcher.startFolderWatcher;
  const watcherSpy = vi
    .spyOn(folderWatcher, 'startFolderWatcher')
    .mockImplementation(async (config) => {
      const handle = await actualWatch(config);
      if (config.folder === folder) {
        const state = { closed: false };
        watcherStates.push(state);
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          state.closed = true;
        };
      }
      return handle;
    });
  cleanupSpies.push(() => watcherSpy.mockRestore());
  const actualRun = daemonRunner.runDaemon;
  const runSpy = vi.spyOn(daemonRunner, 'runDaemon').mockImplementation(async (config) => {
    const handle = await actualRun(config);
    if (config.folder === folder) running.push(handle);
    return handle;
  });
  cleanupSpies.push(() => runSpy.mockRestore());
  return {
    folder,
    stateDir,
    external,
    blockedDoc,
    healthyDoc,
    blockedPath,
    healthyPath,
    key,
    healthyKey,
    dbPath,
    intent,
    events,
    snapshots,
    watcherStates,
    custodyStates: liveStores,
    setPermissionCleanup(cleanup: () => void) {
      cleanupPermissions = cleanup;
    },
    readStore() {
      return actualOpen(dbPath);
    },
    async start() {
      try {
        coordinator = await SyncCoordinator.start({
          folderSync: 'legacy-local',
          folder,
          stateDir,
          workspaceId,
          serverUrl: server.baseUrl,
          changeDriven: false,
          docFilter: (docName) => docName === blockedDoc || docName === healthyDoc,
          logger: silent,
          onEvent: (event) => events.push(event),
        });
        return { coordinator, error: null };
      } catch (error) {
        snapshots.push({
          phase: 'startup-rejection',
          error:
            error instanceof Error
              ? { name: error.name, message: error.message, stack: error.stack }
              : String(error),
          capturedWatchers: watcherStates.map((watcher) => ({ ...watcher })),
          capturedCustody: liveStores.map(({ closed }) => ({ closed })),
        });
        return { coordinator: undefined, error };
      }
    },
  };
}

for (const refusal of ['directory', 'symlink', 'unreadable'] as const) {
  test.skipIf(
    refusal === 'unreadable' && (process.platform === 'win32' || process.getuid?.() === 0),
  )(
    `startup holds an interrupted publication with a ${refusal} destination while a healthy sibling recovers`,
    async () => {
      const f = await fixture(refusal);
      if (refusal === 'directory') mkdirSync(f.blockedPath);
      else if (refusal === 'symlink') {
        const outside = join(f.external, 'outside.md');
        write(outside, base);
        symlinkSync(outside, f.blockedPath);
      } else {
        write(f.blockedPath, base);
        chmodSync(f.blockedPath, 0o000);
        f.setPermissionCleanup(() => chmodSync(f.blockedPath, 0o644));
        expect(() => readFileSync(f.blockedPath)).toThrow();
      }
      const started = await f.start();
      await started.coordinator?.initialScanSettled;
      await started.coordinator?.initialScanSettled;
      f.snapshots.push({
        phase: 'started',
        returned: started.coordinator !== undefined,
        error: started.error instanceof Error ? started.error.message : started.error,
        healthyDisk: readFileSync(f.healthyPath, 'utf8'),
        events: f.events,
      });
      const current = f.readStore();
      try {
        expect.soft(started.error).toBeNull();
        expect.soft(started.coordinator?.stuckDocs()).toEqual([
          expect.objectContaining({
            docName: f.blockedDoc,
            reason: refusal === 'unreadable' ? 'permission' : 'path-refused',
            owner: 'user',
          }),
        ]);
        expect.soft(readFileSync(f.healthyPath, 'utf8')).toBe(incoming);
        expect
          .soft(Buffer.from(current.readBase(f.healthyKey)?.baseBytes ?? []).toString('utf8'))
          .toBe(incoming);
        expect.soft(current.readPublication(f.key)?.id).toBe(f.intent.id);
        expect.soft(current.readBase(f.key)?.seq).toBe(1);
        expect
          .soft(readFileSync(publicationArtifactPath(f.blockedPath, f.intent, 'capture'), 'utf8'))
          .toBe(base);
      } finally {
        current.close();
      }
    },
  );
}

test('startup recovers an accessible interrupted publication and advances its healthy sibling', async () => {
  const f = await fixture('accessible-control');
  const started = await f.start();
  await started.coordinator?.initialScanSettled;
  f.snapshots.push({
    phase: 'started',
    returned: started.coordinator !== undefined,
    error: started.error instanceof Error ? started.error.message : started.error,
    healthyDisk: readFileSync(f.healthyPath, 'utf8'),
    healthyServer: getServerState(server, f.healthyDoc)?.ytext.toString(),
    events: [...f.events],
  });
  expect(started.error).toBeNull();
  expect(started.coordinator).toBeDefined();
  expect(started.coordinator?.stuckDocs()).toEqual([]);
  expect(readFileSync(f.healthyPath, 'utf8')).toBe(incoming);
  const current = f.readStore();
  try {
    expect(Buffer.from(current.readBase(f.healthyKey)?.baseBytes ?? []).toString('utf8')).toBe(
      incoming,
    );
    expect(current.readPublication(f.key)).toBeNull();
  } finally {
    current.close();
  }
});

test('a fatal publication custody error rejects startup and releases its acquired watcher and folder lock', async () => {
  const f = await fixture('fatal-custody');
  const db = new DatabaseSync(f.dbPath);
  try {
    db.prepare(
      'UPDATE pending_op SET payload = ? WHERE workspace_id = ? AND doc_id = ? AND op_id = ?',
    ).run(
      Buffer.from('{"version":0,"id":"00000000-0000-0000-0000-000000000000"}'),
      f.key.workspaceId,
      f.key.docId,
      PUBLICATION_OP_ID,
    );
  } finally {
    db.close();
  }
  const started = await f.start();
  await started.coordinator?.initialScanSettled;
  expect.soft(started.error).toBeInstanceOf(Error);
  if (started.error instanceof Error) {
    expect.soft(started.error.message).toContain(f.key.docId);
    expect.soft(started.error.cause).toMatchObject({
      message: 'Invalid publication custody version or identity',
    });
  }
  expect.soft(started.coordinator).toBeUndefined();
  expect.soft(f.watcherStates).toEqual([{ closed: true }]);
  expect.soft(f.custodyStates.length).toBeGreaterThan(0);
  for (const owned of f.custodyStates) {
    expect.soft(owned.closed).toBe(true);
    expect.soft(() => owned.store.readBase(f.healthyKey)).toThrow();
  }
  let lock: FolderLock | undefined;
  let lockError: unknown = null;
  try {
    lock = FolderLock.acquire({ folder: f.folder, stateDir: f.stateDir });
  } catch (error) {
    lockError = error;
  } finally {
    lock?.release();
  }
  f.snapshots.push({
    phase: 'fatal-after-start',
    watchers: f.watcherStates.map((watcher) => ({ ...watcher })),
    custody: f.custodyStates.map(({ closed }) => ({ closed })),
    folderLockReacquired: lock !== undefined,
    lockError: lockError instanceof Error ? lockError.message : lockError,
  });
  expect.soft(lockError).not.toBeInstanceOf(FolderLockedError);
  expect.soft(lockError).toBeNull();
});
