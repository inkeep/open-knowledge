import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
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

test('copying a published file to a new name completes the move after removing the original', async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-published-absence-folder-')));
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-published-absence-state-')));
  const docName = `published-absence-${crypto.randomUUID()}`;
  const relPath = `${docName}.md`;
  const movedName = `${docName}-moved`;
  const movedPath = join(folder, `${movedName}.md`);
  const target = join(folder, relPath);
  const base = '# Publication\n\nSeed paragraph.\n';
  const incoming = `Peer line.\n${base}`;
  const ended = Promise.withResolvers<void>();
  let armed = false;
  let copied = false;
  let coordinator: SyncCoordinator | undefined;
  let peer: TestClient | undefined;
  const nativePublish = daemonFsAdapter.publish;
  if (nativePublish === undefined) throw new Error('Missing production publication seam');
  const publication = vi.spyOn(daemonFsAdapter, 'publish').mockImplementation(async (from, to) => {
    await nativePublish(from, to);
    if (!armed || copied || to !== target) return;
    expect(readFileSync(target, 'utf8')).toBe(incoming);
    if (lstatSync(target).isSymbolicLink()) throw new Error('Fixture writes refuse symlinks');
    writeFileSync(movedPath, readFileSync(target), { flag: 'wx' });
    expect(lstatSync(movedPath).ino).not.toBe(lstatSync(target).ino);
    unlinkSync(target);
    copied = true;
  });
  const materialize = Materializer.prototype.materialize;
  const operation = vi
    .spyOn(Materializer.prototype, 'materialize')
    .mockImplementation(async function (this: Materializer, input) {
      try {
        return await materialize.call(this, input);
      } finally {
        if (armed && input.key.docId === docName && input.content === incoming) ended.resolve();
      }
    });
  onTestFinished(async () => {
    publication.mockRestore();
    operation.mockRestore();
    await coordinator?.stop();
    await peer?.cleanup();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });
  await seedCloudDocument(server, docName, base);
  expect(server.readLineage(docName)?.docId).toBeDefined();
  coordinator = await SyncCoordinator.start({
    folderSync: 'legacy-local',
    folder,
    stateDir,
    workspaceId: docName,
    serverUrl: server.baseUrl,
    changeDriven: false,
    docFilter: (name) => name.startsWith(docName),
    logger: createDaemonLogger('published-absence-test', { level: 'silent' }),
  });
  await coordinator.initialScanSettled;
  await coordinator.bindExisting(docName, relPath);
  const client = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
  peer = client;
  armed = true;
  client.doc.transact(() => client.ytext.insert(0, 'Peer line.\n'));
  await ended.promise;
  await settleFolder(coordinator);
  await coordinator.rescan();
  expect(copied).toBe(true);
  expect(readFileSync(movedPath, 'utf8')).toBe(incoming);
  expect(existsSync(target)).toBe(false);
  const custody = CustodyStore.open(join(stateDir, 'custody.db'));
  try {
    const key = { workspaceId: docName, docId: docName };
    expect(
      await coordinator.conflictContent(docName),
      JSON.stringify({
        base: custody.readBase(key),
        publication: custody.readPublication(key),
        mapping: custody.readMapping(key),
        status: coordinator.stuckDocs(),
      }),
    ).toBeNull();
    expect(custody.readMapping(key)).toMatchObject({ relPath: `${movedName}.md` });
    expect(custody.readPublication(key)).toBeNull();
  } finally {
    custody.close();
  }
  expect(await readServerText(server.baseUrl, `${movedName}.md`)).toBe(incoming);
  expect(await readServerText(server.baseUrl, `${docName}.md`)).toBeNull();
  expect(coordinator.stuckDocs()).toEqual([]);
});

for (const kind of ['rename', 'delete', 'delete with newer peer'] as const) {
  test(`a ${kind} after publication uses the published version for namespace reconciliation`, async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-published-namespace-folder-')));
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-published-namespace-state-')));
    const docName = `published-namespace-${crypto.randomUUID()}`;
    const relPath = `${docName}.md`;
    const movedName = `${docName}-moved`;
    const movedPath = join(folder, `${movedName}.md`);
    const target = join(folder, relPath);
    const base = '# Publication\n\nSeed paragraph.\n';
    const incoming = `Peer line.
${base}`;
    const newer = `Later peer line.
${incoming}`;
    const ended = Promise.withResolvers<void>();
    let armed = false;
    let changed = false;
    let coordinator: SyncCoordinator | undefined;
    let peer: TestClient | undefined;
    const nativePublish = daemonFsAdapter.publish;
    if (nativePublish === undefined) throw new Error('Missing production publication seam');
    const publication = vi
      .spyOn(daemonFsAdapter, 'publish')
      .mockImplementation(async (from, to) => {
        await nativePublish(from, to);
        if (!armed || changed || to !== target) return;
        expect(readFileSync(target, 'utf8')).toBe(incoming);
        changed = true;
        if (kind === 'rename') {
          const inode = lstatSync(target).ino;
          renameSync(target, movedPath);
          expect(lstatSync(movedPath).ino).toBe(inode);
        } else {
          unlinkSync(target);
        }
        if (kind === 'delete with newer peer') {
          const state = getServerState(server, docName);
          if (state === null || peer === undefined) throw new Error('Missing real peer state');
          const received = Promise.withResolvers<void>();
          const observe = () => {
            if (state.ytext.toString() === newer) received.resolve();
          };
          state.ytext.observe(observe);
          try {
            const writer = peer;
            writer.doc.transact(() => writer.ytext.insert(0, 'Later peer line.\n'));
            observe();
            await received.promise;
          } finally {
            state.ytext.unobserve(observe);
          }
        }
      });
    const materialize = Materializer.prototype.materialize;
    const operation = vi
      .spyOn(Materializer.prototype, 'materialize')
      .mockImplementation(async function (this: Materializer, input) {
        try {
          return await materialize.call(this, input);
        } finally {
          if (armed && input.key.docId === docName && input.content === incoming) ended.resolve();
        }
      });
    onTestFinished(async () => {
      publication.mockRestore();
      operation.mockRestore();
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
      docFilter: (name) => name.startsWith(docName),
      logger: createDaemonLogger('published-namespace-test', { level: 'silent' }),
    });
    await coordinator.initialScanSettled;
    await coordinator.bindExisting(docName, relPath);
    const client = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
    peer = client;
    armed = true;
    client.doc.transact(() => client.ytext.insert(0, 'Peer line.\n'));
    await ended.promise;
    await settleFolder(coordinator);
    await coordinator.rescan();
    expect(changed).toBe(true);
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      const key = { workspaceId: docName, docId: docName };
      expect.soft(await coordinator.conflictContent(docName)).toBeNull();
      expect.soft(custody.readPublication(key)).toBeNull();
      if (kind === 'rename') {
        expect.soft(readFileSync(movedPath, 'utf8')).toBe(incoming);
        expect.soft(existsSync(target)).toBe(false);
        expect.soft(custody.readMapping(key)).toMatchObject({ relPath: `${movedName}.md` });
        expect.soft(await readServerText(server.baseUrl, `${movedName}.md`)).toBe(incoming);
        expect.soft(await readServerText(server.baseUrl, `${docName}.md`)).toBeNull();
      } else if (kind === 'delete') {
        expect.soft(existsSync(target)).toBe(false);
        expect.soft(custody.readMapping(key)).toBeNull();
        expect.soft(await readServerText(server.baseUrl, `${docName}.md`)).toBeNull();
      } else {
        expect.soft(existsSync(target) ? readFileSync(target, 'utf8') : null).toBe(newer);
        expect.soft(await readServerText(server.baseUrl, `${docName}.md`)).toBe(newer);
        expect
          .soft(custody.readNotices(docName))
          .toContainEqual(expect.objectContaining({ reason: 'delete-lost-to-edit' }));
      }
      expect.soft(coordinator.stuckDocs()).toEqual([]);
    } finally {
      custody.close();
    }
  });
}
