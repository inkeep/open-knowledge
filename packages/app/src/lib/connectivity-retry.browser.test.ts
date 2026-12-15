import { WebSocketStatus } from '@hocuspocus/provider';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { ProviderPool } from '@/editor/provider-pool.test-helper';
import { __test_deleteAllDatabases } from '../../tests/foundation/browser-storage-lifecycle';
import { installClientFetchWrapper } from './client-fetch';
import { createConnectivityRetry, notifyConnectionRecovered } from './connectivity-retry';

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test('caps exponential backoff at 30 seconds and resets it on success', () => {
  vi.useFakeTimers();
  const retry = vi.fn();
  const recovery = createConnectivityRetry(retry);
  dispose = recovery.dispose;
  for (const delay of [2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
    recovery.failed();
    const calls = retry.mock.calls.length;
    vi.advanceTimersByTime(delay - 1);
    expect(retry).toHaveBeenCalledTimes(calls);
    vi.advanceTimersByTime(1);
    expect(retry).toHaveBeenCalledTimes(calls + 1);
  }
  recovery.succeeded();
  recovery.failed();
  vi.advanceTimersByTime(2_000);
  expect(retry).toHaveBeenCalledTimes(7);
});

test('a recovery before failure registration is consumed once and later failures back off', () => {
  vi.useFakeTimers();
  const retry = vi.fn();
  const recovery = createConnectivityRetry(retry);
  dispose = recovery.dispose;
  notifyConnectionRecovered();
  recovery.failed();
  expect(retry).toHaveBeenCalledOnce();
  recovery.failed();
  expect(retry).toHaveBeenCalledOnce();
  notifyConnectionRecovered();
  recovery.failed();
  vi.advanceTimersByTime(7_999);
  expect(retry).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1);
  expect(retry).toHaveBeenCalledTimes(2);
});

test('success signals inside each partially failed load do not turn backoff into polling', () => {
  vi.useFakeTimers();
  const retry = vi.fn();
  const recovery = createConnectivityRetry(retry);
  dispose = recovery.dispose;
  notifyConnectionRecovered();
  recovery.failed();
  expect(retry).toHaveBeenCalledOnce();
  for (const delay of [4_000, 8_000, 16_000]) {
    notifyConnectionRecovered();
    recovery.failed();
    const calls = retry.mock.calls.length;
    vi.advanceTimersByTime(delay - 1);
    expect(retry).toHaveBeenCalledTimes(calls);
    vi.advanceTimersByTime(1);
    expect(retry).toHaveBeenCalledTimes(calls + 1);
  }
});

test('success signals after each partial failure do not repeatedly accelerate retries', () => {
  vi.useFakeTimers();
  const retry = vi.fn();
  const recovery = createConnectivityRetry(retry);
  dispose = recovery.dispose;
  recovery.failed();
  notifyConnectionRecovered();
  expect(retry).toHaveBeenCalledOnce();
  for (const delay of [4_000, 8_000, 16_000]) {
    recovery.failed();
    notifyConnectionRecovered();
    const calls = retry.mock.calls.length;
    vi.advanceTimersByTime(delay - 1);
    expect(retry).toHaveBeenCalledTimes(calls);
    vi.advanceTimersByTime(1);
    expect(retry).toHaveBeenCalledTimes(calls + 1);
  }
});

test('signals predating a new recovery instance do not accelerate its first failure', () => {
  vi.useFakeTimers();
  notifyConnectionRecovered();
  const retry = vi.fn();
  const recovery = createConnectivityRetry(retry);
  dispose = recovery.dispose;
  recovery.failed();
  expect(retry).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1999);
  expect(retry).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(retry).toHaveBeenCalledOnce();
});

test('connectivity signals accelerate only once per failure streak', () => {
  vi.useFakeTimers();
  const retry = vi.fn();
  const recovery = createConnectivityRetry(retry);
  dispose = recovery.dispose;
  recovery.failed();
  notifyConnectionRecovered();
  expect(retry).toHaveBeenCalledOnce();
  recovery.failed();
  for (let i = 0; i < 100; i++) notifyConnectionRecovered();
  expect(retry).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(3_999);
  expect(retry).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1);
  expect(retry).toHaveBeenCalledTimes(2);
  notifyConnectionRecovered();
  expect(retry).toHaveBeenCalledTimes(2);
});

test('any pooled provider reconnecting wakes waiting surfaces', () => {
  const retry = vi.fn();
  const recovery = createConnectivityRetry(retry);
  dispose = recovery.dispose;
  const pool = new ProviderPool(1, 'ws://localhost:1/collab');
  pool.setExpectedServerInstanceId('test-instance');
  try {
    const entry = pool.open('connectivity-signal');
    if (entry?.kind !== 'active') throw new Error('Expected an active provider');
    recovery.failed();
    entry.provider.forwardStatus({ status: WebSocketStatus.Connected });
    expect(retry).toHaveBeenCalledOnce();
  } finally {
    pool.dispose();
  }
});

test('a successful brain API request wakes waiting surfaces, while auth failures do not', async () => {
  const originalFetch = window.fetch;
  const transport = vi.fn<typeof fetch>();
  window.fetch = transport;
  const retry = vi.fn();
  const recovery = createConnectivityRetry(retry);
  dispose = recovery.dispose;
  try {
    installClientFetchWrapper();
    recovery.failed();
    transport.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await window.fetch('/api/skills');
    expect(retry).not.toHaveBeenCalled();
    transport.mockResolvedValueOnce(new Response(null, { status: 200 }));
    await window.fetch('/api/skills');
    expect(retry).toHaveBeenCalledOnce();
  } finally {
    window.fetch = originalFetch;
  }
});

test('storage reset lets an opening connection start its transaction', async () => {
  const opened = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('storage-reset-opening', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('edits');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const read = opened.then((database) => {
    onTestFinished(() => database.close());
    return new Promise<unknown[]>((resolve, reject) => {
      const request = database.transaction('edits').objectStore('edits').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  });
  const results = await Promise.allSettled([read, __test_deleteAllDatabases()]);
  expect(results).toEqual([
    { status: 'fulfilled', value: [] },
    { status: 'fulfilled', value: undefined },
  ]);
});

test.each(['complete', 'abort'] as const)(
  'storage reset waits for a transaction to %s before deleting its database',
  async (ending) => {
    const name = `storage-reset-${ending}`;
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore('edits');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    onTestFinished(() => database.close());
    const snapshot = await indexedDB.databases();
    expect(snapshot.some((entry) => entry.name === name)).toBe(true);
    const inventory = vi.spyOn(indexedDB, 'databases').mockResolvedValue(snapshot);
    onTestFinished(() => inventory.mockRestore());
    const deletionStates: boolean[] = [];
    let ended = false;
    const nativeDelete = indexedDB.deleteDatabase.bind(indexedDB);
    const deletion = vi.spyOn(indexedDB, 'deleteDatabase').mockImplementation((dbName) => {
      if (dbName === name) deletionStates.push(ended);
      return nativeDelete(dbName);
    });
    onTestFinished(() => deletion.mockRestore());
    const transaction = database.transaction('edits');
    transaction.addEventListener(
      ending,
      () => {
        ended = true;
      },
      { capture: true },
    );
    const finished = Promise.withResolvers<void>();
    const request = transaction.objectStore('edits').getAll();
    request.onsuccess = () => {
      if (ending === 'abort') transaction.abort();
      void __test_deleteAllDatabases().then(finished.resolve, finished.reject);
    };
    const failure = await finished.promise.then(
      () => null,
      (error: unknown) => error,
    );
    expect(deletionStates).not.toContain(false);
    expect(deletionStates).toContain(true);
    expect(failure).toBeNull();
    inventory.mockRestore();
    expect((await indexedDB.databases()).some((entry) => entry.name === name)).toBe(false);
  },
);

test('storage reset reports a connection outside its tracked realm', async () => {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  onTestFinished(() => frame.remove());
  const factory = frame.contentWindow?.indexedDB;
  if (factory === undefined) throw new Error('Expected the storage fixture realm');
  const name = 'storage-reset-outside-connection';
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(name, 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  onTestFinished(() => database.close());
  expect(database.name).toBe(name);
  try {
    await expect(__test_deleteAllDatabases()).rejects.toThrow(
      'a connection the browser storage guard does not track is still open',
    );
  } finally {
    database.close();
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  }
});
