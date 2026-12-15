import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentWriteMdSuccessSchema } from '@inkeep/openknowledge-core';
import { warningsField } from '@inkeep/openknowledge-core/public-api';
import { FSWatcher } from 'chokidar';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  agentWriteMdRequest,
  createPageRequest,
  createTestClient,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestClient,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore } from './custody-store.ts';
import * as docTarget from './doc-target.ts';
import { listBrainEntries } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

async function seedCloudDocument(docName: string, markdown: string): Promise<void> {
  const created = await createPageRequest(server, { path: `${docName}.md` });
  if (!created.ok)
    throw new Error(`Fixture creation failed: ${created.status} ${await created.text()}`);
  expect(await created.json()).toMatchObject({ document: { path: `${docName}.md` } });
  const written = await agentWriteMdRequest(server, { docName, markdown, position: 'replace' });
  if (!written.ok)
    throw new Error(`Fixture seed failed: ${written.status} ${await written.text()}`);
  AgentWriteMdSuccessSchema.extend({ warnings: warningsField }).parse(await written.json());
  expect(await listBrainEntries(server.baseUrl)).toContainEqual(
    expect.objectContaining({ kind: 'document', path: `${docName}.md` }),
  );
  expect(getServerState(server, docName)?.ytext.toString()).toBe(markdown);
}

function watcherNotifications(folder: string) {
  let watcher: FSWatcher | undefined;
  const actualAdd = FSWatcher.prototype.add;
  const spy = vi.spyOn(FSWatcher.prototype, 'add').mockImplementation(function (
    this: FSWatcher,
    ...args
  ) {
    if (args[0] === folder) watcher = this;
    return actualAdd.apply(this, args);
  });
  return {
    notify(kind: 'add' | 'change', absPath: string): void {
      if (watcher === undefined) throw new Error('Fixture watcher was not acquired');
      if (!watcher.emit(kind, absPath))
        throw new Error('Fixture watcher has no notification handler');
    },
    restore(): void {
      spy.mockRestore();
    },
  };
}

const cases = (['watcher add', 'watcher change'] as const).flatMap((producer) =>
  (['before', 'after'] as const).map((delivery) => ({ producer, delivery })),
);

test.each(cases)(
  '$producer delivered $delivery a newer materialization preserves both peer inserts',
  async ({ producer, delivery }) => {
    const docName = `stale-echo-${crypto.randomUUID()}`;
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-stale-echo-folder-')));
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-stale-echo-state-')));
    const relPath = `${docName}.md`;
    const absPath = join(folder, relPath);
    const initial = `# ${docName}\n\nseed\n`;
    const base = producer === 'watcher change' ? `${initial}settled\n` : initial;
    const round = 'round-2\n';
    const late = 'late-2\n';
    const held = Promise.withResolvers<void>();
    const captured = Promise.withResolvers<void>();
    const initialObserved = Promise.withResolvers<void>();
    let intercepted = false;
    let delayed: Promise<void> = Promise.resolve();
    let coordinator: SyncCoordinator | undefined;
    let peer: TestClient | undefined;
    const notifications = watcherNotifications(folder);
    const announced = new Set<string>();
    const realHandleBatch = SyncCoordinator.prototype.handleBatch;
    const readServer = () => getServerState(server, docName)?.ytext.toString() ?? null;
    const readFolder = () => (existsSync(absPath) ? readFileSync(absPath, 'utf8') : null);
    const batchSpy = vi
      .spyOn(SyncCoordinator.prototype, 'handleBatch')
      .mockImplementation(function (batch) {
        const kind = producer === 'watcher change' ? 'change' : 'add';
        if (
          !intercepted &&
          batch.some(
            (event) => event.relPath === relPath && event.kind === kind && event.content === base,
          )
        ) {
          intercepted = true;
          delayed = held.promise.then(() => realHandleBatch.call(this, batch));
          captured.resolve();
          return delayed;
        }
        const result = realHandleBatch.call(this, batch);
        if (
          batch.some(
            (event) =>
              event.relPath === relPath && event.kind === 'add' && event.content === initial,
          )
        ) {
          void result.then(() => initialObserved.resolve());
        }
        return result;
      });
    const start = () =>
      SyncCoordinator.start({
        folderSync: 'legacy-local',
        folder,
        stateDir,
        serverUrl: server.baseUrl,
        workspaceId: docName,
        changeDriven: false,
        docFilter: (name) => name === docName,
        logger: createDaemonLogger('stale-echo-test', { level: 'silent' }),
        onEvent: (event) => {
          if (event.kind !== 'materialized' || event.docName !== docName) return;
          const content = readFolder();
          const kind =
            producer === 'watcher change' && content === initial
              ? 'add'
              : content === base
                ? producer === 'watcher change'
                  ? 'change'
                  : 'add'
                : null;
          if (kind !== null && !announced.has(kind)) {
            announced.add(kind);
            notifications.notify(kind, absPath);
          }
        },
      });
    onTestFinished(async () => {
      notifications.restore();
      batchSpy.mockRestore();
      held.resolve();
      try {
        await delayed;
      } finally {
        await coordinator?.stop();
        await peer?.cleanup();
        rmSync(folder, { recursive: true, force: true });
        rmSync(stateDir, { recursive: true, force: true });
      }
    });
    await seedCloudDocument(docName, initial);
    const client = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
    peer = client;
    coordinator = await start();
    await coordinator.initialScanSettled;
    await coordinator.bindExisting(docName, relPath);
    if (producer === 'watcher change') {
      await initialObserved.promise;
      client.doc.transact(() => client.ytext.insert(client.ytext.length, 'settled\n'));
    }
    await captured.promise;
    expect(readFolder()).toBe(base);
    if (delivery === 'before') {
      held.resolve();
      await delayed;
    }
    client.doc.transact(() => client.ytext.insert(client.ytext.length, round));
    await pollUntil(() => readFolder() === base + round, 15_000);
    if (delivery === 'after') {
      held.resolve();
      await delayed;
    }
    await coordinator.stop();
    coordinator = undefined;
    client.doc.transact(() => client.ytext.insert(client.ytext.length, late));
    await pollUntil(() => readServer() === client.ytext.toString());
    coordinator = await start();
    await coordinator.initialScanSettled;
    await coordinator.reconcileServerIndex();
    expect.soft(readServer()).toBe(base + round + late);
    expect.soft(readFolder()).toBe(base + round + late);
  },
  HARNESS_BOOT_TIMEOUT_MS,
);

test.skip('an intentional local reversion to earlier materialized bytes reaches the server', {
  tags: ['quarantine'],
  meta: {
    issue: 'https://linear.app/inkeep/issue/PRD-10136',
    owner: 'known-reds',
    until: '2027-01-31',
  },
  timeout: HARNESS_BOOT_TIMEOUT_MS,
}, async () => {
  const docName = `local-reversion-${crypto.randomUUID()}`;
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-local-reversion-folder-')));
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-local-reversion-state-')));
  const relPath = `${docName}.md`;
  const absPath = join(folder, relPath);
  const base = `# ${docName}\n\nseed\n`;
  const newer = `${base}remote addition\n`;
  let coordinator: SyncCoordinator | undefined;
  let peer: TestClient | undefined;
  const readServer = () => getServerState(server, docName)?.ytext.toString() ?? null;
  onTestFinished(async () => {
    await coordinator?.stop();
    await peer?.cleanup();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });
  await seedCloudDocument(docName, base);
  const client = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
  peer = client;
  coordinator = await SyncCoordinator.start({
    folderSync: 'legacy-local',
    folder,
    stateDir,
    serverUrl: server.baseUrl,
    workspaceId: docName,
    changeDriven: false,
    docFilter: (name) => name === docName,
    logger: createDaemonLogger('local-reversion-test', { level: 'silent' }),
  });
  await coordinator.initialScanSettled;
  await coordinator.bindExisting(docName, relPath);
  client.doc.transact(() => client.ytext.insert(client.ytext.length, 'remote addition\n'));
  await pollUntil(() => readFileSync(absPath, 'utf8') === newer);
  writeFileSync(absPath, base);
  await pollUntil(() => readServer() === base);
  expect(readFileSync(absPath, 'utf8')).toBe(base);
  expect(readServer()).toBe(base);
});

test(
  'a delayed folder observation durably admits the current local edit',
  async () => {
    const docName = `current-edit-${crypto.randomUUID()}`;
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-current-edit-folder-')));
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-current-edit-state-')));
    const relPath = `${docName}.md`;
    const absPath = join(folder, relPath);
    const base = `# ${docName}\n\nseed\n`;
    const newer = `${base}peer addition\n`;
    const current = `${newer}folder addition\n`;
    const key = { workspaceId: docName, docId: docName };
    const captured = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const prepared = Promise.withResolvers<void>();
    const localCaptured = Promise.withResolvers<void>();
    const localHeld = Promise.withResolvers<void>();
    const durableReadCaptured = Promise.withResolvers<void>();
    const durableReadHeld = Promise.withResolvers<void>();
    let pushed = false;
    let interceptedDurableRead = false;
    const readFs: docTarget.DocReadFs = {
      ...docTarget.nodeDocReadFs,
      async open(path, flags) {
        if (pushed && !interceptedDurableRead && path === absPath) {
          interceptedDurableRead = true;
          durableReadCaptured.resolve();
          await durableReadHeld.promise;
        }
        return docTarget.nodeDocReadFs.open(path, flags);
      },
    };
    let intercepted = false;
    let wroteLocal = false;
    let priorBase: string | undefined;
    let delayed: Promise<void> = Promise.resolve();
    const localBatches: Promise<void>[] = [];
    let coordinator: SyncCoordinator | undefined;
    let peer: TestClient | undefined;
    let custody: CustodyStore | undefined;
    const notifications = watcherNotifications(folder);
    let announced = false;
    const realHandleBatch = SyncCoordinator.prototype.handleBatch;
    const batchSpy = vi
      .spyOn(SyncCoordinator.prototype, 'handleBatch')
      .mockImplementation(function (batch) {
        if (
          !intercepted &&
          batch.some(
            (event) => event.relPath === relPath && event.kind === 'add' && event.content === base,
          )
        ) {
          intercepted = true;
          delayed = held.promise.then(() => realHandleBatch.call(this, batch));
          captured.resolve();
          return delayed;
        }
        if (batch.some((event) => event.relPath === relPath && event.content === current)) {
          const pending = localHeld.promise.then(() => realHandleBatch.call(this, batch));
          localBatches.push(pending);
          localCaptured.resolve();
          return pending;
        }
        return realHandleBatch.call(this, batch);
      });
    onTestFinished(async () => {
      notifications.restore();
      durableReadHeld.resolve();
      batchSpy.mockRestore();
      held.resolve();
      localHeld.resolve();
      try {
        await delayed;
        await Promise.all(localBatches);
      } finally {
        await coordinator?.stop();
        custody?.close();
        await peer?.cleanup();
        rmSync(folder, { recursive: true, force: true });
        rmSync(stateDir, { recursive: true, force: true });
      }
    });
    await seedCloudDocument(docName, base);
    const client = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
    peer = client;
    coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      folder,
      stateDir,
      serverUrl: server.baseUrl,
      workspaceId: docName,
      changeDriven: false,
      docFilter: (name) => name === docName,
      logger: createDaemonLogger('current-edit-test', { level: 'silent' }),
      docReadFs: readFs,
      onEvent: (event) => {
        if (event.kind === 'pushed' && event.docName === docName) pushed = true;
        if (
          event.kind === 'materialized' &&
          event.docName === docName &&
          !announced &&
          readFileSync(absPath, 'utf8') === base
        ) {
          announced = true;
          notifications.notify('add', absPath);
        }
        if (
          event.kind === 'materialized' &&
          event.docName === docName &&
          !wroteLocal &&
          readFileSync(absPath, 'utf8') === newer
        ) {
          wroteLocal = true;
          priorBase = new TextDecoder().decode(custody?.readBase(key)?.baseBytes);
          writeFileSync(absPath, current);
          notifications.notify('change', absPath);
          held.resolve();
          prepared.resolve();
        }
      },
    });
    await coordinator.initialScanSettled;
    custody = CustodyStore.open(join(stateDir, 'custody.db'));
    await coordinator.bindExisting(docName, relPath);
    await captured.promise;
    client.doc.transact(() => client.ytext.insert(client.ytext.length, 'peer addition\n'));
    await prepared.promise;
    await delayed;
    expect(priorBase).toBe(newer);
    await localCaptured.promise;
    localHeld.resolve();
    await durableReadCaptured.promise;
    await expect
      .poll(() => getServerState(server, docName)?.ytext.toString(), { timeout: 15_000 })
      .toBe(current);
    expect(new TextDecoder().decode(custody.readBase(key)?.baseBytes)).toBe(newer);
    durableReadHeld.resolve();
    await Promise.all(localBatches);
    await expect
      .poll(() => new TextDecoder().decode(custody?.readBase(key)?.baseBytes), {
        timeout: 15_000,
      })
      .toBe(current);
    const storedBase = custody.readBase(key);
    const storedReplica = custody.readReplica(key);
    expect(storedBase).not.toBeNull();
    expect(storedReplica).not.toBeNull();
    expect.soft(new TextDecoder().decode(storedBase?.baseBytes)).toBe(current);
    const replica = new Y.Doc();
    try {
      if (storedReplica !== null) Y.applyUpdate(replica, storedReplica.updateBytes);
      expect.soft(replica.getText('source').toString()).toBe(current);
    } finally {
      replica.destroy();
    }
    expect(readFileSync(absPath, 'utf8')).toBe(current);
  },
  HARNESS_BOOT_TIMEOUT_MS,
);
