import { expect, onTestFinished, test, vi } from 'vitest';
import { forgetEveryCachedCommentThreadList } from '@/comments/comment-thread-list-cache';
import { __test_deleteAllDatabases } from './browser-storage-lifecycle';
import { openDatabase } from './fixtures/idb-fixture.test-helper';

const COMMENT_LISTS = 'ok-comment-thread-lists';
const CREATED_DURING_LISTING = 'created-while-storage-is-listed';
const KEPT_OPEN = 'kept-open-after-storage-is-listed';

async function databaseNames(): Promise<(string | undefined)[]> {
  return (await indexedDB.databases()).map(({ name }) => name);
}

function replaceNextListing(
  listing: (list: () => Promise<IDBDatabaseInfo[]>) => Promise<IDBDatabaseInfo[]>,
): void {
  const list = indexedDB.databases.bind(indexedDB);
  const spy = vi.spyOn(indexedDB, 'databases').mockImplementationOnce(() => listing(list));
  onTestFinished(() => spy.mockRestore());
}

test('a sign-out cleanup that reopens an existing database while storage is listed does not fail the reset, and the database is deleted', async () => {
  await forgetEveryCachedCommentThreadList();
  expect(await databaseNames()).toEqual([COMMENT_LISTS]);
  let listedByReset: IDBDatabaseInfo[] | undefined;
  let cleanupDuringListing: Promise<void> | undefined;
  replaceNextListing((list) =>
    list().then((listed) => {
      listedByReset = listed;
      cleanupDuringListing = forgetEveryCachedCommentThreadList();
      return listed;
    }),
  );

  await expect(__test_deleteAllDatabases()).resolves.toBeUndefined();

  expect(listedByReset?.map(({ name }) => name)).toEqual([COMMENT_LISTS]);
  await Promise.allSettled([cleanupDuringListing]);
  expect(await databaseNames()).toEqual([]);
});

test('a database created while storage is listed does not survive the reset', async () => {
  expect(await databaseNames()).toEqual([]);
  let listedByReset: IDBDatabaseInfo[] | undefined;
  let createdDuringListing: Promise<IDBDatabase> | undefined;
  replaceNextListing((list) =>
    list().then((listed) => {
      listedByReset = listed;
      createdDuringListing = openDatabase(CREATED_DURING_LISTING);
      return listed;
    }),
  );

  await expect(__test_deleteAllDatabases()).resolves.toBeUndefined();

  expect(listedByReset).toEqual([]);
  expect(await Promise.allSettled([createdDuringListing])).toEqual([
    { status: 'fulfilled', value: expect.any(IDBDatabase) },
  ]);
  expect(await databaseNames()).toEqual([]);
});

test.each([
  {
    when: 'before the listing finishes',
    listing: (list: () => Promise<IDBDatabaseInfo[]>, reopen: () => Promise<IDBDatabase>) =>
      Promise.all([list(), reopen()]).then(([listed]) => listed),
  },
  {
    when: 'as the listing finishes',
    listing: (list: () => Promise<IDBDatabaseInfo[]>, reopen: () => Promise<IDBDatabase>) =>
      list().then((listed) => {
        void reopen();
        return listed;
      }),
  },
])(
  'a connection this page reopens $when and never closes is closed by the reset, and its database is deleted',
  async ({ listing }) => {
    (await openDatabase(KEPT_OPEN)).close();
    expect(await databaseNames()).toEqual([KEPT_OPEN]);
    let keptOpen: Promise<IDBDatabase> | undefined;
    replaceNextListing((list) =>
      listing(list, () => {
        keptOpen = openDatabase(KEPT_OPEN);
        return keptOpen;
      }),
    );

    await expect(__test_deleteAllDatabases()).resolves.toBeUndefined();

    expect(await Promise.allSettled([keptOpen])).toEqual([
      { status: 'fulfilled', value: expect.any(IDBDatabase) },
    ]);
    expect(await databaseNames()).toEqual([]);
  },
);
