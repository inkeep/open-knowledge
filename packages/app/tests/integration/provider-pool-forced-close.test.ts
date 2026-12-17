import { randomUUID } from 'node:crypto';
import { afterEach, expect, test } from 'vitest';
import { ProviderPool } from '@/editor/provider-pool.test-helper';
import {
  type ForcedCloseProviderEvent,
  type ForcedCloseStep,
  HALF_OPEN_FORCED_CLOSE_AND_RESYNC,
} from '@/presence/half-open-forced-close-events.test-helper';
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

type ActiveEntry = Extract<NonNullable<ReturnType<ProviderPool['open']>>, { kind: 'active' }>;

let cleanup: (() => Promise<void>) | null = null;

afterEach(async () => {
  const run = cleanup;
  cleanup = null;
  await run?.();
});

interface Arranged {
  entry: ActiveEntry;
  pool: ProviderPool;
  documentPath: string;
  proveTransportIsSyncing: () => Promise<void>;
}

async function arrangeSyncedEntry(): Promise<Arranged> {
  const server: TestServer = await createTestServer();
  const pool = new ProviderPool(3, `${server.wsUrl}/collab`);
  const documentPath = `forced-close-${randomUUID()}.md`;

  cleanup = async () => {
    pool.dispose();
    await server.cleanup();
  };

  await createDocument(server, documentPath);
  await seedPoolServerInstanceId(server, pool);
  const entry = pool.open(documentPath);
  if (entry === null || entry.kind !== 'active') throw new Error('expected an active pool entry');

  await waitForTransport('the first sync', () => entry.syncState === 'synced');

  const proveTransportIsSyncing = makeTransportProof(server, entry.provider, documentPath);
  await proveTransportIsSyncing();

  return { entry, pool, documentPath, proveTransportIsSyncing };
}

async function arrangeForcedCloseAndReconnect(): Promise<Arranged> {
  const arranged = await arrangeSyncedEntry();
  const { entry, proveTransportIsSyncing } = arranged;

  driveHalfOpenForcedClose(entry.provider);
  await waitForTransport(
    'the socket to reconnect',
    () => socketStatus(entry.provider) === 'connected',
  );
  await proveTransportIsSyncing();

  return arranged;
}

function providerEventOf(step: ForcedCloseStep): ForcedCloseProviderEvent {
  if (step.event === 'status') return { event: step.event, status: step.status };
  if (step.event === 'disconnect') return { event: step.event };
  return { event: step.event, state: step.state };
}

test('the provider emits the forced-close and resync events the sync status replay uses', async () => {
  const { entry, proveTransportIsSyncing } = await arrangeSyncedEntry();
  const provider = entry.provider;
  const emitted: ForcedCloseProviderEvent[] = [];
  const onStatus = ({ status }: { status: 'connecting' | 'connected' | 'disconnected' }) => {
    emitted.push({ event: 'status', status });
  };
  const onDisconnect = () => {
    emitted.push({ event: 'disconnect' });
  };
  const onSynced = ({ state }: { state: boolean }) => {
    emitted.push({ event: 'synced', state });
  };
  provider.on('status', onStatus);
  provider.on('disconnect', onDisconnect);
  provider.on('synced', onSynced);
  try {
    driveHalfOpenForcedClose(provider);
    await waitForTransport('the reconnected provider to emit synced', () =>
      emitted.some((e) => e.event === 'synced' && e.state),
    );
    await proveTransportIsSyncing();
  } finally {
    provider.off('status', onStatus);
    provider.off('disconnect', onDisconnect);
    provider.off('synced', onSynced);
  }

  expect(emitted).toEqual(HALF_OPEN_FORCED_CLOSE_AND_RESYNC.map(providerEventOf));
});

test('the entry reads synced again once the transport re-handshakes', async () => {
  const { entry } = await arrangeForcedCloseAndReconnect();

  expect(entry.syncState).toBe('synced');
});

test('a re-synced entry still flushes on the visibility resync', async () => {
  const { entry, pool, proveTransportIsSyncing } = await arrangeForcedCloseAndReconnect();
  const provider = entry.provider;

  await waitForTransport('the reconnected provider to settle', () => !provider.hasUnsyncedChanges);
  let flushed = false;
  const onUnsyncedChanges = () => {
    flushed = true;
  };
  provider.on('unsyncedChanges', onUnsyncedChanges);
  flushed = false;
  pool.resyncOnVisible();
  provider.off('unsyncedChanges', onUnsyncedChanges);

  expect(flushed).toBe(true);
  await proveTransportIsSyncing();
});

test('re-opening the doc keeps the provider that is still syncing', async () => {
  const { entry, pool, documentPath, proveTransportIsSyncing } =
    await arrangeForcedCloseAndReconnect();
  const provider = entry.provider;

  await waitForTransport('the reconnected provider to settle', () => !provider.hasUnsyncedChanges);
  const reopened = pool.open(documentPath);

  expect(reopened?.provider).toBe(provider);
  await proveTransportIsSyncing();
});
