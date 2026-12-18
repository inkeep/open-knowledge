import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { Compartment } from '@codemirror/state';
import {
  COLLABORATION_REJECTION,
  LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT,
  PROTOCOL_VERSION,
} from '@inkeep/openknowledge-core';
import { CLOUD_REQUEST_MAX_BYTES } from '@inkeep/openknowledge-core/cloud-constants';
import { documentSavesRefusedNotice } from '@inkeep/openknowledge-core/document-save-notices';
import { parseHocuspocusAuthToken } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { buildAuthToken } from '../lib/auth-token';
import {
  bindBrowserBrainPrincipal,
  getBrowserBrainAccess,
  isCloudHost,
  setBrowserBrainId,
} from '../lib/brain-capabilities';
import { BRAIN_OPEN, setBrainOpenState } from '../lib/brain-open-store';
import {
  brainPrincipalFor,
  brainPrincipalInReadOnlyWorkspace,
} from '../lib/brain-role-principal.test-helper';
import { isDocRefusedForStorage, resetBrainStorageStoreForTests } from '../lib/brain-storage-store';
import { __resetCardinalityWarnings, getCollector } from '../lib/perf/collector';
import { type ClientPersistenceProvider, UNKNOWN_BRANCH_SENTINEL } from './client-persistence';
import { canEditDocument } from './document-access';
import { SyncCapacityError } from './document-refusals';
import { dismissDocumentSaveNotice, showDocumentSaveNotice } from './document-save-notices';
import { ProviderPool } from './provider-pool.test-helper';
import {
  installWebStorageInNode,
  localBrainScope,
  TEST_LOCAL_BRAIN_ID,
} from './stored-names.test-helper';
import {
  __resetSyncPromiseCache,
  __syncPromiseCacheSize,
  BridgeSetupError,
  PreSyncDisconnectError,
  syncPromise,
  syncPromiseForSuspense,
} from './sync-promise';

vi.mock('./document-save-notices', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./document-save-notices')>()),
  showDocumentSaveNotice: vi.fn(),
  dismissDocumentSaveNotice: vi.fn(),
}));

function uniquePath(prefix = 'pp-us003'): string {
  return `${prefix}-${randomUUID()}`;
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await wait(10);
  }
  return predicate();
}

async function awaitAttachedPersistence(entry: {
  persistence: ClientPersistenceProvider | null;
}): Promise<ClientPersistenceProvider> {
  await waitFor(() => entry.persistence !== null, 2_000);
  const persistence = entry.persistence;
  if (persistence === null) throw new Error('expected persistence to attach');
  return persistence;
}

const DUMMY_WS = 'ws://localhost:1/collab';

const TEST_SERVER_INSTANCE_ID = 'test-server-instance';

const BRAIN_A_ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
const BRAIN_B_ID = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';

function copyName(branch: string, serverInstanceId: string, documentPath: string): string {
  return `ok@local/${TEST_LOCAL_BRAIN_ID}:ydoc-v1:${[branch, serverInstanceId, documentPath].map(encodeURIComponent).join(':')}`;
}

function lineageEpochsName(brainId = TEST_LOCAL_BRAIN_ID): string {
  return `ok@local/${brainId}:doc-lineage-epochs-v1`;
}

function storedValues(): {
  get: (name: string) => string | undefined;
  set: (name: string, value: string) => void;
  has: (name: string) => boolean;
} {
  installWebStorageInNode();
  return {
    get: (name) => globalThis.localStorage.getItem(name) ?? undefined,
    set: (name, value) => globalThis.localStorage.setItem(name, value),
    has: (name) => globalThis.localStorage.getItem(name) !== null,
  };
}

let pool: ProviderPool;

afterEach(() => {
  pool?.dispose();
});

describe('ProviderPool basics', () => {
  test('starts empty with no active document', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    expect(pool.entries.size).toBe(0);
    expect(pool.getActive()).toBeNull();
    expect(pool.getActivePath()).toBeNull();
  });

  test('open() creates an entry and returns it', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc1');
    expect(entry).not.toBeNull();
    expect(entry?.documentPath).toBe('doc1');
    expect(entry?.provider).toBeDefined();
    expect(pool.has('doc1')).toBe(true);
    expect(pool.entries.size).toBe(1);
  });

  test('open() reuses existing entry for same documentPath', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry1 = pool.open('doc1');
    const entry2 = pool.open('doc1');
    expect(entry1?.provider).toBe(entry2?.provider);
    expect(pool.entries.size).toBe(1);
  });

  test('setActive() sets the active document', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.open('doc1');
    pool.setActive('doc1');
    expect(pool.getActivePath()).toBe('doc1');
    expect(pool.getActive()?.documentPath).toBe('doc1');
  });

  test('setActive() throws for unopened document', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    expect(() => pool.setActive('nonexistent')).toThrow('is not open');
  });

  test('closing a page dismisses its refused-save notice', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.open('doc1');
    vi.mocked(dismissDocumentSaveNotice).mockClear();

    pool.close('doc1');

    expect(dismissDocumentSaveNotice).toHaveBeenCalledWith('doc1');
  });

  test('close() removes entry and clears active if it was active', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.open('doc1');
    pool.setActive('doc1');
    pool.close('doc1');
    expect(pool.has('doc1')).toBe(false);
    expect(pool.getActivePath()).toBeNull();
  });

  test('close() is no-op for unknown document', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.close('nonexistent');
    expect(pool.entries.size).toBe(0);
  });

  test('open() mints a fresh poolEventId on cold construct + emits hit:false', () => {
    getCollector()?.reset();
    __resetCardinalityWarnings();
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open(uniquePath());
    expect(entry).not.toBeNull();
    expect(typeof entry?.poolEventId).toBe('string');
    expect(entry?.poolEventId.length).toBeGreaterThan(0);
    const c = getCollector();
    const counter = c?.counters['ok/pool/open'];
    expect(counter?.byProp.hit?.false).toBe(1);
    expect(counter?.byProp.hit?.true).toBeUndefined();
    const openMark = c?.marks
      .toArray()
      .find((m) => m.name === 'ok/pool/open' && m.properties?.documentPath === entry?.documentPath);
    expect(openMark?.properties?.hit).toBe(false);
    expect(openMark?.properties?.poolEventId).toBe(entry?.poolEventId);
  });

  test('open() warm-back emits hit:true with previous lastAccessedAt and stable poolEventId', async () => {
    getCollector()?.reset();
    pool = new ProviderPool(3, DUMMY_WS);
    const documentPath = uniquePath();
    const fresh = pool.open(documentPath);
    expect(fresh).not.toBeNull();
    const previousAccessedAt = fresh?.lastAccessedAt ?? 0;
    const stableId = fresh?.poolEventId ?? '';
    await wait(2);
    const second = pool.open(documentPath);
    expect(second).toBe(fresh);
    expect(second?.poolEventId).toBe(stableId);
    expect((second?.lastAccessedAt ?? 0) >= previousAccessedAt).toBe(true);
    const c = getCollector();
    const counter = c?.counters['ok/pool/open'];
    expect(counter?.byProp.hit?.false).toBe(1);
    expect(counter?.byProp.hit?.true).toBe(1);
    const hitMark = c?.marks
      .toArray()
      .find(
        (m) =>
          m.name === 'ok/pool/open' &&
          m.properties?.documentPath === documentPath &&
          m.properties?.hit === true,
      );
    expect(hitMark?.properties?.lastAccessedAt).toBe(previousAccessedAt);
    expect(hitMark?.properties?.poolEventId).toBe(stableId);
  });

  test('open() returns null and emits no marks for system docs', () => {
    getCollector()?.reset();
    pool = new ProviderPool(3, DUMMY_WS);
    const result = pool.open('__system__');
    expect(result).toBeNull();
    const c = getCollector();
    const openMarks = c?.marks.toArray().filter((m) => m.name === 'ok/pool/open') ?? [];
    expect(openMarks.length).toBe(0);
    expect(c?.counters['ok/pool/open']).toBeUndefined();
  });

  test('peek() returns the entry without affecting LRU or emitting marks', () => {
    getCollector()?.reset();
    pool = new ProviderPool(3, DUMMY_WS);
    const a = uniquePath();
    const b = uniquePath();
    pool.open(a);
    pool.open(b);
    const c = getCollector();
    const beforeMarks = c?.marks.length ?? 0;
    const peeked = pool.peek(a);
    expect(peeked).not.toBeNull();
    expect(peeked?.documentPath).toBe(a);
    expect(c?.marks.length).toBe(beforeMarks);
    pool.open(uniquePath());
    pool.open(uniquePath());
    expect(pool.has(a)).toBe(false);
    expect(pool.has(b)).toBe(true);
  });

  test('prewarm() inherits open()-path poolEventId mint', () => {
    getCollector()?.reset();
    pool = new ProviderPool(3, DUMMY_WS);
    const documentPath = uniquePath();
    const entry = pool.prewarm(documentPath);
    expect(entry).not.toBeNull();
    expect(typeof entry?.poolEventId).toBe('string');
    expect(entry?.poolEventId.length).toBeGreaterThan(0);
    const c = getCollector();
    const counter = c?.counters['ok/pool/open'];
    expect(counter?.byProp.hit?.false).toBe(1);
  });

  test('has() returns false for unknown documents', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    expect(pool.has('nope')).toBe(false);
  });
});

describe('ProviderPool LRU eviction', () => {
  test('evicts LRU entry when at capacity', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.open('doc1');
    pool.open('doc2');
    pool.open('doc3');
    pool.open('doc4');
    expect(pool.has('doc1')).toBe(false);
    expect(pool.has('doc2')).toBe(true);
    expect(pool.has('doc3')).toBe(true);
    expect(pool.has('doc4')).toBe(true);
    expect(pool.entries.size).toBe(3);
  });

  test('never evicts the active document', () => {
    pool = new ProviderPool(2, DUMMY_WS);
    pool.open('doc1');
    pool.setActive('doc1');
    pool.open('doc2');
    pool.open('doc3');
    expect(pool.has('doc1')).toBe(true);
    expect(pool.has('doc2')).toBe(false);
    expect(pool.has('doc3')).toBe(true);
  });

  test('never evicts a visible non-focused document', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.open('focused');
    pool.open('visible');
    pool.open('hidden');
    pool.setActive('focused');
    pool.setVisiblePaths(new Set(['focused', 'visible']));

    pool.open('new-doc');

    expect(pool.has('focused')).toBe(true);
    expect(pool.has('visible')).toBe(true);
    expect(pool.has('hidden')).toBe(false);
    expect(pool.has('new-doc')).toBe(true);
  });

  test('grows beyond the normal capacity for visible documents and trims after pane removal', () => {
    pool = new ProviderPool(2, DUMMY_WS);
    pool.setVisiblePaths(new Set(['a', 'b', 'c', 'd']));
    pool.open('a');
    pool.open('b');
    pool.open('c');
    pool.open('d');
    pool.setActive('a');

    expect(pool.entries.size).toBe(4);

    pool.setVisiblePaths(new Set(['a']));

    expect(pool.entries.size).toBe(2);
    expect(pool.has('a')).toBe(true);
  });

  test('ignores system documents in the visible protection set', () => {
    pool = new ProviderPool(2, DUMMY_WS);
    pool.open('a');
    pool.open('b');
    pool.setActive('a');
    pool.setVisiblePaths(new Set(['a', '__system__']));

    pool.open('c');

    expect(pool.has('a')).toBe(true);
    expect(pool.has('b')).toBe(false);
    expect(pool.has('c')).toBe(true);
  });

  test('LRU order updates when document is re-opened', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.open('doc1');
    pool.open('doc2');
    pool.open('doc3');
    pool.open('doc1');
    pool.open('doc4');
    expect(pool.has('doc1')).toBe(true);
    expect(pool.has('doc2')).toBe(false);
    expect(pool.has('doc3')).toBe(true);
    expect(pool.has('doc4')).toBe(true);
  });

  test('LRU order updates when document is set active', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.open('doc1');
    pool.open('doc2');
    pool.open('doc3');
    pool.setActive('doc1');
    pool.open('doc4');
    expect(pool.has('doc1')).toBe(true);
    expect(pool.has('doc2')).toBe(false);
  });

  test('eviction with capacity 1 and active doc', () => {
    pool = new ProviderPool(1, DUMMY_WS);
    pool.open('doc1');
    pool.setActive('doc1');
    pool.open('doc2');
    expect(pool.has('doc1')).toBe(true);
    expect(pool.has('doc2')).toBe(true);
  });
});

describe('ProviderPool onChange', () => {
  test('fires onChange callback on open', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    let callCount = 0;
    pool.setOnChange(() => callCount++);
    pool.open('doc1');
    expect(callCount).toBeGreaterThan(0);
  });

  test('fires onChange on setActive', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.open('doc1');
    let callCount = 0;
    pool.setOnChange(() => callCount++);
    pool.setActive('doc1');
    expect(callCount).toBe(1);
  });

  test('fires onChange on close', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.open('doc1');
    let callCount = 0;
    pool.setOnChange(() => callCount++);
    pool.close('doc1');
    expect(callCount).toBeGreaterThan(0);
  });
});

describe('ProviderPool unsynced-work signal', () => {
  test('hasAnyUnsyncedWork reflects an active provider unsyncedChanges count', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc1');
    if (entry === null) throw new Error('expected entry');
    expect(pool.hasAnyUnsyncedWork()).toBe(false);
    entry.provider.unsyncedChanges = 1;
    expect(pool.hasAnyUnsyncedWork()).toBe(true);
    entry.provider.unsyncedChanges = 0;
    expect(pool.hasAnyUnsyncedWork()).toBe(false);
  });

  test('addUnsyncedWorkListener fires on the provider unsyncedChanges event; unsubscribe stops it', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc1');
    if (entry === null) throw new Error('expected entry');
    let calls = 0;
    const stop = pool.addUnsyncedWorkListener(() => {
      calls++;
    });
    entry.provider.emit('unsyncedChanges', { number: 1 });
    expect(calls).toBe(1);
    stop();
    entry.provider.emit('unsyncedChanges', { number: 2 });
    expect(calls).toBe(1);
  });
});

describe('ProviderPool onEvict subscription', () => {
  test('fires evict listener on close', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.open('doc1');
    const evicted: string[] = [];
    pool.onEvict((name) => evicted.push(name));
    pool.close('doc1');
    expect(evicted).toEqual(['doc1']);
  });

  test('fires evict listener on LRU eviction', () => {
    pool = new ProviderPool(2, DUMMY_WS);
    pool.open('doc1');
    pool.open('doc2');
    pool.setActive('doc2');
    const evicted: string[] = [];
    pool.onEvict((name) => evicted.push(name));
    pool.open('doc3');
    expect(evicted).toEqual(['doc1']);
  });

  test('fires evict listener on dispose for every entry', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.open('doc1');
    pool.open('doc2');
    pool.open('doc3');
    const evicted: string[] = [];
    pool.onEvict((name) => evicted.push(name));
    pool.dispose();
    expect(new Set(evicted)).toEqual(new Set(['doc1', 'doc2', 'doc3']));
  });

  test('multiple subscribers all fire', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.open('doc1');
    let count1 = 0;
    let count2 = 0;
    pool.onEvict(() => count1++);
    pool.onEvict(() => count2++);
    pool.close('doc1');
    expect(count1).toBe(1);
    expect(count2).toBe(1);
  });

  test('unsubscribe stops the listener', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.open('doc1');
    pool.open('doc2');
    let count = 0;
    const unsubscribe = pool.onEvict(() => count++);
    pool.close('doc1');
    expect(count).toBe(1);
    unsubscribe();
    pool.close('doc2');
    expect(count).toBe(1);
  });

  test('a throwing listener does not prevent others from firing', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.open('doc1');
    let secondFired = false;
    pool.onEvict(() => {
      throw new Error('synthetic listener failure');
    });
    pool.onEvict(() => {
      secondFired = true;
    });
    const originalWarn = console.warn;
    console.warn = vi.fn(() => {});
    try {
      pool.close('doc1');
    } finally {
      console.warn = originalWarn;
    }
    expect(secondFired).toBe(true);
  });
});

describe('ProviderPool disconnect recycling', () => {
  test('does not recycle a provider that disconnects before first sync', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    pool.setActive('doc1');

    const originalProvider = entry.provider;
    originalProvider.emit('disconnect', {
      event: { code: 1006, reason: 'startup offline', wasClean: false },
    });

    expect(pool.getActive()?.provider).toBe(originalProvider);
  });

  test('recycles a contentless active provider after disconnect when no unsynced changes remain', async () => {
    pool = new ProviderPool(3, DUMMY_WS, { recycleDebounceMs: 50 });
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    pool.setActive('doc1');

    const originalProvider = entry.provider;
    originalProvider.emit('synced', { state: true });
    originalProvider.emit('disconnect', {
      event: { code: 1006, reason: 'server restart', wasClean: false },
    });

    expect(entry.pendingRecycleTimer).not.toBeNull();

    await vi.waitFor(
      () => {
        const active = pool.getActive();
        expect(active).not.toBeNull();
        expect(active?.provider).not.toBe(originalProvider);
      },
      { timeout: 2_000 },
    );

    const recycled = pool.getActive();
    expect(recycled).not.toBeNull();
    expect(recycled?.provider).not.toBe(originalProvider);
    expect(recycled?.documentPath).toBe('doc1');
  });

  test('preserves synced local content across disconnect debounce after tab switch', async () => {
    pool = new ProviderPool(3, DUMMY_WS, { recycleDebounceMs: 50 });
    const foo = pool.open('foo');
    const bar = pool.open('bar');
    if (!foo || !bar) throw new Error('expected entries');
    pool.setActive('foo');

    const originalProvider = foo.provider;
    const source = originalProvider.document.getText('source');
    source.insert(0, '# Foo\n\nLarge synced body\n');
    originalProvider.emit('synced', { state: true });
    originalProvider.unsyncedChanges = 0;

    originalProvider.emit('disconnect', {
      event: { code: 1006, reason: 'server restart', wasClean: false },
    });
    pool.setActive('bar');

    expect(foo.pendingRecycleTimer).toBeNull();

    await wait(100);

    expect(pool.has('foo')).toBe(true);
    expect(pool.entries.get('foo')?.provider).toBe(originalProvider);
    expect(source.toString()).toContain('Large synced body');
    expect(pool.getActivePath()).toBe('bar');

    const reopened = pool.open('foo');
    expect(reopened?.provider).toBe(originalProvider);
    pool.setActive('foo');
    expect(pool.getActive()?.provider).toBe(originalProvider);
    expect(source.toString()).toContain('Large synced body');
  });

  test('keeps the provider when disconnect occurs with unsynced local changes', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    pool.setActive('doc1');

    const originalProvider = entry.provider;
    originalProvider.emit('synced', { state: true });
    originalProvider.unsyncedChanges = 1;
    originalProvider.emit('disconnect', {
      event: { code: 1006, reason: 'offline', wasClean: false },
    });

    expect(pool.getActive()?.provider).toBe(originalProvider);
  });

  test('open() recycles a pooled entry whose socket already dropped', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    pool.setActive('doc1');

    const staleProvider = entry.provider;
    staleProvider.emit('synced', { state: true });
    staleProvider.emit('status', { status: 'disconnected' });
    expect(entry.syncState).toBe('disconnected');

    const reopened = pool.open('doc1');
    expect(reopened).not.toBeNull();
    expect(reopened?.provider).not.toBe(staleProvider);
    expect(reopened?.syncState).toBe('connecting');
    expect(pool.getActivePath()).toBe('doc1');
  });

  test('open() re-opens a disconnected background doc from scratch', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.open('doc1');
    pool.setActive('doc1');
    const background = pool.open('doc2');
    if (!background) throw new Error('expected entry');

    const staleProvider = background.provider;
    staleProvider.emit('synced', { state: true });
    staleProvider.emit('status', { status: 'disconnected' });

    const reopened = pool.open('doc2');
    expect(reopened?.provider).not.toBe(staleProvider);
    expect(pool.entries.size).toBe(2);
  });

  test('open() keeps a disconnected entry that still holds unsynced edits', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    pool.setActive('doc1');

    const originalProvider = entry.provider;
    originalProvider.emit('synced', { state: true });
    originalProvider.unsyncedChanges = 1;
    originalProvider.emit('status', { status: 'disconnected' });

    expect(pool.open('doc1')?.provider).toBe(originalProvider);
  });
});

describe('ProviderPool dispose', () => {
  test('dispose clears all entries and state', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.open('doc1');
    pool.open('doc2');
    pool.setActive('doc1');
    pool.dispose();
    expect(pool.entries.size).toBe(0);
    expect(pool.getActive()).toBeNull();
    expect(pool.getActivePath()).toBeNull();
  });
});

describe('ProviderPool setupObservers init-throw recovery (S4)', () => {
  test('init-time throw rejects held syncPromise with BridgeSetupError + leaves entry pool-resident', async () => {
    pool = new ProviderPool(3, DUMMY_WS);

    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    pool.setActive('doc1');

    const consumerPromise = syncPromise('doc1', entry.provider);

    const doc = entry.provider.document;
    doc.getXmlFragment = () => {
      throw new Error('synthetic getXmlFragment failure');
    };

    const errorSpy = vi.fn(() => {});
    const origError = console.error;
    console.error = errorSpy;

    entry.provider.emit('synced', { state: true });

    console.error = origError;

    try {
      await consumerPromise;
      throw new Error('expected promise to reject');
    } catch (err) {
      expect(err).toBeInstanceOf(BridgeSetupError);
      expect((err as BridgeSetupError).documentPath).toBe('doc1');
      expect((err as BridgeSetupError).cause).toBeInstanceOf(Error);
      expect(((err as BridgeSetupError).cause as Error).message).toContain(
        'synthetic getXmlFragment failure',
      );
    }

    expect(pool.has('doc1')).toBe(true);
    expect(pool.entries.get('doc1')?.bridgeSetupFailed).toBe(true);
    expect(pool.getActivePath()).toBe('doc1');
    expect(pool.getActive()?.provider).toBe(entry.provider);

    expect(errorSpy).toHaveBeenCalledTimes(1);
    const loggedPrefix = errorSpy.mock.calls[0]?.[0] as string;
    const loggedError = errorSpy.mock.calls[0]?.[1] as Error;
    expect(loggedPrefix).toContain('[ProviderPool] setupObservers init failed for doc1:');
    expect(loggedError).toBeInstanceOf(Error);
    expect(loggedError.message).toContain('synthetic getXmlFragment failure');
  });

  test('pool.recycle on a bridge-setup-failed entry replaces it with a fresh provider', () => {
    pool = new ProviderPool(3, DUMMY_WS);

    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    pool.setActive('doc1');

    entry.provider.document.getXmlFragment = () => {
      throw new Error('synthetic init failure');
    };
    const errorSpy = vi.fn(() => {});
    const origError = console.error;
    console.error = errorSpy;
    entry.provider.emit('synced', { state: true });
    console.error = origError;

    expect(pool.entries.get('doc1')?.bridgeSetupFailed).toBe(true);
    const brokenProvider = entry.provider;

    pool.recycle('doc1');

    expect(pool.has('doc1')).toBe(true);
    expect(pool.getActivePath()).toBe('doc1');
    const newEntry = pool.entries.get('doc1');
    expect(newEntry).toBeDefined();
    expect(newEntry?.provider).not.toBe(brokenProvider);
    expect(newEntry?.bridgeSetupFailed).toBe(false);
  });

  test('contentless background doc disconnect triggers debounced destroy without re-open', async () => {
    pool = new ProviderPool(3, DUMMY_WS, { recycleDebounceMs: 50 });
    let onChangeCalls = 0;
    pool.setOnChange(() => onChangeCalls++);

    const entry1 = pool.open('doc1');
    if (!entry1) throw new Error('expected entry1');
    pool.setActive('doc1');
    const entry2 = pool.open('doc2');
    if (!entry2) throw new Error('expected entry2');
    onChangeCalls = 0;

    entry2.provider.emit('synced', { state: true });
    entry2.provider.unsyncedChanges = 0;

    entry2.provider.emit('disconnect', {
      event: { code: 1006, reason: 'server restart', wasClean: false },
    });

    expect(entry2.pendingRecycleTimer).not.toBeNull();
    expect(pool.has('doc2')).toBe(true);

    await vi.waitFor(() => expect(pool.has('doc2')).toBe(false), { timeout: 2_000 });

    expect(pool.has('doc2')).toBe(false);

    expect(pool.has('doc1')).toBe(true);
    expect(pool.getActivePath()).toBe('doc1');
    expect(pool.getActive()?.provider).toBe(entry1.provider);

    expect(pool.entries.size).toBe(1);

    expect(onChangeCalls).toBeGreaterThanOrEqual(1);
  });

  test('recycle debounce is cancelled when provider reconnects (onSynced)', () => {
    pool = new ProviderPool(3, DUMMY_WS, { recycleDebounceMs: 200 });
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    pool.setActive('doc1');

    entry.observerCleanup = () => {};

    entry.hasSynced = true;
    entry.syncState = 'synced';
    entry.provider.unsyncedChanges = 0;

    entry.provider.emit('disconnect', {
      event: { code: 1006, reason: 'server restart', wasClean: false },
    });
    expect(entry.pendingRecycleTimer).not.toBeNull();
    const _originalTimer = entry.pendingRecycleTimer;

    entry.provider.emit('synced', { state: true });
    expect(entry.pendingRecycleTimer).toBeNull();

    expect(pool.has('doc1')).toBe(true);
    expect(pool.getActive()?.provider).toBe(entry.provider);
    expect(entry.syncState).toBe('synced');
  });
});

describe('ProviderPool prewarm (V2 SPEC FR12 / Option G)', () => {
  test('prewarm admits a cold doc and returns its entry', () => {
    const pool = new ProviderPool(10, 'ws://localhost:9999');
    const entry = pool.prewarm('prewarm-doc');
    expect(entry).not.toBeNull();
    expect(pool.has('prewarm-doc')).toBe(true);
    pool.dispose();
  });

  test('prewarm places new entry at LRU-oldest — it is the first evicted', () => {
    const pool = new ProviderPool(3, 'ws://localhost:9999');
    pool.open('user-a');
    pool.open('user-b');
    pool.setActive('user-b');

    pool.prewarm('prewarm-c');
    expect(pool.has('prewarm-c')).toBe(true);

    pool.open('user-d');
    expect(pool.has('prewarm-c')).toBe(false);
    expect(pool.has('user-a')).toBe(true);
    expect(pool.has('user-b')).toBe(true);
    expect(pool.has('user-d')).toBe(true);
    pool.dispose();
  });

  test('prewarm is idempotent — re-prewarming an existing doc returns same entry', () => {
    const pool = new ProviderPool(10, 'ws://localhost:9999');
    const first = pool.prewarm('idempotent-doc');
    const second = pool.prewarm('idempotent-doc');
    expect(second).toBe(first);
    pool.dispose();
  });

  test('prewarm rejects system docs (__system__)', () => {
    const pool = new ProviderPool(10, 'ws://localhost:9999');
    const entry = pool.prewarm('__system__');
    expect(entry).toBeNull();
    expect(pool.has('__system__')).toBe(false);
    pool.dispose();
  });
});

describe('ProviderPool admission filter (__system__, DX7)', () => {
  test('open("__system__") returns null and does not add the pseudo-doc to the pool', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('__system__');
    expect(entry).toBeNull();
    expect(pool.has('__system__')).toBe(false);
    expect(pool.entries.size).toBe(0);
  });

  test('open("__system__") does not fire onChange notification', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    let calls = 0;
    pool.setOnChange(() => calls++);
    pool.open('__system__');
    expect(calls).toBe(0);
  });

  test('non-system doc names are admitted normally', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('my-__system__-notes');
    expect(entry).not.toBeNull();
    expect(pool.has('my-__system__-notes')).toBe(true);
  });
});

describe('ProviderPool HocuspocusProvider configuration (D8)', () => {
  test('new providers send periodic sync messages every five seconds', async () => {
    vi.useFakeTimers();
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    const messages: unknown[] = [];
    entry.provider.on('outgoingMessage', (message: unknown) => messages.push(message));
    try {
      await vi.advanceTimersByTimeAsync(4_999);
      expect(messages).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(messages).toHaveLength(1);
    } finally {
      pool.dispose();
      vi.useRealTimers();
    }
  });
});

describe('buildAuthToken (MECHANISM-ONLY — CRDT restart recovery + client version)', () => {
  test('always returns a token carrying client version metadata, even anonymous', () => {
    const token = buildAuthToken('page', null, null);
    const parsed = parseHocuspocusAuthToken(token);
    if (!parsed) throw new Error('expected valid token');
    expect(parsed.clientProtocolVersion).toBe(PROTOCOL_VERSION);
    expect(typeof parsed.clientRuntimeVersion).toBe('string');
    expect(parsed.clientConnectionType).toBe('browser');
    expect(parsed.principalId).toBeUndefined();
    expect(parsed.expectedServerInstanceId).toBeUndefined();
  });

  test('includes expectedServerInstanceId when the cache is set', () => {
    const tabId = { principalId: 'p-1', tabSessionId: 's-1' };
    const parsed = parseHocuspocusAuthToken(buildAuthToken('page', tabId, 'server-instance-abc'));
    if (!parsed) throw new Error('expected valid token');
    expect(parsed.principalId).toBe('p-1');
    expect(parsed.tabSessionId).toBe('s-1');
    expect(parsed.expectedServerInstanceId).toBe('server-instance-abc');
    expect(parsed.clientConnectionType).toBe('browser');
  });

  test('omits expectedServerInstanceId when the cache is null', () => {
    const tabId = { principalId: 'p-1', tabSessionId: 's-1' };
    const parsed = parseHocuspocusAuthToken(buildAuthToken('page', tabId, null));
    if (!parsed) throw new Error('expected valid token');
    expect(parsed.expectedServerInstanceId).toBeUndefined();
    expect(parsed.principalId).toBe('p-1');
    expect(parsed.tabSessionId).toBe('s-1');
  });

  test('empty-string instance ID is treated as absent (not claimed)', () => {
    const tabId = { principalId: 'p-1', tabSessionId: 's-1' };
    const parsed = parseHocuspocusAuthToken(buildAuthToken('page', tabId, ''));
    if (!parsed) throw new Error('expected valid token');
    expect(parsed.expectedServerInstanceId).toBeUndefined();
  });

  test('instance-ID-only claim (no tab identity) still serializes cleanly', () => {
    const parsed = parseHocuspocusAuthToken(buildAuthToken('page', null, 'server-instance-abc'));
    if (!parsed) throw new Error('expected valid token');
    expect(parsed.expectedServerInstanceId).toBe('server-instance-abc');
    expect(parsed.principalId).toBeUndefined();
    expect(parsed.tabSessionId).toBeUndefined();
  });

  test('includes expectedDocLineageEpoch when supplied', () => {
    const parsed = parseHocuspocusAuthToken(
      buildAuthToken('page', null, 'sid-x', { expectedDocLineageEpoch: 'epoch-1' }),
    );
    if (!parsed) throw new Error('expected valid token');
    expect(parsed.expectedDocLineageEpoch).toBe('epoch-1');
  });

  test('omits expectedDocLineageEpoch when null or empty', () => {
    expect(
      parseHocuspocusAuthToken(
        buildAuthToken('page', null, 'sid-x', { expectedDocLineageEpoch: null }),
      )?.expectedDocLineageEpoch,
    ).toBeUndefined();
    expect(
      parseHocuspocusAuthToken(
        buildAuthToken('page', null, 'sid-x', { expectedDocLineageEpoch: '' }),
      )?.expectedDocLineageEpoch,
    ).toBeUndefined();
  });
});

describe('ProviderPool server-instance-ID claim (US-001)', () => {
  test('token serialized on open() reflects setExpectedServerInstanceId', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setTabIdentity({ principalId: 'p-1', tabSessionId: 's-1' });
    pool.setExpectedServerInstanceId('server-instance-xyz');

    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    const resolved = await entry.provider.getToken();
    expect(typeof resolved).toBe('string');
    const parsed = parseHocuspocusAuthToken(resolved);
    if (!parsed) throw new Error('expected valid token');
    expect(parsed.expectedServerInstanceId).toBe('server-instance-xyz');
    expect(parsed.principalId).toBe('p-1');
    expect(parsed.tabSessionId).toBe('s-1');
  });

  test('token omits expectedServerInstanceId when the cache is null', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setTabIdentity({ principalId: 'p-1', tabSessionId: 's-1' });

    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    const resolved = await entry.provider.getToken();
    expect(typeof resolved).toBe('string');
    const parsed = parseHocuspocusAuthToken(resolved);
    if (!parsed) throw new Error('expected valid token');
    expect(parsed.expectedServerInstanceId).toBeUndefined();
  });

  test('setExpectedServerInstanceId(null) clears a previously-set cache', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setTabIdentity({ principalId: 'p-1', tabSessionId: 's-1' });
    pool.setExpectedServerInstanceId('server-instance-xyz');
    pool.setExpectedServerInstanceId(null);

    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    const resolved = await entry.provider.getToken();
    const parsed = parseHocuspocusAuthToken(resolved);
    if (!parsed) throw new Error('expected valid token');
    expect(parsed.expectedServerInstanceId).toBeUndefined();
  });

  test("a page's token claims no branch", async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setTabIdentity({ principalId: 'p-1', tabSessionId: 's-1' });

    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    const claim: unknown = JSON.parse(await entry.provider.getToken());
    expect(claim).toMatchObject({ principalId: 'p-1', tabSessionId: 's-1' });
    expect(claim).not.toHaveProperty('expectedBranch');
  });

  describe('server-instance-id auth-claim derivation', () => {
    test('open() carries the live server id as the auth-token claim', async () => {
      pool = new ProviderPool(3, DUMMY_WS);
      pool.setExpectedServerInstanceId('server-current');
      const entry = pool.open('doc1');
      if (!entry) throw new Error('expected entry');
      const parsed = parseHocuspocusAuthToken(await entry.provider.getToken());
      if (!parsed) throw new Error('expected valid token');
      expect(parsed.expectedServerInstanceId).toBe('server-current');
    });

    test('mismatch clears the cached id; next open() carries no claim', async () => {
      pool = new ProviderPool(3, DUMMY_WS);
      pool.setExpectedServerInstanceId('server-old');
      const entry = pool.open('doc1');
      if (!entry) throw new Error('expected entry');
      pool.setActive('doc1');
      entry.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
      await pool.awaitMismatchSettled();

      const next = pool.open('doc2');
      if (!next) throw new Error('expected next entry');
      const parsed = parseHocuspocusAuthToken(await next.provider.getToken());
      expect(parsed?.expectedServerInstanceId).toBeUndefined();
    });

    test('null storage — pool runs without persistence', async () => {
      pool = new ProviderPool(3, DUMMY_WS, { storageScope: undefined });
      pool.setExpectedServerInstanceId('server-instance-abc');
      const entry = pool.open('doc1');
      if (!entry) throw new Error('expected entry');
      const parsed = parseHocuspocusAuthToken(await entry.provider.getToken());
      if (!parsed) throw new Error('expected valid token');
      expect(parsed.expectedServerInstanceId).toBe('server-instance-abc');
    });
  });

  test('setExpectedServerInstanceId affects future opens, not existing providers', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setTabIdentity({ principalId: 'p-1', tabSessionId: 's-1' });

    const entry1 = pool.open('doc1');
    if (!entry1) throw new Error('expected entry1');

    pool.setExpectedServerInstanceId('server-instance-xyz');

    const entry2 = pool.open('doc2');
    if (!entry2) throw new Error('expected entry2');

    const tok1 = parseHocuspocusAuthToken(await entry1.provider.getToken());
    const tok2 = parseHocuspocusAuthToken(await entry2.provider.getToken());
    if (!tok1 || !tok2) throw new Error('expected valid tokens');
    expect(tok1.expectedServerInstanceId).toBeUndefined();
    expect(tok2.expectedServerInstanceId).toBe('server-instance-xyz');
  });
});

describe('ProviderPool doc-lineage epoch records', () => {
  const ENVELOPE_KEY = lineageEpochsName();

  function makePersistenceStub(): ClientPersistenceProvider {
    return {
      whenSynced: Promise.resolve('loaded'),
      synced: true,
      destroy: async () => {},
      clearData: async () => {},
      storeUpdate: async () => {},
      flushFullState: async () => 'loaded-into-document' as const,
    } as unknown as ClientPersistenceProvider;
  }

  function makeEnvelope(
    serverInstanceId: string,
    epochs: Record<string, string>,
    branch = '_unknown_',
    documentIds?: Record<string, string>,
  ): string {
    return JSON.stringify({ branch, serverInstanceId, epochs, documentIds });
  }

  async function tokenOf(entry: { provider: Pick<Parameters<typeof syncPromise>[1], 'getToken'> }) {
    const parsed = parseHocuspocusAuthToken(await entry.provider.getToken());
    if (!parsed) throw new Error('expected valid token');
    return parsed;
  }

  test('open() claims the epoch recorded in a valid storage envelope', async () => {
    const store = storedValues();
    store.set(ENVELOPE_KEY, makeEnvelope(TEST_SERVER_INSTANCE_ID, { doc1: 'epoch-1' }));
    pool = new ProviderPool(3, DUMMY_WS, {
      persistenceFactory: vi.fn(makePersistenceStub),
    });
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    expect((await tokenOf(entry)).expectedDocLineageEpoch).toBe('epoch-1');
  });

  test('a page restored from browser storage names the document ID recorded with its lineage before its stored copy loads', async () => {
    const store = storedValues();
    store.set(
      ENVELOPE_KEY,
      makeEnvelope(TEST_SERVER_INSTANCE_ID, { doc1: 'epoch-1', doc2: 'epoch-2' }, '_unknown_', {
        doc1: 'document-1',
      }),
    );
    pool = new ProviderPool(3, DUMMY_WS, {
      persistenceFactory: vi.fn(makePersistenceStub),
    });
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    const restored = pool.open('doc1');
    const unidentified = pool.open('doc2');
    if (!restored || !unidentified) throw new Error('expected entries');
    expect(await tokenOf(restored)).toMatchObject({
      expectedDocLineageEpoch: 'epoch-1',
      expectedDocumentId: 'document-1',
    });
    expect((await tokenOf(unidentified)).expectedDocumentId).toBeUndefined();
  });

  test('claim is omitted while the server instance id is unknown', async () => {
    const store = storedValues();
    store.set(ENVELOPE_KEY, makeEnvelope(TEST_SERVER_INSTANCE_ID, { doc1: 'epoch-1' }));
    pool = new ProviderPool(3, DUMMY_WS, {
      persistenceFactory: vi.fn(makePersistenceStub),
    });
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    expect((await tokenOf(entry)).expectedDocLineageEpoch).toBeUndefined();
  });

  test('envelope from a different server instance is ignored', async () => {
    const store = storedValues();
    store.set(ENVELOPE_KEY, makeEnvelope('dead-instance', { doc1: 'epoch-1' }));
    pool = new ProviderPool(3, DUMMY_WS, {
      persistenceFactory: vi.fn(makePersistenceStub),
    });
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    expect((await tokenOf(entry)).expectedDocLineageEpoch).toBeUndefined();
  });

  test('envelope from a different branch scope is ignored', async () => {
    const store = storedValues();
    store.set(ENVELOPE_KEY, makeEnvelope(TEST_SERVER_INSTANCE_ID, { doc1: 'epoch-1' }, 'feature'));
    pool = new ProviderPool(3, DUMMY_WS, {
      persistenceFactory: vi.fn(makePersistenceStub),
    });
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    expect((await tokenOf(entry)).expectedDocLineageEpoch).toBeUndefined();
  });

  test('synced lifecycle epoch is recorded and round-trips into a fresh pool', async () => {
    const store = storedValues();
    pool = new ProviderPool(3, DUMMY_WS, {
      persistenceFactory: vi.fn(makePersistenceStub),
    });
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    const documentPath = uniquePath('pp-lineage-record');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');

    entry.provider.document.getMap('lifecycle').set('epoch', 'epoch-live');
    entry.provider.document.getMap('lifecycle').set('docId', 'document-live');
    entry.provider.emit('synced', { state: true });

    const raw = store.get(ENVELOPE_KEY);
    if (raw === undefined) throw new Error('expected envelope written to storage');
    const envelope = JSON.parse(raw) as {
      branch: string;
      serverInstanceId: string;
      epochs: Record<string, string>;
      documentIds: Record<string, string>;
    };
    expect(envelope.serverInstanceId).toBe(TEST_SERVER_INSTANCE_ID);
    expect(envelope.epochs[documentPath]).toBe('epoch-live');
    expect(envelope.documentIds[documentPath]).toBe('document-live');

    const pool2 = new ProviderPool(3, DUMMY_WS, {
      persistenceFactory: vi.fn(makePersistenceStub),
    });
    try {
      pool2.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
      const entry2 = pool2.open(documentPath);
      if (!entry2) throw new Error('expected entry2');
      expect(await tokenOf(entry2)).toMatchObject({
        expectedDocLineageEpoch: 'epoch-live',
        expectedDocumentId: 'document-live',
      });
    } finally {
      pool2.dispose();
    }
  });

  test('doc-lineage-mismatch rejection drops the record and reopens claim-less', async () => {
    const store = storedValues();
    const documentPath = uniquePath('pp-lineage-reject');
    store.set(
      ENVELOPE_KEY,
      makeEnvelope(TEST_SERVER_INSTANCE_ID, { [documentPath]: 'epoch-dead' }),
    );
    pool = new ProviderPool(3, DUMMY_WS, {
      persistenceFactory: vi.fn(makePersistenceStub),
    });
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    pool.setActive(documentPath);
    expect((await tokenOf(entry)).expectedDocLineageEpoch).toBe('epoch-dead');

    const warnSpy = vi.fn(() => {});
    const origWarn = console.warn;
    console.warn = warnSpy;
    entry.provider.emit('authenticationFailed', { reason: 'doc-lineage-mismatch' });
    await vi.waitFor(() => {
      expect(pool.peek(documentPath)).not.toBeNull();
      expect(pool.peek(documentPath)).not.toBe(entry);
    });
    console.warn = origWarn;

    const reopened = pool.peek(documentPath);
    if (!reopened) throw new Error('expected reopened entry');
    expect(reopened).not.toBe(entry);
    expect(pool.getActivePath()).toBe(documentPath);
    expect((await tokenOf(reopened)).expectedDocLineageEpoch).toBeUndefined();

    const raw = store.get(ENVELOPE_KEY);
    if (raw === undefined) throw new Error('expected envelope still present');
    const envelope = JSON.parse(raw) as { epochs: Record<string, string> };
    expect(envelope.epochs[documentPath]).toBeUndefined();

    const emitted = warnSpy.mock.calls
      .map((call) => call[0] as string)
      .filter((line) => typeof line === 'string' && line.includes('ok-doc-lineage-mismatch'));
    expect(emitted.length).toBe(1);
    const event = JSON.parse(emitted[0] ?? '{}') as Record<string, string>;
    expect(event.via).toBe('auth-rejection');
    expect(event.staleEpoch).toBe('epoch-dead');

    await wait(10);
  });

  test('deferred-attach guard replaces a stale-lineage entry instead of hydrating it', async () => {
    storedValues();
    pool = new ProviderPool(3, DUMMY_WS, {
      persistenceFactory: vi.fn(makePersistenceStub),
    });
    const documentPath = uniquePath('pp-lineage-deferred');

    const first = pool.open(documentPath);
    if (!first) throw new Error('expected first entry');
    first.provider.document.getMap('lifecycle').set('epoch', 'epoch-dead');
    first.provider.emit('synced', { state: true });
    pool.close(documentPath);

    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    expect(entry.persistence).toBeNull();
    entry.provider.document.getMap('lifecycle').set('epoch', 'epoch-live');
    entry.provider.emit('synced', { state: true });

    const warnSpy = vi.fn(() => {});
    const origWarn = console.warn;
    console.warn = warnSpy;
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    console.warn = origWarn;

    await vi.waitFor(() => {
      expect(pool.peek(documentPath)).not.toBeNull();
      expect(pool.peek(documentPath)).not.toBe(entry);
    });
    const reopened = pool.peek(documentPath);
    if (!reopened) throw new Error('expected reopened entry');
    expect(reopened).not.toBe(entry);
    expect((await tokenOf(reopened)).expectedDocLineageEpoch).toBe('epoch-live');
    expect(reopened.lineageEpochRecordAtOpen).toBe('epoch-live');

    const emitted = warnSpy.mock.calls
      .map((call) => call[0] as string)
      .filter((line) => typeof line === 'string' && line.includes('ok-doc-lineage-mismatch'));
    expect(emitted.length).toBe(1);
    const event = JSON.parse(emitted[0] ?? '{}') as Record<string, string>;
    expect(event.via).toBe('deferred-attach');
    expect(event.staleEpoch).toBe('epoch-dead');
    expect(event.liveEpoch).toBe('epoch-live');

    await wait(10);
  });

  test('rename-redirect and doc-deleted rejections prune the lineage record', () => {
    const store = storedValues();
    const renamedDoc = uniquePath('pp-lineage-renamed');
    const deletedDoc = uniquePath('pp-lineage-deleted');
    store.set(
      ENVELOPE_KEY,
      makeEnvelope(TEST_SERVER_INSTANCE_ID, {
        [renamedDoc]: 'epoch-a',
        [deletedDoc]: 'epoch-b',
      }),
    );
    pool = new ProviderPool(3, DUMMY_WS, {
      persistenceFactory: vi.fn(makePersistenceStub),
    });
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    const renamedEntry = pool.open(renamedDoc);
    const deletedEntry = pool.open(deletedDoc);
    if (!renamedEntry || !deletedEntry) throw new Error('expected entries');

    renamedEntry.provider.emit('authenticationFailed', {
      reason: `rename-redirect:${renamedDoc}-new`,
    });
    deletedEntry.provider.emit('authenticationFailed', { reason: 'doc-deleted' });

    const raw = store.get(ENVELOPE_KEY);
    if (raw === undefined) throw new Error('expected envelope still present');
    const envelope = JSON.parse(raw) as { epochs: Record<string, string> };
    expect(envelope.epochs[renamedDoc]).toBeUndefined();
    expect(envelope.epochs[deletedDoc]).toBeUndefined();
  });

  test("a sibling brain cannot read back this brain's lineage envelope", async () => {
    const store = storedValues();
    const documentPath = uniquePath('pp-lineage-cross-project');

    const brainA = new ProviderPool(3, DUMMY_WS, {
      storageScope: localBrainScope(BRAIN_A_ID),
      persistenceFactory: vi.fn(makePersistenceStub),
    });
    try {
      brainA.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
      const entryA = brainA.open(documentPath);
      if (!entryA) throw new Error('expected entry');
      entryA.provider.document.getMap('lifecycle').set('epoch', 'epoch-project-a');
      entryA.provider.emit('synced', { state: true });
      expect(store.get(lineageEpochsName(BRAIN_A_ID))).toContain('epoch-project-a');
    } finally {
      brainA.dispose();
    }

    const brainB = new ProviderPool(3, DUMMY_WS, {
      storageScope: localBrainScope(BRAIN_B_ID),
      persistenceFactory: vi.fn(makePersistenceStub),
    });
    try {
      brainB.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
      const entryB = brainB.open(documentPath);
      if (!entryB) throw new Error('expected entry');
      expect((await tokenOf(entryB)).expectedDocLineageEpoch).toBeUndefined();
    } finally {
      brainB.dispose();
    }

    const brainAAgain = new ProviderPool(3, DUMMY_WS, {
      storageScope: localBrainScope(BRAIN_A_ID),
      persistenceFactory: vi.fn(makePersistenceStub),
    });
    try {
      brainAAgain.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
      const entryA2 = brainAAgain.open(documentPath);
      if (!entryA2) throw new Error('expected entry');
      expect((await tokenOf(entryA2)).expectedDocLineageEpoch).toBe('epoch-project-a');
    } finally {
      brainAAgain.dispose();
    }
  });
});

describe('ProviderPool stored-state validation spine', () => {
  function makePersistenceStub(): ClientPersistenceProvider {
    return {
      whenSynced: Promise.resolve('loaded'),
      synced: true,
      destroy: async () => {},
      clearData: async () => {},
      storeUpdate: async () => {},
      flushFullState: async () => 'loaded-into-document' as const,
    } as unknown as ClientPersistenceProvider;
  }

  function captureWarns(): {
    lines: () => string[];
    restore: () => void;
    spy: ReturnType<typeof vi.spyOn>;
  } {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    return {
      lines: () =>
        spy.mock.calls
          .map((call) => call[0])
          .filter((first): first is string => typeof first === 'string'),
      restore: () => spy.mockRestore(),
      spy,
    };
  }

  test('refuses stored rows whose in-band epoch differs from the live lineage', async () => {
    const warns = captureWarns();
    try {
      const peek = vi.fn(async () => 'epoch-dead');
      pool = new ProviderPool(3, DUMMY_WS, {
        persistenceFactory: vi.fn(makePersistenceStub),
        peekStoredLineageEpoch: peek,
      });
      pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
      const documentPath = uniquePath('pp-spine-refuse');
      const entry = pool.open(documentPath);
      if (!entry) throw new Error('expected entry');
      pool.setActive(documentPath);
      expect(entry.persistence).toBeNull();

      entry.provider.document.getMap('lifecycle').set('epoch', 'epoch-live');
      entry.provider.emit('synced', { state: true });

      const replaced = await waitFor(
        () => pool.peek(documentPath) !== null && pool.peek(documentPath) !== entry,
        2_000,
      );
      expect(replaced).toBe(true);
      expect(pool.getActivePath()).toBe(documentPath);

      const emitted = warns.lines().filter((line) => line.includes('ok-doc-lineage-mismatch'));
      expect(emitted.length).toBe(1);
      const event = JSON.parse(emitted[0] ?? '{}') as Record<string, string>;
      expect(event.via).toBe('stored-state-validation');
      expect(event.staleEpoch).toBe('epoch-dead');
      expect(event.liveEpoch).toBe('epoch-live');
      expect(event.documentPath).toBe(documentPath);

      await wait(10);
    } finally {
      warns.restore();
    }
  });

  test('refuses stored epoch-bearing rows when the live doc carries no epoch post-sync', async () => {
    const warns = captureWarns();
    try {
      const peek = vi.fn(async () => 'epoch-dead');
      pool = new ProviderPool(3, DUMMY_WS, {
        persistenceFactory: vi.fn(makePersistenceStub),
        peekStoredLineageEpoch: peek,
      });
      pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
      const documentPath = uniquePath('pp-spine-live-absent');
      const entry = pool.open(documentPath);
      if (!entry) throw new Error('expected entry');

      entry.provider.emit('synced', { state: true });

      const replaced = await waitFor(
        () => pool.peek(documentPath) !== null && pool.peek(documentPath) !== entry,
        2_000,
      );
      expect(replaced).toBe(true);

      const emitted = warns.lines().filter((line) => line.includes('ok-doc-lineage-mismatch'));
      expect(emitted.length).toBe(1);
      const event = JSON.parse(emitted[0] ?? '{}') as Record<string, string>;
      expect(event.via).toBe('stored-state-validation');
      expect(event.staleEpoch).toBe('epoch-dead');
      expect(event.liveEpoch).toBe('<absent>');

      await wait(10);
    } finally {
      warns.restore();
    }
  });

  test('attaches when the stored epoch matches the live lineage, then backfills the cache', async () => {
    const flushSpy = vi.fn(async () => 'loaded-into-document' as const);
    const persistenceFactory = vi.fn(
      () =>
        ({
          whenSynced: Promise.resolve('loaded'),
          synced: true,
          destroy: async () => {},
          clearData: async () => {},
          storeUpdate: async () => {},
          flushFullState: flushSpy,
        }) as unknown as ClientPersistenceProvider,
    );
    const peek = vi.fn(async () => 'epoch-live');
    pool = new ProviderPool(3, DUMMY_WS, {
      persistenceFactory,
      peekStoredLineageEpoch: peek,
    });
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    const documentPath = uniquePath('pp-spine-match');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    entry.provider.document.getMap('lifecycle').set('epoch', 'epoch-live');
    entry.provider.emit('synced', { state: true });

    await awaitAttachedPersistence(entry);
    expect(persistenceFactory).toHaveBeenCalledTimes(1);
    const flushed = await waitFor(() => flushSpy.mock.calls.length === 1, 2_000);
    expect(flushed).toBe(true);
  });

  test('attaches immediately when the stored rows carry nothing to validate (null peek)', async () => {
    const persistenceFactory = vi.fn(makePersistenceStub);
    const peek = vi.fn(async () => null);
    pool = new ProviderPool(3, DUMMY_WS, {
      persistenceFactory,
      peekStoredLineageEpoch: peek,
    });
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    const documentPath = uniquePath('pp-spine-null');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');

    await awaitAttachedPersistence(entry);
    expect(entry.hasSynced).toBe(false);
    expect(persistenceFactory).toHaveBeenCalledTimes(1);
  });

  test('record-present entry that has not synced waits for sync before validating', async () => {
    const persistenceFactory = vi.fn(makePersistenceStub);
    const peek = vi.fn(async () => 'epoch-x');
    pool = new ProviderPool(3, DUMMY_WS, {
      persistenceFactory,
      peekStoredLineageEpoch: peek,
    });
    const documentPath = uniquePath('pp-spine-wait');

    const first = pool.open(documentPath);
    if (!first) throw new Error('expected first entry');
    first.provider.document.getMap('lifecycle').set('epoch', 'epoch-x');
    first.provider.emit('synced', { state: true });
    pool.close(documentPath);

    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    expect(entry.lineageEpochRecordAtOpen).toBe('epoch-x');
    expect(entry.hasSynced).toBe(false);

    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);

    await wait(50);
    expect(entry.persistence).toBeNull();

    entry.provider.document.getMap('lifecycle').set('epoch', 'epoch-x');
    entry.provider.emit('synced', { state: true });
    await awaitAttachedPersistence(entry);
    expect(persistenceFactory).toHaveBeenCalledTimes(1);
  });

  test('a record-present open that attaches eagerly still backfills the cache after its first sync', async () => {
    const flushSpy = vi.fn(async () => 'loaded-into-document' as const);
    const persistenceFactory = vi.fn(
      () =>
        ({
          whenSynced: Promise.resolve('loaded'),
          synced: true,
          destroy: async () => {},
          clearData: async () => {},
          storeUpdate: async () => {},
          flushFullState: flushSpy,
        }) as unknown as ClientPersistenceProvider,
    );
    pool = new ProviderPool(3, DUMMY_WS, {
      persistenceFactory,
      peekStoredLineageEpoch: async () => null,
    });
    const documentPath = uniquePath('pp-eager-backfill');

    const first = pool.open(documentPath);
    if (!first) throw new Error('expected first entry');
    first.provider.document.getMap('lifecycle').set('epoch', 'epoch-x');
    first.provider.emit('synced', { state: true });
    pool.close(documentPath);
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);

    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    expect(entry.lineageEpochRecordAtOpen).toBe('epoch-x');
    expect(entry.persistence).not.toBeNull();
    expect(persistenceFactory).toHaveBeenCalledTimes(1);

    await wait(20);
    expect(flushSpy).not.toHaveBeenCalled();
    entry.provider.document.getMap('lifecycle').set('epoch', 'epoch-x');
    entry.provider.emit('synced', { state: true });
    const flushed = await waitFor(() => flushSpy.mock.calls.length === 1, 2_000);
    expect(flushed).toBe(true);
  });

  test('a re-dispatch onto an entry with an in-flight spine run is a no-op (attach ownership)', async () => {
    let resolvePeek: (value: string | null) => void = () => {};
    const peek = vi.fn(() => {
      const { promise, resolve } = Promise.withResolvers<string | null>();
      resolvePeek = resolve;
      return promise;
    });
    const persistenceFactory = vi.fn(makePersistenceStub);
    pool = new ProviderPool(3, DUMMY_WS, {
      persistenceFactory,
      peekStoredLineageEpoch: peek,
    });
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    const documentPath = uniquePath('pp-spine-own');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    expect(peek).toHaveBeenCalledTimes(1);

    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    expect(peek).toHaveBeenCalledTimes(1);

    resolvePeek(null);
    await awaitAttachedPersistence(entry);
    expect(persistenceFactory).toHaveBeenCalledTimes(1);
  });

  test('a rejecting peek leaves the entry cacheless and emits the attach-failed arm', async () => {
    const warns = captureWarns();
    try {
      const persistenceFactory = vi.fn(makePersistenceStub);
      const peek = vi.fn(async (): Promise<string | null> => {
        throw new Error('idb exploded');
      });
      pool = new ProviderPool(3, DUMMY_WS, {
        persistenceFactory,
        peekStoredLineageEpoch: peek,
      });
      pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
      const documentPath = uniquePath('pp-spine-peek-reject');
      const entry = pool.open(documentPath);
      if (!entry) throw new Error('expected entry');

      const emitted = await waitFor(
        () => warns.lines().some((line) => line.includes('ok-client-persistence-attach-failed')),
        2_000,
      );
      expect(emitted).toBe(true);
      const lines = warns
        .lines()
        .filter((line) => line.includes('ok-client-persistence-attach-failed'));
      expect(lines.length).toBe(1);
      const event = JSON.parse(lines[0] ?? '{}') as Record<string, string>;
      expect(event.documentPath).toBe(documentPath);
      expect(event.phase).toBe('peek');
      expect(event.errorMessage).toBe('idb exploded');
      expect(entry.persistence).toBeNull();
      expect(persistenceFactory).not.toHaveBeenCalled();
    } finally {
      warns.restore();
    }
  });

  test('a wedged peek decays into the attach-failed arm after the timeout', async () => {
    const warns = captureWarns();
    try {
      const persistenceFactory = vi.fn(makePersistenceStub);
      const peek = vi.fn(() => new Promise<string | null>(() => {}));
      pool = new ProviderPool(3, DUMMY_WS, {
        persistenceFactory,
        peekStoredLineageEpoch: peek,
        clearDataTimeoutMs: 20,
      });
      pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
      const documentPath = uniquePath('pp-spine-peek-wedge');
      const entry = pool.open(documentPath);
      if (!entry) throw new Error('expected entry');

      const emitted = await waitFor(
        () => warns.lines().some((line) => line.includes('ok-client-persistence-attach-failed')),
        2_000,
      );
      expect(emitted).toBe(true);
      const lines = warns
        .lines()
        .filter((line) => line.includes('ok-client-persistence-attach-failed'));
      const event = JSON.parse(lines[0] ?? '{}') as Record<string, string>;
      expect(event.documentPath).toBe(documentPath);
      expect(event.phase).toBe('peek');
      expect(event.errorName).toBe('StoredEpochPeekTimeoutError');
      expect(entry.persistence).toBeNull();
      expect(persistenceFactory).not.toHaveBeenCalled();
    } finally {
      warns.restore();
    }
  });

  test('a throwing factory on the matched-epoch arm emits attach-failed and leaves the entry cacheless', async () => {
    const warns = captureWarns();
    try {
      const peek = vi.fn(async () => 'epoch-live');
      const persistenceFactory = vi.fn((): ClientPersistenceProvider => {
        throw new Error('factory exploded');
      });
      pool = new ProviderPool(3, DUMMY_WS, {
        persistenceFactory,
        peekStoredLineageEpoch: peek,
      });
      pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
      const documentPath = uniquePath('pp-spine-factory-throw');
      const entry = pool.open(documentPath);
      if (!entry) throw new Error('expected entry');
      entry.provider.document.getMap('lifecycle').set('epoch', 'epoch-live');
      entry.provider.emit('synced', { state: true });

      const emitted = await waitFor(
        () => warns.lines().some((line) => line.includes('ok-client-persistence-attach-failed')),
        2_000,
      );
      expect(emitted).toBe(true);
      const lines = warns
        .lines()
        .filter((line) => line.includes('ok-client-persistence-attach-failed'));
      const event = JSON.parse(lines[0] ?? '{}') as Record<string, string>;
      expect(event.documentPath).toBe(documentPath);
      expect(event.phase).toBe('attach');
      expect(event.errorMessage).toBe('factory exploded');
      expect(entry.persistence).toBeNull();
    } finally {
      warns.restore();
    }
  });

  test('a failing backfill emits the structured attach-failed event with phase backfill', async () => {
    const warns = captureWarns();
    try {
      const persistenceFactory = vi.fn(
        () =>
          ({
            whenSynced: Promise.resolve('loaded'),
            synced: true,
            destroy: async () => {},
            clearData: async () => {},
            storeUpdate: async () => {},
            flushFullState: async () => {
              throw new Error('backfill exploded');
            },
          }) as unknown as ClientPersistenceProvider,
      );
      const peek = vi.fn(async () => null);
      pool = new ProviderPool(3, DUMMY_WS, {
        persistenceFactory,
        peekStoredLineageEpoch: peek,
      });
      pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
      const documentPath = uniquePath('pp-spine-backfill-fail');
      const entry = pool.open(documentPath);
      if (!entry) throw new Error('expected entry');
      await awaitAttachedPersistence(entry);
      entry.provider.emit('synced', { state: true });

      const emitted = await waitFor(
        () => warns.lines().some((line) => line.includes('ok-client-persistence-attach-failed')),
        2_000,
      );
      expect(emitted).toBe(true);
      const lines = warns
        .lines()
        .filter((line) => line.includes('ok-client-persistence-attach-failed'));
      const event = JSON.parse(lines[0] ?? '{}') as Record<string, string>;
      expect(event.documentPath).toBe(documentPath);
      expect(event.phase).toBe('backfill');
      expect(event.errorMessage).toBe('backfill exploded');
      expect(entry.persistence).not.toBeNull();
    } finally {
      warns.restore();
    }
  });

  test('a local copy that ended before it loaded is not backfilled or reported as an attach failure', async () => {
    const warns = captureWarns();
    try {
      const flushFullState = vi.fn(async () => {
        throw new Error('flush after the copy ended');
      });
      const persistenceFactory = vi.fn(
        () =>
          ({
            whenSynced: Promise.resolve('ended-before-load'),
            synced: false,
            destroy: async () => {},
            clearData: async () => {},
            storeUpdate: async () => {},
            flushFullState,
          }) as unknown as ClientPersistenceProvider,
      );
      const peek = vi.fn(async () => null);
      pool = new ProviderPool(3, DUMMY_WS, {
        persistenceFactory,
        peekStoredLineageEpoch: peek,
      });
      pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
      const documentPath = uniquePath('pp-spine-backfill-ended');
      const entry = pool.open(documentPath);
      if (!entry) throw new Error('expected entry');
      await awaitAttachedPersistence(entry);
      entry.provider.emit('synced', { state: true });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(entry.hasSynced).toBe(true);
      expect(flushFullState).not.toHaveBeenCalled();
      expect(
        warns.lines().filter((line) => line.includes('ok-client-persistence-attach-failed')),
      ).toEqual([]);
    } finally {
      warns.restore();
    }
  });
});

describe("ProviderPool authenticationFailed handling (US-002 / 'server-instance-mismatch')", () => {
  test("reason 'server-instance-mismatch' recycles every pool entry", async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId('server-old');

    const e1 = pool.open('doc1');
    const e2 = pool.open('doc2');
    const e3 = pool.open('doc3');
    if (!e1 || !e2 || !e3) throw new Error('expected entries');
    pool.setActive('doc1');
    const originalProvider = e1.provider;

    e1.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
    await pool.awaitMismatchSettled();

    expect(pool.has('doc1')).toBe(true);
    expect(pool.has('doc2')).toBe(false);
    expect(pool.has('doc3')).toBe(false);
    const postE1 = pool.entries.get('doc1');
    expect(postE1?.provider).not.toBe(originalProvider);
    expect(pool.getActivePath()).toBe('doc1');
  });

  test("reason 'server-instance-mismatch' clears the stale current instance claim", async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId('server-old');
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    pool.setActive('doc1');

    entry.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });

    const claimCleared = await waitFor(() => {
      const replaced = pool.entries.get('doc1');
      return replaced !== undefined && replaced !== entry;
    });
    expect(claimCleared).toBe(true);
    const replaced = pool.entries.get('doc1');
    if (!replaced) throw new Error('expected replaced entry');
    const parsed = parseHocuspocusAuthToken(await replaced.provider.getToken());
    expect(parsed?.expectedServerInstanceId).toBeUndefined();
  });

  test('capacity refusal reaches the document boundary without an unknown-reason warning or recycle', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      pool = new ProviderPool(3, DUMMY_WS);
      const entry = pool.open('busy-project');
      if (!entry) throw new Error('expected entry');
      pool.setActive('busy-project');
      const promise = syncPromise('busy-project', entry.provider);
      entry.provider.emit('authenticationFailed', {
        reason: COLLABORATION_REJECTION.residentLimit,
      });
      await expect(promise).rejects.toBeInstanceOf(SyncCapacityError);
      expect(pool.getActive()?.provider).toBe(entry.provider);
      expect(warnSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('ok-auth-failed-unknown-reason'),
      );
    } finally {
      warnSpy.mockRestore();
      __resetSyncPromiseCache();
    }
  });

  test('other reasons do not trigger recycle', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId('server-old');
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    pool.setActive('doc1');
    const originalProvider = entry.provider;

    entry.provider.emit('authenticationFailed', { reason: 'permission-denied' });

    expect(pool.getActive()?.provider).toBe(originalProvider);
    const resolved = originalProvider.configuration.token as unknown;
    expect(resolved).toBeDefined();
  });

  test('second mismatch event is a no-op after cache is cleared (idempotence)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      pool = new ProviderPool(3, DUMMY_WS);
      pool.setExpectedServerInstanceId('server-old');
      const entry = pool.open('doc1');
      if (!entry) throw new Error('expected entry');
      pool.setActive('doc1');

      entry.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
      const firstRecycled = await waitFor(() => {
        const postFirstEntry = pool.entries.get('doc1');
        return postFirstEntry !== undefined && postFirstEntry.provider !== entry.provider;
      });
      expect(firstRecycled).toBe(true);
      const postFirstEntry = pool.entries.get('doc1');
      if (!postFirstEntry) throw new Error('expected post-first entry');
      const postFirstProvider = postFirstEntry.provider;

      const epochSignals = warnSpy.mock.calls.filter(([first]) => {
        if (typeof first !== 'string') return false;
        try {
          return JSON.parse(first).event === 'ok-client-cache-epoch-mismatch';
        } catch {
          return false;
        }
      });
      expect(epochSignals.length).toBe(1);

      postFirstProvider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
      await wait(0);
      const epochAfterSecond = warnSpy.mock.calls.filter(([first]) => {
        if (typeof first !== 'string') return false;
        try {
          return JSON.parse(first).event === 'ok-client-cache-epoch-mismatch';
        } catch {
          return false;
        }
      });
      expect(epochAfterSecond.length).toBe(1);

      const postSecond = pool.entries.get('doc1');
      expect(postSecond?.provider).toBe(postFirstProvider);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('server-instance-mismatch exposes recovery state and clears it after fresh sync', async () => {
    __resetSyncPromiseCache();
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId('server-old');
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    const persistence = await awaitAttachedPersistence(entry);
    pool.setActive('doc1');

    let resolveClear: () => void = () => {};
    persistence.clearData = vi.fn(() => {
      const { promise, resolve } = Promise.withResolvers<void>();
      resolveClear = resolve;
      return promise;
    });

    syncPromise('doc1', entry.provider).catch(() => {});
    expect(__syncPromiseCacheSize()).toBe(1);

    entry.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });

    expect(__syncPromiseCacheSize()).toBe(0);
    expect(pool.getServerRestartRecoveryState()).toMatchObject({
      kind: 'recovering',
      phase: 'clearing-local-cache',
      documentPaths: ['doc1'],
    });

    await vi.waitFor(() => expect(persistence.clearData).toHaveBeenCalledOnce());
    resolveClear();
    await pool.awaitMismatchSettled();

    expect(pool.getServerRestartRecoveryState()).toMatchObject({
      kind: 'recovering',
      phase: 'reconnecting',
      documentPaths: ['doc1'],
    });

    const replacement = pool.getActive();
    if (!replacement) throw new Error('expected replacement');
    replacement.observerCleanup = () => {};
    replacement.provider.emit('synced', { state: true });

    expect(pool.getServerRestartRecoveryState()).toEqual({ kind: 'idle' });
    __resetSyncPromiseCache();
  });

  test('active doc clearData failure exposes targeted recovery failure state', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      pool = new ProviderPool(3, DUMMY_WS);
      pool.setExpectedServerInstanceId('server-old');
      const entry = pool.open('doc1');
      if (!entry) throw new Error('expected entry');
      const persistence = await awaitAttachedPersistence(entry);
      pool.setActive('doc1');
      const originalProvider = entry.provider;
      persistence.clearData = vi.fn(() => Promise.reject(new Error('idb blocked')));

      entry.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
      await pool.awaitMismatchSettled();

      expect(pool.getActive()?.provider).toBe(originalProvider);
      expect(pool.getServerRestartRecoveryState()).toMatchObject({
        kind: 'failed',
        reason: 'clear-data-failed',
        documentPaths: ['doc1'],
        failedPaths: ['doc1'],
      });

      const clearFailed = warnSpy.mock.calls
        .map((c) => c[0])
        .filter((first): first is string => typeof first === 'string')
        .filter((first) => {
          try {
            return JSON.parse(first).event === 'ok-client-cache-clear-failed';
          } catch {
            return false;
          }
        });
      expect(clearFailed.length).toBe(1);
      const payload = JSON.parse(clearFailed[0] ?? '{}') as {
        event: string;
        documentPath: string;
        branch: string;
        serverInstanceId?: string;
        failureKind: string;
        errorName?: string;
        errorMessage?: string;
      };
      expect(payload.documentPath).toBe('doc1');
      expect(payload.branch).toBe(UNKNOWN_BRANCH_SENTINEL);
      expect(payload.serverInstanceId).toBe('server-old');
      expect(payload.failureKind).toBe('rejected');
      expect(payload.errorName).toBe('Error');
      expect(payload.errorMessage).toBe('idb blocked');
      expect(Object.keys(payload).every((k) => !['message', 'stack', 'reason'].includes(k))).toBe(
        true,
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('active doc clearData timeout exposes targeted timeout state', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      pool = new ProviderPool(3, DUMMY_WS, { clearDataTimeoutMs: 5 });
      pool.setExpectedServerInstanceId('server-old');
      const entry = pool.open('doc1');
      if (!entry) throw new Error('expected entry');
      const persistence = await awaitAttachedPersistence(entry);
      pool.setActive('doc1');
      persistence.clearData = vi.fn(() => new Promise<void>(() => {}));

      entry.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
      await pool.awaitMismatchSettled();

      expect(pool.getServerRestartRecoveryState()).toMatchObject({
        kind: 'failed',
        reason: 'clear-data-timeout',
        documentPaths: ['doc1'],
        failedPaths: ['doc1'],
      });

      const clearFailed = warnSpy.mock.calls
        .map((c) => c[0])
        .filter((first): first is string => typeof first === 'string')
        .filter((first) => {
          try {
            return JSON.parse(first).event === 'ok-client-cache-clear-failed';
          } catch {
            return false;
          }
        });
      expect(clearFailed.length).toBe(1);
      const payload = JSON.parse(clearFailed[0] ?? '{}') as { failureKind: string };
      expect(payload.failureKind).toBe('timeout');
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('ProviderPool epoch-transition observation', () => {
  function countRecycles(infoSpy: ReturnType<typeof vi.spyOn>): number {
    return infoSpy.mock.calls.filter(([first]) => {
      if (typeof first !== 'string') return false;
      try {
        return (JSON.parse(first) as { event?: string }).event === 'ok-pool-mismatch-recycle-begin';
      } catch {
        return false;
      }
    }).length;
  }

  test('observing a rotated epoch over HTTP recycles the pool', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      pool = new ProviderPool(3, DUMMY_WS);
      pool.setExpectedServerInstanceId('server-old');
      const entry = pool.open('doc1');
      if (!entry) throw new Error('expected entry');
      pool.setActive('doc1');
      const originalProvider = entry.provider;

      pool.setExpectedServerInstanceId('server-new');
      await pool.awaitMismatchSettled();

      expect(countRecycles(infoSpy)).toBe(1);
      expect(pool.entries.get('doc1')?.provider).not.toBe(originalProvider);
      expect(await pool.whenServerInstanceKnown()).toBe('server-new');
    } finally {
      infoSpy.mockRestore();
    }
  });

  test('a stale claim rejected after the refresh landed the new epoch still recycles exactly once', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      pool = new ProviderPool(3, DUMMY_WS);
      pool.setExpectedServerInstanceId('server-old');
      const entry = pool.open('doc1');
      if (!entry) throw new Error('expected entry');
      pool.setActive('doc1');
      const originalProvider = entry.provider;

      pool.setExpectedServerInstanceId('server-new');
      originalProvider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
      await pool.awaitMismatchSettled();

      expect(countRecycles(infoSpy)).toBe(1);
      expect(pool.entries.get('doc1')?.provider).not.toBe(originalProvider);
      expect(await pool.whenServerInstanceKnown()).toBe('server-new');
    } finally {
      infoSpy.mockRestore();
    }
  });

  test('a stale claim rejected before the refresh lands still recycles exactly once', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      pool = new ProviderPool(3, DUMMY_WS);
      pool.setExpectedServerInstanceId('server-old');
      const entry = pool.open('doc1');
      if (!entry) throw new Error('expected entry');
      pool.setActive('doc1');

      entry.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
      pool.setExpectedServerInstanceId('server-new');
      await pool.awaitMismatchSettled();

      expect(countRecycles(infoSpy)).toBe(1);
    } finally {
      infoSpy.mockRestore();
    }
  });

  test('re-observing the same epoch is a no-op', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      pool = new ProviderPool(3, DUMMY_WS);
      pool.setExpectedServerInstanceId('server-old');
      const entry = pool.open('doc1');
      if (!entry) throw new Error('expected entry');
      pool.setActive('doc1');
      const originalProvider = entry.provider;

      pool.setExpectedServerInstanceId('server-old');
      await pool.awaitMismatchSettled();

      expect(countRecycles(infoSpy)).toBe(0);
      expect(pool.entries.get('doc1')?.provider).toBe(originalProvider);
      expect(await pool.whenServerInstanceKnown()).toBe('server-old');
    } finally {
      infoSpy.mockRestore();
    }
  });

  test('the first epoch observed after boot is adopted without a recycle', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      pool = new ProviderPool(3, DUMMY_WS);
      const entry = pool.open('doc1');
      if (!entry) throw new Error('expected entry');
      pool.setActive('doc1');
      const originalProvider = entry.provider;

      pool.setExpectedServerInstanceId('server-first');
      await pool.awaitMismatchSettled();

      expect(countRecycles(infoSpy)).toBe(0);
      expect(pool.entries.get('doc1')?.provider).toBe(originalProvider);
    } finally {
      infoSpy.mockRestore();
    }
  });

  test('an epoch re-observed after a recycle is adopted without a second recycle', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      pool = new ProviderPool(3, DUMMY_WS);
      pool.setExpectedServerInstanceId('server-old');
      const entry = pool.open('doc1');
      if (!entry) throw new Error('expected entry');
      pool.setActive('doc1');

      pool.setExpectedServerInstanceId('server-new');
      await pool.awaitMismatchSettled();
      pool.setExpectedServerInstanceId('server-new');
      await pool.awaitMismatchSettled();

      expect(countRecycles(infoSpy)).toBe(1);
    } finally {
      infoSpy.mockRestore();
    }
  });

  test('two providers holding distinct stale claims collapse into one recycle', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    try {
      pool = new ProviderPool(3, DUMMY_WS);
      pool.setExpectedServerInstanceId('server-a');
      const e1 = pool.open('doc1');
      if (!e1) throw new Error('expected entry');
      pool.setActive('doc1');
      pool.setExpectedServerInstanceId(null);
      pool.setExpectedServerInstanceId('server-b');
      const e2 = pool.open('doc2');
      if (!e2) throw new Error('expected entry');

      const recyclesBefore = countRecycles(infoSpy);
      e2.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
      expect(pool.isMismatchRecycleInFlight()).toBe(true);
      e1.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
      await pool.awaitMismatchSettled();

      expect(countRecycles(infoSpy) - recyclesBefore).toBe(1);
      const collapsed = infoSpy.mock.calls.filter(([first]) => {
        if (typeof first !== 'string') return false;
        try {
          const parsed = JSON.parse(first) as { event?: string; reason?: string };
          return (
            parsed.event === 'ok-pool-mismatch-transition-deduped' &&
            parsed.reason === 'recycle-in-flight'
          );
        } catch {
          return false;
        }
      });
      expect(collapsed.length).toBe(1);
      const collapsedFields = JSON.parse(String(collapsed[0]?.[0])) as {
        staleClaim?: string;
        inflightForClaim?: string;
      };
      expect(collapsedFields.staleClaim).toBe('server-a');
      expect(collapsedFields.inflightForClaim).toBe('server-b');
    } finally {
      infoSpy.mockRestore();
    }
  });

  test('a disposed pool no longer reports a recycle in flight', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId('server-old');
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    pool.setActive('doc1');

    entry.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
    expect(pool.isMismatchRecycleInFlight()).toBe(true);
    pool.dispose();

    expect(pool.isMismatchRecycleInFlight()).toBe(false);
    pool = new ProviderPool(3, DUMMY_WS);
  });
});

describe('ProviderPool syncPromise lifecycle integration (F15)', () => {
  beforeEach(() => {
    __resetSyncPromiseCache();
  });

  afterEach(() => {
    __resetSyncPromiseCache();
  });

  test('close(documentPath) invalidates the cached syncPromise', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    const p = syncPromise('doc1', entry.provider);
    p.catch(() => {});
    expect(__syncPromiseCacheSize()).toBe(1);

    pool.close('doc1');

    expect(__syncPromiseCacheSize()).toBe(0);
  });

  test('a stale render leaves the recycled provider waiting for its own sync', async () => {
    const documentPath = 'doc1';
    pool = new ProviderPool(3, DUMMY_WS);
    const previous = pool.open(documentPath);
    if (!previous) throw new Error('expected original provider');
    pool.setActive(documentPath);
    void syncPromise(documentPath, previous.provider).catch(() => {});

    pool.recycle(documentPath);
    const replacement = pool.getActive();
    if (!replacement || replacement.provider === previous.provider) {
      throw new Error('expected replacement provider');
    }
    const opening = syncPromise(documentPath, replacement.provider);
    let opened = false;
    void opening.then(() => {
      opened = true;
    });
    const stale = syncPromise(documentPath, previous.provider);
    let staleOutcome: unknown = 'pending';
    void stale.then(
      () => {
        staleOutcome = 'fulfilled';
      },
      (error: unknown) => {
        staleOutcome = error;
      },
    );
    expect(syncPromiseForSuspense(documentPath, replacement.provider)).toBe(opening);
    const staleSuspense = syncPromiseForSuspense(documentPath, previous.provider);
    let staleSuspenseOutcome: 'pending' | 'fulfilled' | 'rejected' = 'pending';
    void staleSuspense.then(
      () => {
        staleSuspenseOutcome = 'fulfilled';
      },
      () => {
        staleSuspenseOutcome = 'rejected';
      },
    );
    replacement.provider.synced = true;
    await Promise.resolve();

    expect(opened).toBe(true);
    expect(stale).not.toBe(opening);
    expect(staleOutcome).toBeInstanceOf(PreSyncDisconnectError);
    expect(staleSuspenseOutcome).toBe('pending');
    expect(syncPromiseForSuspense(documentPath, previous.provider)).toBe(staleSuspense);
  });

  test('LRU eviction invalidates the cached syncPromise of the evicted doc', () => {
    pool = new ProviderPool(2, DUMMY_WS);
    const e1 = pool.open('doc1');
    if (!e1) throw new Error('expected e1');
    pool.setActive('doc1');
    const e2 = pool.open('doc2');
    if (!e2) throw new Error('expected e2');

    syncPromise('doc1', e1.provider).catch(() => {});
    syncPromise('doc2', e2.provider).catch(() => {});
    expect(__syncPromiseCacheSize()).toBe(2);

    const e3 = pool.open('doc3');
    if (!e3) throw new Error('expected e3');

    expect(pool.has('doc2')).toBe(false);
    expect(__syncPromiseCacheSize()).toBe(1);
  });

  test('contentless recycle after disconnect invalidates the cached syncPromise', async () => {
    pool = new ProviderPool(3, DUMMY_WS, { recycleDebounceMs: 50 });
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    pool.setActive('doc1');
    entry.observerCleanup = () => {};

    entry.hasSynced = true;
    entry.syncState = 'synced';
    entry.provider.unsyncedChanges = 0;

    syncPromise('doc1', entry.provider).catch(() => {});
    expect(__syncPromiseCacheSize()).toBe(1);

    entry.provider.emit('disconnect', {
      event: { code: 1006, reason: 'server restart', wasClean: false },
    });

    await vi.waitFor(() => expect(__syncPromiseCacheSize()).toBe(0), { timeout: 2_000 });

    expect(__syncPromiseCacheSize()).toBe(0);
  });

  test('dispose() invalidates all cached syncPromises', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const e1 = pool.open('doc1');
    const e2 = pool.open('doc2');
    if (!e1 || !e2) throw new Error('expected entries');
    syncPromise('doc1', e1.provider).catch(() => {});
    syncPromise('doc2', e2.provider).catch(() => {});
    expect(__syncPromiseCacheSize()).toBe(2);

    pool.dispose();

    expect(__syncPromiseCacheSize()).toBe(0);
  });

  test('natural (network-triggered) close event rejects the syncPromise with PreSyncDisconnectError', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    const p = syncPromise('doc1', entry.provider);

    entry.provider.emit('close', {
      event: { code: 1006, reason: 'network drop', wasClean: false },
    });

    await expect(p).rejects.toBeInstanceOf(PreSyncDisconnectError);
    expect(__syncPromiseCacheSize()).toBe(1);
  });

  test('server-driven-close reauth is bounded — sequential closes do not sendToken without limit', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    const sendTokenSpy = vi
      .spyOn(entry.provider, 'sendToken')
      .mockImplementation(() => Promise.resolve());

    const CLOSES = 15;
    for (let i = 0; i < CLOSES; i++) {
      entry.provider.emit('close', {
        event: { code: 4205, reason: 'Reset Connection', wasClean: true },
      });
      await Promise.resolve();
      await Promise.resolve();
    }

    expect(sendTokenSpy.mock.calls.length).toBe(5);
  });

  test('a storage-full close skips the reauth loop, retries slowly, and clears once the server acks', async () => {
    vi.useFakeTimers();
    try {
      pool = new ProviderPool(3, DUMMY_WS);
      const entry = pool.open('doc1');
      if (!entry) throw new Error('expected entry');
      const sendTokenSpy = vi
        .spyOn(entry.provider, 'sendToken')
        .mockImplementation(() => Promise.resolve());
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      for (let i = 0; i < 3; i++) {
        entry.provider.emit('close', {
          event: { code: 4205, reason: 'project-storage-full', wasClean: true },
        });
      }
      expect(isDocRefusedForStorage('doc1')).toBe(true);
      expect(sendTokenSpy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(60_000);
      expect(sendTokenSpy).toHaveBeenCalledTimes(1);

      entry.provider.emit('unsyncedChanges', { number: 0 });
      expect(isDocRefusedForStorage('doc1')).toBe(false);
    } finally {
      vi.useRealTimers();
      resetBrainStorageStoreForTests();
    }
  });

  test('a storage-full close spelled with the brain name is read as a storage-full close', async () => {
    vi.useFakeTimers();
    try {
      pool = new ProviderPool(3, DUMMY_WS);
      const entry = pool.open('doc1');
      if (!entry) throw new Error('expected entry');
      const sendTokenSpy = vi
        .spyOn(entry.provider, 'sendToken')
        .mockImplementation(() => Promise.resolve());
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      entry.provider.emit('close', {
        event: { code: 4205, reason: 'brain-storage-full', wasClean: true },
      });
      expect(isDocRefusedForStorage('doc1')).toBe(true);
      expect(sendTokenSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      resetBrainStorageStoreForTests();
    }
  });

  test('a close for a save refused by full storage backs off past the reauth ceiling and resets once edits are saved', async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(1);
    vi.mocked(showDocumentSaveNotice).mockClear();
    vi.mocked(dismissDocumentSaveNotice).mockClear();
    try {
      pool = new ProviderPool(3, DUMMY_WS);
      const entry = pool.open('doc1');
      if (!entry) throw new Error('expected entry');
      const sendTokenSpy = vi
        .spyOn(entry.provider, 'sendToken')
        .mockImplementation(() => Promise.resolve());
      const refuse = () =>
        entry.provider.emit('close', {
          event: { code: 4205, reason: 'saves-refused-storage-full', wasClean: true },
        });

      for (const [attempt, delay] of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000].entries()) {
        refuse();
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(sendTokenSpy).toHaveBeenCalledTimes(attempt);
        await vi.advanceTimersByTimeAsync(1);
        expect(sendTokenSpy).toHaveBeenCalledTimes(attempt + 1);
      }
      expect(isDocRefusedForStorage('doc1')).toBe(false);
      expect(showDocumentSaveNotice).toHaveBeenCalledWith(
        'doc1',
        documentSavesRefusedNotice('storage-full'),
      );
      expect(dismissDocumentSaveNotice).not.toHaveBeenCalled();

      entry.provider.emit('unsyncedChanges', { number: 0 });
      expect(dismissDocumentSaveNotice).toHaveBeenCalledWith('doc1');
      refuse();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sendTokenSpy).toHaveBeenCalledTimes(7);
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  test('a transport-drop close (empty reason) never triggers a reauth', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    const sendTokenSpy = vi
      .spyOn(entry.provider, 'sendToken')
      .mockImplementation(() => Promise.resolve());

    for (let i = 0; i < 15; i++) {
      entry.provider.emit('close', { event: { code: 1006, reason: '', wasClean: false } });
      entry.provider.emit('close', { event: { code: 1006, wasClean: false } });
      await Promise.resolve();
      await Promise.resolve();
    }

    expect(sendTokenSpy).not.toHaveBeenCalled();
  });

  test('the client-minted forced close never triggers a reauth', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc1');
    if (entry?.kind !== 'active') throw new Error('expected an active entry');
    const sendTokenSpy = vi
      .spyOn(entry.provider, 'sendToken')
      .mockImplementation(() => Promise.resolve());

    for (let i = 0; i < 15; i++) {
      entry.provider.emit('close', { event: { code: 4408, reason: 'forced', wasClean: false } });
      await Promise.resolve();
      await Promise.resolve();
    }

    expect(sendTokenSpy).not.toHaveBeenCalled();
    expect(entry.serverDrivenCloseReauthAttempts).toBe(0);
  });

  test('a capacity close never triggers a reauth', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc1');
    if (entry?.kind !== 'active') throw new Error('expected an active entry');
    const sendTokenSpy = vi
      .spyOn(entry.provider, 'sendToken')
      .mockImplementation(() => Promise.resolve());

    for (let i = 0; i < 15; i++) {
      entry.provider.emit('close', {
        event: { code: 1000, reason: COLLABORATION_REJECTION.residentLimit },
      });
      await Promise.resolve();
      await Promise.resolve();
    }

    expect(sendTokenSpy).not.toHaveBeenCalled();
    expect(entry.serverDrivenCloseReauthAttempts).toBe(0);
  });

  test('a 4408 the client did not mint still reauths', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    const sendTokenSpy = vi
      .spyOn(entry.provider, 'sendToken')
      .mockImplementation(() => Promise.resolve());

    entry.provider.emit('close', {
      event: { code: 4408, reason: 'Connection Timeout', wasClean: true },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(sendTokenSpy).toHaveBeenCalledTimes(1);
  });

  test('a forced close while a mount gate is pending rejects it', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    const gate = syncPromise('doc1', entry.provider);

    entry.provider.emit('close', { event: { code: 4408, reason: 'forced', wasClean: false } });

    await expect(gate).rejects.toBeInstanceOf(PreSyncDisconnectError);
  });

  test('only an applied acknowledgement resets the server-driven-close reauth ceiling', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    const sendTokenSpy = vi
      .spyOn(entry.provider, 'sendToken')
      .mockImplementation(() => Promise.resolve());

    const fireClose = async () => {
      entry.provider.emit('close', {
        event: { code: 4205, reason: 'Reset Connection', wasClean: true },
      });
      await Promise.resolve();
      await Promise.resolve();
    };

    for (let i = 0; i < 10; i++) await fireClose();
    const afterCeiling = sendTokenSpy.mock.calls.length;
    expect(afterCeiling).toBeLessThanOrEqual(6);

    entry.provider.emit('synced', { state: true });
    await Promise.resolve();
    for (let i = 0; i < 10; i++) await fireClose();
    expect(sendTokenSpy).toHaveBeenCalledTimes(afterCeiling);

    entry.provider.emit('unsyncedChanges', { number: 0 });
    for (let i = 0; i < 10; i++) await fireClose();
    expect(sendTokenSpy.mock.calls.length).toBeGreaterThan(afterCeiling);
  });

  test('the ceiling breadcrumb is emitted exactly once no matter how many closes follow', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc1');
    if (!entry) throw new Error('expected entry');
    vi.spyOn(entry.provider, 'sendToken').mockImplementation(() => Promise.resolve());
    const warns: string[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((msg: unknown) => {
      warns.push(String(msg));
    });

    try {
      for (let i = 0; i < 20; i++) {
        entry.provider.emit('close', {
          event: { code: 4205, reason: 'Reset Connection', wasClean: true },
        });
        await Promise.resolve();
        await Promise.resolve();
      }
    } finally {
      warnSpy.mockRestore();
    }

    const ceilingWarns = warns.filter((w) =>
      w.includes('ok-provider-server-driven-close-reauth-ceiling'),
    );
    expect(ceilingWarns).toHaveLength(1);
  });
});

interface FakeContainer {
  parentElement: FakeContainer | null;
  scrollTop: number;
  children: FakeContainer[];
  appendChild(child: FakeContainer): FakeContainer;
  removeChild(child: FakeContainer): FakeContainer;
  setAttribute(key: string, value: string): void;
  style: Record<string, string>;
}

function makeFakeNode(): FakeContainer {
  const node: FakeContainer = {
    parentElement: null,
    scrollTop: 0,
    children: [],
    style: {},
    setAttribute() {},
    appendChild(child) {
      if (child.parentElement) child.parentElement.removeChild(child);
      node.children.push(child);
      child.parentElement = node;
      return child;
    },
    removeChild(child) {
      const idx = node.children.indexOf(child);
      if (idx !== -1) node.children.splice(idx, 1);
      child.parentElement = null;
      return child;
    },
  };
  return node;
}

interface OkPerfCountersShape {
  providerObserverFires: Record<string, number>;
}

function readFireCount(documentPath: string): number {
  const counters = (globalThis as { __okPerfCounters?: OkPerfCountersShape }).__okPerfCounters;
  return counters?.providerObserverFires[documentPath] ?? 0;
}

function hasFireCountEntry(documentPath: string): boolean {
  const counters = (globalThis as { __okPerfCounters?: OkPerfCountersShape }).__okPerfCounters;
  return counters !== undefined && documentPath in counters.providerObserverFires;
}

function resetFireCounts(): void {
  const counters = (globalThis as { __okPerfCounters?: OkPerfCountersShape }).__okPerfCounters;
  if (counters) counters.providerObserverFires = {};
}

describe('US-003 (cap-calibration-probes): observer-fire counter for M5', () => {
  beforeEach(() => {
    resetFireCounts();
  });
  afterEach(() => {
    pool?.dispose();
    resetFireCounts();
  });

  test('increments on REMOTE transactions (Y.applyUpdate from a peer doc)', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc-remote');
    if (!entry) throw new Error('expected entry');

    const peerDoc = new Y.Doc();
    peerDoc.getText('source').insert(0, 'hello-from-peer');
    const update = Y.encodeStateAsUpdate(peerDoc);
    Y.applyUpdate(entry.provider.document, update);

    expect(readFireCount('doc-remote')).toBeGreaterThanOrEqual(1);
  });

  test('does NOT increment on LOCAL transactions (transact)', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc-local');
    if (!entry) throw new Error('expected entry');

    entry.provider.document.transact(() => {
      entry.provider.document.getText('source').insert(0, 'local-write');
    });

    expect(readFireCount('doc-local')).toBe(0);
  });

  test('counter is per-documentPath (multiple docs tracked independently)', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const a = pool.open('doc-a');
    const b = pool.open('doc-b');
    if (!a || !b) throw new Error('expected entries');

    const peerA = new Y.Doc();
    peerA.getText('source').insert(0, 'a');
    Y.applyUpdate(a.provider.document, Y.encodeStateAsUpdate(peerA));

    const peerB = new Y.Doc();
    peerB.getText('source').insert(0, 'b');
    Y.applyUpdate(b.provider.document, Y.encodeStateAsUpdate(peerB));
    peerB.getText('source').insert(1, '2');
    Y.applyUpdate(b.provider.document, Y.encodeStateAsUpdate(peerB));

    expect(readFireCount('doc-a')).toBe(1);
    expect(readFireCount('doc-b')).toBeGreaterThanOrEqual(2);
  });

  test('counter is removed on close (pool teardown path for evict)', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc-evict');
    if (!entry) throw new Error('expected entry');
    const peer = new Y.Doc();
    peer.getText('source').insert(0, 'x');
    Y.applyUpdate(entry.provider.document, Y.encodeStateAsUpdate(peer));
    expect(hasFireCountEntry('doc-evict')).toBe(true);

    pool.close('doc-evict');

    expect(hasFireCountEntry('doc-evict')).toBe(false);
  });

  test('counter is removed on recycle (Try-Again retry path)', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc-recycle');
    if (!entry) throw new Error('expected entry');
    pool.setActive('doc-recycle');
    const peer = new Y.Doc();
    peer.getText('source').insert(0, 'y');
    Y.applyUpdate(entry.provider.document, Y.encodeStateAsUpdate(peer), entry.provider);
    entry.provider.emit('synced', { state: true });
    expect(hasFireCountEntry('doc-recycle')).toBe(true);

    pool.recycle('doc-recycle');

    expect(readFireCount('doc-recycle')).toBe(0);
  });

  test('counter is removed on dispose (pool teardown path for all entries)', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const a = pool.open('doc-disp-a');
    const b = pool.open('doc-disp-b');
    if (!a || !b) throw new Error('expected entries');
    const peer = new Y.Doc();
    peer.getText('source').insert(0, 'z');
    Y.applyUpdate(a.provider.document, Y.encodeStateAsUpdate(peer));
    Y.applyUpdate(b.provider.document, Y.encodeStateAsUpdate(peer));
    expect(hasFireCountEntry('doc-disp-a')).toBe(true);
    expect(hasFireCountEntry('doc-disp-b')).toBe(true);

    pool.dispose();

    expect(hasFireCountEntry('doc-disp-a')).toBe(false);
    expect(hasFireCountEntry('doc-disp-b')).toBe(false);
  });

  test('existing setupObservers / bridge is NOT modified (regression guard)', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc-nomod');
    if (!entry) throw new Error('expected entry');
    expect(entry.bridgeSetupFailed).toBe(false);

    const peer = new Y.Doc();
    peer.getText('source').insert(0, 'remote');
    Y.applyUpdate(entry.provider.document, Y.encodeStateAsUpdate(peer));

    expect(entry.bridgeSetupFailed).toBe(false);
    expect(readFireCount('doc-nomod')).toBeGreaterThanOrEqual(1);
  });

  test('globalThis.__okPerfCounters surface is reachable and well-shaped', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.open('doc-shape');
    const peer = new Y.Doc();
    peer.getText('source').insert(0, 'probe');
    const entry = pool.entries.get('doc-shape');
    if (!entry) throw new Error('expected entry');
    Y.applyUpdate(entry.provider.document, Y.encodeStateAsUpdate(peer));

    const counters = (globalThis as { __okPerfCounters?: OkPerfCountersShape }).__okPerfCounters;
    expect(counters).toBeDefined();
    expect(typeof counters?.providerObserverFires).toBe('object');
    expect(counters?.providerObserverFires['doc-shape']).toBeGreaterThanOrEqual(1);
  });
});

describe('ProviderPool → V2 editor cache eviction coupling (Critical #2)', () => {
  test('close() evicts both TipTap + CM cache entries before destroying the provider', async () => {
    const cacheModule = await import('./editor-cache');
    cacheModule.__resetCacheForTests();
    const fakeTipDom = makeFakeNode();
    const fakeCmDom = makeFakeNode();
    const fakeEditor = {
      editorView: { dom: fakeTipDom, scrollDOM: fakeTipDom },
      commands: { focus: vi.fn(() => {}) },
      destroy: vi.fn(() => {}),
    } as unknown as import('@tiptap/core').Editor;
    const fakeView = {
      dom: fakeCmDom,
      scrollDOM: fakeCmDom,
      focus: vi.fn(() => {}),
      destroy: vi.fn(() => {}),
    } as unknown as import('@codemirror/view').EditorView;
    const makeProv = () =>
      ({
        destroy: vi.fn(() => {}),
        document: { destroy: vi.fn(() => {}) } as unknown as import('yjs').Doc,
        awareness: null,
      }) as unknown as import('@hocuspocus/provider').HocuspocusProvider;
    const fakeYDoc = { destroy: vi.fn(() => {}) } as unknown as import('yjs').Doc;
    const fakeYText = { toString: () => '' } as unknown as import('yjs').Text;

    cacheModule.mountTiptapEditor({
      documentPath: 'doc-eviction-regression',
      container: makeFakeNode() as unknown as HTMLElement,
      factory: () => ({
        editor: fakeEditor,
        ydoc: fakeYDoc,
        ytext: fakeYText,
        provider: makeProv(),
      }),
    });
    cacheModule.mountCmEditor({
      documentPath: 'doc-eviction-regression',
      container: makeFakeNode() as unknown as HTMLElement,
      factory: () => ({
        view: fakeView,
        ydoc: fakeYDoc,
        ytext: fakeYText,
        provider: makeProv(),
        themeCompartment: new Compartment(),
        wordWrapCompartment: new Compartment(),
        placeholderCompartment: new Compartment(),
      }),
    });
    expect(cacheModule.peekTiptap('doc-eviction-regression')).toBeDefined();
    expect(cacheModule.__peekCm('doc-eviction-regression')).toBeDefined();

    pool = new ProviderPool(3, DUMMY_WS);
    cacheModule.subscribePoolEviction(pool);
    pool.open('doc-eviction-regression');
    pool.close('doc-eviction-regression');

    expect(cacheModule.peekTiptap('doc-eviction-regression')).toBeUndefined();
    expect(cacheModule.__peekCm('doc-eviction-regression')).toBeUndefined();
  });

  test('recycle() also evicts both caches (used by Try-Again retry path)', async () => {
    const cacheModule = await import('./editor-cache');
    cacheModule.__resetCacheForTests();
    const fakeTipDom = makeFakeNode();
    const fakeCmDom = makeFakeNode();
    const fakeEditor = {
      editorView: { dom: fakeTipDom, scrollDOM: fakeTipDom },
      commands: { focus: vi.fn(() => {}) },
      destroy: vi.fn(() => {}),
    } as unknown as import('@tiptap/core').Editor;
    const fakeView = {
      dom: fakeCmDom,
      scrollDOM: fakeCmDom,
      focus: vi.fn(() => {}),
      destroy: vi.fn(() => {}),
    } as unknown as import('@codemirror/view').EditorView;
    const makeProv = () =>
      ({
        destroy: vi.fn(() => {}),
        document: { destroy: vi.fn(() => {}) } as unknown as import('yjs').Doc,
        awareness: null,
      }) as unknown as import('@hocuspocus/provider').HocuspocusProvider;
    const fakeYDoc = { destroy: vi.fn(() => {}) } as unknown as import('yjs').Doc;
    const fakeYText = { toString: () => '' } as unknown as import('yjs').Text;
    cacheModule.mountTiptapEditor({
      documentPath: 'doc-recycle-regression',
      container: makeFakeNode() as unknown as HTMLElement,
      factory: () => ({
        editor: fakeEditor,
        ydoc: fakeYDoc,
        ytext: fakeYText,
        provider: makeProv(),
      }),
    });
    cacheModule.mountCmEditor({
      documentPath: 'doc-recycle-regression',
      container: makeFakeNode() as unknown as HTMLElement,
      factory: () => ({
        view: fakeView,
        ydoc: fakeYDoc,
        ytext: fakeYText,
        provider: makeProv(),
        themeCompartment: new Compartment(),
        wordWrapCompartment: new Compartment(),
        placeholderCompartment: new Compartment(),
      }),
    });

    pool = new ProviderPool(3, DUMMY_WS);
    cacheModule.subscribePoolEviction(pool);
    pool.open('doc-recycle-regression');
    pool.recycle('doc-recycle-regression');

    expect(cacheModule.peekTiptap('doc-recycle-regression')).toBeUndefined();
    expect(cacheModule.__peekCm('doc-recycle-regression')).toBeUndefined();
  });

  test('dispose() evicts all cached editors across all pool entries', async () => {
    const cacheModule = await import('./editor-cache');
    cacheModule.__resetCacheForTests();
    const makeProv = () =>
      ({
        destroy: vi.fn(() => {}),
        document: { destroy: vi.fn(() => {}) } as unknown as import('yjs').Doc,
        awareness: null,
      }) as unknown as import('@hocuspocus/provider').HocuspocusProvider;
    const makeFakeEditor = () => {
      const dom = makeFakeNode();
      return {
        editorView: { dom, scrollDOM: dom },
        commands: { focus: vi.fn(() => {}) },
        destroy: vi.fn(() => {}),
      } as unknown as import('@tiptap/core').Editor;
    };
    const fakeYText = { toString: () => '' } as unknown as import('yjs').Text;

    cacheModule.mountTiptapEditor({
      documentPath: 'dispose-a',
      container: makeFakeNode() as unknown as HTMLElement,
      factory: () => ({
        editor: makeFakeEditor(),
        ydoc: { destroy: vi.fn(() => {}) } as unknown as import('yjs').Doc,
        ytext: fakeYText,
        provider: makeProv(),
      }),
    });
    cacheModule.mountTiptapEditor({
      documentPath: 'dispose-b',
      container: makeFakeNode() as unknown as HTMLElement,
      factory: () => ({
        editor: makeFakeEditor(),
        ydoc: { destroy: vi.fn(() => {}) } as unknown as import('yjs').Doc,
        ytext: fakeYText,
        provider: makeProv(),
      }),
    });

    pool = new ProviderPool(3, DUMMY_WS);
    cacheModule.subscribePoolEviction(pool);
    pool.open('dispose-a');
    pool.open('dispose-b');
    pool.dispose();

    expect(cacheModule.peekTiptap('dispose-a')).toBeUndefined();
    expect(cacheModule.peekTiptap('dispose-b')).toBeUndefined();
  });
});

describe('ProviderPool client-persistence attachment (US-003)', () => {
  function stubPersistence(): ClientPersistenceProvider {
    return {
      whenSynced: Promise.resolve('loaded'),
      synced: true,
      destroy: vi.fn(async () => {}),
      clearData: vi.fn(async () => {}),
      flushFullState: async () => 'loaded-into-document' as const,
      storeUpdate: async () => {},
    } as ClientPersistenceProvider;
  }

  test('open() attaches a ClientPersistenceProvider to the pool entry', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    const documentPath = uniquePath();
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    const persistence = await awaitAttachedPersistence(entry);
    expect(typeof persistence.destroy).toBe('function');
    expect(typeof persistence.clearData).toBe('function');
  });

  test('open() before serverInstanceId is known leaves persistence null', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const documentPath = uniquePath();
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    expect(entry.persistence).toBeNull();
  });

  test('deferred persistence attach continues after one entry throws', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const badDoc = uniquePath('pp-deferred-throw');
      const goodDoc = uniquePath('pp-deferred-ok');
      const goodPersistence = stubPersistence();
      const persistenceFactory = vi.fn(({ documentPath }: { documentPath: string }) => {
        if (documentPath === badDoc) {
          throw new Error('idb unavailable');
        }
        return goodPersistence;
      });

      pool = new ProviderPool(3, DUMMY_WS, { persistenceFactory });
      const badEntry = pool.open(badDoc);
      const goodEntry = pool.open(goodDoc);
      if (!badEntry || !goodEntry) throw new Error('expected entries');
      expect(badEntry.persistence).toBeNull();
      expect(goodEntry.persistence).toBeNull();

      expect(() => pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID)).not.toThrow();

      await awaitAttachedPersistence(goodEntry);
      expect(goodEntry.persistence).toBe(goodPersistence);
      await waitFor(() => persistenceFactory.mock.calls.length === 2, 2_000);
      expect(persistenceFactory).toHaveBeenCalledTimes(2);
      expect(badEntry.persistence).toBeNull();
      const events = warnSpy.mock.calls.map((call) => String(call[0] ?? ''));
      expect(
        events.some((event) => event.includes('"event":"ok-client-persistence-attach-failed"')),
      ).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('re-opening the same documentPath reuses the existing persistence instance', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    const documentPath = uniquePath();
    const entry1 = pool.open(documentPath);
    if (!entry1) throw new Error('expected entry1');
    const persistence1 = await awaitAttachedPersistence(entry1);
    const entry2 = pool.open(documentPath);
    expect(entry2?.persistence).toBe(persistence1);
  });

  test('prewarm() also attaches a persistence instance', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    const documentPath = uniquePath('pp-prewarm');
    const entry = pool.prewarm(documentPath);
    if (!entry) throw new Error('expected prewarmed entry');
    await awaitAttachedPersistence(entry);
    expect(entry.persistence).not.toBeNull();
  });

  test('close() destroys the persistence before the provider', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    const documentPath = uniquePath('pp-close');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    const attached = await awaitAttachedPersistence(entry);

    const order: string[] = [];
    const persistenceSpy = vi.fn(async () => {
      order.push('persistence');
    });
    attached.destroy = persistenceSpy;

    const origProviderDestroy = entry.provider.destroy.bind(entry.provider);
    entry.provider.destroy = (() => {
      order.push('provider');
      origProviderDestroy();
    }) as typeof entry.provider.destroy;

    pool.close(documentPath);

    expect(persistenceSpy).toHaveBeenCalledTimes(1);
    expect(order[0]).toBe('persistence');
    expect(order[1]).toBe('provider');
  });

  test('recycleDisconnectedEntry destroys the persistence before the provider', async () => {
    pool = new ProviderPool(3, DUMMY_WS, { recycleDebounceMs: 50 });
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    const documentPath = uniquePath('pp-recycle');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    const attached = await awaitAttachedPersistence(entry);
    pool.setActive(documentPath);
    entry.observerCleanup = () => {};

    const order: string[] = [];
    const persistenceSpy = vi.fn(async () => {
      order.push('persistence');
    });
    attached.destroy = persistenceSpy;

    const origProviderDestroy = entry.provider.destroy.bind(entry.provider);
    entry.provider.destroy = (() => {
      order.push('provider');
      origProviderDestroy();
    }) as typeof entry.provider.destroy;

    entry.hasSynced = true;
    entry.syncState = 'synced';
    entry.provider.unsyncedChanges = 0;
    entry.provider.emit('disconnect', {
      event: { code: 1006, reason: 'server restart', wasClean: false },
    });
    await vi.waitFor(() => expect(order).toHaveLength(2), { timeout: 2_000 });

    expect(persistenceSpy).toHaveBeenCalledTimes(1);
    expect(order[0]).toBe('persistence');
    expect(order[1]).toBe('provider');
  });

  test('evictLru destroys the persistence on the evicted entry', async () => {
    pool = new ProviderPool(2, DUMMY_WS);
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    const doc1 = uniquePath('pp-evict');
    const doc2 = uniquePath('pp-evict');
    const doc3 = uniquePath('pp-evict');
    pool.open(doc1);
    pool.setActive(doc1);
    const entry2 = pool.open(doc2);
    if (!entry2) throw new Error('expected entry on doc2');
    const attached2 = await awaitAttachedPersistence(entry2);

    const destroySpy = vi.fn(async () => {});
    attached2.destroy = destroySpy;

    pool.open(doc3);

    expect(pool.has(doc2)).toBe(false);
    expect(destroySpy).toHaveBeenCalledTimes(1);
  });

  test('dispose() destroys every pool entry’s persistence', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    const doc1 = uniquePath('pp-dispose');
    const doc2 = uniquePath('pp-dispose');
    const e1 = pool.open(doc1);
    const e2 = pool.open(doc2);
    if (!e1 || !e2) throw new Error('expected entries');
    const p1 = await awaitAttachedPersistence(e1);
    const p2 = await awaitAttachedPersistence(e2);

    const spy1 = vi.fn(async () => {});
    const spy2 = vi.fn(async () => {});
    p1.destroy = spy1;
    p2.destroy = spy2;

    pool.dispose();

    expect(spy1).toHaveBeenCalledTimes(1);
    expect(spy2).toHaveBeenCalledTimes(1);
  });

  test('closeAndClearPersistence calls clearData on a pooled entry, then closes it', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    const documentPath = uniquePath('pp-rename-clear');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    const attached = await awaitAttachedPersistence(entry);

    const clearSpy = vi.fn(async () => {});
    attached.clearData = clearSpy;

    await pool.closeAndClearPersistence(documentPath);

    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(pool.has(documentPath)).toBe(false);
  });

  test('closeAndClearPersistence deletes the IDB directly when the doc is not in the pool', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId('server-rename-orphan');
    const documentPath = uniquePath('pp-rename-orphan');
    const dbName = copyName(UNKNOWN_BRANCH_SENTINEL, 'server-rename-orphan', documentPath);

    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });

    let dbs = await indexedDB.databases();
    expect(dbs.find((d) => d.name === dbName)).toBeDefined();

    expect(pool.has(documentPath)).toBe(false);
    await pool.closeAndClearPersistence(documentPath);

    dbs = await indexedDB.databases();
    expect(dbs.find((d) => d.name === dbName)).toBeUndefined();
  });

  test('closeAndClearPersistence is a no-op when serverInstanceId is unknown and doc not in pool', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const documentPath = uniquePath('pp-rename-noepoch');

    const dbName = copyName(UNKNOWN_BRANCH_SENTINEL, 'server-prior', documentPath);
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onsuccess = () => {
        req.result.close();
        resolve();
      };
      req.onerror = () => reject(req.error);
    });

    await pool.closeAndClearPersistence(documentPath);

    const dbs = await indexedDB.databases();
    expect(dbs.find((d) => d.name === dbName)).toBeDefined();

    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase(dbName);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
    });
  });

  test('rename round-trip (A→B→A) clears IDB so reopen at A starts fresh', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId('server-roundtrip');
    const nameA = uniquePath('pp-roundtrip-A');
    const nameB = uniquePath('pp-roundtrip-B');
    const dbA = copyName(UNKNOWN_BRANCH_SENTINEL, 'server-roundtrip', nameA);
    const dbB = copyName(UNKNOWN_BRANCH_SENTINEL, 'server-roundtrip', nameB);

    const entryA1 = pool.open(nameA);
    if (!entryA1) throw new Error('expected entry');
    await (await awaitAttachedPersistence(entryA1)).whenSynced;
    let dbs = await indexedDB.databases();
    expect(dbs.find((d) => d.name === dbA)).toBeDefined();

    await pool.closeAndClearPersistence(nameA);
    await pool.closeAndClearPersistence(nameB);
    dbs = await indexedDB.databases();
    expect(dbs.find((d) => d.name === dbA)).toBeUndefined();
    expect(dbs.find((d) => d.name === dbB)).toBeUndefined();

    const entryB = pool.open(nameB);
    if (!entryB) throw new Error('expected entry');
    await (await awaitAttachedPersistence(entryB)).whenSynced;
    dbs = await indexedDB.databases();
    expect(dbs.find((d) => d.name === dbB)).toBeDefined();

    await pool.closeAndClearPersistence(nameB);
    await pool.closeAndClearPersistence(nameA);
    dbs = await indexedDB.databases();
    expect(dbs.find((d) => d.name === dbA)).toBeUndefined();
    expect(dbs.find((d) => d.name === dbB)).toBeUndefined();

    const entryA2 = pool.open(nameA);
    if (!entryA2) throw new Error('expected entry');
    await (await awaitAttachedPersistence(entryA2)).whenSynced;
    dbs = await indexedDB.databases();
    expect(dbs.find((d) => d.name === dbA)).toBeDefined();
  });

  test('server-instance-mismatch calls clearData on every entry before destroying', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId('server-old');
    const doc1 = uniquePath('pp-mismatch');
    const doc2 = uniquePath('pp-mismatch');
    const e1 = pool.open(doc1);
    const e2 = pool.open(doc2);
    if (!e1 || !e2) throw new Error('expected entries');
    const p1 = await awaitAttachedPersistence(e1);
    const p2 = await awaitAttachedPersistence(e2);
    pool.setActive(doc1);
    e1.observerCleanup = () => {};

    const clearSpy1 = vi.fn(async () => {});
    const clearSpy2 = vi.fn(async () => {});
    p1.clearData = clearSpy1;
    p2.clearData = clearSpy2;

    e1.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
    await pool.awaitMismatchSettled();

    expect(clearSpy1).toHaveBeenCalledTimes(1);
    expect(clearSpy2).toHaveBeenCalledTimes(1);
    expect(pool.has(doc2)).toBe(false);
    expect(pool.has(doc1)).toBe(true);
  });

  test('server-instance-mismatch with partial clearData failure recycles cleared entries only', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId('server-old');
    const doc1 = uniquePath('pp-partial-ok');
    const doc2 = uniquePath('pp-partial-fail');
    const doc3 = uniquePath('pp-partial-ok2');
    const e1 = pool.open(doc1);
    const e2 = pool.open(doc2);
    const e3 = pool.open(doc3);
    if (!e1 || !e2 || !e3) {
      throw new Error('expected entries');
    }
    const p1 = await awaitAttachedPersistence(e1);
    const p2 = await awaitAttachedPersistence(e2);
    const p3 = await awaitAttachedPersistence(e3);
    pool.setActive(doc1);
    e1.observerCleanup = () => {};
    e2.observerCleanup = () => {};
    e3.observerCleanup = () => {};

    const preProvider1 = e1.provider;
    const preProvider2 = e2.provider;
    const preProvider3 = e3.provider;

    const clearOk1 = vi.fn(async () => {});
    const clearFail = vi.fn(() => Promise.reject(new Error('idb-clear-blocked')));
    const clearOk2 = vi.fn(async () => {});
    p1.clearData = clearOk1;
    p2.clearData = clearFail;
    p3.clearData = clearOk2;

    e1.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
    await pool.awaitMismatchSettled();

    expect(clearOk1).toHaveBeenCalledTimes(1);
    expect(clearFail).toHaveBeenCalledTimes(1);
    expect(clearOk2).toHaveBeenCalledTimes(1);

    const post1 = pool.entries.get(doc1);
    if (post1?.kind !== 'active') throw new Error('expected active doc1 post-recycle');
    expect(post1.provider).not.toBe(preProvider1);

    expect(pool.has(doc3)).toBe(false);

    const post2 = pool.entries.get(doc2);
    if (post2?.kind !== 'active') throw new Error('expected active doc2 still in pool');
    expect(post2.provider).toBe(preProvider2);
    void preProvider3;
  });

  test('partial clearData with timeout preserves timeout reason after active reconnect syncs', async () => {
    pool = new ProviderPool(3, DUMMY_WS, { clearDataTimeoutMs: 15 });
    pool.setExpectedServerInstanceId('server-old');
    const docActive = uniquePath('pp-partial-timeout-active');
    const docHung = uniquePath('pp-partial-timeout-hung');
    const ea = pool.open(docActive);
    const eb = pool.open(docHung);
    if (!ea || !eb) {
      throw new Error('expected entries');
    }
    const pa = await awaitAttachedPersistence(ea);
    const pb = await awaitAttachedPersistence(eb);
    pool.setActive(docActive);
    ea.observerCleanup = () => {};
    eb.observerCleanup = () => {};

    pa.clearData = vi.fn(async () => {});
    pb.clearData = vi.fn(() => new Promise<void>(() => {}));

    ea.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
    await pool.awaitMismatchSettled();

    const postActive = pool.entries.get(docActive);
    if (postActive?.kind !== 'active') throw new Error('expected active doc post-recycle');
    expect(pool.getServerRestartRecoveryState()).toMatchObject({
      kind: 'recovering',
      phase: 'reconnecting',
      documentPaths: [docActive],
      failedPaths: [docHung],
      clearFailureReason: 'clear-data-timeout',
    });

    postActive.provider.emit('synced', { state: true });

    expect(pool.getServerRestartRecoveryState()).toMatchObject({
      kind: 'failed',
      reason: 'clear-data-timeout',
      documentPaths: [docHung],
      failedPaths: [docHung],
    });
  });

  describe('pendingClears dedup + deferred-attach', () => {
    interface ControllableStub {
      stub: ClientPersistenceProvider;
      clearSpy: ReturnType<typeof vi.fn>;
    }

    function makeControllableStub(clearImpl: () => Promise<void>): ControllableStub {
      const clearSpy = vi.fn(clearImpl);
      const stub = {
        whenSynced: Promise.resolve('loaded'),
        synced: true,
        destroy: vi.fn(async () => {}),
        clearData: clearSpy,
        storeUpdate: async () => {},
        flushFullState: async () => 'loaded-into-document' as const,
      } as unknown as ClientPersistenceProvider;
      return { stub, clearSpy };
    }

    test('closeAndClearPersistence dedups concurrent calls via in-flight reuse', async () => {
      let resolveClear: () => void = () => {};
      const { stub, clearSpy } = makeControllableStub(() => {
        const { promise, resolve } = Promise.withResolvers<void>();
        resolveClear = resolve;
        return promise;
      });
      const persistenceFactory = vi.fn(() => stub);
      const deleteDbSpy = vi.spyOn(indexedDB, 'deleteDatabase');

      pool = new ProviderPool(3, DUMMY_WS, { persistenceFactory, clearDataTimeoutMs: 30_000 });
      pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
      const documentPath = uniquePath('pp-pending-clears-dedup');
      const entry = pool.open(documentPath);
      if (!entry) throw new Error('expected entry');
      await awaitAttachedPersistence(entry);

      const deleteDbCallsBefore = deleteDbSpy.mock.calls.length;
      const call1 = pool.closeAndClearPersistence(documentPath);
      const call2 = pool.closeAndClearPersistence(documentPath);
      await vi.waitFor(() => expect(clearSpy).toHaveBeenCalledTimes(1));

      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect(deleteDbSpy.mock.calls.length).toBe(deleteDbCallsBefore);

      resolveClear();
      await Promise.all([call1, call2]);
      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect(deleteDbSpy.mock.calls.length).toBe(deleteDbCallsBefore);
    });

    test('deferred persistence attach: pool.open during in-flight clear leaves persistence null synchronously, attaches once clear resolves', async () => {
      let resolveClear: () => void = () => {};
      const cleared = makeControllableStub(() => {
        const { promise, resolve } = Promise.withResolvers<void>();
        resolveClear = resolve;
        return promise;
      });
      const fresh = makeControllableStub(async () => {});
      let callCount = 0;
      const persistenceFactory = vi.fn(() => {
        callCount += 1;
        return callCount === 1 ? cleared.stub : fresh.stub;
      });

      pool = new ProviderPool(3, DUMMY_WS, { persistenceFactory, clearDataTimeoutMs: 30_000 });
      pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
      const documentPath = uniquePath('pp-pending-clears-defer-success');

      const entry1 = pool.open(documentPath);
      if (!entry1) throw new Error('expected entry1');
      await awaitAttachedPersistence(entry1);

      const clearPromise = pool.closeAndClearPersistence(documentPath);
      await vi.waitFor(() => expect(pool.peek(documentPath)).toBeNull());

      const entry2 = pool.open(documentPath);
      if (!entry2) throw new Error('expected entry2');
      expect(entry2.persistence).toBeNull();

      resolveClear();
      await clearPromise;
      await waitFor(() => entry2.persistence !== null, 2_000);
      expect(entry2.persistence).toBe(fresh.stub);
    });

    test('deferred persistence attach skipped on pending-clear-failed (structured warn fires, persistence stays null)', async () => {
      let rejectClear: (err: Error) => void = () => {};
      const cleared = makeControllableStub(() => {
        const { promise, reject } = Promise.withResolvers<void>();
        rejectClear = reject;
        return promise;
      });
      const persistenceFactory = vi.fn(() => cleared.stub);

      pool = new ProviderPool(3, DUMMY_WS, { persistenceFactory, clearDataTimeoutMs: 30_000 });
      pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
      const documentPath = uniquePath('pp-pending-clears-defer-fail');

      const entry1 = pool.open(documentPath);
      if (!entry1) throw new Error('expected entry1');
      await awaitAttachedPersistence(entry1);
      const clearPromise = pool.closeAndClearPersistence(documentPath);
      await vi.waitFor(() => expect(pool.peek(documentPath)).toBeNull());

      const entry2 = pool.open(documentPath);
      if (!entry2) throw new Error('expected entry2');
      expect(entry2.persistence).toBeNull();

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        rejectClear(new Error('idb-clear-blocked'));
        await clearPromise;
        await wait(0);

        const skippedWarn = warnSpy.mock.calls
          .map((call) => String(call[0] ?? ''))
          .find((s) => s.includes('"event":"ok-pool-deferred-persistence-attach-skipped"'));
        expect(skippedWarn).toBeDefined();
        expect(skippedWarn).toContain('"reason":"pending-clear-failed"');
        expect(entry2.persistence).toBeNull();
      } finally {
        warnSpy.mockRestore();
      }
    });

    test('dispose() clears pendingClears tracking so the deferred-attach .then never reattaches', async () => {
      let resolveClear: () => void = () => {};
      const cleared = makeControllableStub(() => {
        const { promise, resolve } = Promise.withResolvers<void>();
        resolveClear = resolve;
        return promise;
      });
      const fresh = makeControllableStub(async () => {});
      let callCount = 0;
      const persistenceFactory = vi.fn(() => {
        callCount += 1;
        return callCount === 1 ? cleared.stub : fresh.stub;
      });

      pool = new ProviderPool(3, DUMMY_WS, { persistenceFactory, clearDataTimeoutMs: 30_000 });
      pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
      const documentPath = uniquePath('pp-pending-clears-dispose');
      const entry1 = pool.open(documentPath);
      if (!entry1) throw new Error('expected entry1');
      await awaitAttachedPersistence(entry1);

      const clearPromise = pool.closeAndClearPersistence(documentPath);
      await vi.waitFor(() => expect(pool.peek(documentPath)).toBeNull());
      const entry2 = pool.open(documentPath);
      if (!entry2) throw new Error('expected entry2');
      expect(entry2.persistence).toBeNull();

      pool.dispose();
      resolveClear();
      await clearPromise;
      await wait(0);

      expect(persistenceFactory).toHaveBeenCalledTimes(1);
      expect(entry2.persistence).toBeNull();
    });

    test('Promise.all batch over closeAndClearPersistence resolves even when one inner clearData rejects', async () => {
      const ok1 = makeControllableStub(async () => {});
      const fail = makeControllableStub(() => Promise.reject(new Error('idb-failed')));
      const ok2 = makeControllableStub(async () => {});
      const stubs = [ok1.stub, fail.stub, ok2.stub];
      let idx = 0;
      const persistenceFactory = vi.fn(() => {
        const s = stubs[idx];
        idx += 1;
        return s;
      });

      pool = new ProviderPool(3, DUMMY_WS, { persistenceFactory });
      pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
      const docs = [
        uniquePath('pp-swallow-ok1'),
        uniquePath('pp-swallow-fail'),
        uniquePath('pp-swallow-ok2'),
      ];
      for (const d of docs) {
        const entry = pool.open(d);
        if (!entry) throw new Error('expected entry');
        await awaitAttachedPersistence(entry);
      }

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        await Promise.all(docs.map((d) => pool.closeAndClearPersistence(d)));
        expect(ok1.clearSpy).toHaveBeenCalledTimes(1);
        expect(fail.clearSpy).toHaveBeenCalledTimes(1);
        expect(ok2.clearSpy).toHaveBeenCalledTimes(1);
      } finally {
        warnSpy.mockRestore();
      }
    });

    test('non-concurrent reopen after a failed clear retries the IDB clear before attaching fresh persistence', async () => {
      const failedStub = makeControllableStub(() => Promise.reject(new Error('idb-blocked')));
      const freshStub = makeControllableStub(async () => {});
      let factoryCallCount = 0;
      const persistenceFactory = vi.fn(() => {
        factoryCallCount += 1;
        return factoryCallCount === 1 ? failedStub.stub : freshStub.stub;
      });

      pool = new ProviderPool(3, DUMMY_WS, { persistenceFactory, clearDataTimeoutMs: 30_000 });
      pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
      const documentPath = uniquePath('pp-clearfail-retry');

      const entry1 = pool.open(documentPath);
      if (!entry1) throw new Error('expected entry1');
      await awaitAttachedPersistence(entry1);

      const deleteDbSpy = vi.spyOn(indexedDB, 'deleteDatabase');
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const baselineDeleteCalls = deleteDbSpy.mock.calls.length;

        await pool.closeAndClearPersistence(documentPath);
        await wait(0);

        const entry2 = pool.open(documentPath);
        if (!entry2) throw new Error('expected entry2');

        expect(entry2.persistence).toBeNull();

        const retryDbName = copyName(
          UNKNOWN_BRANCH_SENTINEL,
          TEST_SERVER_INSTANCE_ID,
          documentPath,
        );
        await vi.waitFor(() =>
          expect(deleteDbSpy.mock.calls.length).toBeGreaterThan(baselineDeleteCalls),
        );
        expect(deleteDbSpy.mock.calls.some((call) => call[0] === retryDbName)).toBe(true);

        const attached = await waitFor(() => entry2.persistence !== null, 2_000);
        expect(attached).toBe(true);
        expect(entry2.persistence).toBe(freshStub.stub);
      } finally {
        warnSpy.mockRestore();
        deleteDbSpy.mockRestore();
      }
    });
  });
});

describe('ProviderPool buffer-and-replay (US-004)', () => {
  test('captures the last server-synced state vector on every synced event', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open(uniquePath('pp-sv'));
    if (!entry) throw new Error('expected entry');
    entry.observerCleanup = () => {};
    expect(entry.lastServerSyncedSV).toBeNull();

    entry.provider.emit('synced', { state: true });
    expect(entry.lastServerSyncedSV).toBeInstanceOf(Uint8Array);
  });

  test('TAB_REPLAY_ORIGIN is a stable frozen object', async () => {
    const mod = await import('./provider-pool');
    expect(mod.TAB_REPLAY_ORIGIN.kind).toBe('tab-replay');
    expect(Object.isFrozen(mod.TAB_REPLAY_ORIGIN)).toBe(true);
  });
});

describe('ProviderPool observeDiskAck (disk-ack watermark)', () => {
  test('advances lastDiskAckedSV on the active entry', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const documentPath = uniquePath('pp-dack');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    expect(entry.lastDiskAckedSV).toBeNull();

    const sv = new Uint8Array([0x01, 0x02, 0x03, 0x04]);
    pool.observeDiskAck(documentPath, sv);
    expect(entry.lastDiskAckedSV).toBe(sv);
  });

  test('advances on subsequent observe with a strictly-newer SV', async () => {
    const Y = await import('yjs');
    pool = new ProviderPool(3, DUMMY_WS);
    const documentPath = uniquePath('pp-dack');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');

    const doc = new Y.Doc();
    doc.getText('t').insert(0, 'A');
    const svAfterA = Y.encodeStateVector(doc);
    doc.getText('t').insert(1, 'B');
    const svAfterAB = Y.encodeStateVector(doc);
    doc.destroy();

    pool.observeDiskAck(documentPath, svAfterA);
    pool.observeDiskAck(documentPath, svAfterAB);
    expect(entry.lastDiskAckedSV).toEqual(svAfterAB);
  });

  test('does NOT regress on out-of-order observe with a strictly-older SV', async () => {
    const Y = await import('yjs');
    pool = new ProviderPool(3, DUMMY_WS);
    const documentPath = uniquePath('pp-dack');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');

    const doc = new Y.Doc();
    doc.getText('t').insert(0, 'A');
    const svAfterA = Y.encodeStateVector(doc);
    doc.getText('t').insert(1, 'B');
    const svAfterAB = Y.encodeStateVector(doc);
    doc.destroy();

    pool.observeDiskAck(documentPath, svAfterAB);
    pool.observeDiskAck(documentPath, svAfterA);
    expect(entry.lastDiskAckedSV).toEqual(svAfterAB);
  });

  test('no-op when entry does not exist for documentPath', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    expect(() => {
      pool.observeDiskAck('nonexistent-doc', new Uint8Array([1, 2, 3]));
    }).not.toThrow();
  });

  test('no-op when entry has been removed from the pool', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const documentPath = uniquePath('pp-dack');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    const initialSV = Y.encodeStateVector(entry.provider.document);
    pool.observeDiskAck(documentPath, initialSV);

    pool.close(documentPath);
    pool.observeDiskAck(documentPath, new Uint8Array([0xcd]));
    const fresh = pool.open(documentPath);
    if (!fresh) throw new Error('expected fresh entry');
    expect(fresh.lastDiskAckedSV).toBeNull();
  });
});

describe('ProviderPool observeDiskAckBatch (missed-frame recovery)', () => {
  test('updates lastDiskAckedSV for every doc named in the batch', async () => {
    const Y = await import('yjs');
    pool = new ProviderPool(3, DUMMY_WS);
    const docA = uniquePath('pp-batch');
    const docB = uniquePath('pp-batch');
    const entryA = pool.open(docA);
    const entryB = pool.open(docB);
    if (!entryA || !entryB) throw new Error('expected entries');

    const yDocA = new Y.Doc();
    yDocA.getText('t').insert(0, 'A');
    const svA = Y.encodeStateVector(yDocA);
    yDocA.destroy();
    const yDocB = new Y.Doc();
    yDocB.getText('t').insert(0, 'BB');
    const svB = Y.encodeStateVector(yDocB);
    yDocB.destroy();

    pool.observeDiskAckBatch({ [docA]: svA, [docB]: svB });

    expect(entryA.lastDiskAckedSV).toEqual(svA);
    expect(entryB.lastDiskAckedSV).toEqual(svB);
  });

  test('silently ignores docs in the batch that the pool does not have open', async () => {
    const Y = await import('yjs');
    pool = new ProviderPool(3, DUMMY_WS);
    const docA = uniquePath('pp-batch');
    const entryA = pool.open(docA);
    if (!entryA) throw new Error('expected entry');

    const yDoc = new Y.Doc();
    yDoc.getText('t').insert(0, 'X');
    const sv = Y.encodeStateVector(yDoc);
    yDoc.destroy();

    expect(() => {
      pool.observeDiskAckBatch({
        [docA]: sv,
        'nonexistent-doc': sv,
      });
    }).not.toThrow();
    expect(entryA.lastDiskAckedSV).toEqual(sv);
  });

  test('empty batch is a no-op', async () => {
    const Y = await import('yjs');
    pool = new ProviderPool(3, DUMMY_WS);
    const docA = uniquePath('pp-batch');
    const entryA = pool.open(docA);
    if (!entryA) throw new Error('expected entry');

    const yDoc = new Y.Doc();
    yDoc.getText('t').insert(0, 'A');
    const sv = Y.encodeStateVector(yDoc);
    yDoc.destroy();
    pool.observeDiskAck(docA, sv);

    pool.observeDiskAckBatch({});
    expect(entryA.lastDiskAckedSV).toEqual(sv);
  });

  test('advances a stale lastDiskAckedSV when the batch carries a strictly-newer SV', async () => {
    const Y = await import('yjs');
    pool = new ProviderPool(3, DUMMY_WS);
    const docA = uniquePath('pp-batch');
    const entryA = pool.open(docA);
    if (!entryA) throw new Error('expected entry');

    const yDoc = new Y.Doc();
    yDoc.getText('t').insert(0, 'A');
    const stale = Y.encodeStateVector(yDoc);
    yDoc.getText('t').insert(1, 'B');
    const fresh = Y.encodeStateVector(yDoc);
    yDoc.destroy();

    pool.observeDiskAck(docA, stale);
    pool.observeDiskAckBatch({ [docA]: fresh });
    expect(entryA.lastDiskAckedSV).toEqual(fresh);
  });

  test('does NOT regress a current lastDiskAckedSV when the batch carries an older SV', async () => {
    const Y = await import('yjs');
    pool = new ProviderPool(3, DUMMY_WS);
    const docA = uniquePath('pp-batch');
    const entryA = pool.open(docA);
    if (!entryA) throw new Error('expected entry');

    const yDoc = new Y.Doc();
    yDoc.getText('t').insert(0, 'A');
    const olderSV = Y.encodeStateVector(yDoc);
    yDoc.getText('t').insert(1, 'B');
    const newerSV = Y.encodeStateVector(yDoc);
    yDoc.destroy();

    pool.observeDiskAck(docA, newerSV);
    pool.observeDiskAckBatch({ [docA]: olderSV });
    expect(entryA.lastDiskAckedSV).toEqual(newerSV);
  });
});

describe('ProviderPool handleServerInstanceMismatch baseline-selection', () => {
  test('handleServerInstanceMismatch uses lastDiskAckedSV when present', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      pool = new ProviderPool(3, DUMMY_WS);
      pool.setExpectedServerInstanceId('server-old');
      const documentPath = uniquePath('pp-baseline');
      const entry = pool.open(documentPath);
      if (!entry) throw new Error('expected entry');
      pool.setActive(documentPath);
      entry.observerCleanup = () => {};
      const doc = entry.provider.document;

      const Y = await import('yjs');
      const cp = await import('./client-persistence');
      entry.provider.document.getText('source').insert(0, 'AAA');
      const svAfterAAA = cp.captureStateVector(entry.provider.document);
      entry.provider.document.getText('source').insert(3, 'BBB');
      const svAfterAAABBB = cp.captureStateVector(entry.provider.document);
      entry.provider.document.getText('source').insert(6, 'CCC');

      entry.lastDiskAckedSV = svAfterAAA;
      entry.lastServerSyncedSV = svAfterAAABBB;

      entry.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
      await pool.awaitMismatchSettled();

      const noBaselineSkipped = warnSpy.mock.calls.filter(([first]) => {
        if (typeof first !== 'string') return false;
        try {
          return JSON.parse(first).event === 'ok-buffer-replay-skipped-no-baseline';
        } catch {
          return false;
        }
      }).length;

      const buffered = pool.__test_getBufferedUpdate(documentPath);
      if (!buffered) throw new Error('expected buffered update for active doc');

      expect(noBaselineSkipped).toBe(0);

      const expected = Y.encodeStateAsUpdate(doc, svAfterAAA);
      expect(buffered).toEqual(expected);

      const wrong = Y.encodeStateAsUpdate(doc, svAfterAAABBB);
      expect(buffered.byteLength).toBeGreaterThan(wrong.byteLength);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('handleServerInstanceMismatch falls back to lastServerSyncedSV when lastDiskAckedSV is null', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId('server-old');
    const documentPath = uniquePath('pp-baseline');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    pool.setActive(documentPath);
    entry.observerCleanup = () => {};
    const doc = entry.provider.document;

    const Y = await import('yjs');
    const cp = await import('./client-persistence');
    entry.provider.document.getText('source').insert(0, 'AAA');
    const svAfterAAA = cp.captureStateVector(entry.provider.document);
    entry.provider.document.getText('source').insert(3, 'BBB');

    entry.lastServerSyncedSV = svAfterAAA;
    expect(entry.lastDiskAckedSV).toBeNull();

    entry.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
    await pool.awaitMismatchSettled();

    const buffered = pool.__test_getBufferedUpdate(documentPath);
    if (!buffered) throw new Error('expected buffered update');

    const expected = Y.encodeStateAsUpdate(doc, svAfterAAA);
    expect(buffered).toEqual(expected);
  });

  test('handleServerInstanceMismatch skips buffer replay when both watermark SVs are null', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      pool = new ProviderPool(3, DUMMY_WS);
      pool.setExpectedServerInstanceId('server-old');
      const documentPath = uniquePath('pp-baseline');
      const entry = pool.open(documentPath);
      if (!entry) throw new Error('expected entry');
      pool.setActive(documentPath);

      entry.provider.document.getText('source').insert(0, 'unacked content');
      expect(entry.lastServerSyncedSV).toBeNull();
      expect(entry.lastDiskAckedSV).toBeNull();

      entry.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
      await pool.awaitMismatchSettled();

      expect(pool.__test_getBufferedUpdate(documentPath)).toBeUndefined();

      const noBaselineCalls = warnSpy.mock.calls.filter(([first]) => {
        if (typeof first !== 'string') return false;
        try {
          return JSON.parse(first).event === 'ok-buffer-replay-skipped-no-baseline';
        } catch {
          return false;
        }
      });
      expect(noBaselineCalls.length).toBe(1);
      const firstArg = noBaselineCalls[0]?.[0];
      expect(typeof firstArg).toBe('string');
      const payload = JSON.parse(firstArg) as {
        event: string;
        documentPath: string;
        branch: string;
        serverInstanceId: string;
        reason: string;
      };
      expect(payload.event).toBe('ok-buffer-replay-skipped-no-baseline');
      expect(payload.documentPath).toBe(documentPath);
      expect(payload.branch).toBe(UNKNOWN_BRANCH_SENTINEL);
      expect(payload.serverInstanceId).toBe('server-old');
      expect(payload.reason).toBe('no-disk-ack-or-server-sync-vector');
      expect(new Set(Object.keys(payload))).toEqual(
        new Set(['event', 'documentPath', 'branch', 'serverInstanceId', 'reason']),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('ProviderPool structured mismatch telemetry', () => {
  test('replay applies corrupt buffer emits ok-buffer-replay-failed with bounded fields', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      pool = new ProviderPool(3, DUMMY_WS);
      pool.setExpectedServerInstanceId('epoch-replay-telemetry');
      const documentPath = uniquePath('replay-flush');
      const entry = pool.open(documentPath);
      if (!entry) throw new Error('expected entry');
      await awaitAttachedPersistence(entry);
      pool.setActive(documentPath);
      entry.observerCleanup = () => {};

      const cp = await import('./client-persistence');
      entry.provider.document.getText('source').insert(0, 'R');
      const svDisk = cp.captureStateVector(entry.provider.document);
      entry.lastDiskAckedSV = svDisk;

      entry.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
      await pool.awaitMismatchSettled();

      const neo = pool.entries.get(documentPath);
      if (neo?.kind !== 'active') throw new Error('expected recycled active entry');

      neo.observerCleanup = () => {};
      pool.__test_seedBufferedUpdate(documentPath, new Uint8Array([255, 0, 254]));
      neo.provider.emit('synced', { state: true });

      await vi.waitFor(
        () =>
          expect(
            warnSpy.mock.calls.some(
              ([first]) => typeof first === 'string' && first.includes('ok-buffer-replay-failed'),
            ),
          ).toBe(true),
        { timeout: 2_000 },
      );

      const replayFailedCalls = warnSpy.mock.calls
        .map((c) => c[0])
        .filter((first): first is string => typeof first === 'string')
        .filter((first) => {
          try {
            return JSON.parse(first).event === 'ok-buffer-replay-failed';
          } catch {
            return false;
          }
        });
      expect(replayFailedCalls.length).toBe(1);
      const payload = JSON.parse(replayFailedCalls[0] ?? '{}') as {
        event: string;
        documentPath: string;
        branch: string;
        serverInstanceId?: string;
        replayByteLength: number;
        errorName: string;
        errorMessage: string;
      };
      expect(payload.event).toBe('ok-buffer-replay-failed');
      expect(payload.documentPath).toBe(documentPath);
      expect(payload.branch).toBe(UNKNOWN_BRANCH_SENTINEL);
      expect(payload.serverInstanceId).toBe('epoch-replay-telemetry');
      expect(payload.replayByteLength).toBe(3);
      expect(typeof payload.errorName).toBe('string');
      expect(typeof payload.errorMessage).toBe('string');
      expect(new Set(Object.keys(payload))).toEqual(
        new Set([
          'event',
          'documentPath',
          'branch',
          'serverInstanceId',
          'replayByteLength',
          'errorName',
          'errorMessage',
        ]),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('epoch mismatch envelope uses active doc plus branch and stale instance claim', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      pool = new ProviderPool(3, DUMMY_WS);
      pool.setExpectedServerInstanceId('stale-epoch-telemetry');
      const documentPath = uniquePath('epoch-msg');
      const entry = pool.open(documentPath);
      if (!entry) throw new Error('expected entry');
      pool.setActive(documentPath);

      entry.provider.emit('authenticationFailed', { reason: 'server-instance-mismatch' });
      await pool.awaitMismatchSettled();

      const epochCalls = warnSpy.mock.calls
        .map((c) => c[0])
        .filter((first): first is string => typeof first === 'string')
        .filter((first) => {
          try {
            return JSON.parse(first).event === 'ok-client-cache-epoch-mismatch';
          } catch {
            return false;
          }
        });
      expect(epochCalls.length).toBe(1);
      const payload = JSON.parse(epochCalls[0] ?? '{}') as {
        event: string;
        documentPath: string;
        branch: string;
        serverInstanceId: string;
      };
      expect(payload.documentPath).toBe(documentPath);
      expect(payload.branch).toBe(UNKNOWN_BRANCH_SENTINEL);
      expect(payload.serverInstanceId).toBe('stale-epoch-telemetry');
      expect(new Set(Object.keys(payload))).toEqual(
        new Set(['event', 'documentPath', 'branch', 'serverInstanceId']),
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('recovery state machine never reports blocked-suspicious-write labels', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const snapshot = JSON.stringify(pool.getServerRestartRecoveryState());
    expect(snapshot).not.toContain('blocked-suspicious-write');
    expect(snapshot).not.toContain('blocked_suspicious_write');
  });
});

describe('ProviderPool provider-open gating', () => {
  test('whenServerInstanceKnown resolves immediately when id is already cached', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    expect(await pool.whenServerInstanceKnown()).toBe(TEST_SERVER_INSTANCE_ID);
  });

  test('whenServerInstanceKnown returns the same pending promise for concurrent callers', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const p1 = pool.whenServerInstanceKnown();
    const p2 = pool.whenServerInstanceKnown();
    expect(p1).toBe(p2);
  });

  test('whenServerInstanceKnown resolves once setExpectedServerInstanceId lands a non-null id', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const pending = pool.whenServerInstanceKnown();
    pool.setExpectedServerInstanceId('server-cold-boot');
    expect(await pending).toBe('server-cold-boot');
  });

  test('setExpectedServerInstanceId(null) does not reject pending whenServerInstanceKnown', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const pending = pool.whenServerInstanceKnown();
    pool.setExpectedServerInstanceId(null);
    pool.setExpectedServerInstanceId('server-after-null');
    expect(await pending).toBe('server-after-null');
  });

  test('a previously-resolved whenServerInstanceKnown promise is not re-resolved on a later id change', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId('server-first');
    const resolved = await pool.whenServerInstanceKnown();
    expect(resolved).toBe('server-first');
    pool.setExpectedServerInstanceId('server-second');
    expect(await pool.whenServerInstanceKnown()).toBe('server-second');
    expect(resolved).toBe('server-first');
  });

  test('open() before serverInstanceId is known does not construct a stale-shape IDB database', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const documentPath = uniquePath('pp-cold-boot');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    expect(entry.persistence).toBeNull();
    expect(entry.kind).toBe('active');

    if (typeof indexedDB !== 'undefined') {
      const dbs = await indexedDB.databases();
      expect(
        dbs.find((d) => d.name === copyName(UNKNOWN_BRANCH_SENTINEL, '', documentPath)),
      ).toBeUndefined();
    }
  });

  test('setExpectedServerInstanceId retroactively attaches persistence with the new-shape DB name', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const docA = uniquePath('pp-retro');
    const docB = uniquePath('pp-retro');
    const entryA = pool.open(docA);
    const entryB = pool.open(docB);
    if (!entryA || !entryB) throw new Error('expected entries');
    expect(entryA.persistence).toBeNull();
    expect(entryB.persistence).toBeNull();

    pool.setExpectedServerInstanceId('server-retro-attach');

    if (entryA.kind !== 'active' || entryB.kind !== 'active') {
      throw new Error('expected entries to remain active');
    }
    await awaitAttachedPersistence(entryA);
    await awaitAttachedPersistence(entryB);
    expect(entryA.persistence).not.toBeNull();
    expect(entryB.persistence).not.toBeNull();
    expect(typeof entryA.persistence?.destroy).toBe('function');
    expect(typeof entryA.persistence?.clearData).toBe('function');

    if (typeof indexedDB !== 'undefined') {
      await entryA.persistence?.whenSynced;
      await entryB.persistence?.whenSynced;
      const dbs = await indexedDB.databases();
      const names = new Set(dbs.map((d) => d.name).filter((n): n is string => n !== undefined));
      expect(names.has(copyName(UNKNOWN_BRANCH_SENTINEL, 'server-retro-attach', docA))).toBe(true);
      expect(names.has(copyName(UNKNOWN_BRANCH_SENTINEL, 'server-retro-attach', docB))).toBe(true);
      expect(names.has(copyName(UNKNOWN_BRANCH_SENTINEL, '', docA))).toBe(false);
    }
  });

  test('re-observing the live epoch leaves already-attached persistence alone', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId('server-warm');
    const documentPath = uniquePath('pp-warm');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    const persistenceBefore = await awaitAttachedPersistence(entry);

    pool.setExpectedServerInstanceId('server-warm');
    await wait(20);
    if (entry.kind !== 'active') throw new Error('expected entry to remain active');
    expect(entry.persistence).toBe(persistenceBefore);
  });

  test('observing a rotated epoch recycles the entry onto fresh persistence', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId('server-warm');
    const documentPath = uniquePath('pp-rotate');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    const persistenceBefore = await awaitAttachedPersistence(entry);

    pool.setExpectedServerInstanceId('server-warm-update');
    await pool.awaitMismatchSettled();

    const replaced = pool.entries.get(documentPath);
    expect(replaced?.provider).not.toBe(entry.provider);
    if (replaced !== undefined && replaced.kind === 'active' && replaced.persistence !== null) {
      expect(replaced.persistence).not.toBe(persistenceBefore);
    }
  });

  test('setExpectedServerInstanceId(null) does not detach already-attached persistence', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    pool.setExpectedServerInstanceId('server-warm');
    const documentPath = uniquePath('pp-no-detach');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('expected entry');
    const persistenceBefore = await awaitAttachedPersistence(entry);

    pool.setExpectedServerInstanceId(null);
    await wait(20);
    if (entry.kind !== 'active') throw new Error('expected entry to remain active');
    expect(entry.persistence).toBe(persistenceBefore);
  });

  test('dispose() drops the pending whenServerInstanceKnown handle', async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const pending = pool.whenServerInstanceKnown();
    pool.dispose();

    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await wait(10);
    expect(settled).toBe(false);

    pool = new ProviderPool(3, DUMMY_WS);
  });
});

describe('ProviderPool authenticationFailed: rename-redirect / doc-deleted', () => {
  const emit = (entry: { provider: unknown }, reason: string) => {
    (entry.provider as { emit: (e: string, p: unknown) => void }).emit('authenticationFailed', {
      reason,
    });
  };

  test("'rename-redirect:foo' parses payload and invokes onRenameRedirect", () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const calls: {
      fromDocumentPath: string;
      toDocumentPath: string;
      hadOpenProvider: boolean;
      hadSynced: boolean;
    }[] = [];
    pool.setOnRenameRedirect((args) => calls.push(args));
    const entry = pool.open('doc-from');
    if (!entry) throw new Error('expected entry');
    emit(entry, 'rename-redirect:doc-to');
    expect(calls).toEqual([
      {
        fromDocumentPath: 'doc-from',
        toDocumentPath: 'doc-to',
        hadOpenProvider: true,
        hadSynced: false,
      },
    ]);
  });

  test('a rename-redirect for a page that had loaded reports that it had synced', () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const synced: boolean[] = [];
    pool.setOnRenameRedirect((args) => synced.push(args.hadSynced));
    const entry = pool.open('doc-from');
    if (!entry) throw new Error('expected entry');
    (entry.provider as { emit: (e: string, p: unknown) => void }).emit('synced', { state: true });
    emit(entry, 'rename-redirect:doc-to');
    expect(synced).toEqual([true]);
  });

  test("'rename-redirect' with payload containing colon round-trips on first colon only", () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const calls: { toDocumentPath: string }[] = [];
    pool.setOnRenameRedirect((args) => calls.push({ toDocumentPath: args.toDocumentPath }));
    const entry = pool.open('a');
    if (!entry) throw new Error('expected entry');
    emit(entry, 'rename-redirect:has:colon/in/path');
    expect(calls[0]?.toDocumentPath).toBe('has:colon/in/path');
  });

  test("'rename-redirect' with empty payload warns and skips cleanup", () => {
    pool = new ProviderPool(3, DUMMY_WS);
    let cleanupCalled = 0;
    pool.setOnRenameRedirect(() => {
      cleanupCalled++;
    });
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (msg: unknown) => warns.push(String(msg));
    try {
      const entry = pool.open('doc-x');
      if (!entry) throw new Error('expected entry');
      emit(entry, 'rename-redirect');
      emit(entry, 'rename-redirect:');
    } finally {
      console.warn = orig;
    }
    expect(cleanupCalled).toBe(0);
    const matched = warns.filter((w) => w.includes('rename-redirect-missing-payload'));
    expect(matched.length).toBe(2);
  });

  test("'doc-deleted' invokes onDocDeleted with hadOpenProvider true when entry is active", () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const calls: { documentPath: string; hadOpenProvider: boolean }[] = [];
    pool.setOnDocDeleted((args) => calls.push(args));
    const entry = pool.open('doc-z');
    if (!entry) throw new Error('expected entry');
    emit(entry, 'doc-deleted');
    expect(calls).toEqual([{ documentPath: 'doc-z', hadOpenProvider: true }]);
  });

  test("server-driven 'close' triggers a fresh sendToken so onAuthenticate can re-run", () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc-close');
    if (!entry) throw new Error('expected entry');
    const provider = entry.provider as {
      sendToken: () => Promise<void>;
      emit: (e: string, p: unknown) => void;
    };
    const sendTokenSpy = vi.spyOn(provider, 'sendToken').mockResolvedValue();
    sendTokenSpy.mockClear();
    provider.emit('close', { event: { code: 1000, reason: 'Server closed the connection' } });
    expect(sendTokenSpy).toHaveBeenCalledTimes(1);
  });

  test("server-driven 'close' followed by sendToken rejection emits a structured warn", async () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc-warn');
    if (!entry) throw new Error('expected entry');
    const provider = entry.provider as {
      sendToken: () => Promise<void>;
      emit: (e: string, p: unknown) => void;
    };
    const sendTokenSpy = vi
      .spyOn(provider, 'sendToken')
      .mockRejectedValue(new Error('synthetic transport-closed failure'));
    sendTokenSpy.mockClear();
    const warns: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]): void => {
      warns.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    };
    try {
      provider.emit('close', { event: { code: 1000, reason: 'rename-driven' } });
      await waitFor(
        () => warns.some((w) => w.includes('ok-provider-server-driven-close-reauth-failed')),
        500,
      );
      const matched = warns.filter((w) =>
        w.includes('ok-provider-server-driven-close-reauth-failed'),
      );
      expect(matched.length).toBeGreaterThanOrEqual(1);
      expect(matched[0]).toContain('"documentPath":"doc-warn"');
      expect(matched[0]).toContain('synthetic transport-closed failure');
    } finally {
      console.warn = originalWarn;
    }
  });

  test("burst of server-driven 'close' frames during in-flight sendToken does not stack parallel auths", () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc-burst');
    if (!entry) throw new Error('expected entry');
    const provider = entry.provider as {
      sendToken: () => Promise<void>;
      emit: (e: string, p: unknown) => void;
    };
    const neverResolve = new Promise<void>(() => {});
    const sendTokenSpy = vi.spyOn(provider, 'sendToken').mockReturnValue(neverResolve);
    sendTokenSpy.mockClear();
    provider.emit('close', { event: { code: 1000, reason: 'first' } });
    provider.emit('close', { event: { code: 1000, reason: 'second' } });
    provider.emit('close', { event: { code: 1000, reason: 'third' } });
    expect(sendTokenSpy).toHaveBeenCalledTimes(1);
  });

  test("'rename-redirect' / 'doc-deleted' with no handler set are clean no-ops", () => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open('doc-a');
    if (!entry) throw new Error('expected entry');
    expect(() => emit(entry, 'rename-redirect:doc-b')).not.toThrow();
    expect(() => emit(entry, 'doc-deleted')).not.toThrow();
  });

  test("existing 'server-instance-mismatch' arm is unchanged by the new arms", () => {
    pool = new ProviderPool(3, DUMMY_WS);
    let renameRedirectCalls = 0;
    let docDeletedCalls = 0;
    pool.setOnRenameRedirect(() => {
      renameRedirectCalls++;
    });
    pool.setOnDocDeleted(() => {
      docDeletedCalls++;
    });
    pool.setExpectedServerInstanceId('old-instance-id');
    const entry = pool.open('doc-svr');
    if (!entry) throw new Error('expected entry');
    emit(entry, 'server-instance-mismatch');
    expect(renameRedirectCalls).toBe(0);
    expect(docDeletedCalls).toBe(0);
  });
});

const brainScopes = new Map<string, ReturnType<typeof localBrainScope>>();

function brainOf(namespace: string): ReturnType<typeof localBrainScope> {
  const known = brainScopes.get(namespace);
  if (known !== undefined) return known;
  const scope = localBrainScope(randomUUID());
  brainScopes.set(namespace, scope);
  return scope;
}

async function recoveryCopiesOf(namespace: string, documentPath: string) {
  const { readRecoveredEdits } = await import('./recovered-edits');
  return (await readRecoveredEdits({ namespace, storageScope: brainOf(namespace) }))
    .filter((edit) => edit.documentPath === documentPath)
    .map(({ id, markdown, reason }) => ({ id, markdown, reason }));
}

test.each([
  COLLABORATION_REJECTION.documentOpenTooLarge,
  COLLABORATION_REJECTION.documentNotText,
  COLLABORATION_REJECTION.editAccessRequired,
])(
  'a live %s refusal of pending edits shows a saved recovery copy and reopens the saved page',
  async (reason) => {
    const notice = await import('./recovered-edits-notice');
    const shown = vi.spyOn(notice, 'showRecoveredEdit');
    try {
      const namespace = `/projects/refused-${randomUUID()}`;
      pool = new ProviderPool(3, DUMMY_WS, {
        storageNamespace: namespace,
        storageScope: brainOf(namespace),
      });
      const documentPath = uniquePath('refused');
      const entry = pool.open(documentPath);
      if (!entry) throw new Error('Expected entry');
      pool.setActive(documentPath);
      await Promise.resolve();
      entry.provider.emit('synced', { state: true });
      entry.provider.document.getText('source').insert(0, 'Refused 😀 source');
      entry.provider.emit('authenticationFailed', { reason });
      expect(entry.provider.isAttached).toBe(false);

      await expect.poll(() => pool.entries.get(documentPath)?.provider).not.toBe(entry.provider);
      const copies = await recoveryCopiesOf(namespace, documentPath);
      expect(copies).toEqual([
        { id: expect.any(String), markdown: 'Refused 😀 source', reason: 'edit-refused' },
      ]);
      expect(shown.mock.calls.map(([, edit]) => edit.id)).toContain(copies[0]?.id);
      const reopened = pool.entries.get(documentPath);
      expect(pool.getActivePath()).toBe(documentPath);
      expect(reopened?.collaborationError).toBeUndefined();
      expect(reopened?.provider.document.getText('source').toString()).toBe('');
    } finally {
      shown.mockRestore();
    }
  },
);

describe('a socket closed because a message was too large', () => {
  const MESSAGE_TOO_BIG = 1009;

  function openPage(prefix: string) {
    const namespace = `/projects/${prefix}-${randomUUID()}`;
    pool = new ProviderPool(3, DUMMY_WS, {
      storageNamespace: namespace,
      storageScope: brainOf(namespace),
    });
    const documentPath = uniquePath(prefix);
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('Expected entry');
    pool.setActive(documentPath);
    return { namespace, documentPath, entry };
  }

  test('a page whose unsent edit is over the message limit keeps the edit as a recovery copy and reopens the saved page instead of sending it again', async () => {
    const notice = await import('./recovered-edits-notice');
    const shown = vi.spyOn(notice, 'showRecoveredEdit');
    try {
      const { namespace, documentPath, entry } = openPage('message-too-big');
      await Promise.resolve();
      entry.provider.emit('synced', { state: true });
      const pasted = 'p'.repeat(LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT + 1);
      entry.provider.document.getText('source').insert(0, pasted);

      entry.provider.emit('close', { event: { code: MESSAGE_TOO_BIG, reason: '' } });

      expect(entry.provider.isAttached).toBe(false);
      await expect.poll(() => pool.entries.get(documentPath)?.provider).not.toBe(entry.provider);
      const copies = await recoveryCopiesOf(namespace, documentPath);
      expect(copies).toEqual([
        { id: expect.any(String), markdown: pasted, reason: 'edit-refused' },
      ]);
      expect(shown.mock.calls.map(([, edit]) => edit.id)).toContain(copies[0]?.id);
      expect(pool.getActivePath()).toBe(documentPath);
      expect(pool.entries.get(documentPath)?.provider.document.getText('source').toString()).toBe(
        '',
      );
    } finally {
      shown.mockRestore();
    }
  });

  test('a page whose unsent edit fits the message limit only without the frame around it keeps the edit as a recovery copy', async () => {
    const { namespace, documentPath, entry } = openPage('message-frame-too-big');
    await Promise.resolve();
    entry.provider.emit('synced', { state: true });
    const document = entry.provider.document;
    const syncedState = Y.encodeStateVector(document);
    const probe = new Y.Doc();
    probe.clientID = document.clientID;
    Y.applyUpdate(probe, Y.encodeStateAsUpdate(document));
    probe.getText('source').insert(0, 'x'.repeat(LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT));
    const updateHeaderBytes =
      Y.encodeStateAsUpdate(probe, syncedState).byteLength - LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT;
    const pasted = 'f'.repeat(LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT - updateHeaderBytes);
    document.getText('source').insert(0, pasted);
    expect(Y.encodeStateAsUpdate(document, syncedState).byteLength).toBe(
      LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT,
    );

    entry.provider.emit('close', { event: { code: MESSAGE_TOO_BIG, reason: '' } });

    expect(entry.provider.isAttached).toBe(false);
    await expect.poll(() => pool.entries.get(documentPath)?.provider).not.toBe(entry.provider);
    expect(await recoveryCopiesOf(namespace, documentPath)).toEqual([
      { id: expect.any(String), markdown: pasted, reason: 'edit-refused' },
    ]);
  });

  test('a page that has not synced since it opened keeps an unsent edit over the message limit as a recovery copy', async () => {
    const { namespace, documentPath, entry } = openPage('message-too-big-unsynced');
    await Promise.resolve();
    const pasted = 'u'.repeat(LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT + 1);
    entry.provider.document.getText('source').insert(0, pasted);

    entry.provider.emit('close', { event: { code: MESSAGE_TOO_BIG, reason: '' } });

    expect(entry.provider.isAttached).toBe(false);
    await expect.poll(() => pool.entries.get(documentPath)?.provider).not.toBe(entry.provider);
    expect(await recoveryCopiesOf(namespace, documentPath)).toEqual([
      { id: expect.any(String), markdown: pasted, reason: 'edit-refused' },
    ]);
  });

  test('a page opened from its stored copy keeps the stored text and a paste over the message limit made before it synced in the recovery copy', async () => {
    const { namespace, documentPath, entry } = openPage('message-too-big-stored-copy');
    const source = entry.provider.document.getText('source');
    source.insert(0, 'Stored paragraph.\n');
    entry.localLoadedSnapshot = Y.snapshot(entry.provider.document);
    await Promise.resolve();
    const pasted = 'w'.repeat(LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT + 1);
    source.insert(0, pasted);

    entry.provider.emit('close', { event: { code: MESSAGE_TOO_BIG, reason: '' } });

    expect(entry.provider.isAttached).toBe(false);
    await expect.poll(() => pool.entries.get(documentPath)?.provider).not.toBe(entry.provider);
    expect(await recoveryCopiesOf(namespace, documentPath)).toEqual([
      {
        id: expect.any(String),
        markdown: `${pasted}Stored paragraph.\n`,
        reason: 'edit-refused',
      },
    ]);
  });

  test('a page holding more saved text than the message limit, whose unsent edit fits it, stays on the connection to send it again', async () => {
    const { namespace, documentPath, entry } = openPage('message-fits');
    await Promise.resolve();
    entry.provider.document
      .getText('source')
      .insert(0, 's'.repeat(LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT + 1));
    entry.provider.emit('synced', { state: true });
    entry.provider.document.getText('source').insert(0, 'Typed beside a large paste');

    entry.provider.emit('close', { event: { code: MESSAGE_TOO_BIG, reason: '' } });

    expect(entry.provider.isAttached).toBe(true);
    expect(pool.entries.get(documentPath)?.provider).toBe(entry.provider);
    expect(await recoveryCopiesOf(namespace, documentPath)).toEqual([]);
  });

  function onCloudBrain() {
    vi.stubGlobal(
      'window',
      Object.assign(new EventTarget(), { location: { pathname: '/acme/notes' }, CustomEvent }),
    );
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    expect(isCloudHost()).toBe(true);
  }

  test('on a cloud brain, a page whose unsent edit is over the local limit but within the Cloud limit stays on the connection', async () => {
    onCloudBrain();
    const { namespace, documentPath, entry } = openPage('cloud-message-fits');
    await Promise.resolve();
    entry.provider.emit('synced', { state: true });
    entry.provider.document
      .getText('source')
      .insert(0, 'c'.repeat(LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT + 1));

    entry.provider.emit('close', { event: { code: MESSAGE_TOO_BIG, reason: '' } });

    expect(entry.provider.isAttached).toBe(true);
    expect(pool.entries.get(documentPath)?.provider).toBe(entry.provider);
    expect(await recoveryCopiesOf(namespace, documentPath)).toEqual([]);
  });

  test('on a cloud brain, a page whose unsent edit is over the Cloud limit keeps the edit as a recovery copy', async () => {
    onCloudBrain();
    const { namespace, documentPath, entry } = openPage('cloud-message-too-big');
    await Promise.resolve();
    entry.provider.emit('synced', { state: true });
    const pasted = 'k'.repeat(CLOUD_REQUEST_MAX_BYTES + 1);
    entry.provider.document.getText('source').insert(0, pasted);

    entry.provider.emit('close', { event: { code: MESSAGE_TOO_BIG, reason: '' } });

    expect(entry.provider.isAttached).toBe(false);
    await expect.poll(() => pool.entries.get(documentPath)?.provider).not.toBe(entry.provider);
    expect(await recoveryCopiesOf(namespace, documentPath)).toEqual([
      { id: expect.any(String), markdown: pasted, reason: 'edit-refused' },
    ]);
  });

  test('a page with a large unsent edit stays on the connection when the socket closes for another reason', async () => {
    const { namespace, documentPath, entry } = openPage('dropped-large');
    await Promise.resolve();
    entry.provider.emit('synced', { state: true });
    entry.provider.document
      .getText('source')
      .insert(0, 'd'.repeat(LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT + 1));

    entry.provider.emit('close', { event: { code: 1006, reason: '' } });

    expect(entry.provider.isAttached).toBe(true);
    expect(pool.entries.get(documentPath)?.provider).toBe(entry.provider);
    expect(await recoveryCopiesOf(namespace, documentPath)).toEqual([]);
  });
});

describe('a person whose edit access changes while a page is open', () => {
  const brainId = '11111111-2222-4333-8444-555555555555';

  afterEach(() => setBrowserBrainId(null));

  function signedInAs(role: 'editor' | 'viewer') {
    setBrowserBrainId(brainId);
    bindBrowserBrainPrincipal(brainPrincipalFor(role, 'principal-pat'));
  }

  function demotedOnReread() {
    return vi.fn(async () => {
      bindBrowserBrainPrincipal(brainPrincipalFor('viewer', 'principal-pat'));
      return getBrowserBrainAccess();
    });
  }

  test('an editor who loses edit keeps a recovery copy and the page reopens read-only', async () => {
    signedInAs('editor');
    const namespace = `/projects/demoted-${randomUUID()}`;
    const refreshEditAccess = demotedOnReread();
    pool = new ProviderPool(3, DUMMY_WS, {
      storageNamespace: namespace,
      storageScope: brainOf(namespace),
      refreshEditAccess,
    });
    const documentPath = uniquePath('demoted');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('Expected entry');
    pool.setActive(documentPath);
    await Promise.resolve();
    entry.provider.emit('synced', { state: true });
    expect(canEditDocument(entry.provider)).toBe(true);
    entry.provider.document.getText('source').insert(0, 'Typed before the role changed');

    entry.provider.emit('authenticationFailed', {
      reason: COLLABORATION_REJECTION.editAccessRequired,
    });

    await expect.poll(() => pool.entries.get(documentPath)?.provider).not.toBe(entry.provider);
    expect(refreshEditAccess).toHaveBeenCalledTimes(1);
    const reopened = pool.entries.get(documentPath);
    if (!reopened) throw new Error('Expected the page to reopen');
    expect(canEditDocument(reopened.provider)).toBe(false);
    expect(await recoveryCopiesOf(namespace, documentPath)).toEqual([
      { id: expect.any(String), markdown: 'Typed before the role changed', reason: 'edit-refused' },
    ]);
  });

  test('an editor whose workspace goes read-only keeps a recovery copy and the page reopens read-only', async () => {
    signedInAs('editor');
    const namespace = `/projects/read-only-${randomUUID()}`;
    const refreshEditAccess = vi.fn(async () => {
      bindBrowserBrainPrincipal(brainPrincipalInReadOnlyWorkspace('editor', 'principal-pat'));
      return getBrowserBrainAccess();
    });
    pool = new ProviderPool(3, DUMMY_WS, {
      storageNamespace: namespace,
      storageScope: brainOf(namespace),
      refreshEditAccess,
    });
    const documentPath = uniquePath('read-only');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('Expected entry');
    pool.setActive(documentPath);
    await Promise.resolve();
    entry.provider.emit('synced', { state: true });
    expect(canEditDocument(entry.provider)).toBe(true);
    entry.provider.document.getText('source').insert(0, 'Typed before the workspace locked');

    entry.provider.emit('authenticationFailed', {
      reason: `${COLLABORATION_REJECTION.editAccessRequired}:workspace_read_only`,
    });

    await expect.poll(() => pool.entries.get(documentPath)?.provider).not.toBe(entry.provider);
    expect(refreshEditAccess).toHaveBeenCalledTimes(1);
    const reopened = pool.entries.get(documentPath);
    if (!reopened) throw new Error('Expected the page to reopen');
    expect(canEditDocument(reopened.provider)).toBe(false);
    expect(await recoveryCopiesOf(namespace, documentPath)).toEqual([
      {
        id: expect.any(String),
        markdown: 'Typed before the workspace locked',
        reason: 'edit-refused',
      },
    ]);
  });

  test('an editor who loses edit with nothing typed reopens the page read-only', async () => {
    signedInAs('editor');
    const namespace = `/projects/demoted-clean-${randomUUID()}`;
    pool = new ProviderPool(3, DUMMY_WS, {
      storageNamespace: namespace,
      storageScope: brainOf(namespace),
      refreshEditAccess: demotedOnReread(),
    });
    const documentPath = uniquePath('demoted-clean');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('Expected entry');
    await Promise.resolve();
    entry.provider.emit('synced', { state: true });

    entry.provider.emit('authenticationFailed', {
      reason: COLLABORATION_REJECTION.editAccessRequired,
    });

    await expect.poll(() => pool.entries.get(documentPath)?.provider).not.toBe(entry.provider);
    const reopened = pool.entries.get(documentPath);
    if (!reopened) throw new Error('Expected the page to reopen');
    expect(canEditDocument(reopened.provider)).toBe(false);
    expect(await recoveryCopiesOf(namespace, documentPath)).toEqual([]);
  });

  test('a connection the server opens read-only for an editor reopens the page read-only and keeps what they typed', async () => {
    signedInAs('editor');
    const namespace = `/projects/readonly-scope-${randomUUID()}`;
    pool = new ProviderPool(3, DUMMY_WS, {
      storageNamespace: namespace,
      storageScope: brainOf(namespace),
      refreshEditAccess: demotedOnReread(),
    });
    const documentPath = uniquePath('readonly-scope');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('Expected entry');
    await Promise.resolve();
    entry.provider.document.getText('source').insert(0, 'Typed while reconnecting');

    entry.provider.emit('authenticated', { scope: 'readonly' });

    await expect.poll(() => pool.entries.get(documentPath)?.provider).not.toBe(entry.provider);
    const reopened = pool.entries.get(documentPath);
    if (!reopened) throw new Error('Expected the page to reopen');
    expect(canEditDocument(reopened.provider)).toBe(false);
    expect(await recoveryCopiesOf(namespace, documentPath)).toEqual([
      { id: expect.any(String), markdown: 'Typed while reconnecting', reason: 'edit-refused' },
    ]);
  });

  test('a Viewer whose connection comes back read-write after a promotion reopens the page editable', async () => {
    signedInAs('viewer');
    pool = new ProviderPool(3, DUMMY_WS, {
      storageScope: localBrainScope(randomUUID()),
      storageNamespace: `/projects/promoted-${randomUUID()}`,
      refreshEditAccess: vi.fn(async () => {
        bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'principal-pat'));
        return getBrowserBrainAccess();
      }),
    });
    const documentPath = uniquePath('promoted');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('Expected entry');
    await Promise.resolve();
    expect(canEditDocument(entry.provider)).toBe(false);

    entry.provider.emit('authenticated', { scope: 'read-write' });

    await expect.poll(() => pool.entries.get(documentPath)?.provider).not.toBe(entry.provider);
    const reopened = pool.entries.get(documentPath);
    if (!reopened) throw new Error('Expected the page to reopen');
    expect(canEditDocument(reopened.provider)).toBe(true);
  });

  test('a connection that matches what the page already allows changes nothing', async () => {
    signedInAs('viewer');
    const refreshEditAccess = vi.fn(async () => getBrowserBrainAccess());
    pool = new ProviderPool(3, DUMMY_WS, {
      storageScope: localBrainScope(randomUUID()),
      storageNamespace: `/projects/matching-${randomUUID()}`,
      refreshEditAccess,
    });
    const entry = pool.open(uniquePath('matching'));
    if (!entry) throw new Error('Expected entry');
    await Promise.resolve();

    entry.provider.emit('authenticated', { scope: 'readonly' });

    await Promise.resolve();
    expect(refreshEditAccess).not.toHaveBeenCalled();
    expect(pool.entries.get(entry.documentPath)?.provider).toBe(entry.provider);
  });

  test('an Editor whose page opens while the brain finishes opening keeps it through the open', async () => {
    signedInAs('editor');
    setBrainOpenState({ phase: 'checking', done: 0, total: 10 });
    try {
      const refreshEditAccess = vi.fn(async () => getBrowserBrainAccess());
      pool = new ProviderPool(3, DUMMY_WS, {
        storageScope: localBrainScope(randomUUID()),
        storageNamespace: `/projects/opening-${randomUUID()}`,
        refreshEditAccess,
      });
      const entry = pool.open(uniquePath('opening'));
      if (!entry) throw new Error('Expected entry');
      await Promise.resolve();
      expect(canEditDocument(entry.provider)).toBe(false);

      entry.provider.emit('authenticated', { scope: 'read-write' });
      setBrainOpenState(BRAIN_OPEN);

      await Promise.resolve();
      expect(refreshEditAccess).not.toHaveBeenCalled();
      expect(pool.entries.get(entry.documentPath)?.provider).toBe(entry.provider);
      expect(canEditDocument(entry.provider)).toBe(true);
    } finally {
      setBrainOpenState(BRAIN_OPEN);
    }
  });

  test('a refusal for someone already known to be view-only does not re-read access or reopen', async () => {
    signedInAs('viewer');
    const namespace = `/projects/viewer-${randomUUID()}`;
    const refreshEditAccess = vi.fn(async () => getBrowserBrainAccess());
    pool = new ProviderPool(3, DUMMY_WS, {
      storageNamespace: namespace,
      storageScope: brainOf(namespace),
      refreshEditAccess,
    });
    const documentPath = uniquePath('viewer');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('Expected entry');
    await Promise.resolve();
    entry.provider.emit('synced', { state: true });

    entry.provider.emit('authenticationFailed', {
      reason: COLLABORATION_REJECTION.editAccessRequired,
    });

    await Promise.resolve();
    expect(pool.entries.get(documentPath)?.provider).toBe(entry.provider);
    expect(refreshEditAccess).not.toHaveBeenCalled();
  });

  test('a Viewer whose change from an editor without a read-only mode is refused keeps a recovery copy and the page reopens', async () => {
    const notice = await import('./recovered-edits-notice');
    const shown = vi.spyOn(notice, 'showRecoveredEdit');
    try {
      signedInAs('viewer');
      const namespace = `/projects/viewer-typed-${randomUUID()}`;
      const refreshEditAccess = vi.fn(async () => getBrowserBrainAccess());
      pool = new ProviderPool(3, DUMMY_WS, {
        storageNamespace: namespace,
        storageScope: brainOf(namespace),
        refreshEditAccess,
      });
      const documentPath = uniquePath('viewer-typed');
      const entry = pool.open(documentPath);
      if (!entry) throw new Error('Expected entry');
      pool.setActive(documentPath);
      await Promise.resolve();
      entry.provider.emit('synced', { state: true });
      expect(canEditDocument(entry.provider)).toBe(false);
      entry.provider.document.getText('source').insert(0, 'Typed in a drawing');

      entry.provider.emit('authenticationFailed', {
        reason: COLLABORATION_REJECTION.editAccessRequired,
      });

      await expect.poll(() => pool.entries.get(documentPath)?.provider).not.toBe(entry.provider);
      const reopened = pool.entries.get(documentPath);
      if (!reopened) throw new Error('Expected the page to reopen');
      expect(canEditDocument(reopened.provider)).toBe(false);
      expect(await recoveryCopiesOf(namespace, documentPath)).toEqual([
        { id: expect.any(String), markdown: 'Typed in a drawing', reason: 'edit-refused' },
      ]);
      expect(shown).toHaveBeenCalled();
    } finally {
      shown.mockRestore();
    }
  });

  test('a page closed and opened again while a refusal re-reads access is left as it is', async () => {
    signedInAs('viewer');
    const namespace = `/projects/viewer-reopened-${randomUUID()}`;
    const reread = Promise.withResolvers<ReturnType<typeof getBrowserBrainAccess>>();
    const refreshEditAccess = vi.fn(() => reread.promise);
    pool = new ProviderPool(3, DUMMY_WS, {
      storageNamespace: namespace,
      storageScope: brainOf(namespace),
      refreshEditAccess,
    });
    const documentPath = uniquePath('viewer-reopened');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('Expected entry');
    pool.setActive(documentPath);
    await Promise.resolve();
    entry.provider.emit('synced', { state: true });
    entry.provider.document.getText('source').insert(0, 'Typed in a drawing');
    entry.provider.emit('authenticationFailed', {
      reason: COLLABORATION_REJECTION.editAccessRequired,
    });
    expect(refreshEditAccess).toHaveBeenCalledTimes(1);

    pool.close(documentPath);
    const newer = pool.open(documentPath);
    if (!newer) throw new Error('Expected the page to open again');
    const reopens = vi.spyOn(
      pool as unknown as { clearAndReopen: () => Promise<void> },
      'clearAndReopen',
    );
    reread.resolve(getBrowserBrainAccess());
    await reread.promise;
    await Promise.resolve();

    expect(reopens).not.toHaveBeenCalled();
    expect(pool.entries.get(documentPath)?.provider).toBe(newer.provider);
  });
});

test('a live capacity refusal keeps the page attached with its pending edits and no recovery copy', async () => {
  const notice = await import('./recovered-edits-notice');
  const shown = vi.spyOn(notice, 'showRecoveredEdit');
  try {
    const namespace = `/projects/capacity-${randomUUID()}`;
    pool = new ProviderPool(3, DUMMY_WS, {
      storageNamespace: namespace,
      storageScope: brainOf(namespace),
    });
    const documentPath = uniquePath('capacity');
    const entry = pool.open(documentPath);
    if (!entry) throw new Error('Expected entry');
    await Promise.resolve();
    entry.provider.emit('synced', { state: true });
    entry.provider.document.getText('source').insert(0, 'Typed while the project is full');
    expect(entry.provider.isAttached).toBe(true);

    entry.provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.residentLimit });

    expect(entry.provider.isAttached).toBe(true);
    expect(pool.entries.get(documentPath)?.provider).toBe(entry.provider);
    expect(entry.collaborationError).toBeUndefined();
    expect(entry.provider.document.getText('source').toString()).toBe(
      'Typed while the project is full',
    );
    expect(await recoveryCopiesOf(namespace, documentPath)).toEqual([]);
    expect(shown).not.toHaveBeenCalled();
  } finally {
    shown.mockRestore();
  }
});

test.each([
  COLLABORATION_REJECTION.documentOpenTooLarge,
  COLLABORATION_REJECTION.residentLimit,
  COLLABORATION_REJECTION.documentNotText,
  COLLABORATION_REJECTION.editAccessRequired,
])('a clean reconnect with %s keeps the open page attached', async (reason) => {
  pool = new ProviderPool(3, DUMMY_WS);
  const entry = pool.open(uniquePath('clean-refusal'));
  if (!entry) throw new Error('Expected entry');
  await Promise.resolve();
  entry.provider.emit('synced', { state: true });
  entry.provider.emit('authenticationFailed', { reason });
  expect(entry.provider.isAttached).toBe(true);
  expect(pool.entries.get(entry.documentPath)?.provider).toBe(entry.provider);
});

test("edits typed after a text document's connection closes are kept for recovery when the reconnect is refused as not text", async () => {
  const namespace = `/projects/not-text-${randomUUID()}`;
  pool = new ProviderPool(3, DUMMY_WS, {
    storageNamespace: namespace,
    storageScope: brainOf(namespace),
  });
  const entry = pool.open(`src/${uniquePath('closed-connection')}.ts`);
  if (!entry) throw new Error('Expected entry');
  entry.provider.emit('synced', { state: true });

  entry.provider.emit('close', { event: { code: 1000, reason: '' } });
  entry.provider.emit('status', { status: 'connecting' });
  entry.provider.document.getText('source').insert(0, 'typed while reconnecting');
  entry.provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.documentNotText });

  await expect
    .poll(() => recoveryCopiesOf(namespace, entry.documentPath))
    .toContainEqual(
      expect.objectContaining({ markdown: 'typed while reconnecting', reason: 'edit-refused' }),
    );
});

test("a deletion typed after a text document's connection closes is kept for recovery when the reconnect is refused as not text", async () => {
  const namespace = `/projects/not-text-${randomUUID()}`;
  pool = new ProviderPool(3, DUMMY_WS, {
    storageNamespace: namespace,
    storageScope: brainOf(namespace),
  });
  const entry = pool.open(`src/${uniquePath('closed-connection-delete')}.ts`);
  if (!entry) throw new Error('Expected entry');
  entry.provider.document.getText('source').insert(0, 'kept text and removed text');
  entry.provider.emit('synced', { state: true });

  entry.provider.emit('close', { event: { code: 1000, reason: '' } });
  entry.provider.emit('status', { status: 'connecting' });
  entry.provider.document.getText('source').delete(13, 13);
  entry.provider.forceSync();
  entry.provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.documentNotText });

  await expect
    .poll(() => recoveryCopiesOf(namespace, entry.documentPath))
    .toContainEqual(expect.objectContaining({ markdown: 'kept text and', reason: 'edit-refused' }));
});

test('a text file first opened while its sync handshake is pending and refused as not text falls to the file view', async () => {
  const { SyncNotTextError } = await import('./document-refusals');
  pool = new ProviderPool(3, DUMMY_WS);
  const entry = pool.open(`${uniquePath('binary')}.txt`);
  if (!entry) throw new Error('Expected entry');
  entry.provider.emit('status', { status: 'connecting' });
  entry.provider.forceSync();
  expect(entry.provider.hasUnsyncedChanges).toBe(true);

  entry.provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.documentNotText });

  expect(entry.collaborationError).toBeInstanceOf(SyncNotTextError);
});

test('an open file replaced by bytes that are not text with nothing typed falls to the file view on reconnect', async () => {
  const { SyncNotTextError } = await import('./document-refusals');
  pool = new ProviderPool(3, DUMMY_WS);
  const entry = pool.open(`src/${uniquePath('replaced-clean')}.ts`);
  if (!entry) throw new Error('Expected entry');
  entry.provider.document.getText('source').insert(0, 'saved text');
  entry.provider.emit('synced', { state: true });

  entry.provider.emit('close', { event: { code: 1000, reason: '' } });
  entry.provider.emit('status', { status: 'connecting' });
  entry.provider.forceSync();
  entry.provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.documentNotText });

  expect(entry.collaborationError).toBeInstanceOf(SyncNotTextError);
});

test('a page refused access before it ever synced shows the access card instead of its saved copy', async () => {
  const { SyncAccessError } = await import('./sync-promise');
  pool = new ProviderPool(3, DUMMY_WS);
  const entry = pool.open(uniquePath('refused-at-connect'));
  if (!entry) throw new Error('Expected entry');

  entry.provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.permissionDenied });

  expect(entry.collaborationError).toBeInstanceOf(SyncAccessError);
  entry.provider.emit('synced', { state: true });
  expect(entry.collaborationError).toBeUndefined();
});

function openSavedCopyTypedInTheEditor(documentPath: string) {
  const entry = pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error('Expected an active entry');
  const doc = entry.provider.document;
  const paragraph = new Y.XmlElement('paragraph');
  const text = new Y.XmlText();
  paragraph.insert(0, [text]);
  text.insert(0, 'saved text');
  doc.getXmlFragment('default').insert(0, [paragraph]);
  doc.getText('source').insert(0, 'saved text\n');
  entry.localLoadedSnapshot = Y.snapshot(doc);
  text.insert(text.length, ' typed before the refusal');
  return entry;
}

test('text typed into a saved copy before its connect is refused, by someone who can no longer edit, is kept once and the reopened page shows the access card', async () => {
  const { SyncAccessError } = await import('./sync-promise');
  const namespace = `/projects/refused-copy-${randomUUID()}`;
  const refreshEditAccess = vi.fn(async () => ({ canEdit: false, canComment: false }));
  pool = new ProviderPool(3, DUMMY_WS, {
    storageNamespace: namespace,
    storageScope: brainOf(namespace),
    refreshEditAccess,
  });
  const documentPath = uniquePath('refused-copy');
  const entry = openSavedCopyTypedInTheEditor(documentPath);

  entry.provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.permissionDenied });

  expect(entry.collaborationError).toBeInstanceOf(SyncAccessError);
  await expect
    .poll(() => recoveryCopiesOf(namespace, documentPath))
    .toEqual([
      expect.objectContaining({
        markdown: 'saved text typed before the refusal\n',
        reason: 'edit-refused',
      }),
    ]);
  await expect
    .poll(() => {
      const current = pool.entries.get(documentPath);
      return current?.kind === 'active' && current !== entry;
    })
    .toBe(true);
  const reopened = pool.entries.get(documentPath);
  if (reopened?.kind !== 'active') throw new Error('Expected the refused page to reopen');
  expect(refreshEditAccess).toHaveBeenCalledTimes(1);

  reopened.provider.emit('authenticationFailed', {
    reason: COLLABORATION_REJECTION.permissionDenied,
  });

  expect(reopened.collaborationError).toBeInstanceOf(SyncAccessError);
  expect(refreshEditAccess).toHaveBeenCalledTimes(1);
});

test('text typed into a saved copy stays in the page when a refused connect turns out to be transient', async () => {
  const { SyncAccessError } = await import('./sync-promise');
  const namespace = `/projects/refused-transient-${randomUUID()}`;
  const accessCheck = Promise.withResolvers<{ canEdit: boolean; canComment: boolean }>();
  pool = new ProviderPool(3, DUMMY_WS, {
    storageNamespace: namespace,
    storageScope: brainOf(namespace),
    refreshEditAccess: () => accessCheck.promise,
  });
  const documentPath = uniquePath('refused-transient');
  const entry = openSavedCopyTypedInTheEditor(documentPath);

  entry.provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.permissionDenied });
  accessCheck.resolve({ canEdit: true, canComment: true });
  await accessCheck.promise;
  await wait(0);

  expect(entry.collaborationError).toBeInstanceOf(SyncAccessError);
  expect(pool.entries.get(documentPath)).toBe(entry);
  expect(entry.provider.document.getXmlFragment('default').toString()).toContain(
    'saved text typed before the refusal',
  );
  expect(await recoveryCopiesOf(namespace, documentPath)).toEqual([]);
});

test('text typed into a saved copy stays in the page without an access check when the server cannot open the page', async () => {
  const { SyncPageOpenError } = await import('./document-refusals');
  const namespace = `/projects/open-failed-copy-${randomUUID()}`;
  const accessCheck = Promise.withResolvers<{ canEdit: boolean; canComment: boolean }>();
  const refreshEditAccess = vi.fn(() => accessCheck.promise);
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warning.mockRestore());
  pool = new ProviderPool(3, DUMMY_WS, {
    storageNamespace: namespace,
    storageScope: brainOf(namespace),
    refreshEditAccess,
  });
  const documentPath = uniquePath('open-failed-copy');
  const entry = openSavedCopyTypedInTheEditor(documentPath);

  entry.provider.emit('authenticationFailed', {
    reason: COLLABORATION_REJECTION.documentOpenFailed,
  });
  accessCheck.resolve({ canEdit: false, canComment: false });
  await accessCheck.promise;
  await wait(0);

  expect(entry.collaborationError).toBeInstanceOf(SyncPageOpenError);
  expect(pool.entries.get(documentPath)).toBe(entry);
  expect(entry.provider.document.getXmlFragment('default').toString()).toContain(
    'saved text typed before the refusal',
  );
  const events = warning.mock.calls.flatMap(([line]) =>
    typeof line === 'string' && line.startsWith('{') ? [JSON.parse(line).event] : [],
  );
  expect(events).not.toContain('ok-live-edit-refused');
  expect(events).not.toContain('ok-refused-copy-kept');
  expect(refreshEditAccess).not.toHaveBeenCalled();
});

test('a page refused access after it synced keeps showing what the server sent', async () => {
  pool = new ProviderPool(3, DUMMY_WS);
  const entry = pool.open(uniquePath('refused-after-sync'));
  if (!entry) throw new Error('Expected entry');
  entry.provider.emit('synced', { state: true });

  entry.provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.permissionDenied });

  expect(entry.collaborationError).toBeUndefined();
});

test('an open text document refused as not text falls to the file view', async () => {
  const { SyncNotTextError } = await import('./document-refusals');
  pool = new ProviderPool(3, DUMMY_WS);
  const entry = pool.open(`src/${uniquePath('not-text')}.ts`);
  if (!entry) throw new Error('Expected entry');
  entry.provider.emit('synced', { state: true });
  expect(entry.collaborationError).toBeUndefined();

  entry.provider.emit('authenticationFailed', { reason: COLLABORATION_REJECTION.documentNotText });

  expect(entry.collaborationError).toBeInstanceOf(SyncNotTextError);
});

test.each([
  ['a page', () => uniquePath('viewer-page')],
  ['a text document', () => `src/${uniquePath('viewer')}.ts`],
])(
  '%s refused for edit access with nothing typed stays open for viewing',
  async (_, documentPath) => {
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open(documentPath());
    if (!entry) throw new Error('Expected entry');
    entry.provider.emit('synced', { state: true });

    entry.provider.emit('authenticationFailed', {
      reason: COLLABORATION_REJECTION.editAccessRequired,
    });

    expect(entry.collaborationError).toBeUndefined();
  },
);

test('a refused mixed source insertion and visual deletion keeps both divergent recovery versions', async () => {
  const namespace = `/projects/mixed-refusal-${randomUUID()}`;
  pool = new ProviderPool(3, DUMMY_WS, {
    storageNamespace: namespace,
    storageScope: brainOf(namespace),
  });
  const entry = pool.open(uniquePath('mixed-refusal'));
  if (!entry) throw new Error('Expected entry');
  const document = entry.provider.document;
  document.getText('source').insert(0, 'Retained paragraph.\n\nDeleted visual paragraph.\n');
  for (const text of ['Retained paragraph.', 'Deleted visual paragraph.']) {
    const paragraph = new Y.XmlElement('paragraph');
    const content = new Y.XmlText();
    content.insert(0, text);
    paragraph.insert(0, [content]);
    document.getXmlFragment('default').push([paragraph]);
  }
  entry.provider.emit('synced', { state: true });
  entry.lastServerSyncedSV = Y.encodeStateVector(document);
  document.getText('source').insert(0, 'Inserted source line.\n');
  document.getXmlFragment('default').delete(1, 1);
  const source = document.getText('source').toString();
  entry.provider.emit('authenticationFailed', {
    reason: COLLABORATION_REJECTION.documentOpenTooLarge,
  });
  await expect
    .poll(async () =>
      (await recoveryCopiesOf(namespace, entry.documentPath)).map((edit) => edit.markdown).sort(),
    )
    .toEqual([source, 'Retained paragraph.\n'].sort());
});

test.each([
  [COLLABORATION_REJECTION.documentOpenTooLarge, 'SyncPageSizeError'],
  [COLLABORATION_REJECTION.documentOpenFailed, 'SyncPageOpenError'],
  [COLLABORATION_REJECTION.residentLimit, undefined],
] as const)(
  'a reconnect-time %s refusal with pending edits keeps open-time handling',
  async (reason, expectedError) => {
    const refusals = await import('./document-refusals');
    pool = new ProviderPool(3, DUMMY_WS);
    const entry = pool.open(uniquePath('reconnect-refused'));
    if (!entry) throw new Error('Expected entry');
    entry.provider.emit('synced', { state: true });
    entry.provider.emit('status', { status: 'disconnected' });
    entry.provider.document.getText('source').insert(0, 'Offline text');
    entry.provider.emit('status', { status: 'connecting' });
    entry.provider.emit('authenticationFailed', { reason });
    expect(pool.entries.get(entry.documentPath)?.provider).toBe(entry.provider);
    if (expectedError === undefined) expect(entry.collaborationError).toBeUndefined();
    else expect(entry.collaborationError).toBeInstanceOf(refusals[expectedError]);
    expect(entry.provider.document.getText('source').toString()).toBe('Offline text');
  },
);

test('a live refusal whose recovery copy cannot be saved leaves the page disconnected with its text kept on this device', async () => {
  const recovery = await import('./recovered-edits');
  const notice = await import('./recovered-edits-notice');
  const failed = vi
    .spyOn(recovery, 'saveRecoveredEdit')
    .mockRejectedValue(new DOMException('quota', 'QuotaExceededError'));
  const failure = vi.spyOn(notice, 'showRecoveryFailure');
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const storageNamespace = `/projects/refusal-unsaved-${randomUUID()}`;
    pool = new ProviderPool(3, DUMMY_WS, {
      storageNamespace,
      storageScope: brainOf(storageNamespace),
    });
    pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
    const documentPath = uniquePath('refused-unsaved');
    const entry = pool.open(documentPath);
    if (entry?.kind !== 'active') throw new Error('Expected an active entry');
    pool.setActive(documentPath);
    await (await awaitAttachedPersistence(entry)).whenSynced;
    entry.provider.emit('synced', { state: true });
    entry.provider.document.getText('source').insert(0, 'private refused source');
    entry.provider.emit('authenticationFailed', {
      reason: COLLABORATION_REJECTION.documentOpenTooLarge,
    });

    await expect.poll(() => pool.getActive()?.syncState).toBe('disconnected');
    expect(failure).toHaveBeenCalled();
    expect(pool.getActive()?.provider).toBe(entry.provider);
    expect(entry.provider.isAttached).toBe(false);
    const events = warning.mock.calls.flatMap(([line]) =>
      typeof line === 'string' && line.startsWith('{') ? [JSON.parse(line)] : [],
    );
    expect(events).toContainEqual({
      event: 'ok-live-edit-refused',
      documentPath,
      reason: COLLABORATION_REJECTION.documentOpenTooLarge,
    });
    expect(events).toContainEqual({
      event: 'ok-live-edit-recovery-failed',
      documentPath,
      reason: COLLABORATION_REJECTION.documentOpenTooLarge,
      step: 'preserve',
      errorName: 'QuotaExceededError',
    });
    expect(JSON.stringify(events)).not.toContain('private refused source');

    entry.provider.document.getText('source').insert(0, 'typed after the failure, ');
    const reloaded = new ProviderPool(3, DUMMY_WS, {
      storageNamespace,
      storageScope: brainOf(storageNamespace),
    });
    try {
      reloaded.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
      const copy = reloaded.open(documentPath);
      if (copy?.kind !== 'active') throw new Error('Expected the reloaded page to open');
      await (await awaitAttachedPersistence(copy)).whenSynced;
      expect(copy.provider.document.getText('source').toString()).toBe(
        'typed after the failure, private refused source',
      );
    } finally {
      reloaded.dispose();
    }
  } finally {
    failed.mockRestore();
    failure.mockRestore();
    warning.mockRestore();
  }
});

test('keeping refused edits saves the text typed into a saved copy as one recovery copy and closes the page', async () => {
  const namespace = `/projects/refused-brain-${randomUUID()}`;
  pool = new ProviderPool(3, DUMMY_WS, {
    storageNamespace: namespace,
    storageScope: brainOf(namespace),
  });
  const documentPath = uniquePath('refused-brain');
  openSavedCopyTypedInTheEditor(documentPath);
  const untouched = uniquePath('refused-brain-untouched');
  pool.open(untouched);

  await pool.keepRefusedEdits();

  expect(await recoveryCopiesOf(namespace, documentPath)).toEqual([
    expect.objectContaining({
      markdown: 'saved text typed before the refusal\n',
      reason: 'edit-refused',
    }),
  ]);
  expect(await recoveryCopiesOf(namespace, untouched)).toEqual([]);
  expect(pool.entries.has(documentPath)).toBe(false);
  expect(pool.entries.has(untouched)).toBe(true);
});

test('a local copy that could not be cleared while keeping refused edits is cleared by the next attempt', async () => {
  const { clientPersistenceDbName } = await import('./client-persistence');
  const { storedDatabaseExists } = await import('@/lib/browser-storage/indexed-db');
  const namespace = `/projects/refused-clear-${randomUUID()}`;
  pool = new ProviderPool(3, DUMMY_WS, {
    storageNamespace: namespace,
    storageScope: brainOf(namespace),
  });
  pool.setExpectedServerInstanceId(TEST_SERVER_INSTANCE_ID);
  const documentPath = uniquePath('refused-clear');
  const entry = openSavedCopyTypedInTheEditor(documentPath);
  const persistence = await awaitAttachedPersistence(entry);
  await persistence.whenSynced;
  const stored = clientPersistenceDbName({
    branch: UNKNOWN_BRANCH_SENTINEL,
    serverInstanceId: TEST_SERVER_INSTANCE_ID,
    documentPath,
    storageScope: brainOf(namespace),
  });
  if (stored === undefined) throw new Error('Expected a stored copy name');
  persistence.clearData = vi.fn(() => Promise.reject(new Error('idb blocked')));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    await expect(pool.keepRefusedEdits()).rejects.toThrow('idb blocked');
    expect(await storedDatabaseExists(stored)).toBe(true);

    await pool.keepRefusedEdits();

    expect(await storedDatabaseExists(stored)).toBe(false);
    expect(await recoveryCopiesOf(namespace, documentPath)).toHaveLength(1);
  } finally {
    warn.mockRestore();
  }
});
