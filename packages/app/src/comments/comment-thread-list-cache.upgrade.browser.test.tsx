import { afterEach, expect, test } from 'vitest';
import {
  documentThread,
  leaveCloudPlaces,
  newCloudPlace,
  openCloudPlace,
  openPlaceCacheScope,
} from './cached-comments.test-helper';
import {
  __testStoredThreadListEntry,
  readCachedCommentThreadList,
  writeCachedCommentThreadList,
} from './comment-thread-list-cache';

afterEach(() => {
  leaveCloudPlaces();
  localStorage.clear();
});

function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function rewriteAsEarlierBuild(): Promise<void> {
  const name = (await indexedDB.databases())
    .map((database) => database.name)
    .find((stored) => stored?.includes('ok-comment-thread-lists'));
  if (name === undefined) throw new Error('no comment list database was opened');
  const db = await settled(indexedDB.open(name));
  try {
    const lists = db.transaction('lists', 'readwrite').objectStore('lists');
    const keys = await settled(lists.getAllKeys());
    for (const key of keys) {
      const stored = await settled(lists.get(key));
      await settled(lists.put({ ...stored, version: 3 }, key));
    }
  } finally {
    db.close();
  }
}

test('a cached list from the previous comment format is discarded after the update', async () => {
  const place = newCloudPlace();
  openCloudPlace(place);
  const thread = documentThread(place.docId, 'thread-1', 'Hello');
  await writeCachedCommentThreadList(openPlaceCacheScope(), place.docId, [thread]);
  expect(await readCachedCommentThreadList(openPlaceCacheScope(), place.docId)).toEqual([thread]);
  await rewriteAsEarlierBuild();

  expect(await readCachedCommentThreadList(openPlaceCacheScope(), place.docId)).toBeNull();
});

async function dropLostPassageReasons(): Promise<void> {
  const name = (await indexedDB.databases())
    .map((database) => database.name)
    .find((stored) => stored?.includes('ok-comment-thread-lists'));
  if (name === undefined) throw new Error('no comment list database was opened');
  const db = await settled(indexedDB.open(name));
  try {
    const transaction = db.transaction('lists', 'readwrite');
    const committed = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
    });
    committed.catch(() => undefined);
    const lists = transaction.objectStore('lists');
    const keys = await settled(lists.getAllKeys());
    for (const key of keys) {
      const stored = await settled(lists.get(key));
      const threads = stored.threads.map((thread: object) => ({
        ...thread,
        passage: { kind: 'lost' },
      }));
      lists.put({ ...stored, threads }, key);
    }
    await committed;
    const rows = await settled(db.transaction('lists').objectStore('lists').getAll());
    expect(
      rows.flatMap((row) => row.threads.map((thread: { passage: unknown }) => thread.passage)),
    ).toEqual([{ kind: 'lost' }]);
  } finally {
    db.close();
  }
}

test('a cached list an earlier build saved with a lost passage and no reason still loads', async () => {
  const place = newCloudPlace();
  openCloudPlace(place);
  const thread = {
    ...documentThread(place.docId, 'thread-1', 'Hello'),
    passage: { kind: 'lost' as const, reason: null },
  };
  await writeCachedCommentThreadList(openPlaceCacheScope(), place.docId, [thread]);
  await dropLostPassageReasons();

  expect(await readCachedCommentThreadList(openPlaceCacheScope(), place.docId)).toEqual([thread]);
});

test('an unfamiliar target invalidates a stale cached page without persisting raw fields', async () => {
  const place = newCloudPlace();
  openCloudPlace(place);
  const thread = documentThread(place.docId, 'thread-1', 'Hello');
  const scope = openPlaceCacheScope();
  await writeCachedCommentThreadList(scope, place.docId, [thread]);
  expect(await readCachedCommentThreadList(scope, place.docId)).toEqual([thread]);
  await writeCachedCommentThreadList(scope, place.docId, [
    { ...thread, target: { kind: 'unknown', raw: { kind: 'image' } } },
  ]);
  expect(await __testStoredThreadListEntry(scope, place.docId)).toBeUndefined();
  expect(await readCachedCommentThreadList(scope, place.docId)).toBeNull();
});
