import { randomUUID } from 'node:crypto';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  createTestServer,
  pollUntil,
  seedPoolServerInstanceId,
} from '../../tests/integration/test-harness';
import { ProviderPool } from './provider-pool.test-helper';

const DUMMY_WS = 'ws://localhost:1/collab';

let pool: ProviderPool | undefined;

afterEach(() => {
  pool?.dispose();
  pool = undefined;
});

function openSyncedPage(docName: string) {
  pool = new ProviderPool(3, DUMMY_WS);
  const entry = pool.open(docName);
  if (entry?.kind !== 'active') throw new Error('expected an active entry');
  entry.hasSynced = true;
  return { pool, entry };
}

test('an edit the database has not confirmed is uncommitted', () => {
  const docName = `uncommitted-${randomUUID()}`;
  const { pool, entry } = openSyncedPage(docName);
  entry.provider.document.getText('source').insert(0, 'draft');
  expect(entry.provider.unsyncedChanges).toBeGreaterThan(0);
  expect(pool.docNamesUncommitted()).toEqual([docName]);
});

test('an edit the database confirmed is not uncommitted while the folder copy is still being written', () => {
  const docName = `folder-pending-${randomUUID()}`;
  const { pool, entry } = openSyncedPage(docName);
  const beforeEdit = Y.encodeStateVector(entry.provider.document);
  pool.observeDiskAck(docName, beforeEdit);
  entry.provider.document.getText('source').insert(0, 'draft');
  while (entry.provider.unsyncedChanges > 0) entry.provider.decrementUnsyncedChanges();

  expect(pool.docNamesWithPendingEdits()).toEqual([docName]);
  expect(pool.docNamesUncommitted()).toEqual([]);
});

test('a replay edit saved only to this device counts as uncommitted', () => {
  pool = new ProviderPool(3, DUMMY_WS);
  const docName = `replay-${randomUUID()}`;
  pool.__test_seedBufferedUpdate(docName, new Uint8Array([0, 0]), { durable: true });

  expect(pool.docNamesWithPendingEdits()).toEqual([]);
  expect(pool.docNamesUncommitted()).toEqual([docName]);
});

test('a page with nothing unsent is not uncommitted', () => {
  const docName = `clean-${randomUUID()}`;
  const { pool } = openSyncedPage(docName);
  expect(pool.docNamesUncommitted()).toEqual([]);
});

test('the server confirming an edit reports the page as committed, and a folder write acknowledgement does not', async () => {
  const server = await createTestServer();
  try {
    const live = new ProviderPool(3, `${server.wsUrl}/collab`);
    pool = live;
    await seedPoolServerInstanceId(server, live);
    const docName = `committed-${randomUUID()}.md`;
    live.open(docName);
    live.setActive(docName);
    await pollUntil(() => live.getActive()?.provider.isSynced === true, 10_000, 50);
    const committed: string[] = [];
    live.addCommitListener((name) => committed.push(name));
    const provider = live.getActive()?.provider;
    if (provider === undefined) throw new Error('expected an open page');

    live.observeDiskAck(docName, Y.encodeStateVector(provider.document));
    expect(committed).toEqual([]);

    provider.document.getText('source').insert(0, 'confirmed text');
    await pollUntil(() => committed.includes(docName), 10_000, 50);
    await pollUntil(() => provider.unsyncedChanges === 0, 10_000, 50);
    expect(live.docNamesUncommitted()).toEqual([]);
  } finally {
    pool?.dispose();
    pool = undefined;
    await server.cleanup();
  }
});
