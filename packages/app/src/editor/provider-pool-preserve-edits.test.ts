import { randomUUID } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  type HocuspocusProvider,
  MessageType,
  type onOutgoingMessageParameters,
} from '@hocuspocus/provider';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import { createDecoder, readVarString, readVarUint } from 'lib0/decoding';
import {
  createEncoder,
  toUint8Array,
  writeVarInt,
  writeVarString,
  writeVarUint,
  writeVarUint8Array,
} from 'lib0/encoding';
import { afterEach, describe, expect, type MockInstance, onTestFinished, test, vi } from 'vitest';
import { IndexeddbPersistence } from 'y-indexeddb';
import { messageYjsSyncStep1, messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import type { ShellRouter } from '../cloud-web/router';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import { fakeCollabSockets } from '../lib/fake-collab-socket.test-helper';
import {
  clientPersistenceDbName,
  createClientPersistence,
  type FullStateFlush,
  UNKNOWN_BRANCH_SENTINEL,
} from './client-persistence';
import {
  type ClientRemovalReconciliationPorts,
  createClientRemovalReconciler,
} from './client-removal-reconciliation';
import { ProviderPool } from './provider-pool.test-helper';
import * as recoveredEdits from './recovered-edits';
import {
  isServerSnapshot,
  RecoveryPreservationError,
  readRecoveredEdits,
  readStoredDocument,
} from './recovered-edits';
import { showRecoveredEdit, showRecoveryFailure } from './recovered-edits-notice';
import { captureRestartEdits } from './recovered-edits-preservation';
import {
  currentRecoveryFailure,
  editsBeingKeptSettled,
  noteEditsBeingKept,
  reportRecoveryFailure,
} from './recovery-failure';
import * as replayOutbox from './replay-outbox';
import { readReplayOutboxEntry, writeReplayOutboxEntry } from './replay-outbox';
import { readServerStateVector, readServerSyncUpdate } from './server-sync-update';
import { cloudBrainScope, localBrainScope, TEST_LOCAL_BRAIN_ID } from './stored-names.test-helper';

vi.mock('./recovered-edits-notice', () => ({
  showRecoveredEdit: vi.fn(),
  showRecoveryFailure: vi.fn(),
}));

vi.mock('./document-save-notices', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./document-save-notices')>()),
  showDocumentSaveNotice: vi.fn(),
  dismissDocumentSaveNotice: vi.fn(),
}));

const pools: ProviderPool[] = [];
const cacheLoaders: IndexeddbPersistence[] = [];
const otherTabs: IDBDatabase[] = [];
const pendingRenames: Promise<unknown>[] = [];
const wireSessions = new WeakMap<
  HocuspocusProvider['configuration']['websocketProvider'],
  ReturnType<typeof fakeCollabSockets>
>();
const scope = {
  namespace: '/projects/offline-test',
  accountId: 'account-a',
  storageScope: cloudBrainScope('account-a'),
};
const localScope = { namespace: scope.namespace, storageScope: localBrainScope() };
function receiveServerUpdate(
  provider: HocuspocusProvider,
  name: string,
  update: Uint8Array,
  kind:
    | typeof messageYjsSyncStep1
    | typeof messageYjsSyncStep2
    | typeof messageYjsUpdate = messageYjsSyncStep2,
) {
  const encoder = createEncoder();
  const transport = wireSessions.get(provider.configuration.websocketProvider);
  writeVarString(encoder, transport === undefined ? name : provider.effectiveName);
  writeVarUint(encoder, MessageType.Sync);
  writeVarUint(encoder, kind);
  writeVarUint8Array(encoder, update);
  const data = toUint8Array(encoder).buffer;
  if (transport === undefined) provider.onMessage(new MessageEvent('message', { data }));
  else transport.latest().receive(data);
}
function receiveAcknowledgement(provider: HocuspocusProvider, name: string, applied = true) {
  const encoder = createEncoder();
  const transport = wireSessions.get(provider.configuration.websocketProvider);
  writeVarString(encoder, transport === undefined ? name : provider.effectiveName);
  writeVarUint(encoder, MessageType.SyncStatus);
  writeVarInt(encoder, applied ? 1 : 0);
  const data = toUint8Array(encoder).buffer;
  if (transport === undefined) provider.onMessage(new MessageEvent('message', { data }));
  else transport.latest().receive(data);
}
function receiveServerAuthentication(provider: HocuspocusProvider): void {
  const packet = createEncoder();
  writeVarString(packet, provider.effectiveName);
  writeVarUint(packet, MessageType.Auth);
  writeVarUint(packet, 2);
  writeVarString(packet, 'read-write');
  const wire = wireSessions.get(provider.configuration.websocketProvider);
  if (wire === undefined) throw new Error('Missing controlled transport');
  wire.latest().receive(toUint8Array(packet).buffer);
}

function makePool(
  instance: string | null = 'server-one',
  accountId: string | null = scope.accountId,
  persistenceFactory?: typeof createClientPersistence,
  wire = false,
) {
  const transport = wire ? fakeCollabSockets() : null;
  const session =
    transport === null
      ? undefined
      : new CollaborationSession('ws://localhost:1/collab', new CollaborationLifecycle(), {
          websocket: { WebSocketPolyfill: transport.Socket },
        });
  if (session !== undefined && transport !== null) wireSessions.set(session.websocket, transport);
  const pool = new ProviderPool(3, 'ws://localhost:1/collab', {
    storageNamespace: scope.namespace,
    accountId: accountId ?? undefined,
    persistenceFactory,
    session,
  });
  if (session !== undefined) {
    const dispose = pool.dispose.bind(pool);
    pool.dispose = () => {
      dispose();
      session.dispose();
    };
  }
  pools.push(pool);
  pool.setExpectedServerInstanceId(instance);
  return pool;
}
function open(pool: ProviderPool, name: string, text = 'baseline', epoch = 'old-epoch') {
  const entry = pool.open(name);
  if (entry?.kind !== 'active') throw new Error('Expected active entry');
  entry.observerCleanup = () => {};
  entry.provider.document.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, epoch);
  entry.provider.document.getText('source').insert(0, text);
  entry.provider.unsyncedChanges = 0;
  entry.provider.emit('synced', { state: true });
  return entry;
}
async function openFromServer(pool: ProviderPool, name: string, text: string, epoch: string) {
  const entry = pool.open(name);
  if (entry?.kind !== 'active') throw new Error('Expected active entry');
  entry.observerCleanup = () => {};
  const server = new Y.Doc();
  server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, epoch);
  server.getText('source').insert(0, text);
  receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
  await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
  await entry.persistence?.whenSynced;
  await entry.persistence?.flushFullState();
  expect(entry.hasSynced).toBe(true);
  const stored = await readStoredDocument({
    ...scope,
    branch: UNKNOWN_BRANCH_SENTINEL,
    serverInstanceId: 'server-one',
    documentPath: name,
  });
  try {
    expect(stored !== null && (await isServerSnapshot(stored.document, stored))).toBe(true);
  } finally {
    stored?.document.destroy();
  }
  return { entry, server };
}
async function hydrateCachedUpdate(doc: Y.Doc, update: Uint8Array): Promise<void> {
  const staging = new Y.Doc();
  const args = {
    ...scope,
    branch: UNKNOWN_BRANCH_SENTINEL,
    serverInstanceId: 'server-one',
    documentPath: randomUUID(),
  };
  const persistence = createClientPersistence({ ...args, doc: staging });
  try {
    await persistence.whenSynced;
    await persistence.storeUpdate(update);
  } finally {
    await persistence.destroy();
    staging.destroy();
  }
  const loader = new IndexeddbPersistence(clientPersistenceDbName(args), doc);
  cacheLoaders.push(loader);
  await loader.whenSynced;
}
async function openWire(provider: HocuspocusProvider): Promise<void> {
  const transport = wireSessions.get(provider.configuration.websocketProvider);
  if (transport === undefined) throw new Error('Missing controlled transport');
  await vi.waitFor(() =>
    expect(
      transport.sockets.length,
      JSON.stringify({
        attached: provider.isAttached,
        shouldConnect: provider.configuration.websocketProvider.shouldConnect,
        status: provider.configuration.websocketProvider.status,
      }),
    ).toBeGreaterThan(0),
  );
  transport.latest().open();
  await vi.waitFor(() => expect(transport.latest().sentKinds()).toContain('0'));
}
async function reconnectWire(provider: HocuspocusProvider): Promise<void> {
  const transport = wireSessions.get(provider.configuration.websocketProvider);
  if (transport === undefined) throw new Error('Missing controlled transport');
  const previous = transport.latest();
  previous.closeFromServer(1006, '');
  void provider.configuration.websocketProvider.connect();
  await vi.waitFor(() => expect(transport.latest()).not.toBe(previous));
  await openWire(provider);
}
async function openCachedDocument(name: string, server: Y.Doc, cached: Y.Doc, wire = false) {
  const snapshot = Y.encodeStateAsUpdate(server);
  const { promise: closed, resolve: finishClose } = Promise.withResolvers<void>();
  const writes: Promise<void>[] = [];
  const pool = makePool(
    'server-one',
    scope.accountId,
    (args) => {
      const persistence = createClientPersistence(args);
      const destroy = persistence.destroy.bind(persistence);
      const store = persistence.storeUpdate.bind(persistence);
      vi.spyOn(persistence, 'storeUpdate').mockImplementation((...params) => {
        const write = store(...params);
        writes.push(write);
        return write;
      });
      vi.spyOn(persistence, 'destroy').mockImplementation(async () => {
        await destroy();
        finishClose();
      });
      return persistence;
    },
    wire,
  );
  const original = pool.open(name);
  if (original?.kind !== 'active') throw new Error('Missing original');
  if (wire) {
    pool.setActive(name);
    await openWire(original.provider);
  }
  receiveServerUpdate(original.provider, name, snapshot);
  await vi.waitFor(() => expect(original.persistence).not.toBeNull());
  await original.persistence?.whenSynced;
  pool.close(name);
  await closed;
  await Promise.all(writes);
  const persistence = createClientPersistence({
    ...scope,
    branch: UNKNOWN_BRANCH_SENTINEL,
    serverInstanceId: 'server-one',
    documentPath: name,
    doc: cached,
    serverSnapshot: snapshot,
  });
  await persistence.whenSynced;
  await persistence.flushFullState();
  await persistence.destroy();
  const entry = pool.open(name);
  if (entry?.kind !== 'active') throw new Error('Expected active entry');
  pool.setActive(name);
  entry.observerCleanup = () => {};
  await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
  await entry.persistence?.whenSynced;
  return { pool, entry };
}

function edits() {
  return readRecoveredEdits(scope);
}
async function expectSaved(text: string) {
  await vi.waitFor(async () =>
    expect((await edits()).map((edit) => edit.markdown)).toContain(text),
  );
  expect(showRecoveredEdit).toHaveBeenCalledWith(
    scope,
    expect.objectContaining({ markdown: text }),
  );
}
function reconciler(pool: ProviderPool) {
  const noop = () => {};
  const ports: ClientRemovalReconciliationPorts = {
    captureRenameSnapshots: noop,
    beginAuthRenameFocus: () => null,
    cancelRenameFocus: noop,
    getActivePoolPath: () => pool.getActivePath(),
    hasPooledDocument: (name) => pool.has(name),
    closeAndClear: (name, reason) => pool.closeAndClearPersistence(name, false, reason),
    renameAndClear: (from, to) => pool.renameAndClearPersistence(from, to),
    renamePendingDraft: (from, to, retarget) => pool.renamePendingDraft(from, to, retarget),
    discardPendingDraft: (name) => pool.discardPendingDraft(name),
    openAndActivate: (name) => {
      pool.open(name);
      pool.setActive(name);
    },
    remapTabs: noop,
    closeTabs: noop,
    currentTabMountKey: () => undefined,
    removeDocumentTab: noop,
    isSkillRelocating: () => false,
    remapActiveTargetForRename: () => false,
    clearActiveTargetForRemoval: noop,
    navigateToDocument: noop,
    announceFollowedRename: noop,
    navigateHome: noop,
  };
  return createClientRemovalReconciler(ports);
}
const homeCleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const release of homeCleanup.splice(0).reverse()) await release();
  for (const connection of otherTabs.splice(0)) connection.close();
  for (const rename of pendingRenames.splice(0)) await rename.catch(() => {});
  for (const loader of cacheLoaders.splice(0)) await loader.destroy();
  for (const pool of pools.splice(0)) {
    await pool.prepareForNavigation().catch(() => {});
    for (const documentPath of pool.entries.keys())
      await pool.closeAndClearPersistence(documentPath).catch(() => {});
    pool.dispose();
  }
  vi.restoreAllMocks();
  vi.mocked(showRecoveredEdit).mockClear();
});

describe('destructive cache paths preserve pending edits', () => {
  test('one preservation pass keeps cached visual edits whose root has not been materialized', async () => {
    const pool = makePool();
    const name = randomUUID();
    const entry = pool.prewarm(name, true);
    if (entry?.kind !== 'active') throw new Error('Expected active entry');
    const server = new Y.Doc();
    const cached = new Y.Doc();
    try {
      server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
      server.getText('source').insert(0, 'baseline');
      receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
      await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
      await entry.persistence?.whenSynced;
      Y.applyUpdate(cached, Y.encodeStateAsUpdate(server));
      const paragraph = new Y.XmlElement('paragraph');
      const text = new Y.XmlText();
      paragraph.insert(0, [text]);
      cached.getXmlFragment('default').insert(0, [paragraph]);
      text.insert(0, 'offline visual edit');
      await hydrateCachedUpdate(entry.provider.document, Y.encodeStateAsUpdate(cached));
      entry.provider.forceSync();
      expect(entry.hasSynced).toBe(true);
      expect(entry.provider.document.share.get('default')?.constructor).toBe(Y.AbstractType);
      await pool.preservePendingEdits(name, 'document-deleted');
      await expectSaved('offline visual edit\n');
    } finally {
      server.destroy();
      cached.destroy();
    }
  });

  test('a sparse server frame does not acknowledge a cached insert inside its gap', async () => {
    const pool = makePool();
    const name = randomUUID();
    const entry = pool.open(name);
    if (entry?.kind !== 'active') throw new Error('Expected active entry');
    entry.observerCleanup = () => {};
    const cached = new Y.Doc();
    const updates: Uint8Array[] = [];
    cached.on('update', (update: Uint8Array) => updates.push(update));
    try {
      cached.transact(() => {
        cached.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
        cached.getText('source').insert(0, 'A');
      });
      cached.getText('source').insert(1, 'B');
      cached.getText('source').insert(2, 'C');
      const first = updates[0];
      const last = updates[2];
      if (first === undefined || last === undefined) throw new Error('Expected cached updates');
      const sparse = Y.mergeUpdates([first, last]);
      expect(Y.decodeUpdate(sparse).structs.some((struct) => struct instanceof Y.Skip)).toBe(true);
      receiveServerUpdate(entry.provider, name, sparse);
      await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
      await entry.persistence?.whenSynced;
      await hydrateCachedUpdate(entry.provider.document, Y.encodeStateAsUpdate(cached));
      entry.provider.forceSync();
      expect(entry.hasSynced).toBe(true);
      await pool.closeAndClearPersistence(name, false, 'document-deleted');
      await expectSaved('ABC');
    } finally {
      cached.destroy();
    }
  });

  test('a warm-cache handshake and incremental teammate frame establish server-held content', async () => {
    const pool = makePool('server-one', scope.accountId, undefined, true);
    const name = randomUUID();
    const entry = pool.open(name);
    if (entry?.kind !== 'active') throw new Error('Expected active entry');
    entry.observerCleanup = () => {};
    pool.setActive(name);
    await openWire(entry.provider);
    const server = new Y.Doc();
    try {
      server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
      server.getText('source').insert(0, 'baseline');
      const cached = Y.encodeStateAsUpdate(server);
      const cachedVector = Y.encodeStateVector(server);
      await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
      await entry.persistence?.whenSynced;
      await hydrateCachedUpdate(entry.provider.document, cached);
      server.getText('source').insert(0, 'teammate ');
      receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
      receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server, cachedVector));
      const before = Y.encodeStateVector(server);
      server.getText('source').insert(0, 'another ');
      receiveServerUpdate(
        entry.provider,
        name,
        Y.encodeStateAsUpdate(server, before),
        messageYjsUpdate,
      );
      receiveAcknowledgement(entry.provider, name);
      entry.provider.forceSync();
      await pool.closeAndClearPersistence(name, false, 'document-deleted');
      expect(await edits()).toEqual([]);
      expect(showRecoveredEdit).not.toHaveBeenCalled();
    } finally {
      server.destroy();
    }
  });

  test('an acknowledged later update does not acknowledge a cached insert settled by the handshake', async () => {
    const pool = makePool('server-one', scope.accountId, undefined, true);
    const name = randomUUID();
    const entry = pool.open(name);
    if (entry?.kind !== 'active') throw new Error('Expected active entry');
    entry.observerCleanup = () => {};
    pool.setActive(name);
    await openWire(entry.provider);
    const server = new Y.Doc();
    const cached = new Y.Doc();
    const outgoing: Uint8Array[] = [];
    const captureUpdate = ({ message }: onOutgoingMessageParameters) => {
      const frame = readServerSyncUpdate(toUint8Array(message.encoder));
      if (frame?.kind === 'update') outgoing.push(frame.update);
    };
    try {
      server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
      server.getText('source').insert(0, 'server');
      Y.applyUpdate(cached, Y.encodeStateAsUpdate(server));
      cached.getText('source').insert('server'.length, ' local');
      const pending = Y.encodeStateAsUpdate(cached, Y.encodeStateVector(server));
      await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
      await entry.persistence?.whenSynced;
      receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
      await hydrateCachedUpdate(entry.provider.document, pending);
      expect(entry.provider.document.getText('source').toString()).toBe('');
      receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
      expect(entry.hasSynced).toBe(true);
      expect(entry.provider.document.getText('source').toString()).toBe('server local');
      receiveAcknowledgement(entry.provider, name);
      entry.provider.on('outgoingMessage', captureUpdate);
      entry.provider.document.getText('source').insert(0, 'new ');
      await vi.waitFor(() => expect(outgoing.length).toBeGreaterThan(0));
      for (const update of outgoing) Y.applyUpdate(server, update);
      expect(server.getText('source').toString()).toBe('new server');
      for (const _update of outgoing) receiveAcknowledgement(entry.provider, name);
      entry.provider.forceSync();
      await pool.closeAndClearPersistence(name, false, 'document-deleted');
      await expectSaved('new server local');
    } finally {
      entry.provider.off('outgoingMessage', captureUpdate);
      server.destroy();
      cached.destroy();
    }
  });

  test('a server state vector that omits cached edits cannot suppress their recovery', async () => {
    const pool = makePool();
    const name = randomUUID();
    const entry = pool.open(name);
    if (entry?.kind !== 'active') throw new Error('Expected active entry');
    entry.observerCleanup = () => {};
    const server = new Y.Doc();
    const cached = new Y.Doc();
    try {
      server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
      server.getText('source').insert(0, 'baseline');
      receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
      await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
      await entry.persistence?.whenSynced;
      Y.applyUpdate(cached, Y.encodeStateAsUpdate(server));
      cached.getText('source').insert(0, 'cached ');
      await hydrateCachedUpdate(entry.provider.document, Y.encodeStateAsUpdate(cached));
      receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
      entry.provider.forceSync();
      expect(entry.hasSynced).toBe(true);
      expect(Y.decodeStateVector(Y.encodeStateVector(server)).has(cached.clientID)).toBe(false);
      await pool.closeAndClearPersistence(name, false, 'document-deleted');
      await expectSaved('cached baseline');
    } finally {
      server.destroy();
      cached.destroy();
    }
  });

  test.each([false, true])(
    'a closed page later deleted keeps only real unsent edits, unsent=%s',
    async (unsent) => {
      const { promise: closed, resolve: finishClose } = Promise.withResolvers<void>();
      const storedWrites: Promise<void>[] = [];
      const pool = makePool('server-one', scope.accountId, (args) => {
        const persistence = createClientPersistence(args);
        const destroy = persistence.destroy.bind(persistence);
        const storeUpdate = persistence.storeUpdate.bind(persistence);
        vi.spyOn(persistence, 'storeUpdate').mockImplementation((...args) => {
          const write = storeUpdate(...args);
          storedWrites.push(write);
          return write;
        });
        vi.spyOn(persistence, 'destroy').mockImplementation(async () => {
          await destroy();
          finishClose();
        });
        return persistence;
      });
      const name = randomUUID();
      const entry = pool.open(name);
      if (entry?.kind !== 'active') throw new Error('Expected active entry');
      entry.observerCleanup = () => {};
      const server = new Y.Doc();
      try {
        server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
        server.getMap('lifecycle').set('docId', 'document-before-close');
        server.getText('source').insert(0, 'baseline');
        receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
        await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
        await entry.persistence?.whenSynced;
        await entry.serverSnapshotWrite;
        const before = Y.encodeStateVector(server);
        server.getText('source').insert(0, 'teammate ');
        receiveServerUpdate(
          entry.provider,
          name,
          Y.encodeStateAsUpdate(server, before),
          messageYjsUpdate,
        );
        if (unsent) entry.provider.document.getText('source').insert(0, 'local ');
        entry.provider.forceSync();
        expect(entry.hasSynced).toBe(true);
        pool.close(name);
        await closed;
        await Promise.all(storedWrites);
        const reopened = makePool();
        expect(reopened.localDocumentId(name)).toBe('document-before-close');
        await pool.closeAndClearPersistence(name, false, 'document-deleted');
        if (unsent) await expectSaved('local teammate baseline');
        else {
          expect(await edits()).toEqual([]);
          expect(showRecoveredEdit).not.toHaveBeenCalled();
        }
      } finally {
        server.destroy();
      }
    },
  );

  test('a server-held edit stays recoverable until its disk acknowledgement during a sync check', async () => {
    const pool = makePool('server-one', scope.accountId, undefined, true);
    const name = randomUUID();
    const entry = pool.open(name);
    if (entry?.kind !== 'active') throw new Error('Expected active entry');
    entry.observerCleanup = () => {};
    pool.setActive(name);
    await openWire(entry.provider);
    const server = new Y.Doc();
    try {
      server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
      server.getText('source').insert(0, 'baseline');
      receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
      await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
      await entry.persistence?.whenSynced;
      pool.observeDiskAck(name, Y.encodeStateVector(entry.provider.document));
      entry.provider.document.getText('source').insert(0, 'local ');
      Y.applyUpdate(server, Y.encodeStateAsUpdate(entry.provider.document));
      receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
      receiveAcknowledgement(entry.provider, name);
      entry.provider.forceSync();
      expect(entry.hasSynced).toBe(true);
      await pool.closeAndClearPersistence(name, false, 'document-deleted');
      await expectSaved('local baseline');
    } finally {
      server.destroy();
    }
  });

  test('a server frame that settles a pending cached insert does not acknowledge that insert', async () => {
    const pool = makePool();
    const name = randomUUID();
    const entry = pool.open(name);
    if (entry?.kind !== 'active') throw new Error('Expected active entry');
    entry.observerCleanup = () => {};
    const server = new Y.Doc();
    const cached = new Y.Doc();
    try {
      server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
      server.getText('source').insert(0, 'server');
      Y.applyUpdate(cached, Y.encodeStateAsUpdate(server));
      cached.getText('source').insert('server'.length, ' local');
      const delta = Y.encodeStateAsUpdate(cached, Y.encodeStateVector(server));
      await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
      await entry.persistence?.whenSynced;
      entry.provider.synced = true;
      await hydrateCachedUpdate(entry.provider.document, delta);
      expect(entry.provider.document.getText('source').toString()).toBe('');
      receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
      expect(entry.provider.document.getText('source').toString()).toBe('server local');
      entry.provider.forceSync();
      expect(entry.hasSynced).toBe(true);
      await pool.closeAndClearPersistence(name, false, 'document-deleted');
      await expectSaved('server local');
    } finally {
      server.destroy();
      cached.destroy();
    }
  });

  test.each([
    'none',
    'source-insert',
    'source-delete',
    'visual-insert',
    'visual-delete',
    'cached-insert',
  ] as const)(
    'deletion during a sync check recovers only unconfirmed content (%s)',
    async (change) => {
      const pool = makePool();
      const name = randomUUID();
      const entry = pool.open(name);
      if (entry?.kind !== 'active') throw new Error('Expected active entry');
      entry.observerCleanup = () => {};
      const server = new Y.Doc();
      const cached = new Y.Doc();
      try {
        server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
        server.getText('source').insert(0, 'baseline');
        const paragraph = new Y.XmlElement('paragraph');
        const text = new Y.XmlText();
        paragraph.insert(0, [text]);
        server.getXmlFragment('default').insert(0, [paragraph]);
        text.insert(0, 'baseline');
        receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
        await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
        await entry.persistence?.whenSynced;
        const beforeTeammate = Y.encodeStateVector(server);
        server.getText('source').insert(0, 'teammate ');
        text.insert(0, 'teammate ');
        receiveServerUpdate(
          entry.provider,
          name,
          Y.encodeStateAsUpdate(server, beforeTeammate),
          messageYjsUpdate,
        );
        const doc = entry.provider.document;
        const source = doc.getText('source');
        const visualParagraph = doc.getXmlFragment('default').get(0);
        if (!(visualParagraph instanceof Y.XmlElement)) throw new Error('Expected paragraph');
        const visual = visualParagraph.get(0);
        if (!(visual instanceof Y.XmlText)) throw new Error('Expected visual text');
        if (change === 'source-insert') source.insert(0, 'local ');
        if (change === 'source-delete') source.delete(0, 'teammate '.length);
        if (change === 'visual-insert') visual.insert(0, 'local ');
        if (change === 'visual-delete') visual.delete(0, 'teammate '.length);
        if (change === 'cached-insert') {
          Y.applyUpdate(cached, Y.encodeStateAsUpdate(doc));
          cached.getText('source').insert(0, 'cached ');
          Y.applyUpdate(doc, Y.encodeStateAsUpdate(cached));
          entry.provider.emit('synced', { state: true });
        }
        entry.provider.forceSync();
        expect(entry.provider.unsyncedChanges).toBeGreaterThan(0);
        expect(entry.hasSynced).toBe(true);
        await pool.closeAndClearPersistence(name, false, 'document-deleted');
        const copies = await edits();
        if (change === 'none') {
          expect(copies).toEqual([]);
          expect(showRecoveredEdit).not.toHaveBeenCalled();
        } else {
          expect(copies.some((copy) => copy.reason === 'document-deleted')).toBe(true);
          const expected =
            change === 'source-delete' || change === 'visual-delete'
              ? 'baseline'
              : change === 'cached-insert'
                ? 'cached teammate baseline'
                : 'local teammate baseline';
          expect(copies.map((copy) => copy.markdown)).toContain(
            change.startsWith('visual-') ? `${expected}\n` : expected,
          );
        }
      } finally {
        server.destroy();
        cached.destroy();
      }
    },
  );

  test('an early synced acknowledgement does not hide the later server handshake snapshot', async () => {
    const pool = makePool();
    const name = randomUUID();
    const entry = pool.open(name);
    if (entry?.kind !== 'active') throw new Error('Expected active entry');
    entry.observerCleanup = () => {};
    await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
    entry.provider.synced = true;
    const server = new Y.Doc();
    server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'server-epoch');
    server.getText('source').insert(0, 'server-authored content');
    receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
    entry.provider.unsyncedChanges = 1;
    await entry.persistence?.whenSynced;
    await entry.persistence?.flushFullState();
    await pool.closeAndClearPersistence(name, false, 'document-changed');
    expect(await edits()).toEqual([]);
    server.destroy();
  });
  test('partial server sync cannot certify an unverified cache deletion as clean', async () => {
    const pool = makePool();
    const name = randomUUID();
    const entry = pool.open(name);
    if (entry?.kind !== 'active') throw new Error('Expected active entry');
    entry.observerCleanup = () => {};
    await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
    const server = new Y.Doc();
    server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'same-epoch');
    const partial = Y.encodeStateAsUpdate(server);
    server.getText('source').insert(0, 'server baseline');
    const cached = new Y.Doc();
    Y.applyUpdate(cached, Y.encodeStateAsUpdate(server));
    cached.getText('source').delete(0, 'server '.length);
    receiveServerUpdate(entry.provider, name, partial, messageYjsUpdate);
    await hydrateCachedUpdate(entry.provider.document, Y.encodeStateAsUpdate(cached));
    receiveServerUpdate(
      entry.provider,
      name,
      Y.encodeStateAsUpdate(server, Y.encodeStateVector(entry.provider.document)),
    );
    await entry.persistence?.whenSynced;
    await entry.persistence?.flushFullState();
    await pool.closeAndClearPersistence(name, false, 'document-changed');
    expect(
      (await edits()).map((edit) => ({ markdown: edit.markdown, reason: edit.reason })),
    ).toEqual([{ markdown: 'baseline', reason: 'document-changed' }]);
    cached.destroy();
    server.destroy();
  });
  test('lineage cleanup waits for a pending server snapshot before classifying cached content', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    let recording = false;
    const pool = new ProviderPool(3, 'ws://localhost:1/collab', {
      storageNamespace: scope.namespace,
      accountId: scope.accountId,
      persistenceFactory: (args) => {
        const persistence = createClientPersistence(args);
        return {
          get whenSynced() {
            return persistence.whenSynced;
          },
          get synced() {
            return persistence.synced;
          },
          destroy: () => persistence.destroy(),
          clearData: () => persistence.clearData(),
          flushFullState: () => persistence.flushFullState(),
          storeUpdate: (update) => persistence.storeUpdate(update),
          async recordServerSnapshot(snapshot) {
            recording = true;
            await gate;
            await persistence.recordServerSnapshot?.(snapshot);
          },
        };
      },
    });
    pools.push(pool);
    pool.setExpectedServerInstanceId('server-one');
    const name = randomUUID();
    const entry = pool.open(name);
    if (entry?.kind !== 'active') throw new Error('Expected active entry');
    entry.observerCleanup = () => {};
    await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
    const serverDoc = new Y.Doc();
    serverDoc.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'remote-epoch');
    serverDoc.getText('source').insert(0, 'server-authored text');
    receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(serverDoc));
    serverDoc.destroy();
    await vi.waitFor(() => expect(recording).toBe(true));
    entry.provider.unsyncedChanges = 1;
    const clearing = pool.closeAndClearPersistence(name, false, 'document-changed');
    release();
    await clearing;
    expect(await edits()).toEqual([]);
  });
  test.each(['clean', 'insert', 'delete', 'legacy'] as const)(
    'stored recovery classifies %s cache content',
    async (kind) => {
      const name = randomUUID();
      const doc = new Y.Doc();
      doc.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'old-epoch');
      doc.getText('source').insert(0, 'synchronized old version');
      const serverSnapshot = Y.encodeStateAsUpdate(doc);
      if (kind === 'insert') doc.getText('source').insert(0, 'offline ');
      if (kind === 'delete') doc.getText('source').delete(0, 13);
      const expected = doc.getText('source').toString();
      const persistence = createClientPersistence({
        ...scope,
        branch: UNKNOWN_BRANCH_SENTINEL,
        serverInstanceId: 'server-one',
        documentPath: name,
        doc,
        ...(kind === 'legacy' ? {} : { serverSnapshot }),
      });
      await persistence.whenSynced;
      await persistence.flushFullState();
      await persistence.destroy();
      doc.destroy();
      const pool = makePool();
      const entry = open(pool, name, 'remote replacement', 'new-epoch');
      await vi.waitFor(() => expect(pool.peek(name)).not.toBe(entry));
      expect((await edits()).map((edit) => edit.markdown)).toEqual(
        kind === 'clean' ? [] : [expected],
      );
    },
  );
  test.each([true, false])('lineage rejection, unsent=%s', async (unsent) => {
    const pool = makePool(null);
    const name = randomUUID();
    const entry = open(pool, name);
    pool.setActive(name);
    if (unsent) entry.provider.document.getText('source').insert(0, 'offline ');
    entry.provider.emit('authenticationFailed', { reason: 'doc-lineage-mismatch' });
    await vi.waitFor(() => expect(pool.peek(name)).not.toBe(entry));
    if (unsent) {
      await expectSaved('offline baseline');
      expect((await edits())[0]?.reason).toBe('document-changed');
    } else {
      expect(await edits()).toEqual([]);
      expect(showRecoveredEdit).not.toHaveBeenCalled();
    }
  });

  test.each([true, false])('stored epoch mismatch, different text=%s', async (different) => {
    const name = randomUUID();
    const stored = new Y.Doc();
    stored.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'old-epoch');
    stored.getText('source').insert(0, different ? 'offline old version' : 'current version');
    const persistence = createClientPersistence({
      ...scope,
      branch: UNKNOWN_BRANCH_SENTINEL,
      serverInstanceId: 'server-one',
      documentPath: name,
      doc: stored,
    });
    await persistence.whenSynced;
    await persistence.flushFullState();
    await persistence.destroy();
    stored.destroy();
    const pool = makePool();
    const entry = open(pool, name, 'current version', 'new-epoch');
    await vi.waitFor(() => expect(pool.peek(name)).not.toBe(entry));
    if (different) {
      await expectSaved('offline old version');
      expect((await edits())[0]?.reason).toBe('document-changed');
    } else {
      expect(await edits()).toEqual([]);
      expect(showRecoveredEdit).not.toHaveBeenCalled();
    }
    expect(pool.peek(name)?.provider.document.getText('source').toString()).not.toContain(
      'offline old version',
    );
  });

  test.each([true, false])('deferred attach mismatch, unsent=%s', async (unsent) => {
    const pool = makePool(null, null);
    const name = randomUUID();
    const previous = open(pool, name);
    pool.close(name);
    const entry = open(pool, name, 'new baseline', 'new-epoch');
    expect(entry.lineageEpochRecordAtOpen).toBe('old-epoch');
    expect(entry.persistence).toBeNull();
    if (unsent) entry.provider.document.getText('source').insert(0, 'offline ');
    pool.setExpectedServerInstanceId('server-one');
    await vi.waitFor(() => expect(pool.peek(name)).not.toBe(entry));
    expect(previous.kind).toBe('tearing-down');
    if (unsent) {
      await vi.waitFor(async () =>
        expect((await readRecoveredEdits(localScope)).map((edit) => edit.markdown)).toContain(
          'offline new baseline',
        ),
      );
      expect(showRecoveredEdit).toHaveBeenCalledWith(
        localScope,
        expect.objectContaining({ markdown: 'offline new baseline' }),
      );
    } else {
      expect(await readRecoveredEdits(localScope)).toEqual([]);
      expect(showRecoveredEdit).not.toHaveBeenCalled();
    }
  });

  test.each(['auth', 'local'] as const)('%s removal saves only pending text', async (kind) => {
    const pool = makePool();
    const name = randomUUID();
    const cleanName = randomUUID();
    const dirty = open(pool, name);
    const clean = open(pool, cleanName);
    await vi.waitFor(() => expect(dirty.persistence).not.toBeNull());
    await vi.waitFor(() => expect(clean.persistence).not.toBeNull());
    await dirty.persistence?.whenSynced;
    await clean.persistence?.whenSynced;
    dirty.provider.document.getText('source').insert(0, 'offline ');
    const r = reconciler(pool);
    if (kind === 'auth') {
      await r.reconcileAuthRemoval({ documentPath: name });
      await r.reconcileAuthRemoval({ documentPath: cleanName });
    } else
      await r.reconcileLocalRemoval({
        tabIdsToClose: [name, cleanName],
        documentPathsToClear: [name, cleanName],
      });
    await expectSaved('offline baseline');
    expect((await edits()).map((edit) => edit.documentPath)).toEqual([name]);
    expect((await edits())[0]?.reason).toBe(
      kind === 'auth' ? 'document-deleted' : 'merge-unavailable',
    );
  });

  test.each(['auth', 'local'] as const)(
    '%s rename replays same-lineage edits without overwriting concurrent text',
    async (kind) => {
      const pool = makePool();
      const from = randomUUID();
      const to = randomUUID();
      const entry = open(pool, from);
      await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
      await entry.persistence?.whenSynced;
      const remote = new Y.Doc();
      Y.applyUpdate(remote, Y.encodeStateAsUpdate(entry.provider.document));
      remote.getText('source').insert(remote.getText('source').length, ' remote');
      entry.provider.document.getText('source').insert(0, 'offline ');
      const r = reconciler(pool);
      if (kind === 'auth')
        await r.reconcileAuthRename({ fromDocumentPath: from, toDocumentPath: to });
      else await r.reconcileLocalRename({ renamed: [{ fromPath: from, toPath: to }] });
      const renamed = pool.open(to);
      if (renamed?.kind !== 'active') throw new Error('Expected renamed entry');
      renamed.observerCleanup = () => {};
      Y.applyUpdate(renamed.provider.document, Y.encodeStateAsUpdate(remote));
      renamed.provider.emit('synced', { state: true });
      await vi.waitFor(() =>
        expect(renamed.provider.document.getText('source').toString()).toBe(
          'offline baseline remote',
        ),
      );
      await vi.waitFor(() => expect(pool.hasPendingReplay()).toBe(false));
      expect(await edits()).toEqual([]);
      expect(showRecoveredEdit).not.toHaveBeenCalled();
      expect(
        await readReplayOutboxEntry({
          ...scope,
          branch: UNKNOWN_BRANCH_SENTINEL,
          documentPath: to,
        }),
      ).toBeNull();
      remote.destroy();
    },
  );

  test('a renamed destination with a new lineage exports text instead of applying CRDT updates', async () => {
    const pool = makePool();
    const from = randomUUID();
    const to = randomUUID();
    const entry = open(pool, from);
    await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
    await entry.persistence?.whenSynced;
    entry.provider.document.getText('source').insert(0, 'offline ');
    await pool.renameAndClearPersistence(from, to);
    const target = open(pool, to, 'replacement', 'new-epoch');
    await expectSaved('offline baseline');
    expect(target.provider.document.getText('source').toString()).toBe('replacement');
  });

  test('a quota failure refuses cleanup and keeps the live pending edit', async () => {
    const pool = makePool(null);
    const name = randomUUID();
    const entry = open(pool, name);
    entry.provider.document.getText('source').insert(0, 'offline ');
    vi.spyOn(indexedDB, 'open').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    await expect(pool.closeAndClearPersistence(name)).rejects.toThrow(
      'Cannot preserve pending edits',
    );
    expect(pool.peek(name)).toBe(entry);
    expect(entry.provider.document.getText('source').toString()).toBe('offline baseline');
  });
});

test('a cold stored database is recovered before removal even without a pooled provider', async () => {
  const name = randomUUID();
  const doc = new Y.Doc();
  doc.getText('source').insert(0, 'offline cached version');
  doc.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'old-epoch');
  const persistence = createClientPersistence({
    ...scope,
    branch: UNKNOWN_BRANCH_SENTINEL,
    serverInstanceId: 'server-one',
    documentPath: name,
    doc,
  });
  await persistence.whenSynced;
  await persistence.flushFullState();
  await persistence.destroy();
  const pool = makePool();
  await pool.closeAndClearPersistence(name);
  await expectSaved('offline cached version');
  doc.destroy();
});

test('a buffer is saved as text before lineage cleanup consumes its replay token', async () => {
  const pool = makePool();
  const name = randomUUID();
  const original = open(pool, name);
  await vi.waitFor(() => expect(original.persistence).not.toBeNull());
  await original.persistence?.whenSynced;
  const pending = new Y.Doc();
  Y.applyUpdate(pending, Y.encodeStateAsUpdate(original.provider.document));
  pending.getText('source').insert(0, 'buffered ');
  const fullState = Y.encodeStateAsUpdate(pending);
  pool.__test_seedBufferedUpdate(name, fullState, { fullState });
  await pool.closeAndClearPersistence(name);
  const replacement = open(pool, name, 'replacement', 'new-epoch');
  await expectSaved('buffered baseline');
  expect(pool.__test_hasBufferedUpdate(name)).toBe(false);
  await new Promise<void>((resolve) => setTimeout(resolve, 20));
  expect(replacement.provider.document.getText('source').toString()).toBe('replacement');
  pending.destroy();
});

test('a clean rename neither creates a replay token nor surfaces recovery', async () => {
  const pool = makePool();
  const from = randomUUID();
  const to = randomUUID();
  const entry = open(pool, from);
  await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
  await entry.persistence?.whenSynced;
  await reconciler(pool).reconcileAuthRename({ fromDocumentPath: from, toDocumentPath: to });
  expect(
    await readReplayOutboxEntry({ ...scope, branch: UNKNOWN_BRANCH_SENTINEL, documentPath: to }),
  ).toBeNull();
  expect(await edits()).toEqual([]);
  expect(showRecoveredEdit).not.toHaveBeenCalled();
});

test.each([
  { outcome: 'offers nothing when nothing was typed', edit: '', closed: false, peer: '' },
  { outcome: 'still offers an offline edit', edit: ' typed offline', closed: false, peer: '' },
  {
    outcome: 'offers nothing for page text the server sends during the rename',
    edit: '',
    closed: false,
    peer: ' by peer',
  },
  {
    outcome: 'offers nothing when the open text file is reopened during its clear',
    edit: '',
    closed: false,
    peer: '',
    reopen: true,
  },
  {
    outcome: 'offers nothing when the rename lands during the clear and the file closes',
    edit: '',
    closed: false,
    peer: '',
    duringClear: 'close',
  },
  {
    outcome: 'offers nothing when the file is replaced during the clear before the rename lands',
    edit: '',
    closed: false,
    peer: '',
    duringClear: 'replace',
  },
  {
    outcome: 'offers nothing when a replacement made during a pass takes the rename',
    edit: '',
    closed: false,
    peer: '',
    duringPass: 'rename',
  },
  {
    outcome: 'offers nothing when the replacement holding the rename is replaced in the next pass',
    edit: '',
    closed: false,
    peer: '',
    duringClear: 'replace',
    duringPass: 'replace',
  },
  {
    outcome: 'offers only what was typed when the file is replaced after the rename lands',
    edit: '',
    closed: false,
    peer: '',
    duringClear: 'replace-after-rename',
    duringPass: 'type',
  },
  {
    outcome: 'offers nothing on Try again after a failed clear and a replaced file',
    edit: '',
    closed: false,
    peer: '',
    duringPass: 'fail',
  },
  {
    outcome: 'offers nothing from an open page that has not synced yet',
    edit: '',
    closed: false,
    peer: '',
    unsynced: true,
  },
  {
    outcome: 'still offers an offline edit in an open page that has not synced yet',
    edit: ' typed offline',
    closed: false,
    peer: '',
    unsynced: true,
  },
  {
    outcome: 'offers nothing from a closed copy the server confirmed',
    edit: '',
    closed: true,
    peer: '',
  },
  {
    outcome: 'still offers an offline edit kept in a closed copy',
    edit: ' typed offline',
    closed: true,
    peer: '',
  },
])(
  'a page renamed onto the open text file it replaces $outcome',
  async ({ edit, closed, peer, reopen, duringClear, duringPass, unsynced }) => {
    const pool = makePool();
    const from = randomUUID();
    const to = randomUUID();
    const pageText = 'server-authored page';
    const fileText = 'original text file';
    const typed = 'typed after the rename';
    const { entry: source, server } = await openFromServer(
      pool,
      from,
      `${pageText}\n`,
      'page-epoch',
    );
    const beforePeer = Y.encodeStateVector(server);
    server.getText('source').insert(pageText.length, peer);
    const peerUpdate = Y.encodeStateAsUpdate(server, beforePeer);
    server.destroy();
    const file = await openFromServer(pool, to, fileText, 'file-epoch');
    const fileEntry = file.entry;
    file.server.destroy();
    pool.setActive(to);
    let live = source;
    if (unsynced) {
      pool.close(from);
      const reopened = pool.open(from);
      if (reopened?.kind !== 'active') throw new Error('Expected reopened rename source');
      reopened.observerCleanup = () => {};
      await vi.waitFor(() => expect(reopened.persistence).not.toBeNull());
      await reopened.persistence?.whenSynced;
      expect(reopened.hasSynced).toBe(false);
      expect(reopened.provider.document.getText('source').toString()).toBe(`${pageText}\n`);
      live = reopened;
    }
    live.provider.forceSync();
    if (edit) live.provider.document.getText('source').insert(pageText.length, edit);
    if (closed) {
      await source.persistence?.flushFullState();
      pool.close(from);
      expect(pool.entries.has(from)).toBe(false);
    }
    let peerSent = false;
    if (peer) {
      const sourceCopy = clientPersistenceDbName({
        ...scope,
        branch: UNKNOWN_BRANCH_SENTINEL,
        serverInstanceId: 'server-one',
        documentPath: from,
      });
      const realOpen = indexedDB.open.bind(indexedDB);
      vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
        if (name === sourceCopy && !peerSent) {
          peerSent = true;
          receiveServerUpdate(source.provider, from, peerUpdate, messageYjsUpdate);
        }
        return realOpen(name, version);
      });
    }

    let renamedDuringClear = false;
    if (duringClear) {
      const consume = replayOutbox.consumeReplayOutboxEntry;
      vi.spyOn(replayOutbox, 'consumeReplayOutboxEntry').mockImplementation(async (key) => {
        const consumed = await consume(key);
        if (key.documentPath === to && !renamedDuringClear) {
          renamedDuringClear = true;
          if (duringClear === 'replace') {
            pool.recycle(to);
            const replacement = pool.peek(to);
            expect(replacement).not.toBeNull();
            expect(replacement).not.toBe(fileEntry);
          }
          await pool.renameAndClearPersistence(from, to);
          expect(
            await readReplayOutboxEntry({
              ...scope,
              branch: UNKNOWN_BRANCH_SENTINEL,
              documentPath: to,
            }),
          ).not.toBeNull();
          if (duringClear === 'close') {
            pool.close(to, false);
            expect(pool.peek(to)).toBeNull();
          }
          if (duringClear === 'replace-after-rename') {
            pool.recycle(to);
            const replacement = pool.peek(to);
            expect(replacement).not.toBeNull();
            expect(replacement).not.toBe(fileEntry);
          }
        }
        return consumed;
      });
    } else if (duringPass !== 'rename') {
      await pool.renameAndClearPersistence(from, to);
      expect(peerSent).toBe(peer !== '');
      expect(pool.__test_hasBufferedUpdate(to)).toBe(true);
    }
    const passes = vi.spyOn(pool, 'preservePendingEdits');
    const passesOfFile = () => passes.mock.calls.filter(([name]) => name === to).length;
    let passHooked = false;
    let passHookDone = false;
    let typedInPass = 0;
    if (duringPass) {
      const read = recoveredEdits.readStoredDocument;
      vi.spyOn(recoveredEdits, 'readStoredDocument').mockImplementation(async (key) => {
        if (
          key.documentPath === to &&
          !passHooked &&
          (duringClear === undefined || renamedDuringClear)
        ) {
          passHooked = true;
          if (duringPass === 'fail') {
            passHookDone = true;
            throw new Error('stored copy read failed');
          }
          const holder = pool.peek(to);
          expect.soft(holder === fileEntry).toBe(duringPass === 'rename');
          if (duringPass === 'type') {
            if (holder?.kind !== 'active') throw new Error('Expected an active file entry');
            holder.provider.document.getText('source').insert(0, typed);
            typedInPass = passesOfFile();
          } else {
            pool.recycle(to);
            const replacement = pool.peek(to);
            expect.soft(replacement).not.toBeNull();
            expect.soft(replacement).not.toBe(holder);
            if (duringPass === 'rename') {
              await pool.renameAndClearPersistence(from, to);
              expect
                .soft(
                  await readReplayOutboxEntry({
                    ...scope,
                    branch: UNKNOWN_BRANCH_SENTINEL,
                    documentPath: to,
                  }),
                )
                .not.toBeNull();
            }
          }
          passHookDone = true;
        }
        return read(key);
      });
    }
    let reopened = false;
    if (reopen) {
      const fileCopy = clientPersistenceDbName({
        ...scope,
        branch: UNKNOWN_BRANCH_SENTINEL,
        serverInstanceId: 'server-one',
        documentPath: to,
      });
      const realOpen = indexedDB.open.bind(indexedDB);
      vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
        if (name === fileCopy && !reopened) {
          reopened = true;
          pool.recycle(to);
        }
        return realOpen(name, version);
      });
    }
    const clear = pool.closeAndClearPersistence(to, true, 'document-changed');
    if (duringPass === 'fail') {
      await expect(clear).rejects.toBeInstanceOf(RecoveryPreservationError);
      pool.recycle(to);
      const replacement = pool.peek(to);
      expect(replacement).not.toBeNull();
      expect(replacement).not.toBe(fileEntry);
      const failures = () =>
        vi.mocked(showRecoveryFailure).mock.calls.filter(([unkept]) => unkept === to);
      expect(failures()).toHaveLength(1);
      await failures()[0]?.[2]?.();
      expect(failures()).toHaveLength(1);
      expect(passes).toHaveLastResolvedWith('preserved');
    } else {
      await clear;
    }
    expect(reopened).toBe(reopen === true);
    expect(renamedDuringClear).toBe(duringClear !== undefined);
    expect(passHookDone).toBe(duringPass !== undefined);
    expect(typedInPass).toBe(duringPass === 'type' ? 2 : 0);
    expect(passesOfFile()).toBeGreaterThan(typedInPass);

    const expected = [
      ...(edit ? [`${pageText}${edit}\n`] : []),
      ...(duringPass === 'type' ? [typed] : []),
    ];
    const copies = (await edits()).filter((saved) => saved.documentPath === to);
    expect(copies.map((saved) => saved.markdown)).toEqual(expected);
    const offers = new Map(
      vi
        .mocked(showRecoveredEdit)
        .mock.calls.filter(([, shown]) => shown.documentPath === to)
        .map(([, shown]) => [shown.id, shown.markdown]),
    );
    expect([...offers.values()]).toEqual(expected);
  },
);

test('local reconciliation keeps the destination provider already opened by an auth rename', async () => {
  const pool = makePool();
  const from = randomUUID();
  const to = randomUUID();
  open(pool, from);
  pool.setActive(from);
  await reconciler(pool).reconcileAuthRename({ fromDocumentPath: from, toDocumentPath: to });
  const destination = pool.peek(to);
  if (destination?.kind !== 'active') throw new Error('Expected renamed entry');
  destination.observerCleanup = () => {};
  destination.provider.document.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'old-epoch');
  destination.provider.document.getText('source').insert(0, 'baseline');
  destination.provider.unsyncedChanges = 0;
  destination.provider.emit('synced', { state: true });
  destination.provider.document.getText('source').insert(0, 'after rename ');
  const destroy = vi.spyOn(destination.provider, 'destroy');
  await reconciler(pool).reconcileLocalRename({
    renamed: [{ fromPath: from, toPath: to }],
  });
  expect(pool.peek(to)).toBe(destination);
  expect(destroy).not.toHaveBeenCalled();
  expect(destination.provider.document.getText('source').toString()).toBe('after rename baseline');
  expect(await edits()).toEqual([]);
});

test.each(['auth-first', 'local-first'] as const)(
  'delayed duplicate folder rename preserves pending replay without recovery, %s',
  async (order) => {
    const pool = makePool();
    const from = randomUUID();
    const to = randomUUID();
    const source = open(pool, from);
    await vi.waitFor(() => expect(source.persistence).not.toBeNull());
    await source.persistence?.whenSynced;
    const server = new Y.Doc();
    Y.applyUpdate(server, Y.encodeStateAsUpdate(source.provider.document));
    source.provider.document.getText('source').insert(0, 'offline ');
    const r = reconciler(pool);
    const auth = () => r.reconcileAuthRename({ fromDocumentPath: from, toDocumentPath: to });
    const local = () => r.reconcileLocalRename({ renamed: [{ fromPath: from, toPath: to }] });
    await (order === 'auth-first' ? auth() : local());
    expect(
      await readReplayOutboxEntry({ ...scope, branch: UNKNOWN_BRANCH_SENTINEL, documentPath: to }),
    ).not.toBeNull();
    expect(await edits()).toEqual([]);
    await (order === 'auth-first' ? local() : auth());
    expect(await edits()).toEqual([]);
    const destination = pool.open(to);
    if (destination?.kind !== 'active') throw new Error('Expected renamed entry');
    destination.observerCleanup = () => {};
    Y.applyUpdate(destination.provider.document, Y.encodeStateAsUpdate(server));
    destination.provider.emit('synced', { state: true });
    await vi.waitFor(() =>
      expect(destination.provider.document.getText('source').toString()).toBe('offline baseline'),
    );
    expect(showRecoveredEdit).not.toHaveBeenCalled();
    server.destroy();
  },
);

test('delayed rename confirmation keeps edits in an inactive destination document', async () => {
  const pool = makePool();
  const from = randomUUID();
  const to = randomUUID();
  open(pool, from);
  pool.setActive(from);
  const r = reconciler(pool);
  await r.reconcileAuthRename({ fromDocumentPath: from, toDocumentPath: to });
  const destination = pool.peek(to);
  if (destination?.kind !== 'active') throw new Error('Expected renamed entry');
  destination.observerCleanup = () => {};
  destination.provider.document.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'old-epoch');
  destination.provider.document.getText('source').insert(0, 'baseline');
  destination.provider.unsyncedChanges = 0;
  destination.provider.emit('synced', { state: true });
  destination.provider.document.getText('source').insert(0, 'after rename ');
  pool.clearActive();
  await r.reconcileLocalRename({ renamed: [{ fromPath: from, toPath: to }] });
  expect(pool.peek(to)).toBe(destination);
  expect(destination.provider.document.getText('source').toString()).toBe('after rename baseline');
  expect(await edits()).toEqual([]);
});

test.each(['stored', 'outbox', 'buffer'] as const)(
  'a cold %s source survives a rename and its delayed confirmation',
  async (kind) => {
    const replayFlush = Promise.withResolvers<void>();
    const pool = makePool(
      'server-one',
      scope.accountId,
      kind === 'stored'
        ? (args) => {
            const persistence = createClientPersistence(args);
            return {
              get whenSynced() {
                return persistence.whenSynced;
              },
              get synced() {
                return persistence.synced;
              },
              destroy: () => persistence.destroy(),
              clearData: () => persistence.clearData(),
              async flushFullState() {
                await replayFlush.promise;
                await persistence.flushFullState();
              },
              recordServerSnapshot: (snapshot) => persistence.recordServerSnapshot(snapshot),
            };
          }
        : undefined,
    );
    const from = `notes/${randomUUID()}`;
    const to = randomUUID();
    const server = new Y.Doc();
    server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'old-epoch');
    server.getMap('lifecycle').set('docId', 'saved-doc-id');
    server.getText('source').insert(0, 'baseline');
    const pending = new Y.Doc();
    Y.applyUpdate(pending, Y.encodeStateAsUpdate(server));
    pending.getText('source').insert(0, 'offline ');
    const fullState = Y.encodeStateAsUpdate(pending);
    if (kind === 'stored') {
      const persistence = createClientPersistence({
        ...scope,
        branch: UNKNOWN_BRANCH_SENTINEL,
        serverInstanceId: 'server-one',
        documentPath: from,
        doc: pending,
      });
      await persistence.whenSynced;
      await persistence.flushFullState();
      await persistence.destroy();
    } else if (kind === 'outbox') {
      await writeReplayOutboxEntry(
        { ...scope, branch: UNKNOWN_BRANCH_SENTINEL, documentPath: from },
        { fullState, delta: fullState },
      );
    } else pool.__test_seedBufferedUpdate(from, fullState, { fullState });
    if (kind === 'outbox')
      vi.spyOn(indexedDB, 'databases').mockRejectedValueOnce(new Error('copy listing unavailable'));
    expect((await pool.localDocumentIds(['notes'])).get(from)).toBe('saved-doc-id');
    await pool.renameAndClearPersistence(from, to);
    await pool.renameAndClearPersistence(from, to);
    expect(await edits()).toEqual([]);
    try {
      const destination = pool.open(to);
      if (destination?.kind !== 'active') throw new Error('Expected renamed entry');
      destination.observerCleanup = () => {};
      Y.applyUpdate(destination.provider.document, Y.encodeStateAsUpdate(server));
      destination.provider.emit('synced', { state: true });
      await vi.waitFor(() =>
        expect(destination.provider.document.getText('source').toString()).toBe('offline baseline'),
      );
      if (kind === 'stored') {
        expect(pool.hasPendingReplay()).toBe(true);
        expect((await edits()).map(({ markdown }) => markdown)).toEqual(['offline baseline']);
      }
    } finally {
      replayFlush.resolve();
    }
    await vi.waitFor(() => expect(pool.hasPendingReplay()).toBe(false));
    expect(await edits()).toEqual([]);
    pending.destroy();
    server.destroy();
  },
);

test.each(['chain', 'round-trip'] as const)(
  'pending edits survive a folder rename %s',
  async (kind) => {
    const pool = makePool();
    const from = randomUUID();
    const intermediate = randomUUID();
    const to = randomUUID();
    const source = open(pool, from);
    await vi.waitFor(() => expect(source.persistence).not.toBeNull());
    await source.persistence?.whenSynced;
    const server = new Y.Doc();
    Y.applyUpdate(server, Y.encodeStateAsUpdate(source.provider.document));
    source.provider.document.getText('source').insert(0, 'offline ');
    await pool.renameAndClearPersistence(from, intermediate);
    if (kind === 'round-trip') {
      await pool.renameAndClearPersistence(intermediate, from);
      await pool.renameAndClearPersistence(from, to);
    } else {
      await pool.renameAndClearPersistence(intermediate, to);
      await pool.renameAndClearPersistence(from, intermediate);
    }
    expect(pool.has(intermediate)).toBe(false);
    expect(
      await readReplayOutboxEntry({
        ...scope,
        branch: UNKNOWN_BRANCH_SENTINEL,
        documentPath: intermediate,
      }),
    ).toBeNull();
    expect(await edits()).toEqual([]);
    const destination = pool.open(to);
    if (destination?.kind !== 'active') throw new Error('Expected renamed entry');
    destination.observerCleanup = () => {};
    Y.applyUpdate(destination.provider.document, Y.encodeStateAsUpdate(server));
    destination.provider.emit('synced', { state: true });
    await vi.waitFor(() =>
      expect(destination.provider.document.getText('source').toString()).toBe('offline baseline'),
    );
    await vi.waitFor(() => expect(pool.hasPendingReplay()).toBe(false));
    expect(await edits()).toEqual([]);
    server.destroy();
  },
);

test('overlapping rename cleanups share preservation and dispatch auth reconciliation once', async () => {
  const pool = makePool();
  const from = randomUUID();
  const to = randomUUID();
  const source = open(pool, from);
  pool.setActive(from);
  source.provider.document.getText('source').insert(0, 'offline ');
  const work: Promise<void>[] = [];
  const redirect = vi.fn(() => {
    work.push(reconciler(pool).reconcileAuthRename({ fromDocumentPath: from, toDocumentPath: to }));
  });
  pool.setOnRenameRedirect(redirect);
  source.provider.emit('authenticationFailed', { reason: `rename-redirect:${to}` });
  source.provider.emit('authenticationFailed', { reason: `rename-redirect:${to}` });
  expect(redirect).toHaveBeenCalledOnce();
  const local = pool.renameAndClearPersistence(from, to);
  const repeated = pool.renameAndClearPersistence(from, to);
  expect(repeated).toBe(local);
  await Promise.all([...work, local]);
  expect(
    await readReplayOutboxEntry({ ...scope, branch: UNKNOWN_BRANCH_SENTINEL, documentPath: to }),
  ).not.toBeNull();
});

test('the old document cannot reopen while rename persistence cleanup is still pending', async () => {
  const pool = makePool();
  const from = randomUUID();
  const to = randomUUID();
  const source = open(pool, from);
  await vi.waitFor(() => expect(source.persistence).not.toBeNull());
  const persistence = source.persistence;
  if (persistence === null) throw new Error('Expected persistence');
  await persistence.whenSynced;
  source.provider.document.getText('source').insert(0, 'offline ');
  let release = () => {};
  const clear = vi.spyOn(persistence, 'clearData').mockImplementationOnce(() => {
    const { promise, resolve } = Promise.withResolvers<void>();
    release = resolve;
    return promise;
  });
  const rename = pool.renameAndClearPersistence(from, to);
  await vi.waitFor(() => expect(clear).toHaveBeenCalledOnce());
  const reopened = pool.open(from);
  release();
  await rename;
  expect(reopened).toBeNull();
  expect(
    await readReplayOutboxEntry({ ...scope, branch: UNKNOWN_BRANCH_SENTINEL, documentPath: to }),
  ).not.toBeNull();
});

async function holdLocalCopyOpenInAnotherTab(documentPath: string): Promise<IDBDatabase> {
  const args = {
    ...scope,
    branch: UNKNOWN_BRANCH_SENTINEL,
    serverInstanceId: 'server-one',
    documentPath,
  };
  const staging = new Y.Doc();
  const persistence = createClientPersistence({ ...args, doc: staging });
  await persistence.whenSynced;
  await persistence.destroy();
  staging.destroy();
  const dbName = clientPersistenceDbName(args);
  if (dbName === undefined) throw new Error('Expected a local copy name');
  const connection = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(dbName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  otherTabs.push(connection);
  return connection;
}

test('an edit typed and closed while a clean rename waits on destination cleanup survives the rename', async () => {
  const pool = makePool();
  const from = randomUUID();
  const to = randomUUID();
  const source = open(pool, from);
  await vi.waitFor(() => expect(source.persistence).not.toBeNull());
  await source.persistence?.whenSynced;
  const server = new Y.Doc();
  Y.applyUpdate(server, Y.encodeStateAsUpdate(source.provider.document));
  const otherTab = await holdLocalCopyOpenInAnotherTab(to);
  const destinationCleanupWaiting = new Promise<void>((resolve) =>
    otherTab.addEventListener('versionchange', () => resolve(), { once: true }),
  );

  const rename = pool.renameAndClearPersistence(from, to);
  pendingRenames.push(rename);
  await destinationCleanupWaiting;
  source.provider.document.getText('source').insert(0, 'late edit ');
  const closed = new Promise((resolve) => source.provider.on('destroy', resolve));
  pool.close(from);
  await closed;
  otherTab.close();
  await rename;

  const destination = pool.open(to);
  if (destination?.kind !== 'active') throw new Error('Expected renamed entry');
  destination.observerCleanup = () => {};
  Y.applyUpdate(destination.provider.document, Y.encodeStateAsUpdate(server));
  destination.provider.emit('synced', { state: true });
  await vi.waitFor(() => expect(pool.hasPendingReplay()).toBe(false));
  expect(destination.provider.document.getText('source').toString()).toBe('late edit baseline');
  server.destroy();
});

test('a deletion the server never acknowledged survives a rename whose source closes during destination cleanup', async () => {
  const pool = makePool('server-one', scope.accountId, undefined, true);
  const from = randomUUID();
  const to = randomUUID();
  const source = pool.open(from);
  if (source?.kind !== 'active') throw new Error('Expected active entry');
  source.observerCleanup = () => {};
  pool.setActive(from);
  await openWire(source.provider);
  const server = new Y.Doc();
  const outgoing: Uint8Array[] = [];
  const capture = ({ message }: onOutgoingMessageParameters) => {
    const frame = readServerSyncUpdate(toUint8Array(message.encoder));
    if (frame?.kind === 'update') outgoing.push(frame.update);
  };
  try {
    server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
    server.getText('source').insert(0, 'Alpha Beta');
    receiveServerUpdate(source.provider, from, Y.encodeStateAsUpdate(server));
    await vi.waitFor(() => expect(source.persistence).not.toBeNull());
    const persistence = source.persistence;
    if (persistence === null) throw new Error('Expected persistence');
    await persistence.whenSynced;
    source.provider.on('outgoingMessage', capture);
    const text = source.provider.document.getText('source');
    text.insert(0, 'Gamma ');
    text.delete('Gamma Alpha'.length, ' Beta'.length);
    expect(outgoing).toHaveLength(2);
    source.provider.forceSync();
    const first = outgoing[0];
    if (first === undefined) throw new Error('Missing first update');
    Y.applyUpdate(server, first);
    receiveAcknowledgement(source.provider, from);
    expect(source.provider.unsyncedChanges).toBe(0);
    expect(server.getText('source').toString()).toBe('Gamma Alpha Beta');
    expect(text.toString()).toBe('Gamma Alpha');
    await persistence.flushFullState();
    const stored = await readStoredDocument({
      ...scope,
      branch: UNKNOWN_BRANCH_SENTINEL,
      serverInstanceId: 'server-one',
      documentPath: from,
    });
    expect(stored?.document.getText('source').toString()).toBe('Gamma Alpha');
    stored?.document.destroy();
    expect(
      await readReplayOutboxEntry({
        ...scope,
        branch: UNKNOWN_BRANCH_SENTINEL,
        documentPath: from,
      }),
    ).toBeNull();

    const otherTab = await holdLocalCopyOpenInAnotherTab(to);
    const destinationCleanupWaiting = new Promise<void>((resolve) =>
      otherTab.addEventListener('versionchange', () => resolve(), { once: true }),
    );
    const rename = pool.renameAndClearPersistence(from, to);
    pendingRenames.push(rename);
    await destinationCleanupWaiting;
    const closed = new Promise((resolve) => source.provider.on('destroy', resolve));
    pool.close(from);
    await closed;
    otherTab.close();
    await rename;

    const destination = pool.open(to);
    if (destination?.kind !== 'active') throw new Error('Expected renamed entry');
    destination.observerCleanup = () => {};
    Y.applyUpdate(destination.provider.document, Y.encodeStateAsUpdate(server));
    destination.provider.emit('synced', { state: true });
    await vi.waitFor(() => expect(pool.hasPendingReplay()).toBe(false));
    expect([
      destination.provider.document.getText('source').toString(),
      ...(await edits()).map(({ markdown }) => markdown),
    ]).toContain('Gamma Alpha');
  } finally {
    source.provider.off('outgoingMessage', capture);
    server.destroy();
  }
});

test('instance-keyed local pools also recover a rejected pending version', async () => {
  const pool = makePool('local-server', null);
  const name = randomUUID();
  const entry = open(pool, name);
  await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
  await entry.persistence?.whenSynced;
  entry.provider.document.getText('source').insert(0, 'offline ');
  await pool.closeAndClearPersistence(name);
  expect((await readRecoveredEdits(localScope)).map((edit) => edit.markdown)).toContain(
    'offline baseline',
  );
  expect(await edits()).toEqual([]);
});

test('server restart without an acknowledged baseline preserves text before clearing', async () => {
  const pool = makePool('server-old', null);
  const name = randomUUID();
  const entry = pool.open(name);
  if (entry?.kind !== 'active') throw new Error('Expected active entry');
  await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
  await entry.persistence?.whenSynced;
  entry.provider.document.getText('source').insert(0, 'offline first edit');
  pool.setActive(name);
  entry.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
  await pool.awaitMismatchSettled();
  expect((await readRecoveredEdits(localScope)).map((edit) => edit.markdown)).toContain(
    'offline first edit',
  );
});

test('recovery also preserves a WYSIWYG edit that has not reached source Markdown', async () => {
  const pool = makePool(null);
  const name = randomUUID();
  const entry = open(pool, name);
  const paragraph = new Y.XmlElement('paragraph');
  const text = new Y.XmlText();
  paragraph.insert(0, [text]);
  text.insert(0, 'baseline');
  entry.provider.document.getXmlFragment('default').insert(0, [paragraph]);
  entry.provider.unsyncedChanges = 0;
  text.insert(text.length, ' offline WYSIWYG');
  await pool.closeAndClearPersistence(name);
  await expectSaved('baseline offline WYSIWYG\n');
});

test.each(['close', 'dispose'] as const)(
  '%s flushes pending local state before destroying the provider',
  async (operation) => {
    const pool = makePool();
    const name = randomUUID();
    const entry = open(pool, name);
    await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
    const persistence = entry.persistence;
    if (persistence === null) throw new Error('Expected persistence');
    await persistence.whenSynced;
    await persistence.flushFullState();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    entry.provider.document.getText('source').insert(0, 'offline ');
    let release = () => {};
    const flush = vi.spyOn(persistence, 'flushFullState').mockImplementationOnce(() => {
      const { promise, resolve } = Promise.withResolvers<FullStateFlush>();
      release = () => resolve('loaded-into-document');
      return promise;
    });
    const destroy = vi.spyOn(entry.provider, 'destroy');
    if (operation === 'close') pool.close(name);
    else pool.dispose();
    expect(flush).toHaveBeenCalledOnce();
    expect(destroy).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(destroy).toHaveBeenCalledOnce());
  },
);

test.each([true, false])(
  'recycle retains a memory-only document while it has pending edits, unsent=%s',
  async (unsent) => {
    const pool = makePool(null);
    const name = randomUUID();
    const entry = open(pool, name);
    pool.setActive(name);
    if (unsent) entry.provider.document.getText('source').insert(0, 'offline ');
    pool.recycle(name);
    if (unsent) {
      expect(pool.peek(name)).toBe(entry);
      expect(entry.provider.document.getText('source').toString()).toBe('offline baseline');
    } else {
      expect(pool.peek(name)).not.toBe(entry);
      expect(await edits()).toEqual([]);
      expect(showRecoveredEdit).not.toHaveBeenCalled();
    }
  },
);

test.each([true, false])(
  'eviction retains a memory-only document while it has pending edits, unsent=%s',
  async (unsent) => {
    const pool = new ProviderPool(1, 'ws://localhost:1/collab', {
      storageNamespace: scope.namespace,
      accountId: scope.accountId,
    });
    pools.push(pool);
    const name = randomUUID();
    const entry = open(pool, name);
    if (unsent) entry.provider.document.getText('source').insert(0, 'offline ');
    pool.open(randomUUID());
    if (unsent) expect(pool.peek(name)).toBe(entry);
    else {
      expect(pool.peek(name)).toBeNull();
      expect(await edits()).toEqual([]);
      expect(showRecoveredEdit).not.toHaveBeenCalled();
    }
  },
);

test('a network acknowledgement does not discard an edit still beyond the disk acknowledgement', async () => {
  const pool = makePool('server-one', scope.accountId, undefined, true);
  const name = randomUUID();
  const entry = pool.open(name);
  if (entry?.kind !== 'active') throw new Error('Expected active entry');
  entry.observerCleanup = () => {};
  pool.setActive(name);
  await openWire(entry.provider);
  const server = new Y.Doc();
  const outgoing: Uint8Array[] = [];
  const capture = ({ message }: onOutgoingMessageParameters) => {
    const frame = readServerSyncUpdate(toUint8Array(message.encoder));
    if (frame?.kind === 'update') outgoing.push(frame.update);
  };
  try {
    server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
    server.getText('source').insert(0, 'baseline');
    receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
    await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
    await entry.persistence?.whenSynced;
    receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
    receiveAcknowledgement(entry.provider, name);
    expect(entry.provider.unsyncedChanges).toBe(0);
    pool.observeDiskAck(name, Y.encodeStateVector(server));
    entry.provider.on('outgoingMessage', capture);
    entry.provider.document.getText('source').insert(0, 'offline ');
    expect(outgoing).toHaveLength(1);
    for (const update of outgoing) {
      Y.applyUpdate(server, update);
      receiveAcknowledgement(entry.provider, name);
    }
    expect(server.getText('source').toString()).toBe('offline baseline');
    expect(entry.provider.unsyncedChanges).toBe(0);
    await pool.closeAndClearPersistence(name);
    await expectSaved('offline baseline');
  } finally {
    entry.provider.off('outgoingMessage', capture);
    server.destroy();
  }
});

test.each(['close', 'dispose', 'recycle', 'evict'] as const)(
  '%s respects pending disk acknowledgements without preserving clean documents',
  async (operation) => {
    for (const pending of [false, true]) {
      const pool = makePool(null);
      const name = randomUUID();
      const entry = open(pool, name);
      pool.observeDiskAck(name, Y.encodeStateVector(entry.provider.document));
      if (pending) entry.provider.document.getText('source').insert(0, 'offline ');
      entry.provider.unsyncedChanges = 0;
      if (operation === 'close') pool.close(name);
      else if (operation === 'dispose') pool.dispose();
      else if (operation === 'recycle') pool.recycle(name);
      else for (let index = 0; index < 3; index++) pool.open(randomUUID());
      if (pending) {
        if (operation === 'close' || operation === 'dispose') await expectSaved('offline baseline');
        else expect(pool.peek(name)).toBe(entry);
      } else {
        expect(pool.peek(name)).not.toBe(entry);
        expect(await edits()).toEqual([]);
        expect(showRecoveredEdit).not.toHaveBeenCalled();
      }
    }
  },
);

async function waitForPageReplay(pool: ProviderPool, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const settled = Promise.withResolvers<void>();
  const stop = () => settled.reject(signal?.reason);
  const check = () => {
    if (!pool.hasPendingReplay()) settled.resolve();
  };
  const unsubscribe = pool.addUnsyncedWorkListener(check);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    check();
    await settled.promise;
  } finally {
    unsubscribe();
    signal?.removeEventListener('abort', stop);
  }
}

async function deviceHomeReplayPage(
  original: string,
  storedBeforeOpening: boolean,
  poolOptions: Pick<
    NonNullable<ConstructorParameters<typeof ProviderPool>[2]>,
    'peekStoredLineageEpoch'
  > = {},
) {
  const { resetBrainSwitchForTests } = await import('../cloud-web/brain-switch');
  const { goToThisComputerHome } = await import(
    '../cloud-web/desktop-window/local-brain-navigation'
  );
  const { getBrainScope, switchBrainScope } = await import('../lib/brain-scope');
  const { registerBrainSessionRecovery } = await import('../lib/brain-session-ended');

  const documentPath = randomUUID();
  const brainId = randomUUID();
  const storageScope = localBrainScope(brainId);
  const key = { storageScope, documentPath, branch: UNKNOWN_BRANCH_SENTINEL };
  const brainPath = `/this-device/brn_${brainId}`;
  const server = new Y.Doc();
  const edited = new Y.Doc();
  const serverSource = server.getText('source');
  const previousScope = getBrainScope();
  homeCleanup.push(() => {
    resetBrainSwitchForTests();
    switchBrainScope(previousScope);
    vi.unstubAllGlobals();
    edited.destroy();
    server.destroy();
  });
  server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'initial-lineage');
  serverSource.insert(0, original);
  async function saveRestartEdit(edit: (source: Y.Text) => void) {
    Y.applyUpdate(edited, Y.encodeStateAsUpdate(server));
    edit(edited.getText('source'));
    await captureRestartEdits(
      { namespace: null, storageScope },
      documentPath,
      key.branch,
      undefined,
      edited,
      Y.encodeStateVector(server),
      1024 * 1024,
    );
    const saved = await readReplayOutboxEntry(key);
    if (saved === null) throw new Error('Expected a durable restart edit');
    return Y.decodeUpdate(saved.delta);
  }
  async function saveDeletion() {
    const { ds, structs } = await saveRestartEdit((source) => source.delete(0, source.length));
    expect(structs).toHaveLength(0);
    expect(ds.clients.size).toBeGreaterThan(0);
  }
  if (storedBeforeOpening) await saveDeletion();

  async function openPage() {
    const url = 'ws://localhost:1/collab';
    const transport = fakeCollabSockets();
    const session = new CollaborationSession(url, new CollaborationLifecycle(), {
      websocket: { WebSocketPolyfill: transport.Socket },
    });
    wireSessions.set(session.websocket, transport);
    const pool = new ProviderPool(3, url, { storageScope, session, ...poolOptions });
    const leave = () => {
      session.dispose();
      pool.dispose();
    };
    homeCleanup.push(async () => {
      await waitForPageReplay(pool);
      if (!pool.isDisposed) leave();
      await editsBeingKeptSettled();
    });
    const entry = pool.open(documentPath);
    if (entry?.kind !== 'active') throw new Error('Expected an active page');
    pool.setActive(documentPath);
    await openWire(entry.provider);
    const socket = transport.latest();
    let readThrough = 0;
    const acknowledgeUpdates = () => {
      entry.provider.flushPendingUpdates();
      const messages = socket.sent.slice(readThrough);
      readThrough = socket.sent.length;
      for (const message of messages) {
        if (!(message instanceof Uint8Array)) continue;
        const frame = readServerSyncUpdate(message);
        if (frame === null) continue;
        Y.applyUpdate(server, frame.update);
        receiveAcknowledgement(entry.provider, documentPath);
      }
    };
    const sync = () => {
      receiveServerUpdate(entry.provider, documentPath, Y.encodeStateAsUpdate(server));
      receiveServerUpdate(
        entry.provider,
        documentPath,
        Y.encodeStateVector(server),
        messageYjsSyncStep1,
      );
      acknowledgeUpdates();
      expect(entry.hasSynced).toBe(true);
      expect(entry.provider.unsyncedChanges).toBe(0);
    };
    return { pool, entry, leave, sync, acknowledgeUpdates };
  }

  const opened = await openPage();
  const saveStarted = Promise.withResolvers<void>();
  const unregister = registerBrainSessionRecovery({
    save: (unsent, homeDeparture) => {
      if (unsent === 'refused') return opened.pool.keepRefusedEdits();
      const save = opened.pool.prepareForNavigation(homeDeparture);
      saveStarted.resolve();
      return save;
    },
    resume: () => opened.pool.resumeAccountSession(),
  });
  homeCleanup.push(unregister);
  vi.stubGlobal(
    'window',
    Object.assign(Object.create(globalThis), {
      location: new URL(brainPath, 'http://127.0.0.1'),
      okDesktop: { platform: 'darwin' },
    }),
  );
  switchBrainScope({ brainPath });
  const location = { pathname: brainPath };
  function homeAction(beforeLeave: () => void | Promise<void> = () => opened.acknowledgeUpdates()) {
    const router = {
      state: { location },
      navigate: async ({ to }) => {
        expect(to).toBe('/this-device/');
        await beforeLeave();
        location.pathname = '/this-device/';
        opened.leave();
      },
    } satisfies { state: { location: typeof location }; navigate: ShellRouter['navigate'] };
    return () => goToThisComputerHome(router as ShellRouter);
  }
  return {
    storageScope,
    documentPath,
    key,
    server,
    serverSource,
    brainPath,
    location,
    opened,
    openPage,
    saveDeletion,
    saveRestartEdit,
    saveStarted,
    homeAction,
  };
}

for (const when of [
  'before first sync',
  'after the replay claim',
  'during a draft save',
  'before the handshake acknowledgement',
  'before a failed replay read and retried with Try again',
  'before a failed replay read and retried with another unsaved page',
] as const) {
  const untouched = when === 'before the handshake acknowledgement';
  const title = untouched
    ? 'Home leaves an untouched page without a recovery copy before the handshake acknowledgement'
    : `Home keeps a saved deletion when requested ${when}`;
  test(title, async ({ signal }) => {
    const original = untouched
      ? 'unchanged server text'
      : 'text deleted while the server was unavailable';
    const lateDeletion = when === 'during a draft save';
    const {
      documentPath,
      key,
      server,
      serverSource,
      brainPath,
      location,
      opened,
      openPage,
      saveDeletion,
      saveStarted,
      homeAction,
      storageScope,
    } = await deviceHomeReplayPage(original, !untouched && !lateDeletion);
    const goHome = homeAction(() => {
      expect.soft(opened.entry.hasSynced).toBe(true);
      if (untouched) {
        expect(opened.entry.provider.unsyncedChanges).toBe(1);
      } else {
        expect
          .soft(
            opened.entry.provider.document.getText('source').toString(),
            'Home retires the page after the claimed deletion applies',
          )
          .toBe('');
        opened.acknowledgeUpdates();
      }
    });

    const dirtySibling =
      when === 'before a failed replay read and retried with another unsaved page';
    if (dirtySibling || when === 'before a failed replay read and retried with Try again') {
      const { toast, isNoticeActive, toastId } = await import('../lib/toast');
      const { TAB_REPLAY_ORIGIN } = await import('./provider-pool');
      const notices = vi.spyOn(toast, 'show');
      await goHome();
      expect(location.pathname).toBe(brainPath);
      const failure = notices.mock.lastCall?.[0];
      expect(failure?.tone).toBe('info');
      const retry = failure?.actions?.main;
      if (retry?.kind !== 'retry') throw new Error('Expected Home to offer Try again');

      const get = IDBObjectStore.prototype.get;
      const aborted = Promise.withResolvers<string | undefined>();
      const firstRead = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
        this: IDBObjectStore,
        rowKey,
      ) {
        const request = get.call(this, rowKey);
        if (
          this.transaction.db.name.includes(documentPath) &&
          this.transaction.mode === 'readonly' &&
          this.name === 'entry' &&
          rowKey === 'buffer'
        ) {
          firstRead.mockRestore();
          request.addEventListener('error', () => aborted.resolve(request.error?.name));
          this.transaction.abort();
        }
        return request;
      });
      opened.sync();
      expect(await aborted.promise).toBe('AbortError');
      await waitForPageReplay(opened.pool, signal);
      expect(await readReplayOutboxEntry(key)).not.toBeNull();
      const { document } = opened.entry.provider;
      const source = document.getText('source');
      expect(source.toString()).toBe(original);
      const applications: string[] = [];
      document.on('afterTransaction', (transaction) => {
        if (transaction.origin === TAB_REPLAY_ORIGIN) applications.push(source.toString());
      });

      const id = toastId('project-admission-save-failed');
      expect(isNoticeActive(id)).toBe(true);
      Reflect.apply(retry.onSelect, undefined, []);
      await vi.waitFor(() => expect(applications).toEqual(['']));
      await waitForPageReplay(opened.pool, signal);
      expect(location.pathname).toBe(brainPath);
      expect(opened.pool.peek(documentPath)).toBe(opened.entry);
      expect(
        {
          applications,
          source: source.toString(),
          rowRemains: (await readReplayOutboxEntry(key)) !== null,
        },
        'Try again applies the stored deletion once on the open page',
      ).toEqual({ applications: [''], source: '', rowRemains: false });
      expect(serverSource.toString()).toBe(original);
      expect(opened.entry.provider.unsyncedChanges).toBeGreaterThan(0);
      expect(isNoticeActive(id)).toBe(true);
      if (dirtySibling) {
        const sibling = opened.pool.open(randomUUID());
        if (sibling?.kind !== 'active') throw new Error('Expected another open page');
        sibling.provider.document.getText('source').insert(0, 'not yet saved');
      }
      opened.acknowledgeUpdates();
      expect(serverSource.toString()).toBe('');
      expect(opened.entry.provider.unsyncedChanges).toBe(0);
      await vi.waitFor(() => {
        const latest = notices.mock.calls
          .map(([notice]) => notice)
          .findLast((notice) => notice.id === id);
        if (dirtySibling) {
          expect(isNoticeActive(id)).toBe(true);
          expect(latest?.tone, 'the other page still needs a device save').toBe('error');
        } else {
          expect(
            isNoticeActive(id) && latest?.tone !== 'success',
            'save warning after replay acknowledgement',
          ).toBe(false);
        }
      });
      return;
    }

    if (untouched) {
      const { provider } = opened.entry;
      receiveServerUpdate(provider, documentPath, Y.encodeStateAsUpdate(server));
      receiveServerUpdate(provider, documentPath, Y.encodeStateVector(server), messageYjsSyncStep1);
      expect(opened.pool.hasPendingReplay()).toBe(true);
      await waitForPageReplay(opened.pool, signal);
      expect(await readReplayOutboxEntry(key)).toBeNull();
      expect(opened.entry.persistence).toBeNull();
      expect(provider.document.getText('source').toString()).toBe(original);
      expect(Y.equalSnapshots(Y.snapshot(provider.document), Y.snapshot(server))).toBe(true);
      expect(provider.unsyncedChanges).toBe(1);
      await goHome();
      expect(location.pathname).toBe('/this-device/');
      expect(opened.pool.isDisposed).toBe(true);
      await editsBeingKeptSettled();
      const copies = await readRecoveredEdits({ namespace: null, storageScope });
      expect
        .soft(
          copies.map((copy) => copy.markdown),
          'Home kept an untouched page as a recovery copy',
        )
        .toEqual([]);
      expect
        .soft(showRecoveredEdit, 'Home offered a recovery copy for an untouched page')
        .not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ documentPath }));
      return;
    }

    const { promise: claimFinished, resolve: noteClaim } = Promise.withResolvers<boolean>();
    const { promise: applyAllowed, resolve: releaseApply } = Promise.withResolvers<void>();
    homeCleanup.push(() => releaseApply());
    async function syncThroughClaim() {
      const consume = replayOutbox.consumeReplayOutboxEntry;
      vi.spyOn(replayOutbox, 'consumeReplayOutboxEntry').mockImplementation(async (row) => {
        const claimed = await consume(row);
        if (row.documentPath === documentPath) {
          noteClaim(claimed);
          await applyAllowed;
        }
        return claimed;
      });
      opened.sync();
      expect(await claimFinished).toBe(true);
      expect(await readReplayOutboxEntry(key)).toBeNull();
      expect(opened.pool.hasPendingReplay()).toBe(true);
      expect(opened.entry.provider.document.getText('source').toString()).toBe(original);
    }

    if (when === 'after the replay claim') {
      await syncThroughClaim();
    } else {
      expect(opened.entry.provider.unsyncedChanges).toBe(1);
      expect(opened.entry.hasSynced).toBe(false);
      expect(opened.pool.hasPendingReplay()).toBe(false);
      if (!lateDeletion) expect(await readReplayOutboxEntry(key)).not.toBeNull();
    }
    expect(opened.entry.persistence).toBeNull();

    const draftSaved = Promise.withResolvers<void>();
    const draftStarted = Promise.withResolvers<void>();
    if (lateDeletion) {
      const { registerCommentDraftFlush } = await import('../comments/comment-draft-lifecycle');
      homeCleanup.push(
        registerCommentDraftFlush(() => {
          draftStarted.resolve();
          return draftSaved.promise;
        }),
      );
    }
    const reads = vi.spyOn(replayOutbox, 'readReplayOutboxEntry');
    const home = goHome();
    homeCleanup.push(async () => {
      draftSaved.resolve();
      releaseApply();
      await home;
    });
    if (lateDeletion) {
      await draftStarted.promise;
      expect(await readReplayOutboxEntry(key)).toBeNull();
      await saveDeletion();
      await syncThroughClaim();
      expect(location.pathname).toBe(brainPath);
      draftSaved.resolve();
    }
    await saveStarted.promise;
    await Promise.all(reads.mock.results.map(({ value }) => value));
    await nextTurn();
    expect
      .soft(location.pathname, 'Home leaves only after the saved edit can apply')
      .toBe(brainPath);
    expect.soft(opened.pool.peek(documentPath)).toBe(opened.entry);
    if (!opened.pool.isDisposed && when === 'before first sync') opened.sync();
    releaseApply();
    await vi.waitFor(() => {
      if (!opened.pool.isDisposed) {
        expect(opened.entry.provider.document.getText('source').toString()).toBe('');
      }
    });
    if (when === 'after the replay claim') {
      await waitForPageReplay(opened.pool, signal);
      expect(opened.entry.provider.unsyncedChanges).toBeGreaterThan(0);
      expect(serverSource.toString()).toBe(original);
      await goHome();
      expect(location.pathname, 'Home stays until the applied deletion reaches the peer').toBe(
        brainPath,
      );
    }
    if (!opened.pool.isDisposed) opened.acknowledgeUpdates();
    await home;
    await waitForPageReplay(opened.pool, signal);
    if (!opened.pool.isDisposed) {
      opened.acknowledgeUpdates();
      expect(serverSource.toString(), 'local server applied the replay sent by the page').toBe('');
      await goHome();
    }
    expect(location.pathname).toBe('/this-device/');

    const reopened = await openPage();
    reopened.sync();
    await waitForPageReplay(reopened.pool, signal);
    expect(
      reopened.entry.provider.document.getText('source').toString(),
      'reopened page retains the deletion',
    ).toBe('');
  });
}

test('a clean page reaches Home when first sync starts a replay lookup during departure', async ({
  signal,
}) => {
  const original = 'unchanged page';
  const { documentPath, location, opened, homeAction } = await deviceHomeReplayPage(
    original,
    false,
  );
  const read = replayOutbox.readReplayOutboxEntry;
  type ReadResult = Awaited<ReturnType<typeof read>>;
  const homeRead = {
    result: Promise.withResolvers<{ documentPath: string; row: ReadResult }>(),
    release: Promise.withResolvers<void>(),
  };
  const replayRead = {
    result: Promise.withResolvers<{ documentPath: string; row: ReadResult }>(),
    release: Promise.withResolvers<void>(),
  };
  const pending = vi.spyOn(replayOutbox, 'readReplayOutboxEntry');
  for (const { result, release } of [homeRead, replayRead]) {
    pending.mockImplementationOnce(async (key) => {
      const row = await read(key);
      result.resolve({ documentPath: key.documentPath, row });
      await release.promise;
      return row;
    });
  }
  const releaseReads = () => {
    homeRead.release.resolve();
    replayRead.release.resolve();
  };
  homeCleanup.push(releaseReads);

  const home = homeAction()();
  try {
    expect(await Promise.race([homeRead.result.promise, home]), 'Home reads before sync').toEqual({
      documentPath,
      row: null,
    });
    expect(opened.entry.hasSynced).toBe(false);
    opened.sync();
    expect(
      await Promise.race([replayRead.result.promise, home]),
      'first sync reads during Home',
    ).toEqual({
      documentPath,
      row: null,
    });
    expect(opened.entry.provider.document.getText('source').toString()).toBe(original);

    homeRead.release.resolve();
    await nextTurn(undefined, { signal });
    replayRead.release.resolve();
    await home;
    expect(location.pathname, 'the first Home request leaves the untouched page').toBe(
      '/this-device/',
    );
  } finally {
    releaseReads();
    await home;
    await waitForPageReplay(opened.pool, signal);
    pending.mockRestore();
  }
});

test('a clean page reaches Home when its first sync starts a replay lookup while Home checks another page', async ({
  signal,
}) => {
  const original = 'unchanged page';
  const { documentPath, location, opened, homeAction } = await deviceHomeReplayPage(
    original,
    false,
  );
  const otherName = randomUUID();
  expect(opened.pool.open(otherName)?.kind).toBe('active');
  const read = replayOutbox.readReplayOutboxEntry;
  type ReadResult = Awaited<ReturnType<typeof read>>;
  const homeRead = Promise.withResolvers<{ documentPath: string; row: ReadResult }>();
  const otherRead = {
    started: Promise.withResolvers<{ documentPath: string }>(),
    release: Promise.withResolvers<void>(),
  };
  const replayRead = {
    armed: false,
    result: Promise.withResolvers<{ documentPath: string; row: ReadResult }>(),
    release: Promise.withResolvers<void>(),
  };
  const pending = vi
    .spyOn(replayOutbox, 'readReplayOutboxEntry')
    .mockImplementation(async (key) => {
      if (key.documentPath === otherName) {
        otherRead.started.resolve({ documentPath: key.documentPath });
        await otherRead.release.promise;
        return read(key);
      }
      const row = await read(key);
      if (key.documentPath !== documentPath) return row;
      if (!replayRead.armed) {
        homeRead.resolve({ documentPath: key.documentPath, row });
        return row;
      }
      replayRead.armed = false;
      replayRead.result.resolve({ documentPath: key.documentPath, row });
      await replayRead.release.promise;
      return row;
    });
  const releaseReads = () => {
    otherRead.release.resolve();
    replayRead.release.resolve();
  };
  homeCleanup.push(releaseReads);

  const home = homeAction()();
  try {
    expect(await Promise.race([homeRead.promise, home]), 'Home reads the page before sync').toEqual(
      { documentPath, row: null },
    );
    expect(
      await Promise.race([otherRead.started.promise, home]),
      'Home is still checking the other page',
    ).toEqual({ documentPath: otherName });
    expect(opened.entry.hasSynced).toBe(false);
    replayRead.armed = true;
    opened.sync();
    expect(
      await Promise.race([replayRead.result.promise, home]),
      'first sync reads after Home checked the page',
    ).toEqual({ documentPath, row: null });
    expect(opened.entry.provider.document.getText('source').toString()).toBe(original);

    otherRead.release.resolve();
    await nextTurn(undefined, { signal });
    replayRead.release.resolve();
    await home;
    expect(location.pathname, 'the first Home request leaves the untouched pages').toBe(
      '/this-device/',
    );
  } finally {
    releaseReads();
    await home;
    await waitForPageReplay(opened.pool, signal);
    pending.mockRestore();
  }
});

test('a clean page reaches Home when its first sync starts a replay lookup while kept edits finish saving', async ({
  signal,
}) => {
  const original = 'unchanged page';
  const { documentPath, location, opened, homeAction } = await deviceHomeReplayPage(
    original,
    false,
  );
  const read = replayOutbox.readReplayOutboxEntry;
  type ReadResult = Awaited<ReturnType<typeof read>>;
  const keeping = Promise.withResolvers<void>();
  noteEditsBeingKept(keeping.promise, new AbortController().signal);
  const prepared = Promise.withResolvers<{ prepared: true }>();
  const prepare = opened.pool.prepareForNavigation.bind(opened.pool);
  const saving = vi
    .spyOn(opened.pool, 'prepareForNavigation')
    .mockImplementation(async (homeDeparture) => {
      await prepare(homeDeparture);
      prepared.resolve({ prepared: true });
    });
  const replayRead = {
    armed: false,
    result: Promise.withResolvers<{ documentPath: string; row: ReadResult }>(),
    release: Promise.withResolvers<void>(),
  };
  const pending = vi
    .spyOn(replayOutbox, 'readReplayOutboxEntry')
    .mockImplementation(async (key) => {
      const row = await read(key);
      if (key.documentPath !== documentPath || !replayRead.armed) return row;
      replayRead.armed = false;
      replayRead.result.resolve({ documentPath: key.documentPath, row });
      await replayRead.release.promise;
      return row;
    });
  const releaseHolds = () => {
    keeping.resolve();
    replayRead.release.resolve();
  };
  homeCleanup.push(releaseHolds);

  const home = homeAction()();
  try {
    expect(await Promise.race([prepared.promise, home]), 'Home finished checking the page').toEqual(
      {
        prepared: true,
      },
    );
    expect(opened.entry.hasSynced).toBe(false);
    replayRead.armed = true;
    opened.sync();
    expect(
      await Promise.race([replayRead.result.promise, home]),
      'first sync reads while kept edits are saving',
    ).toEqual({ documentPath, row: null });
    expect(opened.entry.provider.document.getText('source').toString()).toBe(original);

    keeping.resolve();
    await nextTurn(undefined, { signal });
    replayRead.release.resolve();
    await home;
    expect(location.pathname, 'the first Home request leaves the untouched page').toBe(
      '/this-device/',
    );
  } finally {
    releaseHolds();
    await home;
    await waitForPageReplay(opened.pool, signal);
    pending.mockRestore();
    saving.mockRestore();
  }
});

test('a clean page reaches Home when its first sync starts a replay lookup after Home begins waiting for kept edits', async ({
  signal,
}) => {
  const original = 'unchanged page';
  const { documentPath, location, opened, homeAction } = await deviceHomeReplayPage(
    original,
    false,
  );
  const read = replayOutbox.readReplayOutboxEntry;
  type ReadResult = Awaited<ReturnType<typeof read>>;
  const keeping = Promise.withResolvers<void>();
  const keptEditsAwaited = Promise.withResolvers<{ waitingForKeptEdits: true }>();
  const subscribe = keeping.promise.then.bind(keeping.promise);
  let subscriptions = 0;
  // oxlint-disable-next-line unicorn/no-thenable -- the native Promise keeps its own then; this override only counts who awaits it
  Object.defineProperty(keeping.promise, 'then', {
    value: (...args: Parameters<typeof subscribe>) => {
      subscriptions += 1;
      if (subscriptions > 1) keptEditsAwaited.resolve({ waitingForKeptEdits: true });
      return subscribe(...args);
    },
  });
  noteEditsBeingKept(keeping.promise, new AbortController().signal);
  expect(subscriptions, 'only the kept-edits record watches the save before Home').toBe(1);
  const prepared = Promise.withResolvers<{ prepared: true }>();
  const prepare = opened.pool.prepareForNavigation.bind(opened.pool);
  const saving = vi
    .spyOn(opened.pool, 'prepareForNavigation')
    .mockImplementation(async (homeDeparture) => {
      await prepare(homeDeparture);
      prepared.resolve({ prepared: true });
    });
  const replayRead = {
    armed: false,
    result: Promise.withResolvers<{ documentPath: string; row: ReadResult }>(),
    release: Promise.withResolvers<void>(),
  };
  const pending = vi
    .spyOn(replayOutbox, 'readReplayOutboxEntry')
    .mockImplementation(async (key) => {
      const row = await read(key);
      if (key.documentPath !== documentPath || !replayRead.armed) return row;
      replayRead.armed = false;
      replayRead.result.resolve({ documentPath: key.documentPath, row });
      await replayRead.release.promise;
      return row;
    });
  const releaseHolds = () => {
    keeping.resolve();
    replayRead.release.resolve();
  };
  homeCleanup.push(releaseHolds);

  const home = homeAction()();
  try {
    expect(await Promise.race([prepared.promise, home]), 'Home finished checking the page').toEqual(
      {
        prepared: true,
      },
    );
    expect(
      await Promise.race([keptEditsAwaited.promise, home]),
      'Home waits for the kept edits before the page syncs',
    ).toEqual({ waitingForKeptEdits: true });
    expect(opened.entry.hasSynced).toBe(false);
    replayRead.armed = true;
    opened.sync();
    expect(
      await Promise.race([replayRead.result.promise, home]),
      'first sync reads while Home waits for kept edits',
    ).toEqual({ documentPath, row: null });
    expect(opened.entry.provider.document.getText('source').toString()).toBe(original);

    keeping.resolve();
    await nextTurn(undefined, { signal });
    replayRead.release.resolve();
    await home;
    expect(location.pathname, 'the first Home request leaves the untouched page').toBe(
      '/this-device/',
    );
  } finally {
    releaseHolds();
    await home;
    await waitForPageReplay(opened.pool, signal);
    pending.mockRestore();
    saving.mockRestore();
  }
});

test('Home stays on the brain when a page closed during its replay lookup wait fails to keep its edits', async ({
  signal,
}) => {
  const original = 'unchanged page';
  const { documentPath, brainPath, location, opened, homeAction } = await deviceHomeReplayPage(
    original,
    false,
  );
  const otherName = randomUUID();
  const other = opened.pool.open(otherName);
  if (other?.kind !== 'active') throw new Error('Expected a second open page');
  expect(other.persistence, 'the second page keeps its edits as a recovery copy').toBeNull();
  const read = replayOutbox.readReplayOutboxEntry;
  type ReadResult = Awaited<ReturnType<typeof read>>;
  const keeping = Promise.withResolvers<void>();
  noteEditsBeingKept(keeping.promise, new AbortController().signal);
  const prepared = Promise.withResolvers<{ prepared: true }>();
  const prepare = opened.pool.prepareForNavigation.bind(opened.pool);
  const saving = vi
    .spyOn(opened.pool, 'prepareForNavigation')
    .mockImplementation(async (homeDeparture) => {
      await prepare(homeDeparture);
      prepared.resolve({ prepared: true });
    });
  const replayRead = {
    armed: false,
    result: Promise.withResolvers<{ documentPath: string; row: ReadResult }>(),
    release: Promise.withResolvers<void>(),
  };
  const pending = vi
    .spyOn(replayOutbox, 'readReplayOutboxEntry')
    .mockImplementation(async (key) => {
      const row = await read(key);
      if (key.documentPath !== documentPath || !replayRead.armed) return row;
      replayRead.armed = false;
      replayRead.result.resolve({ documentPath: key.documentPath, row });
      await replayRead.release.promise;
      return row;
    });
  const saveCopy = recoveredEdits.saveRecoveredEdit;
  const closedPageKeep = {
    started: Promise.withResolvers<{ documentPath: string }>(),
    release: Promise.withResolvers<void>(),
  };
  let copies: { mockRestore: () => void } | undefined;
  const releaseHolds = () => {
    keeping.resolve();
    replayRead.release.resolve();
    closedPageKeep.release.resolve();
  };
  homeCleanup.push(releaseHolds);

  const home = homeAction()();
  try {
    expect(
      await Promise.race([prepared.promise, home]),
      'Home finished checking the pages',
    ).toEqual({ prepared: true });
    replayRead.armed = true;
    opened.sync();
    expect(
      await Promise.race([replayRead.result.promise, home]),
      'first sync reads while kept edits are saving',
    ).toEqual({ documentPath, row: null });
    keeping.resolve();
    await nextTurn(undefined, { signal });
    expect(location.pathname, 'Home is still waiting for the replay lookup').toBe(brainPath);

    vi.mocked(showRecoveryFailure).mockImplementationOnce(reportRecoveryFailure);
    copies = vi
      .spyOn(recoveredEdits, 'saveRecoveredEdit')
      .mockImplementation(async (scope, input) => {
        if (input.documentPath !== otherName) return saveCopy(scope, input);
        closedPageKeep.started.resolve({ documentPath: input.documentPath });
        await closedPageKeep.release.promise;
        return saveCopy(scope, input);
      });
    other.provider.document.getText('source').insert(0, 'second page draft');
    opened.pool.close(otherName);
    expect(
      await Promise.race([closedPageKeep.started.promise, home]),
      'closing the edited page starts keeping its edits',
    ).toEqual({ documentPath: otherName });

    replayRead.release.resolve();
    closedPageKeep.release.reject(new Error('IndexedDB write failed'));
    await home;
    expect(location.pathname, 'Home waits on the closed page whose edits were not kept').toBe(
      brainPath,
    );
    expect(currentRecoveryFailure()?.keepAgain, 'the closed page can be kept again').toBeTypeOf(
      'function',
    );
  } finally {
    releaseHolds();
    await home;
    await waitForPageReplay(opened.pool, signal);
    pending.mockRestore();
    saving.mockRestore();
    copies?.mockRestore();
  }
});

test('Home from a brain the user left during its replay lookup wait does not keep the shown brain’s unkept edits again', async ({
  signal,
}) => {
  const original = 'unchanged page';
  const { documentPath, brainPath, location, opened, homeAction } = await deviceHomeReplayPage(
    original,
    false,
  );
  const { getBrainScopeSignal, switchBrainScope } = await import('../lib/brain-scope');
  const { registerBrainSessionRecovery } = await import('../lib/brain-session-ended');
  const read = replayOutbox.readReplayOutboxEntry;
  type ReadResult = Awaited<ReturnType<typeof read>>;
  const keeping = Promise.withResolvers<void>();
  noteEditsBeingKept(keeping.promise, new AbortController().signal);
  const prepared = Promise.withResolvers<{ prepared: true }>();
  const prepare = opened.pool.prepareForNavigation.bind(opened.pool);
  const saving = vi
    .spyOn(opened.pool, 'prepareForNavigation')
    .mockImplementation(async (homeDeparture) => {
      await prepare(homeDeparture);
      prepared.resolve({ prepared: true });
    });
  const replayRead = {
    armed: false,
    result: Promise.withResolvers<{ documentPath: string; row: ReadResult }>(),
    release: Promise.withResolvers<void>(),
  };
  const pending = vi
    .spyOn(replayOutbox, 'readReplayOutboxEntry')
    .mockImplementation(async (key) => {
      const row = await read(key);
      if (key.documentPath !== documentPath || !replayRead.armed) return row;
      replayRead.armed = false;
      replayRead.result.resolve({ documentPath: key.documentPath, row });
      await replayRead.release.promise;
      return row;
    });
  const releaseHolds = () => {
    keeping.resolve();
    replayRead.release.resolve();
  };
  homeCleanup.push(releaseHolds);

  const home = homeAction()();
  try {
    expect(await Promise.race([prepared.promise, home]), 'Home finished checking the page').toEqual(
      { prepared: true },
    );
    replayRead.armed = true;
    opened.sync();
    expect(
      await Promise.race([replayRead.result.promise, home]),
      'first sync reads while kept edits are saving',
    ).toEqual({ documentPath, row: null });
    keeping.resolve();
    await nextTurn(undefined, { signal });
    expect(location.pathname, 'Home is still waiting for the replay lookup').toBe(brainPath);

    const shownBrainPath = `/this-device/brn_${randomUUID()}`;
    location.pathname = shownBrainPath;
    opened.leave();
    switchBrainScope({ brainPath: shownBrainPath });
    homeCleanup.push(registerBrainSessionRecovery({ save: async () => {}, resume: () => {} }));
    const keepShownBrainEditsAgain = vi.fn(async () => {});
    reportRecoveryFailure(new Y.Doc(), getBrainScopeSignal(), keepShownBrainEditsAgain);
    const shownFailure = currentRecoveryFailure();
    expect(shownFailure, 'the shown brain offers to keep its edits again').toMatchObject({
      retrying: false,
      retryFailed: false,
    });

    replayRead.release.resolve();
    await home;
    expect(
      keepShownBrainEditsAgain,
      'the left brain’s Home does not keep the shown brain’s edits again',
    ).not.toHaveBeenCalled();
    expect(currentRecoveryFailure(), 'the shown brain’s recovery controls are unchanged').toBe(
      shownFailure,
    );
  } finally {
    releaseHolds();
    await home;
    await waitForPageReplay(opened.pool, signal);
    pending.mockRestore();
    saving.mockRestore();
  }
});

for (const saved of ['edit', 'deletion'] as const) {
  test(`Home stays for a saved ${saved} that first sync finds while Home reads the page`, async ({
    signal,
  }) => {
    const original = 'saved page';
    const {
      documentPath,
      brainPath,
      location,
      opened,
      openPage,
      saveRestartEdit,
      serverSource,
      homeAction,
    } = await deviceHomeReplayPage(original, false);
    const expected = saved === 'edit' ? `${original} and a saved line` : '';
    const read = replayOutbox.readReplayOutboxEntry;
    type ReadResult = Awaited<ReturnType<typeof read>>;
    const homeRead = {
      armed: true,
      result: Promise.withResolvers<{ documentPath: string; row: ReadResult }>(),
      release: Promise.withResolvers<void>(),
    };
    const replayRead = {
      armed: false,
      result: Promise.withResolvers<{ documentPath: string; row: ReadResult }>(),
    };
    const pending = vi
      .spyOn(replayOutbox, 'readReplayOutboxEntry')
      .mockImplementation(async (key) => {
        const row = await read(key);
        if (key.documentPath !== documentPath) return row;
        if (homeRead.armed) {
          homeRead.armed = false;
          homeRead.result.resolve({ documentPath: key.documentPath, row });
          await homeRead.release.promise;
        } else if (replayRead.armed) {
          replayRead.armed = false;
          replayRead.result.resolve({ documentPath: key.documentPath, row });
        }
        return row;
      });
    homeCleanup.push(() => homeRead.release.resolve());

    const home = homeAction()();
    try {
      expect(
        await Promise.race([homeRead.result.promise, home]),
        'Home reads before the edit is stored',
      ).toEqual({ documentPath, row: null });
      await saveRestartEdit((source) =>
        saved === 'edit'
          ? source.insert(source.length, ' and a saved line')
          : source.delete(0, source.length),
      );
      expect(opened.entry.hasSynced).toBe(false);
      replayRead.armed = true;
      opened.sync();
      expect(
        await Promise.race([replayRead.result.promise, home]),
        'first sync finds the saved edit while Home reads',
      ).toEqual({ documentPath, row: expect.anything() });

      homeRead.release.resolve();
      await home;
      expect(location.pathname, 'Home stays while the saved edit is replaying').toBe(brainPath);
      await waitForPageReplay(opened.pool, signal);
      expect(opened.entry.provider.document.getText('source').toString()).toBe(expected);
      opened.acknowledgeUpdates();
      expect(serverSource.toString(), 'the peer receives the saved edit').toBe(expected);
      await homeAction()();
      expect(location.pathname).toBe('/this-device/');
    } finally {
      homeRead.release.resolve();
      await home;
      pending.mockRestore();
    }

    const reopened = await openPage();
    reopened.sync();
    await waitForPageReplay(reopened.pool, signal);
    expect(
      reopened.entry.provider.document.getText('source').toString(),
      'reopened page keeps the saved edit',
    ).toBe(expected);
  });
}

test('Home shows Waiting to sync when the replay lookup it waits on fails for an edit saved after its read', async ({
  signal,
}) => {
  const { toast, toastId } = await import('../lib/toast');
  const { documentPath, key, brainPath, location, opened, saveRestartEdit, homeAction } =
    await deviceHomeReplayPage('saved page', false);
  const read = replayOutbox.readReplayOutboxEntry;
  type ReadResult = Awaited<ReturnType<typeof read>>;
  const homeRead = {
    armed: true,
    result: Promise.withResolvers<{ documentPath: string; row: ReadResult }>(),
    release: Promise.withResolvers<void>(),
  };
  const replayRead = {
    armed: false,
    started: Promise.withResolvers<{ documentPath: string }>(),
    release: Promise.withResolvers<void>(),
  };
  const pending = vi
    .spyOn(replayOutbox, 'readReplayOutboxEntry')
    .mockImplementation(async (page) => {
      if (page.documentPath === documentPath && replayRead.armed) {
        replayRead.armed = false;
        replayRead.started.resolve({ documentPath: page.documentPath });
        await replayRead.release.promise;
        return read(page);
      }
      const row = await read(page);
      if (page.documentPath === documentPath && homeRead.armed) {
        homeRead.armed = false;
        homeRead.result.resolve({ documentPath: page.documentPath, row });
        await homeRead.release.promise;
      }
      return row;
    });
  const notices = vi.spyOn(toast, 'show');
  const releaseReads = () => {
    homeRead.release.resolve();
    replayRead.release.resolve();
  };
  homeCleanup.push(releaseReads);

  const home = homeAction()();
  try {
    expect(
      await Promise.race([homeRead.result.promise, home]),
      'Home reads before the edit is saved',
    ).toEqual({ documentPath, row: null });
    await saveRestartEdit((source) => source.insert(source.length, ' and a saved line'));
    replayRead.armed = true;
    opened.sync();
    expect(
      await Promise.race([replayRead.started.promise, home]),
      'first sync starts its replay lookup while Home reads',
    ).toEqual({ documentPath });

    homeRead.release.resolve();
    await nextTurn(undefined, { signal });
    expect(location.pathname, 'Home is waiting for the replay lookup').toBe(brainPath);
    replayRead.release.reject(new Error('IndexedDB read failed'));
    await home;
    expect(await read(key), 'the saved edit is still waiting to replay').not.toBeNull();
    expect(location.pathname, 'Home stays while the saved edit has not replayed').toBe(brainPath);
    const notice = notices.mock.calls
      .map(([shown]) => shown)
      .findLast((shown) => shown.id === toastId('project-admission-save-failed'));
    expect(
      { tone: notice?.tone, action: notice?.actions?.main?.kind },
      'Home shows Waiting to sync, not the device save failure',
    ).toEqual({ tone: 'info', action: 'retry' });
    await waitForPageReplay(opened.pool, signal);
    expect(
      opened.entry.provider.document.getText('source').toString(),
      'the restarted replay lookup applies the saved line',
    ).toBe('saved page and a saved line');
  } finally {
    releaseReads();
    await home;
    await waitForPageReplay(opened.pool, signal);
    pending.mockRestore();
    notices.mockRestore();
  }
});

test('Home stays on the brain when the replay lookup of an edit saved after its read fails while kept edits finish saving', async ({
  signal,
}) => {
  const { documentPath, key, brainPath, location, opened, saveRestartEdit, homeAction } =
    await deviceHomeReplayPage('saved page', false);
  const read = replayOutbox.readReplayOutboxEntry;
  const keeping = Promise.withResolvers<void>();
  noteEditsBeingKept(keeping.promise, new AbortController().signal);
  const prepared = Promise.withResolvers<{ prepared: true }>();
  const prepare = opened.pool.prepareForNavigation.bind(opened.pool);
  const saving = vi
    .spyOn(opened.pool, 'prepareForNavigation')
    .mockImplementation(async (homeDeparture) => {
      await prepare(homeDeparture);
      prepared.resolve({ prepared: true });
    });
  const replayRead = {
    armed: false,
    failed: Promise.withResolvers<{ documentPath: string }>(),
  };
  const pending = vi
    .spyOn(replayOutbox, 'readReplayOutboxEntry')
    .mockImplementation(async (page) => {
      if (page.documentPath !== documentPath || !replayRead.armed) return read(page);
      replayRead.armed = false;
      replayRead.failed.resolve({ documentPath: page.documentPath });
      throw new Error('IndexedDB read failed');
    });
  homeCleanup.push(() => keeping.resolve());

  const home = homeAction()();
  try {
    expect(await Promise.race([prepared.promise, home]), 'Home finished checking the page').toEqual(
      { prepared: true },
    );
    await saveRestartEdit((source) => source.insert(source.length, ' and a saved line'));
    replayRead.armed = true;
    opened.sync();
    expect(
      await Promise.race([replayRead.failed.promise, home]),
      'first sync replay lookup fails while kept edits are saving',
    ).toEqual({ documentPath });
    await waitForPageReplay(opened.pool, signal);
    expect(location.pathname, 'Home is still waiting for kept edits').toBe(brainPath);
    expect(opened.entry.provider.document.getText('source').toString()).toBe('saved page');

    keeping.resolve();
    await home;
    expect(await read(key), 'the saved edit is still waiting to replay').not.toBeNull();
    expect(location.pathname, 'Home stays while the saved edit has not replayed').toBe(brainPath);
    await waitForPageReplay(opened.pool, signal);
    expect(
      opened.entry.provider.document.getText('source').toString(),
      'the restarted replay lookup applies the saved line',
    ).toBe('saved page and a saved line');
  } finally {
    keeping.resolve();
    await home;
    await waitForPageReplay(opened.pool, signal);
    pending.mockRestore();
    saving.mockRestore();
  }
});

test('Home shows Waiting to sync when a replay lookup restarted during its read fails after an earlier lookup failed', async ({
  signal,
}) => {
  const { toast, toastId } = await import('../lib/toast');
  const { documentPath, key, brainPath, location, opened, saveRestartEdit, homeAction } =
    await deviceHomeReplayPage('saved page', false);
  const read = replayOutbox.readReplayOutboxEntry;
  type Page = Parameters<typeof read>[0];
  type ReadResult = Awaited<ReturnType<typeof read>>;
  const nextReads: ((page: Page) => Promise<ReadResult>)[] = [];
  const pending = vi.spyOn(replayOutbox, 'readReplayOutboxEntry').mockImplementation((page) => {
    const next = page.documentPath === documentPath ? nextReads.shift() : undefined;
    return next === undefined ? read(page) : next(page);
  });
  const notices = vi.spyOn(toast, 'show');
  const releaseHomeRead = Promise.withResolvers<void>();
  const failRestartedLookup = Promise.withResolvers<void>();
  const releaseReads = () => {
    releaseHomeRead.resolve();
    failRestartedLookup.resolve();
  };
  homeCleanup.push(releaseReads);

  const firstLookupFailed = Promise.withResolvers<{ documentPath: string }>();
  nextReads.push(async (page) => {
    firstLookupFailed.resolve({ documentPath: page.documentPath });
    throw new Error('IndexedDB read failed');
  });
  opened.sync();
  expect(await firstLookupFailed.promise, 'the first sync replay lookup fails').toEqual({
    documentPath,
  });
  await waitForPageReplay(opened.pool, signal);

  const homeRead = Promise.withResolvers<{ documentPath: string; row: ReadResult }>();
  nextReads.push(async (page) => {
    const row = await read(page);
    homeRead.resolve({ documentPath: page.documentPath, row });
    await releaseHomeRead.promise;
    return row;
  });
  const home = homeAction()();
  let otherSave: Promise<unknown> = Promise.resolve();
  try {
    expect(
      await Promise.race([homeRead.promise, home]),
      'Home reads before the edit is saved',
    ).toEqual({ documentPath, row: null });
    await saveRestartEdit((source) => source.insert(source.length, ' and a saved line'));
    const restartedLookup = Promise.withResolvers<{ documentPath: string }>();
    nextReads.push(read, async (page) => {
      restartedLookup.resolve({ documentPath: page.documentPath });
      await failRestartedLookup.promise;
      throw new Error('IndexedDB read failed');
    });
    otherSave = opened.pool.prepareForNavigation().then(
      () => 'saved',
      (error: unknown) => error,
    );
    expect(
      await Promise.race([restartedLookup.promise, home]),
      'a save without a departure reads the row and restarts the replay lookup while Home reads',
    ).toEqual({ documentPath });

    releaseHomeRead.resolve();
    failRestartedLookup.resolve();
    await home;
    expect(await read(key), 'the saved edit is still waiting to replay').not.toBeNull();
    expect(location.pathname, 'Home stays while the saved edit has not replayed').toBe(brainPath);
    const notice = notices.mock.calls
      .map(([shown]) => shown)
      .findLast((shown) => shown.id === toastId('project-admission-save-failed'));
    expect(
      { tone: notice?.tone, action: notice?.actions?.main?.kind },
      'Home shows Waiting to sync, not the device save failure',
    ).toEqual({ tone: 'info', action: 'retry' });
    await waitForPageReplay(opened.pool, signal);
    expect(
      opened.entry.provider.document.getText('source').toString(),
      'the restarted replay lookup applies the saved line',
    ).toBe('saved page and a saved line');
  } finally {
    releaseReads();
    await home;
    await otherSave;
    await waitForPageReplay(opened.pool, signal);
    pending.mockRestore();
    notices.mockRestore();
  }
});

for (const saved of ['edit', 'deletion'] as const) {
  test(`Home stays for a saved ${saved} whose first-sync claim fails while Home checks another page`, async ({
    signal,
  }) => {
    const { toast, toastId } = await import('../lib/toast');
    const original = 'saved page';
    const {
      documentPath,
      key,
      brainPath,
      location,
      opened,
      openPage,
      saveRestartEdit,
      serverSource,
      homeAction,
    } = await deviceHomeReplayPage(original, false);
    const expected = saved === 'edit' ? `${original} and a saved line` : '';
    const otherName = randomUUID();
    expect(opened.pool.open(otherName)?.kind).toBe('active');
    const read = replayOutbox.readReplayOutboxEntry;
    type ReadResult = Awaited<ReturnType<typeof read>>;
    const homeRead = Promise.withResolvers<{ documentPath: string; row: ReadResult }>();
    let homeReadSeen = false;
    const otherRead = {
      started: Promise.withResolvers<{ documentPath: string }>(),
      release: Promise.withResolvers<void>(),
    };
    const reads = vi
      .spyOn(replayOutbox, 'readReplayOutboxEntry')
      .mockImplementation(async (page) => {
        if (page.documentPath === otherName) {
          otherRead.started.resolve({ documentPath: page.documentPath });
          await otherRead.release.promise;
          return read(page);
        }
        const row = await read(page);
        if (page.documentPath === documentPath && !homeReadSeen) {
          homeReadSeen = true;
          homeRead.resolve({ documentPath: page.documentPath, row });
        }
        return row;
      });
    const consume = replayOutbox.consumeReplayOutboxEntry;
    const claim = { armed: true, failed: Promise.withResolvers<{ documentPath: string }>() };
    const claims = vi
      .spyOn(replayOutbox, 'consumeReplayOutboxEntry')
      .mockImplementation(async (row) => {
        if (row.documentPath !== documentPath || !claim.armed) return consume(row);
        claim.armed = false;
        claim.failed.resolve({ documentPath: row.documentPath });
        throw new Error('IndexedDB claim failed');
      });
    const notices = vi.spyOn(toast, 'show');
    homeCleanup.push(() => otherRead.release.resolve());

    const home = homeAction()();
    try {
      expect(
        await Promise.race([homeRead.promise, home]),
        'Home reads the page before the edit is stored',
      ).toEqual({ documentPath, row: null });
      expect(
        await Promise.race([otherRead.started.promise, home]),
        'Home is still checking the other page',
      ).toEqual({ documentPath: otherName });
      await saveRestartEdit((source) =>
        saved === 'edit'
          ? source.insert(source.length, ' and a saved line')
          : source.delete(0, source.length),
      );
      expect(opened.entry.hasSynced).toBe(false);
      opened.sync();
      expect(
        await Promise.race([claim.failed.promise, home]),
        'first sync finds the saved edit and its claim fails',
      ).toEqual({ documentPath });
      await waitForPageReplay(opened.pool, signal);
      expect(await read(key), 'the saved edit is still in the outbox').not.toBeNull();
      expect(opened.entry.provider.document.getText('source').toString()).toBe(original);

      otherRead.release.resolve();
      await home;
      expect(location.pathname, 'Home stays while the saved edit has not replayed').toBe(brainPath);
      const notice = notices.mock.calls
        .map(([shown]) => shown)
        .findLast((shown) => shown.id === toastId('project-admission-save-failed'));
      expect(
        { tone: notice?.tone, action: notice?.actions?.main?.kind },
        'Home shows Waiting to sync, not the device save failure',
      ).toEqual({ tone: 'info', action: 'retry' });
      await waitForPageReplay(opened.pool, signal);
      expect(
        opened.entry.provider.document.getText('source').toString(),
        'the retried claim applies the saved edit once storage answers',
      ).toBe(expected);
      expect(await read(key), 'the retried claim takes the row').toBeNull();
      opened.acknowledgeUpdates();
      expect(serverSource.toString(), 'the peer receives the saved edit').toBe(expected);
      await homeAction()();
      expect(location.pathname).toBe('/this-device/');
    } finally {
      otherRead.release.resolve();
      await home;
      reads.mockRestore();
      claims.mockRestore();
      notices.mockRestore();
    }

    const reopened = await openPage();
    reopened.sync();
    await waitForPageReplay(reopened.pool, signal);
    expect(
      reopened.entry.provider.document.getText('source').toString(),
      'reopened page keeps the saved edit',
    ).toBe(expected);
  });
}

test('a page leaves a saved edit another window claimed during its first sync, and Home leaves', async ({
  signal,
}) => {
  const original = 'saved page';
  const { key, location, opened, saveRestartEdit, homeAction } = await deviceHomeReplayPage(
    original,
    false,
  );
  await saveRestartEdit((source) => source.insert(source.length, ' and a saved line'));
  const consume = replayOutbox.consumeReplayOutboxEntry;
  const claimed = Promise.withResolvers<{ otherWindow: boolean; thisWindow: boolean }>();
  const claims = vi
    .spyOn(replayOutbox, 'consumeReplayOutboxEntry')
    .mockImplementationOnce(async (row) => {
      const otherWindow = await consume(row);
      const thisWindow = await consume(row);
      claimed.resolve({ otherWindow, thisWindow });
      return thisWindow;
    });
  try {
    opened.sync();
    expect(await claimed.promise, 'another window wins the claim').toEqual({
      otherWindow: true,
      thisWindow: false,
    });
    await waitForPageReplay(opened.pool, signal);
    expect(await readReplayOutboxEntry(key)).toBeNull();
    expect(
      opened.entry.provider.document.getText('source').toString(),
      'this page does not replay the edit the other window claimed',
    ).toBe(original);
    await homeAction()();
    expect(location.pathname, 'Home leaves; the other window owns that replay').toBe(
      '/this-device/',
    );
    expect(opened.pool.hasPendingReplay()).toBe(false);
  } finally {
    claims.mockRestore();
  }
});

test('Home retries a buffered saved edit whose claim failed, and leaves once it replays', async ({
  signal,
}) => {
  const original = 'saved page';
  const expected = `${original} and a buffered line`;
  const {
    documentPath,
    key,
    brainPath,
    location,
    opened,
    saveRestartEdit,
    serverSource,
    homeAction,
  } = await deviceHomeReplayPage(original, false);
  await saveRestartEdit((source) => source.insert(source.length, ' and a buffered line'));
  const stored = await readReplayOutboxEntry(key);
  if (stored === null) throw new Error('Expected a durable restart edit');
  opened.pool.__test_seedBufferedUpdate(documentPath, stored.delta, {
    fullState: stored.fullState,
    durable: true,
  });
  const consume = replayOutbox.consumeReplayOutboxEntry;
  const claim = { armed: true, failed: Promise.withResolvers<{ documentPath: string }>() };
  const claims = vi
    .spyOn(replayOutbox, 'consumeReplayOutboxEntry')
    .mockImplementation(async (row) => {
      if (row.documentPath !== documentPath || !claim.armed) return consume(row);
      claim.armed = false;
      claim.failed.resolve({ documentPath: row.documentPath });
      throw new Error('IndexedDB claim failed');
    });
  try {
    opened.sync();
    expect(await claim.failed.promise, 'the buffered edit claim fails').toEqual({ documentPath });
    await waitForPageReplay(opened.pool, signal);
    expect(opened.pool.__test_hasBufferedUpdate(documentPath), 'the edit is still buffered').toBe(
      true,
    );
    expect(opened.entry.provider.document.getText('source').toString()).toBe(original);

    await homeAction()();
    expect(location.pathname, 'Home stays while the buffered edit has not replayed').toBe(
      brainPath,
    );
    await waitForPageReplay(opened.pool, signal);
    expect(
      opened.entry.provider.document.getText('source').toString(),
      'the refusal retries the buffered edit',
    ).toBe(expected);
    expect(opened.pool.__test_hasBufferedUpdate(documentPath)).toBe(false);
    opened.acknowledgeUpdates();
    expect(serverSource.toString(), 'the peer receives the buffered edit').toBe(expected);
    await homeAction()();
    expect(location.pathname).toBe('/this-device/');
  } finally {
    claims.mockRestore();
  }
});

interface StalledReplayClaim {
  readonly claim: Promise<boolean>;
  readonly expire: () => void;
  readonly release: () => void;
}

interface QueuedReplayClaim {
  readonly claim: Promise<boolean>;
  readonly expire: () => void;
  readonly settled: () => boolean;
  readonly aborted: () => boolean;
  readonly release: (end: 'commit' | 'abort') => Promise<void>;
}

interface DeliveredReplayClaim {
  readonly took: boolean;
  readonly deliver: () => void;
}

type ReplayClaimPlan =
  | { readonly kind: 'abort'; readonly done: PromiseWithResolvers<'aborted' | 'claimed'> }
  | { readonly kind: 'stall'; readonly held: PromiseWithResolvers<StalledReplayClaim> }
  | {
      readonly kind: 'queue';
      readonly behindOtherWindow: boolean;
      readonly committing: boolean;
      readonly held: PromiseWithResolvers<QueuedReplayClaim>;
    }
  | { readonly kind: 'deliver'; readonly held: PromiseWithResolvers<DeliveredReplayClaim> };

async function blockOutboxWrites(documentPath: string) {
  const names = (await indexedDB.databases())
    .map((database) => database.name ?? '')
    .filter((name) => name.includes('replay-outbox-v1') && name.endsWith(documentPath));
  const [name] = names;
  if (names.length !== 1 || name === undefined)
    throw new Error(`Expected one replay outbox for ${documentPath}, found ${names.length}`);
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const blocker = database.transaction('entry', 'readwrite');
  const running = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  blocker.addEventListener('complete', () => finished.resolve(), { once: true });
  let releasing = false;
  const spin = () => {
    const request = blocker.objectStore('entry').count();
    request.onsuccess = () => {
      running.resolve();
      if (!releasing) spin();
    };
  };
  spin();
  await running.promise;
  return async () => {
    releasing = true;
    await finished.promise;
    database.close();
  };
}

function controlReplayClaims(documentPath: string) {
  const consume = replayOutbox.consumeReplayOutboxEntry;
  const listDatabases = indexedDB.databases.bind(indexedDB);
  const deleteRow = IDBObjectStore.prototype.delete;
  const abortTransaction = IDBTransaction.prototype.abort;
  const committing = new Set<IDBTransaction>();
  const aborts = vi.spyOn(IDBTransaction.prototype, 'abort').mockImplementation(function (
    this: IDBTransaction,
  ) {
    if (committing.has(this))
      throw new DOMException('The claim is committing', 'InvalidStateError');
    abortTransaction.call(this);
  });
  const plans: ReplayClaimPlan[] = [];
  const admissions: IDBTransaction[] = [];
  const admitted: PromiseWithResolvers<IDBTransaction>[] = [];
  const releases: (() => void)[] = [];
  let outboxDeletesToAbort = 0;
  let claims = 0;
  const deletes = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (
    this: IDBObjectStore,
    query: IDBValidKey | IDBKeyRange,
  ) {
    const request = deleteRow.call(this, query);
    const database = this.transaction.db.name;
    if (!database.includes('replay-outbox-v1') || !database.endsWith(documentPath)) return request;
    admissions.push(this.transaction);
    admitted.shift()?.resolve(this.transaction);
    if (outboxDeletesToAbort > 0) {
      outboxDeletesToAbort -= 1;
      this.transaction.abort();
    }
    return request;
  });
  const nextAdmission = () => {
    const next = Promise.withResolvers<IDBTransaction>();
    admitted.push(next);
    return next.promise;
  };
  const armedTimeout = (start: () => Promise<boolean>) => {
    let expire: (() => void) | undefined;
    let delay: number | undefined;
    const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce(((
      callback: () => void,
      ms?: number,
    ) => {
      expire = callback;
      delay = ms;
      return 0;
    }) as unknown as typeof setTimeout);
    const claim = start();
    timers.mockRestore();
    claim.catch(() => {});
    if (expire === undefined || delay !== replayOutbox.REPLAY_OUTBOX_TIMEOUT_MS)
      throw new Error('Expected the claim to arm the replay outbox timeout');
    return { claim, expire };
  };
  const consumes = vi
    .spyOn(replayOutbox, 'consumeReplayOutboxEntry')
    .mockImplementation(async (row, ...rest) => {
      if (row.documentPath !== documentPath) return consume(row, ...rest);
      claims += 1;
      const plan = plans.shift();
      if (plan === undefined) return consume(row, ...rest);
      if (plan.kind === 'abort') {
        outboxDeletesToAbort += 1;
        const claim = consume(row, ...rest);
        claim.then(
          () => plan.done.resolve('claimed'),
          () => plan.done.resolve('aborted'),
        );
        return claim;
      }
      if (plan.kind === 'deliver') {
        const took = await consume(row, ...rest);
        const deliver = Promise.withResolvers<void>();
        releases.push(() => deliver.resolve());
        plan.held.resolve({ took, deliver: () => deliver.resolve() });
        await deliver.promise;
        return took;
      }
      if (plan.kind === 'stall') {
        const gate = Promise.withResolvers<void>();
        releases.push(() => gate.resolve());
        const databases = vi.spyOn(indexedDB, 'databases').mockImplementationOnce(async () => {
          await gate.promise;
          return listDatabases();
        });
        const { claim, expire } = armedTimeout(() => consume(row, ...rest));
        databases.mockRestore();
        plan.held.resolve({ claim, expire, release: () => gate.resolve() });
        return claim;
      }
      const unblock = await blockOutboxWrites(documentPath);
      releases.push(() => void unblock());
      if (plan.behindOtherWindow) {
        const otherAdmitted = nextAdmission();
        void consume(row);
        await otherAdmitted;
      }
      const ownAdmission = nextAdmission();
      const { claim, expire } = armedTimeout(() => consume(row, ...rest));
      const transaction = await ownAdmission;
      if (plan.committing) committing.add(transaction);
      let settled = false;
      let wasAborted = false;
      transaction.addEventListener('complete', () => (settled = true), { once: true });
      transaction.addEventListener(
        'abort',
        () => {
          settled = true;
          wasAborted = true;
        },
        { once: true },
      );
      plan.held.resolve({
        claim,
        expire,
        settled: () => settled,
        aborted: () => wasAborted,
        release: async (end) => {
          if (end === 'abort') abortTransaction.call(transaction);
          await unblock();
        },
      });
      return claim;
    });
  homeCleanup.push(() => {
    for (const release of releases) release();
    consumes.mockRestore();
    deletes.mockRestore();
    aborts.mockRestore();
  });
  return {
    abortNext() {
      const done = Promise.withResolvers<'aborted' | 'claimed'>();
      plans.push({ kind: 'abort', done });
      return done.promise;
    },
    stallNext() {
      const held = Promise.withResolvers<StalledReplayClaim>();
      plans.push({ kind: 'stall', held });
      return held.promise;
    },
    queueNext({
      behindOtherWindow = false,
      committing = false,
    }: {
      behindOtherWindow?: boolean;
      committing?: boolean;
    } = {}) {
      const held = Promise.withResolvers<QueuedReplayClaim>();
      plans.push({ kind: 'queue', behindOtherWindow, committing, held });
      return held.promise;
    },
    deliverNextLate() {
      const held = Promise.withResolvers<DeliveredReplayClaim>();
      plans.push({ kind: 'deliver', held });
      return held.promise;
    },
    claims: () => claims,
    admissions: () => admissions.length,
  };
}

function recoveryEventsFor(documentPath: string) {
  const warnings = vi.spyOn(console, 'warn');
  homeCleanup.push(() => warnings.mockRestore());
  return (event: string) =>
    warnings.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as Record<string, string | number | undefined>)
      .filter((parsed) => parsed.event === event && parsed.documentPath === documentPath);
}

async function waitingToSyncShown(
  notices: MockInstance<typeof import('../lib/toast')['toast']['show']>,
) {
  const { toastId } = await import('../lib/toast');
  const notice = notices.mock.calls
    .map(([shown]) => shown)
    .findLast((shown) => shown.id === toastId('project-admission-save-failed'));
  return { tone: notice?.tone, action: notice?.actions?.main?.kind };
}

test('Home stays while a retried claim of a saved deletion is committing after it timed out, and leaves once it replays', async ({
  signal,
}) => {
  const { toast } = await import('../lib/toast');
  const original = 'saved page';
  const {
    documentPath,
    key,
    brainPath,
    location,
    opened,
    openPage,
    saveRestartEdit,
    serverSource,
    homeAction,
  } = await deviceHomeReplayPage(original, false);
  await saveRestartEdit((source) => source.delete(0, source.length));
  const claims = controlReplayClaims(documentPath);
  const firstAborted = claims.abortNext();
  const retried = claims.queueNext({ committing: true });
  const notices = vi.spyOn(toast, 'show');
  homeCleanup.push(() => notices.mockRestore());

  opened.sync();
  expect(await firstAborted, 'the first claim aborts').toBe('aborted');
  await waitForPageReplay(opened.pool, signal);
  expect(
    await readReplayOutboxEntry(key),
    'the aborted claim leaves the saved deletion',
  ).not.toBeNull();
  expect(opened.entry.provider.document.getText('source').toString()).toBe(original);

  await homeAction()();
  expect(location.pathname, 'Home stays while the saved deletion has not replayed').toBe(brainPath);
  const retry = await retried;
  expect(claims.claims(), 'the refused Home retries the claim').toBe(2);
  retry.expire();
  await expect(retry.claim, 'the retried claim times out').rejects.toBeInstanceOf(
    replayOutbox.ReplayOutboxTimeoutError,
  );

  await homeAction()();
  expect(location.pathname, 'Home stays while the timed-out claim is unsettled').toBe(brainPath);
  expect(await waitingToSyncShown(notices), 'Home shows Waiting to sync').toEqual({
    tone: 'info',
    action: 'retry',
  });
  expect(retry.settled(), 'the committing claim is still unsettled').toBe(false);
  expect(claims.claims(), 'no other claim starts while the committing claim is unsettled').toBe(2);
  expect(opened.entry.provider.document.getText('source').toString()).toBe(original);

  await retry.release('commit');
  await waitForPageReplay(opened.pool, signal);
  expect(await readReplayOutboxEntry(key), 'the timed-out claim commits').toBeNull();
  expect(
    opened.entry.provider.document.getText('source').toString(),
    'the page replays the deletion its timed-out claim took',
  ).toBe('');
  opened.acknowledgeUpdates();
  expect(serverSource.toString(), 'the peer receives the deletion').toBe('');
  await homeAction()();
  expect(location.pathname).toBe('/this-device/');

  const reopened = await openPage();
  reopened.sync();
  await waitForPageReplay(reopened.pool, signal);
  expect(
    reopened.entry.provider.document.getText('source').toString(),
    'the reopened page keeps the deletion',
  ).toBe('');
});

for (const late of ['commits', 'is taken by another window', 'aborts'] as const) {
  test(`a saved deletion whose first claim times out while committing and then ${late} is never left behind by Home`, async ({
    signal,
  }) => {
    const { toast } = await import('../lib/toast');
    const original = 'saved page';
    const {
      documentPath,
      key,
      brainPath,
      location,
      opened,
      openPage,
      saveRestartEdit,
      serverSource,
      homeAction,
    } = await deviceHomeReplayPage(original, false);
    await saveRestartEdit((source) => source.delete(0, source.length));
    const claims = controlReplayClaims(documentPath);
    const first = claims.queueNext({
      behindOtherWindow: late === 'is taken by another window',
      committing: true,
    });
    const notices = vi.spyOn(toast, 'show');
    homeCleanup.push(() => notices.mockRestore());

    opened.sync();
    const claim = await first;
    claim.expire();
    await expect(claim.claim, 'the first claim times out').rejects.toBeInstanceOf(
      replayOutbox.ReplayOutboxTimeoutError,
    );

    for (const attempt of ['Home', 'Home again']) {
      await homeAction()();
      expect(location.pathname, `${attempt} stays while the claim outcome is unknown`).toBe(
        brainPath,
      );
      expect(await waitingToSyncShown(notices), `${attempt} shows Waiting to sync`).toEqual({
        tone: 'info',
        action: 'retry',
      });
    }
    expect(claim.settled(), 'the committing claim is still unsettled').toBe(false);
    expect(claims.claims(), 'no second claim starts while the claim is committing').toBe(1);
    expect(
      opened.pool.localEditsAwaitServer(opened.entry.provider),
      'held writes wait while the claim can still change the page',
    ).toBe(true);
    expect(opened.pool.hasPendingReplay(), 'the replay is still pending').toBe(true);

    await claim.release(late === 'aborts' ? 'abort' : 'commit');
    await waitForPageReplay(opened.pool, signal);
    const replays = late !== 'is taken by another window';
    const expected = replays ? '' : original;
    if (late === 'aborts') {
      expect(await readReplayOutboxEntry(key), 'the aborted claim leaves the row').not.toBeNull();
      await homeAction()();
      expect(location.pathname, 'Home stays while the deletion has not replayed').toBe(brainPath);
      await waitForPageReplay(opened.pool, signal);
    }
    expect(await readReplayOutboxEntry(key)).toBeNull();
    expect(
      opened.entry.provider.document.getText('source').toString(),
      replays ? 'the page replays the claimed deletion' : 'the page leaves it to the other window',
    ).toBe(expected);
    expect(
      claims.claims(),
      late === 'aborts' ? 'the refused Home retries the aborted claim once' : 'one claim ran',
    ).toBe(late === 'aborts' ? 2 : 1);
    opened.acknowledgeUpdates();
    expect(serverSource.toString()).toBe(expected);
    expect(
      opened.pool.localEditsAwaitServer(opened.entry.provider),
      'held writes go once the outcome is known',
    ).toBe(false);
    await homeAction()();
    expect(location.pathname).toBe('/this-device/');
    expect(opened.pool.hasPendingReplay()).toBe(false);

    if (replays) {
      const reopened = await openPage();
      reopened.sync();
      await waitForPageReplay(reopened.pool, signal);
      expect(
        reopened.entry.provider.document.getText('source').toString(),
        'the reopened page keeps the deletion',
      ).toBe('');
    }
  });
}

test('a claim of a saved deletion that times out while waiting for its transaction is withdrawn, and Home retries it', async ({
  signal,
}) => {
  const { toast } = await import('../lib/toast');
  const original = 'saved page';
  const {
    documentPath,
    key,
    brainPath,
    location,
    opened,
    openPage,
    saveRestartEdit,
    serverSource,
    homeAction,
  } = await deviceHomeReplayPage(original, false);
  await saveRestartEdit((source) => source.delete(0, source.length));
  const claims = controlReplayClaims(documentPath);
  const first = claims.queueNext();
  const retried = claims.queueNext();
  const notices = vi.spyOn(toast, 'show');
  homeCleanup.push(() => notices.mockRestore());

  opened.sync();
  const queued = await first;
  queued.expire();
  await expect(queued.claim, 'the first claim times out').rejects.toBeInstanceOf(
    replayOutbox.ReplayOutboxTimeoutError,
  );
  await vi.waitFor(() =>
    expect(queued.aborted(), 'the timed-out claim is withdrawn before it runs').toBe(true),
  );
  await queued.release('commit');
  expect(await readReplayOutboxEntry(key), 'the withdrawn claim leaves the row').not.toBeNull();
  expect(opened.entry.provider.document.getText('source').toString()).toBe(original);

  await homeAction()();
  expect(location.pathname, 'Home stays while the saved deletion has not replayed').toBe(brainPath);
  expect(await waitingToSyncShown(notices), 'Home shows Waiting to sync').toEqual({
    tone: 'info',
    action: 'retry',
  });
  const retry = await retried;
  expect(claims.claims(), "Home's refusal retries the withdrawn claim").toBe(2);
  await retry.release('commit');
  await waitForPageReplay(opened.pool, signal);
  expect(
    opened.entry.provider.document.getText('source').toString(),
    'the retried claim replays the deletion',
  ).toBe('');
  expect(await readReplayOutboxEntry(key)).toBeNull();
  opened.acknowledgeUpdates();
  expect(serverSource.toString(), 'the peer receives the deletion').toBe('');
  await homeAction()();
  expect(location.pathname).toBe('/this-device/');

  const reopened = await openPage();
  reopened.sync();
  await waitForPageReplay(reopened.pool, signal);
  expect(
    reopened.entry.provider.document.getText('source').toString(),
    'the reopened page keeps the deletion',
  ).toBe('');
});

test('a claim of a saved deletion that times out before its transaction starts is withdrawn, and Home retries it', async ({
  signal,
}) => {
  const { toast } = await import('../lib/toast');
  const original = 'saved page';
  const {
    documentPath,
    key,
    brainPath,
    location,
    opened,
    openPage,
    saveRestartEdit,
    serverSource,
    homeAction,
  } = await deviceHomeReplayPage(original, false);
  await saveRestartEdit((source) => source.delete(0, source.length));
  const claims = controlReplayClaims(documentPath);
  const first = claims.stallNext();
  const notices = vi.spyOn(toast, 'show');
  homeCleanup.push(() => notices.mockRestore());
  const recoveryEvents = recoveryEventsFor(documentPath);

  opened.sync();
  const stalled = await first;
  stalled.expire();
  const timedOut = await stalled.claim.then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!(timedOut instanceof replayOutbox.ReplayOutboxTimeoutError))
    throw new Error(`Expected the first claim to time out, got ${String(timedOut)}`);
  await vi.waitFor(() =>
    expect(
      recoveryEvents('ok-buffer-replay-outbox-consume-failed').map((event) => event.failureKind),
      'the timeout is reported when it happens',
    ).toEqual(['timeout']),
  );
  expect(claims.admissions(), 'the stalled claim never reached its transaction').toBe(0);
  expect(
    opened.pool.localEditsAwaitServer(opened.entry.provider),
    'held writes wait while the saved deletion has not replayed',
  ).toBe(true);

  await homeAction()();
  expect(location.pathname, 'Home stays while the saved deletion has not replayed').toBe(brainPath);
  expect(await waitingToSyncShown(notices), 'Home shows Waiting to sync').toEqual({
    tone: 'info',
    action: 'retry',
  });
  await vi.waitFor(() =>
    expect(claims.claims(), "Home's refusal retries the withdrawn claim").toBe(2),
  );
  await waitForPageReplay(opened.pool, signal);
  expect(
    opened.entry.provider.document.getText('source').toString(),
    'the retried claim replays the deletion',
  ).toBe('');
  expect(await readReplayOutboxEntry(key)).toBeNull();
  opened.acknowledgeUpdates();
  expect(serverSource.toString(), 'the peer receives the deletion').toBe('');
  expect(opened.pool.localEditsAwaitServer(opened.entry.provider)).toBe(false);

  await saveRestartEdit((source) => source.insert(0, 'a later saved line'));
  const admissionsBeforeRelease = claims.admissions();
  stalled.release();
  expect(await timedOut.outcome, 'the withdrawn claim ends without taking a row').toBe(false);
  expect(claims.admissions(), 'the withdrawn claim never starts its transaction').toBe(
    admissionsBeforeRelease,
  );
  expect(
    await readReplayOutboxEntry(key),
    'the withdrawn claim does not take a row saved after it was withdrawn',
  ).not.toBeNull();
  expect(opened.pool.peek(documentPath), 'the page is still open').toBe(opened.entry);

  const reopened = await openPage();
  reopened.sync();
  await waitForPageReplay(reopened.pool, signal);
  expect(reopened.entry.provider.document.getText('source').toString()).toBe('a later saved line');
});

for (const claim of ['first', 'retried'] as const) {
  for (const closed of ['after its transaction is admitted', 'after it commits'] as const) {
    test(`a page closed while its ${claim} claim of a saved deletion is ${closed === 'after it commits' ? 'committed but not yet applied' : 'admitted but not committed'} keeps the deletion for the reopened page`, async ({
      signal,
    }) => {
      const original = 'saved page';
      const {
        documentPath,
        key,
        brainPath,
        location,
        opened,
        openPage,
        saveRestartEdit,
        homeAction,
      } = await deviceHomeReplayPage(original, false);
      await saveRestartEdit((source) => source.delete(0, source.length));
      const claims = controlReplayClaims(documentPath);
      const recoveryEvents = recoveryEventsFor(documentPath);
      const firstAborted = claim === 'retried' ? claims.abortNext() : undefined;
      const queued =
        closed === 'after its transaction is admitted' ? claims.queueNext() : undefined;
      const delivered = closed === 'after it commits' ? claims.deliverNextLate() : undefined;

      opened.sync();
      if (firstAborted !== undefined) {
        expect(await firstAborted, 'the first claim aborts').toBe('aborted');
        await waitForPageReplay(opened.pool, signal);
        await homeAction()();
        expect(location.pathname, 'Home stays and retries the claim').toBe(brainPath);
      }
      if (queued !== undefined) {
        const held = await queued;
        expect(held.settled(), 'the claim is admitted and not yet committed').toBe(false);
        opened.pool.close(documentPath);
        expect(opened.pool.peek(documentPath), 'the page is closed').toBeNull();
        await held.release('commit');
      }
      if (delivered !== undefined) {
        const held = await delivered;
        expect(held.took, 'the claim took the row').toBe(true);
        expect(await readReplayOutboxEntry(key), 'the claim has committed').toBeNull();
        expect(
          opened.entry.provider.document.getText('source').toString(),
          'the page has not applied the deletion yet',
        ).toBe(original);
        opened.pool.close(documentPath);
        expect(opened.pool.peek(documentPath), 'the page is closed').toBeNull();
        held.deliver();
      }
      await waitForPageReplay(opened.pool, signal);
      expect(claims.claims(), 'the order ran with the intended claims').toBe(
        claim === 'retried' ? 2 : 1,
      );
      expect(
        recoveryEvents('ok-buffer-replay-abandoned').map((event) => event.reason),
        'the claim reached the page after it was closed',
      ).toEqual(['entry-replaced-during-consume']);
      expect(
        await readReplayOutboxEntry(key),
        'the deletion the closed page claimed is kept for the reopened page',
      ).not.toBeNull();

      const reopened = await openPage();
      reopened.sync();
      await waitForPageReplay(reopened.pool, signal);
      expect(
        reopened.entry.provider.document.getText('source').toString(),
        'the reopened page applies the deletion',
      ).toBe('');
      reopened.acknowledgeUpdates();
    });
  }
}

test('a page closed before its claim of a saved deletion is admitted leaves the deletion for the reopened page', async ({
  signal,
}) => {
  const original = 'saved page';
  const { documentPath, key, opened, openPage, saveRestartEdit } = await deviceHomeReplayPage(
    original,
    false,
  );
  await saveRestartEdit((source) => source.delete(0, source.length));
  const claims = controlReplayClaims(documentPath);
  const recoveryEvents = recoveryEventsFor(documentPath);
  const first = claims.stallNext();

  opened.sync();
  const stalled = await first;
  opened.pool.close(documentPath);
  expect(opened.pool.peek(documentPath), 'the page is closed').toBeNull();
  stalled.release();
  await waitForPageReplay(opened.pool, signal);
  expect(claims.admissions(), 'the closed page never admits its claim').toBe(0);
  expect(
    await readReplayOutboxEntry(key),
    'the closed page does not take the saved deletion',
  ).not.toBeNull();
  expect(
    recoveryEvents('ok-buffer-replay-abandoned').map((event) => event.reason),
    'the closed page reports that it left the deletion unclaimed',
  ).toEqual(['entry-replaced-without-claim']);

  const reopened = await openPage();
  reopened.sync();
  await waitForPageReplay(reopened.pool, signal);
  expect(
    reopened.entry.provider.document.getText('source').toString(),
    'the reopened page replays the deletion',
  ).toBe('');
});

type ReplayPage = Awaited<ReturnType<typeof deviceHomeReplayPage>>;

async function anotherWindowSaves(
  page: ReplayPage,
  edit: (source: Y.Text, doc: Y.Doc) => void,
  lineage?: string,
): Promise<{ delta: Uint8Array; fullState: Uint8Array }> {
  const other = new Y.Doc();
  const baseline =
    lineage === undefined ? Y.encodeStateVector(page.server) : Y.encodeStateVector(new Y.Doc());
  if (lineage === undefined) Y.applyUpdate(other, Y.encodeStateAsUpdate(page.server));
  else {
    other.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, lineage);
    other.getText('source').insert(0, 'another document');
  }
  edit(other.getText('source'), other);
  await captureRestartEdits(
    { namespace: null, storageScope: page.storageScope },
    page.documentPath,
    page.key.branch,
    undefined,
    other,
    baseline,
    1024 * 1024,
  );
  const saved = {
    delta: Y.encodeStateAsUpdate(other, baseline),
    fullState: Y.encodeStateAsUpdate(other),
  };
  other.destroy();
  return saved;
}

async function savedRowText(page: ReplayPage): Promise<string | null> {
  const row = await readReplayOutboxEntry(page.key);
  if (row === null) return null;
  const doc = new Y.Doc();
  Y.applyUpdate(doc, row.fullState);
  const text = doc.getText('source').toString();
  doc.destroy();
  return text;
}

async function anotherWindowReplays(
  page: ReplayPage,
  saved: { delta: Uint8Array; fullState: Uint8Array },
  signal: AbortSignal,
): Promise<string> {
  const other = await page.openPage();
  other.pool.__test_seedBufferedUpdate(page.documentPath, saved.delta, {
    fullState: saved.fullState,
    durable: true,
  });
  other.sync();
  await waitForPageReplay(other.pool, signal);
  return other.entry.provider.document.getText('source').toString();
}

for (const source of ['buffered', 'looked up'] as const) {
  for (const later of ['edit', 'deletion'] as const) {
    test(`a ${source} saved edit whose first claim aborts replays with another window's later ${later} of the same page`, async ({
      signal,
    }) => {
      const page = await deviceHomeReplayPage('saved page', false);
      const { documentPath, key, brainPath, location, opened, serverSource, homeAction } = page;
      await page.saveRestartEdit((text) => text.insert(text.length, ' and mine'));
      if (source === 'buffered') {
        const stored = await readReplayOutboxEntry(key);
        if (stored === null) throw new Error('Expected a durable restart edit');
        opened.pool.__test_seedBufferedUpdate(documentPath, stored.delta, {
          fullState: stored.fullState,
          durable: true,
        });
      }
      const superseded = recoveryEventsFor(documentPath);
      const claims = controlReplayClaims(documentPath);
      const firstAborted = claims.abortNext();
      opened.sync();
      expect(await firstAborted, 'the first claim aborts').toBe('aborted');
      await waitForPageReplay(opened.pool, signal);

      const theirs = await anotherWindowSaves(page, (text) =>
        later === 'edit' ? text.insert(0, 'theirs: ') : text.delete(0, 'saved '.length),
      );
      const both = later === 'edit' ? 'theirs: saved page and mine' : 'page and mine';
      expect(await savedRowText(page), "the outbox holds both windows' work").toBe(both);
      expect(opened.entry.provider.document.getText('source').toString()).toBe('saved page');

      await homeAction()();
      expect(location.pathname, 'Home stays while the saved edit has not replayed').toBe(brainPath);
      await waitForPageReplay(opened.pool, signal);
      expect(
        opened.entry.provider.document.getText('source').toString(),
        "the retried claim replays the other window's work with this page's edit",
      ).toBe(both);
      expect(await readReplayOutboxEntry(key), 'the retried claim takes the row').toBeNull();
      opened.acknowledgeUpdates();
      expect(serverSource.toString(), 'the peer receives both').toBe(both);

      expect(await anotherWindowReplays(page, theirs, signal), 'the other window shows both').toBe(
        both,
      );
      expect(
        superseded('ok-buffer-replay-superseded').map((event) => event.reason),
        'the other window does not replay the row this page took',
      ).toEqual(['claimed-by-another-tab']);
      await homeAction()();
      expect(location.pathname).toBe('/this-device/');
    });
  }
}

for (const source of ['buffered', 'looked up'] as const) {
  test(`a ${source} saved edit's claim replays another window's write that landed after the page read the row`, async ({
    signal,
  }) => {
    const page = await deviceHomeReplayPage('saved page', false);
    const { documentPath, key, opened, serverSource } = page;
    await page.saveRestartEdit((text) => text.insert(text.length, ' and mine'));
    if (source === 'buffered') {
      const stored = await readReplayOutboxEntry(key);
      if (stored === null) throw new Error('Expected a durable restart edit');
      opened.pool.__test_seedBufferedUpdate(documentPath, stored.delta, {
        fullState: stored.fullState,
        durable: true,
      });
    }
    const superseded = recoveryEventsFor(documentPath);
    const consume = replayOutbox.consumeReplayOutboxEntry;
    let theirs: { delta: Uint8Array; fullState: Uint8Array } | undefined;
    let rowAtFirstClaim: string | null | undefined;
    const claims = vi
      .spyOn(replayOutbox, 'consumeReplayOutboxEntry')
      .mockImplementation(async (row, ...rest) => {
        if (row.documentPath === documentPath && theirs === undefined) {
          theirs = await anotherWindowSaves(page, (text) => text.insert(0, 'theirs: '));
          rowAtFirstClaim = await savedRowText(page);
        }
        return consume(row, ...rest);
      });
    homeCleanup.push(() => claims.mockRestore());

    opened.sync();
    await waitForPageReplay(opened.pool, signal);
    expect(rowAtFirstClaim, "the other window's write is in the row when the page claims it").toBe(
      'theirs: saved page and mine',
    );
    expect(
      opened.entry.provider.document.getText('source').toString(),
      "the page replays the other window's write with its own edit",
    ).toBe('theirs: saved page and mine');
    expect(await readReplayOutboxEntry(key)).toBeNull();
    opened.acknowledgeUpdates();
    expect(serverSource.toString()).toBe('theirs: saved page and mine');
    claims.mockRestore();
    if (theirs === undefined) throw new Error('Expected the other window to save');

    expect(await anotherWindowReplays(page, theirs, signal)).toBe('theirs: saved page and mine');
    expect(
      superseded('ok-buffer-replay-superseded').map((event) => event.reason),
      'the other window does not replay the row this page took',
    ).toEqual(['claimed-by-another-tab']);
  });
}

test("a looked up row of another document keeps this page's newer save that landed before the page removed that row", async ({
  signal,
}) => {
  const page = await deviceHomeReplayPage('saved page', false);
  const { documentPath, key, opened, serverSource } = page;
  await anotherWindowSaves(page, (text) => text.insert(text.length, ' edited'), 'another-lineage');
  const consume = replayOutbox.consumeReplayOutboxEntry;
  let rowAtFirstClaim: string | null | undefined;
  const claims = vi
    .spyOn(replayOutbox, 'consumeReplayOutboxEntry')
    .mockImplementation(async (row, ...rest) => {
      if (row.documentPath === documentPath && rowAtFirstClaim === undefined) {
        await anotherWindowSaves(page, (text) => text.insert(0, 'theirs: '));
        rowAtFirstClaim = await savedRowText(page);
      }
      return consume(row, ...rest);
    });
  homeCleanup.push(() => claims.mockRestore());

  opened.sync();
  await waitForPageReplay(opened.pool, signal);
  expect(rowAtFirstClaim, "the newer save replaced the other document's row before the claim").toBe(
    'theirs: saved page',
  );
  expect(
    (await readRecoveredEdits({ namespace: null, storageScope: page.storageScope }))
      .filter(
        (edit) => edit.documentPath === documentPath && edit.markdown === 'another document edited',
      )
      .map((edit) => edit.reason),
    'the other document is kept as a recovered copy',
  ).toEqual(['document-changed']);
  expect(
    opened.entry.provider.document.getText('source').toString(),
    'the newer save of this page replays instead of being removed with the other row',
  ).toBe('theirs: saved page');
  expect(await readReplayOutboxEntry(key)).toBeNull();
  opened.acknowledgeUpdates();
  expect(serverSource.toString()).toBe('theirs: saved page');
});

for (const tookFirst of [false, true] as const) {
  test(`a buffered saved edit whose first claim aborts keeps another document saved under its name${tookFirst ? ' after another window replayed the edit' : ''}`, async ({
    signal,
  }) => {
    const page = await deviceHomeReplayPage('saved page', false);
    const { documentPath, key, brainPath, location, opened, server, serverSource, homeAction } =
      page;
    await page.saveRestartEdit((text) => text.insert(text.length, ' and mine'));
    const stored = await readReplayOutboxEntry(key);
    if (stored === null) throw new Error('Expected a durable restart edit');
    opened.pool.__test_seedBufferedUpdate(documentPath, stored.delta, {
      fullState: stored.fullState,
      durable: true,
    });
    const claims = controlReplayClaims(documentPath);
    const firstAborted = claims.abortNext();
    opened.sync();
    expect(await firstAborted, 'the first claim aborts').toBe('aborted');
    await waitForPageReplay(opened.pool, signal);

    if (tookFirst) {
      const taker = await page.openPage();
      taker.sync();
      await waitForPageReplay(taker.pool, signal);
      expect(taker.entry.provider.document.getText('source').toString()).toBe(
        'saved page and mine',
      );
      taker.acknowledgeUpdates();
      receiveServerUpdate(opened.entry.provider, documentPath, Y.encodeStateAsUpdate(server));
      expect(
        opened.entry.provider.document.getText('source').toString(),
        "this page receives the other window's replay",
      ).toBe('saved page and mine');
      expect(await readReplayOutboxEntry(key), 'the other window took the row').toBeNull();
    }
    await anotherWindowSaves(
      page,
      (text) => text.insert(text.length, ' edited'),
      'another-lineage',
    );
    expect(await savedRowText(page)).toBe('another document edited');

    await homeAction()();
    expect(location.pathname, 'Home stays while the saved edit has not replayed').toBe(brainPath);
    await waitForPageReplay(opened.pool, signal);
    expect(
      opened.entry.provider.document.getText('source').toString(),
      'the page shows its own saved edit once',
    ).toBe('saved page and mine');
    expect(
      (await readRecoveredEdits({ namespace: null, storageScope: page.storageScope }))
        .filter(
          (edit) =>
            edit.documentPath === documentPath && edit.markdown === 'another document edited',
        )
        .map((edit) => edit.reason),
      'the other document is kept as a recovered copy instead of being removed',
    ).toEqual(['document-changed']);
    expect(await readReplayOutboxEntry(key)).toBeNull();
    opened.acknowledgeUpdates();
    expect(serverSource.toString()).toBe('saved page and mine');
    await homeAction()();
    expect(location.pathname).toBe('/this-device/');
  });
}

function withMatchingParagraph(page: ReplayPage, text: string, editedBefore = false): void {
  const paragraph = new Y.XmlElement('paragraph');
  const content = new Y.XmlText();
  paragraph.insert(0, [content]);
  page.server.getXmlFragment('default').insert(0, [paragraph]);
  content.insert(0, editedBefore ? `${text}!` : text);
  if (editedBefore) content.delete(text.length, 1);
}

async function savedRowSurfaces(
  page: ReplayPage,
): Promise<{ source: string; fragment: string } | null> {
  const row = await readReplayOutboxEntry(page.key);
  if (row === null) return null;
  const doc = new Y.Doc();
  Y.applyUpdate(doc, row.fullState);
  const surfaces = {
    source: doc.getText('source').toString(),
    fragment: doc.getXmlFragment('default').toString(),
  };
  doc.destroy();
  return surfaces;
}

for (const order of [
  'after a buffered page read the row',
  'after a page looked up the row',
  'between a buffered page’s aborted claim and its retry',
] as const) {
  test(`a saved source edit replays once with another window's later edit to the same page saved ${order}, when the page's paragraph matches`, async ({
    signal,
  }) => {
    const page = await deviceHomeReplayPage('saved page', false);
    withMatchingParagraph(page, 'saved page');
    const { documentPath, key, opened, serverSource } = page;
    await page.saveRestartEdit((text) => text.insert(text.length, ' and mine'));
    if (order !== 'after a page looked up the row') {
      const stored = await readReplayOutboxEntry(key);
      if (stored === null) throw new Error('Expected a durable restart edit');
      opened.pool.__test_seedBufferedUpdate(documentPath, stored.delta, {
        fullState: stored.fullState,
        durable: true,
      });
    }
    const events = recoveryEventsFor(documentPath);
    let rowAtClaim: { source: string; fragment: string } | null | undefined;
    if (order === 'between a buffered page’s aborted claim and its retry') {
      const claims = controlReplayClaims(documentPath);
      const aborted = claims.abortNext();
      opened.sync();
      expect(await aborted, 'the first claim aborts').toBe('aborted');
      await waitForPageReplay(opened.pool, signal);
      await anotherWindowSaves(page, (text) => text.delete(0, 'saved '.length));
      rowAtClaim = await savedRowSurfaces(page);
      await page.homeAction()();
    } else {
      const consume = replayOutbox.consumeReplayOutboxEntry;
      const claims = vi
        .spyOn(replayOutbox, 'consumeReplayOutboxEntry')
        .mockImplementation(async (row, ...rest) => {
          if (row.documentPath === documentPath && rowAtClaim === undefined) {
            await anotherWindowSaves(page, (text) => text.delete(0, 'saved '.length));
            rowAtClaim = await savedRowSurfaces(page);
          }
          return consume(row, ...rest);
        });
      homeCleanup.push(() => claims.mockRestore());
      opened.sync();
    }
    await waitForPageReplay(opened.pool, signal);
    expect(
      rowAtClaim,
      "the row held both windows' source edits over the matching paragraph",
    ).toEqual({
      source: 'page and mine',
      fragment: '<paragraph>saved page</paragraph>',
    });
    expect(
      opened.entry.provider.document.getText('source').toString(),
      "the page shows both windows' edits once",
    ).toBe('page and mine');
    expect(
      {
        content: events('ok-buffer-replay-content-applied').length,
        diverged: events('ok-buffer-replay-diverged').length,
      },
      'the page replays the combined row once, by its text',
    ).toEqual({ content: 1, diverged: 0 });
    expect(await readReplayOutboxEntry(key)).toBeNull();
    opened.acknowledgeUpdates();
    expect(serverSource.toString(), 'the peer receives both edits once').toBe('page and mine');
  });
}

test("a saved source edit replays once when the page's paragraph matches and no other window saved", async ({
  signal,
}) => {
  const page = await deviceHomeReplayPage('saved page', false);
  withMatchingParagraph(page, 'saved page');
  const { documentPath, key, opened, serverSource } = page;
  await page.saveRestartEdit((text) => text.insert(text.length, ' and mine'));
  const stored = await readReplayOutboxEntry(key);
  if (stored === null) throw new Error('Expected a durable restart edit');
  opened.pool.__test_seedBufferedUpdate(documentPath, stored.delta, {
    fullState: stored.fullState,
    durable: true,
  });
  const events = recoveryEventsFor(documentPath);
  opened.sync();
  await waitForPageReplay(opened.pool, signal);
  expect(opened.entry.provider.document.getText('source').toString()).toBe('saved page and mine');
  expect(events('ok-buffer-replay-content-applied'), 'the replay goes by its text').toHaveLength(1);
  expect(await readReplayOutboxEntry(key)).toBeNull();
  opened.acknowledgeUpdates();
  expect(serverSource.toString()).toBe('saved page and mine');
});

test("a buffered saved source edit whose first claim aborts replays once over another document saved under its name, when the page's paragraph matches", async ({
  signal,
}) => {
  const page = await deviceHomeReplayPage('saved page', false);
  withMatchingParagraph(page, 'saved page');
  const { documentPath, key, opened, serverSource } = page;
  await page.saveRestartEdit((text) => text.insert(text.length, ' and mine'));
  const stored = await readReplayOutboxEntry(key);
  if (stored === null) throw new Error('Expected a durable restart edit');
  opened.pool.__test_seedBufferedUpdate(documentPath, stored.delta, {
    fullState: stored.fullState,
    durable: true,
  });
  const events = recoveryEventsFor(documentPath);
  const claims = controlReplayClaims(documentPath);
  const aborted = claims.abortNext();
  opened.sync();
  expect(await aborted, 'the first claim aborts').toBe('aborted');
  await waitForPageReplay(opened.pool, signal);
  await anotherWindowSaves(page, (text) => text.insert(text.length, ' edited'), 'another-lineage');
  await page.homeAction()();
  await waitForPageReplay(opened.pool, signal);
  expect(
    opened.entry.provider.document.getText('source').toString(),
    'the page replays its own edit once by its text',
  ).toBe('saved page and mine');
  expect(events('ok-buffer-replay-content-applied')).toHaveLength(1);
  expect(
    (await readRecoveredEdits({ namespace: null, storageScope: page.storageScope }))
      .filter(
        (edit) => edit.documentPath === documentPath && edit.markdown === 'another document edited',
      )
      .map((edit) => edit.reason),
  ).toEqual(['document-changed']);
  expect(await readReplayOutboxEntry(key)).toBeNull();
  opened.acknowledgeUpdates();
  expect(serverSource.toString()).toBe('saved page and mine');
});

function withDeletedSourcePrefix(page: ReplayPage): void {
  page.serverSource.delete(0, 1);
}

for (const [closed, laterSave, paragraphHistory, sourceHistory] of [
  ['after its transaction is admitted', 'after that page kept what it took', '', ''],
  ['after it commits', 'after that page kept what it took', '', ''],
  ['after it commits', 'before that page kept what it took', '', ''],
  ['after it commits', 'after that page kept what it took', ' that was edited before', ''],
  [
    'after it commits',
    'after that page kept what it took',
    '',
    ' after the start of its text was deleted and synced',
  ],
] as const) {
  test(`a saved deletion of the whole page that another page took and closed on ${closed} keeps it with a later save ${laterSave}, when the page's paragraph${paragraphHistory} matches${sourceHistory}`, async ({
    signal,
  }) => {
    const page = await deviceHomeReplayPage(
      sourceHistory === '' ? 'saved page' : 'Xsaved page',
      false,
    );
    if (sourceHistory !== '') withDeletedSourcePrefix(page);
    withMatchingParagraph(page, 'saved page', paragraphHistory !== '');
    const { documentPath, key, opened, serverSource } = page;
    await page.saveRestartEdit((text) => text.delete(0, text.length));
    const stored = await readReplayOutboxEntry(key);
    if (stored === null) throw new Error('Expected a durable restart edit');
    opened.pool.__test_seedBufferedUpdate(documentPath, stored.delta, {
      fullState: stored.fullState,
      durable: true,
    });
    const events = recoveryEventsFor(documentPath);
    const claims = controlReplayClaims(documentPath);
    const admitted =
      closed === 'after its transaction is admitted' ? claims.queueNext() : undefined;
    const committed = closed === 'after it commits' ? claims.deliverNextLate() : undefined;
    const taker = await page.openPage();
    taker.sync();
    if (admitted !== undefined) {
      const held = await admitted;
      expect(held.settled(), "the other page's claim is admitted and not yet committed").toBe(
        false,
      );
      taker.pool.close(documentPath);
      await held.release('commit');
    }
    if (committed !== undefined) {
      const held = await committed;
      expect(held.took, "the other page's claim took the deletion").toBe(true);
      if (laterSave === 'before that page kept what it took')
        await anotherWindowSaves(page, (text) => text.delete(0, 'saved '.length));
      taker.pool.close(documentPath);
      held.deliver();
    }
    await waitForPageReplay(taker.pool, signal);
    expect(
      events('ok-buffer-replay-abandoned').map((event) => [event.reason, event.keptAs]),
      'the closed page returns the deletion to the outbox',
    ).toEqual([['entry-replaced-during-consume', 'outbox']]);
    if (laterSave === 'after that page kept what it took')
      await anotherWindowSaves(page, (text) => text.delete(0, 'saved '.length));
    expect(await savedRowSurfaces(page), 'the row holds both deletions').toEqual({
      source: '',
      fragment: '<paragraph>saved page</paragraph>',
    });

    opened.sync();
    await waitForPageReplay(opened.pool, signal);
    expect(
      opened.entry.provider.document.getText('source').toString(),
      'the page keeps the deletion',
    ).toBe('');
    expect(await readReplayOutboxEntry(key)).toBeNull();
    opened.acknowledgeUpdates();
    expect(serverSource.toString(), 'the peer receives the deletion').toBe('');
    expect(
      (await readRecoveredEdits({ namespace: null, storageScope: page.storageScope }))
        .filter((edit) => edit.documentPath === documentPath)
        .map((edit) => edit.markdown),
      'no copy of the deleted text is kept as if it were the edit',
    ).toEqual([]);
    const reopened = await page.openPage();
    reopened.sync();
    await waitForPageReplay(reopened.pool, signal);
    expect(reopened.entry.provider.document.getText('source').toString()).toBe('');
  });
}

for (const sourceHistory of ['', ' after the start of its text was deleted and synced'] as const) {
  test(`a saved source deletion merged with another window's paragraph deletion keeps both as copies when the page that took them closes${sourceHistory}`, async ({
    signal,
  }) => {
    const page = await deviceHomeReplayPage(
      sourceHistory === '' ? 'saved page' : 'Xsaved page',
      false,
    );
    if (sourceHistory !== '') withDeletedSourcePrefix(page);
    withMatchingParagraph(page, 'saved page');
    const { documentPath, key } = page;
    await page.saveRestartEdit((text) => text.delete(0, 'saved '.length));
    await anotherWindowSaves(page, (_source, doc) => {
      const paragraph = doc.getXmlFragment('default').get(0);
      if (!(paragraph instanceof Y.XmlElement)) throw new Error('Expected the paragraph');
      const text = paragraph.get(0);
      if (!(text instanceof Y.XmlText)) throw new Error('Expected the paragraph text');
      text.delete(text.length - 1, 1);
    });
    expect(await savedRowSurfaces(page), "the row holds both windows' deletions").toEqual({
      source: 'page',
      fragment: '<paragraph>saved pag</paragraph>',
    });
    const events = recoveryEventsFor(documentPath);
    const claims = controlReplayClaims(documentPath);
    const committed = claims.deliverNextLate();
    const taker = await page.openPage();
    taker.sync();
    const held = await committed;
    expect(held.took, "the other page's claim took the row").toBe(true);
    taker.pool.close(documentPath);
    held.deliver();
    await waitForPageReplay(taker.pool, signal);
    expect(events('ok-buffer-replay-abandoned').map((event) => event.keptAs)).toEqual([
      'recovered-edit',
    ]);
    expect(
      (await readRecoveredEdits({ namespace: null, storageScope: page.storageScope }))
        .filter((edit) => edit.documentPath === documentPath)
        .map((edit) => edit.markdown)
        .sort(),
      'the closed page keeps the source deletion and the paragraph deletion as their own copies',
    ).toEqual(['page', 'saved pag\n']);
    expect(await readReplayOutboxEntry(key)).toBeNull();
  });
}

function removeFromParagraph(doc: Y.Doc, index: number): void {
  const paragraph = doc.getXmlFragment('default').get(0);
  if (!(paragraph instanceof Y.XmlElement)) throw new Error('Expected the paragraph');
  const text = paragraph.get(0);
  if (!(text instanceof Y.XmlText)) throw new Error('Expected the paragraph text');
  text.delete(index, 1);
}

for (const history of [
  '',
  ' after an earlier character was removed from both and synced',
] as const) {
  test(`a saved deletion of the whole source merged with another window's paragraph edit is kept when the page that took them closes${history}`, async ({
    signal,
  }) => {
    const page = await deviceHomeReplayPage(history === '' ? 'saved page' : 'saved Xpage', false);
    withMatchingParagraph(page, history === '' ? 'saved page' : 'saved Xpage');
    if (history !== '') {
      page.serverSource.delete('saved '.length, 1);
      removeFromParagraph(page.server, 'saved '.length);
    }
    const { documentPath, key } = page;
    await page.saveRestartEdit((text) => text.delete(0, text.length));
    await anotherWindowSaves(page, (_source, doc) => removeFromParagraph(doc, 'saved '.length));
    expect(await savedRowSurfaces(page), "the row holds both windows' edits").toEqual({
      source: '',
      fragment: '<paragraph>saved age</paragraph>',
    });
    const events = recoveryEventsFor(documentPath);
    const claims = controlReplayClaims(documentPath);
    const committed = claims.deliverNextLate();
    const taker = await page.openPage();
    taker.sync();
    const held = await committed;
    expect(held.took, "the other page's claim took the row").toBe(true);
    taker.pool.close(documentPath);
    held.deliver();
    await waitForPageReplay(taker.pool, signal);
    expect(
      events('ok-buffer-replay-abandoned').map((event) => event.keptAs),
      'the closed page returns the row, since no copy can hold the emptied source',
    ).toEqual(['outbox']);
    expect(await savedRowSurfaces(page), 'the returned row still holds both edits').toEqual({
      source: '',
      fragment: '<paragraph>saved age</paragraph>',
    });

    const reopened = await page.openPage();
    reopened.sync();
    await waitForPageReplay(reopened.pool, signal);
    expect(
      {
        source: reopened.entry.provider.document.getText('source').toString(),
        fragment: reopened.entry.provider.document.getXmlFragment('default').toString(),
      },
      'the reopened page keeps the deletion and the paragraph edit',
    ).toEqual({ source: '', fragment: '<paragraph>saved age</paragraph>' });
    expect(await readReplayOutboxEntry(key)).toBeNull();
  });
}

test("a saved emptying of the paragraph merged with another window's source edit is kept when the page that took them closes", async ({
  signal,
}) => {
  const page = await deviceHomeReplayPage('saved page', false);
  withMatchingParagraph(page, 'saved page');
  const { documentPath, key } = page;
  await anotherWindowSaves(page, (_source, doc) => {
    const paragraph = doc.getXmlFragment('default').get(0);
    if (!(paragraph instanceof Y.XmlElement)) throw new Error('Expected the paragraph');
    const text = paragraph.get(0);
    if (!(text instanceof Y.XmlText)) throw new Error('Expected the paragraph text');
    text.delete(0, text.length);
  });
  await anotherWindowSaves(page, (source) => source.insert(source.length, ' and theirs'));
  expect(await savedRowSurfaces(page), "the row holds both windows' edits").toEqual({
    source: 'saved page and theirs',
    fragment: '<paragraph></paragraph>',
  });
  const events = recoveryEventsFor(documentPath);
  const claims = controlReplayClaims(documentPath);
  const committed = claims.deliverNextLate();
  const taker = await page.openPage();
  taker.sync();
  const held = await committed;
  expect(held.took, "the other page's claim took the row").toBe(true);
  taker.pool.close(documentPath);
  held.deliver();
  await waitForPageReplay(taker.pool, signal);
  expect(
    events('ok-buffer-replay-abandoned').map((event) => event.keptAs),
    'the closed page returns the row, since no copy can hold the emptied paragraph',
  ).toEqual(['outbox']);

  const reopened = await page.openPage();
  reopened.sync();
  await waitForPageReplay(reopened.pool, signal);
  expect(
    {
      source: reopened.entry.provider.document.getText('source').toString(),
      fragment: reopened.entry.provider.document.getXmlFragment('default').toString(),
    },
    'the reopened page keeps the emptied paragraph and the source edit',
  ).toEqual({ source: 'saved page and theirs', fragment: '<paragraph></paragraph>' });
  expect(await readReplayOutboxEntry(key)).toBeNull();
});

function emptyParagraph(doc: Y.Doc): void {
  const paragraph = doc.getXmlFragment('default').get(0);
  if (!(paragraph instanceof Y.XmlElement)) throw new Error('Expected the paragraph');
  const text = paragraph.get(0);
  if (!(text instanceof Y.XmlText)) throw new Error('Expected the paragraph text');
  text.delete(0, text.length);
}

function surfacesOf(doc: Y.Doc): { source: string; fragment: string } {
  return {
    source: doc.getText('source').toString(),
    fragment: doc.getXmlFragment('default').toString(),
  };
}

async function reopenAndReachPeer(page: ReplayPage, signal: AbortSignal) {
  const reopened = await page.openPage();
  reopened.sync();
  await waitForPageReplay(reopened.pool, signal);
  reopened.acknowledgeUpdates();
  page.opened.sync();
  return {
    reopened: surfacesOf(reopened.entry.provider.document),
    server: surfacesOf(page.server),
    peer: surfacesOf(page.opened.entry.provider.document),
  };
}

const clearedPage = { source: '', fragment: '<paragraph></paragraph>' };

test("a returned deletion of the whole source merged with another window's paragraph edit stays deleted after another device clears the page", async ({
  signal,
}) => {
  const page = await deviceHomeReplayPage('saved page', false);
  withMatchingParagraph(page, 'saved page');
  const { documentPath, key } = page;
  await page.saveRestartEdit((text) => text.delete(0, text.length));
  await anotherWindowSaves(page, (_source, doc) => removeFromParagraph(doc, 'saved '.length));
  const events = recoveryEventsFor(documentPath);
  const claims = controlReplayClaims(documentPath);
  const committed = claims.deliverNextLate();
  const taker = await page.openPage();
  taker.sync();
  const held = await committed;
  expect(held.took, "the other page's claim took the row").toBe(true);
  taker.pool.close(documentPath);
  held.deliver();
  await waitForPageReplay(taker.pool, signal);
  expect(events('ok-buffer-replay-abandoned').map((event) => event.keptAs)).toEqual(['outbox']);
  page.serverSource.delete(0, page.serverSource.length);
  emptyParagraph(page.server);

  expect(
    await reopenAndReachPeer(page, signal),
    'neither saved edit inserted text, so the page another device cleared stays clear everywhere',
  ).toEqual({ reopened: clearedPage, server: clearedPage, peer: clearedPage });
  expect(await readReplayOutboxEntry(key)).toBeNull();
});

for (const form of ['source', 'paragraph'] as const) {
  test(`a saved emptying of the ${form} stays empty after another device clears the page`, async ({
    signal,
  }) => {
    const page = await deviceHomeReplayPage('saved page', false);
    withMatchingParagraph(page, 'saved page');
    if (form === 'source') await page.saveRestartEdit((text) => text.delete(0, text.length));
    else await anotherWindowSaves(page, (_source, doc) => emptyParagraph(doc));
    page.serverSource.delete(0, page.serverSource.length);
    emptyParagraph(page.server);

    expect(
      await reopenAndReachPeer(page, signal),
      'the page both devices emptied stays empty everywhere',
    ).toEqual({ reopened: clearedPage, server: clearedPage, peer: clearedPage });
    expect(await readReplayOutboxEntry(page.key)).toBeNull();
  });
}

for (const [kind, text] of [
  ['deletion', 'saved age'],
  ['insertion', 'saved page and mine'],
] as const) {
  test(`a saved source ${kind} the server already holds is not undone by the page that replays it`, async ({
    signal,
  }) => {
    const page = await deviceHomeReplayPage('saved page', false);
    withMatchingParagraph(page, 'saved page');
    await page.saveRestartEdit((source) =>
      kind === 'deletion'
        ? source.delete('saved '.length, 1)
        : source.insert(source.length, ' and mine'),
    );
    const saved = await readReplayOutboxEntry(page.key);
    if (saved === null) throw new Error('Expected the saved edit');
    Y.applyUpdate(page.server, saved.delta);
    const paragraph = page.server.getXmlFragment('default').get(0);
    if (!(paragraph instanceof Y.XmlElement)) throw new Error('Expected the paragraph');
    const paragraphText = paragraph.get(0);
    if (!(paragraphText instanceof Y.XmlText)) throw new Error('Expected the paragraph text');
    if (kind === 'deletion') paragraphText.delete('saved '.length, 1);
    else paragraphText.insert(paragraphText.length, ' and mine');

    const edited = { source: text, fragment: `<paragraph>${text}</paragraph>` };
    expect(
      await reopenAndReachPeer(page, signal),
      'the edit the server received before the page left stays everywhere',
    ).toEqual({ reopened: edited, server: edited, peer: edited });
    expect(await readReplayOutboxEntry(page.key)).toBeNull();
  });
}

function typeAtParagraphEnd(doc: Y.Doc, text: string): void {
  const paragraph = doc.getXmlFragment('default').get(0);
  if (!(paragraph instanceof Y.XmlElement)) throw new Error('Expected the paragraph');
  const content = paragraph.get(0);
  if (!(content instanceof Y.XmlText)) throw new Error('Expected the paragraph text');
  content.insert(content.length, text);
}

test('a saved edit typed into an empty page reaches the page, the server and a peer', async ({
  signal,
}) => {
  const page = await deviceHomeReplayPage('', false);
  withMatchingParagraph(page, '');
  await anotherWindowSaves(page, (_source, doc) => typeAtParagraphEnd(doc, 'Typed here'));

  const shown = await reopenAndReachPeer(page, signal);
  for (const [where, surfaces] of Object.entries(shown))
    expect(
      `${surfaces.source}|${surfaces.fragment}`,
      `${where} shows the typed text and nothing else`,
    ).toMatch(/^(Typed here\n?\|<paragraph><\/paragraph>|\|<paragraph>Typed here<\/paragraph>)$/);
  expect(await readReplayOutboxEntry(page.key)).toBeNull();
});

for (const laterSave of [false, true]) {
  for (const cleared of [false, true]) {
    test(`a returned emptying of the source merged with another window's typed character keeps both ${cleared ? 'and the page another device cleared' : 'when nothing else changed'}${laterSave ? ', with a later window removing a letter from the paragraph' : ''}`, async ({
      signal,
    }) => {
      const page = await deviceHomeReplayPage('saved page', false);
      withMatchingParagraph(page, 'saved page');
      const { documentPath, key } = page;
      await page.saveRestartEdit((text) => text.delete(0, text.length));
      await anotherWindowSaves(page, (_source, doc) => typeAtParagraphEnd(doc, '!'));
      const events = recoveryEventsFor(documentPath);
      const claims = controlReplayClaims(documentPath);
      const committed = claims.deliverNextLate();
      const taker = await page.openPage();
      taker.sync();
      const held = await committed;
      expect(held.took, "the other page's claim took the row").toBe(true);
      taker.pool.close(documentPath);
      held.deliver();
      await waitForPageReplay(taker.pool, signal);
      expect(events('ok-buffer-replay-abandoned').map((event) => event.keptAs)).toEqual(['outbox']);
      if (laterSave) await anotherWindowSaves(page, (_source, doc) => removeFromParagraph(doc, 0));
      const paragraphSaved = laterSave ? 'aved page!' : 'saved page!';
      expect(await savedRowSurfaces(page), 'the saved row holds every window’s edit').toEqual({
        source: '',
        fragment: `<paragraph>${paragraphSaved}</paragraph>`,
      });
      if (cleared) {
        page.serverSource.delete(0, page.serverSource.length);
        emptyParagraph(page.server);
      }

      const kept = cleared
        ? { source: '', fragment: '<paragraph>!</paragraph>' }
        : { source: '', fragment: `<paragraph>${paragraphSaved}</paragraph>` };
      expect(
        await reopenAndReachPeer(page, signal),
        cleared
          ? 'the typed character survives the clear and the cleared text does not come back'
          : 'the emptied source and the paragraph edits both reach the page',
      ).toEqual({ reopened: kept, server: kept, peer: kept });
      expect(await readReplayOutboxEntry(key)).toBeNull();
    });
  }
}

test("a saved source edit that another page took and closed on after it commits is kept as its recovered copy, when the page's paragraph matches", async ({
  signal,
}) => {
  const page = await deviceHomeReplayPage('saved page', false);
  withMatchingParagraph(page, 'saved page');
  const { documentPath, key } = page;
  await page.saveRestartEdit((text) => text.insert(text.length, ' and mine'));
  const events = recoveryEventsFor(documentPath);
  const claims = controlReplayClaims(documentPath);
  const committed = claims.deliverNextLate();
  const taker = await page.openPage();
  taker.sync();
  const held = await committed;
  expect(held.took, "the other page's claim took the edit").toBe(true);
  taker.pool.close(documentPath);
  held.deliver();
  await waitForPageReplay(taker.pool, signal);
  expect(events('ok-buffer-replay-abandoned').map((event) => event.keptAs)).toEqual([
    'recovered-edit',
  ]);
  expect(
    (await readRecoveredEdits({ namespace: null, storageScope: page.storageScope }))
      .filter((edit) => edit.documentPath === documentPath)
      .map((edit) => edit.markdown),
  ).toEqual(['saved page and mine']);
  expect(await readReplayOutboxEntry(key)).toBeNull();
});

for (const attaches of [true, false]) {
  const name = attaches
    ? 'a clean page reaches Home when its local copy attaches after Home reads a first sync the disk has not acknowledged'
    : 'Home stays when the local copy of a page the disk has not acknowledged fails to attach after Home reads it';
  test(name, async ({ signal }) => {
    const attach = Promise.withResolvers<string | null>();
    homeCleanup.push(() => attach.resolve(null));
    const { documentPath, server, brainPath, location, opened, homeAction } =
      await deviceHomeReplayPage('unchanged page', false, {
        peekStoredLineageEpoch: () => attach.promise,
      });
    opened.pool.setExpectedServerInstanceId('server-one');
    expect(opened.entry.persistenceAttachTask, 'the local copy starts attaching').toBeDefined();
    const diskAcked = Y.encodeStateVector(server);
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('unchanged page')]);
    server.getXmlFragment('default').insert(0, [paragraph]);
    opened.sync();
    opened.pool.observeDiskAck(documentPath, diskAcked);
    await waitForPageReplay(opened.pool, signal);
    expect(opened.entry.persistence, 'the local copy has not attached').toBeNull();
    expect(
      Y.decodeUpdate(Y.encodeStateAsUpdate(opened.entry.provider.document, diskAcked)).structs
        .length,
      'the page holds content the disk has not acknowledged',
    ).toBeGreaterThan(0);
    const read = replayOutbox.readReplayOutboxEntry;
    const homeRead = Promise.withResolvers<{ documentPath: string }>();
    const reads = vi
      .spyOn(replayOutbox, 'readReplayOutboxEntry')
      .mockImplementation(async (page) => {
        const row = await read(page);
        if (page.documentPath === documentPath)
          homeRead.resolve({ documentPath: page.documentPath });
        return row;
      });

    const home = homeAction()();
    try {
      expect(await Promise.race([homeRead.promise, home]), 'Home reads the page').toEqual({
        documentPath,
      });
      await nextTurn(undefined, { signal });
      expect(
        opened.entry.persistence,
        'Home read the page before its local copy attached',
      ).toBeNull();
      if (attaches) attach.resolve(null);
      else attach.reject(new Error('IndexedDB peek failed'));
      await home;
      if (attaches) {
        expect(location.pathname, 'the first Home request leaves the untouched page').toBe(
          '/this-device/',
        );
      } else {
        expect(opened.entry.persistence, 'the local copy did not attach').toBeNull();
        expect(location.pathname, 'Home stays while the page has no local copy').toBe(brainPath);
        expect(opened.entry.provider.document.getText('source').toString()).toBe('unchanged page');
      }
    } finally {
      attach.resolve(null);
      await home;
      await waitForPageReplay(opened.pool, signal);
      reads.mockRestore();
    }
  });
}

test('a refused second Home request lets the open page replay while the first save is held', async ({
  signal,
}) => {
  const { opened, brainPath, location, homeAction, serverSource } = await deviceHomeReplayPage(
    'deleted paragraph',
    true,
  );
  const read = replayOutbox.readReplayOutboxEntry;
  const sampled = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.spyOn(replayOutbox, 'readReplayOutboxEntry').mockImplementationOnce(async (key) => {
    const row = await read(key);
    sampled.resolve();
    await release.promise;
    return row;
  });
  const goHome = homeAction();
  const first = goHome();
  try {
    await sampled.promise;
    opened.sync();
    const sibling = opened.pool.open(randomUUID());
    if (sibling?.kind !== 'active') throw new Error('Expected another open page');
    sibling.provider.document.getText('source').insert(0, 'unsaved edit');
    await goHome();
    expect(location.pathname).toBe(brainPath);
    expect(opened.pool.peek(opened.entry.documentPath)).toBe(opened.entry);
    await vi.waitFor(() => {
      expect(
        opened.entry.provider.document.getText('source').toString(),
        'replay while the superseded save is still held',
      ).toBe('');
    });
    opened.acknowledgeUpdates();
    expect(serverSource.toString()).toBe('');
  } finally {
    release.resolve();
    await first;
    await waitForPageReplay(opened.pool, signal);
  }
});

test('a deletion published while Home checks another page survives reopening and reaches the peer', async ({
  signal,
}) => {
  const { documentPath, key, brainPath, location, opened, openPage, serverSource, homeAction } =
    await deviceHomeReplayPage('deleted paragraph', false);
  const writer = await openPage();
  writer.sync();
  await waitForPageReplay(writer.pool, signal);
  const text = writer.entry.provider.document.getText('source');
  expect(text.toString()).toBe('deleted paragraph');
  text.delete(0, text.length);
  const secondName = randomUUID();
  expect(opened.pool.open(secondName)?.kind).toBe('active');
  const read = replayOutbox.readReplayOutboxEntry;
  const firstAnswer = Promise.withResolvers<Awaited<ReturnType<typeof read>>>();
  const secondStarted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  vi.spyOn(replayOutbox, 'readReplayOutboxEntry').mockImplementation(async (page) => {
    if (page.documentPath === secondName) {
      secondStarted.resolve();
      await release.promise;
    }
    const row = await read(page);
    if (page.documentPath === documentPath) firstAnswer.resolve(row);
    return row;
  });
  const goHome = homeAction();
  const home = goHome();
  try {
    expect(await firstAnswer.promise).toBeNull();
    await secondStarted.promise;
    await writer.pool.keepUnsentEditsForNextServer();
    const saved = await read(key);
    if (saved === null) throw new Error('Expected the restart deletion in the outbox');
    const delta = Y.decodeUpdate(saved.delta);
    expect(delta.structs).toHaveLength(0);
    expect(delta.ds.clients.size).toBeGreaterThan(0);
    expect(serverSource.toString()).toBe('deleted paragraph');
    opened.sync();
  } finally {
    release.resolve();
    await home;
  }
  if (location.pathname === brainPath) {
    await waitForPageReplay(opened.pool, signal);
    opened.acknowledgeUpdates();
    await goHome();
  }
  expect(location.pathname).toBe('/this-device/');
  const reopened = await openPage();
  reopened.sync();
  await waitForPageReplay(reopened.pool, signal);
  reopened.acknowledgeUpdates();
  expect
    .soft(reopened.entry.provider.document.getText('source').toString(), 'reopened page')
    .toBe('');
  expect(serverSource.toString(), 'peer after reopening').toBe('');
});

test('Home leaves a deletion published during navigation for the reopened page', async ({
  signal,
}) => {
  const { key, opened, openPage, saveDeletion, homeAction, location, serverSource } =
    await deviceHomeReplayPage('deleted paragraph', false);
  await homeAction(async () => {
    await saveDeletion();
    opened.sync();
    await waitForPageReplay(opened.pool, signal);
    expect
      .soft(await readReplayOutboxEntry(key), 'row before Home retires the page')
      .not.toBeNull();
  })();
  expect(location.pathname).toBe('/this-device/');
  const reopened = await openPage();
  reopened.sync();
  await waitForPageReplay(reopened.pool, signal);
  reopened.acknowledgeUpdates();
  expect.soft(reopened.entry.provider.document.getText('source').toString()).toBe('');
  expect(serverSource.toString()).toBe('');
});

test('a Home storage failure remains diagnosable after the same brain reopens without showing a stale notice', async () => {
  const { getBrainScope, switchBrainScope } = await import('../lib/brain-scope');
  const { isNoticeActive, toastId } = await import('../lib/toast');
  const { documentPath, homeAction, location, brainPath } = await deviceHomeReplayPage(
    'old text',
    true,
  );
  const goHome = homeAction();
  const warn = vi.spyOn(console, 'warn');
  const id = toastId('project-admission-save-failed');
  const get = IDBObjectStore.prototype.get;
  for (const reset of [false, true]) {
    warn.mockClear();
    const aborted = Promise.withResolvers<string | undefined>();
    const lookup = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore,
      rowKey,
    ) {
      const request = get.call(this, rowKey);
      if (
        this.transaction.db.name.includes(documentPath) &&
        this.name === 'entry' &&
        rowKey === 'buffer'
      ) {
        lookup.mockRestore();
        if (reset) switchBrainScope(getBrainScope());
        request.addEventListener('error', () => aborted.resolve(request.error?.name));
        this.transaction.abort();
      }
      return request;
    });
    await goHome();
    expect(await aborted.promise).toBe('AbortError');
    expect(location.pathname).toBe(brainPath);
    expect(isNoticeActive(id)).toBe(!reset);
    expect(warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ errorName: 'AbortError' }),
    );
  }
});

for (const changed of [false, true]) {
  const name = changed
    ? 'a non-Home save refuses a released page whose kept copy predates its latest edit'
    : 'a non-Home save accepts fully kept text when the page create finishes during the copy';
  test(name, async () => {
    const pool = makePool(null, null, undefined, true);
    const documentPath = randomUUID();
    expect(pool.holdUntilCreated(documentPath)).toBe(true);
    const entry = pool.open(documentPath);
    if (entry?.kind !== 'active') throw new Error('Expected a held page');
    pool.setActive(documentPath);
    const createKey = randomUUID();
    await pool.noteCreateKey(documentPath, createKey);
    const source = entry.provider.document.getText('source');
    source.insert(0, 'fully kept text');
    if (changed) await pool.noteCreateKey(documentPath, createKey);
    await pool.prepareForNavigation();
    const allowNewCopy = Promise.withResolvers<void>();
    const saveCopy = recoveredEdits.saveRecoveredEdit;
    let newerWrite: ReturnType<typeof saveCopy> | undefined;
    if (changed) {
      vi.spyOn(recoveredEdits, 'saveRecoveredEdit').mockImplementation(async (scope, input) => {
        if (
          input.documentPath === documentPath &&
          input.markdown === 'fully kept text newer text'
        ) {
          newerWrite = allowNewCopy.promise.then(() => saveCopy(scope, input));
          return newerWrite;
        }
        return saveCopy(scope, input);
      });
      homeCleanup.push(async () => {
        allowNewCopy.resolve();
        await newerWrite;
      });
    }
    const put = IDBObjectStore.prototype.put;
    const snapshot = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      value,
      ...args
    ) {
      const request = put.call(this, value, ...args);
      if (this.name === 'edits' && value.docName === documentPath) {
        snapshot.mockRestore();
        pool.releaseCreated(documentPath);
        if (changed) source.insert(source.length, ' newer text');
      }
      return request;
    });
    const result = await pool.prepareForNavigation().then(
      () => 'saved',
      (error: unknown) => error,
    );
    expect(pool.documentPathsAwaitingCreate()).not.toContain(documentPath);
    expect(entry.persistence).toBeNull();
    const kept = await readRecoveredEdits(localScope);
    expect(
      kept.filter((row) => row.documentPath === documentPath).map((row) => row.markdown),
    ).toContain('fully kept text');
    if (changed) {
      expect(source.toString()).toBe('fully kept text newer text');
      expect(result, 'navigation refused the unkept newer edit').toBeInstanceOf(Error);
    } else {
      expect(source.toString()).toBe('fully kept text');
      expect(result, 'navigation save with all live text already kept').toBe('saved');
    }
  });
}

for (const newlyOpened of [false, true]) {
  const name = newlyOpened
    ? 'Home stays with a new dirty page opened while a recovery copy is being saved'
    : 'Home preserves a whole-page deletion made while a recovery copy is being saved';
  test(name, async ({ signal }) => {
    const { goToThisComputerHome } = await import(
      '../cloud-web/desktop-window/local-brain-navigation'
    );
    const { resetBrainSwitchForTests } = await import('../cloud-web/brain-switch');
    const { getBrainScope, switchBrainScope } = await import('../lib/brain-scope');
    const { registerBrainSessionRecovery } = await import('../lib/brain-session-ended');
    const { currentRecoveryFailure, reportRecoveryFailure } = await import('./recovery-failure');
    const brainPath = `/this-device/brn_${TEST_LOCAL_BRAIN_ID}`;
    const location = { pathname: brainPath };
    const previous = getBrainScope();
    vi.stubGlobal(
      'window',
      Object.assign(Object.create(globalThis), {
        location: new URL(brainPath, 'http://localhost'),
        okDesktop: { platform: 'darwin' },
      }),
    );
    switchBrainScope({ brainPath });
    const peer = new Y.Doc();
    homeCleanup.push(() => {
      resetBrainSwitchForTests();
      switchBrainScope(previous);
      vi.unstubAllGlobals();
      peer.destroy();
    });
    const documentPath = randomUUID();
    const original = 'original peer text';
    peer.getText('source').insert(0, original);
    peer.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'initial-lineage');
    async function openPage() {
      const pool = makePool(null, null, undefined, true);
      const entry = pool.open(documentPath);
      if (entry?.kind !== 'active') throw new Error('Expected an active page');
      pool.setActive(documentPath);
      await openWire(entry.provider);
      const transport = wireSessions.get(entry.provider.configuration.websocketProvider);
      if (transport === undefined) throw new Error('Missing controlled transport');
      const socket = transport.latest();
      const send = socket.send.bind(socket);
      vi.spyOn(socket, 'send').mockImplementation((message) => {
        send(message);
        const frame = message instanceof Uint8Array ? readServerSyncUpdate(message) : null;
        if (socket.readyState === 1 && frame !== null) Y.applyUpdate(peer, frame.update);
      });
      receiveServerUpdate(entry.provider, documentPath, Y.encodeStateAsUpdate(peer));
      receiveServerUpdate(
        entry.provider,
        documentPath,
        Y.encodeStateVector(peer),
        messageYjsSyncStep1,
      );
      entry.provider.flushPendingUpdates();
      await waitForPageReplay(pool, signal);
      return { pool, entry, socket, source: entry.provider.document.getText('source') };
    }
    const page = await openPage();
    expect(page.source.toString()).toBe(original);
    expect(page.entry.persistence).toBeNull();
    const siblingName = randomUUID();
    const sibling = page.pool.open(siblingName);
    if (sibling?.kind !== 'active') throw new Error('Expected an active sibling');
    sibling.provider.document.getText('source').insert(0, 'sibling draft');
    vi.mocked(showRecoveryFailure).mockImplementationOnce(reportRecoveryFailure);
    const put = IDBObjectStore.prototype.put;
    const retryStarted = Promise.withResolvers<void>();
    let first = true;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (value, ...args) {
      const request = put.call(this, value, ...args);
      if (this.name === 'edits' && value.docName === siblingName) {
        if (first) {
          first = false;
          this.transaction.abort();
        } else retryStarted.resolve();
      }
      return request;
    });
    page.pool.close(siblingName);
    await editsBeingKeptSettled();
    expect(currentRecoveryFailure()?.keepAgain).toBeTypeOf('function');
    let editorSaved = false;
    homeCleanup.push(
      registerBrainSessionRecovery({
        save: async (_, departure) => {
          await page.pool.prepareForNavigation(departure);
          editorSaved = true;
        },
        resume: () => page.pool.resumeAccountSession(),
      }),
    );
    const router = {
      state: { location },
      navigate: async ({ to }) => {
        expect(to).toBe('/this-device/');
        location.pathname = '/this-device/';
        page.pool.session.dispose();
        page.pool.dispose();
      },
    } satisfies { state: { location: typeof location }; navigate: ShellRouter['navigate'] };
    const home = goToThisComputerHome(router as ShellRouter);
    await retryStarted.promise;
    expect(editorSaved).toBe(true);
    expect(currentRecoveryFailure()?.retrying).toBe(true);
    if (newlyOpened) {
      const fresh = page.pool.open(randomUUID());
      if (fresh?.kind !== 'active') throw new Error('Expected a newly opened page');
      fresh.provider.document.getText('source').insert(0, 'new draft');
      await home;
      expect(location.pathname).toBe(brainPath);
      expect(page.pool.peek(fresh.documentPath)).toBe(fresh);
      expect(fresh.provider.document.getText('source').toString()).toBe('new draft');
      return;
    }
    page.socket.closeFromServer(1006, '');
    page.source.delete(0, page.source.length);
    expect(page.source.toString()).toBe('');
    expect(peer.getText('source').toString()).toBe(original);
    await home;
    await editsBeingKeptSettled();
    expect(
      (await readRecoveredEdits(localScope)).find((edit) => edit.documentPath === siblingName)
        ?.markdown,
    ).toBe('sibling draft');
    const visible = location.pathname === brainPath ? page : await openPage();
    expect(visible.pool.getActive()).toBe(visible.entry);
    expect(
      visible.source.toString(),
      'the deletion survives staying in the editor or reopening after Home',
    ).toBe('');
  });
}

test('the first Home save succeeds when first sync finds no edit to replay', async ({ signal }) => {
  const pool = makePool(null, null, undefined, true);
  const documentPath = randomUUID();
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('Expected an active page');
  pool.setActive(documentPath);
  await openWire(entry.provider);
  const server = new Y.Doc();
  homeCleanup.push(() => server.destroy());
  server.getText('source').insert(0, 'unchanged page');
  const read = replayOutbox.readReplayOutboxEntry;
  const lookup = Promise.withResolvers<Awaited<ReturnType<typeof read>>>();
  const releaseLookup = Promise.withResolvers<void>();
  vi.spyOn(replayOutbox, 'readReplayOutboxEntry').mockImplementationOnce(async (key) => {
    const row = await read(key);
    lookup.resolve(row);
    await releaseLookup.promise;
    return row;
  });
  const departure = new AbortController();
  try {
    receiveServerUpdate(entry.provider, documentPath, Y.encodeStateAsUpdate(server));
    receiveServerUpdate(
      entry.provider,
      documentPath,
      Y.encodeStateVector(server),
      messageYjsSyncStep1,
    );
    entry.provider.flushPendingUpdates();
    receiveAcknowledgement(entry.provider, documentPath);
    expect(await lookup.promise).toBeNull();
    expect(entry.hasSynced).toBe(true);
    expect(entry.provider.document.getText('source').toString()).toBe('unchanged page');
    expect(entry.provider.unsyncedChanges).toBe(0);
    const firstHomeSave = pool.prepareForNavigation(departure.signal);
    releaseLookup.resolve();
    await expect(
      firstHomeSave,
      'the first Home request can leave the untouched page',
    ).resolves.toBeUndefined();
  } finally {
    releaseLookup.resolve();
    departure.abort();
    await waitForPageReplay(pool, signal);
  }
});

test('a clean local page can be left while its first synchronization is pending', async ({
  signal,
}) => {
  for (const edit of ['insert', 'delete server text', 'insert then erase', 'untouched'] as const) {
    const pool = new ProviderPool(3, 'ws://localhost:1/collab', {
      storageScope: localBrainScope(randomUUID()),
    });
    pools.push(pool);
    const documentPath = randomUUID();
    const entry = pool.open(documentPath);
    if (entry?.kind !== 'active') throw new Error('Expected an active page');
    const { provider } = entry;
    const source = provider.document.getText('source');

    if (edit === 'delete server text') {
      const server = new Y.Doc();
      homeCleanup.push(() => server.destroy());
      server.getText('source').insert(0, 'server text');
      receiveServerUpdate(provider, documentPath, Y.encodeStateAsUpdate(server));
      expect(source.toString()).toBe('server text');
      source.delete(0, source.length);
      await waitForPageReplay(pool, signal);
    } else if (edit !== 'untouched') {
      source.insert(0, 'draft');
      if (edit === 'insert then erase') source.delete(0, source.length);
    } else {
      await expect(pool.prepareForNavigation()).resolves.toBeUndefined();
      expect(provider.hasUnsyncedChanges).toBe(false);
      expect(Y.decodeStateVector(Y.encodeStateVector(provider.document)).size).toBe(0);
      expect(entry.hasSynced).toBe(false);
    }

    provider.startSync();
    expect(provider.unsyncedChanges, edit).toBe(1);
    expect(entry.persistence, edit).toBeNull();
    expect(source.toString(), edit).toBe(edit === 'insert' ? 'draft' : '');
    if (edit === 'untouched') await expect(pool.prepareForNavigation()).resolves.toBeUndefined();
    else
      await expect(pool.prepareForNavigation(), edit).rejects.toThrow(
        'Pending edits do not have local persistence',
      );
  }
});

test('navigation rejects memory-only edits awaiting disk acknowledgement and allows clean documents', async () => {
  for (const pending of [false, true]) {
    const pool = makePool(null);
    const name = randomUUID();
    const entry = open(pool, name);
    pool.observeDiskAck(name, Y.encodeStateVector(entry.provider.document));
    if (pending) entry.provider.document.getText('source').insert(0, 'offline ');
    entry.provider.unsyncedChanges = 0;
    if (pending)
      await expect(pool.prepareForNavigation()).rejects.toThrow(
        'Pending edits do not have local persistence',
      );
    else await expect(pool.prepareForNavigation()).resolves.toBeUndefined();
    expect(pool.peek(name)).toBe(entry);
    expect(await edits()).toEqual([]);
    expect(showRecoveredEdit).not.toHaveBeenCalled();
  }
});

test.each([true, false])('restart preserves oversized edits, persistence=%s', async (persisted) => {
  const pool = makePool('server-old', null);
  const name = randomUUID();
  const entry = open(pool, name);
  if (persisted) {
    await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
    await entry.persistence?.whenSynced;
  } else expect(entry.persistence).toBeNull();
  pool.observeDiskAck(name, Y.encodeStateVector(entry.provider.document));
  const inserted = 'x'.repeat(1024 * 1024 + 1);
  entry.provider.document.getText('source').insert(0, inserted);
  entry.provider.unsyncedChanges = 0;
  entry.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
  await pool.awaitMismatchSettled();
  const saved = await readRecoveredEdits(localScope);
  expect(saved.some((edit) => edit.markdown === `${inserted}baseline`)).toBe(true);
  expect(showRecoveredEdit).toHaveBeenCalled();
  expect(pool.peek(name)).not.toBe(entry);
});

test('restart captures edits made while clearing persistence into the existing replay outbox', async () => {
  const pool = makePool('server-old', null);
  const name = randomUUID();
  const entry = open(pool, name);
  await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
  const persistence = entry.persistence;
  if (persistence === null) throw new Error('Expected persistence');
  await persistence.whenSynced;
  pool.observeDiskAck(name, Y.encodeStateVector(entry.provider.document));
  entry.provider.document.getText('source').insert(0, 'before ');
  let release = () => {};
  const clear = vi.spyOn(persistence, 'clearData').mockImplementationOnce(() => {
    const { promise, resolve } = Promise.withResolvers<void>();
    release = resolve;
    return promise;
  });
  entry.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
  await vi.waitFor(() => expect(clear).toHaveBeenCalledOnce());
  entry.provider.document.getText('source').insert(0, 'during ');
  const lateName = randomUUID();
  open(pool, lateName).provider.document.getText('source').insert(0, 'late ');
  release();
  await pool.awaitMismatchSettled();
  const buffered = await readReplayOutboxEntry({
    ...localScope,
    branch: UNKNOWN_BRANCH_SENTINEL,
    documentPath: name,
  });
  expect(buffered).not.toBeNull();
  const replica = new Y.Doc();
  try {
    if (buffered !== null) Y.applyUpdate(replica, buffered.fullState);
    expect(replica.getText('source').toString()).toBe('during before baseline');
  } finally {
    replica.destroy();
  }
  const lateBuffer = await readReplayOutboxEntry({
    ...localScope,
    branch: UNKNOWN_BRANCH_SENTINEL,
    documentPath: lateName,
  });
  expect(lateBuffer).not.toBeNull();
  const lateReplica = new Y.Doc();
  try {
    if (lateBuffer !== null) Y.applyUpdate(lateReplica, lateBuffer.fullState);
    expect(lateReplica.getText('source').toString()).toBe('late baseline');
  } finally {
    lateReplica.destroy();
  }
});

test('counter reset must not discard a later unacknowledged edit', async () => {
  const pool = makePool('server-one', scope.accountId, undefined, true);
  const name = randomUUID();
  const entry = pool.open(name);
  if (entry?.kind !== 'active') throw new Error('Expected active entry');
  entry.observerCleanup = () => {};
  pool.setActive(name);
  await openWire(entry.provider);
  const server = new Y.Doc();
  const outgoing: Uint8Array[] = [];
  const capture = ({ message }: onOutgoingMessageParameters) => {
    const frame = readServerSyncUpdate(toUint8Array(message.encoder));
    if (frame?.kind === 'update') outgoing.push(frame.update);
  };
  try {
    server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
    server.getText('source').insert(0, 'baseline');
    receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
    await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
    await entry.persistence?.whenSynced;
    entry.provider.on('outgoingMessage', capture);
    const text = entry.provider.document.getText('source');
    text.insert(text.length, ' first');
    text.insert(text.length, ' second');
    expect(outgoing).toHaveLength(2);
    entry.provider.forceSync();
    const first = outgoing[0];
    if (first === undefined) throw new Error('Missing first update');
    Y.applyUpdate(server, first);
    receiveAcknowledgement(entry.provider, name);
    expect(entry.provider.unsyncedChanges).toBe(0);
    expect(server.getText('source').toString()).toBe('baseline first');
    await pool.closeAndClearPersistence(name, false, 'document-deleted');
    await expectSaved('baseline first second');
  } finally {
    entry.provider.off('outgoingMessage', capture);
    server.destroy();
  }
});

test('mixed-root recovery retains the cached source as well as a newer visual edit', async () => {
  const name = randomUUID();
  const server = new Y.Doc();
  const cached = new Y.Doc();
  try {
    server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
    server.getText('source').insert(0, 'baseline');
    const paragraph = new Y.XmlElement('paragraph');
    const visual = new Y.XmlText();
    paragraph.insert(0, [visual]);
    server.getXmlFragment('default').insert(0, [paragraph]);
    visual.insert(0, 'baseline');
    const snapshot = Y.encodeStateAsUpdate(server);
    Y.applyUpdate(cached, snapshot);
    cached.getText('source').insert(0, 'cached ');
    const { pool, entry } = await openCachedDocument(name, server, cached);
    expect(entry.provider.document.getText('source').toString()).toBe('cached baseline');
    receiveServerUpdate(entry.provider, name, snapshot);
    expect(entry.hasSynced).toBe(true);
    const changed = new Y.XmlElement('paragraph');
    const text = new Y.XmlText();
    changed.insert(0, [text]);
    text.insert(0, 'live visual');
    entry.provider.document.getXmlFragment('default').push([changed]);
    entry.provider.forceSync();
    await pool.closeAndClearPersistence(name, false, 'document-deleted');
    const copies = (await edits()).map((edit) => edit.markdown);
    expect(copies).toContain('cached baseline');
    expect(copies).toContain('baseline\n\nlive visual\n');
  } finally {
    server.destroy();
    cached.destroy();
  }
});

test('a later acknowledged insert cannot acknowledge a cached deletion', async () => {
  const name = randomUUID();
  const server = new Y.Doc();
  const cached = new Y.Doc();
  try {
    server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
    server.getText('source').insert(0, 'baseline');
    const paragraph = new Y.XmlElement('paragraph');
    const visual = new Y.XmlText();
    paragraph.insert(0, [visual]);
    server.getXmlFragment('default').insert(0, [paragraph]);
    visual.insert(0, 'baseline');
    const snapshot = Y.encodeStateAsUpdate(server);
    Y.applyUpdate(cached, snapshot);
    cached.getText('source').delete(0, 4);
    const { pool, entry } = await openCachedDocument(name, server, cached, true);
    expect(entry.provider.document.getText('source').toString()).toBe('line');
    receiveServerUpdate(entry.provider, name, snapshot);
    expect(entry.hasSynced).toBe(true);
    const outgoing: Uint8Array[] = [];
    entry.provider.on('outgoingMessage', ({ message }: onOutgoingMessageParameters) => {
      const frame = readServerSyncUpdate(toUint8Array(message.encoder));
      if (frame?.kind === 'update') outgoing.push(frame.update);
    });
    entry.provider.document.getText('source').insert(0, 'live ');
    expect(outgoing).toHaveLength(1);
    for (const update of outgoing) Y.applyUpdate(server, update);
    expect(server.getText('source').toString()).toContain('base');
    receiveAcknowledgement(entry.provider, name);
    entry.provider.forceSync();
    await pool.closeAndClearPersistence(name, false, 'document-deleted');
    await expectSaved('live line');
  } finally {
    server.destroy();
    cached.destroy();
  }
});

test('a refused update stays recoverable after a later applied update', async () => {
  const pool = makePool('server-one', scope.accountId, undefined, true);
  const name = randomUUID();
  const entry = pool.open(name);
  if (entry?.kind !== 'active') throw new Error('Expected active entry');
  entry.observerCleanup = () => {};
  pool.setActive(name);
  await openWire(entry.provider);
  const server = new Y.Doc();
  const outgoing: Uint8Array[] = [];
  const capture = ({ message }: onOutgoingMessageParameters) => {
    const frame = readServerSyncUpdate(toUint8Array(message.encoder));
    if (frame?.kind === 'update') outgoing.push(frame.update);
  };
  try {
    server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
    server.getText('source').insert(0, 'baseline');
    receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
    await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
    await entry.persistence?.whenSynced;
    entry.provider.on('outgoingMessage', capture);
    const text = entry.provider.document.getText('source');
    text.insert(text.length, ' refused');
    expect(outgoing).toHaveLength(1);
    receiveAcknowledgement(entry.provider, name, false);
    text.insert(text.length, ' accepted');
    expect(outgoing).toHaveLength(2);
    const later = outgoing[1];
    if (later === undefined) throw new Error('Missing later update');
    Y.applyUpdate(server, later);
    receiveAcknowledgement(entry.provider, name);
    expect(server.getText('source').toString()).toBe('baseline');
    entry.provider.forceSync();
    await pool.closeAndClearPersistence(name, false, 'document-deleted');
    await expectSaved('baseline refused accepted');
  } finally {
    entry.provider.off('outgoingMessage', capture);
    server.destroy();
  }
});

test('an acknowledged handshake reply confirms a production cache load', async () => {
  const name = randomUUID();
  const server = new Y.Doc();
  const cached = new Y.Doc();
  try {
    server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
    server.getText('source').insert(0, 'baseline');
    const paragraph = new Y.XmlElement('paragraph');
    const visual = new Y.XmlText();
    paragraph.insert(0, [visual]);
    server.getXmlFragment('default').insert(0, [paragraph]);
    visual.insert(0, 'baseline');
    const snapshot = Y.encodeStateAsUpdate(server);
    Y.applyUpdate(cached, snapshot);
    cached.getText('source').insert(0, 'cached ');
    cached.getText('source').delete('cached base'.length, 4);
    const { pool, entry } = await openCachedDocument(name, server, cached, true);
    expect(entry.provider.document.getText('source').toString()).toBe('cached base');
    await vi.waitFor(() => expect(entry.provider.isAttached).toBe(true));
    const sent = vi.spyOn(entry.provider.configuration.websocketProvider, 'send');
    receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
    const replies = sent.mock.calls.flatMap(([bytes]) => {
      const frame = readServerSyncUpdate(bytes);
      return frame?.kind === 'snapshot' ? [frame.update] : [];
    });
    expect(replies).toHaveLength(1);
    const reply = replies[0];
    if (reply === undefined) throw new Error('Missing handshake reply');
    Y.applyUpdate(server, reply);
    expect(server.getText('source').toString()).toBe('cached base');
    receiveServerUpdate(entry.provider, name, snapshot);
    expect(entry.hasSynced).toBe(true);
    receiveAcknowledgement(entry.provider, name);
    entry.provider.forceSync();
    await pool.closeAndClearPersistence(name, false, 'document-deleted');
    expect(await edits()).toEqual([]);
    expect(showRecoveredEdit).not.toHaveBeenCalled();
  } finally {
    server.destroy();
    cached.destroy();
  }
});

test('a warm-cache viewer stays confirmed after losing a handshake acknowledgement', async () => {
  const name = randomUUID();
  const server = new Y.Doc();
  const cached = new Y.Doc();
  try {
    server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
    server.getText('source').insert(0, 'old baseline');
    server.getText('source').delete(0, 4);
    const snapshot = Y.encodeStateAsUpdate(server);
    Y.applyUpdate(cached, snapshot);
    const { pool, entry } = await openCachedDocument(name, server, cached, true);
    expect(entry.provider.document.getText('source').toString()).toBe('baseline');
    await vi.waitFor(() => expect(entry.provider.isAttached).toBe(true));
    const sent = vi.spyOn(entry.provider.configuration.websocketProvider, 'send');
    receiveServerUpdate(entry.provider, name, snapshot);
    receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
    await reconnectWire(entry.provider);
    receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
    const replies = sent.mock.calls.flatMap(([bytes]) => {
      const frame = readServerSyncUpdate(bytes);
      return frame?.kind === 'snapshot' ? [frame.update] : [];
    });
    expect(replies).toHaveLength(2);
    const reply = replies[1];
    if (reply === undefined) throw new Error('Missing reconnect reply');
    Y.applyUpdate(server, reply);
    receiveAcknowledgement(entry.provider, name);
    expect(entry.provider.unsyncedChanges).toBe(0);
    const vector = Y.encodeStateVector(server);
    server.getText('source').insert(server.getText('source').length, ' teammate');
    receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server, vector));
    expect(entry.provider.document.getText('source').toString()).toBe('baseline teammate');
    await pool.closeAndClearPersistence(name, false, 'document-deleted');
    expect(await edits()).toEqual([]);
    expect(showRecoveredEdit).not.toHaveBeenCalled();
  } finally {
    server.destroy();
    cached.destroy();
  }
});

test('an editor stays confirmed after a lost update acknowledgement and a later acknowledged deletion', async () => {
  const pool = makePool('server-one', scope.accountId, undefined, true);
  const name = randomUUID();
  const entry = pool.open(name);
  if (entry?.kind !== 'active') throw new Error('Expected active entry');
  entry.observerCleanup = () => {};
  pool.setActive(name);
  await openWire(entry.provider);
  const server = new Y.Doc();
  const sent = vi.spyOn(entry.provider.configuration.websocketProvider, 'send');
  try {
    server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
    server.getText('source').insert(0, 'old baseline tail');
    receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
    await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
    await entry.persistence?.whenSynced;
    receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
    receiveAcknowledgement(entry.provider, name);
    expect(entry.provider.unsyncedChanges).toBe(0);
    entry.provider.document.getText('source').delete(0, 4);
    const first = sent.mock.calls.flatMap(([bytes]) => {
      const frame = readServerSyncUpdate(bytes);
      return frame?.kind === 'update' ? [frame.update] : [];
    });
    expect(first).toHaveLength(1);
    for (const update of first) Y.applyUpdate(server, update);
    expect(server.getText('source').toString()).toBe('baseline tail');
    await reconnectWire(entry.provider);
    sent.mockClear();
    receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
    const replies = sent.mock.calls.flatMap(([bytes]) => {
      const frame = readServerSyncUpdate(bytes);
      return frame?.kind === 'snapshot' ? [frame.update] : [];
    });
    expect(replies).toHaveLength(1);
    for (const update of replies) Y.applyUpdate(server, update);
    receiveAcknowledgement(entry.provider, name);
    entry.provider.document.getText('source').delete('baseline'.length, ' tail'.length);
    const later = sent.mock.calls.flatMap(([bytes]) => {
      const frame = readServerSyncUpdate(bytes);
      return frame?.kind === 'update' ? [frame.update] : [];
    });
    expect(later).toHaveLength(1);
    for (const update of later) Y.applyUpdate(server, update);
    receiveAcknowledgement(entry.provider, name);
    expect(entry.provider.unsyncedChanges).toBe(0);
    expect(server.getText('source').toString()).toBe('baseline');
    await pool.closeAndClearPersistence(name, false, 'document-deleted');
    expect(await edits()).toEqual([]);
    expect(showRecoveredEdit).not.toHaveBeenCalled();
  } finally {
    server.destroy();
  }
});

test('an acknowledgement after reattach cannot discard a deletion lost with the previous subscription', async () => {
  const pool = makePool('server-one', scope.accountId, undefined, true);
  const name = randomUUID();
  const entry = pool.open(name);
  if (entry?.kind !== 'active') throw new Error('Expected active entry');
  entry.observerCleanup = () => {};
  pool.setActive(name);
  await openWire(entry.provider);
  const server = new Y.Doc();
  const sent = vi.spyOn(entry.provider.configuration.websocketProvider, 'send');
  const token = (await entry.provider.getToken()) ?? '';
  const gate = Promise.withResolvers<string>();
  onTestFinished(() => gate.resolve(token));
  try {
    server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
    server.getText('source').insert(0, 'baseline');
    receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
    await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
    await entry.persistence?.whenSynced;
    receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
    receiveAcknowledgement(entry.provider, name);
    sent.mockClear();
    entry.provider.document.getText('source').delete(0, 4);
    const lost = sent.mock.calls.flatMap(([bytes]) => {
      const frame = readServerSyncUpdate(bytes);
      return frame?.kind === 'update' ? [frame.decoded] : [];
    });
    expect(lost).toHaveLength(1);
    expect(lost.some((update) => update.ds.clients.size > 0)).toBe(true);
    const previousAddress = entry.provider.effectiveName;
    pool.session.detach(entry.provider);
    entry.provider.configuration.token = () => gate.promise;
    pool.session.attach(entry.provider);
    expect(entry.provider.effectiveName).not.toBe(previousAddress);
    expect(entry.provider.isAttached).toBe(true);
    sent.mockClear();
    entry.provider.document.getText('source').insert(0, 'live ');
    const later = sent.mock.calls.flatMap(([bytes]) => {
      const frame = readServerSyncUpdate(bytes);
      return frame?.kind === 'update' ? [frame.update] : [];
    });
    expect(later).toHaveLength(1);
    gate.resolve(token);
    await vi.waitFor(() =>
      expect(
        sent.mock.calls.some(([bytes]) => {
          const decoder = createDecoder(bytes);
          readVarString(decoder);
          return readVarUint(decoder) === MessageType.Auth;
        }),
      ).toBe(true),
    );
    for (const update of later) Y.applyUpdate(server, update);
    expect(server.getText('source').toString()).toContain('base');
    receiveAcknowledgement(entry.provider, name);
    receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
    expect(entry.provider.document.getText('source').toString()).toBe('live line');
    await pool.closeAndClearPersistence(name, false, 'document-deleted');
    await expectSaved('live line');
  } finally {
    gate.resolve(token);
    server.destroy();
  }
});

test('a partial server deletion receipt cannot confirm the rest of a cached deletion', async () => {
  const name = randomUUID();
  const server = new Y.Doc();
  const cached = new Y.Doc();
  try {
    server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
    server.getText('source').insert(0, 'baseline');
    Y.applyUpdate(cached, Y.encodeStateAsUpdate(server));
    cached.getText('source').delete(0, 4);
    const { pool, entry } = await openCachedDocument(name, server, cached);
    expect(entry.provider.document.getText('source').toString()).toBe('line');
    server.getText('source').delete(0, 2);
    receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
    expect(entry.hasSynced).toBe(true);
    expect(server.getText('source').toString()).toBe('seline');
    expect(entry.provider.document.getText('source').toString()).toBe('line');
    entry.provider.forceSync();
    await pool.closeAndClearPersistence(name, false, 'document-deleted');
    await expectSaved('line');
  } finally {
    server.destroy();
    cached.destroy();
  }
});

test('a server document close cannot strand fully received edits after reauthentication', async () => {
  const pool = makePool('server-one', scope.accountId, undefined, true);
  const name = randomUUID();
  const entry = pool.open(name);
  if (entry?.kind !== 'active') throw new Error('Expected active entry');
  entry.observerCleanup = () => {};
  pool.setActive(name);
  await openWire(entry.provider);
  const server = new Y.Doc();
  const sent = vi.spyOn(entry.provider.configuration.websocketProvider, 'send');
  try {
    server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
    server.getText('source').insert(0, 'baseline');
    receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
    await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
    await entry.persistence?.whenSynced;
    receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
    receiveAcknowledgement(entry.provider, name);
    expect(entry.provider.unsyncedChanges).toBe(0);
    pool.session.liveness.setMode('ping');
    sent.mockClear();
    for (const text of [' one', ' two', ' three'])
      entry.provider.document
        .getText('source')
        .insert(entry.provider.document.getText('source').length, text);
    const lost = sent.mock.calls.filter(
      ([bytes]) => readServerSyncUpdate(bytes)?.kind === 'update',
    );
    expect(lost).toHaveLength(3);
    const previousAddress = entry.provider.effectiveName;
    const transport = wireSessions.get(entry.provider.configuration.websocketProvider);
    if (transport === undefined) throw new Error('Missing controlled transport');
    const socket = transport.latest();
    const closed = createEncoder();
    writeVarString(closed, previousAddress);
    writeVarUint(closed, MessageType.CLOSE);
    writeVarString(closed, 'Brain authorization unavailable');
    sent.mockClear();
    socket.receive(toUint8Array(closed).buffer);
    await vi.waitFor(() =>
      expect(
        sent.mock.calls.some(([bytes]) => {
          const d = createDecoder(bytes);
          readVarString(d);
          return readVarUint(d) === MessageType.Auth;
        }),
      ).toBe(true),
    );
    await vi.waitFor(() => expect(entry.serverDrivenCloseReauthInFlight).toBe(false));
    expect(transport.latest()).toBe(socket);
    expect(socket.readyState).toBe(1);
    receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
    receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
    const replies = sent.mock.calls.flatMap(([bytes]) => {
      const f = readServerSyncUpdate(bytes);
      return f?.kind === 'snapshot' ? [f.update] : [];
    });
    expect(replies).toHaveLength(1);
    for (const update of replies) Y.applyUpdate(server, update);
    receiveAcknowledgement(entry.provider, name);
    expect(server.getText('source').toString()).toBe('baseline one two three');
    expect(entry.provider.unsyncedChanges).toBe(0);
    const vector = Y.encodeStateVector(server);
    server.getText('source').insert(server.getText('source').length, ' teammate');
    receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server, vector));
    await pool.closeAndClearPersistence(name, false, 'document-deleted');
    expect(await edits()).toEqual([]);
    expect(showRecoveredEdit).not.toHaveBeenCalled();
  } finally {
    server.destroy();
  }
});

test('a late receipt from a server-closed document cannot discard an unsent visual edit', async () => {
  const pool = makePool('server-one', scope.accountId, undefined, true);
  const name = randomUUID();
  const entry = pool.open(name);
  if (entry?.kind !== 'active') throw new Error('Expected active entry');
  entry.observerCleanup = () => {};
  pool.setActive(name);
  await openWire(entry.provider);
  const server = new Y.Doc();
  const sent = vi.spyOn(entry.provider.configuration.websocketProvider, 'send');
  try {
    server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
    server.getText('source').insert(0, 'baseline');
    const paragraph = new Y.XmlElement('paragraph');
    const text = new Y.XmlText();
    paragraph.insert(0, [text]);
    server.getXmlFragment('default').insert(0, [paragraph]);
    text.insert(0, 'baseline');
    receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
    await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
    await entry.persistence?.whenSynced;
    receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
    receiveAcknowledgement(entry.provider, name);
    expect(entry.provider.unsyncedChanges).toBe(0);
    pool.session.liveness.setMode('ping');
    sent.mockClear();
    const visual = entry.provider.document.getXmlFragment('default').get(0) as Y.XmlElement;
    (visual.get(0) as Y.XmlText).insert('baseline'.length, ' visual lost');
    expect(
      sent.mock.calls.filter(([bytes]) => readServerSyncUpdate(bytes)?.kind === 'update'),
    ).toHaveLength(1);
    const previousAddress = entry.provider.effectiveName;
    const transport = wireSessions.get(entry.provider.configuration.websocketProvider);
    if (transport === undefined) throw new Error('Missing controlled transport');
    const socket = transport.latest();
    const closed = createEncoder();
    writeVarString(closed, previousAddress);
    writeVarUint(closed, MessageType.CLOSE);
    writeVarString(closed, 'Brain authorization unavailable');
    sent.mockClear();
    socket.receive(toUint8Array(closed).buffer);
    await vi.waitFor(() =>
      expect(
        sent.mock.calls.some(([bytes]) => {
          const d = createDecoder(bytes);
          readVarString(d);
          return readVarUint(d) === MessageType.Auth;
        }),
      ).toBe(true),
    );
    await vi.waitFor(() => expect(entry.serverDrivenCloseReauthInFlight).toBe(false));
    expect(transport.latest()).toBe(socket);
    expect(socket.readyState).toBe(1);
    entry.provider.document.getText('source').insert('baseline'.length, ' source unsent');
    const late = createEncoder();
    writeVarString(late, previousAddress);
    writeVarUint(late, MessageType.SyncStatus);
    writeVarInt(late, 1);
    socket.receive(toUint8Array(late).buffer);
    await pool.closeAndClearPersistence(name, false, 'document-deleted');
    const copies = (await edits()).map((copy) => copy.markdown.trim());
    expect(copies).toContain('baseline visual lost');
    expect(copies).toContain('baseline source unsent');
    expect(copies).toHaveLength(2);
  } finally {
    server.destroy();
  }
});

test('a warm-cache viewer needs no reply receipt after the server snapshot confirms its deletion history', async () => {
  const name = randomUUID();
  const server = new Y.Doc();
  const cached = new Y.Doc();
  try {
    server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
    server.getText('source').insert(0, 'old baseline');
    server.getText('source').delete(0, 4);
    const snapshot = Y.encodeStateAsUpdate(server);
    Y.applyUpdate(cached, snapshot);
    const { pool, entry } = await openCachedDocument(name, server, cached, true);
    expect(entry.provider.document.getText('source').toString()).toBe('baseline');
    const sent = vi.spyOn(entry.provider.configuration.websocketProvider, 'send');
    receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
    expect(
      sent.mock.calls.filter(([bytes]) => readServerSyncUpdate(bytes)?.kind === 'snapshot'),
    ).toHaveLength(1);
    receiveServerUpdate(entry.provider, name, snapshot);
    const teammateUpdates: Uint8Array[] = [];
    server.once('update', (update: Uint8Array) => teammateUpdates.push(update));
    server.getText('source').insert(server.getText('source').length, ' teammate');
    expect(teammateUpdates).toHaveLength(1);
    for (const update of teammateUpdates) {
      expect(Y.decodeUpdate(update).ds.clients.size).toBe(0);
      receiveServerUpdate(entry.provider, name, update, messageYjsUpdate);
    }
    expect(entry.provider.document.getText('source').toString()).toBe('baseline teammate');
    await reconnectWire(entry.provider);
    expect(entry.provider.unsyncedChanges).toBeGreaterThan(0);
    await pool.closeAndClearPersistence(name, false, 'document-deleted');
    expect(await edits()).toEqual([]);
    expect(showRecoveredEdit).not.toHaveBeenCalled();
  } finally {
    server.destroy();
    cached.destroy();
  }
});

test('a receipt overflow preserves content and identifies the lost receipt evidence until reconnect', async () => {
  const pool = makePool('server-one', scope.accountId, undefined, true);
  const name = randomUUID();
  const entry = pool.open(name);
  if (entry?.kind !== 'active') throw new Error('Expected active entry');
  entry.observerCleanup = () => {};
  pool.setActive(name);
  await openWire(entry.provider);
  const server = new Y.Doc();
  const sent = vi.spyOn(entry.provider.configuration.websocketProvider, 'send');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  try {
    server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
    server.getText('source').insert(0, 'baseline');
    receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
    await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
    await entry.persistence?.whenSynced;
    receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
    receiveAcknowledgement(entry.provider, name);
    sent.mockClear();
    const source = entry.provider.document.getText('source');
    for (let index = 0; index < 1026; index++) source.insert(source.length, 'x');
    const outgoing = sent.mock.calls.flatMap(([bytes]) => {
      const frame = readServerSyncUpdate(bytes);
      return frame?.kind === 'update' ? [frame.update] : [];
    });
    expect(outgoing).toHaveLength(1026);
    for (const update of outgoing) {
      Y.applyUpdate(server, update);
      receiveAcknowledgement(entry.provider, name);
    }
    expect(entry.provider.unsyncedChanges).toBe(0);
    const signal = JSON.stringify({
      event: 'ok-collab-receipt-overflow',
      documentPath: name,
      limit: 1024,
    });
    expect(warn.mock.calls.filter(([value]) => value === signal)).toHaveLength(1);
    await pool.preservePendingEdits(name);
    await expectSaved(`baseline${'x'.repeat(1026)}`);
    expect(info.mock.calls).toContainEqual([expect.stringContaining('"receiptOverflowed":true')]);
    await reconnectWire(entry.provider);
    sent.mockClear();
    receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
    const replies = sent.mock.calls.flatMap(([bytes]) => {
      const frame = readServerSyncUpdate(bytes);
      return frame?.kind === 'snapshot' ? [frame.update] : [];
    });
    expect(replies).toHaveLength(1);
    for (const update of replies) Y.applyUpdate(server, update);
    receiveAcknowledgement(entry.provider, name);
    expect(entry.provider.unsyncedChanges).toBe(0);
    info.mockClear();
    await pool.preservePendingEdits(name);
    expect(info.mock.calls).toContainEqual([expect.stringContaining('"receiptOverflowed":false')]);
    expect(info.mock.calls).toContainEqual([expect.stringContaining('"proof":"received"')]);
    expect(await edits()).toHaveLength(1);
  } finally {
    server.destroy();
  }
});

test.each([
  { reason: 'saves-refused-storage-full', recovered: false, delay: 5_000 },
  { reason: 'saves-refused-storage-full', recovered: true, delay: 5_000 },
  { reason: 'project-storage-full', recovered: false, delay: 60_000 },
  { reason: 'project-storage-full', recovered: true, delay: 60_000 },
])(
  'a delayed $reason retry synchronizes its page, recovered=$recovered',
  async ({ reason, recovered, delay }) => {
    const pool = makePool('server-one', scope.accountId, undefined, true);
    const name = randomUUID();
    const entry = pool.open(name);
    if (entry?.kind !== 'active') throw new Error('Expected active entry');
    entry.observerCleanup = () => {};
    pool.setActive(name);
    await openWire(entry.provider);
    const server = new Y.Doc();
    const sent = vi.spyOn(entry.provider.configuration.websocketProvider, 'send');
    try {
      server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
      server.getText('source').insert(0, 'baseline');
      receiveServerAuthentication(entry.provider);
      receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
      await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
      await entry.persistence?.whenSynced;
      receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
      receiveAcknowledgement(entry.provider, name);
      expect(entry.provider.unsyncedChanges).toBe(0);
      pool.session.liveness.setMode('ping');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(Math, 'random').mockReturnValue(1);
      const close = createEncoder();
      writeVarString(close, entry.provider.effectiveName);
      writeVarUint(close, MessageType.CLOSE);
      writeVarString(close, reason);
      const transport = wireSessions.get(entry.provider.configuration.websocketProvider);
      if (transport === undefined) throw new Error('Missing controlled transport');
      transport.latest().receive(toUint8Array(close).buffer);
      if (recovered) {
        await reconnectWire(entry.provider);
        receiveServerAuthentication(entry.provider);
        receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
        receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
        receiveAcknowledgement(entry.provider, name);
        expect(entry.provider.isAuthenticated).toBe(true);
        expect(entry.provider.synced).toBe(true);
        expect(entry.provider.unsyncedChanges).toBe(0);
      }
      const addressBeforeRetry = entry.provider.effectiveName;
      const updates: Uint8Array[] = [];
      server.once('update', (update: Uint8Array) => updates.push(update));
      server.getText('source').insert(server.getText('source').length, ' teammate');
      expect(updates).toHaveLength(1);
      sent.mockClear();
      await vi.advanceTimersByTimeAsync(delay);
      if (!recovered || reason === 'saves-refused-storage-full') {
        expect(
          sent.mock.calls.some(([bytes]) => {
            const d = createDecoder(bytes);
            readVarString(d);
            return readVarUint(d) === MessageType.Auth;
          }),
        ).toBe(true);
      }
      const liveAddresses = new Set(recovered ? [addressBeforeRetry] : []);
      const receiveAtAddress = (address: string, kind: number, payload: Uint8Array) => {
        const packet = createEncoder();
        writeVarString(packet, address);
        writeVarUint(packet, MessageType.Sync);
        writeVarUint(packet, kind);
        writeVarUint8Array(packet, payload);
        transport.latest().receive(toUint8Array(packet).buffer);
      };
      if (recovered) {
        for (const update of updates)
          receiveAtAddress(addressBeforeRetry, messageYjsUpdate, update);
      }
      for (const [bytes] of sent.mock.calls) {
        const decoder = createDecoder(bytes);
        const address = readVarString(decoder);
        const kind = readVarUint(decoder);
        if (kind === MessageType.CLOSE) liveAddresses.delete(address);
        if (kind === MessageType.Auth) liveAddresses.add(address);
        const vector = readServerStateVector(bytes);
        if (vector === null || !liveAddresses.has(address)) continue;
        receiveAtAddress(
          address,
          messageYjsSyncStep2,
          Y.encodeStateAsUpdate(server, Y.encodeStateVector(vector)),
        );
        receiveAtAddress(address, messageYjsSyncStep1, Y.encodeStateVector(server));
      }
      expect(entry.provider.document.getText('source').toString()).toBe('baseline teammate');
      if (recovered) {
        expect(
          sent.mock.calls.some(([bytes]) => {
            const decoder = createDecoder(bytes);
            return (
              readVarString(decoder) === addressBeforeRetry &&
              readVarUint(decoder) === MessageType.CLOSE
            );
          }),
        ).toBe(false);
        expect(entry.provider.effectiveName).toBe(addressBeforeRetry);
      } else {
        expect(entry.provider.effectiveName).not.toBe(addressBeforeRetry);
        const routing = sent.mock.calls.map(([bytes]) => {
          const decoder = createDecoder(bytes);
          return { address: readVarString(decoder), kind: readVarUint(decoder) };
        });
        const closeIndex = routing.findIndex(
          (frame) => frame.address === addressBeforeRetry && frame.kind === MessageType.CLOSE,
        );
        const authIndex = routing.findIndex(
          (frame) =>
            frame.address === entry.provider.effectiveName && frame.kind === MessageType.Auth,
        );
        expect(closeIndex).toBeGreaterThanOrEqual(0);
        expect(authIndex).toBeGreaterThan(closeIndex);
      }
    } finally {
      vi.useRealTimers();
      server.destroy();
    }
  },
);

test.each([
  { ping: false, duringWait: 'none', draw: 1, firstDelay: 250 },
  { ping: true, duringWait: 'none', draw: 1, firstDelay: 250 },
  { ping: false, duringWait: 'close', draw: 1, firstDelay: 250 },
  { ping: true, duringWait: 'close', draw: 1, firstDelay: 250 },
  { ping: true, duringWait: 'suspend', draw: 1, firstDelay: 250 },
  { ping: true, duringWait: 'detach', draw: 1, firstDelay: 250 },
  { ping: true, duringWait: 'dispose', draw: 1, firstDelay: 250 },
  { ping: true, duringWait: 'none', draw: 0, firstDelay: 125 },
  { ping: true, duringWait: 'closing-ack', draw: 1, firstDelay: 250 },
  { ping: false, duringWait: 'persistent', draw: 1, firstDelay: 30_000 },
  { ping: true, duringWait: 'persistent', draw: 1, firstDelay: 30_000 },
])(
  'server sync replies cannot reset the refusal ceiling, ping=$ping, duringWait=$duringWait, draw=$draw',
  async ({ ping, duringWait, draw, firstDelay }) => {
    const pool = makePool('server-one', scope.accountId, undefined, true);
    const name = randomUUID();
    const entry = pool.open(name);
    if (entry?.kind !== 'active') throw new Error('Expected active entry');
    entry.observerCleanup = () => {};
    pool.setActive(name);
    await openWire(entry.provider);
    const server = new Y.Doc();
    const sent = vi.spyOn(entry.provider.configuration.websocketProvider, 'send');
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
      server.getText('source').insert(0, 'baseline');
      receiveServerAuthentication(entry.provider);
      receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
      await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
      await entry.persistence?.whenSynced;
      receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
      receiveAcknowledgement(entry.provider, name);
      entry.provider.document.getText('source').insert('baseline'.length, ' local unsent');
      if (ping) pool.session.liveness.setMode('ping');
      const transport = wireSessions.get(entry.provider.configuration.websocketProvider);
      if (transport === undefined) throw new Error('Missing controlled transport');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      vi.spyOn(Math, 'random').mockReturnValue(draw);
      sent.mockClear();
      for (let attempt = 0; attempt < 10; attempt++) {
        const requestStart = sent.mock.calls.length;
        const closed = createEncoder();
        writeVarString(closed, entry.provider.effectiveName);
        writeVarUint(closed, MessageType.CLOSE);
        writeVarString(closed, 'Reset Connection');
        transport.latest().receive(toUint8Array(closed).buffer);
        await vi.advanceTimersByTimeAsync(0);
        expect(entry.serverDrivenCloseReauthInFlight).toBe(false);
        const requests = sent.mock.calls
          .slice(requestStart)
          .filter(([bytes]) => readServerStateVector(bytes) !== null);
        if (requests.length === 0) break;
        receiveServerAuthentication(entry.provider);
        receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
        receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
      }
      const authenticationFrames = sent.mock.calls.filter(([bytes]) => {
        const decoder = createDecoder(bytes);
        readVarString(decoder);
        return readVarUint(decoder) === MessageType.Auth;
      });
      expect(authenticationFrames).toHaveLength(5);
      await pool.preservePendingEdits(name);
      expect((await edits()).map((edit) => edit.markdown)).toContain('baseline local unsent');
      expect(showRecoveredEdit).toHaveBeenCalledWith(
        scope,
        expect.objectContaining({ markdown: 'baseline local unsent' }),
      );
      pool.session.attach(entry.provider);
      if (duringWait !== 'none' && duringWait !== 'persistent' && duringWait !== 'closing-ack') {
        if (duringWait === 'close')
          await pool.closeAndClearPersistence(name, false, 'document-deleted');
        else if (duringWait === 'suspend') pool.session.suspendSubscription(entry.provider);
        else if (duringWait === 'detach') pool.session.detach(entry.provider);
        else pool.dispose();
        sent.mockClear();
        if (duringWait === 'suspend' || duringWait === 'detach') {
          await vi.advanceTimersByTimeAsync(100);
          if (duringWait === 'suspend') pool.session.resumeSubscription(entry.provider);
          else pool.session.attach(entry.provider);
          await vi.advanceTimersByTimeAsync(0);
          expect(
            sent.mock.calls.filter(([bytes]) => {
              const decoder = createDecoder(bytes);
              readVarString(decoder);
              return readVarUint(decoder) === MessageType.Auth;
            }),
          ).toHaveLength(1);
          sent.mockClear();
        }
        await vi.advanceTimersByTimeAsync(30_000);
        if (duringWait === 'close' || duringWait === 'dispose') expect(sent.mock.calls).toEqual([]);
        expect(
          sent.mock.calls.filter(([bytes]) => {
            const decoder = createDecoder(bytes);
            readVarString(decoder);
            return readVarUint(decoder) === MessageType.Auth;
          }),
        ).toEqual([]);
        await expectSaved('baseline local unsent');
        return;
      }
      let retrySchedules = 1;
      let elapsedBackoffMs = firstDelay;
      if (duringWait === 'persistent') {
        for (const delay of [
          250, 500, 1_000, 2_000, 4_000, 5_000, 5_000, 5_000, 5_000, 5_000, 30_000,
        ]) {
          sent.mockClear();
          await vi.advanceTimersByTimeAsync(delay - 1);
          expect(sent.mock.calls).toEqual([]);
          await vi.advanceTimersByTimeAsync(1);
          expect(
            sent.mock.calls.filter(([bytes]) => {
              const decoder = createDecoder(bytes);
              readVarString(decoder);
              return readVarUint(decoder) === MessageType.Auth;
            }),
          ).toHaveLength(1);
          receiveServerAuthentication(entry.provider);
          receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
          receiveServerUpdate(
            entry.provider,
            name,
            Y.encodeStateVector(server),
            messageYjsSyncStep1,
          );
          const refusal = createEncoder();
          writeVarString(refusal, entry.provider.effectiveName);
          writeVarUint(refusal, MessageType.CLOSE);
          writeVarString(refusal, 'Reset Connection');
          transport.latest().receive(toUint8Array(refusal).buffer);
          retrySchedules += 1;
          elapsedBackoffMs += delay;
        }
      }
      sent.mockClear();
      entry.provider.document.getText('source').insert('baseline local unsent'.length, ' queued');
      entry.provider.forceSync();
      await vi.advanceTimersByTimeAsync(firstDelay - 1);
      const beforeRetryFrames = sent.mock.calls.slice();
      expect(
        beforeRetryFrames.some(([bytes]) => {
          const decoder = createDecoder(bytes);
          readVarString(decoder);
          return readVarUint(decoder) === MessageType.Auth;
        }),
      ).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(
        sent.mock.calls.filter(([bytes]) => {
          const decoder = createDecoder(bytes);
          readVarString(decoder);
          return readVarUint(decoder) === MessageType.Auth;
        }),
      ).toHaveLength(1);
      expect(beforeRetryFrames).toEqual([]);
      server.getText('source').insert(0, 'teammate recovered ');
      receiveServerAuthentication(entry.provider);
      receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
      receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
      const replies = sent.mock.calls.flatMap(([bytes]) => {
        const frame = readServerSyncUpdate(bytes);
        return frame?.kind === 'snapshot' ? [frame.update] : [];
      });
      expect(replies).toHaveLength(1);
      for (const update of replies) Y.applyUpdate(server, update);
      if (duringWait === 'closing-ack') {
        const persistence = entry.persistence;
        if (persistence === null) throw new Error('Expected persistence');
        const { promise, resolve } = Promise.withResolvers<FullStateFlush>();
        const flush = vi.spyOn(persistence, 'flushFullState').mockReturnValueOnce(promise);
        const destroy = vi.spyOn(entry.provider, 'destroy');
        try {
          pool.close(name);
          expect(flush).toHaveBeenCalledOnce();
          expect(destroy).not.toHaveBeenCalled();
          expect(entry.provider.unsyncedChanges).toBeGreaterThan(0);
          receiveAcknowledgement(entry.provider, name);
          expect(entry.provider.unsyncedChanges).toBe(0);
          expect(
            info.mock.calls.filter(([value]) =>
              String(value).includes('"event":"ok-provider-server-driven-close-recovered"'),
            ),
          ).toEqual([]);
        } finally {
          resolve('loaded-into-document');
        }
        await vi.waitFor(() => expect(destroy).toHaveBeenCalledOnce());
        await expectSaved('baseline local unsent');
        expect(server.getText('source').toString()).toBe(
          'teammate recovered baseline local unsent queued',
        );
        return;
      }
      receiveAcknowledgement(entry.provider, name);
      expect(entry.provider.unsyncedChanges).toBe(0);
      const recovered = info.mock.calls
        .map(([value]) => String(value))
        .filter((value) => value.includes('"event":"ok-provider-server-driven-close-recovered"'))
        .map((value) => JSON.parse(value));
      expect(recovered).toHaveLength(1);
      expect(recovered[0]).toMatchObject({ documentPath: name, retrySchedules });
      expect(recovered[0].backoffMs).toBe(elapsedBackoffMs);
      expect(server.getText('source').toString()).toBe(
        'teammate recovered baseline local unsent queued',
      );
      expect(entry.provider.document.getText('source').toString()).toBe(
        'teammate recovered baseline local unsent queued',
      );
      sent.mockClear();
      const closed = createEncoder();
      writeVarString(closed, entry.provider.effectiveName);
      writeVarUint(closed, MessageType.CLOSE);
      writeVarString(closed, 'Reset Connection');
      transport.latest().receive(toUint8Array(closed).buffer);
      await vi.waitFor(() => expect(entry.serverDrivenCloseReauthInFlight).toBe(false));
      expect(
        sent.mock.calls.filter(([bytes]) => {
          const decoder = createDecoder(bytes);
          readVarString(decoder);
          return readVarUint(decoder) === MessageType.Auth;
        }),
      ).toHaveLength(1);
      receiveServerAuthentication(entry.provider);
      receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
      receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
      expect(entry.provider.unsyncedChanges).toBeGreaterThan(0);
      receiveAcknowledgement(entry.provider, name);
      expect(entry.provider.unsyncedChanges).toBe(0);
      expect(
        info.mock.calls.filter(([value]) =>
          String(value).includes('"event":"ok-provider-server-driven-close-recovered"'),
        ),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      server.destroy();
    }
  },
);

test.each([
  'Reconnect to refresh authentication',
  'Connection failed',
  'Collaboration state unavailable',
])(
  'physical socket closes rejoin every page without consuming document retries: %s',
  async (reason) => {
    const pool = makePool('server-one', scope.accountId, undefined, true);
    const name = randomUUID();
    const entry = pool.open(name);
    if (entry?.kind !== 'active') throw new Error('Expected active entry');
    entry.observerCleanup = () => {};
    pool.setActive(name);
    await openWire(entry.provider);
    const server = new Y.Doc();
    try {
      server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'shared-epoch');
      server.getText('source').insert(0, 'baseline');
      receiveServerAuthentication(entry.provider);
      receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
      await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
      await entry.persistence?.whenSynced;
      receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
      receiveAcknowledgement(entry.provider, name);
      entry.provider.document.getText('source').insert('baseline'.length, ' physical local');
      const transport = wireSessions.get(entry.provider.configuration.websocketProvider);
      if (transport === undefined) throw new Error('Missing controlled transport');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      for (let attempt = 0; attempt < 7; attempt++) {
        const previous = transport.latest();
        previous.closeFromServer(1011, reason);
        void entry.provider.configuration.websocketProvider.connect();
        await vi.advanceTimersByTimeAsync(0);
        expect(transport.latest()).not.toBe(previous);
        transport.latest().open();
        await vi.advanceTimersByTimeAsync(0);
        expect(transport.latest().sentKinds()).toContain('0');
        receiveServerAuthentication(entry.provider);
      }
      const sent = vi.spyOn(entry.provider.configuration.websocketProvider, 'send');
      const previousAddress = entry.provider.effectiveName;
      const close = createEncoder();
      writeVarString(close, previousAddress);
      writeVarUint(close, MessageType.CLOSE);
      writeVarString(close, 'Reset Connection');
      transport.latest().receive(toUint8Array(close).buffer);
      await vi.advanceTimersByTimeAsync(0);
      expect(entry.provider.effectiveName).not.toBe(previousAddress);
      expect(entry.provider.isAuthenticated).toBe(false);
      expect(
        sent.mock.calls.some(([bytes]) => {
          const decoder = createDecoder(bytes);
          return (
            readVarString(decoder) === entry.provider.effectiveName &&
            readVarUint(decoder) === MessageType.Auth
          );
        }),
      ).toBe(true);
      receiveServerAuthentication(entry.provider);
      sent.mockClear();
      receiveServerUpdate(entry.provider, name, Y.encodeStateAsUpdate(server));
      receiveServerUpdate(entry.provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
      const replies = sent.mock.calls.flatMap(([bytes]) => {
        const frame = readServerSyncUpdate(bytes);
        return frame?.kind === 'snapshot' ? [frame.update] : [];
      });
      expect(replies).toHaveLength(1);
      for (const update of replies) Y.applyUpdate(server, update);
      receiveAcknowledgement(entry.provider, name);
      expect(server.getText('source').toString()).toBe('baseline physical local');
      await pool.closeAndClearPersistence(name, false, 'document-deleted');
      expect(await edits()).toEqual([]);
    } finally {
      vi.useRealTimers();
      server.destroy();
    }
  },
);
