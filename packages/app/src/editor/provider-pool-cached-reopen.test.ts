import { randomUUID } from 'node:crypto';
import { MessageType } from '@hocuspocus/provider';
import { createDecoder, readVarString, readVarUint } from 'lib0/decoding';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { messageYjsSyncStep1, messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import {
  agentWriteMdRequest,
  createdPath,
  createPageRequest,
  createTestServer,
  fetchPrincipalId,
  seedPoolServerInstanceId,
  type TestServer,
} from '../../tests/integration/test-harness';
import { ProviderPool } from './provider-pool.test-helper';
import { installWebStorageInNode } from './stored-names.test-helper';

type FrameKind = 'sync-step1' | 'sync-step2' | 'update' | 'other';

interface SentFrame {
  readonly documentPath: string;
  readonly kind: FrameKind;
  readonly bytes: number;
}

const BULLETS = 400;
const NativeWebSocket = globalThis.WebSocket;
const frames: SentFrame[] = [];
const sockets = new Set<WebSocket>();
const pools: ProviderPool[] = [];
let offline = false;
let server: TestServer;
let account: string;

function classify(data: Uint8Array): SentFrame {
  if (data.length <= 1) return { documentPath: '', kind: 'other', bytes: data.length };
  const decoder = createDecoder(data);
  const documentPath = readVarString(decoder);
  if (readVarUint(decoder) !== MessageType.Sync)
    return { documentPath, kind: 'other', bytes: data.length };
  const syncType = readVarUint(decoder);
  const kind: FrameKind =
    syncType === messageYjsSyncStep1
      ? 'sync-step1'
      : syncType === messageYjsSyncStep2
        ? 'sync-step2'
        : syncType === messageYjsUpdate
          ? 'update'
          : 'other';
  return { documentPath, kind, bytes: data.length };
}

beforeEach(async () => {
  offline = false;
  frames.length = 0;
  vi.stubGlobal(
    'WebSocket',
    class extends NativeWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(offline ? 'ws://127.0.0.1:1' : url, protocols);
        sockets.add(this);
      }

      override send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
        if (data instanceof Uint8Array) frames.push(classify(data));
        super.send(data);
      }
    },
  );
  server = await createTestServer();
  account = await fetchPrincipalId(server);
});

afterEach(async () => {
  for (const pool of pools.splice(0)) pool.dispose();
  for (const socket of sockets) socket.close();
  sockets.clear();
  vi.unstubAllGlobals();
  await server?.cleanup();
});

function recordStorageWrites(): Array<{ key: string; value: string }> {
  installWebStorageInNode();
  const writes: Array<{ key: string; value: string }> = [];
  const store = globalThis.localStorage;
  const setItem = store.setItem.bind(store);
  vi.spyOn(store, 'setItem').mockImplementation((key, value) => {
    writes.push({ key, value });
    setItem(key, value);
  });
  return writes;
}

async function createPool(options: { backgroundSync?: boolean } = {}) {
  const pool = new ProviderPool(3, `${server.wsUrl}/collab`, {
    accountId: account,
    storageNamespace: `cloud-project:${server.port}`,
    backgroundSync: options.backgroundSync ?? false,
  });
  pools.push(pool);
  pool.setTabIdentity({ principalId: account, tabSessionId: randomUUID() });
  await seedPoolServerInstanceId(server, pool);
  return pool;
}

function trackerMarkdown(): string {
  const rows = Array.from(
    { length: BULLETS },
    (_, index) => `- Item ${index}: follow up on the launch checklist with the owning team`,
  );
  return `# Launch tracker\n\n${rows.join('\n')}\n`;
}

async function answered(request: Promise<Response>): Promise<unknown> {
  const response = await request;
  if (!response.ok) throw new Error(`${response.url} ${response.status}: ${await response.text()}`);
  return response.json();
}

async function createTracker(): Promise<string> {
  const documentPath = await createdPath(
    await createPageRequest(server, {
      path: `tracker-${randomUUID()}.md`,
    }),
  );
  await answered(
    agentWriteMdRequest(server, {
      documentPath,
      markdown: trackerMarkdown(),
      agentId: 'seed',
      position: 'replace',
    }),
  );
  return documentPath;
}

function serverDoc(documentPath: string): Y.Doc {
  const doc = server.hocuspocus.documents.get(documentPath);
  if (!doc) throw new Error(`the server holds no live document ${documentPath}`);
  return doc;
}

function serverText(documentPath: string): string {
  return server.hocuspocus.documents.get(documentPath)?.getText('source').toString() ?? '';
}

function fullStateBytes(documentPath: string): number {
  return Y.encodeStateAsUpdate(serverDoc(documentPath)).byteLength;
}

async function openSynced(pool: ProviderPool, documentPath: string) {
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected an active entry');
  pool.setActivityPaths(new Set([documentPath]));
  await expect.poll(() => entry.provider.isSynced, { timeout: 10_000 }).toBe(true);
  await expect.poll(() => entry.persistence?.synced, { timeout: 10_000 }).toBe(true);
  await expect.poll(() => entry.provider.unsyncedChanges, { timeout: 10_000 }).toBe(0);
  return entry;
}

async function cacheDocumentInClosedTab(documentPath: string, offlineEdit?: string): Promise<void> {
  const pool = await createPool();
  const entry = await openSynced(pool, documentPath);
  await expect.poll(() => entry.provider.document.getText('source').length).toBeGreaterThan(0);
  if (offlineEdit !== undefined) {
    cutNetwork();
    await expect.poll(() => entry.syncState).toBe('disconnected');
    entry.provider.document.getText('source').insert(0, offlineEdit);
  }
  await pool.prepareForNavigation();
  pool.dispose();
  pools.splice(pools.indexOf(pool), 1);
}

function cutNetwork(): void {
  offline = true;
  for (const socket of sockets) socket.close();
}

async function settle(ms = 500): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function sentFor(documentPath: string) {
  const own = frames.filter((frame) => frame.documentPath === documentPath);
  const updates = own.filter((frame) => frame.kind === 'update');
  const steps = own.filter((frame) => frame.kind === 'sync-step2');
  return {
    updateFrames: updates.length,
    documentBytes: [...updates, ...steps].reduce((sum, frame) => sum + frame.bytes, 0),
  };
}

test('reopening a cached document uploads only what the server lacks, not a copy of the document', async () => {
  const documentPath = await createTracker();
  await cacheDocumentInClosedTab(documentPath);
  const docBytes = fullStateBytes(documentPath);
  expect(docBytes).toBeGreaterThan(20_000);

  frames.length = 0;
  const reopened = await createPool();
  const entry = await openSynced(reopened, documentPath);
  await settle();

  expect(entry.provider.document.getText('source').toString()).toBe(serverText(documentPath));
  const sent = sentFor(documentPath);
  expect(sent).toEqual({ updateFrames: 0, documentBytes: expect.any(Number) });
  expect(sent.documentBytes).toBeLessThan(docBytes / 20);
});

test('rebuilding a cached connection three times in a row never resends the document', async () => {
  const documentPath = await createTracker();
  await cacheDocumentInClosedTab(documentPath);
  const pool = await createPool();
  await openSynced(pool, documentPath);
  pool.setActive(documentPath);
  const docBytes = fullStateBytes(documentPath);

  frames.length = 0;
  for (let rebuild = 0; rebuild < 3; rebuild += 1) {
    pool.recycle(documentPath);
    const entry = pool.getActive();
    if (entry?.kind !== 'active') throw new Error('expected the rebuilt entry to be active');
    await expect.poll(() => entry.persistence?.synced, { timeout: 10_000 }).toBe(true);
    await expect.poll(() => entry.provider.isSynced, { timeout: 10_000 }).toBe(true);
    await expect.poll(() => entry.provider.unsyncedChanges, { timeout: 10_000 }).toBe(0);
  }
  await settle();

  const rebuilt = pool.getActive();
  const sent = sentFor(documentPath);
  expect(sent.updateFrames).toBe(0);
  expect(sent.documentBytes).toBeLessThan(docBytes / 10);
  expect(rebuilt?.provider.document.getText('source').toString()).toBe(serverText(documentPath));
});

test('a reconnect uploads only the edit made while offline', async () => {
  const documentPath = await createTracker();
  await cacheDocumentInClosedTab(documentPath);
  const pool = await createPool();
  const entry = await openSynced(pool, documentPath);
  const docBytes = fullStateBytes(documentPath);

  frames.length = 0;
  cutNetwork();
  await expect.poll(() => entry.syncState).toBe('disconnected');
  entry.provider.document.getText('source').insert(0, 'edited while offline\n');
  offline = false;
  await entry.provider.connect();
  await expect
    .poll(() => serverText(documentPath), { timeout: 10_000 })
    .toContain('edited while offline');
  await expect.poll(() => entry.provider.unsyncedChanges, { timeout: 10_000 }).toBe(0);
  await settle();

  expect(sentFor(documentPath).documentBytes).toBeLessThan(docBytes / 20);
});

test('an edit cached offline by a closed tab reaches the server on the next open without a copy of the document', async () => {
  const documentPath = await createTracker();
  await cacheDocumentInClosedTab(documentPath, 'cached offline edit\n');
  expect(serverText(documentPath)).not.toContain('cached offline edit');
  const docBytes = fullStateBytes(documentPath);

  offline = false;
  frames.length = 0;
  const reopened = await createPool();
  const entry = await openSynced(reopened, documentPath);
  await expect
    .poll(() => serverText(documentPath), { timeout: 10_000 })
    .toContain('cached offline edit');
  await expect.poll(() => entry.provider.unsyncedChanges, { timeout: 10_000 }).toBe(0);
  await settle();

  expect(serverText(documentPath).match(/cached offline edit/g)).toHaveLength(1);
  expect(entry.provider.document.getText('source').toString()).toBe(serverText(documentPath));
  const sent = sentFor(documentPath);
  expect(sent.updateFrames).toBe(0);
  expect(sent.documentBytes).toBeLessThan(docBytes / 20);
});

test('an edit cached offline reaches the server when the cache loads only after the first sync', async () => {
  const documentPath = await createTracker();
  await cacheDocumentInClosedTab(documentPath, 'late cache edit\n');
  expect(serverText(documentPath)).not.toContain('late cache edit');
  globalThis.localStorage.clear();

  offline = false;
  const reopened = await createPool();
  const entry = reopened.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected an active entry');
  expect(entry.persistence).toBeNull();
  await expect.poll(() => entry.provider.isSynced, { timeout: 10_000 }).toBe(true);
  await expect.poll(() => entry.persistence?.synced, { timeout: 10_000 }).toBe(true);
  await expect
    .poll(() => serverText(documentPath), { timeout: 10_000 })
    .toContain('late cache edit');
  await expect.poll(() => entry.provider.unsyncedChanges, { timeout: 10_000 }).toBe(0);
  expect(entry.provider.document.getText('source').toString()).toBe(serverText(documentPath));
});

test('an edit cached offline reaches the server when the tab reopens while still offline', async () => {
  const documentPath = await createTracker();
  await cacheDocumentInClosedTab(documentPath, 'still offline edit\n');
  const docBytes = fullStateBytes(documentPath);

  frames.length = 0;
  const reopened = await createPool();
  const entry = reopened.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected an active entry');
  await expect.poll(() => entry.persistence?.synced, { timeout: 10_000 }).toBe(true);
  expect(entry.provider.document.getText('source').toString()).toContain('still offline edit');
  offline = false;
  await entry.provider.connect();
  await expect.poll(() => entry.provider.isSynced, { timeout: 10_000 }).toBe(true);
  await expect
    .poll(() => serverText(documentPath), { timeout: 10_000 })
    .toContain('still offline edit');
  await expect.poll(() => entry.provider.unsyncedChanges, { timeout: 10_000 }).toBe(0);
  await settle();

  const sent = sentFor(documentPath);
  expect(sent.updateFrames).toBe(0);
  expect(sent.documentBytes).toBeLessThan(docBytes / 20);
});

test('two tabs sharing one cache converge, and the second tab opens without uploading a copy', async () => {
  const documentPath = await createTracker();
  const first = await createPool();
  const a = await openSynced(first, documentPath);
  await first.prepareForNavigation();

  frames.length = 0;
  const second = await createPool();
  const b = await openSynced(second, documentPath);
  await settle();
  expect(sentFor(documentPath).updateFrames).toBe(0);

  a.provider.document.getText('source').insert(0, 'from tab A\n');
  const bSource = b.provider.document.getText('source');
  bSource.insert(bSource.length, 'from tab B\n');
  await expect
    .poll(
      () => {
        const text = serverText(documentPath);
        return (
          text.includes('from tab A') &&
          text.includes('from tab B') &&
          a.provider.document.getText('source').toString() === text &&
          bSource.toString() === text
        );
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  const converged = serverText(documentPath);
  expect(converged.match(/from tab A/g)).toHaveLength(1);
  expect(converged.match(/from tab B/g)).toHaveLength(1);
  expect(converged.match(/Item 399:/g)).toHaveLength(1);
});

test('a background drain of a cached document delivers its offline edit without re-marking it pending', async () => {
  const writes = recordStorageWrites();
  const documentPath = await createTracker();
  const pendingRevisions = (): Set<string> => {
    const revisions = new Set<string>();
    for (const { key, value } of writes) {
      if (!key.includes(':pending-documents-v1:')) continue;
      const revision = (JSON.parse(value) as Record<string, string>)[documentPath];
      if (revision !== undefined) revisions.add(revision);
    }
    return revisions;
  };
  const first = await createPool({ backgroundSync: true });
  const entry = await openSynced(first, documentPath);
  cutNetwork();
  await expect.poll(() => entry.syncState).toBe('disconnected');
  entry.provider.document.getText('source').insert(0, 'drained offline edit\n');
  await first.prepareForNavigation();
  first.dispose();
  pools.splice(pools.indexOf(first), 1);
  const revisionsBeforeDrain = pendingRevisions();
  expect(revisionsBeforeDrain.size).toBe(2);
  const docBytes = fullStateBytes(documentPath);

  offline = false;
  frames.length = 0;
  const second = await createPool({ backgroundSync: true });
  await expect
    .poll(() => serverText(documentPath), { timeout: 10_000 })
    .toContain('drained offline edit');
  await expect.poll(() => second.hasAnyUnsyncedWork(), { timeout: 10_000 }).toBe(false);
  await expect.poll(() => second.entries.has(documentPath), { timeout: 10_000 }).toBe(false);
  await settle();

  const sent = sentFor(documentPath);
  expect(pendingRevisions()).toEqual(revisionsBeforeDrain);
  expect(sent.updateFrames).toBe(0);
  expect(sent.documentBytes).toBeLessThan(docBytes / 20);
});
