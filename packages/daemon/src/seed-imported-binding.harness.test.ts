import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { FetchLike } from '@inkeep/openknowledge-core/cloud-auth';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  createTestClient,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestClient,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { connectionCollisionClient } from './create-collision.ts';
import { CustodyStore } from './custody-store.ts';
import type { DaemonEvent } from './events.ts';
import { cloudDocumentText, listCloudDocNames } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import {
  IMPORT_STAMP_FILE,
  type ImportedDocumentSeed,
  seedImportedBinding,
} from './seed-imported-binding.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

const encoder = new TextEncoder();

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('a folder seeded from an imported brain attaches to its cloud copy', () => {
  let folder: string;
  let stateDir: string;
  let prefix: string;
  let events: DaemonEvent[];
  let requests: string[];
  const coordinators: SyncCoordinator[] = [];
  const clients: TestClient[] = [];
  const silent = createDaemonLogger('seed-e2e', { level: 'silent' });

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-seed-folder-')));
    stateDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-seed-state-')));
    prefix = `seeded-${crypto.randomUUID().slice(0, 8)}`;
    events = [];
    requests = [];
  });

  afterEach(async () => {
    for (const coordinator of coordinators.splice(0)) await coordinator.stop();
    for (const client of clients.splice(0)) await client.cleanup();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  const workspaceId = () => `ws-${prefix}`;

  const recordingFetch: FetchLike = (input, init) => {
    requests.push(`${init?.method ?? 'GET'} ${new URL(input).pathname}`);
    return fetch(input, init);
  };

  function relPathOf(docName: string, ext = '.md'): string {
    return `${docName}${ext}`;
  }

  function writeCloudFile(relPath: string, body: string): void {
    mkdirSync(dirname(join(server.contentDir, relPath)), { recursive: true });
    writeFileSync(join(server.contentDir, relPath), body, 'utf-8');
  }

  function writeLocal(relPath: string, body: string): void {
    mkdirSync(dirname(join(folder, relPath)), { recursive: true });
    writeFileSync(join(folder, relPath), body, 'utf-8');
  }

  function fileText(relPath: string): string | null {
    try {
      return readFileSync(join(folder, relPath), 'utf-8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function serverText(docName: string): Promise<string | null> {
    return cloudDocumentText(server.baseUrl, docName);
  }

  async function cloudClient(docName: string): Promise<TestClient> {
    const client = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
    clients.push(client);
    return client;
  }

  function replaceCloudText(client: TestClient, body: string): void {
    client.doc.transact(() => {
      client.ytext.delete(0, client.ytext.length);
      client.ytext.insert(0, body);
    });
  }

  async function snapshotOf(relPath: string): Promise<ImportedDocumentSeed> {
    const docName = relPath.replace(/\.mdx?$/, '');
    const reader = connectionCollisionClient(server.baseUrl);
    let snapshot: Awaited<ReturnType<typeof reader.fetchServerDoc>> = null;
    await pollUntil(async () => (await cloudDocNames()).includes(docName), 15_000);
    await pollUntil(async () => {
      snapshot = await reader.fetchServerDoc(docName, relPath);
      return snapshot !== null && snapshot.content.length > 0;
    }, 15_000);
    if (snapshot === null) throw new Error(`no cloud copy of ${docName}`);
    const { content, replicaUpdate } = snapshot;
    return { relPath, docName, replicaUpdate, baseBytes: encoder.encode(content) };
  }

  async function seed(documents: readonly ImportedDocumentSeed[]) {
    return seedImportedBinding({
      stateDir,
      workspaceId: workspaceId(),
      folder,
      attemptId: `attempt-${prefix}`,
      documents,
      assets: [],
    });
  }

  async function start(maxResidentBindings?: number): Promise<SyncCoordinator> {
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      folder,
      serverUrl: server.baseUrl,
      workspaceId: workspaceId(),
      stateDir,
      holdbackMs: 25,
      syncTimeoutMs: 15_000,
      reconcileIntervalMs: 60_000,
      logger: silent,
      docFilter: (name) => name.startsWith(prefix),
      transport: { fetch: recordingFetch },
      onEvent: (event) => events.push(event),
      ...(maxResidentBindings !== undefined && { maxResidentBindings }),
    });
    coordinators.push(coordinator);
    await coordinator.initialScanSettled;
    return coordinator;
  }

  async function settle(coordinator: SyncCoordinator, passes = 2): Promise<void> {
    for (let pass = 0; pass < passes; pass++) await coordinator.reconcileServerIndex();
  }

  function eventsOfKind<K extends DaemonEvent['kind']>(
    kind: K,
  ): Array<Extract<DaemonEvent, { kind: K }>> {
    return events.filter(
      (event): event is Extract<DaemonEvent, { kind: K }> => event.kind === kind,
    );
  }

  function localFiles(dir = folder, base = ''): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = base === '' ? entry.name : `${base}/${entry.name}`;
      if (entry.isDirectory()) out.push(...localFiles(join(dir, entry.name), rel));
      else out.push(rel);
    }
    return out.sort();
  }

  async function cloudDocNames(): Promise<string[]> {
    return (await listCloudDocNames(server.baseUrl))
      .filter((name) => name.startsWith(prefix))
      .sort();
  }

  function quarantinedDocs(): string[] {
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      return custody.docIdsWithQuarantine(workspaceId());
    } finally {
      custody.close();
    }
  }

  function noCreatesOrDuplicates(): void {
    expect(requests.filter((line) => line.startsWith('POST /api/create-page'))).toEqual([]);
    expect(eventsOfKind('created')).toEqual([]);
    expect(localFiles().filter((name) => name.includes('(local'))).toEqual([]);
  }

  test('unchanged files attach with no creates, no rewrites and no duplicates', async () => {
    const docs = new Map<string, string>([
      [relPathOf(`${prefix}-top`), '# Top\n\nimported body\n'],
      [relPathOf(`${prefix}-dir/inner`), '# Inner\n\nnested body\n'],
      [relPathOf(`${prefix}-dir/deep/leaf`, '.mdx'), '# Leaf\n\nmdx body\n'],
    ]);
    for (const [relPath, body] of docs) writeCloudFile(relPath, body);
    const seeds = await Promise.all([...docs.keys()].map((relPath) => snapshotOf(relPath)));
    for (const [relPath, body] of docs) writeLocal(relPath, body);
    const before = new Map(
      [...docs.keys()].map((relPath) => {
        const stat = statSync(join(folder, relPath));
        return [relPath, { ino: stat.ino, mtimeMs: stat.mtimeMs }] as const;
      }),
    );
    const cloudBefore = await cloudDocNames();

    const seeded = await seed(seeds);
    expect(seeded.documents.seeded.sort()).toEqual([...docs.keys()].sort());
    expect(seeded.documents.changedSinceSnapshot).toEqual([]);

    const coordinator = await start(2);
    await settle(coordinator, 3);

    noCreatesOrDuplicates();
    expect(eventsOfKind('materialized')).toEqual([]);
    expect(eventsOfKind('deleted')).toEqual([]);
    expect(eventsOfKind('doc-stuck')).toEqual([]);
    await pollUntil(() =>
      eventsOfKind('pushed').every((pushed) =>
        eventsOfKind('acked').some((acked) => acked.relPath === pushed.relPath),
      ),
    );
    expect(localFiles()).toEqual([...docs.keys()].sort());
    for (const [relPath, body] of docs) {
      expect(fileText(relPath)).toBe(body);
      const stat = statSync(join(folder, relPath));
      expect({ ino: stat.ino, mtimeMs: stat.mtimeMs }).toEqual(before.get(relPath));
      expect(await serverText(relPath.replace(/\.mdx?$/, ''))).toBe(body);
    }
    expect(await cloudDocNames()).toEqual(cloudBefore);
  }, 120_000);

  test('a file edited after the snapshot is pushed to its cloud document as an edit', async () => {
    const relPath = relPathOf(`${prefix}-edited`);
    const docName = relPath.replace(/\.md$/, '');
    const snapshot = '# Edited\n\nas imported\n';
    const edited = '# Edited\n\nas imported\n\nplus a paragraph written while converting\n';
    writeCloudFile(relPath, snapshot);
    const seedDoc = await snapshotOf(relPath);
    writeLocal(relPath, edited);

    const seeded = await seed([seedDoc]);
    expect(seeded.documents.changedSinceSnapshot).toEqual([relPath]);

    const coordinator = await start();
    await pollUntil(async () => (await serverText(docName)) === edited, 20_000);
    await settle(coordinator);

    noCreatesOrDuplicates();
    expect(fileText(relPath)).toBe(edited);
    expect(eventsOfKind('pushed').map((event) => event.relPath)).toContain(relPath);
    expect(eventsOfKind('doc-stuck')).toEqual([]);
    expect(await cloudDocNames()).toEqual([docName]);
  }, 120_000);

  test('changes on both sides since the snapshot merge three ways; a cloud-only change reaches disk', async () => {
    const merged = relPathOf(`${prefix}-merged`);
    const cloudOnly = relPathOf(`${prefix}-cloud-only`);
    const snapshot = '# Merge\n\nalpha\n\nbeta\n';
    writeCloudFile(merged, snapshot);
    writeCloudFile(cloudOnly, '# Cloud only\n\nas imported\n');
    const seeds = [await snapshotOf(merged), await snapshotOf(cloudOnly)];

    const mergedClient = await cloudClient(merged.replace(/\.md$/, ''));
    await pollUntil(() => mergedClient.ytext.toString() === snapshot, 15_000);
    replaceCloudText(mergedClient, '# Merge\n\nalpha\n\nbeta changed in the cloud\n');
    const cloudOnlyClient = await cloudClient(cloudOnly.replace(/\.md$/, ''));
    await pollUntil(
      () => cloudOnlyClient.ytext.toString() === '# Cloud only\n\nas imported\n',
      15_000,
    );
    replaceCloudText(cloudOnlyClient, '# Cloud only\n\nchanged in the cloud\n');
    await pollUntil(
      async () =>
        (await serverText(merged.replace(/\.md$/, ''))) ===
          '# Merge\n\nalpha\n\nbeta changed in the cloud\n' &&
        (await serverText(cloudOnly.replace(/\.md$/, ''))) ===
          '# Cloud only\n\nchanged in the cloud\n',
      15_000,
    );

    writeLocal(merged, '# Merge\n\nalpha changed on disk\n\nbeta\n');
    writeLocal(cloudOnly, '# Cloud only\n\nas imported\n');
    await seed(seeds);

    const coordinator = await start();
    const expectedMerge = '# Merge\n\nalpha changed on disk\n\nbeta changed in the cloud\n';
    await pollUntil(
      async () =>
        fileText(merged) === expectedMerge &&
        (await serverText(merged.replace(/\.md$/, ''))) === expectedMerge &&
        fileText(cloudOnly) === '# Cloud only\n\nchanged in the cloud\n',
      20_000,
    );
    await settle(coordinator);

    noCreatesOrDuplicates();
    expect(eventsOfKind('doc-stuck')).toEqual([]);
    expect(fileText(merged)).toBe(expectedMerge);
  }, 120_000);

  test('a seven-equals setext underline neither quarantines the document nor blocks a merge', async () => {
    const relPath = relPathOf(`${prefix}-setext`);
    const docName = relPath.replace(/\.md$/, '');
    const imported = 'Release Notes\n=======\n\nalpha\n\nbeta\n';
    writeCloudFile(relPath, '# placeholder\n');
    const client = await cloudClient(docName);
    await pollUntil(() => client.ytext.toString() === '# placeholder\n', 15_000);
    replaceCloudText(client, imported);
    await pollUntil(async () => (await serverText(docName)) === imported, 15_000);
    const seedDoc = await snapshotOf(relPath);
    expect(new TextDecoder().decode(seedDoc.baseBytes)).toBe(imported);
    writeLocal(relPath, imported);
    await seed([seedDoc]);

    const first = await start();
    await settle(first);
    const cloudEdit = 'Release Notes\n=======\n\nalpha\n\nbeta edited in the cloud\n';
    replaceCloudText(client, cloudEdit);
    await pollUntil(() => fileText(relPath) === cloudEdit, 20_000);
    await first.stop();
    coordinators.splice(coordinators.indexOf(first), 1);

    writeLocal(
      relPath,
      'Release Notes\n=======\n\nalpha edited on disk\n\nbeta edited in the cloud\n',
    );
    replaceCloudText(
      client,
      'Release Notes\n=======\n\nalpha\n\nbeta edited in the cloud\n\ngamma added in the cloud\n',
    );
    const expected =
      'Release Notes\n=======\n\nalpha edited on disk\n\nbeta edited in the cloud\n\ngamma added in the cloud\n';
    const second = await start();
    await pollUntil(
      async () => fileText(relPath) === expected && (await serverText(docName)) === expected,
      20_000,
    );
    await settle(second);

    expect(eventsOfKind('doc-stuck')).toEqual([]);
    expect(quarantinedDocs()).toEqual([]);
    noCreatesOrDuplicates();
  }, 120_000);

  function seedStateFiles(): Record<string, string> {
    const kept: Record<string, string> = {};
    for (const name of readdirSync(stateDir).sort()) {
      if (!name.startsWith('custody.db') && name !== IMPORT_STAMP_FILE) continue;
      kept[name] = readFileSync(join(stateDir, name)).toString('base64');
    }
    return kept;
  }

  test('a second seed of state folder sync has already run on refuses and leaves that state byte for byte as it was', async () => {
    const relPath = relPathOf(`${prefix}-page`);
    const body = '# Page\n\nimported body\n';
    writeCloudFile(relPath, body);
    const snapshot = await snapshotOf(relPath);
    writeLocal(relPath, body);
    await seed([snapshot]);
    const coordinator = await start();
    await settle(coordinator);
    await coordinator.stop();
    const ran = seedStateFiles();
    expect(Object.keys(ran)).toContain('custody.db');

    await expect(seed([snapshot])).rejects.toMatchObject({ name: 'FolderSyncAlreadyRanError' });

    expect(seedStateFiles()).toEqual(ran);
  }, 120_000);
});
