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
import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest';
import {
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { CustodyStore } from './custody-store.ts';
import { seedCloudDocument } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { Materializer } from './materializer.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

let server: TestServer;
beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
});

test('a remote rename keeps held bytes at their recorded path while a healthy neighbor moves', async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-held-rename-folder-')));
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-held-rename-state-')));
  const docName = `held-rename-${crypto.randomUUID()}`;
  const healthy = `${docName}-healthy`;
  const key = { workspaceId: docName, docId: docName };
  const relPath = `${docName}.md`;
  const target = join(folder, relPath);
  const base = '# Accounted\n';
  const outside = '# Outside save\n';
  const healthyText = '# Healthy neighbor\n';
  let coordinator: SyncCoordinator | undefined;
  onTestFinished(async () => {
    await coordinator?.stop();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });
  await seedCloudDocument(server, docName, base);
  await seedCloudDocument(server, healthy, healthyText);
  const start = async () => {
    coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      folder,
      stateDir,
      workspaceId: docName,
      serverUrl: server.baseUrl,
      changeDriven: false,
      logger: createDaemonLogger('held-rename-test', { level: 'silent' }),
      docFilter: (name) => name.startsWith(docName),
    });
    await coordinator.initialScanSettled;
    return coordinator;
  };
  const first = await start();
  await first.bindExisting(docName, relPath);
  await first.bindExisting(healthy, `${healthy}.md`);
  expect(readFileSync(target, 'utf8')).toBe(base);
  await first.stop();
  coordinator = undefined;

  const custody = CustodyStore.open(join(stateDir, 'custody.db'));
  let publicationId: string;
  try {
    const replica = custody.readReplica(key);
    if (replica === null) throw new Error('Expected synced replica');
    writeFileSync(target, outside);
    const held = await new Materializer({ boundFolder: folder, custody }).materialize({
      key,
      relPath,
      absPath: target,
      content: base,
      replicaUpdate: replica.updateBytes,
      seq: replica.seq + 1,
      accountedBytes: new TextEncoder().encode(base),
    });
    expect(held.kind).toBe('held');
    const publication = custody.readPublication(key);
    if (publication === null) throw new Error('Expected held publication');
    publicationId = publication.id;
    expect(readFileSync(target, 'utf8')).toBe(outside);
  } finally {
    custody.close();
  }

  const active = await start();
  expect(active.stuckDocs()).toContainEqual(
    expect.objectContaining({ docName, reason: 'conflict' }),
  );
  const renameCloud = async (from: string, to: string) => {
    const response = await fetch(`${server.baseUrl}/api/rename-path`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ kind: 'file', fromPath: from, toPath: to }),
    });
    expect(response.ok).toBe(true);
    await response.body?.cancel();
  };
  const moved = `${docName}-moved`;
  const healthyMoved = `${healthy}-moved`;
  await renameCloud(docName, moved);
  await renameCloud(healthy, healthyMoved);
  await active.reconcileServerIndex();

  expect(existsSync(target)).toBe(true);
  expect(readFileSync(target, 'utf8')).toBe(outside);
  expect(existsSync(join(folder, `${moved}.md`))).toBe(false);
  expect(readFileSync(join(folder, `${healthyMoved}.md`), 'utf8')).toBe(healthyText);
  expect(existsSync(join(folder, `${healthy}.md`))).toBe(false);
  const retained = CustodyStore.open(join(stateDir, 'custody.db'));
  try {
    expect(retained.readPublication(key)?.id).toBe(publicationId);
    expect(retained.readMapping(key)?.relPath).toBe(relPath);
  } finally {
    retained.close();
  }
});
