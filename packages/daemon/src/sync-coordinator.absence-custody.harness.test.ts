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
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest';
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
import { seedCloudDocument } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { daemonFsAdapter, Materializer } from './materializer.ts';
import { readServerText } from './public-api.ts';
import { PUBLICATION_ABSENCE_OP_ID } from './publication-absence.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

let server: TestServer;
beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
});

for (const action of ['delete', 'rename'] as const) {
  test(`an unreadable absence record blocks ${action} while a healthy move recovers`, async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-absence-custody-folder-')));
    const stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-absence-custody-state-')));
    const workspaceId = `absence-corrupt-${crypto.randomUUID()}`;
    const brokenDoc = `${workspaceId}-broken`;
    const healthyDoc = `${workspaceId}-healthy`;
    const movedName = `${healthyDoc}-moved`;
    const peers: TestClient[] = [];
    const published = new Map<string, string>();
    const dbPath = join(stateDir, 'custody.db');
    let seed: CustodyStore | undefined;
    let coordinator: SyncCoordinator | undefined;
    onTestFinished(async () => {
      await coordinator?.stop();
      seed?.close();
      for (const peer of peers) await peer.cleanup();
      rmSync(folder, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    });
    seed = CustodyStore.open(dbPath);
    const publish = daemonFsAdapter.publish;
    if (publish === undefined) throw new Error('Missing production publication seam');
    for (const docName of [brokenDoc, healthyDoc]) {
      const base = `# ${docName}\n\nEarlier text.\n`;
      const incoming = `Peer ${docName}.\n${base}`;
      const target = join(folder, `${docName}.md`);
      const key = { workspaceId, docId: docName };
      await seedCloudDocument(server, docName, base);
      const peer = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
      peers.push(peer);
      seed.commit({
        key,
        seq: 1,
        replicaUpdate: Y.encodeStateAsUpdate(peer.doc),
        baseBytes: new TextEncoder().encode(base),
        mapping: { relPath: `${docName}.md` },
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
        peer.doc.transact(() => peer.ytext.insert(0, `Peer ${docName}.\n`));
        observe();
        await received.promise;
      } finally {
        state.ytext.unobserve(observe);
      }
      const materializer = new Materializer({
        boundFolder: folder,
        custody: seed,
        fsAdapter: {
          ...daemonFsAdapter,
          publish: async (from, to) => {
            await publish(from, to);
            if (from.includes('.publication-draft.tmp.')) return;
            expect(readFileSync(to, 'utf8')).toBe(incoming);
            if (docName === healthyDoc || action === 'rename')
              writeFileSync(join(folder, `${docName}-moved.md`), readFileSync(to), { flag: 'wx' });
            unlinkSync(to);
          },
        },
      });
      const result = await materializer.materialize({
        key,
        relPath: `${docName}.md`,
        absPath: target,
        content: incoming,
        replicaUpdate: Y.encodeStateAsUpdate(peer.doc),
        seq: 2,
        accountedBytes: new TextEncoder().encode(base),
      });
      expect(result).toMatchObject({ kind: 'held', local: null });
      const publication = seed.readPublication(key);
      if (publication === null) throw new Error('Missing successful publication custody');
      expect(publication.publicationSucceeded).toBe(true);
      expect(existsSync(target)).toBe(false);
      expect(seed.accountPublicationAbsence(key, publication.id)).toBe(true);
      expect(
        await materializer.retirePublication(key, {
          publicationId: publication.id,
          versions: [publication.accountedBytes, publication.incomingBytes, null],
          destination: null,
        }),
      ).toBeNull();
      published.set(docName, incoming);
    }
    seed.close();
    seed = undefined;
    const raw = new DatabaseSync(dbPath);
    try {
      const change = raw
        .prepare(
          'UPDATE pending_op SET payload = ? WHERE workspace_id = ? AND doc_id = ? AND op_id = ?',
        )
        .run(
          new TextEncoder().encode('{"version":0}'),
          workspaceId,
          brokenDoc,
          PUBLICATION_ABSENCE_OP_ID,
        );
      expect(change.changes).toBe(1);
    } finally {
      raw.close();
    }
    let startupError: unknown = null;
    try {
      coordinator = await SyncCoordinator.start({
        folderSync: 'legacy-local',
        folder,
        stateDir,
        workspaceId,
        serverUrl: server.baseUrl,
        changeDriven: false,
        maxResidentBindings: 1,
        docFilter: (name) => name.startsWith(workspaceId),
        logger: createDaemonLogger('absence-custody-test', { level: 'silent' }),
      });
    } catch (error) {
      startupError = error;
    }
    expect(startupError).toBeNull();
    if (coordinator === undefined)
      throw new Error('Expected the healthy sibling to stay available');
    await coordinator.initialScanSettled;
    await coordinator.rescan();
    const store = CustodyStore.open(dbPath);
    try {
      expect
        .soft(readFileSync(join(folder, `${movedName}.md`), 'utf8'))
        .toBe(published.get(healthyDoc));
      expect
        .soft(await readServerText(server.baseUrl, `${movedName}.md`))
        .toBe(published.get(healthyDoc));
      expect.soft(await readServerText(server.baseUrl, `${healthyDoc}.md`)).toBeNull();
      expect
        .soft(store.readMapping({ workspaceId, docId: healthyDoc }))
        .toMatchObject({ relPath: `${movedName}.md` });
      expect.soft(store.hasPublicationAbsence({ workspaceId, docId: healthyDoc })).toBe(false);
      expect.soft(existsSync(join(folder, `${brokenDoc}.md`))).toBe(false);
      expect
        .soft(await readServerText(server.baseUrl, `${brokenDoc}.md`))
        .toBe(published.get(brokenDoc));
      expect.soft(await readServerText(server.baseUrl, `${brokenDoc}-moved.md`)).toBeNull();
      if (action === 'rename')
        expect
          .soft(readFileSync(join(folder, `${brokenDoc}-moved.md`), 'utf8'))
          .toBe(published.get(brokenDoc));
      expect
        .soft(store.readMapping({ workspaceId, docId: brokenDoc }))
        .toMatchObject({ relPath: `${brokenDoc}.md` });
      expect.soft(store.hasPublicationAbsence({ workspaceId, docId: brokenDoc })).toBe(true);
      expect.soft(coordinator.stuckDocs()).toContainEqual(
        expect.objectContaining({
          docName: brokenDoc,
          relPath: `${brokenDoc}.md`,
          reason: 'internal',
          detail: expect.stringContaining(brokenDoc),
        }),
      );
    } finally {
      store.close();
    }
  });
}
