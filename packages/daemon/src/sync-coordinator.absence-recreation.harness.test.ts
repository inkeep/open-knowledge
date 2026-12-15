import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileRouteOfName } from '@inkeep/openknowledge-core/route-admit';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import {
  createTestClient,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  type TestClient,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { bindingActor } from './asset-lane.ts';
import { CustodyStore } from './custody-store.ts';
import { seedCloudDocument } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { daemonFsAdapter, Materializer } from './materializer.ts';
import { readServerText } from './public-api.ts';
import { publicationArtifactPath } from './publication.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

let server: TestServer;
beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
});

async function fixture(kind: 'recreated' | 'retained', replaceBeforeIncoming = false) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-absence-recreation-folder-')));
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-absence-recreation-state-')));
  const stem = `absence-recreation-${crypto.randomUUID()}`;
  const docName = `${stem}.md`;
  const relPath = docName;
  const target = join(folder, relPath);
  const movedPath = join(folder, `${stem}-moved.md`);
  const key = { workspaceId: docName, docId: docName };
  const base = '# Recreation\n\nThe base paragraph.\n';
  const incoming = base.replace('base paragraph', 'peer paragraph');
  const local = base.replace('base paragraph', 'folder paragraph');
  const ended = Promise.withResolvers<void>();
  let armed = false;
  let published = false;
  let changed = false;
  let seamFailure: unknown;
  let descriptor: number | undefined;
  let coordinator: SyncCoordinator | undefined;
  let peer: TestClient | undefined;
  const publish = daemonFsAdapter.publish;
  if (publish === undefined) throw new Error('Missing production publication seam');
  const publication = vi.spyOn(daemonFsAdapter, 'publish').mockImplementation(async (from, to) => {
    await publish(from, to);
    if (!armed || published || to !== target) return;
    expect(readFileSync(target, 'utf8')).toBe(incoming);
    published = true;
    if (kind === 'retained') writeFileSync(movedPath, readFileSync(target), { flag: 'wx' });
    unlinkSync(target);
  });
  const retire = Materializer.prototype.retirePublication;
  const retirement = vi
    .spyOn(Materializer.prototype, 'retirePublication')
    .mockImplementation(async function (this: Materializer, docKey, accounting, options) {
      if (
        armed &&
        !changed &&
        docKey.workspaceId === docName &&
        docKey.docId === docName &&
        accounting.destination === null
      ) {
        changed = true;
        if (kind === 'retained') {
          if (descriptor === undefined) throw new Error('Missing owned retained descriptor');
          const store = CustodyStore.open(join(stateDir, 'custody.db'));
          try {
            const record = store.readPublication(key);
            if (record === null) throw new Error('Missing captured publication');
            const capture = join(folder, publicationArtifactPath(relPath, record, 'capture'));
            const retained = fstatSync(descriptor, { bigint: true });
            const captured = statSync(capture, { bigint: true });
            expect(`${retained.dev}:${retained.ino}`).toBe(record.displacedIdentity);
            expect(`${captured.dev}:${captured.ino}`).toBe(record.displacedIdentity);
            expect(readFileSync(capture, 'utf8')).toBe(base);
            writeFileSync(descriptor, local);
            ftruncateSync(descriptor, Buffer.byteLength(local));
            fsyncSync(descriptor);
            expect(readFileSync(capture, 'utf8')).toBe(local);
          } catch (error) {
            seamFailure = error;
            throw error;
          } finally {
            store.close();
          }
        } else writeFileSync(target, local, { flag: 'wx' });
      }
      return retire.call(this, docKey, accounting, options);
    });
  const materialize = Materializer.prototype.materialize;
  const operation = vi
    .spyOn(Materializer.prototype, 'materialize')
    .mockImplementation(async function (this: Materializer, input) {
      if (
        armed &&
        kind === 'retained' &&
        input.key.docId === docName &&
        input.content === incoming
      ) {
        if (descriptor !== undefined) throw new Error('Retained descriptor already acquired');
        if (replaceBeforeIncoming) {
          const before = statSync(target, { bigint: true });
          const replacement = `${target}.fixture-replacement`;
          writeFileSync(replacement, readFileSync(target), { flag: 'wx' });
          renameSync(replacement, target);
          const after = statSync(target, { bigint: true });
          expect(`${after.dev}:${after.ino}`).not.toBe(`${before.dev}:${before.ino}`);
          expect(readFileSync(target, 'utf8')).toBe(base);
        }
        expect(readFileSync(target, 'utf8')).toBe(base);
        descriptor = openSync(target, 'r+');
      }
      try {
        return await materialize.call(this, input);
      } finally {
        if (armed && input.key.docId === docName && input.content === incoming) ended.resolve();
      }
    });
  onTestFinished(async () => {
    publication.mockRestore();
    retirement.mockRestore();
    operation.mockRestore();
    if (descriptor !== undefined) closeSync(descriptor);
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
    docFilter: (name) => name.startsWith(stem),
    logger: createDaemonLogger('absence-recreation-test', { level: 'silent' }),
  });
  await coordinator.initialScanSettled;
  await coordinator.bindExisting(docName, relPath);
  peer = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
  armed = true;
  const writer = peer;
  writer.doc.transact(() => {
    const at = base.indexOf('base paragraph');
    writer.ytext.delete(at, 'base paragraph'.length);
    writer.ytext.insert(at, 'peer paragraph');
  });
  await ended.promise;
  await coordinator.handleBatch([]);
  await coordinator.rescan();
  expect(seamFailure).toBeUndefined();
  expect(published).toBe(true);
  expect(changed).toBe(true);
  return {
    folder,
    stateDir,
    stem,
    docName,
    relPath,
    key,
    target,
    movedPath,
    base,
    incoming,
    local,
    coordinator,
  };
}

for (const strategy of ['mine', 'cloud', 'both'] as const) {
  test(`a file recreated during absence retirement can be resolved with ${strategy}`, async () => {
    const f = await fixture('recreated');
    const conflict = await f.coordinator.conflictContent(f.docName);
    expect(conflict).toMatchObject({ ours: f.local, theirs: f.incoming });
    if (conflict === null) throw new Error('Expected a resolvable recreation');
    const before = CustodyStore.open(join(f.stateDir, 'custody.db'));
    try {
      expect(before.hasPublicationAbsence(f.key)).toBe(true);
      expect(before.readPublication(f.key)?.localBytes).toEqual(new TextEncoder().encode(f.local));
    } finally {
      before.close();
    }
    const state = getServerState(server, f.docName);
    if (state === null) throw new Error('Missing real server state');
    const expected = strategy === 'mine' ? f.local : f.incoming;
    const received = Promise.withResolvers<void>();
    const observe = () => {
      if (state.ytext.toString() === expected) received.resolve();
    };
    state.ytext.observe(observe);
    try {
      const result = await f.coordinator.resolveDoc(f.docName, { strategy }, conflict.revision);
      expect(result.ok, JSON.stringify(result)).toBe(true);
      observe();
      await received.promise;
    } finally {
      state.ytext.unobserve(observe);
    }
    expect(readFileSync(f.target, 'utf8')).toBe(expected);
    expect(await readServerText(server.baseUrl, f.docName)).toBe(expected);
    if (strategy === 'both') {
      const copyName = new RegExp(
        `^${f.relPath.replaceAll('.', '\\.')}\\.sync-conflict-\\d{8}-\\d{6}-${bindingActor(f.stateDir)}$`,
      );
      const copies = readdirSync(f.folder).filter((name) => copyName.test(name));
      expect(copies, 'Keep both must retain the local version as a conflict copy').toHaveLength(1);
      const [copy = ''] = copies;
      expect(readFileSync(join(f.folder, copy), 'utf8')).toBe(f.local);
      expect(fileRouteOfName(copy)).toBe('file');
      expect(readdirSync(server.contentDir).filter((name) => name.startsWith(f.stem))).toEqual([
        f.relPath,
      ]);
    }
    const after = CustodyStore.open(join(f.stateDir, 'custody.db'));
    try {
      expect(after.hasPublicationAbsence(f.key)).toBe(false);
      expect(after.readPublication(f.key)).toBeNull();
      expect(after.readConflicts(f.key)).toEqual([]);
    } finally {
      after.close();
    }
    expect(f.coordinator.stuckDocs()).toEqual([]);
  });
}

test.each([false, true])(
  'a retained save stays resolvable when the published file has moved (replacement: %s)',
  async (replaceBeforeIncoming) => {
    const f = await fixture('retained', replaceBeforeIncoming);
    const store = CustodyStore.open(join(f.stateDir, 'custody.db'));
    try {
      expect.soft(existsSync(f.target)).toBe(false);
      expect.soft(readFileSync(f.movedPath, 'utf8')).toBe(f.incoming);
      expect.soft(store.hasPublicationAbsence(f.key)).toBe(true);
      expect
        .soft(store.readPublication(f.key)?.localBytes)
        .toEqual(new TextEncoder().encode(f.local));
      expect
        .soft(store.readConflicts(f.key))
        .toContainEqual(expect.objectContaining({ ours: f.local, theirs: f.incoming }));
      expect
        .soft(await f.coordinator.conflictContent(f.docName))
        .toMatchObject({ ours: f.local, theirs: f.incoming });
      expect.soft(f.coordinator.stuckDocs()).toContainEqual(
        expect.objectContaining({
          docName: f.docName,
          relPath: f.relPath,
          reason: 'conflict',
          owner: 'user',
        }),
      );
      expect.soft(await readServerText(server.baseUrl, f.docName)).toBe(f.incoming);
    } finally {
      store.close();
    }
  },
);
