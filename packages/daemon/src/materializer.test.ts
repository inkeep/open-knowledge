import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ATOMIC_TEMP_PATH_RE, type AtomicWriteFsAdapter } from '@inkeep/openknowledge-core/server';
import type { FSWatcher } from 'chokidar';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  awaitFileWatcherIndexed,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore, type DocKey } from './custody-store.ts';
import { bindGuardedDoc } from './doc-connection.ts';
import { WriteEscapeError } from './folder-escape.ts';
import {
  type FolderEvent,
  type FolderWatcherHandle,
  startFolderWatcherWithBackend,
} from './folder-watcher.ts';
import { nameRouter } from './lane.ts';
import { daemonFsAdapter, Materializer, type PublicationFsAdapter } from './materializer.ts';

const scripted = vi.hoisted(() => ({ active: false, watcher: null as FSWatcher | null }));

vi.mock('chokidar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('chokidar')>();
  const watch: typeof actual.watch = (paths, options) => {
    if (!scripted.active) return actual.watch(paths, options);
    scripted.watcher = new actual.FSWatcher(options);
    return scripted.watcher;
  };
  return { ...actual, watch };
});

const KEY: DocKey = { workspaceId: 'ws-1', docId: 'doc-1' };
const HOLDBACK_MS = 100;

const bytes = (...values: number[]): Uint8Array => new Uint8Array(values);

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs)
      throw new Error('waitFor: condition not met within timeout');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function watcherSink() {
  const observed: string[] = [];
  const observations: FolderEvent[] = [];
  const touched: string[] = [];
  const decided = new Set<string>();
  const onBatch = (batch: readonly FolderEvent[]): void => {
    for (const event of batch) {
      if (event.kind !== 'add' && event.kind !== 'change') continue;
      observed.push(event.relPath);
      observations.push(event);
    }
  };
  const onAssetTouch = (relPaths: readonly string[]): void => {
    touched.push(...relPaths);
  };
  const onDecision = (_decision: string, _kind: string, absPath: string): void => {
    decided.add(absPath);
  };
  return { observed, observations, touched, decided, onBatch, onAssetTouch, onDecision };
}

type WatcherSink = ReturnType<typeof watcherSink>;

async function startScriptedWatcher(folder: string, sink: WatcherSink) {
  scripted.active = true;
  const started = startFolderWatcherWithBackend(
    {
      folder,
      holdbackMs: HOLDBACK_MS,
      router: nameRouter,
      onBatch: sink.onBatch,
      onAssetTouch: sink.onAssetTouch,
      onDecision: sink.onDecision,
    },
    { kind: 'chokidar' },
  );
  scripted.active = false;
  const watcher = scripted.watcher;
  scripted.watcher = null;
  if (watcher === null) throw new Error('the watcher was not created through chokidar');
  watcher.emit('ready');
  return { handle: await started, watcher };
}

function reportingFs(watcher: FSWatcher, sink: WatcherSink): PublicationFsAdapter {
  const { publish } = daemonFsAdapter;
  if (publish === undefined) throw new Error('the daemon adapter has no publish step');
  const reportCreated = async (path: string): Promise<void> => {
    watcher.emit('add', path);
    if (ATOMIC_TEMP_PATH_RE.test(path)) await waitFor(() => sink.decided.has(path));
  };
  return {
    writeFile: async (path, content, opts) => {
      await daemonFsAdapter.writeFile(path, content, opts);
      await reportCreated(path);
    },
    rename: async (from, to) => {
      const replacing = existsSync(to);
      await daemonFsAdapter.rename(from, to);
      if (replacing) watcher.emit('change', to);
      else await reportCreated(to);
      watcher.emit('unlink', from);
    },
    publish: async (from, to) => {
      await publish(from, to);
      await reportCreated(to);
      watcher.emit('unlink', from);
    },
  };
}

describe('Materializer', () => {
  let folder: string;
  let dbDir: string;
  let custody: CustodyStore;

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-mat-')));
    dbDir = mkdtempSync(join(tmpdir(), 'ok-daemon-mat-db-'));
    custody = CustodyStore.open(join(dbDir, 'custody.db'));
  });

  afterEach(() => {
    custody.close();
    rmSync(folder, { recursive: true, force: true });
    rmSync(dbDir, { recursive: true, force: true });
  });

  test('writes the content to disk atomically via the daemon adapter', async () => {
    const m = new Materializer({ boundFolder: folder, custody });
    await m.materialize({
      key: KEY,
      relPath: 'note.md',
      absPath: join(folder, 'note.md'),
      content: '# Title\n\nBody\n',
      replicaUpdate: bytes(1),
      seq: 1,
      accountedBytes: null,
    });
    expect(readFileSync(join(folder, 'note.md'), 'utf-8')).toBe('# Title\n\nBody\n');
    expect(readdirSync(folder)).toEqual(['note.md']);
  });

  test('reports each replaced path so the watcher rechecks it after the rename', async () => {
    const replaced: string[] = [];
    const m = new Materializer({
      boundFolder: folder,
      custody,
      onReplaced: (absPath) => replaced.push(absPath),
    });
    await m.materialize({
      key: KEY,
      relPath: 'note.md',
      absPath: join(folder, 'note.md'),
      content: 'body\n',
      replicaUpdate: bytes(1),
      seq: 1,
      accountedBytes: null,
    });
    expect(replaced).toEqual([join(folder, 'note.md')]);
  });

  test('records the replica before the rename, and base only after the file', async () => {
    const order: string[] = [];
    let atRename: { replicaSeq: number | null; baseSeq: number | null } | undefined;
    const spy: AtomicWriteFsAdapter = {
      writeFile: async (path, content, opts) => {
        order.push('writeFile');
        await daemonFsAdapter.writeFile(path, content, opts);
      },
      rename: async (from, to) => {
        order.push('rename');
        atRename = {
          replicaSeq: custody.readReplica(KEY)?.seq ?? null,
          baseSeq: custody.readBase(KEY)?.seq ?? null,
        };
        await daemonFsAdapter.rename(from, to);
      },
    };
    const body = 'hello from the server\n';
    const m = new Materializer({ boundFolder: folder, custody, fsAdapter: spy });

    await m.materialize({
      key: KEY,
      relPath: 'note.md',
      absPath: join(folder, 'note.md'),
      content: body,
      replicaUpdate: bytes(1, 2, 3),
      seq: 1,
      accountedBytes: null,
    });

    expect(order).toEqual(['writeFile', 'rename']);
    expect(atRename?.replicaSeq).toBe(1);
    expect(atRename?.baseSeq).toBeNull();
    expect(custody.readBase(KEY)?.seq).toBe(1);
    expect(custody.checkCustody(KEY).baseAhead).toBe(false);
  });

  test('materializes into a nested subfolder that does not yet exist', async () => {
    const m = new Materializer({ boundFolder: folder, custody });
    await m.materialize({
      key: KEY,
      relPath: 'sub/deep/note.md',
      absPath: join(folder, 'sub/deep/note.md'),
      content: 'nested\n',
      replicaUpdate: bytes(1),
      seq: 1,
      accountedBytes: null,
    });
    expect(readFileSync(join(folder, 'sub/deep/note.md'), 'utf-8')).toBe('nested\n');
  });
});

describe('publication observation over a live watcher', () => {
  let folder: string;
  let dbDir: string;
  let custody: CustodyStore;
  const handles: FolderWatcherHandle[] = [];

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-echo-mat-')));
    dbDir = mkdtempSync(join(tmpdir(), 'ok-daemon-echo-db-'));
    custody = CustodyStore.open(join(dbDir, 'custody.db'));
  });

  afterEach(async () => {
    scripted.active = false;
    scripted.watcher = null;
    for (const handle of handles) await handle.close();
    handles.length = 0;
    custody.close();
    rmSync(folder, { recursive: true, force: true });
    rmSync(dbDir, { recursive: true, force: true });
  });

  test('a materialized write is read by the watcher without exposing temporary files', async () => {
    const sink = watcherSink();
    const { observed, observations, touched } = sink;
    const { handle, watcher } = await startScriptedWatcher(folder, sink);
    handles.push(handle);
    const m = new Materializer({
      boundFolder: folder,
      custody,
      fsAdapter: reportingFs(watcher, sink),
    });

    await m.materialize({
      key: KEY,
      relPath: 'note.md',
      absPath: join(folder, 'note.md'),
      content: 'materialized body\n',
      replicaUpdate: bytes(1),
      seq: 1,
      accountedBytes: null,
    });

    await waitFor(() => observed.includes('note.md'));
    expect(observed.some((p) => p.includes('.tmp.'))).toBe(false);
    expect(touched.some((p) => p.includes('.tmp.'))).toBe(false);
    expect(observations).toContainEqual(
      expect.objectContaining({ relPath: 'note.md', content: 'materialized body\n' }),
    );
    expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('materialized body\n');
  });

  test('a genuine external edit is read with its current bytes', async () => {
    const m = new Materializer({ boundFolder: folder, custody });
    await m.materialize({
      key: KEY,
      relPath: 'note.md',
      absPath: join(folder, 'note.md'),
      content: 'agreed body\n',
      replicaUpdate: bytes(1),
      seq: 1,
      accountedBytes: null,
    });

    const sink = watcherSink();
    const { observed, observations } = sink;
    const { handle, watcher } = await startScriptedWatcher(folder, sink);
    handles.push(handle);

    const edited = join(folder, 'note.md');
    const fd = openSync(edited, 'w');
    watcher.emit('change', edited);
    writeSync(fd, 'a human hand edit\n');
    closeSync(fd);
    watcher.emit('change', edited);
    await waitFor(() => observed.includes('note.md'));
    expect(observations).toContainEqual(
      expect.objectContaining({ relPath: 'note.md', content: 'a human hand edit\n' }),
    );
    expect(readFileSync(join(folder, 'note.md'), 'utf8')).toBe('a human hand edit\n');
  });
});

describe('full server-to-disk materialization', () => {
  let server: TestServer;

  beforeAll(async () => {
    server = await createTestServer();
  }, HARNESS_BOOT_TIMEOUT_MS);

  afterAll(async () => {
    await server.cleanup();
  });

  test('server content reaches a distinct bound folder and is read by the watcher', async () => {
    const boundFolder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-bound-')));
    const dbDir = mkdtempSync(join(tmpdir(), 'ok-daemon-bound-db-'));
    expect(boundFolder).not.toBe(server.contentDir);

    const documentPath = `daemon-${crypto.randomUUID()}.md`;
    writeFileSync(
      join(server.contentDir, documentPath),
      '# Server Doc\n\nauthored on the server\n',
      'utf-8',
    );
    await awaitFileWatcherIndexed(server, documentPath);
    const conn = await bindGuardedDoc({
      serverUrl: server.baseUrl,
      documentPath,
      path: documentPath,
    });
    const custody = CustodyStore.open(join(dbDir, 'custody.db'));
    const key: DocKey = { workspaceId: 'ws-harness', docId: documentPath };
    const sink = watcherSink();
    const { observed, observations, touched } = sink;
    const { handle: watcher, watcher: native } = await startScriptedWatcher(boundFolder, sink);
    const materializer = new Materializer({
      boundFolder,
      custody,
      fsAdapter: reportingFs(native, sink),
    });

    try {
      const relPath = documentPath;
      expect(conn.readSource()).toBe('# Server Doc\n\nauthored on the server\n');
      await materializer.materialize({
        key,
        relPath,
        absPath: join(boundFolder, relPath),
        content: conn.readSource(),
        replicaUpdate: conn.snapshot(),
        seq: 1,
        accountedBytes: null,
      });

      await waitFor(() => observed.includes(relPath));
      expect(observations).toContainEqual(
        expect.objectContaining({ relPath, content: '# Server Doc\n\nauthored on the server\n' }),
      );
      expect(readFileSync(join(boundFolder, relPath), 'utf8')).toBe(
        '# Server Doc\n\nauthored on the server\n',
      );
      expect(observed.some((path) => path.includes('.tmp.'))).toBe(false);
      expect(touched.some((path) => path.includes('.tmp.'))).toBe(false);
    } finally {
      await watcher.close();
      conn.destroy();
      custody.close();
      rmSync(boundFolder, { recursive: true, force: true });
      rmSync(dbDir, { recursive: true, force: true });
    }
  });
});

describe('Materializer containment invariant', () => {
  let root: string;
  let folder: string;
  let outside: string;
  let dbDir: string;
  let custody: CustodyStore;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-mat-sym-')));
    folder = join(root, 'content');
    outside = join(root, 'outside');
    mkdirSync(folder, { recursive: true });
    mkdirSync(outside, { recursive: true });
    dbDir = mkdtempSync(join(tmpdir(), 'ok-daemon-mat-sym-db-'));
    custody = CustodyStore.open(join(dbDir, 'custody.db'));
  });

  afterEach(() => {
    custody.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(dbDir, { recursive: true, force: true });
  });

  test('an absPath outside the bound folder is refused before any custody phase', async () => {
    const escaped = join(outside, 'note.md');
    await expect(
      new Materializer({ boundFolder: folder, custody }).materialize({
        key: KEY,
        relPath: 'note.md',
        absPath: escaped,
        content: 'PAYLOAD',
        replicaUpdate: bytes(1, 2, 3),
        seq: 1,
        accountedBytes: null,
      }),
    ).rejects.toBeInstanceOf(WriteEscapeError);

    expect(readdirSync(outside)).toEqual([]);
    expect(custody.readReplica(KEY)).toBeNull();
  });
});
