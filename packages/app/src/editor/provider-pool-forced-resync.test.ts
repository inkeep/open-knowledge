import { randomUUID } from 'node:crypto';
import { CollaborationLiveness } from '@inkeep/openknowledge-core/collaboration-liveness';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  AUTH_FRAME,
  fakeCollabSockets,
  SYNC_FRAME,
  serverMessage,
} from '../lib/fake-collab-socket.test-helper';
import {
  QUIET_SOCKET_RESYNC_MS,
  SETTLED_RESYNC_INTERVAL_MS,
  UNACKNOWLEDGED_RESYNC_MS,
} from './forced-resync';
import { FORCE_SYNC_INTERVAL_MS, ProviderPool } from './provider-pool.test-helper';

const DUMMY_WS = 'ws://localhost:1/collab';

const CLOSE_MESSAGE = 7;

let pool: ProviderPool | undefined;

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
});

afterEach(() => {
  pool?.dispose();
  pool = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function hibernationCadence(): CollaborationLiveness {
  const liveness = new CollaborationLiveness({ start: () => {}, stop: () => {} });
  liveness.setMode('ping');
  return liveness;
}

async function openActive(liveness?: CollaborationLiveness, lastMessageReceived?: number) {
  pool = new ProviderPool(3, DUMMY_WS, liveness === undefined ? undefined : { liveness });
  const documentPath = `forced-resync-${randomUUID()}`;
  const entry = pool.open(documentPath);
  if (entry === null) throw new Error(`expected open("${documentPath}") to return an entry`);
  pool.setActive(documentPath);
  await Promise.resolve();
  if (!entry.provider.isAttached) throw new Error('expected the active document to be attached');
  if (lastMessageReceived !== undefined)
    entry.provider.configuration.websocketProvider.lastMessageReceived = lastMessageReceived;
  return entry;
}

async function activeProvider(
  signals: { synced: boolean; hasUnsyncedChanges: boolean },
  liveness?: CollaborationLiveness,
  lastMessageReceived = 0,
) {
  const entry = await openActive(liveness, lastMessageReceived);
  vi.spyOn(entry.provider, 'synced', 'get').mockImplementation(() => signals.synced);
  vi.spyOn(entry.provider, 'hasUnsyncedChanges', 'get').mockImplementation(
    () => signals.hasUnsyncedChanges,
  );
  return vi.spyOn(entry.provider, 'forceSync').mockImplementation(() => {});
}

describe('ProviderPool forced resync cadence', () => {
  test('a Cloud foreground document keeps its resync heartbeat outside the Activity list', async () => {
    const measure = vi.spyOn(performance, 'measure');
    pool = new ProviderPool(3, DUMMY_WS, { backgroundSync: true });
    const entry = pool.open(`foreground-${randomUUID()}`);
    if (entry?.kind !== 'active') throw new Error('expected foreground entry');
    pool.setActivityPaths(new Set());
    pool.setActive(entry.documentPath);
    await Promise.resolve();
    expect(entry.provider.isAttached).toBe(true);
    vi.spyOn(entry.provider, 'synced', 'get').mockReturnValue(false);
    const forceSync = vi.spyOn(entry.provider, 'forceSync').mockImplementation(() => {});

    vi.advanceTimersByTime(FORCE_SYNC_INTERVAL_MS * 3);

    expect(forceSync).toHaveBeenCalledTimes(3);
    expect(measure.mock.calls.filter(([name]) => name === 'ok/collab/attach')).toHaveLength(1);
    const disconnected = measure.mock.calls.filter(([name]) => name === 'ok/collab/detach').length;
    pool.clearActive();
    pool.setActivityPaths(new Set());
    expect(measure.mock.calls.filter(([name]) => name === 'ok/collab/detach')).toHaveLength(
      disconnected + 1,
    );
  });

  test('a settled active document sends one resync handshake a minute, not one every tick', async () => {
    const forceSync = await activeProvider({ synced: true, hasUnsyncedChanges: false });

    vi.advanceTimersByTime(SETTLED_RESYNC_INTERVAL_MS);

    expect(forceSync).toHaveBeenCalledTimes(1);
  });

  test('an active document whose sync never confirmed is retried every forced-sync interval', async () => {
    const forceSync = await activeProvider({ synced: false, hasUnsyncedChanges: false });

    vi.advanceTimersByTime(FORCE_SYNC_INTERVAL_MS * 3);

    expect(forceSync).toHaveBeenCalledTimes(3);
  });

  test('an active document with unacknowledged edits is retried every forced-sync interval', async () => {
    const forceSync = await activeProvider({ synced: true, hasUnsyncedChanges: true });

    vi.advanceTimersByTime(FORCE_SYNC_INTERVAL_MS * 3);

    expect(forceSync).toHaveBeenCalledTimes(3);
  });

  test('a settled document whose socket has gone quiet resyncs before the provider gives up on it', async () => {
    const forceSync = await activeProvider(
      { synced: true, hasUnsyncedChanges: false },
      undefined,
      Date.now(),
    );

    vi.advanceTimersByTime(QUIET_SOCKET_RESYNC_MS);

    expect(forceSync).toHaveBeenCalledTimes(1);
  });
});

describe('ProviderPool forced resync under the hibernation cadence', () => {
  test('a settled active document sends no resync handshake however long it stays open', async () => {
    const forceSync = await activeProvider(
      { synced: true, hasUnsyncedChanges: false },
      hibernationCadence(),
    );

    vi.advanceTimersByTime(SETTLED_RESYNC_INTERVAL_MS * 3);

    expect(forceSync).not.toHaveBeenCalled();
  });

  test('an active document whose sync never confirmed is still retried every interval', async () => {
    const forceSync = await activeProvider(
      { synced: false, hasUnsyncedChanges: false },
      hibernationCadence(),
    );

    vi.advanceTimersByTime(FORCE_SYNC_INTERVAL_MS * 3);

    expect(forceSync).toHaveBeenCalledTimes(3);
  });

  test('an edit left unacknowledged past the threshold is resynced once it is due', async () => {
    const entry = await openActive(hibernationCadence());
    vi.spyOn(entry.provider, 'synced', 'get').mockImplementation(() => true);
    const forceSync = vi.spyOn(entry.provider, 'forceSync').mockImplementation(() => {});
    vi.advanceTimersByTime(FORCE_SYNC_INTERVAL_MS - 1);

    entry.provider.incrementUnsyncedChanges();
    vi.advanceTimersByTime(1);
    expect(forceSync).not.toHaveBeenCalled();

    vi.advanceTimersByTime(UNACKNOWLEDGED_RESYNC_MS);
    expect(forceSync).toHaveBeenCalledTimes(1);
  });
});

describe('ProviderPool re-auth after a server-driven document close', () => {
  async function closeDocumentFromServer(liveness?: CollaborationLiveness) {
    const { Socket, latest } = fakeCollabSockets();
    vi.stubGlobal('WebSocket', Socket);
    const entry = await openActive(liveness);
    await vi.waitFor(() => latest());
    const socket = latest();
    socket.open();
    await vi.waitFor(() => expect(socket.sentKinds()).toContain(SYNC_FRAME));
    const beforeClose = socket.sentKinds().length;
    socket.receive(serverMessage(entry.provider.effectiveName, CLOSE_MESSAGE, 'Document unloaded'));
    await vi.waitFor(() => expect(socket.sentKinds().slice(beforeClose)).toContain(AUTH_FRAME));
    await vi.waitFor(() => expect(entry.serverDrivenCloseReauthInFlight).toBe(false));
    return socket.sentKinds().slice(beforeClose);
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('asks for the document state right after re-authenticating under the hibernation cadence', async () => {
    const frames = await closeDocumentFromServer(hibernationCadence());
    const afterClose = frames.lastIndexOf(AUTH_FRAME);

    expect(frames.slice(afterClose)).toEqual([AUTH_FRAME, SYNC_FRAME]);
  });

  test('asks for the document state after re-authenticating without the capability', async () => {
    const frames = await closeDocumentFromServer();
    const afterClose = frames.lastIndexOf(AUTH_FRAME);

    expect(
      frames.slice(afterClose).filter((kind) => kind === AUTH_FRAME || kind === SYNC_FRAME),
    ).toEqual([AUTH_FRAME, SYNC_FRAME]);
  });
});
