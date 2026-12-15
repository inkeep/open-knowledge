import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  awaitFileWatcherIndexed,
  createTestClient,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestClient,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { createDaemonLogger } from './logger.ts';
import { SyncCoordinator, type SyncCoordinatorConfig } from './sync-coordinator.ts';
import { restoreTestTelemetryAfter } from './test-telemetry.test-helper.ts';

const exporter = new InMemorySpanExporter();
let server: TestServer;

beforeAll(async () => {
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  trace.setGlobalTracerProvider(provider);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  context.setGlobalContextManager(new AsyncLocalStorageContextManager());

  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await restoreTestTelemetryAfter(
    () => server.cleanup(),
    () => {
      trace.disable();
      propagation.disable();
      context.disable();
    },
  );
});

describe('composed edit-propagation trace chain', () => {
  let folder: string;
  let stateDir: string;
  const coordinators: SyncCoordinator[] = [];
  const clients: TestClient[] = [];

  beforeEach(() => {
    exporter.reset();
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-otel-folder-')));
    stateDir = mkdtempSync(join(tmpdir(), 'ok-daemon-otel-state-'));
  });

  afterEach(async () => {
    for (const coordinator of coordinators.splice(0)) await coordinator.stop();
    for (const client of clients.splice(0)) await client.cleanup();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  const silent = createDaemonLogger('otel-e2e', { level: 'silent' });

  function spansNamed(name: string): ReadableSpan[] {
    return exporter.getFinishedSpans().filter((s) => s.name === name);
  }

  function spansFor(name: string, docName: string): ReadableSpan[] {
    return spansNamed(name).filter((s) => s.attributes['doc.name'] === docName);
  }

  async function startCoordinator(
    docPrefix: string,
    overrides: Pick<SyncCoordinatorConfig, 'watchFolder'> = {},
  ): Promise<SyncCoordinator> {
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      changeDriven: false,
      folder,
      serverUrl: server.baseUrl,
      workspaceId: `ws-${docPrefix}`,
      stateDir,
      holdbackMs: 25,
      syncTimeoutMs: 15_000,
      logger: silent,
      docFilter: (name) => name.startsWith(docPrefix),
      ...overrides,
    });
    coordinators.push(coordinator);
    return coordinator;
  }

  test('a rename reported across watcher batches pairs in one settled pass and records how it paired', async () => {
    const doc = `otelmv-${crypto.randomUUID()}`;
    const content = '# OTel move\n\nmoved on disk\n';
    writeFileSync(join(folder, `${doc}-a.md`), content, 'utf-8');
    const coordinator = await startCoordinator('otelmv', { watchFolder: false });
    await pollUntil(() => getServerState(server, `${doc}-a`)?.ytext.toString() === content);
    await coordinator.handleBatch([]);

    renameSync(join(folder, `${doc}-a.md`), join(folder, `${doc}-b.md`));
    await coordinator.handleBatch([
      { kind: 'add', relPath: `${doc}-b.md`, absPath: join(folder, `${doc}-b.md`), content },
    ]);

    const op = spansFor('daemon.op', `${doc}-b`)[0];
    expect(op?.attributes['op.kind']).toBe('rename');
    expect(op?.attributes['rename.origin']).toBe('vacated');
    expect(op?.attributes['rename.match']).toBe('inode');
  });

  test('a rename found by the moved-file search records its origin and the search counts', async () => {
    const doc = `otelsearch-${crypto.randomUUID()}`;
    const coordinator = await startCoordinator('otelsearch', { watchFolder: false });
    const content = '# OTel search\n\nmoved before its add arrived\n';
    writeFileSync(join(folder, `${doc}-a.md`), content, 'utf-8');
    await pollUntil(() => getServerState(server, `${doc}-a`)?.ytext.toString() === content);
    await coordinator.handleBatch([]);

    renameSync(join(folder, `${doc}-a.md`), join(folder, `${doc}-b.md`));
    await coordinator.handleBatch([
      { kind: 'unlink', relPath: `${doc}-a.md`, absPath: join(folder, `${doc}-a.md`) },
    ]);

    expect(spansFor('daemon.op', `${doc}-b`)[0]?.attributes).toMatchObject({
      'op.kind': 'rename',
      'rename.origin': 'moved-destination',
      'rename.match': 'inode',
    });
    const batch = spansNamed('daemon.watch.batch').at(-1);
    expect(batch?.attributes).toMatchObject({
      'batch.search_read': 1,
      'batch.search_unreadable': 0,
      'batch.search_paired': 1,
    });
    expect(Number(batch?.attributes['batch.search_files'])).toBeGreaterThanOrEqual(1);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a new directory rescan reads the readable files beside one it cannot read',
    async () => {
      const dir = `otelunread-${crypto.randomUUID()}`;
      const coordinator = await startCoordinator('otelunread', { watchFolder: false });
      await coordinator.initialScanSettled;
      mkdirSync(join(folder, dir));
      writeFileSync(join(folder, dir, 'one.md'), '# One\n', 'utf-8');
      writeFileSync(join(folder, dir, 'two.md'), '# Two\n', 'utf-8');
      writeFileSync(join(folder, dir, 'locked.md'), '# Locked\n', 'utf-8');
      chmodSync(join(folder, dir, 'locked.md'), 0o000);
      try {
        await coordinator.handleBatch([
          { kind: 'addDir', relPath: dir, absPath: join(folder, dir) },
        ]);

        expect(spansNamed('daemon.settle.observe').at(-1)?.attributes).toMatchObject({
          'observe.scope': 'hints',
          'observe.subtrees': 1,
          'observe.files': 3,
          'observe.read': 3,
          'observe.unreadable': 1,
        });
        await pollUntil(
          () =>
            getServerState(server, `${dir}/one`)?.ytext.toString() === '# One\n' &&
            getServerState(server, `${dir}/two`)?.ytext.toString() === '# Two\n',
        );
      } finally {
        chmodSync(join(folder, dir, 'locked.md'), 0o644);
      }
    },
  );

  test('a new directory rescan reports what it read, and trusts the recorded stat of files it already synced', async () => {
    const dir = `otelrescan-${crypto.randomUUID()}`;
    const coordinator = await startCoordinator('otelrescan', { watchFolder: false });
    await coordinator.initialScanSettled;
    mkdirSync(join(folder, dir));
    writeFileSync(join(folder, dir, 'one.md'), '# One\n', 'utf-8');
    writeFileSync(join(folder, dir, 'two.md'), '# Two\n', 'utf-8');

    await coordinator.handleBatch([{ kind: 'addDir', relPath: dir, absPath: join(folder, dir) }]);

    expect(spansNamed('daemon.settle.observe').at(-1)?.attributes).toMatchObject({
      'observe.scope': 'hints',
      'observe.subtrees': 1,
      'observe.files': 2,
      'observe.read': 2,
      'observe.trusted': 0,
      'observe.unreadable': 0,
    });
    await pollUntil(
      () =>
        getServerState(server, `${dir}/one`)?.ytext.toString() === '# One\n' &&
        getServerState(server, `${dir}/two`)?.ytext.toString() === '# Two\n',
    );

    await coordinator.handleBatch([{ kind: 'addDir', relPath: dir, absPath: join(folder, dir) }]);
    expect(spansNamed('daemon.settle.observe').at(-1)?.attributes).toMatchObject({
      'observe.files': 2,
      'observe.read': 0,
      'observe.trusted': 2,
    });
  });

  test('intake counts the daemon’s own writes and a stale unlink of its file as echoes, never a same-text replacement', async () => {
    const doc = `otelecho-${crypto.randomUUID()}`;
    const relPath = `${doc}.md`;
    const content = '# OTel echo\n\nwritten by the daemon\n';
    writeFileSync(join(server.contentDir, relPath), content, 'utf-8');
    await awaitFileWatcherIndexed(server, doc);
    const coordinator = await startCoordinator('otelecho');
    await coordinator.initialScanSettled;
    await coordinator.bindExisting(doc, relPath);
    const abs = join(folder, relPath);
    await pollUntil(() => existsSync(abs) && readFileSync(abs, 'utf-8') === content);
    const userDoc = `otelecho-user-${crypto.randomUUID()}`;
    const userRelPath = `${userDoc}.md`;
    const userContent = '# OTel echo\n\nreplaced by the user with the same text\n';
    writeFileSync(join(server.contentDir, userRelPath), userContent, 'utf-8');
    await awaitFileWatcherIndexed(server, userDoc);
    await coordinator.initialScanSettled;
    await coordinator.bindExisting(userDoc, userRelPath);
    const userAbs = join(folder, userRelPath);
    await pollUntil(() => existsSync(userAbs) && readFileSync(userAbs, 'utf-8') === userContent);
    const replacement = join(folder, `${userDoc}.tmp`);
    writeFileSync(replacement, userContent, 'utf-8');
    renameSync(replacement, userAbs);
    const dir = `otelecho-dir-${crypto.randomUUID()}`;
    mkdirSync(join(folder, dir));

    await coordinator.handleBatch([
      { kind: 'change', relPath, absPath: abs, content },
      { kind: 'change', relPath: userRelPath, absPath: userAbs, content: userContent },
      { kind: 'unlink', relPath, absPath: abs },
      { kind: 'addDir', relPath: dir, absPath: join(folder, dir) },
    ]);

    const intake = spansNamed('daemon.watch.intake').find(
      (s) => s.attributes['intake.events'] === 4,
    );
    expect(intake?.attributes['intake.echoes']).toBe(2);
  });

  test('a disk create yields the full stitched up-sync chain', async () => {
    const doc = `otelup-${crypto.randomUUID()}`;
    await startCoordinator('otelup');

    const content = '# OTel up\n\nborn on disk\n';
    writeFileSync(join(folder, `${doc}.md`), content, 'utf-8');
    await pollUntil(() => getServerState(server, doc)?.ytext.toString() === content);

    await pollUntil(() => spansFor('daemon.op', doc).length > 0);
    expect(spansNamed('daemon.watch.batch').length).toBeGreaterThan(0);
    const op = spansFor('daemon.op', doc)[0];
    expect(op?.attributes['op.kind']).toBe('create');
    expect(op?.attributes['create.resolution']).toBe('no-collision');
    expect(spansFor('daemon.mint', doc)).toHaveLength(1);
    expect(spansFor('daemon.room.bind', doc).length).toBeGreaterThan(0);
    expect(spansFor('daemon.custody.commit', doc).length).toBeGreaterThan(0);

    const mint = spansFor('daemon.mint', doc)[0];
    const createPage = spansNamed('HTTP POST /api/create-page').find(
      (s) => s.spanContext().traceId === mint?.spanContext().traceId,
    );
    expect(createPage).toBeDefined();

    const lookupRoute = '/v1/brains/{brainId}/documents/lookup';
    const probes = spansNamed(`HTTP GET ${lookupRoute}`)
      .filter(
        (s) =>
          s.attributes['doc.name'] === doc &&
          s.spanContext().traceId === mint?.spanContext().traceId,
      )
      .sort((a, b) => a.startTime[0] - b.startTime[0] || a.startTime[1] - b.startTime[1]);
    expect(probes.length).toBeGreaterThan(0);
    expect(probes[0]?.attributes).toMatchObject({
      'http.route': lookupRoute,
      'url.path': '/v1/brains/local/documents/lookup',
      'http.response.status_code': 404,
      'api.document.existence_source': 'none',
    });
    expect(spansFor('daemon.room.bind', doc).map((s) => s.spanContext().spanId)).toContain(
      probes[0]?.parentSpanContext?.spanId,
    );

    await pollUntil(() =>
      spansFor('observer.dispatch', doc).some((s) => (s.links ?? []).length > 0),
    );

    const batch = spansNamed('daemon.watch.batch')[0];
    expect(hrToMs(batch?.startTime)).toBeLessThanOrEqual(hrToMs(mint?.startTime));
    expect(hrToMs(mint?.startTime)).toBeLessThanOrEqual(hrToMs(createPage?.startTime));
  });

  test('a server edit yields the down-sync chain to the file', async () => {
    const doc = `oteldown-${crypto.randomUUID()}`;
    const initial = '# OTel down\n\nseed\n';
    writeFileSync(join(server.contentDir, `${doc}.md`), initial, 'utf-8');

    const coordinator = await startCoordinator('oteldown');
    await coordinator.initialScanSettled;
    await coordinator.bindExisting(doc, `${doc}.md`);
    await pollUntil(() => {
      const abs = join(folder, `${doc}.md`);
      return existsSync(abs) && readFileSync(abs, 'utf-8') === initial;
    });
    exporter.reset();

    const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
    clients.push(client);
    const edited = '# OTel down\n\nedited by a peer\n';
    client.doc.transact(() => {
      client.ytext.delete(0, client.ytext.length);
      client.ytext.insert(0, edited);
    });
    await pollUntil(() => {
      const abs = join(folder, `${doc}.md`);
      return existsSync(abs) && readFileSync(abs, 'utf-8') === edited;
    });

    await pollUntil(() => spansFor('daemon.materialize', doc).length > 0);
    const change = spansFor('daemon.server_change', doc)[0];
    const materialize = spansFor('daemon.materialize', doc)[0];
    expect(change?.attributes['server_change.action']).toBe('materialize');
    expect(materialize?.spanContext().traceId).toBe(change?.spanContext().traceId);
    expect(hrToMs(change?.startTime)).toBeLessThanOrEqual(hrToMs(materialize?.startTime));
  });
});

function hrToMs(time: readonly [number, number] | undefined): number {
  if (time === undefined) return Number.NaN;
  return time[0] * 1_000 + time[1] / 1_000_000;
}
