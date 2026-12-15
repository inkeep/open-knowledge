import { getMetrics } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { RebuildGuardDocState, RebuildGuardStore, RebuildMarker } from '../db/contract.ts';
import {
  createRebuildGuard,
  REBUILD_WATCH_BYTES,
  type RebuildAdmission,
  RebuildRefusedError,
  type RebuildRequest,
  withRebuildGuard,
} from './rebuild-guard.ts';

const BIG = REBUILD_WATCH_BYTES;

function memoryStore() {
  let marker: RebuildMarker | undefined;
  const docs = new Map<string, RebuildGuardDocState>();
  const writes: RebuildMarker[] = [];
  const store: RebuildGuardStore & { failNextMarkerWrite: boolean } = {
    failNextMarkerWrite: false,
    readMarker: () => marker,
    writeMarker(next) {
      if (store.failNextMarkerWrite) {
        store.failNextMarkerWrite = false;
        throw new Error('storage write failed');
      }
      writes.push(next);
      marker = next;
    },
    deleteMarker() {
      marker = undefined;
    },
    readDoc: (docId, epoch) => docs.get(`${docId}:${epoch}`),
    writeDoc(docId, epoch, state) {
      docs.set(`${docId}:${epoch}`, state);
    },
    deleteDoc(docId) {
      for (const key of docs.keys()) if (key.startsWith(`${docId}:`)) docs.delete(key);
    },
  };
  return { store, writes, docs, marker: () => marker };
}

function deferred() {
  return Promise.withResolvers<void>();
}

function setup(confirm: () => Promise<void> = async () => {}) {
  const memory = memoryStore();
  const events: Record<string, unknown>[] = [];
  const start = () =>
    createRebuildGuard({
      store: memory.store,
      flush: (writeMarker) => {
        writeMarker();
        return confirm();
      },
      instance: 'instance-1',
      now: () => 1_000,
      log: { warn: (fields) => events.push(fields) },
    });
  const harness = {
    ...memory,
    events,
    guard: start(),
    restart(cause: Parameters<ReturnType<typeof start>['recover']>[0]) {
      harness.guard = start();
      harness.guard.recover(cause);
    },
  };
  return harness;
}

const request = (overrides: Partial<RebuildRequest> = {}): RebuildRequest => ({
  caller: 'search-projection',
  docId: 'doc-a',
  epoch: 'epoch-1',
  storedBytes: BIG,
  ...overrides,
});

function watched(admission: RebuildAdmission) {
  if (admission.kind !== 'watched') throw new Error(`expected watched, got ${admission.kind}`);
  return admission;
}

async function crashDuring(
  harness: ReturnType<typeof setup>,
  overrides: Partial<RebuildRequest> = {},
): Promise<void> {
  watched(await harness.guard.admit(request(overrides)));
  harness.restart('idle-restart');
}

afterEach(() => {
  vi.useRealTimers();
});

describe('watched rebuilds', () => {
  test('a page under the watch size takes no marker, flush or lock', async () => {
    const flush = vi.fn(async () => {});
    const harness = setup(flush);
    const held = watched(await harness.guard.admit(request()));

    await expect(
      harness.guard.admit(request({ docId: 'doc-small', storedBytes: BIG - 1 })),
    ).resolves.toEqual({ kind: 'unwatched' });

    expect(harness.writes).toHaveLength(1);
    expect(flush).toHaveBeenCalledTimes(1);
    held.release('done');
  });

  test('the marker is flushed before the rebuild is admitted', async () => {
    const flushed = deferred();
    const harness = setup(() => flushed.promise);
    let admitted = false;
    const admission = harness.guard.admit(request()).then((value) => {
      admitted = true;
      return value;
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(harness.marker()).toMatchObject({ docId: 'doc-a', caller: 'search-projection' });
    expect(admitted).toBe(false);

    flushed.resolve();
    watched(await admission).release('done');
    expect(harness.marker()).toBeUndefined();
  });

  test('a rebuild run through the guard reads nothing before the flush resolves', async () => {
    const flushed = deferred();
    const harness = setup(() => flushed.promise);
    const reads: string[] = [];
    const run = withRebuildGuard(harness.guard, request(), async () => {
      reads.push('payload');
      return 'rebuilt';
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reads).toEqual([]);
    flushed.resolve();

    await expect(run).resolves.toBe('rebuilt');
    expect(reads).toEqual(['payload']);
  });
});

describe('strikes and quarantine', () => {
  test('a deploy or a hibernation wake clears the marker without a strike', async () => {
    for (const cause of ['new-version', 'hibernation-wake'] as const) {
      const harness = setup();
      watched(await harness.guard.admit(request()));

      harness.restart(cause);

      expect(harness.marker()).toBeUndefined();
      expect(harness.docs.size).toBe(0);
    }
  });

  test('an idle restart with a marker counts one strike and logs it', async () => {
    const harness = setup();

    await crashDuring(harness);

    expect(harness.marker()).toBeUndefined();
    expect(harness.store.readDoc('doc-a', 'epoch-1')).toEqual({
      strikes: { 'search-projection': 1 },
      lastCaller: 'search-projection',
      lastStoredBytes: BIG,
    });
    expect(harness.events).toContainEqual(
      expect.objectContaining({ event: 'rebuild.strike', docId: 'doc-a', strikes: 1 }),
    );
    expect(
      harness.guard.check({ caller: 'open', docId: 'doc-a', epoch: 'epoch-1' }),
    ).toBeUndefined();
  });

  test('a restart without a marker counts nothing', () => {
    const harness = setup();

    harness.restart('idle-restart');

    expect(harness.docs.size).toBe(0);
  });

  test('two crashes by one caller kind quarantine the document', async () => {
    const harness = setup();
    const quarantinesBefore = getMetrics().rebuildQuarantines;

    await crashDuring(harness);
    await crashDuring(harness);

    expect(getMetrics().rebuildQuarantines - quarantinesBefore).toBe(1);

    expect(harness.guard.check({ caller: 'open', docId: 'doc-a', epoch: 'epoch-1' })).toBe(
      'quarantined',
    );
    expect(harness.events).toContainEqual(
      expect.objectContaining({
        event: 'rebuild.quarantined',
        docId: 'doc-a',
        caller: 'search-projection',
        storedBytes: BIG,
      }),
    );
    const refusalsBefore = getMetrics().rebuildRefusals;
    await expect(harness.guard.admit(request({ caller: 'open' }))).resolves.toEqual({
      kind: 'refused',
      reason: 'quarantined',
    });
    expect(getMetrics().rebuildRefusals - refusalsBefore).toBe(1);
    expect(harness.writes).toHaveLength(2);
  });

  test('one crash each by two caller kinds does not quarantine', async () => {
    const harness = setup();

    await crashDuring(harness, { caller: 'search-projection' });
    await crashDuring(harness, { caller: 'open' });

    expect(
      harness.guard.check({ caller: 'open', docId: 'doc-a', epoch: 'epoch-1' }),
    ).toBeUndefined();
  });

  test('a success clears only the same caller kind strikes', async () => {
    const harness = setup();
    await crashDuring(harness, { caller: 'open' });
    await crashDuring(harness, { caller: 'search-projection' });

    watched(await harness.guard.admit(request({ caller: 'search-projection' }))).release('done');
    await crashDuring(harness, { caller: 'open' });

    expect(harness.store.readDoc('doc-a', 'epoch-1')?.strikes).toEqual({ open: 2 });
    expect(harness.guard.check({ caller: 'open', docId: 'doc-a', epoch: 'epoch-1' })).toBe(
      'quarantined',
    );
  });

  test('a quarantine is kept per epoch and erasing the document deletes it', async () => {
    const harness = setup();
    await crashDuring(harness);
    await crashDuring(harness);

    expect(
      harness.guard.check({ caller: 'open', docId: 'doc-a', epoch: 'epoch-2' }),
    ).toBeUndefined();
    harness.guard.forget('doc-a');

    expect(
      harness.guard.check({ caller: 'open', docId: 'doc-a', epoch: 'epoch-1' }),
    ).toBeUndefined();
  });
});

describe('refusals leave nothing behind', () => {
  test('a marker write that throws refuses as busy and releases the lock', async () => {
    const harness = setup();
    harness.store.failNextMarkerWrite = true;

    await expect(harness.guard.admit(request())).resolves.toEqual({
      kind: 'refused',
      reason: 'busy',
    });

    expect(harness.events).toContainEqual(
      expect.objectContaining({
        event: 'rebuild.refused',
        reason: 'busy',
        cause: 'marker-write-failed',
        err: expect.objectContaining({ message: 'storage write failed' }),
      }),
    );
    expect(harness.marker()).toBeUndefined();
    watched(await harness.guard.admit(request({ docId: 'doc-b' }))).release('done');
  });

  test('a flush that does not resolve within 10 s refuses as busy and deletes the marker', async () => {
    vi.useFakeTimers();
    const harness = setup(() => new Promise<void>(() => {}));
    const admission = harness.guard.admit(request());

    await vi.advanceTimersByTimeAsync(10_000);

    await expect(admission).resolves.toEqual({ kind: 'refused', reason: 'busy' });
    expect(harness.events).toContainEqual(
      expect.objectContaining({ event: 'rebuild.refused', cause: 'flush-timeout' }),
    );
    expect(harness.marker()).toBeUndefined();
  });

  test('a marker write that lands after the flush timed out leaves no marker', async () => {
    vi.useFakeTimers();
    let late: (() => void) | undefined;
    const memory = memoryStore();
    const guard = createRebuildGuard({
      store: memory.store,
      flush: (writeMarker) =>
        new Promise<void>((resolve) => {
          late = () => {
            writeMarker();
            resolve();
          };
        }),
      instance: 'instance-1',
      log: { warn() {} },
    });
    const admission = guard.admit(request());

    await vi.advanceTimersByTimeAsync(10_000);
    await expect(admission).resolves.toEqual({ kind: 'refused', reason: 'busy' });
    late?.();

    expect(memory.writes).toEqual([]);
    expect(memory.marker()).toBeUndefined();
  });

  test('a flush that throws rejects the rebuild, frees the lock and leaves no marker', async () => {
    let fail = true;
    const memory = memoryStore();
    const guard = createRebuildGuard({
      store: memory.store,
      flush: async (writeMarker) => {
        writeMarker();
        if (fail) throw new Error('flushed inside a database operation');
      },
      instance: 'instance-1',
      log: { warn() {} },
    });

    await expect(guard.admit(request())).rejects.toThrow('flushed inside a database operation');

    expect(memory.marker()).toBeUndefined();
    fail = false;
    watched(await guard.admit(request({ docId: 'doc-b' }))).release('done');
    expect(memory.marker()).toBeUndefined();
  });

  test('a rebuild that waits 10 s for the lock refuses as busy, and the lock still frees', async () => {
    vi.useFakeTimers();
    const harness = setup();
    const first = watched(await harness.guard.admit(request()));
    const waiting = harness.guard.admit(request({ docId: 'doc-b' }));

    await vi.advanceTimersByTimeAsync(10_000);
    await expect(waiting).resolves.toEqual({ kind: 'refused', reason: 'busy' });
    expect(harness.events).toContainEqual(
      expect.objectContaining({ event: 'rebuild.refused', docId: 'doc-b', cause: 'lock-timeout' }),
    );
    expect(harness.marker()).toMatchObject({ docId: 'doc-a' });

    first.release('done');
    const next = watched(await harness.guard.admit(request({ docId: 'doc-c' })));
    expect(harness.marker()).toMatchObject({ docId: 'doc-c' });
    next.release('done');
  });

  test.each(['done', 'threw'] as const)(
    'releasing with %s clears the marker and frees the lock',
    async (outcome) => {
      const harness = setup();
      watched(await harness.guard.admit(request())).release(outcome);

      expect(harness.marker()).toBeUndefined();
      const next = watched(await harness.guard.admit(request({ docId: 'doc-b' })));
      next.release('done');
      expect(harness.marker()).toBeUndefined();
    },
  );

  test('a thrown rebuild keeps earlier strikes', async () => {
    const harness = setup();
    await crashDuring(harness);

    watched(await harness.guard.admit(request())).release('threw');

    expect(harness.store.readDoc('doc-a', 'epoch-1')?.strikes).toEqual({
      'search-projection': 1,
    });
  });

  test('a body that throws through the guard releases the span', async () => {
    const harness = setup();

    await expect(
      withRebuildGuard(harness.guard, request(), async () => {
        throw new Error('rebuild failed');
      }),
    ).rejects.toThrow('rebuild failed');

    expect(harness.marker()).toBeUndefined();
    watched(await harness.guard.admit(request({ docId: 'doc-b' }))).release('done');
  });

  test('a quarantined document is refused through the guard with a typed error', async () => {
    const harness = setup();
    await crashDuring(harness);
    await crashDuring(harness);
    const body = vi.fn(async () => 'rebuilt');

    await expect(withRebuildGuard(harness.guard, request(), body)).rejects.toBeInstanceOf(
      RebuildRefusedError,
    );
    expect(body).not.toHaveBeenCalled();
  });
});

describe('one span per object', () => {
  test('a second rebuild of the same page during the flush joins the span with no second marker', async () => {
    const flushed = deferred();
    const harness = setup(() => flushed.promise);
    const first = harness.guard.admit(request({ caller: 'open' }));
    const second = harness.guard.admit(request({ caller: 'open' }));

    flushed.resolve();
    const [a, b] = [watched(await first), watched(await second)];

    expect(harness.writes).toHaveLength(1);
    a.release('done');
    expect(harness.marker()).toMatchObject({ docId: 'doc-a' });
    b.release('done');
    expect(harness.marker()).toBeUndefined();
  });

  test('a joined span whose flush fails refuses every holder and leaves no marker', async () => {
    vi.useFakeTimers();
    let hang = true;
    const harness = setup(() => (hang ? new Promise<void>(() => {}) : Promise.resolve()));
    const first = harness.guard.admit(request({ caller: 'open' }));
    const second = harness.guard.admit(request({ caller: 'open' }));

    await vi.advanceTimersByTimeAsync(10_000);

    await expect(first).resolves.toEqual({ kind: 'refused', reason: 'busy' });
    await expect(second).resolves.toEqual({ kind: 'refused', reason: 'busy' });
    expect(harness.marker()).toBeUndefined();
    hang = false;
    vi.useRealTimers();
    watched(await harness.guard.admit(request({ docId: 'doc-b' }))).release('done');
  });

  test('a rebuild that joined a span whose flush throws is refused as busy instead of waiting forever', async () => {
    const flushed = deferred();
    let fail = true;
    const harness = setup(async () => {
      await flushed.promise;
      if (fail) throw new Error('flushed inside a database operation');
    });
    const owner = harness.guard.admit(request({ caller: 'open' }));
    const joiner = harness.guard.admit(request({ caller: 'open' }));

    flushed.resolve();
    const [ownerResult, joinerResult] = await Promise.allSettled([owner, joiner]);

    expect(ownerResult).toMatchObject({
      status: 'rejected',
      reason: { message: 'flushed inside a database operation' },
    });
    expect(joinerResult).toEqual({
      status: 'fulfilled',
      value: { kind: 'refused', reason: 'busy' },
    });
    expect(harness.events).toContainEqual(
      expect.objectContaining({ event: 'rebuild.refused', cause: 'flush-failed' }),
    );
    expect(harness.marker()).toBeUndefined();
    fail = false;
    watched(await harness.guard.admit(request({ docId: 'doc-b' }))).release('done');
  });

  test('a crash in another page rebuild started inside a span strikes that page, not the span page', async () => {
    const harness = setup();
    const crashing = deferred();
    let nested: Promise<void> | undefined;

    await withRebuildGuard(harness.guard, request({ caller: 'open' }), async () => {
      nested = withRebuildGuard(
        harness.guard,
        request({ caller: 'keyframe', docId: 'doc-b' }),
        () => crashing.promise,
      );
    });
    await vi.waitFor(() => expect(harness.marker()).toMatchObject({ docId: 'doc-b' }));
    harness.restart('idle-restart');

    expect(harness.store.readDoc('doc-b', 'epoch-1')?.strikes).toEqual({ keyframe: 1 });
    expect(harness.store.readDoc('doc-a', 'epoch-1')).toBeUndefined();
    crashing.resolve();
    await nested;
  });

  test('a rebuild of the same page started inside its span joins it without waiting', async () => {
    const harness = setup();

    await withRebuildGuard(harness.guard, request({ caller: 'open' }), () =>
      withRebuildGuard(harness.guard, request({ caller: 'stored-head-read' }), async () => {
        expect(harness.marker()).toMatchObject({ docId: 'doc-a', caller: 'open' });
      }),
    );

    expect(harness.writes).toHaveLength(1);
    expect(harness.marker()).toBeUndefined();
  });
});
