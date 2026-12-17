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

function openSyncedPage(documentPath: string) {
  pool = new ProviderPool(3, DUMMY_WS);
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('expected an active entry');
  entry.hasSynced = true;
  return { pool, entry };
}

test('an edit the database has not confirmed is uncommitted', () => {
  const documentPath = `uncommitted-${randomUUID()}`;
  const { pool, entry } = openSyncedPage(documentPath);
  entry.provider.document.getText('source').insert(0, 'draft');
  expect(entry.provider.unsyncedChanges).toBeGreaterThan(0);
  expect(pool.documentPathsUncommitted()).toEqual([documentPath]);
});

test('an edit the database confirmed is not uncommitted while the folder copy is still being written', () => {
  const documentPath = `folder-pending-${randomUUID()}`;
  const { pool, entry } = openSyncedPage(documentPath);
  const beforeEdit = Y.encodeStateVector(entry.provider.document);
  pool.observeDiskAck(documentPath, beforeEdit);
  entry.provider.document.getText('source').insert(0, 'draft');
  while (entry.provider.unsyncedChanges > 0) entry.provider.decrementUnsyncedChanges();

  expect(pool.documentPathsWithPendingEdits()).toEqual([documentPath]);
  expect(pool.documentPathsUncommitted()).toEqual([]);
});

test('a replay edit saved only to this device counts as uncommitted', () => {
  pool = new ProviderPool(3, DUMMY_WS);
  const documentPath = `replay-${randomUUID()}`;
  pool.__test_seedBufferedUpdate(documentPath, new Uint8Array([0, 0]), { durable: true });

  expect(pool.documentPathsWithPendingEdits()).toEqual([]);
  expect(pool.documentPathsUncommitted()).toEqual([documentPath]);
});

test('a page with nothing unsent is not uncommitted', () => {
  const documentPath = `clean-${randomUUID()}`;
  const { pool } = openSyncedPage(documentPath);
  expect(pool.documentPathsUncommitted()).toEqual([]);
});

test('the server confirming an edit reports the page as committed, and a folder write acknowledgement does not', async () => {
  const server = await createTestServer();
  try {
    const live = new ProviderPool(3, `${server.wsUrl}/collab`);
    pool = live;
    await seedPoolServerInstanceId(server, live);
    const documentPath = `committed-${randomUUID()}.md`;
    live.open(documentPath);
    live.setActive(documentPath);
    await pollUntil(() => live.getActive()?.provider.isSynced === true, 10_000, 50);
    const committed: string[] = [];
    live.addCommitListener((name) => committed.push(name));
    const provider = live.getActive()?.provider;
    if (provider === undefined) throw new Error('expected an open page');

    live.observeDiskAck(documentPath, Y.encodeStateVector(provider.document));
    expect(committed).toEqual([]);

    provider.document.getText('source').insert(0, 'confirmed text');
    await pollUntil(() => committed.includes(documentPath), 10_000, 50);
    await pollUntil(() => provider.unsyncedChanges === 0, 10_000, 50);
    expect(live.documentPathsUncommitted()).toEqual([]);
  } finally {
    pool?.dispose();
    pool = undefined;
    await server.cleanup();
  }
});
