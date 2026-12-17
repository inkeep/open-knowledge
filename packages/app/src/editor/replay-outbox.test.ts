import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import {
  consumeReplayOutboxEntry,
  REPLAY_OUTBOX_TIMEOUT_MS,
  ReplayOutboxTimeoutError,
  readReplayOutboxEntry,
  returnReplayOutboxEntry,
  writeReplayOutboxEntry,
} from './replay-outbox';
import { localBrainScope, TEST_LOCAL_BRAIN_ID } from './stored-names.test-helper';

const SCOPE = localBrainScope();

function outboxName(branch: string, documentPath: string, brainId = TEST_LOCAL_BRAIN_ID): string {
  return `ok@local/${brainId}:replay-outbox-v1:${encodeURIComponent(branch)}:${encodeURIComponent(documentPath)}`;
}

function bytes(...vals: number[]): Uint8Array {
  return new Uint8Array(vals);
}

async function hasOutboxDb(dbName: string): Promise<boolean> {
  const dbs = await indexedDB.databases();
  return dbs.some((d) => d.name === dbName);
}

async function withoutDatabasesApi(body: () => Promise<void>): Promise<void> {
  const factory = indexedDB as unknown as { databases?: unknown };
  factory.databases = undefined;
  try {
    await body();
  } finally {
    delete factory.databases;
  }
}

function holdDatabaseDiscovery(): () => Promise<void> {
  const listDatabases = indexedDB.databases.bind(indexedDB);
  const release = Promise.withResolvers<void>();
  vi.spyOn(indexedDB, 'databases').mockImplementationOnce(async () => {
    await release.promise;
    return listDatabases();
  });
  return async () => release.resolve();
}

async function holdOutboxWrites(dbName: string): Promise<() => Promise<void>> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(dbName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const blocker = db.transaction('entry', 'readwrite');
  const running = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  blocker.addEventListener('complete', () => finished.resolve(), { once: true });
  let releasing = false;
  const spin = () => {
    const request = blocker.objectStore('entry').count();
    request.onsuccess = () => {
      running.resolve();
      if (!releasing) spin();
    };
  };
  spin();
  await running.promise;
  return async () => {
    releasing = true;
    await finished.promise;
    db.close();
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('replay-outbox', () => {
  it('round-trips a written entry byte-for-byte', async () => {
    await writeReplayOutboxEntry(
      { branch: 'main', documentPath: 'doc-a', storageScope: SCOPE },
      {
        delta: bytes(1, 2, 3),
        fullState: bytes(9, 8, 7, 6),
      },
    );
    const read = await readReplayOutboxEntry({
      branch: 'main',
      documentPath: 'doc-a',
      storageScope: SCOPE,
    });
    expect(read).not.toBeNull();
    expect(Array.from(read?.delta ?? [])).toEqual([1, 2, 3]);
    expect(Array.from(read?.fullState ?? [])).toEqual([9, 8, 7, 6]);
  });

  it('returns null and creates no database when no outbox exists', async () => {
    const read = await readReplayOutboxEntry({
      branch: 'main',
      documentPath: 'never-written',
      storageScope: SCOPE,
    });
    expect(read).toBeNull();
    expect(await hasOutboxDb(outboxName('main', 'never-written'))).toBe(false);
  });

  it('a consumed entry reads back as null', async () => {
    await writeReplayOutboxEntry(
      { branch: 'main', documentPath: 'doc-b', storageScope: SCOPE },
      { delta: bytes(1), fullState: bytes(2) },
    );
    await consumeReplayOutboxEntry({ branch: 'main', documentPath: 'doc-b', storageScope: SCOPE });
    expect(
      await readReplayOutboxEntry({ branch: 'main', documentPath: 'doc-b', storageScope: SCOPE }),
    ).toBeNull();
  });

  it('consume reports whether IT removed a live record', async () => {
    await writeReplayOutboxEntry(
      { branch: 'main', documentPath: 'doc-claim', storageScope: SCOPE },
      { delta: bytes(1), fullState: bytes(2) },
    );
    expect(
      await consumeReplayOutboxEntry({
        branch: 'main',
        documentPath: 'doc-claim',
        storageScope: SCOPE,
      }),
    ).toBe(true);
    expect(
      await consumeReplayOutboxEntry({
        branch: 'main',
        documentPath: 'doc-claim',
        storageScope: SCOPE,
      }),
    ).toBe(false);
    expect(
      await consumeReplayOutboxEntry({
        branch: 'main',
        documentPath: 'doc-claim-absent',
        storageScope: SCOPE,
      }),
    ).toBe(false);
  });

  it('concurrent consumers of one record: exactly one claims it', async () => {
    await writeReplayOutboxEntry(
      { branch: 'main', documentPath: 'doc-race', storageScope: SCOPE },
      { delta: bytes(7), fullState: bytes(8) },
    );

    const results = await Promise.all([
      consumeReplayOutboxEntry({ branch: 'main', documentPath: 'doc-race', storageScope: SCOPE }),
      consumeReplayOutboxEntry({ branch: 'main', documentPath: 'doc-race', storageScope: SCOPE }),
      consumeReplayOutboxEntry({ branch: 'main', documentPath: 'doc-race', storageScope: SCOPE }),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(
      await readReplayOutboxEntry({
        branch: 'main',
        documentPath: 'doc-race',
        storageScope: SCOPE,
      }),
    ).toBeNull();
  });

  it('a later write overwrites an existing entry', async () => {
    await writeReplayOutboxEntry(
      { branch: 'main', documentPath: 'doc-c', storageScope: SCOPE },
      { delta: bytes(1), fullState: bytes(1) },
    );
    await writeReplayOutboxEntry(
      { branch: 'main', documentPath: 'doc-c', storageScope: SCOPE },
      { delta: bytes(5, 5), fullState: bytes(6, 6) },
    );
    const read = await readReplayOutboxEntry({
      branch: 'main',
      documentPath: 'doc-c',
      storageScope: SCOPE,
    });
    expect(Array.from(read?.delta ?? [])).toEqual([5, 5]);
    expect(Array.from(read?.fullState ?? [])).toEqual([6, 6]);
  });

  it('scopes entries by branch and documentPath', async () => {
    await writeReplayOutboxEntry(
      { branch: 'main', documentPath: 'shared', storageScope: SCOPE },
      { delta: bytes(1), fullState: bytes(1) },
    );
    expect(
      await readReplayOutboxEntry({
        branch: 'feature',
        documentPath: 'shared',
        storageScope: SCOPE,
      }),
    ).toBeNull();
    expect(
      await readReplayOutboxEntry({ branch: 'main', documentPath: 'other', storageScope: SCOPE }),
    ).toBeNull();
    expect(
      await readReplayOutboxEntry({ branch: 'main', documentPath: 'shared', storageScope: SCOPE }),
    ).not.toBeNull();
  });

  it('reads null for a foreign/truncated record rather than returning garbage', async () => {
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(outboxName('main', 'garbage'));
      req.onupgradeneeded = () => req.result.createObjectStore('entry');
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('entry', 'readwrite');
        tx.objectStore('entry').put({ delta: 'not-bytes', fullState: 42 }, 'buffer');
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });
    expect(
      await readReplayOutboxEntry({ branch: 'main', documentPath: 'garbage', storageScope: SCOPE }),
    ).toBeNull();
  });

  it('consuming an absent outbox is a no-op', async () => {
    await expect(
      consumeReplayOutboxEntry({ branch: 'main', documentPath: 'absent', storageScope: SCOPE }),
    ).resolves.toBe(false);
    expect(await hasOutboxDb(outboxName('main', 'absent'))).toBe(false);
  });

  it('writes nothing on an engine with no indexedDB.databases()', async () => {
    await withoutDatabasesApi(async () => {
      const persisted = await writeReplayOutboxEntry(
        { branch: 'main', documentPath: 'no-databases-api', storageScope: SCOPE },
        {
          delta: bytes(1, 2, 3),
          fullState: bytes(4, 5, 6),
        },
      );
      expect(persisted).toBe(false);
    });

    expect(await hasOutboxDb(outboxName('main', 'no-databases-api'))).toBe(false);
    expect(
      await readReplayOutboxEntry({
        branch: 'main',
        documentPath: 'no-databases-api',
        storageScope: SCOPE,
      }),
    ).toBeNull();
  });

  it('rejects with a timeout rather than hanging when IndexedDB stalls', async () => {
    vi.useFakeTimers();
    vi.spyOn(indexedDB, 'databases').mockReturnValue(new Promise(() => {}));

    const stalled = consumeReplayOutboxEntry({
      branch: 'main',
      documentPath: 'doc-stalled',
      storageScope: SCOPE,
    });
    const assertion = expect(stalled).rejects.toBeInstanceOf(ReplayOutboxTimeoutError);
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
  });

  for (const late of ['takes the row', 'finds the row already taken', 'aborts'] as const) {
    it(`a consume that timed out still reports the claim's real outcome when it ${late}`, async () => {
      const key = { branch: 'main', documentPath: `doc-late-${late}`, storageScope: SCOPE };
      await writeReplayOutboxEntry(key, { delta: bytes(1), fullState: bytes(2) });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const listDatabases = indexedDB.databases.bind(indexedDB);
      const storage = Promise.withResolvers<void>();
      vi.spyOn(indexedDB, 'databases').mockImplementationOnce(async () => {
        await storage.promise;
        return listDatabases();
      });

      const timedOut = consumeReplayOutboxEntry(key).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(REPLAY_OUTBOX_TIMEOUT_MS);
      const error = await timedOut;
      if (!(error instanceof ReplayOutboxTimeoutError))
        throw new Error(`Expected the consume to time out, got ${String(error)}`);

      if (late === 'finds the row already taken')
        expect(await consumeReplayOutboxEntry(key), 'another claimant takes the row').toBe(true);
      if (late === 'aborts') {
        const deleteRow = IDBObjectStore.prototype.delete;
        vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementationOnce(function (
          this: IDBObjectStore,
          query: IDBValidKey | IDBKeyRange,
        ) {
          const request = deleteRow.call(this, query);
          this.transaction.abort();
          return request;
        });
      }
      storage.resolve();

      const outcome = await error.outcome.then(
        (claimed) => claimed,
        () => 'failed',
      );
      expect(outcome).toBe(late === 'takes the row' ? true : late === 'aborts' ? 'failed' : false);
      const stored = await readReplayOutboxEntry(key);
      if (late === 'aborts') expect(stored, 'the aborted claim leaves the row').not.toBeNull();
      else expect(stored).toBeNull();
    });
  }

  for (const stage of ['before its transaction starts', 'while its transaction waits'] as const) {
    it(`a consume that timed out ${stage} can be withdrawn and leaves the row`, async () => {
      const documentPath = `doc-withdrawn-${stage.replaceAll(' ', '-')}`;
      const key = { branch: 'main', documentPath, storageScope: SCOPE };
      await writeReplayOutboxEntry(key, { delta: bytes(1), fullState: bytes(2) });
      const release =
        stage === 'before its transaction starts'
          ? holdDatabaseDiscovery()
          : await holdOutboxWrites(outboxName('main', documentPath));
      let withdrawn: boolean | undefined;
      let outcome: Promise<unknown> | undefined;
      try {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const timedOut = consumeReplayOutboxEntry(key).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(REPLAY_OUTBOX_TIMEOUT_MS);
        const error = await timedOut;
        vi.useRealTimers();
        if (!(error instanceof ReplayOutboxTimeoutError))
          throw new Error(`Expected the consume to time out, got ${String(error)}`);
        outcome = error.outcome;
        withdrawn = error.withdraw();
      } finally {
        vi.useRealTimers();
        await release();
      }
      expect(withdrawn, 'the consume can be withdrawn').toBe(true);
      expect(
        await outcome?.then(
          (claimed) => claimed,
          () => 'failed',
        ),
      ).not.toBe(true);
      expect(await readReplayOutboxEntry(key)).not.toBeNull();
    });
  }

  it('a consume that already took the row cannot be withdrawn', async () => {
    const key = { branch: 'main', documentPath: 'doc-not-withdrawn', storageScope: SCOPE };
    await writeReplayOutboxEntry(key, { delta: bytes(1), fullState: bytes(2) });
    const listDatabases = indexedDB.databases.bind(indexedDB);
    const storage = Promise.withResolvers<void>();
    vi.spyOn(indexedDB, 'databases').mockImplementationOnce(async () => {
      await storage.promise;
      return listDatabases();
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const timedOut = consumeReplayOutboxEntry(key).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(REPLAY_OUTBOX_TIMEOUT_MS);
    const error = await timedOut;
    vi.useRealTimers();
    storage.resolve();
    if (!(error instanceof ReplayOutboxTimeoutError))
      throw new Error(`Expected the consume to time out, got ${String(error)}`);
    expect(await error.outcome).toBe(true);

    expect(error.withdraw(), 'a finished consume cannot be withdrawn').toBe(false);
    expect(await readReplayOutboxEntry(key)).toBeNull();
  });

  it('a consume whose caller stops wanting the row before its transaction leaves the row', async () => {
    const key = { branch: 'main', documentPath: 'doc-unwanted', storageScope: SCOPE };
    await writeReplayOutboxEntry(key, { delta: bytes(1), fullState: bytes(2) });
    const listDatabases = indexedDB.databases.bind(indexedDB);
    const storage = Promise.withResolvers<void>();
    vi.spyOn(indexedDB, 'databases').mockImplementationOnce(async () => {
      await storage.promise;
      return listDatabases();
    });
    let wanted = true;

    const claim = consumeReplayOutboxEntry(key, () => wanted);
    wanted = false;
    storage.resolve();

    expect(await claim).toBe(false);
    expect(await readReplayOutboxEntry(key)).not.toBeNull();
  });

  it('reports a committed write so the caller can trust the durable copy', async () => {
    const persisted = await writeReplayOutboxEntry(
      { branch: 'main', documentPath: 'doc-persisted', storageScope: SCOPE },
      {
        delta: bytes(1),
        fullState: bytes(2),
      },
    );
    expect(persisted).toBe(true);
    expect(
      await readReplayOutboxEntry({
        branch: 'main',
        documentPath: 'doc-persisted',
        storageScope: SCOPE,
      }),
    ).not.toBeNull();
  });

  it('commits the write transaction explicitly and still stores the entry', async () => {
    const commitSpy = vi.spyOn(IDBTransaction.prototype, 'commit');
    try {
      const persisted = await writeReplayOutboxEntry(
        { branch: 'main', documentPath: 'doc-explicit-commit', storageScope: SCOPE },
        {
          delta: bytes(7),
          fullState: bytes(8),
        },
      );
      expect(persisted).toBe(true);
      expect(commitSpy).toHaveBeenCalled();
    } finally {
      commitSpy.mockRestore();
    }

    const entry = await readReplayOutboxEntry({
      branch: 'main',
      documentPath: 'doc-explicit-commit',
      storageScope: SCOPE,
    });
    expect(entry).not.toBeNull();
    expect(Array.from(entry?.delta ?? [])).toEqual([7]);
    expect(Array.from(entry?.fullState ?? [])).toEqual([8]);
  });
});

describe('replay-outbox merging', () => {
  function documentState(epoch: string, text: string): Uint8Array {
    const doc = new Y.Doc();
    doc.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, epoch);
    doc.getText('source').insert(0, text);
    const state = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    return state;
  }

  async function storedText(documentPath: string): Promise<string> {
    const entry = await readReplayOutboxEntry({
      branch: 'main',
      documentPath,
      storageScope: SCOPE,
    });
    if (entry === null) throw new Error('no entry stored');
    const doc = new Y.Doc();
    Y.applyUpdate(doc, entry.fullState);
    const text = doc.getText('source').toString();
    doc.destroy();
    return text;
  }

  it("replaces, and does not merge, an entry of another document's lineage under the same name", async () => {
    const key = { branch: 'main', documentPath: 'renamed-over', storageScope: SCOPE };
    const earlier = documentState('lineage-earlier', 'EARLIER-DOCUMENT');
    const later = documentState('lineage-later', 'LATER-DOCUMENT');
    await writeReplayOutboxEntry(key, { delta: earlier, fullState: earlier });
    await writeReplayOutboxEntry(key, { delta: later, fullState: later });

    expect(await storedText('renamed-over')).toBe('LATER-DOCUMENT');
  });

  it('replaces, and does not merge, an entry kept to its lineage with one that is not', async () => {
    const key = { branch: 'main', documentPath: 'kept-to-lineage', storageScope: SCOPE };
    const kept = documentState('lineage-shared', 'KEPT-TO-LINEAGE');
    const unkept = documentState('lineage-shared', 'NOT-KEPT');
    await writeReplayOutboxEntry(key, { delta: kept, fullState: kept, requireSameLineage: true });
    await writeReplayOutboxEntry(key, { delta: unkept, fullState: unkept });

    expect(await storedText('kept-to-lineage')).toBe('NOT-KEPT');
    expect((await readReplayOutboxEntry(key))?.requireSameLineage).toBeUndefined();
  });

  it('stores a returned claim again in an empty outbox', async () => {
    const key = { branch: 'main', documentPath: 'returned-alone', storageScope: SCOPE };
    const claimed = documentState('lineage-returned', 'CLAIMED');
    await writeReplayOutboxEntry(key, { delta: claimed, fullState: claimed });
    expect(await consumeReplayOutboxEntry(key)).toBe(true);

    expect(await returnReplayOutboxEntry(key, { delta: claimed, fullState: claimed })).toBe(true);
    expect(await storedText('returned-alone')).toBe('CLAIMED');
  });

  it('merges a returned claim with a later entry of the same lineage', async () => {
    const key = { branch: 'main', documentPath: 'returned-merged', storageScope: SCOPE };
    const claimed = documentState('lineage-shared', 'CLAIMED');
    const later = documentState('lineage-shared', 'LATER');
    await writeReplayOutboxEntry(key, { delta: later, fullState: later });

    expect(await returnReplayOutboxEntry(key, { delta: claimed, fullState: claimed })).toBe(true);
    const text = await storedText('returned-merged');
    expect(text).toContain('CLAIMED');
    expect(text).toContain('LATER');
  });

  it('a claim naming the entry it read takes that entry', async () => {
    const key = { branch: 'main', documentPath: 'claim-as-read', storageScope: SCOPE };
    const read = documentState('lineage-shared', 'READ');
    await writeReplayOutboxEntry(key, { delta: read, fullState: read });
    const seen = await readReplayOutboxEntry(key);
    if (seen === null) throw new Error('no entry stored');

    expect(await consumeReplayOutboxEntry(key, undefined, seen)).toBe(true);
    expect(await readReplayOutboxEntry(key)).toBeNull();
  });

  it('a claim whose entry another window merged into since it was read leaves the entry and returns it', async () => {
    const key = { branch: 'main', documentPath: 'claim-merged-since', storageScope: SCOPE };
    const read = documentState('lineage-shared', 'READ');
    const later = documentState('lineage-shared', 'LATER');
    await writeReplayOutboxEntry(key, { delta: read, fullState: read });
    const seen = await readReplayOutboxEntry(key);
    if (seen === null) throw new Error('no entry stored');
    await writeReplayOutboxEntry(key, { delta: later, fullState: later });
    const merged = await readReplayOutboxEntry(key);

    expect(await consumeReplayOutboxEntry(key, undefined, seen)).toEqual(merged);
    const text = await storedText('claim-merged-since');
    expect(text).toContain('READ');
    expect(text).toContain('LATER');
  });

  it("a claim whose entry another document's lineage replaced since it was read leaves that entry and returns it", async () => {
    const key = { branch: 'main', documentPath: 'claim-replaced-since', storageScope: SCOPE };
    const read = documentState('lineage-earlier', 'READ');
    const other = documentState('lineage-later', 'OTHER-DOCUMENT');
    await writeReplayOutboxEntry(key, { delta: read, fullState: read });
    const seen = await readReplayOutboxEntry(key);
    if (seen === null) throw new Error('no entry stored');
    await writeReplayOutboxEntry(key, { delta: other, fullState: other });

    expect(await consumeReplayOutboxEntry(key, undefined, seen)).toEqual({
      delta: other,
      fullState: other,
    });
    expect(await storedText('claim-replaced-since')).toBe('OTHER-DOCUMENT');
  });

  it('a claim naming the entry it read finds it already taken by another window', async () => {
    const key = { branch: 'main', documentPath: 'claim-taken-since', storageScope: SCOPE };
    const read = documentState('lineage-shared', 'READ');
    await writeReplayOutboxEntry(key, { delta: read, fullState: read });
    const seen = await readReplayOutboxEntry(key);
    if (seen === null) throw new Error('no entry stored');
    expect(await consumeReplayOutboxEntry(key)).toBe(true);

    expect(await consumeReplayOutboxEntry(key, undefined, seen)).toBe(false);
    expect(await readReplayOutboxEntry(key)).toBeNull();
  });

  it("keeps another lineage's entry instead of a returned claim", async () => {
    const key = { branch: 'main', documentPath: 'returned-over-other', storageScope: SCOPE };
    const claimed = documentState('lineage-earlier', 'CLAIMED');
    const other = documentState('lineage-later', 'OTHER-WINDOW');
    await writeReplayOutboxEntry(key, { delta: other, fullState: other });

    expect(await returnReplayOutboxEntry(key, { delta: claimed, fullState: claimed })).toBe(false);
    expect(await storedText('returned-over-other')).toBe('OTHER-WINDOW');
  });
});

describe('replay-outbox brain scoping', () => {
  const BRAIN_A = localBrainScope('aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa');
  const BRAIN_B = localBrainScope('bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb');

  it('isolates two brains sharing one branch and documentPath', async () => {
    await writeReplayOutboxEntry(
      { branch: 'main', documentPath: 'notes/todo.md', storageScope: BRAIN_A },
      { delta: bytes(1), fullState: bytes(0xaa) },
    );
    await writeReplayOutboxEntry(
      { branch: 'main', documentPath: 'notes/todo.md', storageScope: BRAIN_B },
      { delta: bytes(2), fullState: bytes(0xbb) },
    );

    const fromA = await readReplayOutboxEntry({
      branch: 'main',
      documentPath: 'notes/todo.md',
      storageScope: BRAIN_A,
    });
    const fromB = await readReplayOutboxEntry({
      branch: 'main',
      documentPath: 'notes/todo.md',
      storageScope: BRAIN_B,
    });
    expect(Array.from(fromA?.fullState ?? [])).toEqual([0xaa]);
    expect(Array.from(fromB?.fullState ?? [])).toEqual([0xbb]);
  });

  it("consuming one brain's record leaves the sibling brain's intact", async () => {
    await writeReplayOutboxEntry(
      { branch: 'main', documentPath: 'notes/todo.md', storageScope: BRAIN_A },
      { delta: bytes(1), fullState: bytes(0xaa) },
    );
    await writeReplayOutboxEntry(
      { branch: 'main', documentPath: 'notes/todo.md', storageScope: BRAIN_B },
      { delta: bytes(2), fullState: bytes(0xbb) },
    );

    expect(
      await consumeReplayOutboxEntry({
        branch: 'main',
        documentPath: 'notes/todo.md',
        storageScope: BRAIN_A,
      }),
    ).toBe(true);
    expect(
      await consumeReplayOutboxEntry({
        branch: 'main',
        documentPath: 'notes/todo.md',
        storageScope: BRAIN_B,
      }),
    ).toBe(true);
  });

  it('keeps the cross-tab claim shared between tabs of the SAME brain', async () => {
    await writeReplayOutboxEntry(
      { branch: 'main', documentPath: 'notes/todo.md', storageScope: BRAIN_A },
      { delta: bytes(1), fullState: bytes(0xaa) },
    );
    expect(
      await consumeReplayOutboxEntry({
        branch: 'main',
        documentPath: 'notes/todo.md',
        storageScope: BRAIN_A,
      }),
    ).toBe(true);
    expect(
      await consumeReplayOutboxEntry({
        branch: 'main',
        documentPath: 'notes/todo.md',
        storageScope: BRAIN_A,
      }),
    ).toBe(false);
  });

  it("stores each brain's outbox under that brain's name", async () => {
    await writeReplayOutboxEntry(
      { branch: 'main', documentPath: 'notes/plan', storageScope: BRAIN_A },
      { delta: bytes(1), fullState: bytes(2) },
    );
    expect(
      await hasOutboxDb(
        'ok@local/aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa:replay-outbox-v1:main:notes%2Fplan',
      ),
    ).toBe(true);
  });

  it('keeps no outbox when there is no storage scope', async () => {
    const before = await indexedDB.databases();
    expect(
      await writeReplayOutboxEntry(
        { branch: 'main', documentPath: 'doc-unscoped' },
        { delta: bytes(1), fullState: bytes(2) },
      ),
    ).toBe(false);
    expect(
      await readReplayOutboxEntry({ branch: 'main', documentPath: 'doc-unscoped' }),
    ).toBeNull();
    expect(await indexedDB.databases()).toEqual(before);
  });
});
