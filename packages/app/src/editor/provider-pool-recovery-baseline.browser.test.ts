import { MessageType } from '@hocuspocus/provider';
import { COLLABORATION_REJECTION, LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import {
  createEncoder,
  toUint8Array,
  writeVarInt,
  writeVarString,
  writeVarUint,
  writeVarUint8Array,
} from 'lib0/encoding';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { messageYjsSyncStep1, messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import { fakeCollabSockets } from '../lib/fake-collab-socket.test-helper';
import { ProviderPool } from './provider-pool.test-helper';
import { readRecoveredEdits } from './recovered-edits';
import { readServerSyncUpdate } from './server-sync-update';
import { cloudBrainScope } from './stored-names.test-helper';

vi.mock('./recovered-edits-notice', () => ({
  showRecoveredEdit: vi.fn(),
  showRecoveryFailure: vi.fn(),
}));

vi.mock('@/lib/cloud-connection-copy', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cloud-connection-copy')>()),
  isCloudBrain: () => true,
}));

const namespace = 'https://cloud.example.com/projects/recovery-baseline';
const ACCOUNT = 'account-a';
const pools: ProviderPool[] = [];
const sessions: CollaborationSession[] = [];
const wireSessions = new WeakMap<
  CollaborationSession['websocket'],
  ReturnType<typeof fakeCollabSockets>
>();

type ActiveEntry = Extract<NonNullable<ReturnType<ProviderPool['open']>>, { kind: 'active' }>;

function createPool() {
  const transport = fakeCollabSockets();
  const session = new CollaborationSession(
    'ws://127.0.0.1:1/collab',
    new CollaborationLifecycle(),
    {
      websocket: { WebSocketPolyfill: transport.Socket },
    },
  );
  sessions.push(session);
  wireSessions.set(session.websocket, transport);
  const pool = new ProviderPool(10, 'ws://127.0.0.1:1/collab', {
    accountId: ACCOUNT,
    storageNamespace: namespace,
    peekStoredLineageEpoch: async () => null,
    session,
  });
  pools.push(pool);
  pool.setTabIdentity({ principalId: ACCOUNT, tabSessionId: crypto.randomUUID() });
  pool.setExpectedServerInstanceId('server-one');
  return pool;
}

function activeEntry(entry: ReturnType<ProviderPool['open']>): ActiveEntry {
  if (entry?.kind !== 'active') throw new Error('expected an active pool entry');
  return entry;
}

function wireFor(entry: ActiveEntry) {
  const wire = wireSessions.get(entry.provider.configuration.websocketProvider);
  if (wire === undefined) throw new Error('Missing controlled transport');
  return wire;
}

function sendFromServer(entry: ActiveEntry, syncType: number, update: Uint8Array) {
  const encoder = createEncoder();
  writeVarString(encoder, entry.provider.effectiveName);
  writeVarUint(encoder, MessageType.Sync);
  writeVarUint(encoder, syncType);
  writeVarUint8Array(encoder, update);
  wireFor(entry).latest().receive(toUint8Array(encoder).buffer);
}

function acknowledgeFromServer(entry: ActiveEntry) {
  const encoder = createEncoder();
  writeVarString(encoder, entry.provider.effectiveName);
  writeVarUint(encoder, MessageType.SyncStatus);
  writeVarInt(encoder, 1);
  wireFor(entry).latest().receive(toUint8Array(encoder).buffer);
}

async function connectWire(entry: ActiveEntry, server: Y.Doc) {
  const wire = wireFor(entry);
  void entry.provider.configuration.websocketProvider.connect();
  await vi.waitFor(() => expect(wire.sockets.length).toBeGreaterThan(0));
  wire.latest().open();
  await vi.waitFor(() => expect(wire.latest().sentKinds()).toContain('0'));
  sendFromServer(entry, messageYjsSyncStep2, Y.encodeStateAsUpdate(server));
  sendFromServer(entry, messageYjsSyncStep1, Y.encodeStateVector(server));
  acknowledgeFromServer(entry);
  expect(entry.provider.unsyncedChanges).toBe(0);
}

async function reconnectWire(entry: ActiveEntry, duringOutage: () => void) {
  const wire = wireFor(entry);
  const previous = wire.latest();
  previous.closeFromServer(1006, '');
  duringOutage();
  void entry.provider.configuration.websocketProvider.connect();
  await vi.waitFor(() => expect(wire.latest()).not.toBe(previous));
  wire.latest().open();
  await vi.waitFor(() => expect(wire.latest().sentKinds()).toContain('0'));
}

function sentUpdates(entry: ActiveEntry) {
  return wireFor(entry)
    .latest()
    .sent.flatMap((bytes) => {
      if (!(bytes instanceof Uint8Array)) return [];
      const frame = readServerSyncUpdate(bytes);
      return frame?.kind === 'update' ? [frame.update] : [];
    });
}

function typeParagraph(doc: Y.Doc, text: string) {
  doc.transact(() => {
    const fragment = doc.getXmlFragment('default');
    let paragraph = fragment.get(0);
    if (!(paragraph instanceof Y.XmlElement)) {
      paragraph = new Y.XmlElement('paragraph');
      paragraph.insert(0, [new Y.XmlText()]);
      fragment.insert(0, [paragraph]);
    }
    const textNode = (paragraph as Y.XmlElement).get(0) as Y.XmlText;
    textNode.insert(textNode.length, text);
  });
}

afterEach(async () => {
  for (const pool of pools.splice(0)) {
    for (const documentPath of pool.entries.keys())
      await pool.closeAndClearPersistence(documentPath).catch(() => {});
    pool.dispose();
  }
  for (const session of sessions.splice(0)) session.dispose();
});

async function recoveredCopies(documentPath: string) {
  return (
    await readRecoveredEdits({
      namespace,
      accountId: ACCOUNT,
      storageScope: cloudBrainScope(ACCOUNT),
    })
  )
    .filter((edit) => edit.documentPath === documentPath)
    .map((edit) => edit.markdown);
}

async function openSyncedPage(pool: ProviderPool, documentPath: string, page?: string) {
  const entry = activeEntry(pool.open(documentPath));
  entry.observerCleanup = () => {};
  const server = new Y.Doc();
  onTestFinished(() => server.destroy());
  server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'lineage-one');
  if (page !== undefined) {
    server.getText('source').insert(0, `${page}\n`);
    typeParagraph(server, page);
  }
  pool.setActive(documentPath);
  await connectWire(entry, server);
  expect(entry.hasSynced).toBe(true);
  return { entry, server, client: entry.provider.document };
}

function settleOnServer(
  entry: ActiveEntry,
  server: Y.Doc,
  client: Y.Doc,
  mirror: (server: Y.Doc) => void,
) {
  Y.applyUpdate(server, Y.encodeStateAsUpdate(client, Y.encodeStateVector(server)));
  const beforeObserver = Y.encodeStateVector(server);
  mirror(server);
  sendFromServer(entry, messageYjsUpdate, Y.encodeStateAsUpdate(server, beforeObserver));
  acknowledgeFromServer(entry);
  expect(entry.provider.unsyncedChanges).toBe(0);
}

test('a page deleted elsewhere after edits the server already settled keeps one recovery copy of the unsent edits', async () => {
  const pool = createPool();
  const documentPath = `page-${crypto.randomUUID()}`;
  const { entry, server, client } = await openSyncedPage(pool, documentPath);

  typeParagraph(client, 'Online line.');
  expect(entry.provider.unsyncedChanges).toBe(1);
  settleOnServer(entry, server, client, (doc) => doc.getText('source').insert(0, 'Online line.\n'));
  expect(client.getText('source').toString()).toBe('Online line.\n');

  typeParagraph(client, ' Offline edit that was never sent.');
  expect(entry.provider.unsyncedChanges).toBe(1);

  await pool.closeAndClearPersistence(documentPath, false, 'document-deleted');

  expect(await recoveredCopies(documentPath)).toEqual([
    'Online line. Offline edit that was never sent.\n',
  ]);
});

test('a page deleted elsewhere after online rich-text typing and an offline page-text edit keeps one copy with the unsent edit', async () => {
  const pool = createPool();
  const documentPath = `page-${crypto.randomUUID()}`;
  const { entry, server, client } = await openSyncedPage(pool, documentPath);

  typeParagraph(client, 'Online line.');
  settleOnServer(entry, server, client, (doc) => doc.getText('source').insert(0, 'Online line.\n'));
  expect(client.getText('source').toString()).toBe('Online line.\n');

  const source = client.getText('source');
  source.insert(source.length, 'Offline line.\n');
  expect(entry.provider.unsyncedChanges).toBe(1);

  await pool.closeAndClearPersistence(documentPath, false, 'document-deleted');

  expect(await recoveredCopies(documentPath)).toEqual(['Online line.\nOffline line.\n']);
});

test('a page deleted elsewhere keeps the unsent rich-text deletion beside an unsent page-text insertion', async () => {
  const pool = createPool();
  const documentPath = `page-${crypto.randomUUID()}`;
  const { entry, server, client } = await openSyncedPage(pool, documentPath);

  client.getText('source').insert(0, 'Online line.\n');
  settleOnServer(entry, server, client, (doc) => typeParagraph(doc, 'Online line.'));
  const paragraph = client.getXmlFragment('default').get(0) as Y.XmlElement;
  expect((paragraph.get(0) as Y.XmlText).toString()).toBe('Online line.');

  const source = client.getText('source');
  source.insert(source.length, 'Offline line.\n');
  (paragraph.get(0) as Y.XmlText).delete(0, 'Online '.length);

  await pool.closeAndClearPersistence(documentPath, false, 'document-deleted');

  const copies = await recoveredCopies(documentPath);
  expect(copies).toContain('Online line.\nOffline line.\n');
  expect(copies.some((markdown) => markdown.trim() === 'line.')).toBe(true);
  expect(copies).toHaveLength(2);
});

test('an edit refused after the server settled earlier typing keeps one recovery copy of the unsent rich-text edit', async () => {
  const pool = createPool();
  const documentPath = `page-${crypto.randomUUID()}`;
  const { entry, server, client } = await openSyncedPage(pool, documentPath);

  typeParagraph(client, 'Online line.');
  settleOnServer(entry, server, client, (doc) => doc.getText('source').insert(0, 'Online line.\n'));
  typeParagraph(client, ' Refused edit.');
  expect(entry.provider.unsyncedChanges).toBe(1);

  entry.provider.emit('authenticationFailed', {
    reason: COLLABORATION_REJECTION.editAccessRequired,
  });

  await expect.poll(() => recoveredCopies(documentPath)).toEqual(['Online line. Refused edit.\n']);
});

test('a page with saved content deleted elsewhere after an offline page-text insertion and rich-text deletion keeps both unsent edits', async () => {
  const pool = createPool();
  const documentPath = `page-${crypto.randomUUID()}`;
  const { entry, client } = await openSyncedPage(pool, documentPath, 'Alpha Beta');
  const paragraph = client.getXmlFragment('default').get(0) as Y.XmlElement;
  expect(client.getText('source').toString()).toBe('Alpha Beta\n');
  expect((paragraph.get(0) as Y.XmlText).toString()).toBe('Alpha Beta');

  client.getText('source').insert(0, 'Source add. ');
  (paragraph.get(0) as Y.XmlText).delete('Alpha '.length, 'Beta'.length);
  expect(entry.provider.unsyncedChanges).toBeGreaterThan(0);

  await pool.closeAndClearPersistence(documentPath, false, 'document-deleted');

  const copies = await recoveredCopies(documentPath);
  expect(copies).toContain('Source add. Alpha Beta\n');
  expect(copies.some((markdown) => markdown.trim() === 'Alpha')).toBe(true);
  expect(copies).toHaveLength(2);
});

test('a page replaced by another version after offline edits in both editors keeps every unsent edit', async () => {
  const pool = createPool();
  const documentPath = `page-${crypto.randomUUID()}`;
  const { entry, client } = await openSyncedPage(pool, documentPath, 'Alpha Beta');
  const paragraph = client.getXmlFragment('default').get(0) as Y.XmlElement;
  client.getText('source').insert(0, 'Source add. ');
  (paragraph.get(0) as Y.XmlText).delete('Alpha '.length, 'Beta'.length);

  const replacement = new Y.Doc();
  onTestFinished(() => replacement.destroy());
  replacement.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'lineage-two');
  replacement.getText('source').insert(0, 'Replacement page.\n');
  typeParagraph(replacement, 'Replacement page.');
  sendFromServer(entry, messageYjsSyncStep2, Y.encodeStateAsUpdate(replacement));
  entry.provider.emit('authenticationFailed', { reason: 'doc-lineage-mismatch' });
  await expect.poll(() => pool.entries.get(documentPath)?.provider).not.toBe(entry.provider);

  const copies = await recoveredCopies(documentPath);
  expect(copies).toContain('Source add. Alpha Beta\n');
  expect(copies.some((markdown) => markdown.trim() === 'Alpha')).toBe(true);
  expect(copies).toHaveLength(2);
});

test('a page deleted elsewhere after a resync while two rich-text edits were in flight keeps the edit the server never acknowledged', async () => {
  const pool = createPool();
  const documentPath = `page-${crypto.randomUUID()}`;
  const { entry, server, client } = await openSyncedPage(pool, documentPath);

  typeParagraph(client, 'First.');
  typeParagraph(client, ' Second.');
  expect(entry.provider.unsyncedChanges).toBe(2);
  const first = sentUpdates(entry)[0];
  if (first === undefined) throw new Error('Missing first outgoing update');
  Y.applyUpdate(server, first);
  entry.provider.forceSync();
  acknowledgeFromServer(entry);
  expect(entry.provider.unsyncedChanges).toBe(0);

  const source = client.getText('source');
  source.insert(source.length, 'Offline line.\n');

  await pool.closeAndClearPersistence(documentPath, false, 'document-deleted');

  const copies = await recoveredCopies(documentPath);
  expect(copies).toContain('Offline line.\n');
  expect(copies).toContain('First. Second.\n');
  expect(copies).toHaveLength(2);
});

test('a page deleted elsewhere after a resync while a rich-text deletion was in flight keeps the unacknowledged deletion', async () => {
  const pool = createPool();
  const documentPath = `page-${crypto.randomUUID()}`;
  const { entry, server, client } = await openSyncedPage(pool, documentPath, 'Alpha Beta');
  const paragraph = client.getXmlFragment('default').get(0) as Y.XmlElement;

  (paragraph.get(0) as Y.XmlText).insert(0, 'Gamma ');
  (paragraph.get(0) as Y.XmlText).delete('Gamma Alpha '.length, 'Beta'.length);
  expect(entry.provider.unsyncedChanges).toBe(2);
  const first = sentUpdates(entry)[0];
  if (first === undefined) throw new Error('Missing first outgoing update');
  Y.applyUpdate(server, first);
  entry.provider.forceSync();
  acknowledgeFromServer(entry);
  expect(entry.provider.unsyncedChanges).toBe(0);

  client.getText('source').insert(0, 'Source add. ');

  await pool.closeAndClearPersistence(documentPath, false, 'document-deleted');

  const copies = await recoveredCopies(documentPath);
  expect(copies).toContain('Source add. Alpha Beta\n');
  expect(copies.some((markdown) => markdown.trim() === 'Gamma Alpha')).toBe(true);
  expect(copies).toHaveLength(2);
});

test('a page deleted elsewhere after a reconnect keeps a rich-text edit lost with the closed connection beside the unsent page-text edit', async () => {
  const pool = createPool();
  const documentPath = `page-${crypto.randomUUID()}`;
  const { entry, server, client } = await openSyncedPage(pool, documentPath);

  typeParagraph(client, 'Lost line.');
  const source = client.getText('source');
  await reconnectWire(entry, () => source.insert(0, 'Queued line.\n'));
  sendFromServer(
    entry,
    messageYjsSyncStep2,
    Y.encodeStateAsUpdate(server, Y.encodeStateVector(client)),
  );
  sendFromServer(entry, messageYjsSyncStep1, Y.encodeStateVector(server));
  const queued = sentUpdates(entry);
  expect(queued).toHaveLength(1);
  for (const update of queued) Y.applyUpdate(server, update);
  acknowledgeFromServer(entry);
  source.insert(source.length, 'Unsent line.\n');

  await pool.closeAndClearPersistence(documentPath, false, 'document-deleted');

  const copies = await recoveredCopies(documentPath);
  expect(copies).toContain('Lost line.\n');
  expect(copies).toContain('Queued line.\nUnsent line.\n');
  expect(copies).toHaveLength(2);
});

test('a page deleted elsewhere after a reconnect keeps a rich-text deletion lost with the closed connection', async () => {
  const pool = createPool();
  const documentPath = `page-${crypto.randomUUID()}`;
  const { entry, server, client } = await openSyncedPage(pool, documentPath, 'Alpha Beta');
  const paragraph = client.getXmlFragment('default').get(0) as Y.XmlElement;

  (paragraph.get(0) as Y.XmlText).delete('Alpha '.length, 'Beta'.length);
  const source = client.getText('source');
  await reconnectWire(entry, () => source.insert(0, 'Queued line.\n'));
  sendFromServer(
    entry,
    messageYjsSyncStep2,
    Y.encodeStateAsUpdate(server, Y.encodeStateVector(client)),
  );
  sendFromServer(entry, messageYjsSyncStep1, Y.encodeStateVector(server));
  const queued = sentUpdates(entry);
  expect(queued).toHaveLength(1);
  for (const update of queued) Y.applyUpdate(server, update);
  acknowledgeFromServer(entry);
  source.insert(source.length, 'Unsent line.\n');

  await pool.closeAndClearPersistence(documentPath, false, 'document-deleted');

  const copies = await recoveredCopies(documentPath);
  expect(copies).toContain('Queued line.\nAlpha Beta\nUnsent line.\n');
  expect(copies.some((markdown) => markdown.trim() === 'Alpha')).toBe(true);
  expect(copies).toHaveLength(2);
});

test('a page deleted elsewhere after an acknowledged rich-text deletion and an offline page-text insertion keeps one copy', async () => {
  const pool = createPool();
  const documentPath = `page-${crypto.randomUUID()}`;
  const { entry, server, client } = await openSyncedPage(pool, documentPath, 'Alpha Beta');
  const paragraph = client.getXmlFragment('default').get(0) as Y.XmlElement;

  (paragraph.get(0) as Y.XmlText).delete('Alpha '.length, 'Beta'.length);
  settleOnServer(entry, server, client, (doc) =>
    doc.getText('source').delete('Alpha '.length, 'Beta'.length),
  );
  expect(client.getText('source').toString()).toBe('Alpha \n');

  client.getText('source').insert(0, 'Source add. ');

  await pool.closeAndClearPersistence(documentPath, false, 'document-deleted');

  expect(await recoveredCopies(documentPath)).toEqual(['Source add. Alpha \n']);
});
