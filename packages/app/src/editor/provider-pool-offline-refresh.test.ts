import { randomUUID } from 'node:crypto';
import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  createdDocName,
  createPageRequest,
  createTestServer,
  movePathRequest,
  seedPoolServerInstanceId,
  type TestServer,
} from '../../tests/integration/test-harness';
import { setActivityMountList } from './editor-cache';
import { ProviderPool } from './provider-pool.test-helper';
import { localBrainScope } from './stored-names.test-helper';

let server: TestServer;
const pools: ProviderPool[] = [];

beforeEach(async () => {
  server = await createTestServer();
});

afterEach(async () => {
  setActivityMountList([]);
  for (const pool of pools.splice(0)) pool.dispose();
  await server?.cleanup();
});

function separateStore(): ScopedStorageScope {
  return localBrainScope(randomUUID());
}

function poolFor(url: string, accountId: string, storageScope: ScopedStorageScope) {
  const pool = new ProviderPool(4, url, {
    accountId,
    backgroundSync: true,
    storageScope,
    storageNamespace: `cloud-project:${server.port}`,
  });
  pools.push(pool);
  return pool;
}

async function createPool(accountId = 'account-a', storage = separateStore()) {
  const pool = poolFor(`${server.wsUrl}/collab`, accountId, storage);
  await seedPoolServerInstanceId(server, pool);
  return pool;
}

async function savedCopyText(storage: ScopedStorageScope, docName: string) {
  const offline = poolFor('ws://127.0.0.1:1/collab', 'account-a', storage);
  const entry = offline.open(docName);
  if (entry?.kind !== 'active') throw new Error('expected saved copy');
  await expect.poll(() => entry.persistence?.synced, { timeout: 5_000 }).toBe(true);
  return entry.provider.document.getText('source').toString();
}

async function createPage(path: string) {
  const res = await createPageRequest(server, { path: `${path}.md`, content: 'postmortem notes' });
  expect(res.ok).toBe(true);
  return createdDocName(res);
}

function answerAuthenticationAfter(ms: number) {
  server.hocuspocus.configuration.extensions.unshift({
    onAuthenticate: () => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  });
}

async function retainedBackgroundCopy(pool: ProviderPool, foreground: string, docName: string) {
  pool.setVisibleDocNames(new Set([foreground]));
  pool.setActivityDocNames(new Set([foreground, docName]));
  pool.open(foreground);
  pool.setActive(foreground);
  const background = pool.prewarm(docName, true);
  if (background?.kind !== 'active') throw new Error('expected background entry');
  await expect.poll(() => background.hasSynced, { timeout: 5_000 }).toBe(true);
  pool.setActivityDocNames(new Set([foreground]));
  await expect.poll(() => background.provider.isAttached).toBe(false);
  return background;
}

test('an offline refresh of a background copy saves the latest server content even when the server answers slowly', async () => {
  const storage = separateStore();
  const pool = await createPool('account-a', storage);
  const id = randomUUID().slice(0, 8);
  const foreground = await createPage(`foreground-${id}`);
  const docName = await createPage(`shared-${id}`);
  const background = await retainedBackgroundCopy(pool, foreground, docName);

  const teammate = await createPool('account-b');
  teammate.setVisibleDocNames(new Set([docName]));
  teammate.setActivityDocNames(new Set([docName]));
  const editing = teammate.open(docName);
  if (editing?.kind !== 'active') throw new Error('expected teammate entry');
  teammate.setActive(docName);
  await expect.poll(() => editing.provider.isSynced, { timeout: 5_000 }).toBe(true);
  editing.provider.document.getText('source').insert(0, 'teammate edit ');
  await expect
    .poll(() => server.hocuspocus.documents.get(docName)?.getText('source').toString())
    .toContain('teammate edit');
  answerAuthenticationAfter(300);
  const backgroundDocument = background.provider.document;

  await expect(pool.cacheDocumentForOffline(docName, 5_000)).resolves.toBe('cached');

  expect(backgroundDocument.getText('source').toString()).toContain('teammate edit');
  expect(await savedCopyText(storage, docName)).toContain('teammate edit');
}, 30_000);

test('an offline refresh of a background copy that is already live and synced finishes without another sync', async () => {
  const pool = await createPool();
  const id = randomUUID().slice(0, 8);
  const foreground = await createPage(`foreground-${id}`);
  const docName = await createPage(`live-${id}`);
  pool.setVisibleDocNames(new Set([foreground]));
  pool.setActivityDocNames(new Set([foreground, docName]));
  pool.open(foreground);
  pool.setActive(foreground);
  const background = pool.prewarm(docName, true);
  if (background?.kind !== 'active') throw new Error('expected background entry');
  await expect.poll(() => background.syncState, { timeout: 5_000 }).toBe('synced');

  await expect(pool.cacheDocumentForOffline(docName, 1_000)).resolves.toBe('cached');
}, 30_000);

test('an offline refresh of a moved document follows the redirect even when the server answers slowly', async () => {
  const pool = await createPool();
  const id = randomUUID().slice(0, 8);
  const foreground = await createPage(`foreground-${id}`);
  const from = await createPage(`people/${id}/postmortem`);
  const to = `misc/${id}/postmortem.md`;
  await retainedBackgroundCopy(pool, foreground, from);

  const redirects: Array<{ fromDocName: string; toDocName: string }> = [];
  pool.setOnRenameRedirect(({ fromDocName, toDocName }) => {
    redirects.push({ fromDocName, toDocName });
    void pool.renameAndClearPersistence(fromDocName, toDocName);
  });
  const moved = await movePathRequest(server, {
    kind: 'folder',
    fromPath: `people/${id}`,
    toPath: `misc/${id}`,
  });
  expect(moved.ok).toBe(true);
  answerAuthenticationAfter(300);

  const result = await pool.cacheDocumentForOffline(from, 5_000);

  expect(redirects).toEqual([{ fromDocName: from, toDocName: to }]);
  expect(result).toBe('redirected');
  await expect.poll(() => pool.has(from)).toBe(false);
}, 30_000);

test('an offline refresh of a moved document whose earlier redirect left its copy in the pool waits for the server to redirect it again', async () => {
  const pool = await createPool();
  const id = randomUUID().slice(0, 8);
  const foreground = await createPage(`foreground-${id}`);
  const from = await createPage(`people/${id}/postmortem`);
  const to = `misc/${id}/postmortem.md`;
  await retainedBackgroundCopy(pool, foreground, from);

  const redirects: Array<{ fromDocName: string; toDocName: string }> = [];
  pool.setOnRenameRedirect(({ fromDocName, toDocName }) => {
    redirects.push({ fromDocName, toDocName });
  });
  const moved = await movePathRequest(server, {
    kind: 'folder',
    fromPath: `people/${id}`,
    toPath: `misc/${id}`,
  });
  expect(moved.ok).toBe(true);
  answerAuthenticationAfter(300);
  await expect(pool.cacheDocumentForOffline(from, 5_000)).resolves.toBe('redirected');
  expect(pool.has(from)).toBe(true);

  const result = await pool.cacheDocumentForOffline(from, 5_000);

  expect(redirects).toEqual([
    { fromDocName: from, toDocName: to },
    { fromDocName: from, toDocName: to },
  ]);
  expect(result).toBe('redirected');
}, 30_000);
