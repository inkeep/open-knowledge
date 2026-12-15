import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
} from 'vitest';
import {
  createTestClient,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestClient,
  type TestServer,
  wait,
} from '../../app/tests/integration/test-harness.ts';
import type { DaemonEvent } from './events.ts';
import { FAILURE_FIXTURES, type FailureInjector } from './failure-classes.ts';
import {
  cloudDocumentText,
  listCloudDocNames,
  seedCloudDocument,
} from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { SyncCoordinator } from './sync-coordinator.ts';
import { restoreTestTelemetryAfter } from './test-telemetry.test-helper.ts';
import type { DaemonTransport } from './transport.ts';

const exporter = new InMemorySpanExporter();
let server: TestServer;

beforeAll(async () => {
  trace.setGlobalTracerProvider(
    new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }),
  );
  context.setGlobalContextManager(new AsyncLocalStorageContextManager());
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await restoreTestTelemetryAfter(
    () => server.cleanup(),
    () => {
      trace.disable();
      context.disable();
    },
  );
});

type Form = 'NFC' | 'NFD';

const RECONCILE_TICKS = 10;

describe('a document whose disk and record spellings differ only by Unicode normalisation', () => {
  let folder: string;
  let stateDir: string;
  let events: DaemonEvent[];
  let requests: { createPage: string[]; renamePath: string[]; deletePath: string[] };
  const coordinators: SyncCoordinator[] = [];
  const clients: TestClient[] = [];
  const silent = createDaemonLogger('unicode-e2e', { level: 'silent' });

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-unicode-folder-')));
    stateDir = mkdtempSync(join(tmpdir(), 'ok-daemon-unicode-state-'));
    events = [];
    requests = { createPage: [], renamePath: [], deletePath: [] };
    exporter.reset();
  });

  afterEach(async () => {
    for (const coordinator of coordinators.splice(0)) await coordinator.stop();
    for (const client of clients.splice(0)) await client.cleanup();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  const countingTransport: DaemonTransport = {
    fetch: (input, init) => {
      if (input.includes('/api/create-page')) requests.createPage.push(String(init?.body));
      if (input.includes('/api/rename-path')) requests.renamePath.push(String(init?.body));
      if (input.includes('/api/delete-path')) requests.deletePath.push(String(init?.body));
      return globalThis.fetch(input, init);
    },
  };

  function spellings(): { prefix: string; name: Record<Form, string> } {
    const prefix = `nfold-${crypto.randomUUID().slice(0, 8)}`;
    const stem = `${prefix}-café-résumé`;
    const name = { NFC: stem.normalize('NFC'), NFD: stem.normalize('NFD') };
    expect(name.NFC).not.toBe(name.NFD);
    expect(name.NFC.normalize('NFC')).toBe(name.NFD.normalize('NFC'));
    return { prefix, name };
  }

  async function startCoordinator(
    prefix: string,
    maxResidentBindings?: number,
    failureInjector?: FailureInjector,
  ): Promise<SyncCoordinator> {
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      changeDriven: false,
      ...(maxResidentBindings !== undefined && { maxResidentBindings }),
      ...(failureInjector !== undefined && { failureInjector }),
      folder,
      serverUrl: server.baseUrl,
      workspaceId: `ws-${prefix}`,
      stateDir,
      holdbackMs: 25,
      syncTimeoutMs: 15_000,
      reconcileIntervalMs: 600_000,
      inventoryIntervalMs: 0,
      logger: silent,
      docFilter: (name) => name.startsWith(prefix),
      onEvent: (event) => events.push(event),
      transport: countingTransport,
    });
    coordinators.push(coordinator);
    await coordinator.initialScanSettled;
    return coordinator;
  }

  async function seedServerDoc(docName: string, body: string): Promise<void> {
    await seedCloudDocument(server, docName, body);
  }

  function serverText(docName: string): Promise<string | null> {
    return cloudDocumentText(server.baseUrl, docName);
  }

  function fileText(relPath: string): string | null {
    const abs = join(folder, relPath);
    return existsSync(abs) ? readFileSync(abs, 'utf-8') : null;
  }

  function diskEntriesFolding(stem: string): string[] {
    return readdirSync(folder).filter(
      (entry) => entry.normalize('NFC') === `${stem}.md`.normalize('NFC'),
    );
  }

  async function serverDocsFolding(stem: string): Promise<string[]> {
    return (await listCloudDocNames(server.baseUrl)).filter(
      (name) => name.normalize('NFC') === stem.normalize('NFC'),
    );
  }

  function watchBatchSpans(): number {
    return exporter.getFinishedSpans().filter((span) => span.name === 'daemon.watch.batch').length;
  }

  function eventsOf(kind: DaemonEvent['kind']): DaemonEvent[] {
    return events.filter((event) => event.kind === kind);
  }

  async function runReconcileTicks(coordinator: SyncCoordinator): Promise<void> {
    for (let tick = 0; tick < RECONCILE_TICKS; tick++) {
      await coordinator.reconcileServerIndex();
    }
  }

  async function editCloud(docName: string, body: string): Promise<void> {
    const client = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
    clients.push(client);
    client.doc.transact(() => {
      client.ytext.delete(0, client.ytext.length);
      client.ytext.insert(0, body);
    });
  }

  async function settleWatcher(coordinator: SyncCoordinator): Promise<void> {
    await wait(300);
    await coordinator.reconcileServerIndex();
  }

  test
    .skipIf(process.platform !== 'linux')
    .each([{ strategy: 'cloud' }, { strategy: 'both' }] as const)(
    'a conflict raised on an NFC file that is re-spelled NFD while stopped resolves with $strategy onto the disk file, not an NFC twin',
    async ({ strategy }) => {
      const { prefix, name } = spellings();
      const recordName = name.NFC;
      const recordRel = `${recordName}.md`;
      const diskRel = `${name.NFD}.md`;
      const seeded = '# Café\n\nseeded in the cloud\n';
      const edited = '# Café\n\nedited on disk\n';
      await seedServerDoc(recordName, seeded);
      writeFileSync(join(folder, recordRel), edited, 'utf-8');

      const first = await startCoordinator(prefix, undefined, (site, ctx) =>
        site === 'batch-op' && ctx.docName === recordName ? FAILURE_FIXTURES.internal() : null,
      );
      await pollUntil(() => first.stuckDocs().length > 0, 15_000);
      expect(await first.repairDoc(recordName)).toEqual({ ok: true });
      expect(first.stuckDocs()).toMatchObject([
        { docName: recordName, relPath: recordRel, reason: 'conflict' },
      ]);
      await first.stop();

      renameSync(join(folder, recordRel), join(folder, diskRel));
      const second = await startCoordinator(prefix);
      expect(second.stuckDocs()).toMatchObject([{ relPath: recordRel, reason: 'conflict' }]);

      expect(await second.resolveDoc(recordName, { strategy })).toEqual({ ok: true });

      expect(diskEntriesFolding(recordName)).toEqual([diskRel]);
      expect(fileText(diskRel)).toBe(seeded);
      if (strategy === 'both') {
        const kept = readdirSync(folder).filter((entry) => entry.includes('.sync-conflict-'));
        expect(kept).toHaveLength(1);
        expect(kept.map((entry) => entry.normalize('NFD'))).toEqual(kept);
        expect(kept.map((entry) => fileText(entry))).toEqual([edited]);
      }
    },
    60_000,
  );

  test.skipIf(process.platform !== 'linux')(
    'a conflict on an NFC record whose file is re-spelled NFD while stopped applies a merged version onto the disk file',
    async () => {
      const { prefix, name } = spellings();
      const recordName = name.NFC;
      const recordRel = `${recordName}.md`;
      const diskRel = `${name.NFD}.md`;
      const seeded = '# Café\n\nseeded in the cloud\n';
      const edited = '# Café\n\nedited on disk\n';
      const merged = '# Café\n\nseeded in the cloud, then edited on disk\n';
      await seedServerDoc(recordName, seeded);
      writeFileSync(join(folder, recordRel), edited, 'utf-8');

      const first = await startCoordinator(prefix, undefined, (site, ctx) =>
        site === 'batch-op' && ctx.docName === recordName ? FAILURE_FIXTURES.internal() : null,
      );
      await pollUntil(() => first.stuckDocs().length > 0, 15_000);
      expect(await first.repairDoc(recordName)).toEqual({ ok: true });
      expect(first.stuckDocs()).toMatchObject([{ docName: recordName, reason: 'conflict' }]);
      await first.stop();

      renameSync(join(folder, recordRel), join(folder, diskRel));
      const second = await startCoordinator(prefix);
      expect(second.stuckDocs()).toMatchObject([{ relPath: recordRel, reason: 'conflict' }]);

      const shown = await second.conflictContent(recordName);
      expect(
        await second.resolveDoc(
          recordName,
          { strategy: 'content', content: merged },
          shown?.revision,
        ),
      ).toEqual({ ok: true });

      expect(diskEntriesFolding(recordName)).toEqual([diskRel]);
      expect(fileText(diskRel)).toBe(merged);
      await pollUntil(async () => (await serverText(recordName)) === merged, 20_000);
      expect(await serverDocsFolding(recordName)).toEqual([recordName]);
    },
    60_000,
  );

  test.skipIf(process.platform !== 'darwin').each([
    { record: 'NFC', disk: 'NFD' },
    { record: 'NFD', disk: 'NFC' },
  ] as const)(
    'on APFS a $record record materialized onto a $disk entry shares its inode and settles',
    async ({ record, disk }) => {
      const { prefix, name } = spellings();
      const recordName = name[record];
      const recordRel = `${recordName}.md`;
      const diskRel = `${name[disk]}.md`;
      const initial = '# Caf\u00e9\n\nseeded in the cloud\n';
      await seedServerDoc(recordName, initial);

      const coordinator = await startCoordinator(prefix);
      const binding = Promise.withResolvers<void>();
      const unsubscribe = coordinator.safety.onChange((status, previous) => {
        if (previous.phase !== 'settling' || status.phase !== 'ready') return;
        unsubscribe();
        binding.resolve(coordinator.bindExisting(recordName, recordRel));
      });
      onTestFinished(unsubscribe);
      writeFileSync(join(folder, diskRel), initial, 'utf-8');
      expect(statSync(join(folder, recordRel)).ino).toBe(statSync(join(folder, diskRel)).ino);
      await binding.promise;
      await coordinator.settled;
      expect(coordinator.residentBindingCount).toBe(1);
      expect(fileText(diskRel)).toBe(initial);
      expect(await coordinator.syncedLocation({ kind: 'document', docName: recordName })).toEqual({
        kind: 'located',
        relPath: diskRel,
        entry: 'file',
      });
      await runReconcileTicks(coordinator);
      const batchesBefore = watchBatchSpans();

      const edited = '# Caf\u00e9\n\nedited in the cloud\n';
      await editCloud(recordName, edited);
      await pollUntil(() => fileText(diskRel) === edited, 10_000);
      await settleWatcher(coordinator);
      await runReconcileTicks(coordinator);
      await coordinator.settled;

      expect(watchBatchSpans()).toBe(batchesBefore);
      expect(diskEntriesFolding(recordName)).toEqual([diskRel]);
      expect(await serverDocsFolding(recordName)).toEqual([recordName]);
      expect(await serverText(recordName)).toBe(edited);
      expect(requests).toEqual({ createPage: [], renamePath: [], deletePath: [] });
      expect(eventsOf('pushed')).toEqual([]);
      expect(eventsOf('renamed')).toEqual([]);
      expect(eventsOf('deleted')).toEqual([]);
      expect(eventsOf('doc-stuck')).toEqual([]);

      await coordinator.stop();
      const localEdit = '# Café\n\nedited on disk while stopped\n';
      writeFileSync(join(folder, diskRel), localEdit, 'utf-8');
      const restarted = await startCoordinator(prefix);
      await pollUntil(async () => {
        await restarted.reconcileServerIndex();
        return (await serverText(recordName)) === localEdit;
      }, 15_000);

      expect(eventsOf('doc-stuck')).toEqual([]);
      expect(await serverDocsFolding(recordName)).toEqual([recordName]);
      expect(requests).toEqual({ createPage: [], renamePath: [], deletePath: [] });
      expect(diskEntriesFolding(recordName)).toEqual([diskRel]);
    },
  );
});
