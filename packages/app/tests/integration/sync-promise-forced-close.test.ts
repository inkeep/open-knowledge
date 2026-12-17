import { randomUUID } from 'node:crypto';
import { afterEach, expect, test } from 'vitest';
import { ProviderPool } from '@/editor/provider-pool.test-helper';
import { invalidateSyncPromise, syncPromise, syncPromiseHasResolved } from '@/editor/sync-promise';
import {
  driveHalfOpenForcedClose,
  makeTransportProof,
  socketStatus,
  waitForTransport,
} from '../half-open-forced-close.test-helper';
import {
  createDocument,
  createTestServer,
  seedPoolServerInstanceId,
  type TestServer,
} from './test-harness';

let cleanup: (() => Promise<void>) | null = null;

afterEach(async () => {
  const run = cleanup;
  cleanup = null;
  await run?.();
});

interface Arranged {
  provider: Parameters<typeof syncPromise>[1];
  documentPath: string;
  proveTransportIsSyncing: () => Promise<void>;
}

async function arrangeSyncedDoc(): Promise<Arranged> {
  const server: TestServer = await createTestServer();
  const pool = new ProviderPool(3, `${server.wsUrl}/collab`);
  const documentPath = `sync-gate-forced-close-${randomUUID()}.md`;

  cleanup = async () => {
    invalidateSyncPromise(documentPath);
    pool.dispose();
    await server.cleanup();
  };

  await createDocument(server, documentPath);
  await seedPoolServerInstanceId(server, pool);
  const entry = pool.open(documentPath);
  if (entry === null || entry.kind !== 'active') throw new Error('expected an active pool entry');
  const provider = entry.provider;

  await waitForTransport('the first sync', () => entry.syncState === 'synced');

  const proveTransportIsSyncing = makeTransportProof(server, provider, documentPath);
  await proveTransportIsSyncing();

  return { provider, documentPath, proveTransportIsSyncing };
}

test('the mount gate reports synced only while the transport actually is', async () => {
  const { provider, documentPath, proveTransportIsSyncing } = await arrangeSyncedDoc();

  await syncPromise(documentPath, provider);
  expect(syncPromiseHasResolved(documentPath)).toBe(true);

  invalidateSyncPromise(documentPath);

  driveHalfOpenForcedClose(provider);

  const remountGate = syncPromise(documentPath, provider);
  expect(syncPromiseHasResolved(documentPath)).toBe(false);

  await waitForTransport('the socket to reconnect', () => socketStatus(provider) === 'connected');
  await proveTransportIsSyncing();

  await remountGate;
  expect(syncPromiseHasResolved(documentPath)).toBe(true);
});
