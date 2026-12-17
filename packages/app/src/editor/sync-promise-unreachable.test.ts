import { HocuspocusProvider, WebSocketStatus } from '@hocuspocus/provider';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  type CloudConnection,
  createCloudConnectionMonitor,
  SLOW_ANSWER_GRACE_MS,
} from '@/lib/cloud-connection';
import { fakeBrowserNetwork, fakeCloudSocket } from '@/lib/cloud-connection.test-helper';
import { getCollector } from '../lib/perf/collector';

const connection = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let current: CloudConnection = 'synced';
  return {
    current: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next: CloudConnection) {
      current = next;
      for (const listener of listeners) listener();
    },
    reset() {
      current = 'synced';
      listeners.clear();
    },
  };
});

vi.mock('@/lib/cloud-connection', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cloud-connection')>()),
  cloudConnection: () => connection.current(),
  subscribeCloudConnection: (listener: () => void) => connection.subscribe(listener),
}));

vi.mock('@/lib/collaboration-session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/collaboration-session')>()),
  isPhysicalCollaborationClose: (_provider: unknown, event: object | undefined) =>
    event !== undefined,
}));

const {
  __rejectSyncPromise,
  __resetSyncPromiseCache,
  awaitPageAnswer,
  PreSyncDisconnectError,
  registerLocalCopy,
  SyncTimeoutError,
  syncPromise,
  syncPromiseHasResolved,
  trackSyncFailure,
} = await import('./sync-promise');

const providers: HocuspocusProvider[] = [];

function makeProvider(documentPath: string): HocuspocusProvider {
  const provider = new HocuspocusProvider({
    url: 'ws://localhost:1/collab',
    name: documentPath,
    autoConnect: false,
  });
  providers.push(provider);
  return provider;
}

function dropTransport(provider: HocuspocusProvider): void {
  provider.emit('close', { event: { code: 1006, reason: '', wasClean: false } });
}

function closeDocument(provider: HocuspocusProvider): void {
  provider.emit('close', {});
}

function rejectMarksSince(before: number): Array<Record<string, unknown>> {
  return (getCollector()?.marks.toArray() ?? [])
    .slice(before)
    .filter((m) => m.name === 'ok/sync/reject')
    .map((m) => m.properties as Record<string, unknown>);
}

function markCount(): number {
  return getCollector()?.marks.toArray().length ?? 0;
}

function outcomeOf(promise: Promise<void>): { settled: boolean; error: unknown } {
  const state: { settled: boolean; error: unknown } = { settled: false, error: undefined };
  promise.then(
    () => {
      state.settled = true;
    },
    (error: unknown) => {
      state.settled = true;
      state.error = error;
    },
  );
  return state;
}

beforeEach(() => {
  connection.reset();
  vi.stubGlobal('window', {
    location: { pathname: '/projects/p1/' },
    addEventListener() {},
    removeEventListener() {},
  });
  vi.useFakeTimers();
  __resetSyncPromiseCache();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  __resetSyncPromiseCache();
  for (const provider of providers.splice(0)) provider.destroy();
});

describe('a page with a saved copy', () => {
  test.each(['connecting', 'synced', 'slow', 'reconnecting', 'offline'] as const)(
    'opens from the copy at once while the connection is %s',
    async (state) => {
      connection.set(state);
      const provider = makeProvider(`known-${state}`);
      registerLocalCopy(`known-${state}`, provider, Promise.resolve(true));
      const opened = syncPromise(`known-${state}`, provider);
      await vi.advanceTimersByTimeAsync(0);

      expect(syncPromiseHasResolved(`known-${state}`)).toBe(true);
      await expect(opened).resolves.toBeUndefined();
    },
  );

  test('a copy that finishes loading after the open still opens at once', async () => {
    connection.set('reconnecting');
    const provider = makeProvider('loads-later');
    const { promise, resolve: finishLoading } = Promise.withResolvers<boolean>();
    registerLocalCopy('loads-later', provider, promise);
    const opened = syncPromise('loads-later', provider);
    await vi.advanceTimersByTimeAsync(0);
    expect(syncPromiseHasResolved('loads-later')).toBe(false);

    finishLoading(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(syncPromiseHasResolved('loads-later')).toBe(true);
    await expect(opened).resolves.toBeUndefined();
  });
});

describe('a page with no saved copy keeps its skeleton until the connection is offline', () => {
  test.each(['connecting', 'slow', 'reconnecting'] as const)(
    'while %s it waits past the grace period and opens once the server answers',
    async (state) => {
      connection.set(state);
      const provider = makeProvider(`waits-${state}`);
      const opened = syncPromise(`waits-${state}`, provider);
      const outcome = outcomeOf(opened);

      await vi.advanceTimersByTimeAsync(25_000);
      expect(outcome.settled).toBe(false);

      provider.configuration.websocketProvider.status = WebSocketStatus.Connected;
      provider.emit('synced', { state: true });
      await expect(opened).resolves.toBeUndefined();
    },
  );

  test.each(['connecting', 'slow'] as const)(
    'while %s it reports the sync timeout at 30 s',
    async (state) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      connection.set(state);
      const provider = makeProvider(`times-out-${state}`);
      const outcome = outcomeOf(syncPromise(`times-out-${state}`, provider));

      await vi.advanceTimersByTimeAsync(29_999);
      expect(outcome.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(outcome.error).toBeInstanceOf(SyncTimeoutError);
    },
  );

  test('a dropped socket while reconnecting does not end the wait', async () => {
    connection.set('reconnecting');
    const provider = makeProvider('dropped-again');
    const outcome = outcomeOf(syncPromise('dropped-again', provider));
    await vi.advanceTimersByTimeAsync(5_000);

    dropTransport(provider);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(outcome.settled).toBe(false);
  });

  test('a document close before sync does not end the wait while the connection is up, and is recorded', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const provider = makeProvider('closed-document');
    const before = markCount();
    const outcome = outcomeOf(syncPromise('closed-document', provider));

    closeDocument(provider);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(outcome.settled).toBe(false);
    expect(
      (getCollector()?.marks.toArray() ?? [])
        .slice(before)
        .filter((m) => m.name === 'ok/sync/close-held')
        .map((m) => m.properties),
    ).toEqual([expect.objectContaining({ documentPath: 'closed-document', connection: 'synced' })]);
  });

  test('a prewarmed page closed before the open keeps waiting until the connection is offline', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const provider = makeProvider('prewarmed-closed');
    trackSyncFailure('prewarmed-closed', provider);
    closeDocument(provider);
    const outcome = outcomeOf(syncPromise('prewarmed-closed', provider));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(outcome.settled).toBe(false);

    connection.set('offline');
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.error).toBeInstanceOf(PreSyncDisconnectError);
  });

  test.each(['connecting', 'synced', 'slow', 'reconnecting'] as const)(
    'going offline from %s says so at once, without waiting for the sync timeout',
    async (state) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      connection.set(state);
      const provider = makeProvider(`offline-from-${state}`);
      const outcome = outcomeOf(syncPromise(`offline-from-${state}`, provider));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(outcome.settled).toBe(false);

      connection.set('offline');
      await vi.advanceTimersByTimeAsync(0);

      expect(outcome.error).toBeInstanceOf(PreSyncDisconnectError);
    },
  );

  test('opening while offline says so at once', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    connection.set('offline');
    const provider = makeProvider('already-offline');
    const outcome = outcomeOf(syncPromise('already-offline', provider));
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.error).toBeInstanceOf(PreSyncDisconnectError);
  });
});

describe('what the failure says about the saved copy', () => {
  test('a page this device never stored fails with no saved copy', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    connection.set('offline');
    const provider = makeProvider('never-stored');
    const outcome = outcomeOf(syncPromise('never-stored', provider));
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.error).toBeInstanceOf(PreSyncDisconnectError);
    expect(outcome.error).toMatchObject({ savedCopy: 'none' });
  });

  test('a page whose saved copy could not be used says the copy was unusable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    connection.set('offline');
    const provider = makeProvider('copy-unusable');
    registerLocalCopy('copy-unusable', provider, Promise.resolve(false));
    const outcome = outcomeOf(syncPromise('copy-unusable', provider));
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.error).toBeInstanceOf(PreSyncDisconnectError);
    expect(outcome.error).toMatchObject({ savedCopy: 'unusable' });
  });

  test('a timeout after an unusable saved copy says the copy was unusable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const provider = makeProvider('copy-unusable-timeout');
    registerLocalCopy('copy-unusable-timeout', provider, Promise.resolve(false));
    const outcome = outcomeOf(syncPromise('copy-unusable-timeout', provider));
    await vi.advanceTimersByTimeAsync(30_000);

    expect(outcome.error).toBeInstanceOf(SyncTimeoutError);
    expect(outcome.error).toMatchObject({ savedCopy: 'unusable' });
  });
});

describe('what a rejection records', () => {
  test('a rejection while offline records the connection state rather than a socket close', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const provider = makeProvider('reported');
    const before = markCount();
    const outcome = outcomeOf(syncPromise('reported', provider));
    await vi.advanceTimersByTimeAsync(5_000);

    connection.set('offline');
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.error).toBeInstanceOf(PreSyncDisconnectError);
    const [rejection] = rejectMarksSince(before);
    expect(rejection).toMatchObject({
      documentPath: 'reported',
      reason: 'server-unreachable',
      socketStatus: WebSocketStatus.Disconnected,
      connection: 'offline',
    });
    expect(rejection).not.toHaveProperty('closeCode');
  });

  test('a wait that ends at the sync timeout records the connection state', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    connection.set('reconnecting');
    const provider = makeProvider('timed-out');
    const before = markCount();
    const outcome = outcomeOf(syncPromise('timed-out', provider));

    await vi.advanceTimersByTimeAsync(30_000);

    expect(outcome.error).toBeInstanceOf(SyncTimeoutError);
    expect(rejectMarksSince(before)[0]).toMatchObject({
      documentPath: 'timed-out',
      reason: 'timeout',
      socketStatus: WebSocketStatus.Disconnected,
      connection: 'reconnecting',
    });
  });
});

describe("the open page's awaited answer", () => {
  function connectedMonitor() {
    const monitor = createCloudConnectionMonitor(fakeBrowserNetwork());
    onTestFinished(monitor.dispose);
    const socket = fakeCloudSocket('connected');
    monitor.bindSocket(socket, socket.closedOnPurpose);
    return { monitor, socket };
  }

  function watchPage(
    provider: HocuspocusProvider,
    monitor: ReturnType<typeof connectedMonitor>['monitor'],
  ) {
    const stop = awaitPageAnswer(provider, () => monitor.awaitAnswer('page'));
    onTestFinished(stop);
  }

  test('a page that has not synced makes the connection slow after the grace, and synced once it syncs', async () => {
    const { monitor } = connectedMonitor();
    const provider = makeProvider('opening-page');
    watchPage(provider, monitor);
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS);
    expect(monitor.snapshot()).toEqual({ kind: 'slow', on: 'page' });

    provider.synced = true;

    expect(monitor.current()).toBe('synced');
  });

  test('a page the server refuses stops counting as an awaited answer', async () => {
    const { monitor } = connectedMonitor();
    const provider = makeProvider('refused-page');
    trackSyncFailure('refused-page', provider);
    watchPage(provider, monitor);
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS);
    expect(monitor.current()).toBe('slow');

    provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.documentOpenTooLarge });

    expect(monitor.current()).toBe('synced');
  });

  test('a page refused before it is watched never counts as an awaited answer', async () => {
    const { monitor } = connectedMonitor();
    const provider = makeProvider('refused-first');
    trackSyncFailure('refused-first', provider);
    provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.documentNotText });
    watchPage(provider, monitor);

    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS);

    expect(monitor.current()).toBe('synced');
  });

  test('a page whose open timed out stops counting as an awaited answer', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { monitor } = connectedMonitor();
    const provider = makeProvider('timed-out-page');
    void syncPromise('timed-out-page', provider).catch(() => {});
    watchPage(provider, monitor);
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS);
    expect(monitor.current()).toBe('slow');

    await vi.advanceTimersByTimeAsync(30_000);

    expect(monitor.current()).toBe('synced');
  });

  test('a page whose open is rejected by the test hook stops counting as an awaited answer', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { monitor } = connectedMonitor();
    const provider = makeProvider('force-rejected-page');
    void syncPromise('force-rejected-page', provider).catch(() => {});
    watchPage(provider, monitor);
    await vi.advanceTimersByTimeAsync(SLOW_ANSWER_GRACE_MS);
    expect(monitor.current()).toBe('slow');

    __rejectSyncPromise('force-rejected-page');

    expect(monitor.current()).toBe('synced');
  });

  test('a synced page that loses its socket holds the reconnect until it syncs again', async () => {
    const { monitor, socket } = connectedMonitor();
    const provider = makeProvider('resyncing-page');
    provider.synced = true;
    watchPage(provider, monitor);
    expect(monitor.current()).toBe('synced');

    dropTransport(provider);
    provider.synced = false;
    socket.set('disconnected');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(monitor.current()).toBe('reconnecting');
    socket.set('connected');
    expect(monitor.current()).toBe('reconnecting');

    provider.synced = true;

    expect(monitor.current()).toBe('synced');
  });
});
