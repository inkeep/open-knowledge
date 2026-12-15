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

for (const sameBytes of [false, true]) {
  test(`a file recreated ${sameBytes ? 'with published bytes' : 'with a new save'} after retirement remains live`, async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-absence-replay-folder-')));
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-absence-replay-state-')));
    const docName = `absence-replay-${crypto.randomUUID()}`;
    const relPath = `${docName}.md`;
    const target = join(folder, relPath);
    const key = { workspaceId: docName, docId: docName };
    const base = '# Replay\n\nSeed.\n';
    const incoming = `Peer line.\n${base}`;
    const local = sameBytes ? incoming : `${incoming}A new folder save.\n`;
    let coordinator: SyncCoordinator | undefined;
    let peer: TestClient | undefined;
    let armed = false;
    let removed = false;
    let recreated = false;
    const finished = Promise.withResolvers<void>();
    const nativePublish = daemonFsAdapter.publish;
    if (nativePublish === undefined) throw new Error('Missing production publication seam');
    const publish = vi.spyOn(daemonFsAdapter, 'publish').mockImplementation(async (from, to) => {
      await nativePublish(from, to);
      if (!armed || removed || to !== target) return;
      expect(readFileSync(target, 'utf8')).toBe(incoming);
      unlinkSync(target);
      removed = true;
    });
    const nativeRetire = Materializer.prototype.retirePublication;
    const retire = vi
      .spyOn(Materializer.prototype, 'retirePublication')
      .mockImplementation(async function (this: Materializer, docKey, accounting) {
        const result = await nativeRetire.call(this, docKey, accounting);
        if (
          armed &&
          !recreated &&
          docKey.docId === docName &&
          accounting.destination === null &&
          result === null
        ) {
          const custody = CustodyStore.open(join(stateDir, 'custody.db'));
          try {
            expect(custody.readPublication(key)).toBeNull();
            expect(custody.hasPublicationAbsence(key)).toBe(true);
          } finally {
            custody.close();
          }
          writeFileSync(target, local, { flag: 'wx' });
          recreated = true;
          finished.resolve();
        }
        return result;
      });
    onTestFinished(async () => {
      publish.mockRestore();
      retire.mockRestore();
      await coordinator?.stop();
      await peer?.cleanup();
      rmSync(folder, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    });
    await seedCloudDocument(server, docName, base);
    coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      folder,
      stateDir,
      workspaceId: docName,
      serverUrl: server.baseUrl,
      changeDriven: false,
      docFilter: (name) => name === docName,
      logger: createDaemonLogger('absence-replay-test', { level: 'silent' }),
    });
    await coordinator.initialScanSettled;
    await coordinator.bindExisting(docName, relPath);
    const writer = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
    peer = writer;
    armed = true;
    writer.doc.transact(() => writer.ytext.insert(0, 'Peer line.\n'));
    await finished.promise;
    await settleFolder(coordinator);
    await coordinator.rescan();
    expect(removed).toBe(true);
    expect(recreated).toBe(true);
    expect(existsSync(target)).toBe(true);
    await expect
      .poll(() => readServerText(server.baseUrl, `${docName}.md`), { timeout: 15_000 })
      .toBe(local);
    await settleFolder(coordinator);
    expect(readFileSync(target, 'utf8')).toBe(local);
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      expect(custody.hasPublicationAbsence(key)).toBe(false);
      expect(custody.readPublication(key)).toBeNull();
      expect(custody.readConflicts(key)).toEqual([]);
    } finally {
      custody.close();
    }
    expect(coordinator.stuckDocs()).toEqual([]);
    const later = `${local}Another peer line.\n`;
    await expect.poll(() => writer.ytext.toString()).toBe(local);
    writer.doc.transact(() => writer.ytext.insert(writer.ytext.length, 'Another peer line.\n'));
    await expect.poll(() => readFileSync(target, 'utf8'), { timeout: 15_000 }).toBe(later);
    expect(getServerState(server, docName)?.ytext.toString()).toBe(later);
  });
}
