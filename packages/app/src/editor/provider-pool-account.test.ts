import { randomUUID } from 'node:crypto';
import { LINEAGE_DOC_ID_KEY, LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import { parseHocuspocusAuthToken } from '@inkeep/openknowledge-server';
import { afterEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { createClientPersistence } from './client-persistence';
import { ProviderPool } from './provider-pool.test-helper';
import { readReplayOutboxEntry, writeReplayOutboxEntry } from './replay-outbox';
import { cloudBrainScope, TEST_CLOUD_BRAIN_ID } from './stored-names.test-helper';

const pools: ProviderPool[] = [];
const namespace = 'https://cloud.example.com/projects/project-a';

function createPool(accountId: string, serverInstanceId = 'server-one') {
  const pool = new ProviderPool(3, 'ws://localhost:1/collab', {
    accountId,
    storageNamespace: namespace,
  });
  pools.push(pool);
  pool.setTabIdentity({ principalId: accountId, tabSessionId: randomUUID() });
  pool.setExpectedServerInstanceId(serverInstanceId);
  return pool;
}

async function open(pool: ProviderPool, docName: string) {
  const entry = pool.open(docName);
  if (entry?.kind !== 'active') throw new Error('Expected active document');
  entry.observerCleanup = () => {};
  entry.provider.document.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'lineage-one');
  entry.provider.emit('synced', { state: true });
  await expect.poll(() => entry.persistence).not.toBeNull();
  await entry.persistence?.whenSynced;
  return entry;
}

afterEach(() => {
  for (const pool of pools.splice(0)) pool.dispose();
});

test('pending edits are isolated through account A to B to A across server restart', async () => {
  const docName = `account-${randomUUID()}`;
  const accountA = createPool('account-a');
  const first = await open(accountA, docName);
  first.provider.document.getText('source').insert(0, 'private pending edit');
  await accountA.prepareForNavigation();
  accountA.dispose();

  const accountB = createPool('account-b', 'server-two');
  const other = await open(accountB, docName);
  expect(other.provider.document.getText('source').toString()).toBe('');
  accountB.dispose();

  const returned = createPool('account-a', 'server-two');
  const restored = await open(returned, docName);
  expect(restored.provider.document.getText('source').toString()).toBe('private pending edit');
});

test('account cache merges concurrent server changes after restart without duplicating items', async () => {
  const docName = `merge-${randomUUID()}`;
  const server = new Y.Doc();
  server.getText('source').insert(0, 'baseline');
  server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'lineage-one');
  const firstPool = createPool('account-a');
  const first = await open(firstPool, docName);
  Y.applyUpdate(first.provider.document, Y.encodeStateAsUpdate(server));
  first.provider.document.getText('source').insert(0, 'local ');
  await firstPool.prepareForNavigation();
  firstPool.dispose();
  server.getText('source').insert(server.getText('source').length, ' remote');
  const secondPool = createPool('account-a', 'server-two');
  const second = await open(secondPool, docName);
  Y.applyUpdate(second.provider.document, Y.encodeStateAsUpdate(server));
  Y.applyUpdate(server, Y.encodeStateAsUpdate(second.provider.document));
  Y.applyUpdate(second.provider.document, Y.encodeStateAsUpdate(server));
  expect(second.provider.document.getText('source').toString()).toBe('local baseline remote');
  expect(server.getText('source').toString()).toBe('local baseline remote');
  server.destroy();
});

test('changing the cloud kernel instance preserves live unsynced edits and persistence', async () => {
  const pool = createPool('account-a');
  const docName = `live-${randomUUID()}`;
  const entry = await open(pool, docName);
  entry.provider.document.getText('source').insert(0, 'pending');
  const persistence = entry.persistence;
  pool.setExpectedServerInstanceId('server-two');
  expect(pool.entries.get(docName)).toBe(entry);
  expect(entry.persistence).toBe(persistence);
  expect(entry.provider.document.getText('source').toString()).toBe('pending');
  expect(JSON.parse(String(await entry.provider.getToken()))).toMatchObject({
    principalId: 'account-a',
  });
  expect(JSON.parse(String(await entry.provider.getToken()))).not.toHaveProperty(
    'expectedServerInstanceId',
  );
});

test('failed local flush rejects navigation and retains the live document', async () => {
  const pool = createPool('account-a');
  const docName = `failure-${randomUUID()}`;
  const entry = await open(pool, docName);
  entry.provider.document.getText('source').insert(0, 'pending');
  if (!entry.persistence) throw new Error('Expected persistence');
  vi.spyOn(entry.persistence, 'flushFullState').mockRejectedValueOnce(new Error('disk full'));
  await expect(pool.prepareForNavigation()).rejects.toThrow('disk full');
  expect(pool.entries.get(docName)).toBe(entry);
  expect(entry.provider.document.getText('source').toString()).toBe('pending');
});

test('pending edits without persistence reject navigation', async () => {
  const pool = new ProviderPool(3, 'ws://localhost:1/collab', {
    accountId: 'a',
    storageNamespace: namespace,
  });
  pools.push(pool);
  const entry = pool.open(`missing-${randomUUID()}`);
  if (entry?.kind !== 'active') throw new Error('Expected entry');
  entry.provider.document.getText('source').insert(0, 'pending');
  await expect(pool.prepareForNavigation()).rejects.toThrow('Pending edits');
});

test('principal mismatch disconnects without deleting pending account data', async () => {
  const pool = createPool('account-a');
  const entry = await open(pool, `mismatch-${randomUUID()}`);
  entry.provider.document.getText('source').insert(0, 'pending');
  const mismatch = vi.fn();
  pool.setOnPrincipalMismatch(mismatch);
  entry.provider.emit('authenticationFailed', { reason: 'principal_mismatch' });
  expect(mismatch).toHaveBeenCalledOnce();
  expect(entry.provider.document.getText('source').toString()).toBe('pending');
  await expect(pool.prepareForNavigation()).resolves.toBeUndefined();
  expect(() => pool.setTabIdentity({ principalId: 'account-b', tabSessionId: 'b' })).toThrow(
    'Cannot change',
  );
});

test('account-owned cache does not adopt legacy unowned data', async () => {
  const docName = `legacy-${randomUUID()}`;
  const oldDoc = new Y.Doc();
  const old = createClientPersistence({
    storageScope: cloudBrainScope('account-a'),
    branch: 'main',
    serverInstanceId: 'server-one',
    docName,
    doc: oldDoc,
  });
  await old.whenSynced;
  oldDoc.getText('source').insert(0, 'unowned');
  await old.flushFullState();
  await old.destroy();
  oldDoc.destroy();
  const entry = await open(createPool('account-a'), docName);
  expect(entry.provider.document.getText('source').toString()).toBe('');
});

test('replay outboxes are isolated by account within the same brain', async () => {
  const docName = `outbox-${randomUUID()}`;
  const key = { branch: 'main', docName, storageScope: cloudBrainScope('a') };
  const doc = new Y.Doc();
  doc.getText('source').insert(0, 'private');
  const state = Y.encodeStateAsUpdate(doc);
  await writeReplayOutboxEntry(key, { delta: state, fullState: state });
  expect(await readReplayOutboxEntry({ ...key, storageScope: cloudBrainScope('b') })).toBeNull();
  expect(await readReplayOutboxEntry(key)).not.toBeNull();
  doc.destroy();
});

test('account-bound pools require a brain namespace', () => {
  expect(() => new ProviderPool(3, 'ws://localhost:1/collab', { accountId: 'a' })).toThrow(
    'project namespace',
  );
});

test('account-owned caches remain isolated between brains', async () => {
  const docName = `project-${randomUUID()}`;
  const source = await open(createPool('account-a'), docName);
  source.provider.document.getText('source').insert(0, 'project-a-only');
  await pools[0]?.prepareForNavigation();
  const otherPool = new ProviderPool(3, 'ws://localhost:1/collab', {
    accountId: 'account-a',
    storageNamespace: 'https://cloud.example.com/projects/project-b',
    storageScope: cloudBrainScope('account-a', 'c0ffee00-1111-4222-8333-444455556666'),
  });
  pools.push(otherPool);
  otherPool.setTabIdentity({ principalId: 'account-a', tabSessionId: 'other-project' });
  otherPool.setExpectedServerInstanceId('server-one');
  const other = await open(otherPool, docName);
  expect(other.provider.document.getText('source').toString()).toBe('');
});

test('recreated cloud documents do not hydrate previous lineage edits', async () => {
  const docName = `lineage-${randomUUID()}`;
  const originalPool = createPool('account-a');
  const original = await open(originalPool, docName);
  original.provider.document.getText('source').insert(0, 'old lineage content');
  await originalPool.prepareForNavigation();
  originalPool.dispose();
  globalThis.localStorage.removeItem(
    `ok@https%3A%2F%2Fapp.openknowledge.com/a/account-a/b/${TEST_CLOUD_BRAIN_ID}:doc-lineage-epochs-v1`,
  );

  const freshPool = createPool('account-a', 'server-two');
  const entry = freshPool.open(docName);
  if (entry?.kind !== 'active') throw new Error('Expected entry');
  entry.observerCleanup = () => {};
  entry.provider.document.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'lineage-two');
  entry.provider.emit('synced', { state: true });
  await expect.poll(() => freshPool.entries.get(docName)).not.toBe(entry);
  const replacement = freshPool.entries.get(docName);
  expect(replacement?.provider.document.getText('source').toString()).toBe('');
});

test('restoring the original account reconnects the same pending document only once', async () => {
  const pool = createPool('account-a');
  const entry = await open(pool, `retry-${randomUUID()}`);
  entry.provider.document.getText('source').insert(0, 'pending before account switch');
  const document = entry.provider.document;
  const connect = vi.spyOn(pool.session, 'attach').mockImplementation(() => {});
  pool.resumeAccountSession();
  expect(connect).not.toHaveBeenCalled();
  entry.provider.emit('authenticationFailed', { reason: 'principal_mismatch' });
  pool.resumeAccountSession();
  pool.resumeAccountSession();
  expect(connect).toHaveBeenCalledOnce();
  expect(entry.provider.document).toBe(document);
  expect(document.getText('source').toString()).toBe('pending before account switch');
  expect(JSON.parse(String(await entry.provider.getToken())).principalId).toBe('account-a');
});

test('account restoration during suspension reconnects its retained document only on resume', async () => {
  const lifecycle = new CollaborationLifecycle();
  lifecycle.setEnabled(true);
  const pool = new ProviderPool(3, 'ws://localhost:1/collab', {
    accountId: 'account-a',
    storageNamespace: namespace,
    lifecycle,
  });
  pools.push(pool);
  pool.setTabIdentity({ principalId: 'account-a', tabSessionId: randomUUID() });
  pool.setExpectedServerInstanceId('server-one');
  const entry = await open(pool, `suspended-restore-${randomUUID()}`);
  const document = entry.provider.document;
  document.getText('source').insert(0, 'pending before account switch');
  entry.provider.emit('authenticationFailed', { reason: 'principal_mismatch' });
  lifecycle.suspendNow();
  await expect.poll(() => lifecycle.isSuspended).toBe(true);

  pool.resumeAccountSession();
  expect(lifecycle.isSuspended).toBe(true);
  expect(pool.session.suspended).toBe(true);
  expect(entry.provider.isAttached).toBe(false);
  expect(pool.session.websocket.shouldConnect).toBe(false);

  lifecycle.resume();
  await expect.poll(() => entry.provider.isAttached).toBe(true);
  expect(entry.provider.document).toBe(document);
  expect(document.getText('source').toString()).toBe('pending before account switch');
});

test('a cloud tab re-authenticates claiming the document lineage it last synced', async () => {
  const pool = createPool('account-a');
  const entry = pool.open(`claim-${randomUUID()}`);
  if (entry?.kind !== 'active') throw new Error('Expected active document');
  entry.observerCleanup = () => {};
  const claim = async () => parseHocuspocusAuthToken(await entry.provider.getToken());
  expect((await claim())?.expectedDocLineageEpoch).toBeUndefined();

  entry.provider.document.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'lineage-one');
  entry.provider.emit('synced', { state: true });

  expect(await claim()).toMatchObject({
    principalId: 'account-a',
    expectedDocLineageEpoch: 'lineage-one',
  });
  expect(await claim()).not.toHaveProperty('expectedServerInstanceId');
});

test('a cloud tab names the document ID its page holds whenever it authenticates, including one its first edit was given after it connected', async () => {
  const pool = createPool('account-a');
  const entry = pool.open(`first-edit-${randomUUID()}`);
  if (entry?.kind !== 'active') throw new Error('Expected active document');
  entry.observerCleanup = () => {};
  const claim = async () => parseHocuspocusAuthToken(await entry.provider.getToken());
  entry.provider.emit('synced', { state: true });
  expect((await claim())?.expectedDocumentId).toBeUndefined();

  entry.provider.document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'document-one');

  expect((await claim())?.expectedDocumentId).toBe('document-one');
});
