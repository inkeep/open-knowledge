import { afterAll, expect, test } from 'vitest';
import { openDatabase, putEntry } from './idb-fixture.test-helper';

const PENDING_UPGRADE_DATABASE = 'poison-pending-upgrade';
const upgradeConnections = new Set<IDBDatabase>();
const upgradeOpens: Promise<unknown>[] = [];
let upgradeConnection: PromiseWithResolvers<IDBDatabase> | undefined;

async function waitForUpgradeConnection(): Promise<void> {
  if (upgradeConnection === undefined) {
    throw new Error('The pending IndexedDB upgrade was not started');
  }
  await upgradeConnection.promise;
}

test('a file writes web storage and leaves an IndexedDB connection open', async () => {
  localStorage.setItem('poison', 'local');
  sessionStorage.setItem('poison', 'session');
  const database = await openDatabase('poison-in-test');
  await putEntry(database, 'poison', 'indexeddb');

  expect([localStorage.getItem('poison'), sessionStorage.getItem('poison')]).toEqual([
    'local',
    'session',
  ]);
  expect((await indexedDB.databases()).map(({ name }) => name)).toEqual(['poison-in-test']);
});

test('an unstarted pending upgrade rejects its consumer', async () => {
  await expect(waitForUpgradeConnection()).rejects.toThrow();
});

test('an IndexedDB upgrade still pending when a test ends is cleaned up', async () => {
  const completion = Promise.withResolvers<IDBDatabase>();
  upgradeConnection = completion;
  upgradeOpens.push(Promise.allSettled([completion.promise]));
  try {
    const seedOpen = openDatabase(PENDING_UPGRADE_DATABASE).then((database) => {
      upgradeConnections.add(database);
      return database;
    });
    upgradeOpens.push(seedOpen);
    await seedOpen;
    expect((await indexedDB.databases()).map(({ name }) => name)).toEqual([
      PENDING_UPGRADE_DATABASE,
    ]);

    const blocked = Promise.withResolvers<void>();
    const request = indexedDB.open(PENDING_UPGRADE_DATABASE, 2);
    request.addEventListener('success', () => {
      upgradeConnections.add(request.result);
      completion.resolve(request.result);
    });
    request.addEventListener('error', () => {
      blocked.reject(request.error);
      completion.reject(request.error);
    });
    request.addEventListener('blocked', () => blocked.resolve());

    await blocked.promise;
    expect(request.readyState).toBe('pending');
  } catch (error) {
    completion.reject(error);
    throw error;
  }
});

test('the following test starts without databases from a pending upgrade', async () => {
  await waitForUpgradeConnection();
  expect(await indexedDB.databases()).toEqual([]);
});

test('a native IndexedDB open failure preserves VersionError and cleanup completes', async () => {
  const request = indexedDB.open('poison-failed-open', 2);
  await new Promise<void>((resolve, reject) => {
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
  expect(await indexedDB.databases()).toEqual([{ name: 'poison-failed-open', version: 2 }]);

  await expect(openDatabase('poison-failed-open')).rejects.toMatchObject({ name: 'VersionError' });
});

test('the following test starts without databases from a failed open', async () => {
  expect(await indexedDB.databases()).toEqual([]);
});

afterAll(async () => {
  for (const database of upgradeConnections) database.close();
  await Promise.allSettled(upgradeOpens);
  for (const database of upgradeConnections) database.close();

  localStorage.setItem('poison-after-all', 'local');
  sessionStorage.setItem('poison-after-all', 'session');
  const database = await openDatabase('poison-after-all');
  await putEntry(database, 'poison', 'indexeddb');
  database.close();
});
