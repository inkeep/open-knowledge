import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import {
  createTestClient,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  type TestClient,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore, type DocKey } from './custody-store.ts';
import { GuardedDocConnection } from './doc-connection.ts';
import {
  cloudDocumentText,
  seedCloudDocument,
  watcherNotifications,
} from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { daemonFsAdapter, Materializer } from './materializer.ts';
import { SyncCoordinator } from './sync-coordinator.ts';
import type { DaemonTransport } from './transport.ts';

let server: TestServer;

const serverText = (docName: string) => cloudDocumentText(server.baseUrl, docName);

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

type Boundary = 'receipt' | 'retirement' | 'projection';

async function survivesInterruption({
  save,
  boundary,
}: {
  readonly save: 'in place' | 'atomically';
  readonly boundary: Boundary;
}): Promise<void> {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-publication-restart-folder-')));
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-publication-restart-state-')));
  const docName = `publication-restart-${crypto.randomUUID()}`;
  const key: DocKey = { workspaceId: docName, docId: docName };
  const relPath = `${docName}.md`;
  const target = join(folder, relPath);
  const databasePath = join(stateDir, 'custody.db');
  const base = '# Publication recovery\n\nseed paragraph\n';
  const accounted = `${base}An earlier undelivered folder line.\n`;
  const incoming = `First peer line.\n${accounted}`;
  const local = `${incoming}A later folder line.\n`;
  const inFlightPeer = `Second peer line.\n${incoming}`;
  const cloud = `Second peer line.\nFirst peer line.\n${base}`;
  const merged = `Second peer line.\n${local}`;
  const interruption = new Error(`Publication interrupted at ${boundary}`);
  const publicationEnded = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<void>();
  const priorAccepted = Promise.withResolvers<void>();
  let recoveryWallMs = Date.now();
  let recoveryAwakeMs = performance.now();
  let faultEnabled = false;
  let interrupted = false;
  let published = false;
  let dropOutbound = false;
  let coordinator: SyncCoordinator | undefined;
  let peer: TestClient | undefined;
  let connection: GuardedDocConnection | undefined;
  const notifications = watcherNotifications(folder);
  const readTarget = () => (existsSync(target) ? readFileSync(target, 'utf8') : null);
  const saveFixture = (path: string, content: string) => {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error('Fixture writes refuse symlinks');
    writeFileSync(path, content);
  };
  const readCustody = () => {
    const store = CustodyStore.open(databasePath);
    const doc = new Y.Doc();
    try {
      const replica = store.readReplica(key);
      if (replica !== null) Y.applyUpdate(doc, replica.updateBytes);
      return {
        base: Buffer.from(store.readBase(key)?.baseBytes ?? []).toString('utf8'),
        replica: doc.getText('source').toString(),
        publication: store.readPublication(key),
      };
    } finally {
      doc.destroy();
      store.close();
    }
  };
  class PausedOutboundSocket extends WebSocket {
    constructor(url: string) {
      super(url);
    }

    override send(
      data: Parameters<WebSocket['send']>[0],
      options?: Parameters<WebSocket['send']>[1] | Parameters<WebSocket['send']>[2],
      callback?: Parameters<WebSocket['send']>[2],
    ): void {
      if (dropOutbound) return;
      if (typeof options === 'function' || options === undefined) super.send(data, options);
      else super.send(data, options, callback);
    }
  }
  const transport: DaemonTransport = {
    fetch: (input, init) => globalThis.fetch(input, init),
    WebSocketPolyfill: PausedOutboundSocket,
  };
  const subscribe = GuardedDocConnection.prototype.observeServerSourceChange;
  const subscription = vi
    .spyOn(GuardedDocConnection.prototype, 'observeServerSourceChange')
    .mockImplementation(function (this: GuardedDocConnection, listener) {
      if (this.docName === docName) connection = this;
      return subscribe.call(this, listener);
    });
  const nativePublish = daemonFsAdapter.publish;
  if (nativePublish === undefined) throw new Error('Missing production publication seam');
  const publication = vi.spyOn(daemonFsAdapter, 'publish').mockImplementation(async (from, to) => {
    await nativePublish(from, to);
    if (!faultEnabled || published || to !== target) return;
    expect(readFileSync(target, 'utf8')).toBe(incoming);
    published = true;
    if (save === 'in place') saveFixture(target, local);
    else {
      const temporary = `${target}.tmp.${crypto.randomUUID()}`;
      saveFixture(temporary, local);
      renameSync(temporary, target);
    }
    if (connection === undefined || peer === undefined)
      throw new Error('Missing real document connections');
    const current = connection;
    const writer = peer;
    const received = Promise.withResolvers<void>();
    const observe = () => {
      if (current.readSource() === inFlightPeer) received.resolve();
    };
    const unsubscribe = current.observeServerSourceChange(observe);
    try {
      writer.doc.transact(() => writer.ytext.insert(0, 'Second peer line.\n'));
      observe();
      await received.promise;
    } finally {
      unsubscribe();
    }
  });
  const persist = CustodyStore.prototype.writePublication;
  const receipt = vi.spyOn(CustodyStore.prototype, 'writePublication').mockImplementation(function (
    this: CustodyStore,
    docKey,
    record,
  ) {
    persist.call(this, docKey, record);
    if (
      faultEnabled &&
      !interrupted &&
      boundary === 'receipt' &&
      docKey.docId === docName &&
      record.phase === 'published'
    ) {
      interrupted = true;
      throw interruption;
    }
  });
  const recover = Materializer.prototype.recover;
  const recovery = vi.spyOn(Materializer.prototype, 'recover').mockImplementation(function (
    this: Materializer,
    docKey,
  ) {
    if (faultEnabled && interrupted && boundary === 'receipt' && docKey.docId === docName)
      throw interruption;
    return recover.call(this, docKey);
  });
  const retire = Materializer.prototype.retirePublication;
  const retirement = vi
    .spyOn(Materializer.prototype, 'retirePublication')
    .mockImplementation(function (this: Materializer, docKey, accounting) {
      if (faultEnabled && boundary === 'retirement' && docKey.docId === docName) {
        interrupted = true;
        throw interruption;
      }
      return retire.call(this, docKey, accounting);
    });
  const materialize = Materializer.prototype.materialize;
  const operation = vi
    .spyOn(Materializer.prototype, 'materialize')
    .mockImplementation(async function (this: Materializer, input) {
      if (
        faultEnabled &&
        boundary === 'projection' &&
        input.key.docId === docName &&
        input.content === merged
      ) {
        interrupted = true;
        throw interruption;
      }
      try {
        return await materialize.call(this, input);
      } finally {
        if (faultEnabled && input.key.docId === docName && input.content === incoming)
          publicationEnded.resolve();
      }
    });
  const start = () =>
    SyncCoordinator.start({
      folderSync: 'legacy-local',
      folder,
      stateDir,
      serverUrl: server.baseUrl,
      workspaceId: docName,
      changeDriven: false,
      recoveryClock: {
        now: () => recoveryWallMs,
        awake: () => recoveryAwakeMs,
        random: () => 0.5,
      },
      docFilter: (name) => name === docName,
      transport,
      logger: createDaemonLogger('publication-restart-test', { level: 'silent' }),
      onEvent: (event) => {
        if (event.kind === 'pushed' && event.docName === docName && !faultEnabled)
          priorAccepted.resolve();
        if (
          event.kind === 'doc-stuck' &&
          event.docName === docName &&
          event.detail === interruption.message
        )
          failed.resolve();
      },
    });
  onTestFinished(async () => {
    faultEnabled = false;
    dropOutbound = false;
    notifications.restore();
    operation.mockRestore();
    retirement.mockRestore();
    recovery.mockRestore();
    receipt.mockRestore();
    publication.mockRestore();
    subscription.mockRestore();
    await coordinator?.stop();
    await peer?.cleanup();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });
  await seedCloudDocument(server, docName, base);
  coordinator = await start();
  await coordinator.initialScanSettled;
  await coordinator.bindExisting(docName, relPath);
  const client = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
  peer = client;
  dropOutbound = true;
  saveFixture(target, accounted);
  notifications.notify('change', target);
  await priorAccepted.promise;
  await coordinator.handleBatch([]);
  expect(readCustody()).toMatchObject({ base, replica: accounted });
  expect(await serverText(docName)).toBe(base);
  faultEnabled = true;
  client.doc.transact(() => client.ytext.insert(0, 'First peer line.\n'));
  await publicationEnded.promise;
  await coordinator.handleBatch([]);
  expect(published).toBe(true);
  if (boundary !== 'receipt') expect(await coordinator.conflictContent(docName)).toBeNull();
  await failed.promise;
  expect(interrupted).toBe(true);
  const before = readCustody();
  expect(before.base).toBe(boundary === 'receipt' ? base : local);
  expect(before.replica).toBe(boundary === 'receipt' ? incoming : merged);
  if (boundary === 'projection') expect(before.publication).toBeNull();
  else expect(before.publication).not.toBeNull();
  expect(readTarget()).toBe(local);
  expect(await serverText(docName)).toBe(cloud);
  await coordinator.stop();
  coordinator = undefined;
  expect(readCustody()).toEqual(before);
  expect(await serverText(docName)).toBe(cloud);
  faultEnabled = false;
  dropOutbound = false;
  const restarted = await start();
  coordinator = restarted;
  await restarted.initialScanSettled;
  await restarted.reconcileServerIndex();
  const retryAt = restarted.stuckDocs().find((entry) => entry.docName === docName)?.nextRetryAt;
  if (retryAt != null) {
    const elapsed = Math.max(0, retryAt - recoveryWallMs);
    recoveryWallMs += elapsed;
    recoveryAwakeMs += elapsed;
    await restarted.reconcileServerIndex();
  }
  expect(await restarted.conflictContent(docName)).toBeNull();
  await expect
    .poll(
      async () => ({
        disk: readTarget(),
        cloud: await serverText(docName),
        custody: readCustody(),
        stuck: restarted.stuckDocs(),
      }),
      { timeout: 5_000, interval: 100 },
    )
    .toEqual({
      disk: merged,
      cloud: merged,
      custody: { base: merged, replica: merged, publication: null },
      stuck: [],
    });
}

test.each([
  { save: 'in place', boundary: 'receipt' },
  { save: 'atomically', boundary: 'receipt' },
] as const)(
  'a save $save after publication survives an interruption at $boundary',
  { timeout: HARNESS_BOOT_TIMEOUT_MS },
  async (row) => {
    await survivesInterruption(row);
  },
);
