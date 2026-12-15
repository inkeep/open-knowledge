import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import {
  createTestClient,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  type TestClient,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore } from './custody-store.ts';
import type { DaemonEvent } from './events.ts';
import { seedCloudDocument } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { daemonFsAdapter } from './materializer.ts';
import { publicationArtifactPrefix } from './publication-artifact.test-helper.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

async function pendingPublication() {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-pending-reset-folder-')));
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-pending-reset-state-')));
  const docName = `pending-reset-${crypto.randomUUID()}`;
  const key = { workspaceId: docName, docId: docName };
  const relPath = `${docName}.md`;
  const target = join(folder, relPath);
  const initial = '# Initial\n\nAccounted folder version.\n';
  const incoming = `${initial}Peer addition.\n`;
  const interruption = new Error('Candidate staging interrupted');
  const failed = Promise.withResolvers<void>();
  const events: DaemonEvent[] = [];
  let coordinator: SyncCoordinator | undefined;
  let peer: TestClient | undefined;
  let armed = false;
  const writeFile = daemonFsAdapter.writeFile;
  const writeSpy = vi.spyOn(daemonFsAdapter, 'writeFile').mockImplementation(async (...args) => {
    await writeFile(...args);
    if (armed && args[0].startsWith(publicationArtifactPrefix(target, 'draft'))) {
      armed = false;
      throw interruption;
    }
  });
  onTestFinished(async () => {
    writeSpy.mockRestore();
    if (existsSync(target)) chmodSync(target, 0o644);
    await coordinator?.stop();
    await peer?.cleanup();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });
  await seedCloudDocument(server, docName, initial);
  coordinator = await SyncCoordinator.start({
    folderSync: 'legacy-local',
    folder,
    stateDir,
    serverUrl: server.baseUrl,
    workspaceId: docName,
    changeDriven: false,
    inventoryIntervalMs: 0,
    logger: createDaemonLogger('pending-reset-test', { level: 'silent' }),
    docFilter: (name) => name === docName,
    onEvent: (event) => {
      events.push(event);
      if (event.kind === 'doc-stuck' && event.detail === interruption.message) failed.resolve();
    },
  });
  await coordinator.initialScanSettled;
  await coordinator.bindExisting(docName, relPath);
  expect(readFileSync(target, 'utf8')).toBe(initial);
  peer = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
  armed = true;
  peer.doc.transact(() => peer?.ytext.insert(peer.ytext.length, 'Peer addition.\n'));
  await failed.promise;
  await coordinator.handleBatch([]);
  const custody = CustodyStore.open(join(stateDir, 'custody.db'));
  const publication = custody.readPublication(key);
  custody.close();
  expect(publication).toMatchObject({ phase: 'prepared' });
  expect(readFileSync(target, 'utf8')).toBe(initial);
  expect(coordinator.residentBindingCount).toBe(1);
  return {
    coordinator,
    key,
    docName,
    relPath,
    target,
    initial,
    incoming,
    events,
    readStore: () => CustodyStore.open(join(stateDir, 'custody.db')),
    async deleteCloud() {
      const response = await fetch(`${server.baseUrl}/api/delete-path`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
        body: JSON.stringify({ kind: 'file', path: relPath }),
      });
      expect(response.ok).toBe(true);
      await response.body?.cancel();
    },
  };
}

test('repair completes a recoverable publication before presenting the existing divergence', async () => {
  const f = await pendingPublication();
  expect(await f.coordinator.repairDoc(f.docName)).toEqual({ ok: true });
  const custody = f.readStore();
  try {
    expect(custody.readPublication(f.key)).toBeNull();
  } finally {
    custody.close();
  }
  expect(await f.coordinator.conflictContent(f.docName)).toMatchObject({
    ours: f.initial,
    theirs: f.incoming,
  });
  expect(f.coordinator.stuckDocs()).toContainEqual(
    expect.objectContaining({ docName: f.docName, reason: 'conflict' }),
  );
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'remote deletion keeps its binding when publication recovery cannot read the file',
  async () => {
    const f = await pendingPublication();
    expect(lstatSync(f.target).isFile()).toBe(true);
    chmodSync(f.target, 0o000);
    expect(() => readFileSync(f.target)).toThrow();
    await f.deleteCloud();
    await f.coordinator.reconcileServerIndex();
    expect(f.coordinator.residentBindingCount).toBe(1);
    const custody = f.readStore();
    try {
      expect(custody.readPublication(f.key)).not.toBeNull();
      expect(custody.readMapping(f.key)).not.toBeNull();
    } finally {
      custody.close();
    }
    expect(f.events.filter((event) => event.kind === 'deleted')).toEqual([]);
    expect(f.coordinator.stuckDocs()).toContainEqual(
      expect.objectContaining({ docName: f.docName, reason: 'permission' }),
    );
  },
);
