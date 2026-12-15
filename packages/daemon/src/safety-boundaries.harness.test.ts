import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  awaitFileWatcherIndexed,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { BindingSafetyGate } from './binding-safety/binding-safety-gate.ts';
import { isSafetyRefusal } from './binding-safety/safety-model.ts';
import { contentHash } from './content-hash.ts';
import { CustodyStore, type DocKey } from './custody-store.ts';
import { type DeleteServerClient, DeleteSync, serverDeleteClient } from './delete-sync.ts';
import { cloudDocumentText, listCloudDocNames } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { type MaterializationCustody, Materializer } from './materializer.ts';
import { NoticeRecorder } from './notices.ts';
import { Trash } from './trash.ts';

const encoder = new TextEncoder();
const silent = createDaemonLogger('safety-boundaries', { level: 'silent' });

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('effect boundaries recheck the binding safety gate', () => {
  let base: string;
  let folder: string;
  let moved: string;
  let stateDir: string;
  let custody: CustodyStore;
  let gate: BindingSafetyGate;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-safety-boundaries-')));
    folder = join(base, 'folder');
    moved = join(base, 'folder-moved');
    stateDir = join(base, 'state');
    mkdirSync(folder);
    mkdirSync(stateDir);
    custody = CustodyStore.open(join(stateDir, 'custody.db'));
    gate = BindingSafetyGate.load({
      store: custody.safetyFor('ws-boundaries'),
      folder,
      identity: { serverUrl: server.baseUrl, workspaceId: 'ws-boundaries', principalId: null },
      logger: silent,
    });
    gate.finishChecking();
  });

  afterEach(() => {
    gate.dispose();
    custody.close();
    rmSync(base, { recursive: true, force: true });
  });

  async function seedSyncedDoc(workspaceId: string, body: string): Promise<string> {
    const docName = `safety-${crypto.randomUUID()}`;
    writeFileSync(join(server.contentDir, `${docName}.md`), body, 'utf-8');
    await awaitFileWatcherIndexed(server, docName);
    custody.commit({
      key: { workspaceId, docId: docName },
      seq: 1,
      replicaUpdate: encoder.encode(`replica:${body}`),
      baseBytes: encoder.encode(body),
      mapping: { relPath: `${docName}.md`, contentHash: contentHash(body), size: body.length },
    });
    return docName;
  }

  function deleteSyncWith(workspaceId: string, deleteServer: DeleteServerClient): DeleteSync {
    return new DeleteSync({
      workspaceId,
      boundFolder: folder,
      custody,
      server: deleteServer,
      trash: new Trash({ boundFolder: folder, trashDir: join(stateDir, 'trash') }),
      notices: new NoticeRecorder(custody, silent),
      safety: gate,
    });
  }

  function interceptedServer(afterCompare: () => void): {
    readonly client: DeleteServerClient;
    readonly deletes: string[];
  } {
    const real = serverDeleteClient(server.baseUrl);
    const deletes: string[] = [];
    return {
      deletes,
      client: {
        async fetchServerSource(docName, path) {
          const source = await real.fetchServerSource(docName, path);
          afterCompare();
          return source;
        },
        async deletePath(relPath) {
          deletes.push(relPath);
          await real.deletePath(relPath);
        },
      },
    };
  }

  test('a document delete admitted before the comparison reaches the cloud when nothing changes', async () => {
    const workspaceId = 'ws-delete-control';
    const body = '# Control\n\nunchanged since base\n';
    const docName = await seedSyncedDoc(workspaceId, body);
    const { client, deletes } = interceptedServer(() => {});

    const outcome = await deleteSyncWith(workspaceId, client).resolveLocalDelete(
      { docId: docName, relPath: `${docName}.md` },
      2,
    );

    expect(outcome).toEqual({ kind: 'propagated' });
    expect(deletes).toEqual([`${docName}.md`]);
    await pollUntil(async () => !(await listCloudDocNames(server.baseUrl)).includes(docName));
  });

  test('a revocation between the cloud comparison and the delete request keeps the cloud document', async () => {
    const workspaceId = 'ws-delete-revoked';
    const body = '# Revoked\n\nunchanged since base\n';
    const docName = await seedSyncedDoc(workspaceId, body);
    const { client, deletes } = interceptedServer(() => gate.revoke('raw-signal'));

    const attempt = deleteSyncWith(workspaceId, client).resolveLocalDelete(
      { docId: docName, relPath: `${docName}.md` },
      2,
    );

    await expect(attempt).rejects.toSatisfy(isSafetyRefusal);
    expect(deletes).toEqual([]);
    expect(await listCloudDocNames(server.baseUrl)).toContain(docName);
    expect(await cloudDocumentText(server.baseUrl, docName)).toBe(body);
    expect(custody.findMappingByPath(workspaceId, `${docName}.md`)?.docId).toBe(docName);
  });

  test('the folder moving away between the comparison and the delete request keeps the cloud document and holds the binding', async () => {
    const workspaceId = 'ws-delete-root-gone';
    const body = '# Root gone\n\nunchanged since base\n';
    const docName = await seedSyncedDoc(workspaceId, body);
    const { client, deletes } = interceptedServer(() => renameSync(folder, moved));

    const attempt = deleteSyncWith(workspaceId, client).resolveLocalDelete(
      { docId: docName, relPath: `${docName}.md` },
      2,
    );

    await expect(attempt).rejects.toSatisfy(isSafetyRefusal);
    expect(deletes).toEqual([]);
    expect(await listCloudDocNames(server.baseUrl)).toContain(docName);
    expect(gate.holds()).toEqual(['root-missing']);
    expect(
      custody
        .safetyFor('ws-boundaries')
        .holds()
        .map((hold) => hold.kind),
    ).toEqual(['root-missing']);
  });

  function landingCustody(onPublication: () => void): MaterializationCustody {
    let fired = false;
    return {
      commitReplicaPhase: (settlement) => custody.commitReplicaPhase(settlement),
      commitBase: (key, seq, baseBytes, observed) =>
        custody.commitBase(key, seq, baseBytes, observed),
      readPublication: (key) => custody.readPublication(key),
      writePublication: (key, record) => {
        custody.writePublication(key, record);
        if (fired) return;
        fired = true;
        onPublication();
      },
      clearPublication: (key, id) => custody.clearPublication(key, id),
      captureFile: (key, relPath, bytes, reason) =>
        custody.captureFile(key, relPath, bytes, reason),
    };
  }

  const KEY: DocKey = { workspaceId: 'ws-landing', docId: 'notes/landing' };

  function landing(materializer: Materializer) {
    return materializer.materialize({
      key: KEY,
      relPath: 'notes/landing.md',
      absPath: join(folder, 'notes', 'landing.md'),
      content: '# Landing\n\nfrom the cloud\n',
      replicaUpdate: new Uint8Array([1]),
      seq: 1,
      accountedBytes: null,
    });
  }

  test('a document landing admitted with the folder in place writes the file', async () => {
    const materializer = new Materializer({
      boundFolder: folder,
      custody: landingCustody(() => {}),
      safety: gate,
    });

    const result = await landing(materializer);

    expect(result.kind).toBe('settled');
    expect(readFileSync(join(folder, 'notes', 'landing.md'), 'utf-8')).toBe(
      '# Landing\n\nfrom the cloud\n',
    );
  });

  test('a document landing whose folder vanishes after admission never recreates the folder', async () => {
    const materializer = new Materializer({
      boundFolder: folder,
      custody: landingCustody(() => renameSync(folder, moved)),
      safety: gate,
    });

    await expect(landing(materializer)).rejects.toSatisfy(isSafetyRefusal);

    expect(existsSync(folder)).toBe(false);
    expect(readdirSync(moved)).toEqual([]);
    expect(gate.holds()).toEqual(['root-missing']);
  });

  test('a revocation after the staged copy is written leaves the existing file in place', async () => {
    mkdirSync(join(folder, 'notes'));
    writeFileSync(join(folder, 'notes', 'landing.md'), 'local bytes\n');
    let drafts = 0;
    const materializer = new Materializer({
      boundFolder: folder,
      custody,
      safety: gate,
      fsAdapter: {
        writeFile: async (path, content, opts) => {
          writeFileSync(path, content, { mode: opts?.mode, flag: 'wx' });
          drafts += 1;
          gate.revoke('raw-signal');
        },
        rename: async (from, to) => renameSync(from, to),
        publish: async (from, to) => renameSync(from, to),
      },
    });

    await expect(
      materializer.materialize({
        key: KEY,
        relPath: 'notes/landing.md',
        absPath: join(folder, 'notes', 'landing.md'),
        content: '# Landing\n\nfrom the cloud\n',
        replicaUpdate: new Uint8Array([1]),
        seq: 1,
        accountedBytes: encoder.encode('local bytes\n'),
      }),
    ).rejects.toSatisfy(isSafetyRefusal);

    expect(drafts).toBe(1);
    expect(readFileSync(join(folder, 'notes', 'landing.md'), 'utf-8')).toBe('local bytes\n');
  });
});
