import { HocuspocusProvider } from '@hocuspocus/provider';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import { getCollector, getHistogramSnapshot } from '../lib/perf/collector';
import { validatePerfMarkName } from '../lib/perf/mark';
import {
  __coldMountSpanCount,
  __resetColdMountSpans,
  emitColdMountChild,
} from '../lib/perf/otel-spans';
import {
  __resetStartupMarksForTest,
  onFirstContent,
  pageListReady,
} from '../lib/perf/startup-marks';
import { ClientOutdatedError, SyncCapacityError } from './document-refusals';
import { __resetMountIdRegistry, setMountId } from './mount-id-registry';
import {
  __reapTimedOutEntries,
  __rejectSyncPromise,
  __resetSyncPromiseCache,
  __syncPromiseCacheSize,
  __syncPromiseSettled,
  __test_armPendingRejection,
  __test_clearArmedRejection,
  BridgeSetupError,
  getSyncTimeoutMs,
  invalidateSyncPromise,
  PreSyncDisconnectError,
  rejectSyncPromise,
  retryRefusedOpenNow,
  SyncAccessError,
  SyncBrainOpenFailedError,
  SyncTimeoutError,
  syncPromise,
  syncPromiseHasResolved,
  trackSyncFailure,
  watchRefusedOpenAttempts,
  whenRefusalClears,
} from './sync-promise';

const DUMMY_WS = 'ws://localhost:1/collab';

function capacityRefusalOf(promise: Promise<void>): Promise<SyncCapacityError> {
  return promise.then(
    () => Promise.reject(new Error('the open was not refused')),
    (error: unknown) => {
      if (error instanceof SyncCapacityError) return error;
      throw new Error(`the open was refused with ${String(error)}`);
    },
  );
}

function makeProvider(documentPath: string): HocuspocusProvider {
  return new HocuspocusProvider({
    url: DUMMY_WS,
    name: documentPath,
    autoConnect: false,
  });
}

let providers: HocuspocusProvider[] = [];
function track<T extends HocuspocusProvider>(p: T): T {
  providers.push(p);
  return p;
}

function settledOutcome(promise: Promise<void>): { settled: boolean; error: unknown } {
  const outcome: { settled: boolean; error: unknown } = { settled: false, error: undefined };
  promise.then(
    () => {
      outcome.settled = true;
    },
    (error: unknown) => {
      outcome.settled = true;
      outcome.error = error;
    },
  );
  return outcome;
}

beforeEach(() => {
  __resetSyncPromiseCache();
  __resetMountIdRegistry();
  providers = [];
});

afterEach(() => {
  __resetSyncPromiseCache();
  __resetMountIdRegistry();
  for (const p of providers) {
    try {
      p.destroy();
    } catch {}
  }
  providers = [];
});

describe('syncPromise creation + idempotency', () => {
  test('creates a cached promise on first call', () => {
    const p = track(makeProvider('doc1'));
    const promise = syncPromise('doc1', p);
    expect(promise).toBeInstanceOf(Promise);
    expect(__syncPromiseCacheSize()).toBe(1);
  });

  test('second call with same documentPath returns identical reference', () => {
    const p = track(makeProvider('doc1'));
    const a = syncPromise('doc1', p);
    const b = syncPromise('doc1', p);
    expect(a).toBe(b);
    expect(__syncPromiseCacheSize()).toBe(1);
  });

  test('different documentPaths get different promises', () => {
    const p1 = track(makeProvider('doc1'));
    const p2 = track(makeProvider('doc2'));
    const a = syncPromise('doc1', p1);
    const b = syncPromise('doc2', p2);
    expect(a).not.toBe(b);
    expect(__syncPromiseCacheSize()).toBe(2);
  });
});

describe('syncPromise resolution', () => {
  test('resolves synchronously when provider is already synced (warm path)', async () => {
    const p = track(makeProvider('warm-doc'));
    p.synced = true;
    const promise = syncPromise('warm-doc', p);
    await expect(promise).resolves.toBeUndefined();
    expect(__syncPromiseCacheSize()).toBe(1);
    expect(__syncPromiseSettled('warm-doc')).toBe(true);
  });

  test('a provider already synced when its page opens still reports first content', () => {
    __resetStartupMarksForTest();
    const reported = vi.fn();
    onFirstContent(reported);
    pageListReady();
    const p = track(makeProvider('warm-doc'));
    p.synced = true;
    syncPromise('warm-doc', p);
    expect(reported).toHaveBeenCalledTimes(1);
    __resetStartupMarksForTest();
  });

  test('warm-path returns the same promise reference on repeat calls', () => {
    const p = track(makeProvider('warm-doc'));
    p.synced = true;
    const a = syncPromise('warm-doc', p);
    const b = syncPromise('warm-doc', p);
    expect(a).toBe(b);
  });

  test('resolves the synced replacement after a stale render of the retired provider', async () => {
    const documentPath = 'replaced.md';
    const retired = track(makeProvider(documentPath));
    syncPromise(documentPath, retired);
    invalidateSyncPromise(documentPath);
    syncPromise(documentPath, retired);

    const replacement = track(makeProvider(documentPath));
    replacement.synced = true;
    const outcome = settledOutcome(syncPromise(documentPath, replacement));
    await Promise.resolve();

    expect(outcome).toEqual({ settled: true, error: undefined });
  });

  test('resolves when provider fires synced', async () => {
    const p = track(makeProvider('doc1'));
    const promise = syncPromise('doc1', p);

    queueMicrotask(() => p.emit('synced', { state: true }));

    await expect(promise).resolves.toBeUndefined();
    expect(__syncPromiseCacheSize()).toBe(1);
    expect(__syncPromiseSettled('doc1')).toBe(true);
  });

  test('resolves only once even if synced fires multiple times', async () => {
    const p = track(makeProvider('doc1'));
    const promise = syncPromise('doc1', p);

    p.emit('synced', { state: true });
    p.emit('synced', { state: true });
    p.emit('synced', { state: true });

    await expect(promise).resolves.toBeUndefined();
    expect(__syncPromiseSettled('doc1')).toBe(true);
  });

  test('after synced, a new call returns the same cached resolved promise', async () => {
    const p = track(makeProvider('doc1'));
    const first = syncPromise('doc1', p);
    p.emit('synced', { state: true });
    await first;

    const second = syncPromise('doc1', p);
    expect(second).toBe(first);
    expect(__syncPromiseCacheSize()).toBe(1);
  });
});

describe('syncPromise pre-sync close rejection', () => {
  test('rejects with PreSyncDisconnectError when close fires before synced', async () => {
    const p = track(makeProvider('doc1'));
    const promise = syncPromise('doc1', p);

    queueMicrotask(() => {
      p.emit('close', { event: { code: 1006, reason: 'test', wasClean: false } });
    });

    await expect(promise).rejects.toBeInstanceOf(PreSyncDisconnectError);
    expect(__syncPromiseSettled('doc1')).toBe(true);
  });

  test('repeat call after rejection returns the same rejected promise', async () => {
    const p = track(makeProvider('doc1'));
    const first = syncPromise('doc1', p);
    p.emit('close', { event: { code: 1006, reason: 'test', wasClean: false } });
    await first.catch(() => {});

    const second = syncPromise('doc1', p);
    expect(second).toBe(first);
    await expect(second).rejects.toBeInstanceOf(PreSyncDisconnectError);
  });

  test('PreSyncDisconnectError carries documentPath', async () => {
    const p = track(makeProvider('doc-with-name'));
    const promise = syncPromise('doc-with-name', p);
    queueMicrotask(() => {
      p.emit('close', { event: { code: 1006, reason: 'test', wasClean: false } });
    });

    try {
      await promise;
      throw new Error('should have rejected');
    } catch (err) {
      expect(err).toBeInstanceOf(PreSyncDisconnectError);
      expect((err as PreSyncDisconnectError).documentPath).toBe('doc-with-name');
      expect((err as Error).message).toContain('doc-with-name');
    }
  });

  test('close after synced does not re-reject (entry settled)', async () => {
    const p = track(makeProvider('doc1'));
    const promise = syncPromise('doc1', p);
    p.emit('synced', { state: true });
    await promise;

    p.emit('close', { event: { code: 1000, reason: 'normal', wasClean: true } });
    expect(__syncPromiseSettled('doc1')).toBe(true);
  });
});

describe('a close before the sync wait starts', () => {
  test.each([
    [1000, PreSyncDisconnectError],
    [4403, SyncAccessError],
  ] as const)('a close with code %i rejects the wait when it starts', async (code, kind) => {
    const provider = track(makeProvider('closed-early'));
    trackSyncFailure('closed-early', provider);
    provider.emit('close', { event: { code, reason: 'document connection dropped' } });
    const promise = syncPromise('closed-early', provider);
    expect(__syncPromiseSettled('closed-early')).toBe(true);
    await expect(promise).rejects.toBeInstanceOf(kind);
  });

  test('a dropped socket stays pending for the reconnect', async () => {
    const session = new CollaborationSession(
      'ws://localhost:1/collab',
      new CollaborationLifecycle(),
      { websocket: { WebSocketPolyfill: WebSocket } },
    );
    vi.spyOn(session.websocket, 'connect').mockResolvedValue();
    try {
      const provider = session.createProvider({ name: 'transport-drop' });
      trackSyncFailure('transport-drop', provider);
      const event = { code: 1006, reason: '', wasClean: false };
      session.websocket.emit('close', { event });
      provider.emit('close', { event });
      const promise = syncPromise('transport-drop', provider);
      expect(__syncPromiseSettled('transport-drop')).toBe(false);
      provider.emit('synced', { state: true });
      await expect(promise).resolves.toBeUndefined();
    } finally {
      session.dispose();
    }
  });

  test('a close after a recovery redirect stays pending for pool recovery', async () => {
    const provider = track(makeProvider('redirected-early'));
    trackSyncFailure('redirected-early', provider);
    provider.emit('authenticationFailed', { reason: 'rename-redirect:next' });
    provider.emit('close', { event: { code: 1008, reason: 'rename-redirect:next' } });
    const promise = syncPromise('redirected-early', provider);
    expect(__syncPromiseSettled('redirected-early')).toBe(false);
    provider.emit('synced', { state: true });
    await expect(promise).resolves.toBeUndefined();
  });

  test('authentication after the close lets the wait resolve on sync', async () => {
    const provider = track(makeProvider('reauthenticated'));
    trackSyncFailure('reauthenticated', provider);
    provider.emit('close', { event: { code: 1000, reason: 'document connection dropped' } });
    provider.emit('authenticated', { scope: 'read-write' });
    const promise = syncPromise('reauthenticated', provider);
    provider.emit('synced', { state: true });
    await expect(promise).resolves.toBeUndefined();
  });

  test('a temporarily unavailable refusal does not hide the close that follows it', async () => {
    const provider = track(makeProvider('unavailable-then-closed'));
    trackSyncFailure('unavailable-then-closed', provider);
    provider.emit('authenticationFailed', {
      reason: COLLABORATION_REJECTION.temporarilyUnavailable,
    });
    provider.emit('close', { event: { code: 1000, reason: 'document connection dropped' } });
    const promise = syncPromise('unavailable-then-closed', provider);
    expect(__syncPromiseSettled('unavailable-then-closed')).toBe(true);
    await expect(promise).rejects.toBeInstanceOf(PreSyncDisconnectError);
  });

  test('a close after a recovered redirect rejects the wait', async () => {
    const provider = track(makeProvider('redirect-recovered'));
    trackSyncFailure('redirect-recovered', provider);
    provider.emit('authenticationFailed', { reason: 'rename-redirect:next' });
    provider.emit('authenticated', { scope: 'read-write' });
    provider.emit('close', { event: { code: 1000, reason: 'document connection dropped' } });
    const promise = syncPromise('redirect-recovered', provider);
    expect(__syncPromiseSettled('redirect-recovered')).toBe(true);
    await expect(promise).rejects.toBeInstanceOf(PreSyncDisconnectError);
  });

  test('an access refusal is not replaced by the close that follows it', async () => {
    const provider = track(makeProvider('refused-then-closed'));
    trackSyncFailure('refused-then-closed', provider);
    provider.emit('authenticationFailed', { reason: 'Access refused' });
    provider.emit('close', { event: { code: 1000, reason: 'document connection dropped' } });
    await expect(syncPromise('refused-then-closed', provider)).rejects.toBeInstanceOf(
      SyncAccessError,
    );
  });
});

describe('syncPromise timeout', () => {
  test('arms the initial timeout for the full sync window after a clock tick', () => {
    const provider = track(makeProvider('clock-tick-timeout'));
    const originalDateNow = Date.now;
    const originalSetTimeout = globalThis.setTimeout;
    let now = 1_000;
    let armedDelay: number | undefined;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      const current = now;
      now = 1_001;
      return current;
    });
    // @ts-expect-error — intentional timer capture for the deadline regression
    globalThis.setTimeout = ((_fn: () => void, ms: number) => {
      armedDelay = ms;
      return { __dummy: true } as unknown as ReturnType<typeof originalSetTimeout>;
    }) as typeof globalThis.setTimeout;

    try {
      syncPromise('clock-tick-timeout', provider);
      expect(armedDelay).toBe(getSyncTimeoutMs());
    } finally {
      Date.now = originalDateNow;
      globalThis.setTimeout = originalSetTimeout;
    }
  });

  test('keeps an initial sync pending while a physical transport reconnects', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const session = new CollaborationSession(
      'ws://localhost:1/collab',
      new CollaborationLifecycle(),
      { websocket: { WebSocketPolyfill: WebSocket } },
    );
    vi.spyOn(session.websocket, 'connect').mockResolvedValue();
    try {
      const provider = session.createProvider({ name: 'transport-reconnect-timeout' });
      trackSyncFailure('transport-reconnect-timeout', provider);
      const promise = syncPromise('transport-reconnect-timeout', provider);
      const event = { code: 1006, reason: '', wasClean: false };
      await vi.advanceTimersByTimeAsync(20_000);
      session.websocket.emit('close', { event });
      provider.emit('close', { event });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(__syncPromiseSettled('transport-reconnect-timeout')).toBe(false);

      provider.emit('synced', { state: true });
      await expect(promise).resolves.toBeUndefined();
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  test('allows one recovery window without extending it for repeated physical closes', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const session = new CollaborationSession(
      'ws://localhost:1/collab',
      new CollaborationLifecycle(),
      { websocket: { WebSocketPolyfill: WebSocket } },
    );
    vi.spyOn(session.websocket, 'connect').mockResolvedValue();
    try {
      const provider = session.createProvider({ name: 'bounded-transport-recovery' });
      trackSyncFailure('bounded-transport-recovery', provider);
      const promise = syncPromise('bounded-transport-recovery', provider);
      const outcome = settledOutcome(promise);
      const event = { code: 1006, reason: '', wasClean: false };

      await vi.advanceTimersByTimeAsync(getSyncTimeoutMs() - 10_000);
      session.websocket.emit('close', { event });
      provider.emit('close', { event });
      await vi.advanceTimersByTimeAsync(5_000);
      session.websocket.emit('close', { event });
      provider.emit('close', { event });

      await vi.advanceTimersByTimeAsync(getSyncTimeoutMs() - 6_000);
      expect(outcome.settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1_000);
      await Promise.resolve();
      expect(outcome.settled).toBe(true);
      expect(outcome.error).toBeInstanceOf(SyncTimeoutError);
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  test('visibility reaping follows the recovery deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const session = new CollaborationSession(
      'ws://localhost:1/collab',
      new CollaborationLifecycle(),
      { websocket: { WebSocketPolyfill: WebSocket } },
    );
    vi.spyOn(session.websocket, 'connect').mockResolvedValue();
    try {
      const provider = session.createProvider({ name: 'recovery-reaper' });
      trackSyncFailure('recovery-reaper', provider);
      const promise = syncPromise('recovery-reaper', provider);
      const outcome = settledOutcome(promise);
      const event = { code: 1006, reason: '', wasClean: false };

      await vi.advanceTimersByTimeAsync(getSyncTimeoutMs() - 10_000);
      session.websocket.emit('close', { event });
      provider.emit('close', { event });

      const recoveryStartedAt = Date.now();
      expect(__reapTimedOutEntries(recoveryStartedAt + getSyncTimeoutMs() - 1)).toBe(0);
      expect(outcome.settled).toBe(false);
      expect(__reapTimedOutEntries(recoveryStartedAt + getSyncTimeoutMs() + 1)).toBe(1);
      await Promise.resolve();
      expect(outcome.settled).toBe(true);
      expect(outcome.error).toBeInstanceOf(SyncTimeoutError);
    } finally {
      session.dispose();
      vi.useRealTimers();
    }
  });

  test('rejects with SyncTimeoutError after 30s elapsed', async () => {
    const p = track(makeProvider('slow-doc'));
    const origSetTimeout = globalThis.setTimeout;
    let capturedTimer: (() => void) | null = null;
    // @ts-expect-error — intentional override for test
    globalThis.setTimeout = ((fn: () => void, ms: number) => {
      if (ms === getSyncTimeoutMs()) {
        capturedTimer = fn;
        return { __dummy: true } as unknown as ReturnType<typeof origSetTimeout>;
      }
      return origSetTimeout(fn, ms);
    }) as typeof globalThis.setTimeout;

    try {
      const promise = syncPromise('slow-doc', p);
      expect(capturedTimer).not.toBeNull();
      capturedTimer?.();
      await expect(promise).rejects.toBeInstanceOf(SyncTimeoutError);
      expect(__syncPromiseSettled('slow-doc')).toBe(true);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });

  test('SyncTimeoutError carries documentPath + elapsedMs', async () => {
    const p = track(makeProvider('slow-doc'));
    const origSetTimeout = globalThis.setTimeout;
    let capturedTimer: (() => void) | null = null;
    // @ts-expect-error — intentional override for test
    globalThis.setTimeout = ((fn: () => void, ms: number) => {
      if (ms === getSyncTimeoutMs()) {
        capturedTimer = fn;
        return { __dummy: true } as unknown as ReturnType<typeof origSetTimeout>;
      }
      return origSetTimeout(fn, ms);
    }) as typeof globalThis.setTimeout;

    try {
      const promise = syncPromise('slow-doc', p);
      capturedTimer?.();
      try {
        await promise;
        throw new Error('should have rejected');
      } catch (err) {
        expect(err).toBeInstanceOf(SyncTimeoutError);
        expect((err as SyncTimeoutError).documentPath).toBe('slow-doc');
        expect((err as SyncTimeoutError).elapsedMs).toBeGreaterThanOrEqual(0);
      }
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });
});

describe('invalidateSyncPromise', () => {
  test('removes the cache entry without rejecting', async () => {
    const p = track(makeProvider('doc1'));
    const promise = syncPromise('doc1', p);
    expect(__syncPromiseCacheSize()).toBe(1);

    invalidateSyncPromise('doc1');
    expect(__syncPromiseCacheSize()).toBe(0);

    const result = await Promise.race([
      promise.then(() => 'resolved'),
      promise.catch(() => 'rejected'),
      new Promise<string>((r) => setTimeout(() => r('pending'), 50)),
    ]);
    expect(result).toBe('pending');
  });

  test('after invalidate, next call returns fresh promise', () => {
    const p = track(makeProvider('doc1'));
    const first = syncPromise('doc1', p);
    invalidateSyncPromise('doc1');

    const second = syncPromise('doc1', p);
    expect(second).not.toBe(first);
    expect(__syncPromiseCacheSize()).toBe(1);
  });

  test('after rejection + invalidate, next call returns fresh promise (retry path)', async () => {
    const p = track(makeProvider('doc1'));
    const first = syncPromise('doc1', p);
    p.emit('close', { event: { code: 1006, reason: 'test', wasClean: false } });
    await first.catch(() => {});

    expect(syncPromise('doc1', p)).toBe(first);

    invalidateSyncPromise('doc1');
    const fresh = syncPromise('doc1', p);
    expect(fresh).not.toBe(first);
  });

  test('invalidate is idempotent / no-op when entry missing', () => {
    expect(() => invalidateSyncPromise('never-created')).not.toThrow();
    expect(__syncPromiseCacheSize()).toBe(0);
  });

  test('after invalidate, synced on the old provider does NOT settle the orphaned promise', async () => {
    const p = track(makeProvider('doc1'));
    const orphaned = syncPromise('doc1', p);
    invalidateSyncPromise('doc1');

    p.emit('synced', { state: true });

    const result = await Promise.race([
      orphaned.then(() => 'resolved'),
      orphaned.catch(() => 'rejected'),
      new Promise<string>((r) => setTimeout(() => r('pending'), 50)),
    ]);
    expect(result).toBe('pending');
  });
});

describe('rejectSyncPromise (BridgeSetupError surface)', () => {
  test.each(['authenticated', 'synced'] as const)(
    'a cached refusal recovers through the provider %s event without manual invalidation',
    async (event) => {
      const provider = track(makeProvider('cached-recovery'));
      trackSyncFailure('cached-recovery', provider);
      provider.emit('authenticationFailed', { reason: 'Access refused' });
      const refused = syncPromise('cached-recovery', provider);
      await expect(refused).rejects.toThrow('Access');
      expect(__syncPromiseCacheSize()).toBe(1);
      if (event === 'authenticated') provider.emit('authenticated', { scope: 'read-write' });
      else provider.emit('synced', { state: true });
      expect(__syncPromiseCacheSize()).toBe(0);
      const recovered = syncPromise('cached-recovery', provider);
      expect(recovered).not.toBe(refused);
      provider.emit('synced', { state: true });
      await expect(recovered).resolves.toBeUndefined();
    },
  );
  test.each([
    ['timeout', 'synced'],
    ['timeout', 'authenticated'],
    ['disconnect', 'synced'],
    ['disconnect', 'authenticated'],
  ] as const)(
    'a %s rejection stays cached when the provider later reports %s',
    async (kind, event) => {
      const provider = track(makeProvider(`kept-${kind}-${event}`));
      trackSyncFailure(`kept-${kind}-${event}`, provider);
      const rejected = syncPromise(`kept-${kind}-${event}`, provider);
      expect(__rejectSyncPromise(`kept-${kind}-${event}`, kind)).toBe(true);
      await expect(rejected).rejects.toThrow();
      if (event === 'authenticated') provider.emit('authenticated', { scope: 'read-write' });
      else provider.emit('synced', { state: true });
      expect(__syncPromiseCacheSize()).toBe(1);
      expect(syncPromise(`kept-${kind}-${event}`, provider)).toBe(rejected);
    },
  );
  test('a recovered provider supersedes its retained early refusal', async () => {
    const provider = track(makeProvider('early-recovered'));
    trackSyncFailure('early-recovered', provider);
    provider.emit('authenticationFailed', { reason: 'Access refused' });
    await expect(syncPromise('early-recovered', provider)).rejects.toThrow('Access');
    invalidateSyncPromise('early-recovered');
    provider.synced = true;
    await expect(syncPromise('early-recovered', provider)).resolves.toBeUndefined();
  });
  test('successful authentication clears a refusal before deferred synchronization', async () => {
    const provider = track(makeProvider('early-authenticated'));
    trackSyncFailure('early-authenticated', provider);
    provider.emit('authenticationFailed', { reason: 'Access refused' });
    provider.emit('authenticated', { scope: 'read-write' });
    const pending = syncPromise('early-authenticated', provider);
    provider.synced = true;
    await expect(pending).resolves.toBeUndefined();
  });
  test('a refusal before the deferred boundary mounts is retained without creating a pending cache entry', async () => {
    const provider = track(makeProvider('early-refusal'));
    trackSyncFailure('early-refusal', provider);
    provider.emit('authenticationFailed', { reason: 'Access refused' });
    expect(__syncPromiseCacheSize()).toBe(0);
    await expect(syncPromise('early-refusal', provider)).rejects.toThrow('Access');
    expect(__syncPromiseCacheSize()).toBe(1);
  });
  test.each(['server-instance-mismatch', 'doc-lineage-mismatch', 'rename-redirect:next'])(
    'early recovery %s remains pending rather than becoming an access refusal',
    async (reason) => {
      const provider = track(makeProvider('early-recovery'));
      trackSyncFailure('early-recovery', provider);
      provider.emit('authenticationFailed', { reason });
      const promise = syncPromise('early-recovery', provider);
      provider.synced = true;
      await expect(promise).resolves.toBeUndefined();
    },
  );
  test('rejects an active cache entry with the supplied error', async () => {
    const p = track(makeProvider('doc1'));
    const promise = syncPromise('doc1', p);
    const cause = new Error('observer wiring failed');

    const ok = rejectSyncPromise('doc1', new BridgeSetupError('doc1', cause));
    expect(ok).toBe(true);

    try {
      await promise;
      throw new Error('should have rejected');
    } catch (err) {
      expect(err).toBeInstanceOf(BridgeSetupError);
      expect((err as BridgeSetupError).documentPath).toBe('doc1');
      expect((err as BridgeSetupError).cause).toBe(cause);
    }
  });

  test('rejected entry stays in cache so subsequent renders catch the same error', async () => {
    const p = track(makeProvider('doc1'));
    const first = syncPromise('doc1', p);
    rejectSyncPromise('doc1', new BridgeSetupError('doc1'));
    await first.catch(() => {});

    const second = syncPromise('doc1', p);
    expect(second).toBe(first);
    await expect(second).rejects.toBeInstanceOf(BridgeSetupError);
  });

  test('returns false when no entry exists', () => {
    const ok = rejectSyncPromise('never-created', new BridgeSetupError('never-created'));
    expect(ok).toBe(false);
  });

  test('returns false on already-settled entry (idempotent)', async () => {
    const p = track(makeProvider('doc1'));
    const promise = syncPromise('doc1', p);
    rejectSyncPromise('doc1', new BridgeSetupError('doc1'));
    await promise.catch(() => {});

    const ok = rejectSyncPromise('doc1', new BridgeSetupError('doc1'));
    expect(ok).toBe(false);
  });
});

describe('syncPromiseHasResolved (warm-reopen overlay gate)', () => {
  test('returns false when no entry exists', () => {
    expect(syncPromiseHasResolved('never-mounted')).toBe(false);
  });

  test('returns true on warm-provider sentinel (provider.synced=true at create-time)', () => {
    const provider = track(makeProvider('warm-doc'));
    Object.defineProperty(provider, 'synced', { value: true, configurable: true });
    syncPromise('warm-doc', provider);
    expect(syncPromiseHasResolved('warm-doc')).toBe(true);
  });

  test('returns false while pending, true after onSynced fires', () => {
    const provider = track(makeProvider('cold-doc'));
    Object.defineProperty(provider, 'synced', { value: false, configurable: true });
    syncPromise('cold-doc', provider);
    expect(syncPromiseHasResolved('cold-doc')).toBe(false);
    // biome-ignore lint/suspicious/noExplicitAny: protected emit() needs reach for tests
    (provider as any).emit('synced', { state: false });
    expect(syncPromiseHasResolved('cold-doc')).toBe(true);
  });

  test('returns false on rejected promise (settled but not resolved)', () => {
    const provider = track(makeProvider('rejected-doc'));
    Object.defineProperty(provider, 'synced', { value: false, configurable: true });
    const promise = syncPromise('rejected-doc', provider);
    rejectSyncPromise('rejected-doc', new BridgeSetupError('rejected-doc'));
    promise.catch(() => {});
    expect(__syncPromiseSettled('rejected-doc')).toBe(true);
    expect(syncPromiseHasResolved('rejected-doc')).toBe(false);
  });

  test('returns false on armed-rejection sentinel', () => {
    __test_armPendingRejection('armed-doc', 'timeout');
    const provider = track(makeProvider('armed-doc'));
    Object.defineProperty(provider, 'synced', { value: false, configurable: true });
    const promise = syncPromise('armed-doc', provider);
    promise.catch(() => {});
    expect(syncPromiseHasResolved('armed-doc')).toBe(false);
  });

  test('returns false after invalidate (entry removed)', () => {
    const provider = track(makeProvider('invalidated-doc'));
    Object.defineProperty(provider, 'synced', { value: true, configurable: true });
    syncPromise('invalidated-doc', provider);
    expect(syncPromiseHasResolved('invalidated-doc')).toBe(true);
    invalidateSyncPromise('invalidated-doc');
    expect(syncPromiseHasResolved('invalidated-doc')).toBe(false);
  });
});

describe('production dial', () => {
  test('getSyncTimeoutMs() returns 30_000 by default (no override)', () => {
    expect(getSyncTimeoutMs()).toBe(30_000);
  });
});

describe('error class shape', () => {
  test('SyncTimeoutError extends Error and has `name`', () => {
    const err = new SyncTimeoutError('foo', 30_000, 'none');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('SyncTimeoutError');
    expect(err.documentPath).toBe('foo');
    expect(err.elapsedMs).toBe(30_000);
  });

  test('PreSyncDisconnectError extends Error and has `name`', () => {
    const err = new PreSyncDisconnectError('bar', 'none');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('PreSyncDisconnectError');
    expect(err.documentPath).toBe('bar');
  });

  test('BridgeSetupError extends Error and carries documentPath + cause', () => {
    const cause = new Error('schema mismatch');
    const err = new BridgeSetupError('baz', cause);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('BridgeSetupError');
    expect(err.documentPath).toBe('baz');
    expect(err.cause).toBe(cause);
    expect(err.message).toContain('baz');
    expect(err.message).toContain('schema mismatch');
  });
});

describe('__test_armPendingRejection — race-free e2e error-path hook', () => {
  test('arms a rejection that fires on the next syncPromise creation with timeout kind', async () => {
    const p = track(makeProvider('doc-armed-timeout'));
    __test_armPendingRejection('doc-armed-timeout', 'timeout');
    const promise = syncPromise('doc-armed-timeout', p);
    await expect(promise).rejects.toBeInstanceOf(SyncTimeoutError);
    expect(__test_clearArmedRejection('doc-armed-timeout')).toBe(false);
  });

  test('arms a rejection with predisconnect kind', async () => {
    const p = track(makeProvider('doc-armed-predisconnect'));
    __test_armPendingRejection('doc-armed-predisconnect', 'predisconnect');
    const promise = syncPromise('doc-armed-predisconnect', p);
    await expect(promise).rejects.toBeInstanceOf(PreSyncDisconnectError);
  });

  test('defaults to timeout kind when kind is omitted', async () => {
    const p = track(makeProvider('doc-armed-default'));
    __test_armPendingRejection('doc-armed-default');
    const promise = syncPromise('doc-armed-default', p);
    await expect(promise).rejects.toBeInstanceOf(SyncTimeoutError);
  });

  test('arm takes priority over warm-provider fast path', async () => {
    const p = track(makeProvider('doc-armed-warm'));
    p.synced = true;
    __test_armPendingRejection('doc-armed-warm', 'timeout');
    const promise = syncPromise('doc-armed-warm', p);
    await expect(promise).rejects.toBeInstanceOf(SyncTimeoutError);
  });

  test('is one-shot: second syncPromise call returns the cached rejected promise', async () => {
    const p = track(makeProvider('doc-armed-once'));
    __test_armPendingRejection('doc-armed-once', 'timeout');

    const first = syncPromise('doc-armed-once', p);
    await expect(first).rejects.toBeInstanceOf(SyncTimeoutError);

    const second = syncPromise('doc-armed-once', p);
    expect(second).toBe(first);

    expect(__test_clearArmedRejection('doc-armed-once')).toBe(false);
  });

  test('arm is consumed on creation, so a fresh syncPromise after invalidate is NOT armed', async () => {
    const p = track(makeProvider('doc-consumed-arm'));
    __test_armPendingRejection('doc-consumed-arm', 'timeout');
    const first = syncPromise('doc-consumed-arm', p);
    await expect(first).rejects.toBeInstanceOf(SyncTimeoutError);

    invalidateSyncPromise('doc-consumed-arm');
    expect(__test_clearArmedRejection('doc-consumed-arm')).toBe(false);

    const fresh = syncPromise('doc-consumed-arm', p);
    expect(__syncPromiseSettled('doc-consumed-arm')).toBe(false);
    fresh.catch(() => {});
  });

  test('__test_clearArmedRejection returns true when an arm was removed, false otherwise', () => {
    __test_armPendingRejection('doc-clear', 'timeout');
    expect(__test_clearArmedRejection('doc-clear')).toBe(true);
    expect(__test_clearArmedRejection('doc-clear')).toBe(false);
    expect(__test_clearArmedRejection('never-armed')).toBe(false);
  });

  test('__resetSyncPromiseCache also clears pending arms', () => {
    __test_armPendingRejection('doc-leak', 'timeout');
    __resetSyncPromiseCache();
    expect(__test_clearArmedRejection('doc-leak')).toBe(false);
  });
});

describe('tab-sleep resilience (__reapTimedOutEntries)', () => {
  test('rejects pending entry when elapsed wall-clock time exceeds timeout', async () => {
    const p = track(makeProvider('sleepy-doc'));
    const promise = syncPromise('sleepy-doc', p);
    const settled = promise.catch((e: unknown) => e);

    const createdAt = Date.now();
    const rejected = __reapTimedOutEntries(createdAt + getSyncTimeoutMs() + 1_000);

    expect(rejected).toBe(1);
    const result = await settled;
    expect(result).toBeInstanceOf(SyncTimeoutError);
    expect(__syncPromiseSettled('sleepy-doc')).toBe(true);
  });

  test('does not reject entries whose elapsed time is within the timeout', () => {
    const p = track(makeProvider('quick-doc'));
    const promise = syncPromise('quick-doc', p);
    promise.catch(() => {});

    const rejected = __reapTimedOutEntries(Date.now() + 1_000);

    expect(rejected).toBe(0);
    expect(__syncPromiseSettled('quick-doc')).toBe(false);
  });

  test('skips already-settled entries (idempotent re-entrance)', async () => {
    const p = track(makeProvider('synced-doc'));
    const promise = syncPromise('synced-doc', p);
    queueMicrotask(() => p.emit('synced', { state: true }));
    await promise;

    const rejected = __reapTimedOutEntries(Date.now() + getSyncTimeoutMs() * 2);

    expect(rejected).toBe(0);
    expect(__syncPromiseSettled('synced-doc')).toBe(true);
  });
});

describe('mountId payload (US-006 / FR5 / AC13 — cross-namespace correlation)', () => {
  test('every ok/sync/* mark carries the mountId from the registry (warm-path resolve)', async () => {
    const collector = getCollector();
    if (!collector) {
      return;
    }
    setMountId('mid-sync-doc', 'specific-sync-mount-id');
    const beforeMarks = collector.marks.toArray().length;
    const p = track(makeProvider('mid-sync-doc'));
    p.synced = true;
    await syncPromise('mid-sync-doc', p);
    const newMarks = collector.marks.toArray().slice(beforeMarks);
    const syncMarks = newMarks.filter((m) => m.name.startsWith('ok/sync/'));
    expect(syncMarks.length).toBeGreaterThan(0);
    for (const m of syncMarks) {
      expect(m.properties?.mountId).toBe('specific-sync-mount-id');
    }
  });

  test('every ok/sync/* mark carries the mountId across cold-path resolve', async () => {
    const collector = getCollector();
    if (!collector) return;
    setMountId('cold-sync-doc', 'cold-sync-mount-id');
    const beforeMarks = collector.marks.toArray().length;
    const p = track(makeProvider('cold-sync-doc'));
    const promise = syncPromise('cold-sync-doc', p);
    queueMicrotask(() => p.emit('synced', { state: true }));
    await promise;
    const newMarks = collector.marks.toArray().slice(beforeMarks);
    const syncMarks = newMarks.filter((m) => m.name.startsWith('ok/sync/'));
    expect(syncMarks.length).toBeGreaterThan(0);
    for (const m of syncMarks) {
      expect(m.properties?.mountId).toBe('cold-sync-mount-id');
    }
  });
});

describe('ok/sync/resolve-elapsed-ms histogram (cap-graduation sweep substrate)', () => {
  beforeEach(() => {
    getCollector()?.reset();
  });

  test('histogram bucket name passes validatePerfMarkName', () => {
    expect(validatePerfMarkName('ok/sync/resolve-elapsed-ms')).toBe(true);
  });

  test('warm-path resolve increments the histogram with elapsedMs=0', async () => {
    setMountId('h-warm', 'h-warm-mid');
    const p = track(makeProvider('h-warm'));
    p.synced = true;
    await syncPromise('h-warm', p);
    const snap = getHistogramSnapshot('ok/sync/resolve-elapsed-ms');
    expect(snap).toBeDefined();
    expect(snap?.count).toBe(1);
  });

  test('warm-path paired mark carries warm:true, durationMs:0, documentPath, mountId', async () => {
    const collector = getCollector();
    if (!collector) return;
    setMountId('h-warm-pair', 'h-warm-pair-mid');
    const p = track(makeProvider('h-warm-pair'));
    p.synced = true;
    await syncPromise('h-warm-pair', p);
    const histMarks = collector.marks
      .toArray()
      .filter(
        (m) =>
          m.name === 'ok/sync/resolve-elapsed-ms' && m.properties?.documentPath === 'h-warm-pair',
      );
    expect(histMarks.length).toBe(1);
    const props = histMarks[0]?.properties;
    expect(props?.warm).toBe(true);
    expect(props?.durationMs).toBe(0);
    expect(props?.mountId).toBe('h-warm-pair-mid');
  });

  test('cold-path resolve increments the histogram with the measured elapsedMs', async () => {
    setMountId('h-cold', 'h-cold-mid');
    const p = track(makeProvider('h-cold'));
    const promise = syncPromise('h-cold', p);
    queueMicrotask(() => p.emit('synced', { state: true }));
    await promise;
    const snap = getHistogramSnapshot('ok/sync/resolve-elapsed-ms');
    expect(snap).toBeDefined();
    expect(snap?.count).toBe(1);
    expect(snap?.max).toBeGreaterThanOrEqual(0);
    expect(snap?.max).toBeLessThan(30_000);
  });

  test('cold-path paired mark carries documentPath + mountId (no warm flag)', async () => {
    const collector = getCollector();
    if (!collector) return;
    setMountId('h-cold-pair', 'h-cold-pair-mid');
    const p = track(makeProvider('h-cold-pair'));
    const promise = syncPromise('h-cold-pair', p);
    queueMicrotask(() => p.emit('synced', { state: true }));
    await promise;
    const histMarks = collector.marks
      .toArray()
      .filter(
        (m) =>
          m.name === 'ok/sync/resolve-elapsed-ms' && m.properties?.documentPath === 'h-cold-pair',
      );
    expect(histMarks.length).toBe(1);
    const props = histMarks[0]?.properties;
    expect(props?.documentPath).toBe('h-cold-pair');
    expect(props?.mountId).toBe('h-cold-pair-mid');
    expect(props?.warm).toBeUndefined();
  });

  test('existing ok/sync/resolve mark is preserved alongside the histogram', async () => {
    const collector = getCollector();
    if (!collector) return;
    setMountId('h-coexist', 'h-coexist-mid');
    const p = track(makeProvider('h-coexist'));
    const promise = syncPromise('h-coexist', p);
    queueMicrotask(() => p.emit('synced', { state: true }));
    await promise;
    const resolveMarks = collector.marks
      .toArray()
      .filter((m) => m.name === 'ok/sync/resolve' && m.properties?.documentPath === 'h-coexist');
    expect(resolveMarks.length).toBe(1);
  });
});

describe('cold-mount span finalization on reject paths', () => {
  beforeEach(() => {
    __resetColdMountSpans();
  });

  afterEach(() => {
    __resetColdMountSpans();
  });

  test('onClose pre-sync-disconnect path finalizes the cold-mount span', async () => {
    setMountId('reject-close', 'reject-close-mid');
    emitColdMountChild('reject-close-mid', 'ok.provider-pool.open', {}, Date.now(), Date.now() + 1);
    expect(__coldMountSpanCount()).toBe(1);

    const p = track(makeProvider('reject-close'));
    const promise = syncPromise('reject-close', p);
    queueMicrotask(() => {
      p.emit('close', { event: { code: 1006, reason: 'test', wasClean: false } });
    });
    await expect(promise).rejects.toBeInstanceOf(PreSyncDisconnectError);
    expect(__coldMountSpanCount()).toBe(0);
  });

  test('a close recorded before the wait marks the rejection with its close', async () => {
    setMountId('reject-early-close', 'reject-early-close-mid');
    const provider = track(makeProvider('reject-early-close'));
    trackSyncFailure('reject-early-close', provider);
    provider.emit('close', { event: { code: 4403, reason: 'Forbidden' } });
    const before = getCollector()?.marks.toArray().length ?? 0;
    await expect(syncPromise('reject-early-close', provider)).rejects.toBeInstanceOf(
      SyncAccessError,
    );
    const rejects = (getCollector()?.marks.toArray() ?? [])
      .slice(before)
      .filter((m) => m.name === 'ok/sync/reject');
    expect(rejects.map((m) => m.properties)).toEqual([
      expect.objectContaining({
        documentPath: 'reject-early-close',
        mountId: 'reject-early-close-mid',
        reason: 'pre-sync-disconnect',
        closeCode: 4403,
        closeReason: 'Forbidden',
      }),
    ]);
  });

  test.each([
    ['a close', (p: HocuspocusProvider) => p.emit('close', { event: { code: 1000, reason: 'x' } })],
    [
      'an access refusal',
      (p: HocuspocusProvider) => p.emit('authenticationFailed', { reason: 'Access refused' }),
    ],
  ])('%s recorded before the wait finalizes the cold-mount span', async (_, fail) => {
    setMountId('reject-early', 'reject-early-mid');
    emitColdMountChild('reject-early-mid', 'ok.provider-pool.open', {}, Date.now(), Date.now() + 1);
    expect(__coldMountSpanCount()).toBe(1);
    const provider = track(makeProvider('reject-early'));
    trackSyncFailure('reject-early', provider);
    fail(provider);
    await expect(syncPromise('reject-early', provider)).rejects.toThrow();
    expect(__coldMountSpanCount()).toBe(0);
  });

  test('setTimeout-fired timeout path finalizes the cold-mount span', async () => {
    setMountId('reject-timeout', 'reject-timeout-mid');
    emitColdMountChild(
      'reject-timeout-mid',
      'ok.provider-pool.open',
      {},
      Date.now(),
      Date.now() + 1,
    );
    expect(__coldMountSpanCount()).toBe(1);

    const p = track(makeProvider('reject-timeout'));
    const origSetTimeout = globalThis.setTimeout;
    let capturedTimer: (() => void) | null = null;
    // @ts-expect-error — intentional test override for the 30s timer
    globalThis.setTimeout = ((fn: () => void, ms: number) => {
      if (ms === getSyncTimeoutMs()) {
        capturedTimer = fn;
        return { __dummy: true } as unknown as ReturnType<typeof origSetTimeout>;
      }
      return origSetTimeout(fn, ms);
    }) as typeof globalThis.setTimeout;

    try {
      const promise = syncPromise('reject-timeout', p);
      capturedTimer?.();
      await expect(promise).rejects.toBeInstanceOf(SyncTimeoutError);
      expect(__coldMountSpanCount()).toBe(0);
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });

  test('__reapTimedOutEntries visibility-restore path finalizes the cold-mount span', async () => {
    setMountId('reject-reap', 'reject-reap-mid');
    emitColdMountChild('reject-reap-mid', 'ok.provider-pool.open', {}, Date.now(), Date.now() + 1);
    expect(__coldMountSpanCount()).toBe(1);

    const p = track(makeProvider('reject-reap'));
    const promise = syncPromise('reject-reap', p);
    const settled = promise.catch((e: unknown) => e);
    __reapTimedOutEntries(Date.now() + getSyncTimeoutMs() + 1_000);
    const result = await settled;
    expect(result).toBeInstanceOf(SyncTimeoutError);
    expect(__coldMountSpanCount()).toBe(0);
  });

  test('rejectSyncPromise (BridgeSetupError surface) finalizes the cold-mount span', async () => {
    setMountId('reject-explicit', 'reject-explicit-mid');
    emitColdMountChild(
      'reject-explicit-mid',
      'ok.provider-pool.open',
      {},
      Date.now(),
      Date.now() + 1,
    );
    expect(__coldMountSpanCount()).toBe(1);

    const p = track(makeProvider('reject-explicit'));
    const promise = syncPromise('reject-explicit', p);
    const settled = promise.catch((e: unknown) => e);
    rejectSyncPromise('reject-explicit', new BridgeSetupError('reject-explicit', 'test cause'));
    const result = await settled;
    expect(result).toBeInstanceOf(BridgeSetupError);
    expect(__coldMountSpanCount()).toBe(0);
  });
});

describe('a text file whose bytes are not text', () => {
  test.each(['before', 'after'] as const)(
    'a not-text refusal %s sync registration rejects as not text',
    async (timing) => {
      const provider = track(makeProvider('blob.txt'));
      trackSyncFailure('blob.txt', provider);
      if (timing === 'before')
        provider.emit('authenticationFailed', {
          reason: COLLABORATION_REJECTION.documentNotText,
        });
      const promise = syncPromise('blob.txt', provider);
      if (timing === 'after')
        provider.emit('authenticationFailed', {
          reason: COLLABORATION_REJECTION.documentNotText,
        });
      await expect(promise).rejects.toMatchObject({
        name: 'SyncNotTextError',
        documentPath: 'blob.txt',
      });
    },
  );
});

describe('a text document the member cannot edit', () => {
  test('an edit-access refusal before sync rejects as an edit-access refusal for the document', async () => {
    const provider = track(makeProvider('src/a.ts'));
    trackSyncFailure('src/a.ts', provider);
    const promise = syncPromise('src/a.ts', provider);
    provider.emit('authenticationFailed', {
      reason: COLLABORATION_REJECTION.editAccessRequired,
    });
    await expect(promise).rejects.toMatchObject({
      name: 'SyncEditAccessError',
      documentPath: 'src/a.ts',
    });
  });
});

describe('a document in a read-only workspace', () => {
  test.each([
    `${COLLABORATION_REJECTION.editAccessRequired}:workspace_read_only`,
    `${COLLABORATION_REJECTION.editAccessRequired}:insufficient_role,workspace_read_only`,
  ])(
    'an edit-access refusal that lists its reasons (%s) rejects as an edit-access refusal for the document',
    async (reason) => {
      const provider = track(makeProvider('locked.md'));
      trackSyncFailure('locked.md', provider);
      const promise = syncPromise('locked.md', provider);
      provider.emit('authenticationFailed', { reason });
      await expect(promise).rejects.toBeInstanceOf(SyncAccessError);
      await expect(promise).rejects.toMatchObject({
        name: 'SyncEditAccessError',
        documentPath: 'locked.md',
      });
    },
  );
});

describe('a page only on disk after the brain failed to open', () => {
  test('a failed-open refusal before sync rejects as a brain that could not finish opening, not as an access refusal', async () => {
    const provider = track(makeProvider('later'));
    trackSyncFailure('later', provider);
    const promise = syncPromise('later', provider);
    provider.emit('authenticationFailed', {
      reason: COLLABORATION_REJECTION.projectOpenFailed,
    });
    await expect(promise).rejects.toMatchObject({
      name: 'SyncProjectOpenFailedError',
      documentPath: 'later',
    });
  });
});

describe('capacity refusals before sync', () => {
  test.each(['before', 'after'] as const)(
    'a page size refusal %s sync registration requires shrinking the page',
    async (timing) => {
      const provider = track(makeProvider('large-page'));
      trackSyncFailure('large-page', provider);
      if (timing === 'before')
        provider.emit('authenticationFailed', {
          reason: COLLABORATION_REJECTION.documentOpenTooLarge,
        });
      const promise = syncPromise('large-page', provider);
      if (timing === 'after')
        provider.emit('authenticationFailed', {
          reason: COLLABORATION_REJECTION.documentOpenTooLarge,
        });
      await expect(promise).rejects.toMatchObject({
        name: 'SyncPageSizeError',
        documentPath: 'large-page',
      });
    },
  );

  test.each(['before', 'after'] as const)(
    'a failed page open %s sync registration reports that the server could not open the page',
    async (timing) => {
      const provider = track(makeProvider('unopenable-page'));
      trackSyncFailure('unopenable-page', provider);
      if (timing === 'before')
        provider.emit('authenticationFailed', {
          reason: COLLABORATION_REJECTION.documentOpenFailed,
        });
      const promise = syncPromise('unopenable-page', provider);
      if (timing === 'after')
        provider.emit('authenticationFailed', {
          reason: COLLABORATION_REJECTION.documentOpenFailed,
        });
      await expect(promise).rejects.toMatchObject({
        name: 'SyncPageOpenError',
        documentPath: 'unopenable-page',
      });
    },
  );

  test.each(['before', 'after'] as const)(
    'resident-limit %s sync registration remains a capacity error',
    async (timing) => {
      const provider = track(makeProvider('busy-project'));
      trackSyncFailure('busy-project', provider);
      if (timing === 'before') {
        provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.residentLimit });
      }
      const promise = syncPromise('busy-project', provider);
      if (timing === 'after') {
        provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.residentLimit });
      }
      await expect(promise).rejects.toMatchObject({
        name: 'SyncCapacityError',
        documentPath: 'busy-project',
      });
      await expect(promise).rejects.not.toBeInstanceOf(SyncAccessError);
      provider.emit('authenticated', { scope: 'read-write' });
      provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.residentLimit });
      expect(syncPromise('busy-project', provider)).toBe(promise);
      provider.emit('authenticated', { scope: 'read-write' });
      provider.synced = true;
      const recovered = syncPromise('busy-project', provider);
      expect(recovered).not.toBe(promise);
      await expect(recovered).resolves.toBeUndefined();
    },
  );

  test.each(['before', 'after'] as const)(
    'a page refused for capacity %s sync registration tells its watcher once a retry opens it',
    async (timing) => {
      const provider = track(makeProvider('busy-project'));
      trackSyncFailure('busy-project', provider);
      if (timing === 'before')
        provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.residentLimit });
      const promise = syncPromise('busy-project', provider);
      if (timing === 'after')
        provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.residentLimit });
      const refusal = await capacityRefusalOf(promise);
      const cleared = vi.fn();
      whenRefusalClears(refusal, cleared);

      provider.emit('authenticated', { scope: 'read-write' });
      provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.residentLimit });
      expect(cleared).not.toHaveBeenCalled();

      provider.emit('authenticated', { scope: 'read-write' });
      expect(cleared).not.toHaveBeenCalled();
      provider.synced = true;
      expect(cleared).toHaveBeenCalledExactlyOnceWith(true);
      expect(syncPromise('busy-project', provider)).not.toBe(promise);
    },
  );

  test('a page refused for capacity keeps waiting through a temporary refusal and a resent token until it syncs', async () => {
    const provider = track(makeProvider('busy-project'));
    trackSyncFailure('busy-project', provider);
    const promise = syncPromise('busy-project', provider);
    provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.residentLimit });
    const refusal = await capacityRefusalOf(promise);
    const cleared = vi.fn();
    whenRefusalClears(refusal, cleared);

    provider.emit('authenticated', { scope: 'read-write' });
    provider.emit('authenticationFailed', {
      reason: COLLABORATION_REJECTION.temporarilyUnavailable,
    });
    provider.emit('authenticated', { scope: 'read-write' });
    provider.emit('authenticated', { scope: 'read-write' });
    expect(cleared).not.toHaveBeenCalled();
    expect(syncPromise('busy-project', provider)).toBe(promise);

    provider.synced = true;
    expect(cleared).toHaveBeenCalledExactlyOnceWith(true);
  });

  test('a refusal the session does not retry replaces a capacity wait with its own error', async () => {
    const provider = track(makeProvider('busy-project'));
    trackSyncFailure('busy-project', provider);
    const promise = syncPromise('busy-project', provider);
    provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.residentLimit });
    const refusal = await capacityRefusalOf(promise);
    const cleared = vi.fn();
    whenRefusalClears(refusal, cleared);

    provider.emit('authenticated', { scope: 'read-write' });
    provider.emit('authenticationFailed', {
      reason: COLLABORATION_REJECTION.projectOpenFailed,
    });

    expect(cleared).toHaveBeenCalledExactlyOnceWith(false);
    await expect(syncPromise('busy-project', provider)).rejects.toBeInstanceOf(
      SyncBrainOpenFailedError,
    );
  });

  test('a watcher that arrives after a retry opened the page hears at once', async () => {
    const provider = track(makeProvider('busy-project'));
    trackSyncFailure('busy-project', provider);
    const promise = syncPromise('busy-project', provider);
    provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.residentLimit });
    const refusal = await capacityRefusalOf(promise);
    provider.emit('authenticated', { scope: 'read-write' });
    provider.synced = true;

    const cleared = vi.fn();
    whenRefusalClears(refusal, cleared);
    expect(cleared).toHaveBeenCalledExactlyOnceWith(true);
  });

  test('a watcher that stopped watching hears nothing when a retry opens the page', async () => {
    const provider = track(makeProvider('busy-project'));
    trackSyncFailure('busy-project', provider);
    const promise = syncPromise('busy-project', provider);
    provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.residentLimit });
    const refusal = await capacityRefusalOf(promise);
    const cleared = vi.fn();
    const stop = whenRefusalClears(refusal, cleared);
    stop();
    provider.emit('authenticated', { scope: 'read-write' });
    provider.synced = true;
    expect(cleared).not.toHaveBeenCalled();
  });

  test('trying a page refused for capacity now retries at once on the same connection', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    const session = new CollaborationSession(
      'ws://localhost:1/collab',
      new CollaborationLifecycle(),
      { websocket: { WebSocketPolyfill: WebSocket } },
    );
    onTestFinished(() => session.dispose());
    vi.spyOn(session.websocket, 'connect').mockResolvedValue();
    const provider = session.createProvider({ name: 'busy-project' });
    onTestFinished(() => provider.destroy());
    await Promise.resolve();
    trackSyncFailure('busy-project', provider);
    const promise = syncPromise('busy-project', provider);
    provider.permissionDeniedHandler(COLLABORATION_REJECTION.residentLimit);
    const refusal = await capacityRefusalOf(promise);
    const refusedAddress = provider.effectiveName;

    expect(retryRefusedOpenNow(refusal)).toBe(true);

    const retriedAddress = provider.effectiveName;
    expect(retriedAddress).not.toBe(refusedAddress);
    expect(provider.isAttached).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(provider.effectiveName).toBe(retriedAddress);
  });

  test('watching a refused page again reports the retry its session queued while nobody watched', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    const session = new CollaborationSession(
      'ws://localhost:1/collab',
      new CollaborationLifecycle(),
      { websocket: { WebSocketPolyfill: WebSocket } },
    );
    onTestFinished(() => session.dispose());
    vi.spyOn(session.websocket, 'connect').mockResolvedValue();
    const provider = session.createProvider({ name: 'busy-project' });
    onTestFinished(() => provider.destroy());
    await Promise.resolve();
    trackSyncFailure('busy-project', provider);
    const promise = syncPromise('busy-project', provider);
    provider.permissionDeniedHandler(COLLABORATION_REJECTION.residentLimit);
    const refusal = await capacityRefusalOf(promise);
    const stopShown = watchRefusedOpenAttempts(refusal, () => {});
    expect(retryRefusedOpenNow(refusal)).toBe(true);
    stopShown();
    provider.permissionDeniedHandler(COLLABORATION_REJECTION.residentLimit);

    const revealed = vi.fn();
    const stop = watchRefusedOpenAttempts(refusal, revealed);

    expect(revealed).toHaveBeenLastCalledWith(false);
    expect(retryRefusedOpenNow(refusal)).toBe(true);
    stop();
  });

  test('a capacity retry the session starts on its own reports an attempt under way', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    const session = new CollaborationSession(
      'ws://localhost:1/collab',
      new CollaborationLifecycle(),
      { websocket: { WebSocketPolyfill: WebSocket } },
    );
    onTestFinished(() => session.dispose());
    vi.spyOn(session.websocket, 'connect').mockResolvedValue();
    const provider = session.createProvider({ name: 'busy-project' });
    onTestFinished(() => provider.destroy());
    await Promise.resolve();
    trackSyncFailure('busy-project', provider);
    const promise = syncPromise('busy-project', provider);
    provider.permissionDeniedHandler(COLLABORATION_REJECTION.residentLimit);
    const refusal = await capacityRefusalOf(promise);
    const refusedAddress = provider.effectiveName;
    const attempting = vi.fn();
    const stop = watchRefusedOpenAttempts(refusal, attempting);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(provider.effectiveName).not.toBe(refusedAddress);
    expect(attempting).toHaveBeenLastCalledWith(true);
    expect(retryRefusedOpenNow(refusal)).toBe(false);
    stop();
  });

  test('a capacity refusal does not become a timeout while the page waits for room', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const provider = track(makeProvider('busy-project'));
      trackSyncFailure('busy-project', provider);
      const promise = syncPromise('busy-project', provider);
      const outcome = settledOutcome(promise);
      provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.residentLimit });
      await vi.advanceTimersByTimeAsync(getSyncTimeoutMs() * 3);
      provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.residentLimit });
      expect(outcome.error).toBeInstanceOf(SyncCapacityError);
      expect(syncPromise('busy-project', provider)).toBe(promise);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('terminal access failures before sync', () => {
  test.each(['Unauthorized', 'principal_mismatch'])(
    'authentication failure %s rejects without a connectivity error',
    async (reason) => {
      const provider = track(makeProvider('access-refused'));
      const promise = syncPromise('access-refused', provider);
      provider.emit('authenticationFailed', { reason });
      await expect(promise).rejects.toThrow('Access refused');
    },
  );

  test('deleted documents remain terminal', async () => {
    const provider = track(makeProvider('deleted'));
    const promise = syncPromise('deleted', provider);
    provider.emit('authenticationFailed', { reason: 'doc-deleted' });
    await expect(promise).rejects.toThrow('Document not found');
  });

  test('an outdated client is told to update, not to check its sign-in', async () => {
    const provider = track(makeProvider('roadmap'));
    const promise = syncPromise('roadmap', provider);
    provider.emit('authenticationFailed', { reason: 'client-outdated' });
    await expect(promise).rejects.toBeInstanceOf(ClientOutdatedError);
  });

  test.each([1008, 4401, 4403])('policy close %i is not a connectivity failure', async (code) => {
    const provider = track(makeProvider('access-refused'));
    const promise = syncPromise('access-refused', provider);
    provider.emit('close', { event: { code, reason: 'Unauthorized', wasClean: true } });
    await expect(promise).rejects.toThrow('Access refused');
  });
});

test.each([
  'server-instance-mismatch:new-instance',
  'doc-lineage-mismatch:new-epoch',
  'rename-redirect:new-name',
])(
  'recovery redirect %s followed by a policy close stays available for pool recovery',
  async (reason) => {
    const provider = track(makeProvider('recovering'));
    const promise = syncPromise('recovering', provider);
    void promise.catch(() => {});
    provider.emit('authenticationFailed', { reason });
    provider.emit('close', { event: { code: 1008, reason, wasClean: true } });
    expect(__syncPromiseSettled('recovering')).toBe(false);
    provider.emit('synced', { state: true });
    await expect(promise).resolves.toBeUndefined();
  },
);
