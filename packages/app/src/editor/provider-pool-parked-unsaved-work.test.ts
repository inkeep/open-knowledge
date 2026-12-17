import { randomUUID } from 'node:crypto';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  createdPath,
  createPageRequest,
  createTestServer,
  seedPoolServerInstanceId,
  type TestServer,
} from '../../tests/integration/test-harness';
import { waitForSavedWork } from '../lib/install-stale-tab-reload-prompt';
import { ProviderPool } from './provider-pool.test-helper';
import { localBrainScope } from './stored-names.test-helper';

let server: TestServer;
const pools: ProviderPool[] = [];
let offline = false;
let withheldAnswers: (() => void)[] | null = null;
const sockets = new Set<WebSocket>();
const NativeWebSocket = globalThis.WebSocket;

beforeEach(async () => {
  offline = false;
  withheldAnswers = null;
  vi.stubGlobal(
    'WebSocket',
    class extends NativeWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(offline ? 'ws://127.0.0.1:1' : url, protocols);
        sockets.add(this);
      }

      override addEventListener(
        type: string,
        listener: (event: never) => void,
        options?: boolean | AddEventListenerOptions,
      ) {
        super.addEventListener(
          type,
          (event) => {
            const deliver = () => listener.call(this, event as never);
            if (type === 'message' && withheldAnswers !== null) withheldAnswers.push(deliver);
            else deliver();
          },
          options,
        );
      }
    },
  );
  server = await createTestServer();
});

afterEach(async () => {
  for (const pool of pools.splice(0)) pool.dispose();
  for (const socket of sockets) socket.close();
  sockets.clear();
  vi.unstubAllGlobals();
  await server?.cleanup();
});

function storage(): ScopedStorageScope {
  return localBrainScope(randomUUID());
}

async function createPool(sharedStorage = storage()) {
  const pool = new ProviderPool(5, `${server.wsUrl}/collab`, {
    backgroundSync: true,
    storageScope: sharedStorage,
    storageNamespace: `cloud-project:${server.port}`,
  });
  pools.push(pool);
  await seedPoolServerInstanceId(server, pool);
  return pool;
}

async function createPage(content: string) {
  const res = await createPageRequest(server, { path: `parked-${randomUUID()}.md`, content });
  expect(res.ok).toBe(true);
  return createdPath(res);
}

async function serverText(documentPath: string) {
  const resident = server.hocuspocus.documents.get(documentPath);
  if (resident) return resident.getText('source').toString();
  return server.readStoredHead(documentPath);
}

async function openTwoMounted(pool: ProviderPool) {
  const parkedName = await createPage('# Parked\n');
  const visibleName = await createPage('# Visible\n');
  pool.setActivityPaths(new Set([parkedName, visibleName]));
  const parked = pool.open(parkedName);
  const visible = pool.open(visibleName);
  if (parked?.kind !== 'active' || visible?.kind !== 'active')
    throw new Error('expected two active entries');
  pool.setActive(visibleName);
  await expect.poll(() => parked.syncState, { timeout: 5_000 }).toBe('synced');
  await expect.poll(() => visible.syncState, { timeout: 5_000 }).toBe('synced');
  await expect.poll(() => parked.provider.unsyncedChanges).toBe(0);
  return { parked, visible, parkedName, visibleName };
}

function withholdAnswers() {
  withheldAnswers = [];
}

function releaseAnswers() {
  const answers = withheldAnswers ?? [];
  withheldAnswers = null;
  for (const deliver of answers) deliver();
}

type OpenedPage = Awaited<ReturnType<typeof openTwoMounted>>['visible'];

async function closeUntilReopenIsDeferred(entry: OpenedPage) {
  await expect
    .poll(
      () => {
        if (!entry.serverDrivenCloseReauthInFlight)
          entry.provider.emit('close', { event: { code: 1000, reason: 'Reset Connection' } });
        return entry.provider.isAttached;
      },
      { timeout: 5_000 },
    )
    .toBe(false);
}

const RETRIES = [
  {
    retried: 'refused for a moment',
    retry: async (entry: OpenedPage) => {
      entry.provider.permissionDeniedHandler(COLLABORATION_REJECTION.temporarilyUnavailable);
    },
  },
  { retried: 'closed by the server again and again', retry: closeUntilReopenIsDeferred },
];

function parkAllBut(pool: ProviderPool, visibleName: string) {
  pool.setActivityPaths(new Set([visibleName]));
}

test('a document parked while the resync on returning to the tab is unacknowledged leaves no unsaved work', async () => {
  const pool = await createPool();
  const { parked, visibleName } = await openTwoMounted(pool);

  pool.resyncOnVisible();
  parkAllBut(pool, visibleName);

  await expect.poll(() => parked.syncState).toBe('suspended');
  expect(parked.provider.isAttached).toBe(false);
  expect(parked.provider.unsyncedChanges).toBeGreaterThan(0);
  expect(pool.documentPathsWithPendingEdits()).toEqual([]);
  await expect(waitForSavedWork(pool, 2_000)).resolves.toBe('saved');
});

test('a document parked while its resync is unacknowledged is reported as no longer waiting', async () => {
  const pool = await createPool();
  const { parkedName, visibleName } = await openTwoMounted(pool);
  const reported: string[][] = [];
  pool.addUnsyncedWorkListener(() => reported.push(pool.documentPathsUncommitted()));

  pool.resyncOnVisible();
  expect(reported.at(-1)).toContain(parkedName);
  parkAllBut(pool, visibleName);

  expect(reported.at(-1)).not.toContain(parkedName);
});

test.each(RETRIES)(
  'a page $retried holds the reload until its retry reaches the server',
  async ({ retry }) => {
    const pool = await createPool();
    const { visible } = await openTwoMounted(pool);
    withholdAnswers();
    visible.provider.forceSync();
    const results: string[] = [];
    const saved = waitForSavedWork(pool, 10_000).then((result) => results.push(result));
    const address = visible.provider.effectiveName;

    await retry(visible);
    await expect
      .poll(() => visible.provider.isAttached && visible.provider.effectiveName !== address)
      .toBe(true);
    expect(results).toEqual([]);

    releaseAnswers();
    await saved;
    expect(results).toEqual(['saved']);
    expect(visible.provider.unsyncedChanges).toBe(0);
  },
);

test('a page parked while it waits to reopen is reported as no longer waiting', async () => {
  const pool = await createPool();
  const { parked, parkedName, visibleName } = await openTwoMounted(pool);
  const reported: string[][] = [];
  pool.addUnsyncedWorkListener(() => reported.push(pool.documentPathsUncommitted()));
  withholdAnswers();
  parked.provider.forceSync();
  await closeUntilReopenIsDeferred(parked);
  expect(reported.at(-1)).toContain(parkedName);

  parkAllBut(pool, visibleName);

  expect(reported.at(-1)).not.toContain(parkedName);
});

test('an agent highlight cleared on a parked document leaves no unsaved work', async () => {
  const pool = await createPool();
  const { parked, visibleName } = await openTwoMounted(pool);
  parkAllBut(pool, visibleName);
  await expect.poll(() => parked.provider.isAttached).toBe(false);

  parked.provider.document.getMap('agent-flash').set('agent-a', { timestamp: Date.now() });

  expect(parked.provider.unsyncedChanges).toBeGreaterThan(0);
  expect(pool.documentPathsWithPendingEdits()).toEqual([]);
  await expect(waitForSavedWork(pool, 2_000)).resolves.toBe('saved');
});

test('an edit whose document is parked before the server acknowledges it holds the reload until it reaches the server', async () => {
  const pool = await createPool();
  const { parked, parkedName, visibleName } = await openTwoMounted(pool);
  const typed = `typed ${randomUUID().slice(0, 8)}`;

  parked.provider.document.getText('source').insert(0, typed);
  parkAllBut(pool, visibleName);

  expect(parked.provider.isAttached).toBe(false);
  expect(pool.hasUnsavedWork()).toBe(true);
  expect(pool.documentPathsWithPendingEdits()).toEqual([parkedName]);
  await expect(waitForSavedWork(pool, 10_000)).resolves.toBe('saved');
  expect(await serverText(parkedName)).toContain(typed);
});

test('an edit whose document is parked before the server acknowledges it survives a reload and reaches the server from the next page', async () => {
  const sharedStorage = storage();
  const first = await createPool(sharedStorage);
  const { parked, parkedName, visible, visibleName } = await openTwoMounted(first);
  const typed = `typed ${randomUUID().slice(0, 8)}`;
  offline = true;
  for (const socket of sockets) socket.close();
  await expect.poll(() => visible.syncState).toBe('disconnected');

  parked.provider.document.getText('source').insert(0, typed);
  parkAllBut(first, visibleName);
  expect(parked.provider.isAttached).toBe(false);
  expect(first.hasUnsavedWork()).toBe(true);
  await first.prepareForNavigation();
  first.dispose();
  expect(await serverText(parkedName)).not.toContain(typed);

  offline = false;
  const next = await createPool(sharedStorage);
  next.setActivityPaths(new Set([visibleName]));
  expect(next.hasUnsavedWork()).toBe(true);
  const reopened = next.open(visibleName);
  if (!reopened) throw new Error('expected the visible document to reopen');
  next.setActive(visibleName);
  await expect.poll(() => serverText(parkedName), { timeout: 10_000 }).toContain(typed);
  await expect.poll(() => next.hasUnsavedWork(), { timeout: 10_000 }).toBe(false);
});

test('an edit that has not reached the server names its document for opening only while the document is parked', async () => {
  const pool = await createPool();
  const { parked, parkedName, visible, visibleName } = await openTwoMounted(pool);
  offline = true;
  for (const socket of sockets) socket.close();
  await expect.poll(() => visible.syncState).toBe('disconnected');

  parked.provider.document.getText('source').insert(0, 'parked edit ');
  visible.provider.document.getText('source').insert(0, 'visible edit ');
  parkAllBut(pool, visibleName);

  expect(pool.documentPathsWithPendingEdits()).toEqual([parkedName, visibleName].sort());
  expect(pool.documentPathsToOpenForSaving()).toEqual([parkedName]);
  await expect.poll(() => parked.provider.isAttached, { timeout: 5_000 }).toBe(true);
  expect(pool.documentPathsToOpenForSaving()).toEqual([parkedName]);
});
