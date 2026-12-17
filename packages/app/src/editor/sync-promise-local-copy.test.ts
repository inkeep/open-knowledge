import { HocuspocusProvider, WebSocketStatus } from '@hocuspocus/provider';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { CloudConnection } from '@/lib/cloud-connection';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import { SyncPageSizeError } from './document-refusals';
import {
  __resetSyncPromiseCache,
  forgetLocalCopy,
  PreSyncDisconnectError,
  registerLocalCopy,
  SyncAccessError,
  SyncTimeoutError,
  syncPromise,
  syncPromiseHasResolved,
  trackSyncFailure,
} from './sync-promise';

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

function closeBeforeSync(provider: HocuspocusProvider, code = 1006): void {
  provider.emit('close', { event: { code, reason: 'offline', wasClean: false } });
}

function settledOutcome(promise: Promise<void>): { settled: boolean; error: unknown } {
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

function stubCloudWindow(): void {
  vi.stubGlobal('window', {
    location: { pathname: '/projects/p1/' },
    addEventListener() {},
    dispatchEvent() {},
    removeEventListener() {},
    CustomEvent: class {
      constructor(
        readonly type: string,
        readonly init?: { detail?: unknown },
      ) {}
    },
  });
}

beforeEach(() => {
  connection.reset();
  stubCloudWindow();
  __resetSyncPromiseCache();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  __resetSyncPromiseCache();
  for (const provider of providers.splice(0)) provider.destroy();
});

describe('opening a document from its saved copy when the server is unreachable', () => {
  test('does not let a superseded timeout reject after the local-copy wait', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const session = new CollaborationSession(
      'ws://localhost:1/collab',
      new CollaborationLifecycle(),
      { websocket: { WebSocketPolyfill: WebSocket } },
    );
    vi.spyOn(session.websocket, 'connect').mockResolvedValue();
    try {
      const provider = session.createProvider({ name: 'superseded-local-copy-timeout' });
      providers.push(provider);
      const ready = Promise.withResolvers<boolean>();
      registerLocalCopy('superseded-local-copy-timeout', provider, ready.promise);
      const opened = syncPromise('superseded-local-copy-timeout', provider);
      const outcome = settledOutcome(opened);
      const event = { code: 1006, reason: '', wasClean: false };

      await vi.advanceTimersByTimeAsync(30_000);
      session.websocket.emit('close', { event });
      provider.emit('close', { event });
      ready.resolve(false);
      await vi.advanceTimersByTimeAsync(3_000);

      expect(outcome.settled).toBe(false);
      provider.emit('synced', { state: true });
      await expect(opened).resolves.toBeUndefined();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  test('a local brain ignores its saved copy and reports the sync timeout', async () => {
    vi.unstubAllGlobals();
    vi.useFakeTimers();
    const provider = makeProvider('local-project-timeout');
    registerLocalCopy('local-project-timeout', provider, Promise.resolve(true));
    await vi.advanceTimersByTimeAsync(0);
    const opened = syncPromise('local-project-timeout', provider);
    const settled = opened.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await settled).toBeInstanceOf(SyncTimeoutError);
    expect(syncPromiseHasResolved('local-project-timeout')).toBe(false);
  });

  test('a prewarmed document closed before opening still shows its saved copy', async () => {
    const provider = makeProvider('prewarmed-cached');
    trackSyncFailure('prewarmed-cached', provider);
    registerLocalCopy('prewarmed-cached', provider, Promise.resolve(true));
    await Promise.resolve();
    closeBeforeSync(provider, 1000);
    await expect(syncPromise('prewarmed-cached', provider)).resolves.toBeUndefined();
    expect(syncPromiseHasResolved('prewarmed-cached')).toBe(true);
  });

  test('a prewarmed document closed before opening waits for its saved copy to load', async () => {
    const provider = makeProvider('prewarmed-loading');
    const ready = Promise.withResolvers<boolean>();
    trackSyncFailure('prewarmed-loading', provider);
    registerLocalCopy('prewarmed-loading', provider, ready.promise);
    closeBeforeSync(provider, 1000);
    const opened = syncPromise('prewarmed-loading', provider);
    ready.resolve(true);
    await expect(opened).resolves.toBeUndefined();
  });

  test('a prewarmed document refused before opening never shows its saved copy', async () => {
    const provider = makeProvider('prewarmed-refused');
    trackSyncFailure('prewarmed-refused', provider);
    registerLocalCopy('prewarmed-refused', provider, Promise.resolve(true));
    await Promise.resolve();
    closeBeforeSync(provider, 4403);
    await expect(syncPromise('prewarmed-refused', provider)).rejects.toBeInstanceOf(
      SyncAccessError,
    );
  });

  test('a disconnect before sync shows the saved copy instead of failing', async () => {
    const provider = makeProvider('cached');
    registerLocalCopy('cached', provider, Promise.resolve(true));
    await Promise.resolve();
    const opened = syncPromise('cached', provider);
    closeBeforeSync(provider);
    await expect(opened).resolves.toBeUndefined();
    expect(syncPromiseHasResolved('cached')).toBe(true);
  });

  test('a disconnect waits for the saved copy that is still loading', async () => {
    const provider = makeProvider('loading');
    const ready = Promise.withResolvers<boolean>();
    registerLocalCopy('loading', provider, ready.promise);
    const opened = syncPromise('loading', provider);
    closeBeforeSync(provider);
    ready.resolve(true);
    await expect(opened).resolves.toBeUndefined();
  });

  test('a document with no usable saved copy fails once the connection is offline', async () => {
    vi.useFakeTimers();
    const provider = makeProvider('uncached');
    registerLocalCopy('uncached', provider, Promise.resolve(false));
    const opened = syncPromise('uncached', provider);
    const outcome = settledOutcome(opened);
    closeBeforeSync(provider);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(outcome.settled).toBe(false);

    connection.set('offline');
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.error).toBeInstanceOf(PreSyncDisconnectError);
  });

  test('a document never cached on this device fails once the connection is offline', async () => {
    vi.useFakeTimers();
    const provider = makeProvider('never-opened');
    const outcome = settledOutcome(syncPromise('never-opened', provider));
    closeBeforeSync(provider);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(outcome.settled).toBe(false);

    connection.set('offline');
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.error).toBeInstanceOf(PreSyncDisconnectError);
  });

  test('refused access never falls back to the saved copy', async () => {
    const provider = makeProvider('revoked');
    registerLocalCopy('revoked', provider, Promise.resolve(true));
    await Promise.resolve();
    const opened = syncPromise('revoked', provider);
    closeBeforeSync(provider, 4403);
    await expect(opened).rejects.toBeInstanceOf(SyncAccessError);
  });

  test('a saved copy registered for an older provider is ignored', async () => {
    const stale = makeProvider('replaced');
    const current = makeProvider('replaced');
    registerLocalCopy('replaced', stale, Promise.resolve(true));
    await Promise.resolve();
    const opened = syncPromise('replaced', current);
    closeBeforeSync(current);
    connection.set('offline');
    await expect(opened).rejects.toBeInstanceOf(PreSyncDisconnectError);
  });

  test('a forgotten saved copy is no longer used', async () => {
    const provider = makeProvider('forgotten');
    registerLocalCopy('forgotten', provider, Promise.resolve(true));
    await Promise.resolve();
    forgetLocalCopy('forgotten', provider);
    const opened = syncPromise('forgotten', provider);
    closeBeforeSync(provider);
    connection.set('offline');
    await expect(opened).rejects.toBeInstanceOf(PreSyncDisconnectError);
  });

  test('a connected but slow server shows the saved copy at once', async () => {
    vi.useFakeTimers();
    const provider = makeProvider('slow');
    provider.configuration.websocketProvider.status = WebSocketStatus.Connected;
    registerLocalCopy('slow', provider, Promise.resolve(true));
    await vi.advanceTimersByTimeAsync(0);
    const opened = syncPromise('slow', provider);
    await vi.advanceTimersByTimeAsync(0);

    expect(syncPromiseHasResolved('slow')).toBe(true);
    await expect(opened).resolves.toBeUndefined();
  });

  test('a saved copy that finishes loading while a connected server is still syncing opens as soon as it loads', async () => {
    vi.useFakeTimers();
    const provider = makeProvider('slow-copy');
    provider.configuration.websocketProvider.status = WebSocketStatus.Connected;
    const ready = Promise.withResolvers<boolean>();
    registerLocalCopy('slow-copy', provider, ready.promise);
    const opened = syncPromise('slow-copy', provider);
    await vi.advanceTimersByTimeAsync(500);
    expect(syncPromiseHasResolved('slow-copy')).toBe(false);

    ready.resolve(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(syncPromiseHasResolved('slow-copy')).toBe(true);
    await expect(opened).resolves.toBeUndefined();
  });

  test('an offline connection shows the saved copy at once', async () => {
    vi.useFakeTimers();
    connection.set('offline');
    const provider = makeProvider('known-offline');
    stubCloudWindow();
    registerLocalCopy('known-offline', provider, Promise.resolve(true));
    await vi.advanceTimersByTimeAsync(0);
    const opened = syncPromise('known-offline', provider);
    await vi.advanceTimersByTimeAsync(0);

    expect(syncPromiseHasResolved('known-offline')).toBe(true);
    await expect(opened).resolves.toBeUndefined();
  });

  test('a local brain whose connection has not started waits for its server even when the browser reports offline', async () => {
    vi.unstubAllGlobals();
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { onLine: false });
    const provider = makeProvider('local-not-started');
    registerLocalCopy('local-not-started', provider, Promise.resolve(true));
    await vi.advanceTimersByTimeAsync(0);
    void syncPromise('local-not-started', provider);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(syncPromiseHasResolved('local-not-started')).toBe(false);
  });
});

describe('opening a document with no saved copy', () => {
  function settledState(promise: Promise<void>) {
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

  test('says it is not saved on this device once the connection goes offline', async () => {
    vi.useFakeTimers();
    const provider = makeProvider('not-saved');
    const state = settledState(syncPromise('not-saved', provider));

    await vi.advanceTimersByTimeAsync(10_000);
    expect(state.settled).toBe(false);
    connection.set('offline');
    await vi.advanceTimersByTimeAsync(0);

    expect(state.error).toBeInstanceOf(PreSyncDisconnectError);
  });

  test('a local brain with a live connection opens from its server when the browser reports offline', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    const provider = makeProvider('local-live');
    provider.configuration.websocketProvider.status = WebSocketStatus.Connected;
    const opened = syncPromise('local-live', provider);
    const state = settledState(opened);
    await Promise.resolve();
    await Promise.resolve();
    expect(state.settled).toBe(false);

    provider.emit('synced', { state: true });

    await expect(opened).resolves.toBeUndefined();
  });

  test('a cloud brain with a live connection keeps waiting for its server when the browser reports offline', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    const provider = makeProvider('cloud-live');
    stubCloudWindow();
    provider.configuration.websocketProvider.status = WebSocketStatus.Connected;
    const state = settledState(syncPromise('cloud-live', provider));
    await Promise.resolve();
    await Promise.resolve();

    expect(state.settled).toBe(false);
  });

  test('an offline connection says a page is not saved here even while its socket still reports connected', async () => {
    vi.useFakeTimers();
    connection.set('offline');
    const provider = makeProvider('offline-stale-socket');
    provider.configuration.websocketProvider.status = WebSocketStatus.Connected;
    const state = settledState(syncPromise('offline-stale-socket', provider));

    await vi.advanceTimersByTimeAsync(0);

    expect(state.error).toBeInstanceOf(PreSyncDisconnectError);
  });

  test('an offline connection opens the saved copy even while its socket still reports connected', async () => {
    vi.useFakeTimers();
    connection.set('offline');
    const provider = makeProvider('offline-stale-socket-cached');
    provider.configuration.websocketProvider.status = WebSocketStatus.Connected;
    registerLocalCopy('offline-stale-socket-cached', provider, Promise.resolve(true));
    const opened = syncPromise('offline-stale-socket-cached', provider);

    await vi.advanceTimersByTimeAsync(0);

    await expect(opened).resolves.toBeUndefined();
  });

  test('keeps waiting for a slow server while the connection is up', async () => {
    vi.useFakeTimers();
    const provider = makeProvider('slow-server');
    provider.configuration.websocketProvider.status = WebSocketStatus.Connected;
    const state = settledState(syncPromise('slow-server', provider));

    await vi.advanceTimersByTimeAsync(10_000);

    expect(state.settled).toBe(false);
  });
});

test.each(['offline', 'slow-server'] as const)(
  'a late page-size refusal replaces a fulfilled %s local-copy gate without losing edits',
  async (mode) => {
    vi.useFakeTimers();
    if (mode === 'offline') connection.set('offline');
    const provider = makeProvider(`late-size-${mode}`);
    if (mode === 'slow-server')
      provider.configuration.websocketProvider.status = WebSocketStatus.Connected;
    const name = provider.configuration.name;
    const doc = provider.document;
    doc.getText('source').insert(0, 'Saved copy with an unsent edit\n');
    const unsynced = provider.unsyncedChanges;
    expect(unsynced).toBeGreaterThan(0);
    trackSyncFailure(name, provider);
    registerLocalCopy(name, provider, Promise.resolve(true));
    const local = syncPromise(name, provider);
    await vi.advanceTimersByTimeAsync(0);
    await expect(local).resolves.toBeUndefined();
    provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.documentOpenTooLarge });
    const refused = syncPromise(name, provider);
    await expect(refused).rejects.toBeInstanceOf(SyncPageSizeError);
    expect(refused).not.toBe(local);
    expect(syncPromiseHasResolved(name)).toBe(false);
    expect(provider.document).toBe(doc);
    expect(doc.getText('source').toString()).toBe('Saved copy with an unsent edit\n');
    expect(provider.unsyncedChanges).toBe(unsynced);
    provider.emit('authenticated', { scope: 'read-write' });
    const recovered = syncPromise(name, provider);
    provider.emit('synced', { state: true });
    await expect(recovered).resolves.toBeUndefined();
    expect(syncPromiseHasResolved(name)).toBe(true);
    expect(provider.document).toBe(doc);
  },
);
