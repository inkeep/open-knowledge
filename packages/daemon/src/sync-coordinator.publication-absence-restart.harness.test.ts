import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { CustodyStore } from './custody-store.ts';
import { seedCloudDocument, settleFolder } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { daemonFsAdapter, Materializer } from './materializer.ts';
import { readServerText } from './public-api.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

let server: TestServer;
beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
});

const boundaries: readonly (
  | 'before retirement'
  | 'after retirement'
  | 'disappearance during recovery'
)[] = ['disappearance during recovery'];

for (const boundary of boundaries) {
  test(`recovery completes a published move after ${boundary}`, async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-absence-restart-folder-')));
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-absence-restart-state-')));
    const stem = `absence-restart-${crypto.randomUUID()}`;
    const docName = `${stem}.md`;
    const relPath = docName;
    const movedName = `${stem}-moved.md`;
    const movedRelPath = movedName;
    const target = join(folder, relPath);
    const movedPath = join(folder, movedRelPath);
    const key = { workspaceId: docName, docId: docName };
    const base = '# Restart\n\nSeed paragraph.\n';
    const incoming = `Peer line.\n${base}`;
    const stores = new Set<CustodyStore>();
    const coordinators: SyncCoordinator[] = [];
    let peer: TestClient | undefined;
    let blocked = boundary !== 'disappearance during recovery';
    let copied = false;
    let interrupted = false;
    const interruption = new Error('Publication retirement interrupted');
    const openStore = () => {
      const store = CustodyStore.open(join(stateDir, 'custody.db'));
      stores.add(store);
      return store;
    };
    const closeStore = (store: CustodyStore) => {
      store.close();
      stores.delete(store);
    };
    const copyAndRemove = () => {
      expect(readFileSync(target, 'utf8')).toBe(incoming);
      writeFileSync(movedPath, readFileSync(target), { flag: 'wx' });
      unlinkSync(target);
      copied = true;
    };
    const publish = daemonFsAdapter.publish;
    if (publish === undefined) throw new Error('Missing production publication seam');
    const publication = vi
      .spyOn(daemonFsAdapter, 'publish')
      .mockImplementation(async (from, to) => {
        await publish(from, to);
        if (to === target && !copied && boundary !== 'disappearance during recovery')
          copyAndRemove();
      });
    const persist = CustodyStore.prototype.writePublication;
    let interruptReceipt = boundary === 'disappearance during recovery';
    const receipt = vi
      .spyOn(CustodyStore.prototype, 'writePublication')
      .mockImplementation(function (this: CustodyStore, docKey, record) {
        persist.call(this, docKey, record);
        if (interruptReceipt && docKey.docId === docName && record.phase === 'published') {
          interruptReceipt = false;
          throw interruption;
        }
      });
    const retire = Materializer.prototype.retirePublication;
    const retirement = vi
      .spyOn(Materializer.prototype, 'retirePublication')
      .mockImplementation(async function (this: Materializer, docKey, accounting) {
        if (docKey.docId !== docName) return retire.call(this, docKey, accounting);
        if (boundary === 'disappearance during recovery' && !copied) copyAndRemove();
        if (blocked && boundary === 'before retirement') {
          interrupted = true;
          throw interruption;
        }
        const result = await retire.call(this, docKey, accounting);
        if (blocked && boundary === 'after retirement') {
          interrupted = true;
          throw interruption;
        }
        return result;
      });
    onTestFinished(async () => {
      publication.mockRestore();
      receipt.mockRestore();
      retirement.mockRestore();
      for (const coordinator of coordinators) await coordinator.stop();
      for (const store of stores) store.close();
      await peer?.cleanup();
      rmSync(folder, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    });
    await seedCloudDocument(server, docName, base);
    peer = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
    const seed = openStore();
    seed.commit({
      key,
      seq: 1,
      replicaUpdate: Y.encodeStateAsUpdate(peer.doc),
      baseBytes: new TextEncoder().encode(base),
      mapping: { relPath },
    });
    writeFileSync(target, base, { flag: 'wx' });
    const state = getServerState(server, docName);
    if (state === null) throw new Error('Missing real server document');
    const received = Promise.withResolvers<void>();
    const observe = () => {
      if (state.ytext.toString() === incoming) received.resolve();
    };
    state.ytext.observe(observe);
    try {
      const writer = peer;
      writer.doc.transact(() => writer.ytext.insert(0, 'Peer line.\n'));
      observe();
      await received.promise;
    } finally {
      state.ytext.unobserve(observe);
    }
    const prepared = new Materializer({ boundFolder: folder, custody: seed }).materialize({
      key,
      relPath,
      absPath: target,
      content: incoming,
      replicaUpdate: Y.encodeStateAsUpdate(peer.doc),
      seq: 2,
      accountedBytes: new TextEncoder().encode(base),
    });
    if (boundary === 'disappearance during recovery')
      await expect(prepared).rejects.toBe(interruption);
    else
      expect(await prepared).toMatchObject({
        kind: 'held',
        local: null,
        incoming: new TextEncoder().encode(incoming),
      });
    expect(seed.readPublication(key)?.publicationSucceeded).toBe(true);
    closeStore(seed);
    const start = async () => {
      const coordinator = await SyncCoordinator.start({
        folderSync: 'legacy-local',
        folder,
        stateDir,
        workspaceId: docName,
        serverUrl: server.baseUrl,
        changeDriven: false,
        docFilter: (name) => name.startsWith(stem),
        logger: createDaemonLogger('absence-restart-test', { level: 'silent' }),
        failureInjector: (site) => {
          return blocked && site === 'batch-op' ? interruption : null;
        },
      });
      coordinators.push(coordinator);
      await coordinator.initialScanSettled;
      await settleFolder(coordinator);
      return coordinator;
    };
    let coordinator = await start();
    if (blocked) {
      expect(interrupted).toBe(true);
      const current = openStore();
      expect.soft(Buffer.from(current.readBase(key)?.baseBytes ?? []).toString()).toBe(incoming);
      expect.soft(current.hasPublicationAbsence(key)).toBe(true);
      expect.soft(current.readPublication(key) === null).toBe(boundary === 'after retirement');
      expect.soft(existsSync(target)).toBe(false);
      closeStore(current);
      await coordinator.stop();
      blocked = false;
      coordinator = await start();
    }
    await coordinator.rescan();
    const current = openStore();
    expect.soft(copied).toBe(true);
    expect.soft(readFileSync(movedPath, 'utf8')).toBe(incoming);
    expect.soft(existsSync(target)).toBe(false);
    expect.soft(current.readMapping(key)).toMatchObject({ relPath: movedRelPath });
    expect.soft(current.readPublication(key)).toBeNull();
    expect.soft(current.hasPublicationAbsence(key)).toBe(false);
    expect.soft(await coordinator.conflictContent(docName)).toBeNull();
    expect.soft(await readServerText(server.baseUrl, movedRelPath)).toBe(incoming);
    expect.soft(await readServerText(server.baseUrl, docName)).toBeNull();
    expect.soft(coordinator.stuckDocs()).toEqual([]);
    closeStore(current);
  });
}
