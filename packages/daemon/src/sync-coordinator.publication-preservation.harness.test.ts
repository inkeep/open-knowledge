import {
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileRouteOfName } from '@inkeep/openknowledge-core/route-admit';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import {
  createTestClient,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestClient,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore } from './custody-store.ts';
import type { DaemonEvent } from './events.ts';
import { seedCloudDocument, watcherNotifications } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { daemonFsAdapter } from './materializer.ts';
import { SyncCoordinator } from './sync-coordinator.ts';
import { restoreTestTelemetryAfter } from './test-telemetry.test-helper.ts';

let server: TestServer;
const spanExporter = new InMemorySpanExporter();

beforeAll(async () => {
  trace.setGlobalTracerProvider(
    new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spanExporter)] }),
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

const strategies = ['mine', 'cloud', 'both'] as const;
const cases = [
  ...(['before publication', 'through an open descriptor'] as const).flatMap((window) =>
    strategies.map((strategy) => ({
      window,
      strategy,
      afterHold: 'none' as const,
      label: `retains a captured folder save ${window} and resolves with ${strategy}`,
    })),
  ),
  ...strategies.map((strategy) => ({
    window: 'through an open descriptor' as const,
    strategy,
    afterHold: 'edit' as const,
    label: `resolves a retained version beside a newer folder save with ${strategy}`,
  })),
  {
    window: 'through an open descriptor' as const,
    strategy: 'both' as const,
    afterHold: 'unlink' as const,
    label: 'keep both retains the selected folder version when the live file is absent',
  },
  ...(['repair-file', 'repair-folder'] as const).map((afterHold) => ({
    window: 'before publication' as const,
    strategy: 'cloud' as const,
    afterHold,
    label: `${afterHold} preserves a held publication and its resolvable conflict`,
  })),
  {
    window: 'after a local restoration' as const,
    strategy: 'cloud' as const,
    afterHold: 'none' as const,
    label:
      'a late observation of a superseded folder save holds the cloud edit back and is kept as the folder side of a conflict',
  },
];

for (const { window, strategy, afterHold, label } of cases) {
  test(
    label,
    async () => {
      const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-publication-folder-')));
      const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-publication-state-')));
      const docName = `publication-${crypto.randomUUID()}`;
      const relPath = `${docName}.md`;
      const absPath = join(folder, relPath);
      const base = `# ${docName}\n\nThe base paragraph.\n`;
      const incoming = base.replace('base paragraph', 'peer paragraph');
      const local = base.replace('base paragraph', 'folder paragraph');
      const initialObserved = Promise.withResolvers<void>();
      const restoredObserved = Promise.withResolvers<void>();
      const reached = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const captured = Promise.withResolvers<void>();
      const deliver = Promise.withResolvers<void>();
      const delayed: Promise<void>[] = [];
      const peers: TestClient[] = [];
      let coordinator: SyncCoordinator | undefined;
      const events: DaemonEvent[] = [];
      const warnings: unknown[] = [];
      let armed = false;
      let gated = false;
      let staged: string | undefined;
      let descriptor: number | undefined;
      let descriptorWritten = false;
      let announced = false;
      const notifications = watcherNotifications(folder);
      const write = (path: string, content: string) => {
        if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
          throw new Error('Fixture writes refuse symlinks');
        }
        writeFileSync(path, content);
        if (path === absPath) notifications.notify('change', absPath);
      };
      const actualWrite = daemonFsAdapter.writeFile;
      const writeSpy = vi
        .spyOn(daemonFsAdapter, 'writeFile')
        .mockImplementation(async (path, content, options) => {
          await actualWrite(path, content, options);
          if (armed && dirname(path) === folder && readFileSync(path, 'utf8') === incoming)
            staged = path.replace('.publication-draft.tmp.', '.publication-stage.tmp.');
        });
      const actualRename = daemonFsAdapter.rename;
      const renameSpy = vi.spyOn(daemonFsAdapter, 'rename').mockImplementation(async (from, to) => {
        if (armed && !gated && staged && (from === absPath || to === absPath)) {
          expect(readFileSync(staged, 'utf8')).toBe(incoming);
          gated = true;
          reached.resolve();
          await release.promise;
        }
        await actualRename(from, to);
      });
      const actualPublish = daemonFsAdapter.publish;
      if (actualPublish === undefined)
        throw new Error('The production publisher must expose its file effect');
      const publishSpy = vi
        .spyOn(daemonFsAdapter, 'publish')
        .mockImplementation(async (from, to) => {
          await actualPublish(from, to);
          if (
            armed &&
            descriptor !== undefined &&
            !descriptorWritten &&
            from === staged &&
            to === absPath
          ) {
            writeFileSync(descriptor, local);
            ftruncateSync(descriptor, Buffer.byteLength(local));
            fsyncSync(descriptor);
            descriptorWritten = true;
          }
        });
      const actualBatch = SyncCoordinator.prototype.handleBatch;
      const batchSpy = vi
        .spyOn(SyncCoordinator.prototype, 'handleBatch')
        .mockImplementation(function (batch) {
          if (
            armed &&
            batch.some(
              (event) => 'content' in event && event.relPath === relPath && event.content === local,
            )
          ) {
            const pending = deliver.promise.then(() => actualBatch.call(this, batch));
            delayed.push(pending);
            captured.resolve();
            return pending;
          }
          const done = actualBatch.call(this, batch);
          if (
            batch.some(
              (event) => 'content' in event && event.relPath === relPath && event.content === base,
            )
          ) {
            void done.then(() => {
              initialObserved.resolve();
              if (armed && window === 'after a local restoration') restoredObserved.resolve();
            });
          }
          return done;
        });
      onTestFinished(async () => {
        notifications.restore();
        batchSpy.mockRestore();
        renameSpy.mockRestore();
        writeSpy.mockRestore();
        publishSpy.mockRestore();
        release.resolve();
        deliver.resolve();
        await Promise.all(delayed);
        if (descriptor !== undefined) closeSync(descriptor);
        await coordinator?.stop();
        for (const peer of peers) await peer.cleanup();
        rmSync(folder, { recursive: true, force: true });
        rmSync(stateDir, { recursive: true, force: true });
      });
      if (afterHold === 'repair-file' || afterHold === 'repair-folder')
        await seedCloudDocument(server, docName, base);
      else write(join(server.contentDir, relPath), base);
      const peer = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
      peers.push(peer);
      coordinator = await SyncCoordinator.start({
        folderSync: 'legacy-local',
        folder,
        stateDir,
        serverUrl: server.baseUrl,
        workspaceId: docName,
        changeDriven: false,
        docFilter: (name) => name === docName,
        logger: createDaemonLogger('publication-preservation-test', {
          level: 'warn',
          destination: { write: (record) => warnings.push(JSON.parse(record)) },
        }),
        onEvent: (event) => {
          events.push(event);
          if (
            event.kind === 'materialized' &&
            event.docName === docName &&
            !announced &&
            readFileSync(absPath, 'utf8') === base
          ) {
            announced = true;
            notifications.notify('add', absPath);
          }
        },
      });
      await coordinator.initialScanSettled;
      await coordinator.bindExisting(docName, relPath);
      await initialObserved.promise;
      const live = coordinator;
      const settledQuiet = async () => {
        let last = -1;
        await pollUntil(
          () => {
            const detail = live.settlingDetail();
            const stable = detail.generation === last && detail.pendingRelevance === 0;
            last = detail.generation;
            return stable;
          },
          15_000,
          250,
        );
        await live.settled;
      };
      spanExporter.reset();
      if (window === 'through an open descriptor') descriptor = openSync(absPath, 'r+');
      armed = true;
      if (window === 'after a local restoration') {
        write(absPath, local);
        await captured.promise;
        write(absPath, base);
        await restoredObserved.promise;
      }
      peer.doc.transact(() => {
        const offset = base.indexOf('base paragraph');
        peer.ytext.delete(offset, 'base paragraph'.length);
        peer.ytext.insert(offset, 'peer paragraph');
      });
      if (window === 'after a local restoration') {
        await pollUntil(() => getServerState(server, docName)?.ytext.toString() === incoming);
        await coordinator.reconcileServerIndex();
        expect(readFileSync(absPath, 'utf8')).toBe(base);
        deliver.resolve();
        await Promise.all(delayed);
        await pollUntil(() =>
          live
            .stuckDocs()
            .some((entry) => entry.docName === docName && entry.reason === 'conflict'),
        );
      } else {
        await reached.promise;
        expect(readFileSync(absPath, 'utf8')).toBe(base);
        if (window === 'before publication') {
          write(absPath, local);
          await captured.promise;
        }
        const publicationFinished = actualBatch.call(coordinator, []);
        release.resolve();
        await publicationFinished;
      }
      if (window === 'through an open descriptor') {
        expect(descriptorWritten).toBe(true);
        expect(readFileSync(absPath, 'utf8')).toBe(incoming);
      }
      const conflict = await coordinator.conflictContent(docName);
      expect(conflict).toMatchObject({ base, ours: local, theirs: incoming });
      expect(coordinator.stuckDocs()).toContainEqual(
        expect.objectContaining({ docName, reason: 'conflict' }),
      );
      const custody = CustodyStore.open(join(stateDir, 'custody.db'));
      try {
        expect(custody.readConflicts({ workspaceId: docName, docId: docName })).toContainEqual(
          expect.objectContaining({ ours: local, theirs: incoming }),
        );
      } finally {
        custody.close();
      }
      if (window === 'before publication' && strategy === 'mine' && afterHold === 'none') {
        expect
          .soft(warnings)
          .toContainEqual(
            expect.objectContaining({ docId: docName, holdReason: 'unaccounted-file' }),
          );
        const spans = spanExporter
          .getFinishedSpans()
          .filter(
            (span) => span.name === 'daemon.materialize' && span.attributes['doc.name'] === docName,
          );
        expect(spans.length).toBeGreaterThan(0);
        expect.soft(spans.at(-1)?.attributes['publication.hold_reason']).toBe('unaccounted-file');
        expect(spans.at(-1)?.attributes).not.toHaveProperty('relPath');
        expect(spans.at(-1)?.attributes).not.toHaveProperty('local');
        expect(spans.at(-1)?.attributes).not.toHaveProperty('incoming');
      }
      deliver.resolve();
      await Promise.all(delayed);
      await settledQuiet();
      if (window === 'after a local restoration') {
        expect(readFileSync(absPath, 'utf8')).toBe(base);
        expect(getServerState(server, docName)?.ytext.toString()).toBe(incoming);
        const retainedVersions = new DatabaseSync(join(stateDir, 'custody.db'), { readOnly: true });
        try {
          expect(
            retainedVersions
              .prepare('SELECT bytes FROM recovery_version WHERE workspace_id = ? AND doc_id = ?')
              .all(docName, docName)
              .map((row) => new TextDecoder().decode(row.bytes as Uint8Array)),
          ).toContain(local);
        } finally {
          retainedVersions.close();
        }
        return;
      }
      if (afterHold === 'repair-file' || afterHold === 'repair-folder') {
        const heldWarnings = () =>
          warnings.filter(
            (record) =>
              typeof record === 'object' &&
              record !== null &&
              'docId' in record &&
              record.docId === docName &&
              'holdReason' in record,
          );
        expect(heldWarnings()).toHaveLength(1);
        const before = await coordinator.conflictContent(docName);
        const trashEntries = () =>
          existsSync(join(stateDir, 'trash'))
            ? readdirSync(join(stateDir, 'trash'), { recursive: true }).sort()
            : [];
        const priorTrash = trashEntries();
        const state = CustodyStore.open(join(stateDir, 'custody.db'));
        let publicationId: string | undefined;
        try {
          publicationId = state.readPublication({ workspaceId: docName, docId: docName })?.id;
        } finally {
          state.close();
        }
        expect(publicationId).toBeDefined();
        const repaired =
          afterHold === 'repair-file'
            ? await coordinator.repairDoc(docName)
            : await coordinator.repairFolder();
        expect.soft(repaired).toEqual({ ok: true });
        expect.soft(heldWarnings()).toHaveLength(1);
        expect.soft(trashEntries()).toEqual(priorTrash);
        expect.soft(await coordinator.conflictContent(docName)).toEqual(before);
        expect
          .soft(coordinator.stuckDocs())
          .toContainEqual(expect.objectContaining({ docName, reason: 'conflict' }));
        expect.soft(events).toContainEqual(
          expect.objectContaining({
            kind: 'repair',
            scope: 'file',
            docName,
            outcome: 'conflict',
          }),
        );
        expect.soft(readFileSync(absPath, 'utf8')).toBe(local);
        const retained = CustodyStore.open(join(stateDir, 'custody.db'));
        try {
          expect
            .soft(retained.readPublication({ workspaceId: docName, docId: docName })?.id)
            .toBe(publicationId);
        } finally {
          retained.close();
        }
      }
      let selectedLocal = local;
      if (afterHold === 'edit') {
        selectedLocal = local.replace('folder paragraph', 'subsequent folder paragraph');
        write(absPath, selectedLocal);
      } else if (afterHold === 'unlink') rmSync(absPath);
      await settledQuiet();
      const current = await coordinator.conflictContent(docName);
      if (!current) throw new Error('The retained conflict must remain available');
      expect(current).toMatchObject({ ours: selectedLocal, theirs: incoming });
      expect(await coordinator.resolveDoc(docName, { strategy }, current.revision)).toMatchObject({
        ok: true,
      });
      const readServer = () => getServerState(server, docName)?.ytext.toString();
      if (strategy === 'mine') {
        await expect.poll(readServer).toBe(selectedLocal);
        expect(readFileSync(absPath, 'utf8')).toBe(selectedLocal);
      } else {
        await expect.poll(readServer).toBe(incoming);
        expect(readFileSync(absPath, 'utf8')).toBe(incoming);
        if (strategy === 'both') {
          const copies = readdirSync(folder).filter((name) =>
            name.startsWith(`${relPath}.sync-conflict-`),
          );
          expect(copies, 'Keep both must retain the selected local version').toHaveLength(1);
          const [copy = ''] = copies;
          expect(readFileSync(join(folder, copy), 'utf8')).toBe(selectedLocal);
          expect(fileRouteOfName(copy)).toBe('file');
          expect(readdirSync(server.contentDir).filter((name) => name.startsWith(docName))).toEqual(
            [relPath],
          );
        }
      }
      const preserved = () =>
        readdirSync(join(stateDir, 'trash'), {
          recursive: true,
          withFileTypes: true,
        })
          .filter((entry) => entry.isFile())
          .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'));
      if (window === 'after a local restoration' && strategy === 'cloud') {
        expect(preserved().filter((text) => text === local)).toHaveLength(1);
      }
      if (afterHold === 'edit') {
        expect(preserved()).toEqual(expect.arrayContaining([local, selectedLocal, incoming]));
        const persisted = new DatabaseSync(join(stateDir, 'custody.db'), { readOnly: true });
        try {
          const versions = persisted
            .prepare('SELECT bytes FROM recovery_version WHERE workspace_id = ? AND doc_id = ?')
            .all(docName, docName)
            .map((row) => {
              if (!(row.bytes instanceof Uint8Array)) throw new Error('Expected captured bytes');
              return new TextDecoder().decode(row.bytes);
            });
          expect(versions).toEqual(expect.arrayContaining([local, selectedLocal, incoming]));
        } finally {
          persisted.close();
        }
      }
      expect(coordinator.stuckDocs().find((entry) => entry.docName === docName)).toBeUndefined();
    },
    HARNESS_BOOT_TIMEOUT_MS,
  );
}
