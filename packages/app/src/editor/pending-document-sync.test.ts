import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import type { WebStorageItem } from '@/lib/browser-storage/web-storage';
import {
  CLEANUP_RETRY_MAX_MS,
  PENDING_LEASE_MS,
  PendingDocumentSync,
  UNREADABLE_PASS_MAX_MS,
} from './pending-document-sync';
import { ProviderPool } from './provider-pool.test-helper';

let pool: ProviderPool;
let sync: PendingDocumentSync;

afterEach(() => {
  sync?.dispose();
  pool?.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const changeListeners: (() => void)[] = [];

function recordOver(read: () => string | null, write: (value: string) => void = () => {}) {
  const record: WebStorageItem = {
    readOrThrow: read,
    read: () => {
      try {
        return read();
      } catch (error) {
        if (error instanceof DOMException) return null;
        throw error;
      }
    },
    write: (value) => {
      write(value);
      return true;
    },
    remove: () => true,
    watch: (onChange) => {
      const listener = () => onChange(read());
      changeListeners.push(listener);
      return () => changeListeners.splice(changeListeners.indexOf(listener), 1);
    },
  };
  return () => ({ key: 'test-project', record });
}

function syncOver(
  records: () => Record<string, string>,
  host: Partial<ConstructorParameters<typeof PendingDocumentSync>[0]> = {},
) {
  return new PendingDocumentSync({
    slot: recordOver(() => JSON.stringify(records())),
    entry: () => undefined,
    open: () => null,
    isMounted: () => false,
    isShown: () => false,
    blocked: () => false,
    connect: () => {},
    suspend: () => {},
    release: () => {},
    changed: () => {},
    isLocalEdit: () => true,
    ...host,
  });
}

test.each([false, true])(
  'a renamed persisted document drains under its new name, destination already pending=%s',
  async (targetPending) => {
    vi.useFakeTimers();
    let records = JSON.stringify({
      old: 'source-revision',
      ...(targetPending ? { renamed: 'target-revision' } : {}),
    });
    const open = vi.fn(() => null);
    sync = new PendingDocumentSync({
      slot: recordOver(
        () => records,
        (value) => {
          records = value;
        },
      ),
      entry: () => undefined,
      open,
      isMounted: () => false,
      isShown: () => false,
      blocked: () => false,
      connect: () => {},
      suspend: () => {},
      release: () => {},
      changed: () => {},
      isLocalEdit: () => true,
    });
    sync.remapDocument('old', 'renamed');
    expect(JSON.parse(records)).toEqual({
      renamed: targetPending ? 'target-revision' : 'source-revision',
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(open.mock.calls).toEqual([['renamed']]);
    expect(sync.hasWaitingDocuments()).toBe(true);
  },
);

test('a timed-out background document does not starve other persisted documents or lose its slot', async () => {
  vi.useFakeTimers();
  pool = new ProviderPool(2, 'ws://127.0.0.1:1', { storageScope: undefined });
  const first = pool.open('first');
  const second = pool.open('second');
  if (first?.kind !== 'active' || second?.kind !== 'active') throw new Error('expected entries');
  const resident = new Map<string, typeof first>();
  const pending = JSON.stringify({ first: 'revision-one', second: 'revision-two' });
  const open = vi.fn((docName: string) => {
    if (resident.size >= 2) return null;
    const entry = docName === 'first' ? first : second;
    resident.set(docName, entry);
    return entry;
  });
  const release = vi.fn();
  const suspend = vi.fn();
  sync = new PendingDocumentSync({
    slot: recordOver(() => pending),
    entry: (docName) => resident.get(docName),
    open,
    isMounted: () => false,
    isShown: () => false,
    blocked: () => false,
    connect: () => {},
    suspend,
    release,
    changed: () => {},
    isLocalEdit: () => true,
  });
  sync.wake();
  await vi.advanceTimersByTimeAsync(500);
  expect(open.mock.calls).toEqual([['first']]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(open.mock.calls).toEqual([['first'], ['second']]);
  expect(suspend).toHaveBeenCalledWith(first);
  expect(release).not.toHaveBeenCalled();
  expect(resident.get('first')).toBe(first);
  expect(resident.size).toBe(2);
  expect(sync.hasWaitingDocuments()).toBe(true);
});

test.each([
  { written: 'by a tab that is still renewing it', age: 0, drainsAfter: PENDING_LEASE_MS },
  { written: 'by a tab that stopped renewing it', age: PENDING_LEASE_MS, drainsAfter: 0 },
  { written: 'by an earlier version of the app', age: null, drainsAfter: 0 },
])(
  'another tab’s pending document written $written is drained once its lease lapses',
  async ({ age, drainsAfter }) => {
    vi.useFakeTimers();
    const revision = age === null ? 'legacy-revision' : `${Date.now() - age}.other-tab`;
    const open = vi.fn(() => null);
    sync = syncOver(() => ({ shared: revision }), { open });
    sync.wake();
    await vi.advanceTimersByTimeAsync(Math.max(drainsAfter - 300, 0));
    expect(open).toHaveBeenCalledTimes(drainsAfter === 0 ? 1 : 0);
    await vi.advanceTimersByTimeAsync(600);
    expect(open.mock.calls[0]).toEqual(['shared']);
  },
);

function syncWithSavedMarker() {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const state = {
    records: JSON.stringify({ saved: 'saved-revision', other: 'other-revision' }),
    writable: false,
    attempts: [] as number[],
    savedMarkers: JSON.stringify({ saved: ['saved-revision'] }) as string | null,
  };
  sync = new PendingDocumentSync({
    slot: () => ({
      key: 'test-project',
      record: {
        readOrThrow: () => state.records,
        read: () => state.records,
        write: (value) => {
          state.attempts.push(performance.now());
          if (!state.writable) return false;
          state.records = value;
          return true;
        },
        remove: () => true,
        watch: () => () => {},
      },
      savedMarkers: {
        read: () => state.savedMarkers,
        write: (value) => {
          state.savedMarkers = value;
          return true;
        },
        remove: () => {
          state.savedMarkers = null;
          return true;
        },
        watch: () => () => {},
      },
    }),
    entry: () => undefined,
    open: () => null,
    isMounted: () => false,
    isShown: () => false,
    blocked: () => true,
    connect: () => {},
    suspend: () => {},
    release: () => {},
    changed: () => {},
    isLocalEdit: () => true,
  });
  return state;
}

test('a page saved before a reload is not reported as waiting, and its mark is removed after waits that double up to their cap while the browser refuses to write the record, though no storage event comes', async () => {
  vi.useFakeTimers();
  const state = syncWithSavedMarker();

  sync.wake();
  for (let elapsed = 0; elapsed < 150_000; elapsed += 100) {
    expect(sync.waitingDocNames()).toEqual(['other']);
    await vi.advanceTimersByTimeAsync(100);
  }
  const waits = state.attempts.slice(1).map((at, index) => at - (state.attempts[index] ?? at));
  const expected = [250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000];
  expect(waits).toHaveLength(expected.length);
  expect(waits.map((wait, index) => Math.floor((wait - (expected[index] ?? 0)) / 100))).toEqual(
    expected.map(() => 0),
  );
  expect(JSON.parse(state.records)).toEqual({ saved: 'saved-revision', other: 'other-revision' });

  state.writable = true;
  await vi.advanceTimersByTimeAsync(CLEANUP_RETRY_MAX_MS);

  expect(JSON.parse(state.records)).toEqual({ other: 'other-revision' });
  expect(state.savedMarkers).toBeNull();
});

test('a saved page’s mark that the browser refused to remove is removed after the first wait, though the wall clock moves back', async () => {
  vi.useFakeTimers();
  const state = syncWithSavedMarker();
  sync.wake();
  await vi.advanceTimersByTimeAsync(100);
  expect(state.attempts).toHaveLength(1);

  vi.setSystemTime(Date.now() - 60_000);
  state.writable = true;
  await vi.advanceTimersByTimeAsync(1_000);

  expect(JSON.parse(state.records)).toEqual({ other: 'other-revision' });
});

test('another tab’s pending document is dropped once that tab acknowledges it', async () => {
  vi.useFakeTimers();
  let records: Record<string, string> = { shared: `${Date.now()}.other-tab` };
  const open = vi.fn(() => null);
  sync = syncOver(() => records, { open });
  sync.wake();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(sync.hasWaitingDocuments()).toBe(true);
  records = {};
  await vi.advanceTimersByTimeAsync(PENDING_LEASE_MS);
  expect(open).not.toHaveBeenCalled();
  expect(sync.hasWaitingDocuments()).toBe(false);
});

test('a page that another tab saves before this tab’s next pass is reported as saved', async () => {
  vi.useFakeTimers();
  let records: Record<string, string> = { shared: `${Date.now()}.other-tab` };
  const reported: string[][] = [];
  sync = syncOver(() => records, { changed: () => reported.push(sync.waitingDocNames()) });
  expect(sync.waitingDocNames()).toEqual(['shared']);

  records = {};
  for (const listener of changeListeners) listener();
  await vi.advanceTimersByTimeAsync(0);

  expect(reported).toEqual([[]]);
});

test('another tab’s pending document is not reported as saved while the browser refuses to read its record', async () => {
  vi.useFakeTimers();
  let refused = false;
  let refusedReads = 0;
  let records: Record<string, string> = { shared: `${Date.now()}.other-tab` };
  const reported: string[][] = [];
  const open = vi.fn(() => null);
  sync = syncOver(
    () => {
      if (refused) {
        refusedReads += 1;
        throw new DOMException('The operation is insecure.', 'SecurityError');
      }
      return records;
    },
    { open, changed: () => reported.push(sync.waitingDocNames()) },
  );
  expect(sync.waitingDocNames()).toEqual(['shared']);
  expect(sync.unreadableDocNames()).toEqual([]);
  sync.wake();
  await vi.advanceTimersByTimeAsync(1_000);

  refused = true;
  await vi.advanceTimersByTimeAsync(PENDING_LEASE_MS * 2);
  expect(refusedReads).toBeLessThanOrEqual(10);
  expect(open).not.toHaveBeenCalled();
  expect(reported).toEqual([['shared']]);
  expect(sync.waitingDocNames()).toEqual(['shared']);
  expect(sync.unreadableDocNames()).toEqual(['shared']);
  expect(sync.diagnostic('shared')).toEqual({ storedLease: 'unreadable', editedHere: null });
  expect(sync.diagnostic('never-listed')).toBeNull();
  expect(sync.hasWaitingDocuments()).toBe(true);
  expect(sync.pendingDocNames()).toEqual([]);

  records = {};
  refused = false;
  await vi.advanceTimersByTimeAsync(UNREADABLE_PASS_MAX_MS);
  expect(reported).toEqual([['shared'], []]);
  expect(sync.hasWaitingDocuments()).toBe(false);
});

test('the status hears when the browser starts and stops refusing to read the record of a page that still waits', async () => {
  vi.useFakeTimers();
  let refused = false;
  const revision = `${Date.now()}.other-tab`;
  const reported: string[][] = [];
  sync = syncOver(
    () => {
      if (refused) throw new DOMException('The operation is insecure.', 'SecurityError');
      return { shared: revision };
    },
    { changed: () => reported.push(sync.unreadableDocNames()) },
  );
  expect(sync.waitingDocNames()).toEqual(['shared']);
  sync.wake();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(reported).toEqual([]);

  refused = true;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(reported).toEqual([['shared']]);

  refused = false;
  await vi.advanceTimersByTimeAsync(UNREADABLE_PASS_MAX_MS);
  expect(reported).toEqual([['shared'], []]);
  expect(sync.waitingDocNames()).toEqual(['shared']);
});

test.each([
  { clock: 'steady', jumpMs: 0 },
  { clock: 'moved forward by the system', jumpMs: 60_000 },
])(
  'a storage change runs the next pass at once, though the browser’s refusal to read the record had spaced the passes out, with the wall clock $clock',
  async ({ jumpMs }) => {
    vi.useFakeTimers();
    let refused = false;
    let refusedReads = 0;
    let records: Record<string, string> = { shared: `${Date.now()}.other-tab` };
    const reported: string[][] = [];
    sync = syncOver(
      () => {
        if (!refused) return records;
        refusedReads += 1;
        throw new DOMException('The operation is insecure.', 'SecurityError');
      },
      { changed: () => reported.push(sync.waitingDocNames()) },
    );
    expect(sync.waitingDocNames()).toEqual(['shared']);
    sync.wake();
    await vi.advanceTimersByTimeAsync(1_000);
    refused = true;
    await vi.advanceTimersByTimeAsync(UNREADABLE_PASS_MAX_MS * 3);
    const readsBeforePass = refusedReads;
    for (
      let waited = 0;
      refusedReads === readsBeforePass && waited <= UNREADABLE_PASS_MAX_MS;
      waited += 10
    )
      await vi.advanceTimersByTimeAsync(10);
    expect(refusedReads).toBe(readsBeforePass + 1);
    vi.setSystemTime(Date.now() + jumpMs);

    refused = false;
    records = {};
    for (const listener of changeListeners) listener();
    await vi.advanceTimersByTimeAsync(10);

    expect(reported.at(-1)).toEqual([]);
    expect(sync.hasWaitingDocuments()).toBe(false);
  },
);

test('a page this tab already read as saved does not come back while the browser refuses to read its record', async () => {
  vi.useFakeTimers();
  let refused = false;
  let records: Record<string, string> = { shared: `${Date.now()}.other-tab` };
  const reported: string[][] = [];
  sync = syncOver(
    () => {
      if (refused) throw new DOMException('The operation is insecure.', 'SecurityError');
      return records;
    },
    { changed: () => reported.push(sync.waitingDocNames()) },
  );
  expect(sync.waitingDocNames()).toEqual(['shared']);
  records = {};
  expect(sync.waitingDocNames()).toEqual([]);

  refused = true;
  expect(sync.waitingDocNames()).toEqual([]);
  expect(sync.hasWaitingDocuments()).toBe(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(reported).toEqual([[]]);
});

test.each([
  { gone: 'renamed', leave: () => sync.remapDocument('draft', 'launch-plan') },
  { gone: 'discarded', leave: () => sync.forgetDocument('draft') },
])(
  'a page $gone here while the browser refuses to read its record no longer waits under its old name',
  ({ leave }) => {
    vi.useFakeTimers();
    let refused = false;
    sync = syncOver(() => {
      if (refused) throw new DOMException('The operation is insecure.', 'SecurityError');
      return { draft: `${Date.now()}.other-tab` };
    });
    expect(sync.waitingDocNames()).toEqual(['draft']);
    refused = true;

    leave();

    expect(sync.waitingDocNames()).not.toContain('draft');
  },
);

test('storage writes from a tab that is typing keep the retry backoff of a failing background document', async () => {
  vi.useFakeTimers();
  pool = new ProviderPool(1, 'ws://127.0.0.1:1', { storageScope: undefined });
  const failing = pool.open('failing');
  if (failing?.kind !== 'active') throw new Error('expected an entry');
  const connect = vi.fn();
  sync = syncOver(() => ({ failing: 'legacy-revision' }), { entry: () => failing, connect });
  sync.wake();
  await vi.advanceTimersByTimeAsync(10_100);
  expect(connect).toHaveBeenCalledTimes(1);
  expect(sync.reservePendingDrain()).toBe(false);

  for (let keystroke = 0; keystroke < 10; keystroke += 1) {
    for (const listener of changeListeners) listener();
    await vi.advanceTimersByTimeAsync(50);
  }
  expect(connect).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(connect).toHaveBeenCalledTimes(2);
  expect(sync.reservePendingDrain()).toBe(true);
});

function trackingSync(read: () => string, write: (value: string) => void) {
  return new PendingDocumentSync({
    slot: recordOver(read, write),
    entry: () => undefined,
    open: () => null,
    isMounted: () => false,
    isShown: () => false,
    blocked: () => false,
    connect: () => {},
    suspend: () => {},
    release: () => {},
    changed: () => {},
    isLocalEdit: () => true,
  });
}

test.each([
  { origin: Object.freeze({ kind: 'tab-replay' }), label: 'tab-replay' },
  { origin: Symbol('mermaid-diagram-edit'), label: 'mermaid-diagram-edit' },
  { origin: null, label: 'none' },
  { origin: { binding: true }, label: 'object' },
])(
  'a page edited in this window says how long ago and by what ($label), and pages it only found stored say whose lease they hold',
  ({ origin, label }) => {
    vi.useFakeTimers();
    let records = JSON.stringify({
      earlier: '0.released-by-a-closed-window',
      crashed: `${Date.now() - PENDING_LEASE_MS}.stopped-renewing`,
    });
    pool = new ProviderPool(1, 'ws://127.0.0.1:1', { storageScope: undefined });
    const entry = pool.open('notes');
    if (entry?.kind !== 'active') throw new Error('expected an active entry');
    sync = trackingSync(
      () => records,
      (value) => {
        records = value;
      },
    );
    sync.track(entry);
    const document = entry.provider.document;
    document.transact(() => document.getText('source').insert(0, 'typed'), origin);
    vi.setSystemTime(Date.now() + 1_000);

    expect(sync.diagnostic('notes')).toEqual({
      storedLease: 'live',
      editedHere: { agoMs: 1_000, origin: label },
    });
    expect(sync.diagnostic('earlier')).toEqual({ storedLease: 'released', editedHere: null });
    expect(sync.diagnostic('crashed')).toEqual({ storedLease: 'stale', editedHere: null });
    expect(sync.diagnostic('never-edited')).toBeNull();
  },
);

test('a page edited in this window and then renamed still says this window edited it', () => {
  vi.useFakeTimers();
  let records = '{}';
  pool = new ProviderPool(1, 'ws://127.0.0.1:1', { storageScope: undefined });
  const entry = pool.open('draft');
  if (entry?.kind !== 'active') throw new Error('expected an active entry');
  sync = trackingSync(
    () => records,
    (value) => {
      records = value;
    },
  );
  sync.track(entry);
  const document = entry.provider.document;
  document.transact(() => document.getText('source').insert(0, 'typed'), null);
  vi.setSystemTime(Date.now() + 500);

  sync.remapDocument('draft', 'launch-plan');

  expect(sync.diagnostic('launch-plan')?.editedHere).toEqual({ agoMs: 500, origin: 'none' });
  expect(sync.diagnostic('draft')).toBeNull();
});
