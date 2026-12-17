import { randomUUID } from 'node:crypto';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { PREFERRED_TRIM_SIZE } from 'y-indexeddb';
import * as Y from 'yjs';
import { readCopyRows, writeRowsAsAnotherTab } from './another-tab-copy.test-helper';
import {
  ClientPersistenceLineageMismatchError,
  type ClientPersistenceProvider,
  captureStateVector,
  computeUnsyncedUpdate,
  createClientPersistence,
  mergeStateVectors,
  peekStoredLineageEpoch,
} from './client-persistence';
import { localBrainScope, TEST_LOCAL_BRAIN_ID } from './stored-names.test-helper';

function uniquePath(prefix = 'cp-test'): string {
  return `${prefix}-${randomUUID()}`;
}

const TEST_BRANCH = 'main';

const TEST_SERVER_INSTANCE_ID = 'test-server-instance';

const STORAGE_SCOPE = localBrainScope();

function copyName(branch: string, serverInstanceId: string, documentPath: string): string {
  return `ok@local/${TEST_LOCAL_BRAIN_ID}:ydoc-v1:${[branch, serverInstanceId, documentPath].map(encodeURIComponent).join(':')}`;
}

async function countPersistedUpdates(
  branch: string,
  serverInstanceId: string,
  documentPath: string,
): Promise<number> {
  const dbName = copyName(branch, serverInstanceId, documentPath);
  const dbs = await indexedDB.databases();
  if (!dbs.some((d) => d.name === dbName)) return 0;

  return new Promise<number>((resolve, reject) => {
    const req = indexedDB.open(dbName);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('updates')) {
        db.close();
        resolve(0);
        return;
      }
      try {
        const tx = db.transaction('updates', 'readonly');
        const store = tx.objectStore('updates');
        const countReq = store.count();
        countReq.onsuccess = () => {
          db.close();
          resolve(countReq.result);
        };
        countReq.onerror = () => {
          db.close();
          reject(countReq.error);
        };
      } catch (err) {
        db.close();
        if ((err as Error)?.name === 'NotFoundError') {
          resolve(0);
          return;
        }
        reject(err);
      }
    };
  });
}

async function readPersistedUpdates(
  branch: string,
  serverInstanceId: string,
  documentPath: string,
): Promise<unknown[]> {
  const dbName = copyName(branch, serverInstanceId, documentPath);
  const dbs = await indexedDB.databases();
  if (!dbs.some((d) => d.name === dbName)) return [];

  return new Promise<unknown[]>((resolve, reject) => {
    const req = indexedDB.open(dbName);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('updates')) {
        db.close();
        resolve([]);
        return;
      }
      const tx = db.transaction('updates', 'readonly');
      const getAll = tx.objectStore('updates').getAll();
      getAll.onsuccess = () => {
        db.close();
        resolve(getAll.result as unknown[]);
      };
      getAll.onerror = () => {
        db.close();
        reject(getAll.error);
      };
    };
  });
}

describe('createClientPersistence', () => {
  test('creates provider for empty IDB and emits synced event', async () => {
    const documentPath = uniquePath();
    const doc = new Y.Doc();
    const provider: ClientPersistenceProvider = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc,
    });

    expect(provider.synced).toBe(false);

    const resolved = await provider.whenSynced;

    expect(provider.synced).toBe(true);
    expect(resolved).toBe('loaded');

    await provider.destroy();
    doc.destroy();
  });

  test('persists updates across destroy then re-open with same documentPath', async () => {
    const documentPath = uniquePath();

    const docA = new Y.Doc();
    const providerA = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc: docA,
    });
    await providerA.whenSynced;
    docA.getMap('m').set('greeting', 'hello-persistence');
    docA.getArray('a').push(['one', 'two']);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await providerA.destroy();
    docA.destroy();

    const docB = new Y.Doc();
    const providerB = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc: docB,
    });
    await providerB.whenSynced;

    expect(docB.getMap('m').get('greeting')).toBe('hello-persistence');
    expect(docB.getArray('a').toArray()).toEqual(['one', 'two']);

    await providerB.destroy();
    docB.destroy();
  });

  test('hydration does not re-write already-persisted updates (self-origin filter)', async () => {
    const documentPath = uniquePath();

    const docA = new Y.Doc();
    const providerA = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc: docA,
    });
    await providerA.whenSynced;
    docA.getText('t').insert(0, 'a');
    docA.getText('t').insert(1, 'b');
    docA.getText('t').insert(2, 'c');
    docA.getText('t').insert(3, 'd');
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await providerA.destroy();
    docA.destroy();

    const countBeforeHydrate = await countPersistedUpdates(
      TEST_BRANCH,
      TEST_SERVER_INSTANCE_ID,
      documentPath,
    );
    expect(countBeforeHydrate).toBeGreaterThanOrEqual(4);

    const docB = new Y.Doc();
    const providerB = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc: docB,
    });
    await providerB.whenSynced;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    const countAfterHydrate = await countPersistedUpdates(
      TEST_BRANCH,
      TEST_SERVER_INSTANCE_ID,
      documentPath,
    );
    expect(countAfterHydrate).toBe(countBeforeHydrate + 1);
    expect(docB.getText('t').toString()).toBe('abcd');

    await providerB.destroy();
    docB.destroy();
  });

  test('clearData wipes persisted updates, and a later write from the same persistence does not restore them', async () => {
    const documentPath = uniquePath();

    const docA = new Y.Doc();
    const providerA = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc: docA,
    });
    await providerA.whenSynced;
    docA.getText('t').insert(0, 'will be wiped');
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(
      await countPersistedUpdates(TEST_BRANCH, TEST_SERVER_INSTANCE_ID, documentPath),
    ).toBeGreaterThan(0);

    await providerA.clearData();
    await providerA.storeUpdate(Y.encodeStateAsUpdate(docA));
    docA.destroy();

    expect(await countPersistedUpdates(TEST_BRANCH, TEST_SERVER_INSTANCE_ID, documentPath)).toBe(0);

    const docB = new Y.Doc();
    const providerB = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc: docB,
    });
    await providerB.whenSynced;

    expect(docB.getText('t').toString()).toBe('');

    await providerB.destroy();
    docB.destroy();
  });

  test('clearData onblocked logs structured event and settles via onsuccess once blocker closes', async () => {
    const documentPath = uniquePath('cp-onblocked');
    const dbName = copyName(TEST_BRANCH, TEST_SERVER_INSTANCE_ID, documentPath);

    const docA = new Y.Doc();
    const provider = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc: docA,
    });
    await provider.whenSynced;
    docA.getText('t').insert(0, 'will-be-cleared');
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(
      await countPersistedUpdates(TEST_BRANCH, TEST_SERVER_INSTANCE_ID, documentPath),
    ).toBeGreaterThan(0);

    const blocker: IDBDatabase = await new Promise((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const clearPromise = provider.clearData();

      const settled = await Promise.race([
        clearPromise.then(
          () => 'resolved' as const,
          () => 'rejected' as const,
        ),
        new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 50)),
      ]);
      expect(settled).toBe('pending');

      const events = warnSpy.mock.calls.map((call) => String(call[0] ?? ''));
      const blockedWarn = events.find((s) =>
        s.includes('"event":"ok-client-persistence-clear-blocked"'),
      );
      expect(blockedWarn).toBeDefined();
      expect(blockedWarn).toContain(dbName);

      blocker.close();
      await clearPromise;

      expect(await countPersistedUpdates(TEST_BRANCH, TEST_SERVER_INSTANCE_ID, documentPath)).toBe(
        0,
      );
    } finally {
      warnSpy.mockRestore();
      try {
        blocker.close();
      } catch {}
      docA.destroy();
    }
  });

  test('destroy preserves persisted data for the next open', async () => {
    const documentPath = uniquePath();

    const docA = new Y.Doc();
    const providerA = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc: docA,
    });
    await providerA.whenSynced;
    docA.getText('t').insert(0, 'survive-destroy');
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await providerA.destroy();
    docA.destroy();

    expect(
      await countPersistedUpdates(TEST_BRANCH, TEST_SERVER_INSTANCE_ID, documentPath),
    ).toBeGreaterThan(0);

    const docB = new Y.Doc();
    const providerB = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc: docB,
    });
    await providerB.whenSynced;
    expect(docB.getText('t').toString()).toBe('survive-destroy');

    await providerB.destroy();
    docB.destroy();
  });

  test('throws synchronously when serverInstanceId is empty', () => {
    const documentPath = uniquePath();
    const doc = new Y.Doc();
    expect(() =>
      createClientPersistence({
        storageScope: STORAGE_SCOPE,
        branch: TEST_BRANCH,
        serverInstanceId: '',
        documentPath,
        doc,
      }),
    ).toThrow('serverInstanceId is required');
    doc.destroy();
  });

  test('DB-name derivation is unique per (branch, serverInstanceId, documentPath)', async () => {
    const documentPath = uniquePath('db-name');
    const triples = [
      { branch: 'main', serverInstanceId: 'epoch-A' },
      { branch: 'feature', serverInstanceId: 'epoch-A' },
      { branch: 'main', serverInstanceId: 'epoch-B' },
    ];

    for (const { branch, serverInstanceId } of triples) {
      const doc = new Y.Doc();
      const provider = createClientPersistence({
        storageScope: STORAGE_SCOPE,
        branch,
        serverInstanceId,
        documentPath,
        doc,
      });
      await provider.whenSynced;
      doc.getText('t').insert(0, `${branch}-${serverInstanceId}`);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      await provider.destroy();
      doc.destroy();
    }

    const dbs = await indexedDB.databases();
    const observedNames = new Set(
      dbs.map((d) => d.name).filter((n): n is string => n !== undefined),
    );
    for (const { branch, serverInstanceId } of triples) {
      const expected = copyName(branch, serverInstanceId, documentPath);
      expect(observedNames.has(expected)).toBe(true);
    }
  });
});

describe('peekStoredLineageEpoch', () => {
  test('returns null when no database exists, without breaking a later attach', async () => {
    const documentPath = uniquePath('cp-peek-absent');
    const peeked = await peekStoredLineageEpoch({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
    });
    expect(peeked).toBeNull();

    const doc = new Y.Doc();
    const provider = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc,
    });
    await provider.whenSynced;
    doc.getText('t').insert(0, 'post-peek attach works');
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await provider.destroy();
    doc.destroy();

    const docB = new Y.Doc();
    const providerB = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc: docB,
    });
    await providerB.whenSynced;
    expect(docB.getText('t').toString()).toBe('post-peek attach works');
    await providerB.destroy();
    docB.destroy();
  });

  test('reads the epoch carried in-band by the stored rows', async () => {
    const documentPath = uniquePath('cp-peek-epoch');
    const doc = new Y.Doc();
    const provider = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc,
    });
    await provider.whenSynced;
    doc.getMap('lifecycle').set('epoch', 'epoch-stored');
    doc.getText('source').insert(0, 'content under epoch-stored');
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await provider.destroy();
    doc.destroy();

    const peeked = await peekStoredLineageEpoch({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
    });
    expect(peeked).toBe('epoch-stored');
  });

  test('returns null for rows that carry no epoch (pre-epoch writer)', async () => {
    const documentPath = uniquePath('cp-peek-noepoch');
    const doc = new Y.Doc();
    const provider = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc,
    });
    await provider.whenSynced;
    doc.getText('source').insert(0, 'offline-first content, no lifecycle epoch');
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await provider.destroy();
    doc.destroy();

    const peeked = await peekStoredLineageEpoch({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
    });
    expect(peeked).toBeNull();
  });

  test('does not mutate the stored rows (read-only contract)', async () => {
    const documentPath = uniquePath('cp-peek-readonly');
    const doc = new Y.Doc();
    const provider = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc,
    });
    await provider.whenSynced;
    doc.getMap('lifecycle').set('epoch', 'epoch-ro');
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await provider.destroy();
    doc.destroy();

    const before = await countPersistedUpdates(TEST_BRANCH, TEST_SERVER_INSTANCE_ID, documentPath);
    await peekStoredLineageEpoch({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
    });
    const after = await countPersistedUpdates(TEST_BRANCH, TEST_SERVER_INSTANCE_ID, documentPath);
    expect(after).toBe(before);
  });
});

describe('flushFullState', () => {
  test('persists content the incremental listener never saw (post-sync attach gap-fill)', async () => {
    const documentPath = uniquePath('cp-flush');
    const doc = new Y.Doc();
    doc.getText('source').insert(0, 'delivered before attach');
    const provider = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc,
    });
    await provider.whenSynced;
    await provider.flushFullState?.();
    await provider.destroy();
    doc.destroy();

    const docB = new Y.Doc();
    const providerB = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc: docB,
    });
    await providerB.whenSynced;
    expect(docB.getText('source').toString()).toBe('delivered before attach');
    await providerB.destroy();
    docB.destroy();
  });

  test('commits the flush transaction explicitly and still persists durably', async () => {
    const documentPath = uniquePath('cp-flush-commit');
    const doc = new Y.Doc();
    const provider = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc,
    });
    await provider.whenSynced;
    doc.getText('source').insert(0, 'commit me');

    const commitSpy = vi.spyOn(IDBTransaction.prototype, 'commit');
    try {
      await provider.flushFullState();
      expect(commitSpy).toHaveBeenCalled();
    } finally {
      commitSpy.mockRestore();
    }

    const rows = await readPersistedUpdates(TEST_BRANCH, TEST_SERVER_INSTANCE_ID, documentPath);
    expect(rows.length).toBe(1);
    await provider.destroy();
    doc.destroy();
  });

  test('resolves only after the full-state row is committed and superseded rows are trimmed', async () => {
    const documentPath = uniquePath('cp-flush-durable');
    const doc = new Y.Doc();
    const provider = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc,
    });
    await provider.whenSynced;
    doc.getText('source').insert(0, 'a');
    doc.getText('source').insert(1, 'b');

    await provider.flushFullState();

    const rows = await readPersistedUpdates(TEST_BRANCH, TEST_SERVER_INSTANCE_ID, documentPath);
    expect(rows.length).toBe(1);
    const fresh = new Y.Doc();
    Y.applyUpdate(fresh, rows[0] as Uint8Array);
    expect(fresh.getText('source').toString()).toBe('ab');
    fresh.destroy();

    await provider.destroy();
    doc.destroy();
  });

  test('still saves a loaded copy when the page document is destroyed just before the flush', async () => {
    const documentPath = uniquePath('cp-flush-after-destroy');
    const doc = new Y.Doc();
    const provider = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc,
    });
    await provider.whenSynced;
    doc.getText('source').insert(0, 'typed before close');
    doc.destroy();

    await provider.flushFullState();

    const stored = new Y.Doc();
    for (const row of await readPersistedUpdates(
      TEST_BRANCH,
      TEST_SERVER_INSTANCE_ID,
      documentPath,
    )) {
      Y.applyUpdate(stored, row as Uint8Array);
    }
    expect(stored.getText('source').toString()).toBe('typed before close');
    stored.destroy();
    await provider.destroy();
  });

  test('rejects instead of hanging when a stored row is malformed', async () => {
    const documentPath = uniquePath('cp-flush-malformed');
    const doc = new Y.Doc();
    const provider = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      doc,
      documentPath,
    });
    await provider.whenSynced;
    doc.getText('source').insert(0, 'healthy');
    const dbName = copyName(TEST_BRANCH, TEST_SERVER_INSTANCE_ID, documentPath);
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('updates', 'readwrite');
        tx.objectStore('updates').add(new Uint8Array([255, 255, 255]));
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error);
        };
      };
    });

    await expect(provider.flushFullState()).rejects.toThrow();

    await provider.destroy();
    doc.destroy();
  });
});

describe('peekStoredLineageEpoch without indexedDB.databases()', () => {
  async function withoutDatabasesEnumeration(run: () => Promise<void>): Promise<void> {
    const factory = indexedDB as unknown as Record<string, unknown>;
    const original = factory.databases;
    factory.databases = undefined;
    try {
      await run();
    } finally {
      factory.databases = original;
    }
  }

  test('peek of a never-persisted doc returns null', async () => {
    await withoutDatabasesEnumeration(async () => {
      const documentPath = uniquePath('cp-peek-nodbs-null');
      const epoch = await peekStoredLineageEpoch({
        storageScope: STORAGE_SCOPE,
        branch: TEST_BRANCH,
        serverInstanceId: TEST_SERVER_INSTANCE_ID,
        documentPath,
      });
      expect(epoch).toBeNull();
    });
  });

  test('a peek-created DB does not break the later real attach, and a second peek reads its rows', async () => {
    await withoutDatabasesEnumeration(async () => {
      const documentPath = uniquePath('cp-peek-nodbs-attach');
      const first = await peekStoredLineageEpoch({
        storageScope: STORAGE_SCOPE,
        branch: TEST_BRANCH,
        serverInstanceId: TEST_SERVER_INSTANCE_ID,
        documentPath,
      });
      expect(first).toBeNull();

      const doc = new Y.Doc();
      const provider = createClientPersistence({
        storageScope: STORAGE_SCOPE,
        branch: TEST_BRANCH,
        serverInstanceId: TEST_SERVER_INSTANCE_ID,
        documentPath,
        doc,
      });
      await provider.whenSynced;
      doc.getText('source').insert(0, 'written after peek-created DB');
      doc.getMap('lifecycle').set('epoch', 'epoch-nodbs');
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      await provider.destroy();
      doc.destroy();

      const docB = new Y.Doc();
      const providerB = createClientPersistence({
        storageScope: STORAGE_SCOPE,
        branch: TEST_BRANCH,
        serverInstanceId: TEST_SERVER_INSTANCE_ID,
        documentPath,
        doc: docB,
      });
      await providerB.whenSynced;
      expect(docB.getText('source').toString()).toBe('written after peek-created DB');
      await providerB.destroy();
      docB.destroy();

      const second = await peekStoredLineageEpoch({
        storageScope: STORAGE_SCOPE,
        branch: TEST_BRANCH,
        serverInstanceId: TEST_SERVER_INSTANCE_ID,
        documentPath,
      });
      expect(second).toBe('epoch-nodbs');
    });
  });
});

describe('captureStateVector', () => {
  test('returns a non-empty Uint8Array for a non-empty doc', () => {
    const doc = new Y.Doc();
    doc.getText('t').insert(0, 'some content');

    const sv = captureStateVector(doc);

    expect(sv).toBeInstanceOf(Uint8Array);
    expect(sv.byteLength).toBeGreaterThan(0);

    doc.destroy();
  });
});

describe('computeUnsyncedUpdate', () => {
  test('with null lastAckedSV returns the full state update', () => {
    const doc = new Y.Doc();
    doc.getText('t').insert(0, 'full');

    const fromHelper = computeUnsyncedUpdate(doc, null);
    const full = Y.encodeStateAsUpdate(doc);

    expect(fromHelper).toEqual(full);

    doc.destroy();
  });

  test('round-trips: applying delta onto a peer at last-synced state yields equivalent content', () => {
    const ackSnapshot = (() => {
      const doc = new Y.Doc();
      doc.getText('t').insert(0, 'acked-baseline');
      const update = Y.encodeStateAsUpdate(doc);
      doc.destroy();
      return update;
    })();

    const clientDoc = new Y.Doc();
    Y.applyUpdate(clientDoc, ackSnapshot);
    const lastAckedSV = captureStateVector(clientDoc);
    clientDoc.getText('t').insert(14, ' + burst');

    const delta = computeUnsyncedUpdate(clientDoc, lastAckedSV);
    expect(delta.byteLength).toBeGreaterThan(0);

    const peerDoc = new Y.Doc();
    Y.applyUpdate(peerDoc, ackSnapshot);
    expect(peerDoc.getText('t').toString()).toBe('acked-baseline');

    Y.applyUpdate(peerDoc, delta);
    expect(peerDoc.getText('t').toString()).toBe(clientDoc.getText('t').toString());

    clientDoc.destroy();
    peerDoc.destroy();
  });
});

describe('mergeStateVectors', () => {
  test('returns the non-null arg when one side is null', () => {
    const doc = new Y.Doc();
    doc.getText('t').insert(0, 'hello');
    const sv = Y.encodeStateVector(doc);
    expect(mergeStateVectors(null, sv)).toBe(sv);
    expect(mergeStateVectors(sv, null)).toBe(sv);
    expect(mergeStateVectors(null, null)).toBeNull();
    doc.destroy();
  });

  test('strictly-dominating SV wins regardless of arg order', () => {
    const doc = new Y.Doc();
    doc.getText('t').insert(0, 'A');
    const svAfterA = Y.encodeStateVector(doc);
    doc.getText('t').insert(1, 'B');
    const svAfterAB = Y.encodeStateVector(doc);
    doc.destroy();

    expect(mergeStateVectors(svAfterA, svAfterAB)).toEqual(svAfterAB);
    expect(mergeStateVectors(svAfterAB, svAfterA)).toEqual(svAfterAB);
  });

  test('union-merges disjoint clientID sets', () => {
    const docA = new Y.Doc();
    docA.getText('t').insert(0, 'A1');
    const svA = Y.encodeStateVector(docA);
    const clientA = docA.clientID;
    docA.destroy();

    const docB = new Y.Doc();
    docB.getText('t').insert(0, 'B1');
    const svB = Y.encodeStateVector(docB);
    const clientB = docB.clientID;
    docB.destroy();

    expect(clientA).not.toBe(clientB);

    const merged = mergeStateVectors(svA, svB);
    if (merged === null) throw new Error('expected merged SV');
    const decoded = Y.decodeStateVector(merged);
    expect(decoded.has(clientA)).toBe(true);
    expect(decoded.has(clientB)).toBe(true);
  });

  test('same-clientID picks the larger clock', () => {
    const doc = new Y.Doc();
    doc.getText('t').insert(0, 'A');
    const svAfterA = Y.encodeStateVector(doc);
    doc.getText('t').insert(1, 'B');
    doc.getText('t').insert(2, 'C');
    const svAfterABC = Y.encodeStateVector(doc);
    const clientID = doc.clientID;
    doc.destroy();

    const mapA = Y.decodeStateVector(svAfterA);
    const mapABC = Y.decodeStateVector(svAfterABC);
    const clockAfterA = mapA.get(clientID);
    const clockAfterABC = mapABC.get(clientID);
    if (clockAfterA === undefined || clockAfterABC === undefined) {
      throw new Error('expected clocks');
    }
    expect(clockAfterABC).toBeGreaterThan(clockAfterA);

    const merged = mergeStateVectors(svAfterA, svAfterABC);
    if (merged === null) throw new Error('expected merged SV');
    const mergedMap = Y.decodeStateVector(merged);
    expect(mergedMap.get(clientID)).toBe(clockAfterABC);
  });

  test('merging an SV with itself is idempotent', () => {
    const doc = new Y.Doc();
    doc.getText('t').insert(0, 'idempotent');
    const sv = Y.encodeStateVector(doc);
    doc.destroy();
    expect(mergeStateVectors(sv, sv)).toEqual(sv);
  });
});

describe('flushFullState cross-tab fold', () => {
  test('folds cross-tab rows into the full state instead of trimming them away', async () => {
    const documentPath = uniquePath('cp-flush-crosstab');
    const doc = new Y.Doc();
    const provider = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc,
    });
    await provider.whenSynced;
    doc.getText('source').insert(0, 'tab-a edit\n');

    const otherTab = new Y.Doc();
    otherTab.getText('other').insert(0, 'tab-b edit not yet synced');
    const otherTabRow = Y.encodeStateAsUpdate(otherTab);
    otherTab.destroy();
    const dbName = copyName(TEST_BRANCH, TEST_SERVER_INSTANCE_ID, documentPath);
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('updates', 'readwrite');
        tx.objectStore('updates').add(otherTabRow);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error);
        };
      };
    });

    await expect(provider.flushFullState()).resolves.toBe('loaded-into-document');

    const rows = await readPersistedUpdates(TEST_BRANCH, TEST_SERVER_INSTANCE_ID, documentPath);
    expect(rows.length).toBe(1);
    const fresh = new Y.Doc();
    Y.applyUpdate(fresh, rows[0] as Uint8Array);
    expect(fresh.getText('source').toString()).toBe('tab-a edit\n');
    expect(fresh.getText('other').toString()).toBe('tab-b edit not yet synced');
    fresh.destroy();
    expect(doc.getText('other').toString()).toBe('tab-b edit not yet synced');

    await provider.destroy();
    doc.destroy();
  });
});

type Observed<T> =
  | { readonly status: 'pending' }
  | { readonly status: 'resolved'; readonly value: T }
  | { readonly status: 'rejected'; readonly reason: unknown };

function observe<T>(promise: Promise<T>): { readonly current: Observed<T> } {
  const observed: { current: Observed<T> } = { current: { status: 'pending' } };
  promise.then(
    (value) => {
      observed.current = { status: 'resolved', value };
    },
    (reason: unknown) => {
      observed.current = { status: 'rejected', reason };
    },
  );
  return observed;
}

function afterEarlierWritesTo(dbName: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(dbName);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('updates', 'readwrite');
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}

async function holdWritesTo(dbName: string): Promise<() => Promise<void>> {
  let released = false;
  const holding = Promise.withResolvers<void>();
  const done = new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('updates', { autoIncrement: true });
      req.result.createObjectStore('custom');
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('updates', 'readwrite');
      const store = tx.objectStore('updates');
      const keepHolding = () => {
        if (!released) store.count().onsuccess = keepHolding;
      };
      keepHolding();
      holding.resolve();
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
  await holding.promise;
  const release = async () => {
    released = true;
    await done;
  };
  onTestFinished(release);
  return release;
}

function openedAfterEarlierConnections(dbName: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(dbName);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      req.result.close();
      resolve();
    };
  });
}

function failingOpenRequest(error: DOMException): IDBOpenDBRequest {
  const request = {
    error,
    onerror: null as ((event: { target: unknown }) => void) | null,
    onsuccess: null,
    onupgradeneeded: null,
    onblocked: null,
  };
  queueMicrotask(() => request.onerror?.({ target: request }));
  return request as unknown as IDBOpenDBRequest;
}

describe('a local copy whose database never loads', () => {
  test('its load ends and a flush writes the page through its own connection when it is destroyed before its database opens', async () => {
    const documentPath = uniquePath('cp-destroyed-before-open');
    const dbName = copyName(TEST_BRANCH, TEST_SERVER_INSTANCE_ID, documentPath);
    const doc = new Y.Doc();
    const provider = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc,
    });
    doc.getText('source').insert(0, 'unsent line');
    doc.destroy();

    const flushed = observe(provider.flushFullState());
    const loaded = observe(provider.whenSynced);
    await afterEarlierWritesTo(dbName);

    expect.soft(loaded.current).toEqual({ status: 'resolved', value: 'ended-before-load' });
    expect(flushed.current).toEqual({ status: 'resolved', value: 'stored-only' });
    const stored = new Y.Doc();
    for (const row of await readPersistedUpdates(
      TEST_BRANCH,
      TEST_SERVER_INSTANCE_ID,
      documentPath,
    )) {
      Y.applyUpdate(stored, row as Uint8Array);
    }
    expect(stored.getText('source').toString()).toBe('unsent line');
    stored.destroy();
  });

  test('a caller waiting on its load can still flush the page when it is destroyed while its first read is queued', async () => {
    const documentPath = uniquePath('cp-destroyed-before-first-read');
    const dbName = copyName(TEST_BRANCH, TEST_SERVER_INSTANCE_ID, documentPath);
    const releaseWrites = await holdWritesTo(dbName);
    const doc = new Y.Doc();
    const provider = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc,
    });
    await openedAfterEarlierConnections(dbName);
    doc.getText('source').insert(0, 'typed while the first read waited');
    doc.destroy();

    const loaded = observe(provider.whenSynced);
    const flushed = observe(provider.whenSynced.then(() => provider.flushFullState()));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await releaseWrites();
    await afterEarlierWritesTo(dbName);

    expect.soft(loaded.current).toEqual({ status: 'resolved', value: 'ended-before-load' });
    expect(flushed.current).toEqual({ status: 'resolved', value: 'stored-only' });
    const stored = new Y.Doc();
    for (const row of await readPersistedUpdates(
      TEST_BRANCH,
      TEST_SERVER_INSTANCE_ID,
      documentPath,
    )) {
      Y.applyUpdate(stored, row as Uint8Array);
    }
    expect(stored.getText('source').toString()).toBe('typed while the first read waited');
    stored.destroy();
  });

  test('its load ends and a flush refuses to write when it is cleared before its database loads', async () => {
    const documentPath = uniquePath('cp-cleared-before-load');
    const doc = new Y.Doc();
    const provider = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc,
    });
    doc.getText('source').insert(0, 'discarded with the copy');

    const clearing = provider.clearData();
    const loaded = observe(provider.whenSynced);
    const flushed = observe(provider.flushFullState());
    await clearing;

    expect.soft(loaded.current).toEqual({ status: 'resolved', value: 'ended-before-load' });
    expect(flushed.current).toMatchObject({
      status: 'rejected',
      reason: expect.objectContaining({ name: 'ClientPersistenceClearedError' }),
    });
    doc.destroy();
  });

  test('its load and a flush both report the error when its database fails to open', async () => {
    const documentPath = uniquePath('cp-open-failed');
    const dbName = copyName(TEST_BRANCH, TEST_SERVER_INSTANCE_ID, documentPath);
    const openFailure = new DOMException(
      'Internal error opening backing store for indexedDB.open.',
      'UnknownError',
    );
    const realOpen = indexedDB.open.bind(indexedDB);
    const openSpy = vi
      .spyOn(indexedDB, 'open')
      .mockImplementation((name, version) =>
        name === dbName ? failingOpenRequest(openFailure) : realOpen(name, version),
      );
    try {
      const doc = new Y.Doc();
      const provider = createClientPersistence({
        storageScope: STORAGE_SCOPE,
        branch: TEST_BRANCH,
        serverInstanceId: TEST_SERVER_INSTANCE_ID,
        documentPath,
        doc,
      });
      doc.getText('source').insert(0, 'typed while the database failed');

      const loaded = observe(provider.whenSynced);
      const flushed = observe(provider.flushFullState());
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect.soft(loaded.current).toMatchObject({
        status: 'rejected',
        reason: expect.objectContaining({
          message: expect.stringContaining('Internal error opening backing store'),
        }),
      });
      expect(flushed.current).toEqual({ status: 'rejected', reason: openFailure });

      await provider.destroy();
      doc.destroy();
    } finally {
      openSpy.mockRestore();
    }
  });
});

function pageVersion(epoch: string | null, text: string): Uint8Array {
  const page = new Y.Doc();
  if (epoch !== null) page.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, epoch);
  page.getText('source').insert(0, text);
  const state = Y.encodeStateAsUpdate(page);
  page.destroy();
  return state;
}

function captureLostWriteReports(): () => Record<string, unknown>[] {
  const warnedBefore = Reflect.get(globalThis, '__okYdbWriteWarned');
  Reflect.deleteProperty(globalThis, '__okYdbWriteWarned');
  onTestFinished(() => Reflect.set(globalThis, '__okYdbWriteWarned', warnedBefore));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  onTestFinished(() => warn.mockRestore());
  return () =>
    warn.mock.calls
      .map(([line]: unknown[]) => line)
      .filter((line) => typeof line === 'string' && line.includes('"event":"ok-ydb-write-failed"'))
      .map((line) => JSON.parse(line as string) as Record<string, unknown>);
}

async function storedSource(documentPath: string): Promise<string> {
  const rows = await readPersistedUpdates(TEST_BRANCH, TEST_SERVER_INSTANCE_ID, documentPath);
  const stored = new Y.Doc();
  try {
    for (const row of rows) Y.applyUpdate(stored, row as Uint8Array);
    return stored.getText('source').toString();
  } finally {
    stored.destroy();
  }
}

async function openTwoTabsThenClearInTheOther(prefix: string) {
  const documentPath = uniquePath(prefix);
  const args = {
    storageScope: STORAGE_SCOPE,
    branch: TEST_BRANCH,
    serverInstanceId: TEST_SERVER_INSTANCE_ID,
    documentPath,
  };
  const doc = new Y.Doc();
  Y.applyUpdate(doc, pageVersion('version-one', 'Saved line.\n'));
  const thisTab = createClientPersistence({ ...args, doc });
  await thisTab.whenSynced;
  const otherDoc = new Y.Doc();
  const otherTab = createClientPersistence({ ...args, doc: otherDoc });
  await otherTab.whenSynced;
  await otherTab.clearData();
  otherDoc.destroy();
  onTestFinished(async () => {
    await thisTab.destroy();
    doc.destroy();
  });
  return {
    documentPath,
    dbName: copyName(TEST_BRANCH, TEST_SERVER_INSTANCE_ID, documentPath),
    doc,
    thisTab,
  };
}

describe('a local copy another tab clears', () => {
  test('later edits still reach every update listener and the lost writes are reported once', async () => {
    const documentPath = uniquePath('cp-cleared-elsewhere');
    const args = {
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
    };
    const doc = new Y.Doc();
    const thisTab = createClientPersistence({ ...args, doc });
    await thisTab.whenSynced;
    const otherDoc = new Y.Doc();
    const otherTab = createClientPersistence({ ...args, doc: otherDoc });
    await otherTab.whenSynced;
    const lostWriteReports = captureLostWriteReports();
    const listened: string[] = [];
    doc.on('update', () => listened.push(doc.getText('source').toString()));

    await otherTab.clearData();
    doc.getText('source').insert(0, 'first ');
    doc.getText('source').insert(6, 'second');
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(listened).toEqual(['first ', 'first second']);
    expect(lostWriteReports()).toMatchObject([{ cause: 'InvalidStateError' }]);
    await thisTab.destroy();
    doc.destroy();
    otherDoc.destroy();
  });

  test('a trim already scheduled when another tab clears the copy reports the lost write instead of throwing', async () => {
    const documentPath = uniquePath('cp-cleared-elsewhere-trim');
    const args = {
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
    };
    const doc = new Y.Doc();
    const thisTab = createClientPersistence({ ...args, doc });
    await thisTab.whenSynced;
    const otherDoc = new Y.Doc();
    const otherTab = createClientPersistence({ ...args, doc: otherDoc });
    await otherTab.whenSynced;
    const lostWriteReports = captureLostWriteReports();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => vi.useRealTimers());
    for (let i = 0; i < PREFERRED_TRIM_SIZE; i += 1) doc.getText('source').insert(0, 'x');
    expect(vi.getTimerCount()).toBe(1);

    await otherTab.clearData();

    expect(() => vi.runOnlyPendingTimers()).not.toThrow();
    expect(lostWriteReports()).toMatchObject([{ cause: 'InvalidStateError' }]);
    await thisTab.destroy();
    doc.destroy();
    otherDoc.destroy();
  });

  test.each([
    { copy: 'left deleted', rows: [] },
    { copy: 'recreated for the same page version', rows: [pageVersion('version-one', '')] },
    { copy: 'recreated with no page version', rows: [pageVersion(null, '')] },
  ])("a flush writes this tab's page into a copy $copy", async ({ rows }) => {
    const { documentPath, dbName, doc, thisTab } =
      await openTwoTabsThenClearInTheOther('cp-rewrite');
    if (rows.length > 0) await writeRowsAsAnotherTab(dbName, rows);
    doc.getText('source').insert(0, 'Typed here.\n');

    await expect(thisTab.flushFullState()).resolves.toBe('stored-only');

    expect(await storedSource(documentPath)).toBe('Typed here.\nSaved line.\n');
  });

  test("repeated flushes keep one row that holds this tab's page and another tab's writes", async () => {
    const { documentPath, dbName, doc, thisTab } =
      await openTwoTabsThenClearInTheOther('cp-refold');
    doc.getText('source').insert(0, 'Typed here.\n');
    await thisTab.flushFullState();
    const otherTabNote = new Y.Doc();
    otherTabNote.getText('note').insert(0, 'From the other tab.');
    await writeRowsAsAnotherTab(dbName, [Y.encodeStateAsUpdate(otherTabNote)]);
    otherTabNote.destroy();
    doc.getText('source').insert(0, 'Typed again.\n');

    await thisTab.flushFullState();

    const rows = await readCopyRows(dbName);
    expect(rows).toHaveLength(1);
    const stored = new Y.Doc();
    Y.applyUpdate(stored, rows[0] as Uint8Array);
    expect(stored.getText('source').toString()).toBe('Typed again.\nTyped here.\nSaved line.\n');
    expect(stored.getText('note').toString()).toBe('From the other tab.');
    stored.destroy();
    expect(await storedSource(documentPath)).toBe('Typed again.\nTyped here.\nSaved line.\n');
  });

  test('a flush leaves a copy recreated for another page version untouched', async () => {
    const { documentPath, dbName, doc, thisTab } =
      await openTwoTabsThenClearInTheOther('cp-other-version');
    await writeRowsAsAnotherTab(dbName, [pageVersion('version-two', 'New version.\n')]);
    doc.getText('source').insert(0, 'Typed here.\n');

    await expect(thisTab.flushFullState()).rejects.toMatchObject({
      name: 'ClientPersistenceLineageMismatchError',
      storedEpoch: 'version-two',
      liveEpoch: 'version-one',
    });
    await expect(
      thisTab.storeUpdate(Y.encodeStateAsUpdate(doc), Promise.resolve('server-hash')),
    ).rejects.toBeInstanceOf(ClientPersistenceLineageMismatchError);

    expect(await storedSource(documentPath)).toBe('New version.\n');
  });

  test("recording the server's snapshot resolves after another tab cleared the copy", async () => {
    const { thisTab } = await openTwoTabsThenClearInTheOther('cp-snapshot-after-clear');

    await expect(
      thisTab.recordServerSnapshot(pageVersion('version-one', 'Saved line.\n')),
    ).resolves.toBeUndefined();
  });

  test('a flush does not fold rows another tab wrote for an older page version into this page', async () => {
    const documentPath = uniquePath('cp-fold-other-version');
    const dbName = copyName(TEST_BRANCH, TEST_SERVER_INSTANCE_ID, documentPath);
    const doc = new Y.Doc();
    const persistence = createClientPersistence({
      storageScope: STORAGE_SCOPE,
      branch: TEST_BRANCH,
      serverInstanceId: TEST_SERVER_INSTANCE_ID,
      documentPath,
      doc,
    });
    onTestFinished(async () => {
      await persistence.destroy();
      doc.destroy();
    });
    await persistence.whenSynced;
    Y.applyUpdate(doc, pageVersion('version-two', 'New.\n'));
    await writeRowsAsAnotherTab(dbName, [pageVersion('version-one', 'Old.\n')]);

    await expect(persistence.flushFullState()).rejects.toMatchObject({
      name: 'ClientPersistenceLineageMismatchError',
      storedEpoch: 'version-one',
      liveEpoch: 'version-two',
    });

    expect(doc.getText('source').toString()).toBe('New.\n');
  });
});
