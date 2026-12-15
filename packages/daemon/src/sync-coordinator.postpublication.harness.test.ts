import {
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
import {
  createTestClient,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestClient,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { GuardedDocConnection } from './doc-connection.ts';
import { cloudDocumentText, seedCloudDocument } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { daemonFsAdapter, Materializer } from './materializer.ts';
import { isMissingFile } from './publication.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

let server: TestServer;

const serverText = (docName: string) => cloudDocumentText(server.baseUrl, docName);

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

const cases = (['in place', 'atomically'] as const).flatMap((save) =>
  [
    { anotherPeer: false, revert: false, scenario: 'with the published peer version' },
    { anotherPeer: true, revert: false, scenario: 'while another peer edit arrives' },
  ].map((entry) => ({ save, ...entry })),
);

test.each(cases)(
  'a save $save after publication continues syncing $scenario',
  async ({ save, anotherPeer, revert }) => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-published-save-folder-')));
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-published-save-state-')));
    const docName = `published-save-${crypto.randomUUID()}`;
    const relPath = `${docName}.md`;
    const target = join(folder, relPath);
    const base = '# Publication\n\nseed paragraph\n';
    const incoming = `First peer line.\n${base}`;
    const local = revert ? base : `${incoming}A later folder line.\n`;
    const inFlightPeer = `Second peer line.\n${incoming}`;
    const merged = anotherPeer ? `Second peer line.\n${local}` : local;
    const readTarget = () => {
      try {
        return readFileSync(target, 'utf8');
      } catch (error) {
        if (isMissingFile(error)) return null;
        throw error;
      }
    };
    const ended = Promise.withResolvers<void>();
    let armed = false;
    let published = false;
    let coordinator: SyncCoordinator | undefined;
    let peer: TestClient | undefined;
    let connection: GuardedDocConnection | undefined;
    const subscribe = GuardedDocConnection.prototype.observeServerSourceChange;
    const subscription = vi
      .spyOn(GuardedDocConnection.prototype, 'observeServerSourceChange')
      .mockImplementation(function (this: GuardedDocConnection, listener) {
        if (this.docName === docName) connection = this;
        return subscribe.call(this, listener);
      });
    const nativePublish = daemonFsAdapter.publish;
    if (nativePublish === undefined) throw new Error('Missing production publication seam');
    const publication = vi
      .spyOn(daemonFsAdapter, 'publish')
      .mockImplementation(async (from, to) => {
        await nativePublish(from, to);
        if (!armed || published || to !== target) return;
        expect(readFileSync(target, 'utf8')).toBe(incoming);
        published = true;
        if (lstatSync(target).isSymbolicLink()) throw new Error('Fixture writes refuse symlinks');
        if (save === 'in place') writeFileSync(target, local);
        else {
          const temporary = `${target}.tmp.${crypto.randomUUID()}`;
          if (lstatSync(temporary, { throwIfNoEntry: false })?.isSymbolicLink())
            throw new Error('Fixture writes refuse symlinks');
          writeFileSync(temporary, local, { flag: 'wx' });
          renameSync(temporary, target);
        }
        if (anotherPeer) {
          if (connection === undefined || peer === undefined)
            throw new Error('Missing real document connections');
          const current = connection;
          const received = Promise.withResolvers<void>();
          const observe = () => {
            if (current.readSource() === inFlightPeer) received.resolve();
          };
          const unsubscribe = current.observeServerSourceChange(observe);
          try {
            const writer = peer;
            writer.doc.transact(() => writer.ytext.insert(0, 'Second peer line.\n'));
            observe();
            await received.promise;
          } finally {
            unsubscribe();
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
      subscription.mockRestore();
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
      serverUrl: server.baseUrl,
      workspaceId: docName,
      changeDriven: false,
      docFilter: (name) => name === docName,
      logger: createDaemonLogger('published-save-test', { level: 'silent' }),
    });
    await coordinator.initialScanSettled;
    await coordinator.bindExisting(docName, relPath);
    expect(readFileSync(target, 'utf8')).toBe(base);
    const client = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
    peer = client;
    armed = true;
    client.doc.transact(() => client.ytext.insert(0, 'First peer line.\n'));
    await ended.promise;
    await coordinator.handleBatch([]);
    expect(published).toBe(true);
    expect(await coordinator.conflictContent(docName)).toBeNull();
    await pollUntil(async () => readTarget() === merged && (await serverText(docName)) === merged);
    expect(readFileSync(target, 'utf8')).toBe(merged);
    await pollUntil(() => client.ytext.toString() === merged);
    const continued = `${merged}Peer editing continues.\n`;
    client.doc.transact(() =>
      client.ytext.insert(client.ytext.length, 'Peer editing continues.\n'),
    );
    await pollUntil(
      async () => readTarget() === continued && (await serverText(docName)) === continued,
    );
    expect(await serverText(docName)).toBe(continued);
    expect(coordinator.stuckDocs()).toEqual([]);
  },
  HARNESS_BOOT_TIMEOUT_MS,
);

test.each(['in place', 'atomically'])(
  'a destination recreated %s before publication preserves both versions',
  async (save) => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-recreated-destination-folder-')));
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-recreated-destination-state-')));
    const docName = `recreated-destination-${crypto.randomUUID()}`;
    const relPath = `${docName}.md`;
    const target = join(folder, relPath);
    const base = '# Before publication\n\nBase paragraph.\n';
    const incoming = `Peer line.\n${base}`;
    const local = base.replace('Base paragraph.', 'Folder paragraph.');
    const ended = Promise.withResolvers<void>();
    let armed = false;
    let recreated = false;
    let coordinator: SyncCoordinator | undefined;
    let peer: TestClient | undefined;
    const readTarget = () => {
      try {
        return readFileSync(target, 'utf8');
      } catch (error) {
        if (isMissingFile(error)) return null;
        throw error;
      }
    };
    const nativePublish = daemonFsAdapter.publish;
    if (nativePublish === undefined) throw new Error('Missing production publication seam');
    const publication = vi
      .spyOn(daemonFsAdapter, 'publish')
      .mockImplementation(async (from, to) => {
        if (armed && !recreated && to === target) {
          expect(readTarget()).toBeNull();
          if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink())
            throw new Error('Fixture writes refuse symlinks');
          if (save === 'in place') writeFileSync(target, local);
          else {
            const temporary = `${target}.tmp.${crypto.randomUUID()}`;
            if (lstatSync(temporary, { throwIfNoEntry: false })?.isSymbolicLink())
              throw new Error('Fixture writes refuse symlinks');
            writeFileSync(temporary, local, { flag: 'wx' });
            renameSync(temporary, target);
          }
          recreated = true;
        }
        await nativePublish(from, to);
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
      serverUrl: server.baseUrl,
      workspaceId: docName,
      changeDriven: false,
      docFilter: (name) => name === docName,
      logger: createDaemonLogger('recreated-destination-test', { level: 'silent' }),
    });
    await coordinator.initialScanSettled;
    await coordinator.bindExisting(docName, relPath);
    const client = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
    peer = client;
    armed = true;
    client.doc.transact(() => client.ytext.insert(0, 'Peer line.\n'));
    await ended.promise;
    await coordinator.handleBatch([]);
    expect(recreated).toBe(true);
    expect(await coordinator.conflictContent(docName)).toMatchObject({
      ours: local,
      theirs: incoming,
    });
    expect(readTarget()).toBe(local);
  },
  HARNESS_BOOT_TIMEOUT_MS,
);
