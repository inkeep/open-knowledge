import { randomUUID } from 'node:crypto';
import { MessageType } from '@hocuspocus/provider';
import { evictStaleEntries } from '@inkeep/openknowledge-core';
import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { createDecoder, readVarString, readVarUint } from 'lib0/decoding';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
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
import type { WebStorageItem } from '../lib/browser-storage/web-storage';
import { DRAIN_TIMEOUT_MS, PENDING_LEASE_MS } from './pending-document-sync';
import { ProviderPool, TAB_REPLAY_ORIGIN } from './provider-pool.test-helper';
import { cloudBrainScope } from './stored-names.test-helper';

vi.mock('./pending-document-sync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./pending-document-sync')>();
  return {
    ...actual,
    pendingDocumentsRecord: (scope: ScopedStorageScope, branch: string) => {
      const tab = tabOfScope.get(scope);
      return tab === undefined
        ? actual.pendingDocumentsRecord(scope, branch)
        : tab.records.forTab(tab, branch);
    },
  };
});

type StorageListener = (event: Pick<StorageEvent, 'key' | 'newValue'>) => void;

interface Tab {
  readonly name: string;
  readonly storageListeners: StorageListener[];
  readonly watchers: ((value: string | null) => void)[];
  readonly records: SharedLocalStorage;
}

interface PendingWrite {
  readonly tab: string;
  readonly records: Record<string, string>;
}

interface SyncFrame {
  readonly tab: string;
  readonly documentPath: string;
}

const SCENARIO_BUDGET_MS = 25_000;
const NativeWebSocket = globalThis.WebSocket;
const sockets = new Set<WebSocket>();
const pools: ProviderPool[] = [];
const tabs: Tab[] = [];
const tabOfScope = new WeakMap<ScopedStorageScope, Tab>();
const syncFrames: SyncFrame[] = [];
const unansweredPaths = new Set<string>();
const heldFrames: (() => void)[] = [];
let heldFramesOf: SyncFrame | undefined;
let onSyncFrame: ((frame: SyncFrame) => void) | undefined;
let constructingTab: Tab | undefined;
let offline = false;
let server: TestServer;
let account: string;

beforeEach(async () => {
  offline = false;
  syncFrames.length = 0;
  unansweredPaths.clear();
  heldFrames.length = 0;
  heldFramesOf = undefined;
  onSyncFrame = undefined;
  vi.stubGlobal(
    'WebSocket',
    class extends NativeWebSocket {
      private readonly tab: string;

      constructor(url: string | URL, protocols?: string | string[]) {
        const address = new URL(url);
        const tab = address.searchParams.get('tab') ?? '';
        address.searchParams.delete('tab');
        super(offline ? 'ws://127.0.0.1:1' : address, protocols);
        this.tab = tab;
        sockets.add(this);
      }

      override send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
        if (data instanceof Uint8Array && data.length > 1) {
          const decoder = createDecoder(data);
          const [documentPath = ''] = readVarString(decoder).split('\u0000');
          if (readVarUint(decoder) === MessageType.Sync) {
            const frame = { tab: this.tab, documentPath };
            syncFrames.push(frame);
            onSyncFrame?.(frame);
            if (unansweredPaths.has(documentPath)) return;
            if (heldFramesOf?.tab === this.tab && heldFramesOf.documentPath === documentPath) {
              heldFrames.push(() => super.send(data));
              return;
            }
          }
        }
        super.send(data);
      }
    },
  );
  vi.stubGlobal('addEventListener', (type: string, listener: StorageListener) => {
    if (type === 'storage' && constructingTab) constructingTab.storageListeners.push(listener);
  });
  vi.stubGlobal('removeEventListener', (_type: string, listener: StorageListener) => {
    for (const tab of tabs) {
      const index = tab.storageListeners.indexOf(listener);
      if (index !== -1) tab.storageListeners.splice(index, 1);
    }
  });
  server = await createTestServer();
  account = await fetchPrincipalId(server);
});

afterEach(async () => {
  for (const pool of pools.splice(0)) pool.dispose();
  tabs.length = 0;
  for (const socket of sockets) socket.close();
  sockets.clear();
  vi.unstubAllGlobals();
  await server?.cleanup();
});

function sharedLocalStorage() {
  const values = new Map<string, string>();
  const writes: PendingWrite[] = [];
  let readsRefused = false;
  let writesRefused = false;
  const checks = new Map<string, number>();
  const refusedReads = new Map<string, number>();
  const refusedWrites = new Map<string, number>();
  return {
    writes,
    refuseReads() {
      readsRefused = true;
    },
    allowReads() {
      readsRefused = false;
    },
    refuseWrites() {
      writesRefused = true;
    },
    allowWrites() {
      writesRefused = false;
    },
    revisionOf(documentPath: string): string | undefined {
      for (const value of values.values()) {
        const revision = (JSON.parse(value) as Record<string, string>)[documentPath];
        if (revision !== undefined) return revision;
      }
      return undefined;
    },
    dropWithoutEvent(documentPath: string): void {
      for (const [branch, value] of values) {
        const { [documentPath]: _dropped, ...rest } = JSON.parse(value) as Record<string, string>;
        values.set(branch, JSON.stringify(rest));
      }
    },
    refusedReadsBy(tab: string): number {
      return refusedReads.get(tab) ?? 0;
    },
    refusedWritesBy(tab: string): number {
      return refusedWrites.get(tab) ?? 0;
    },
    checksBy(tab: string): number {
      return checks.get(tab) ?? 0;
    },
    recordFromAnotherTab(documentPath: string, revision: string): void {
      for (const [branch, value] of values) {
        const next = JSON.stringify({ ...JSON.parse(value), [documentPath]: revision });
        values.set(branch, next);
        for (const tab of tabs)
          for (const watcher of tab.watchers) setTimeout(() => watcher(next), 0);
      }
    },
    forTab(tab: Tab, branch: string): WebStorageItem {
      const read = () => (readsRefused ? null : (values.get(branch) ?? null));
      return {
        read,
        readOrThrow: () => {
          checks.set(tab.name, (checks.get(tab.name) ?? 0) + 1);
          if (readsRefused) {
            refusedReads.set(tab.name, (refusedReads.get(tab.name) ?? 0) + 1);
            throw new DOMException('The operation is insecure.', 'SecurityError');
          }
          return read();
        },
        write: (value) => {
          if (writesRefused) {
            refusedWrites.set(tab.name, (refusedWrites.get(tab.name) ?? 0) + 1);
            return false;
          }
          values.set(branch, value);
          writes.push({ tab: tab.name, records: JSON.parse(value) as Record<string, string> });
          for (const other of tabs) {
            if (other === tab) continue;
            for (const watcher of other.watchers) setTimeout(() => watcher(value), 0);
          }
          return true;
        },
        remove: () => {
          values.delete(branch);
          return true;
        },
        watch: (onChange) => {
          tab.watchers.push(onChange);
          return () => {
            const index = tab.watchers.indexOf(onChange);
            if (index !== -1) tab.watchers.splice(index, 1);
          };
        },
      };
    },
  };
}

type SharedLocalStorage = ReturnType<typeof sharedLocalStorage>;

function revisionsIntroduced(writes: readonly PendingWrite[], documentPath: string) {
  const seen = new Set<string>();
  const introduced: Array<{ tab: string; revision: string }> = [];
  for (const { tab, records } of writes) {
    const revision = records[documentPath];
    if (revision === undefined || seen.has(revision)) continue;
    seen.add(revision);
    introduced.push({ tab, revision });
  }
  return introduced;
}

async function openTab(name: string, storage: SharedLocalStorage): Promise<ProviderPool> {
  const tab: Tab = { name, storageListeners: [], watchers: [], records: storage };
  tabs.push(tab);
  const storageScope = cloudBrainScope(account);
  tabOfScope.set(storageScope, tab);
  constructingTab = tab;
  let pool: ProviderPool;
  try {
    pool = new ProviderPool(3, `${server.wsUrl}/collab?tab=${name}`, {
      accountId: account,
      storageNamespace: `cloud-project:${server.port}`,
      storageScope,
      backgroundSync: true,
    });
  } finally {
    constructingTab = undefined;
  }
  pools.push(pool);
  pool.setTabIdentity({ principalId: account, tabSessionId: randomUUID() });
  await seedPoolServerInstanceId(server, pool);
  return pool;
}

async function answered(request: Promise<Response>): Promise<unknown> {
  const response = await request;
  if (!response.ok) throw new Error(`${response.url} ${response.status}: ${await response.text()}`);
  return response.json();
}

async function createPage(markdown: string): Promise<string> {
  const documentPath = await createdPath(
    await createPageRequest(server, {
      path: `pending-local-${randomUUID()}.md`,
    }),
  );
  await answered(
    agentWriteMdRequest(server, { documentPath, markdown, agentId: 'seed', position: 'replace' }),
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

function leaveStaleAgentFlash(documentPath: string): void {
  const doc = serverDoc(documentPath);
  doc.transact(() => {
    doc.getMap('agent-flash').set('earlier-agent', {
      agentId: 'earlier-agent',
      type: 'insert',
      timestamp: Date.now() - 60_000,
    });
  });
}

async function openSynced(pool: ProviderPool, documentPath: string, deadline?: number) {
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected an active entry');
  pool.setActivityPaths(new Set([documentPath]));
  await expect.poll(() => entry.provider.isSynced, within(deadline)).toBe(true);
  await expect.poll(() => entry.persistence?.synced, within(deadline)).toBe(true);
  await expect.poll(() => entry.provider.unsyncedChanges, within(deadline)).toBe(0);
  return entry;
}

function within(deadline: number | undefined): { timeout: number } {
  return { timeout: deadline === undefined ? 10_000 : Math.max(deadline - Date.now(), 1) };
}

function mount(pool: ProviderPool, documentPath: string): void {
  pool.setActivityPaths(new Set([documentPath]));
  pool.setActive(documentPath);
}

async function settle(ms = 1_500): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function sentBy(tab: string, documentPath: string): number {
  return syncFrames.filter((frame) => frame.tab === tab && frame.documentPath === documentPath)
    .length;
}

function releaseHeldFrames(): void {
  heldFramesOf = undefined;
  for (const send of heldFrames.splice(0)) send();
}

function closeTab(pool: ProviderPool): void {
  pools.splice(pools.indexOf(pool), 1);
  pool.dispose();
}

test.each([
  {
    edit: 'typed in source mode',
    apply: (doc: Y.Doc) => doc.getText('source').insert(0, 'typed in source mode\n'),
  },
  {
    edit: 'typed in the rich text editor',
    apply: (doc: Y.Doc) =>
      doc.transact(() => {
        const paragraph = new Y.XmlElement('paragraph');
        paragraph.insert(0, [new Y.XmlText('typed in the rich text editor')]);
        doc.getXmlFragment('default').insert(0, [paragraph]);
      }, ySyncPluginKey),
  },
])(
  'a local edit $edit marks the document pending until the server has it',
  async ({ edit, apply }) => {
    const storage = sharedLocalStorage();
    const documentPath = await createPage('# Notes\n');
    const pool = await openTab('A', storage);
    const entry = await openSynced(pool, documentPath);
    mount(pool, documentPath);

    apply(entry.provider.document);

    expect(revisionsIntroduced(storage.writes, documentPath)).toEqual([
      { tab: 'A', revision: expect.any(String) },
    ]);
    await expect.poll(() => serverText(documentPath), { timeout: 10_000 }).toContain(edit);
    await expect.poll(() => pool.hasAnyUnsyncedWork(), { timeout: 10_000 }).toBe(false);
  },
);

test('an edit typed while the document is disconnected is marked pending and drained on reconnect', async () => {
  const storage = sharedLocalStorage();
  const documentPath = await createPage('# Notes\n');
  const pool = await openTab('A', storage);
  const entry = await openSynced(pool, documentPath);
  mount(pool, documentPath);

  pool.session.detach(entry.provider);
  entry.provider.document.getText('source').insert(0, 'typed while detached\n');

  expect(revisionsIntroduced(storage.writes, documentPath)).toEqual([
    { tab: 'A', revision: expect.any(String) },
  ]);
  expect(pool.hasAnyUnsyncedWork()).toBe(true);
  pool.session.attach(entry.provider);
  await expect
    .poll(() => serverText(documentPath), { timeout: 10_000 })
    .toContain('typed while detached');
  await expect.poll(() => pool.hasAnyUnsyncedWork(), { timeout: 10_000 }).toBe(false);
});

test('a page typed in while detached is diagnosed as this window’s unsent edit, with its edit’s origin', async () => {
  const storage = sharedLocalStorage();
  const documentPath = await createPage('# Notes\n');
  const pool = await openTab('A', storage);
  const entry = await openSynced(pool, documentPath);
  mount(pool, documentPath);

  pool.session.detach(entry.provider);
  entry.provider.document.getText('source').insert(0, 'typed while detached\n');

  expect(pool.uncommittedDiagnostics([documentPath])).toEqual([
    {
      documentPath,
      pending: { storedLease: 'live', editedHere: { agoMs: expect.any(Number), origin: 'none' } },
      open: true,
      attached: false,
      unsyncedChanges: expect.any(Number),
      uncommittedEdits: true,
      buffered: false,
    },
  ]);
  pool.session.attach(entry.provider);
  await expect.poll(() => pool.hasAnyUnsyncedWork(), { timeout: 10_000 }).toBe(false);
});

test('replaying edits buffered by this tab marks the document pending', async () => {
  const storage = sharedLocalStorage();
  const documentPath = await createPage('# Notes\n');
  const pool = await openTab('A', storage);
  const entry = await openSynced(pool, documentPath);
  const buffered = new Y.Doc();
  Y.applyUpdate(buffered, Y.encodeStateAsUpdate(entry.provider.document));
  buffered.getText('source').insert(0, 'buffered before a restart\n');

  Y.applyUpdate(
    entry.provider.document,
    Y.encodeStateAsUpdate(buffered, Y.encodeStateVector(entry.provider.document)),
    TAB_REPLAY_ORIGIN,
  );

  expect(revisionsIntroduced(storage.writes, documentPath)).toEqual([
    { tab: 'A', revision: expect.any(String) },
  ]);
  await expect
    .poll(() => serverText(documentPath), { timeout: 10_000 })
    .toContain('buffered before a restart');
  await expect.poll(() => pool.hasAnyUnsyncedWork(), { timeout: 10_000 }).toBe(false);
});

test('an older editor clearing stale agent highlights is sent to the server without marking the document pending', async () => {
  const storage = sharedLocalStorage();
  const documentPath = await createPage('# Notes\n');
  leaveStaleAgentFlash(documentPath);
  const pool = await openTab('A', storage);
  const entry = await openSynced(pool, documentPath);
  mount(pool, documentPath);
  expect(entry.provider.document.getMap('agent-flash').has('earlier-agent')).toBe(true);
  expect(serverDoc(documentPath).getMap('agent-flash').has('earlier-agent')).toBe(true);

  evictStaleEntries(entry.provider.document.getMap('agent-flash'));

  await expect
    .poll(() => serverDoc(documentPath).getMap('agent-flash').has('earlier-agent'), {
      timeout: 10_000,
    })
    .toBe(false);
  await expect.poll(() => pool.hasAnyUnsyncedWork(), { timeout: 10_000 }).toBe(false);
  await settle(500);
  expect(revisionsIntroduced(storage.writes, documentPath)).toEqual([]);
});

test('state imported from elsewhere is sent to the server without marking the document pending', async () => {
  const storage = sharedLocalStorage();
  const documentPath = await createPage('# Notes\n');
  const pool = await openTab('A', storage);
  const entry = await openSynced(pool, documentPath);
  const elsewhere = new Y.Doc();
  Y.applyUpdate(elsewhere, Y.encodeStateAsUpdate(serverDoc(documentPath)));
  elsewhere.getText('source').insert(0, 'written by another client\n');

  Y.applyUpdate(
    entry.provider.document,
    Y.encodeStateAsUpdate(elsewhere, Y.encodeStateVector(entry.provider.document)),
    { kind: 'imported-state' },
  );

  await expect
    .poll(() => serverText(documentPath), { timeout: 10_000 })
    .toContain('written by another client');
  await settle(500);
  expect(revisionsIntroduced(storage.writes, documentPath)).toEqual([]);
  expect(pool.hasAnyUnsyncedWork()).toBe(false);
});

test('a sibling tab draining a closed tab’s edit does not mark the document pending again', async () => {
  const storage = sharedLocalStorage();
  const documentPath = await createPage('# Notes\n');
  leaveStaleAgentFlash(documentPath);
  const a = await openTab('A', storage);
  const b = await openTab('B', storage);
  const editing = await openSynced(a, documentPath);
  const sibling = await openSynced(b, documentPath);
  mount(a, documentPath);
  mount(b, documentPath);

  a.session.detach(editing.provider);
  editing.provider.document.getText('source').insert(0, 'edit from tab A\n');
  await answered(
    agentWriteMdRequest(server, {
      documentPath,
      markdown: 'agent paragraph\n',
      agentId: 'current-agent',
      position: 'append',
    }),
  );
  await expect
    .poll(() => sibling.provider.document.getText('source').toString(), { timeout: 10_000 })
    .toContain('agent paragraph');
  await a.prepareForNavigation();
  closeTab(a);

  await expect
    .poll(
      () =>
        serverText(documentPath).includes('edit from tab A') &&
        serverText(documentPath).includes('agent paragraph') &&
        !serverDoc(documentPath).getMap('agent-flash').has('earlier-agent'),
      { timeout: 10_000 },
    )
    .toBe(true);
  await expect.poll(() => b.hasAnyUnsyncedWork(), { timeout: 10_000 }).toBe(false);
  await settle();

  expect(
    revisionsIntroduced(storage.writes, documentPath).filter(({ tab }) => tab === 'B'),
  ).toEqual([]);
  expect(b.hasAnyUnsyncedWork()).toBe(false);
  expect(sibling.provider.document.getText('source').toString()).toBe(serverText(documentPath));
});

test.each(['mounted', 'pooled', 'not open'] as const)(
  'a sibling tab with the document %s leaves live typing to the tab that types it',
  async (siblingHolds) => {
    const storage = sharedLocalStorage();
    const documentPath = await createPage('# Notes\n');
    const a = await openTab('A', storage);
    const b = await openTab('B', storage);
    const editing = await openSynced(a, documentPath);
    mount(a, documentPath);
    if (siblingHolds !== 'not open') await openSynced(b, documentPath);
    if (siblingHolds === 'mounted') mount(b, documentPath);
    else b.setActivityPaths(new Set());
    await settle(500);
    syncFrames.length = 0;

    for (let keystroke = 0; keystroke < 20; keystroke += 1) {
      editing.provider.document.getText('source').insert(0, 'x');
      await settle(50);
    }

    await expect
      .poll(() => serverText(documentPath), { timeout: 10_000 })
      .toContain('x'.repeat(20));
    await expect
      .poll(() => a.hasAnyUnsyncedWork() || b.hasAnyUnsyncedWork(), { timeout: 10_000 })
      .toBe(false);
    await settle();
    expect(sentBy('A', documentPath)).toBeGreaterThanOrEqual(20);
    expect(sentBy('B', documentPath)).toBe(0);
    expect(storage.writes.filter(({ tab }) => tab === 'B')).toEqual([]);
    expect(b.entries.has(documentPath)).toBe(siblingHolds !== 'not open');
  },
);

test('a sibling tab leaves an unsynced edit to the live tab that made it, and drains it once that tab closes', async () => {
  const storage = sharedLocalStorage();
  const documentPath = await createPage('# Notes\n');
  const a = await openTab('A', storage);
  const b = await openTab('B', storage);
  const editing = await openSynced(a, documentPath);
  mount(a, documentPath);

  a.session.detach(editing.provider);
  editing.provider.document.getText('source').insert(0, 'typed while disconnected\n');
  await settle(PENDING_LEASE_MS * 1.5);

  expect(serverText(documentPath)).not.toContain('typed while disconnected');
  expect(sentBy('B', documentPath)).toBe(0);
  expect(b.hasAnyUnsyncedWork()).toBe(true);

  await a.prepareForNavigation();
  closeTab(a);

  await expect
    .poll(() => serverText(documentPath), { timeout: 5_000 })
    .toContain('typed while disconnected');
  await expect.poll(() => b.hasAnyUnsyncedWork(), { timeout: 10_000 }).toBe(false);
  expect(
    revisionsIntroduced(storage.writes, documentPath).filter(({ tab }) => tab === 'B'),
  ).toEqual([]);
});

async function sendClosedTabEditWhileRefused(refuseWrites: boolean) {
  const deadline = Date.now() + SCENARIO_BUDGET_MS;
  const storage = sharedLocalStorage();
  const documentPath = await createPage('# Notes\n');
  const a = await openTab('A', storage);
  const b = await openTab('B', storage);
  const editing = await openSynced(a, documentPath, deadline);
  mount(a, documentPath);
  a.session.detach(editing.provider);
  editing.provider.document.getText('source').insert(0, 'typed while disconnected\n');
  expect(b.documentPathsUncommitted()).toEqual([documentPath]);
  onSyncFrame = (frame) => {
    if (frame.tab !== 'B' || frame.documentPath !== documentPath) return;
    storage.refuseReads();
    if (refuseWrites) storage.refuseWrites();
  };

  await a.prepareForNavigation();
  closeTab(a);

  await expect
    .poll(() => serverText(documentPath), within(deadline))
    .toContain('typed while disconnected');
  await expect.poll(() => b.hasAnyUnsyncedWork(), within(deadline)).toBe(false);
  expect(storage.refusedReadsBy('B')).toBeGreaterThan(0);
  expect(b.documentPathsUncommitted()).toEqual([]);
  expect(storage.revisionOf(documentPath)).toBeDefined();
  onSyncFrame = undefined;
  return { deadline, storage, documentPath, b };
}

test('a tab that sends a closed tab’s edit while the browser refuses to read the record leaves nothing waiting, and clears that record once it can, when the record can be written', async () => {
  const { deadline, storage, documentPath } = await sendClosedTabEditWhileRefused(false);

  storage.allowReads();

  await expect.poll(() => storage.revisionOf(documentPath), within(deadline)).toBeUndefined();
});

test('a tab that sends a closed tab’s edit while the browser refuses the record keeps nothing waiting while the browser still refuses to write it, and clears it once writes work, though no storage event comes', async () => {
  const { deadline, storage, documentPath, b } = await sendClosedTabEditWhileRefused(true);
  const refusedWritesBefore = storage.refusedWritesBy('B');

  storage.allowReads();
  await expect
    .poll(() => storage.refusedWritesBy('B'), within(deadline))
    .toBeGreaterThan(refusedWritesBefore);
  expect(storage.revisionOf(documentPath)).toBeDefined();
  expect(b.documentPathsUncommitted()).toEqual([]);
  expect(b.hasAnyUnsyncedWork()).toBe(false);
  storage.allowWrites();

  await expect.poll(() => storage.revisionOf(documentPath), within(deadline)).toBeUndefined();
});

test('a tab that reloads after it sent a closed tab’s edit while the browser refused the record clears that record once it can, without taking the edit over again', async () => {
  const { deadline, storage, documentPath, b } = await sendClosedTabEditWhileRefused(true);
  const sentBeforeReload = sentBy('B', documentPath);
  closeTab(b);
  const reloaded = await openTab('B', storage);

  storage.allowReads();
  storage.allowWrites();

  expect(reloaded.documentPathsUncommitted()).toEqual([]);
  await expect.poll(() => storage.revisionOf(documentPath), within(deadline)).toBeUndefined();
  expect(reloaded.hasAnyUnsyncedWork()).toBe(false);
  expect(sentBy('B', documentPath)).toBe(sentBeforeReload);
});

test('two edits this tab sends while the browser refuses the record leave no mark of either behind once the record works again, though a lease renewal was refused before the first save', async () => {
  const deadline = Date.now() + SCENARIO_BUDGET_MS;
  const storage = sharedLocalStorage();
  const documentPath = await createPage('# Notes\n');
  const a = await openTab('A', storage);
  const editing = await openSynced(a, documentPath, deadline);
  mount(a, documentPath);
  const typeInA = (text: string) => editing.provider.document.getText('source').insert(0, text);
  a.session.detach(editing.provider);
  typeInA('first edit\n');
  const firstMark = storage.revisionOf(documentPath);
  expect(firstMark).toBeDefined();
  storage.refuseWrites();
  await expect.poll(() => storage.refusedWritesBy('A'), within(deadline)).toBeGreaterThan(0);
  storage.refuseReads();
  a.session.attach(editing.provider);
  await expect.poll(() => serverText(documentPath), within(deadline)).toContain('first edit');
  await expect.poll(() => a.hasAnyUnsyncedWork(), within(deadline)).toBe(false);
  typeInA('second edit\n');
  await expect.poll(() => serverText(documentPath), within(deadline)).toContain('second edit');
  await expect.poll(() => a.hasAnyUnsyncedWork(), within(deadline)).toBe(false);
  expect(storage.revisionOf(documentPath)).toBe(firstMark);

  storage.allowReads();
  storage.allowWrites();

  expect(a.documentPathsUncommitted()).toEqual([]);
  await expect.poll(() => storage.revisionOf(documentPath), within(deadline)).toBeUndefined();
});

async function takeOverOnlyInDeviceStorage(deadline: number, shown: boolean) {
  const storage = sharedLocalStorage();
  const documentPath = await createPage('# Notes\n');
  const a = await openTab('A', storage);
  const b = await openTab('B', storage);
  const c = await openTab('C', storage);
  const editing = await openSynced(a, documentPath, deadline);
  const sibling = await openSynced(b, documentPath, deadline);
  mount(a, documentPath);
  if (shown) mount(b, documentPath);
  else b.setActivityPaths(new Set());
  const clearing = await openSynced(c, documentPath, deadline);
  await clearing.persistence?.clearData();
  closeTab(c);
  const persistence = sibling.persistence;
  if (persistence === null) throw new Error('expected a device copy of the page in tab B');
  const flush = persistence.flushFullState.bind(persistence);
  const flushes: string[] = [];
  vi.spyOn(persistence, 'flushFullState').mockImplementation(async () => {
    const flushed = await flush();
    flushes.push(flushed);
    return flushed;
  });
  a.session.detach(editing.provider);
  editing.provider.document.getText('source').insert(0, 'typed in A while disconnected\n');

  await a.prepareForNavigation();
  closeTab(a);
  await expect.poll(() => flushes, within(deadline)).toContain('stored-only');
  return { storage, documentPath, b, sibling };
}

test('a tab whose takeover can only merge a closed tab’s edit in device storage keeps a page that it shows waiting, and a fresh copy of the page sends that edit after a reload', async () => {
  const deadline = Date.now() + SCENARIO_BUDGET_MS;
  const { storage, documentPath, b, sibling } = await takeOverOnlyInDeviceStorage(deadline, true);
  await expect.poll(() => b.isTakingOver(documentPath), within(deadline)).toBe(false);
  await expect
    .poll(
      () => sibling.provider.isSynced && sibling.provider.unsyncedChanges === 0,
      within(deadline),
    )
    .toBe(true);
  await settle();

  expect(serverText(documentPath)).not.toContain('typed in A while disconnected');
  expect(b.hasAnyUnsyncedWork()).toBe(true);
  expect(storage.revisionOf(documentPath)).toBeDefined();

  closeTab(b);
  const reloaded = await openTab('B', storage);
  await expect
    .poll(() => serverText(documentPath), within(deadline))
    .toContain('typed in A while disconnected');
  await expect.poll(() => reloaded.hasAnyUnsyncedWork(), within(deadline)).toBe(false);
});

test('a tab whose takeover can only merge a closed tab’s edit in device storage closes a page that it does not show, and a fresh copy of the page sends that edit with no reload', async () => {
  const deadline = Date.now() + SCENARIO_BUDGET_MS;
  const { documentPath, b } = await takeOverOnlyInDeviceStorage(deadline, false);

  await expect
    .poll(() => serverText(documentPath), within(deadline))
    .toContain('typed in A while disconnected');
  await expect.poll(() => b.hasAnyUnsyncedWork(), within(deadline)).toBe(false);
});

test('a tab that takes over a closed tab’s edit while a third tab writes its own record keeps checking that record, though no storage event comes', async () => {
  const deadline = Date.now() + SCENARIO_BUDGET_MS;
  const storage = sharedLocalStorage();
  const documentPath = await createPage('# Notes\n');
  const a = await openTab('A', storage);
  const b = await openTab('B', storage);
  const editing = await openSynced(a, documentPath, deadline);
  mount(a, documentPath);
  a.session.detach(editing.provider);
  editing.provider.document.getText('source').insert(0, 'typed while disconnected\n');
  expect(b.documentPathsUncommitted()).toEqual([documentPath]);
  onSyncFrame = (frame) => {
    if (frame.tab !== 'B' || frame.documentPath !== documentPath) return;
    onSyncFrame = undefined;
    storage.recordFromAnotherTab(documentPath, `${Date.now()}.tab-c`);
  };
  let reportedClean = false;
  b.addUnsyncedWorkListener(() => {
    if (!b.hasAnyUnsyncedWork()) reportedClean = true;
  });

  await a.prepareForNavigation();
  closeTab(a);
  await expect
    .poll(() => serverText(documentPath), within(deadline))
    .toContain('typed while disconnected');
  await expect.poll(() => b.entries.has(documentPath), within(deadline)).toBe(false);
  expect(b.hasAnyUnsyncedWork()).toBe(true);

  storage.refuseReads();
  const refusedBefore = storage.refusedReadsBy('B');
  await expect
    .poll(() => storage.refusedReadsBy('B'), within(deadline))
    .toBeGreaterThanOrEqual(refusedBefore + 2);
  expect(reportedClean).toBe(false);
  storage.dropWithoutEvent(documentPath);
  storage.allowReads();

  await expect.poll(() => reportedClean, within(deadline)).toBe(true);
});

async function loadClosedTabEditWithFramesHeld(deadline: number) {
  const storage = sharedLocalStorage();
  const documentPath = await createPage('# Notes\n');
  const a = await openTab('A', storage);
  const b = await openTab('B', storage);
  const editing = await openSynced(a, documentPath, deadline);
  const sibling = await openSynced(b, documentPath, deadline);
  mount(a, documentPath);
  mount(b, documentPath);
  a.session.detach(editing.provider);
  editing.provider.document.getText('source').insert(0, 'typed in A while disconnected\n');
  expect(b.documentPathsUncommitted()).toEqual([documentPath]);
  heldFramesOf = { tab: 'B', documentPath };

  await a.prepareForNavigation();
  closeTab(a);
  await expect
    .poll(() => sibling.provider.document.getText('source').toString(), within(deadline))
    .toContain('typed in A while disconnected');
  expect(serverText(documentPath)).not.toContain('typed in A while disconnected');
  return { storage, documentPath, b, sibling };
}

test(
  'a tab that loads a closed tab’s edit leaves nothing waiting once the server confirms it after the takeover time limit, with no second takeover while the browser refuses to read the record',
  async () => {
    const deadline = Date.now() + SCENARIO_BUDGET_MS + DRAIN_TIMEOUT_MS;
    const { storage, documentPath, b } = await loadClosedTabEditWithFramesHeld(deadline);
    storage.refuseReads();
    await settle(DRAIN_TIMEOUT_MS + 2_000);
    expect(b.isTakingOver(documentPath)).toBe(false);
    releaseHeldFrames();

    await expect
      .poll(() => serverText(documentPath), within(deadline))
      .toContain('typed in A while disconnected');
    await expect.poll(() => b.hasAnyUnsyncedWork(), within(deadline)).toBe(false);
    expect(storage.refusedReadsBy('B')).toBeGreaterThan(0);
  },
  SCENARIO_BUDGET_MS + DRAIN_TIMEOUT_MS + 5_000,
);

test(
  'a tab whose takeover hits its time limit while it still loads a closed tab’s edit leaves nothing waiting once the server confirms that edit, while the browser refuses to read the record',
  async () => {
    const deadline = Date.now() + SCENARIO_BUDGET_MS + DRAIN_TIMEOUT_MS;
    const storage = sharedLocalStorage();
    const documentPath = await createPage('# Notes\n');
    const a = await openTab('A', storage);
    const b = await openTab('B', storage);
    const editing = await openSynced(a, documentPath, deadline);
    const sibling = await openSynced(b, documentPath, deadline);
    mount(a, documentPath);
    mount(b, documentPath);
    const persistence = sibling.persistence;
    if (persistence === null) throw new Error('expected a device copy of the page in tab B');
    const flush = persistence.flushFullState.bind(persistence);
    const loadAllowed = Promise.withResolvers<void>();
    let loadsStarted = 0;
    vi.spyOn(persistence, 'flushFullState').mockImplementation(async () => {
      loadsStarted += 1;
      await loadAllowed.promise;
      return flush();
    });
    a.session.detach(editing.provider);
    editing.provider.document.getText('source').insert(0, 'typed in A while disconnected\n');
    expect(b.documentPathsUncommitted()).toEqual([documentPath]);
    heldFramesOf = { tab: 'B', documentPath };

    await a.prepareForNavigation();
    closeTab(a);
    await expect.poll(() => loadsStarted, within(deadline)).toBeGreaterThan(0);
    storage.refuseReads();
    await settle(DRAIN_TIMEOUT_MS + 2_000);
    expect(b.isTakingOver(documentPath)).toBe(false);
    loadAllowed.resolve();
    await expect
      .poll(() => sibling.provider.document.getText('source').toString(), within(deadline))
      .toContain('typed in A while disconnected');
    expect(b.hasAnyUnsyncedWork()).toBe(true);
    releaseHeldFrames();

    await expect
      .poll(() => serverText(documentPath), within(deadline))
      .toContain('typed in A while disconnected');
    await expect.poll(() => b.hasAnyUnsyncedWork(), within(deadline)).toBe(false);
  },
  SCENARIO_BUDGET_MS + DRAIN_TIMEOUT_MS + 5_000,
);

test.each([
  { when: 'within the takeover time limit', outlast: false },
  { when: 'after the takeover time limit', outlast: true },
])(
  'a tab that loads a closed tab’s edit and gets an edit of its own before the server confirms it leaves nothing waiting once the server confirms both $when, while the browser refuses to read the record',
  async ({ outlast }) => {
    const deadline = Date.now() + SCENARIO_BUDGET_MS + (outlast ? DRAIN_TIMEOUT_MS : 0);
    const { storage, documentPath, b, sibling } = await loadClosedTabEditWithFramesHeld(deadline);
    sibling.provider.document.getText('source').insert(0, 'typed in B during the takeover\n');
    storage.refuseReads();
    if (outlast) await settle(DRAIN_TIMEOUT_MS + 1_000);
    expect(b.isTakingOver(documentPath)).toBe(!outlast);
    releaseHeldFrames();

    await expect
      .poll(
        () =>
          serverText(documentPath).includes('typed in A while disconnected') &&
          serverText(documentPath).includes('typed in B during the takeover'),
        within(deadline),
      )
      .toBe(true);
    await expect.poll(() => b.hasAnyUnsyncedWork(), within(deadline)).toBe(false);
    expect(storage.refusedReadsBy('B')).toBeGreaterThan(0);
  },
  SCENARIO_BUDGET_MS + DRAIN_TIMEOUT_MS + 5_000,
);

test.each([
  { other: 'still waits', saved: false, refuseFirst: false, waits: true },
  { other: 'saved before this edit', saved: true, refuseFirst: false, waits: false },
  {
    other: 'saved before this edit, which this tab could not read',
    saved: true,
    refuseFirst: true,
    waits: true,
  },
])(
  'an edit this tab sends while the browser refuses to read the record keeps the page waiting only while another tab’s edit that this tab saw live before its first edit can wait: other tab $other',
  async ({ saved, refuseFirst, waits }) => {
    const deadline = Date.now() + SCENARIO_BUDGET_MS;
    const storage = sharedLocalStorage();
    const documentPath = await createPage('# Notes\n');
    const a = await openTab('A', storage);
    const editing = await openSynced(a, documentPath, deadline);
    mount(a, documentPath);
    const typeInA = (text: string) => editing.provider.document.getText('source').insert(0, text);
    typeInA('saved in A\n');
    await expect.poll(() => a.hasAnyUnsyncedWork(), within(deadline)).toBe(false);

    storage.recordFromAnotherTab(documentPath, `${Date.now()}.tab-b`);
    await expect.poll(() => a.documentPathsUncommitted(), within(deadline)).toEqual([documentPath]);
    const checksAfterListing = storage.checksBy('A');
    await expect
      .poll(() => storage.checksBy('A'), within(deadline))
      .toBeGreaterThan(checksAfterListing);
    if (saved) storage.dropWithoutEvent(documentPath);
    if (refuseFirst) storage.refuseReads();
    typeInA('typed in A after it saw tab B\n');
    storage.refuseReads();

    await expect
      .poll(() => serverText(documentPath), within(deadline))
      .toContain('after it saw tab B');
    await expect
      .poll(() => a.unsavedWorkReport(), within(deadline))
      .toEqual(
        waits
          ? { sources: ['unreadable-record'], documentPaths: [documentPath] }
          : { sources: [], documentPaths: [] },
      );
    expect(a.hasAnyUnsyncedWork()).toBe(waits);
  },
);

test('an edit that the server acknowledges while the browser refuses to read the record leaves nothing waiting', async () => {
  const deadline = Date.now() + SCENARIO_BUDGET_MS;
  const storage = sharedLocalStorage();
  const documentPath = await createPage('# Notes\n');
  const pool = await openTab('A', storage);
  const editing = await openSynced(pool, documentPath, deadline);
  mount(pool, documentPath);
  editing.provider.document.getText('source').insert(0, 'typed before the refusal\n');
  expect(pool.documentPathsUncommitted()).toEqual([documentPath]);

  storage.refuseReads();

  await expect.poll(() => serverText(documentPath), within(deadline)).toContain('typed before');
  await expect.poll(() => pool.hasAnyUnsyncedWork(), within(deadline)).toBe(false);
  expect(pool.documentPathsUncommitted()).toEqual([]);
});

test.each([
  { when: 'after it read that record', readFirst: true },
  { when: 'before it read that record', readFirst: false },
])(
  'an edit this tab sends while the browser refuses to read the record leaves another tab’s unsent edit to the same page waiting, though this tab wrote over its record $when',
  async ({ readFirst }) => {
    const deadline = Date.now() + SCENARIO_BUDGET_MS;
    const storage = sharedLocalStorage();
    const documentPath = await createPage('# Notes\n');
    const a = await openTab('A', storage);
    const editing = await openSynced(a, documentPath, deadline);
    mount(a, documentPath);
    a.session.detach(editing.provider);
    const typeInA = (text: string) => editing.provider.document.getText('source').insert(0, text);
    typeInA('typed in A\n');
    expect(a.documentPathsUncommitted()).toEqual([documentPath]);

    storage.recordFromAnotherTab(documentPath, `${Date.now()}.tab-b`);
    if (readFirst) {
      const checksBeforeB = storage.checksBy('A');
      await expect
        .poll(() => storage.checksBy('A'), within(deadline))
        .toBeGreaterThan(checksBeforeB);
    }
    typeInA('typed in A again\n');
    const checksAfterOverwrite = storage.checksBy('A');
    await expect
      .poll(() => storage.checksBy('A'), within(deadline))
      .toBeGreaterThan(checksAfterOverwrite);

    storage.refuseReads();
    a.session.attach(editing.provider);

    await expect
      .poll(() => serverText(documentPath), within(deadline))
      .toContain('typed in A again');
    await expect
      .poll(() => a.unsavedWorkReport(), within(deadline))
      .toEqual({ sources: ['unreadable-record'], documentPaths: [documentPath] });
    expect(a.documentPathsUncommitted()).toEqual([documentPath]);
    expect(a.hasAnyUnsyncedWork()).toBe(true);
  },
);

test('another tab’s unsaved page still holds the status and the reload here while the browser refuses to read the record', async () => {
  const deadline = Date.now() + SCENARIO_BUDGET_MS;
  const storage = sharedLocalStorage();
  const documentPath = await createPage('# Notes\n');
  const a = await openTab('A', storage);
  const b = await openTab('B', storage);
  const editing = await openSynced(a, documentPath, deadline);
  mount(a, documentPath);
  a.session.detach(editing.provider);
  editing.provider.document.getText('source').insert(0, 'typed while disconnected\n');
  expect(b.documentPathsUncommitted()).toEqual([documentPath]);

  storage.refuseReads();
  await expect.poll(() => storage.refusedReadsBy('B'), within(deadline)).toBeGreaterThanOrEqual(2);

  expect(b.documentPathsUncommitted()).toEqual([documentPath]);
  expect(b.documentPathsOnlyUnreadable()).toEqual([documentPath]);
  expect(b.unsavedWorkReport()).toEqual({
    sources: ['unreadable-record'],
    documentPaths: [documentPath],
  });
  expect(b.hasAnyUnsyncedWork()).toBe(true);
  expect(sentBy('B', documentPath)).toBe(0);
});

test('another tab’s unsaved page that this tab also waits to sync is not reported as only unreadable while the browser refuses to read the record', async () => {
  const deadline = Date.now() + SCENARIO_BUDGET_MS;
  const storage = sharedLocalStorage();
  const documentPath = await createPage('# Notes\n');
  const a = await openTab('A', storage);
  const editing = await openSynced(a, documentPath, deadline);
  mount(a, documentPath);
  editing.provider.document.getText('source').insert(0, 'saved in A\n');
  await expect.poll(() => a.hasAnyUnsyncedWork(), within(deadline)).toBe(false);
  storage.recordFromAnotherTab(documentPath, `${Date.now()}.tab-b`);
  await expect.poll(() => a.documentPathsUncommitted(), within(deadline)).toEqual([documentPath]);
  storage.refuseReads();
  await expect.poll(() => storage.refusedReadsBy('A'), within(deadline)).toBeGreaterThanOrEqual(2);
  expect(a.documentPathsOnlyUnreadable()).toEqual([documentPath]);

  unansweredPaths.add(documentPath);
  editing.provider.forceSync();

  expect(a.unsavedWorkReport()).toEqual({
    sources: ['unacknowledged', 'unreadable-record'],
    documentPaths: [documentPath],
  });
  expect(a.documentPathsUncommitted()).toEqual([documentPath]);
  expect(a.documentPathsOnlyUnreadable()).toEqual([]);
});

test('only edits made here count as waiting to sync, not a resync request the server has yet to answer', async () => {
  const storage = sharedLocalStorage();
  const untouchedName = await createPage('# Untouched\n');
  const editedName = await createPage('# Edited\n');
  const pool = await openTab('A', storage);
  const untouched = await openSynced(pool, untouchedName);
  const edited = await openSynced(pool, editedName);

  pool.session.detach(untouched.provider);
  pool.session.detach(edited.provider);
  untouched.provider.forceSync();
  edited.provider.document.getText('source').insert(0, 'typed while disconnected\n');

  expect(untouched.provider.unsyncedChanges).toBeGreaterThan(0);
  expect(pool.documentPathsWithPendingEdits()).toEqual([editedName]);
});
