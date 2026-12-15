import {
  type CloudAccountRef,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
  type ScopedStorageScope,
} from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  deleteStoredDatabase,
  openStoredDatabase,
  storedDatabaseExists,
  storedDatabaseName,
  storedDatabasesWithBase,
  storedDocumentCopy,
} from './indexed-db';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer('https://app.example'));
const CLOUD_BRAIN_ID = issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
const LOCAL_BRAIN_ID = issued(parseDeviceBrainId('11111111-2222-4333-8444-555555555555'));

function cloudBrain(account: CloudAccountRef): ScopedStorageScope {
  return { per: 'brain', brain: { host: 'cloud', account, brainId: CLOUD_BRAIN_ID } };
}

const SHOWN = cloudBrain({ server: SERVER, accountId: 'usr_1' });
const LONGER_ID = cloudBrain({ server: SERVER, accountId: 'usr_12' });
const LOCAL: ScopedStorageScope = {
  per: 'brain',
  brain: { host: 'device', brainId: LOCAL_BRAIN_ID },
};

function settled(request: IDBOpenDBRequest): Promise<IDBDatabase | undefined> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result ?? undefined);
    request.onerror = () => reject(request.error);
  });
}

async function created(base: string, scope: ScopedStorageScope, tail: readonly string[] = []) {
  const name = issued(storedDatabaseName(base, scope, tail));
  (await settled(openStoredDatabase(name, 1)))?.close();
  return name;
}

afterEach(async () => {
  for (const { name } of await indexedDB.databases())
    if (name !== undefined) await settled(indexedDB.deleteDatabase(name));
});

describe('a database kept through the accessor', () => {
  test("is named under its scope with its tail, so a local brain's copy names its brain", async () => {
    const doc = new Y.Doc();
    doc.getText('source').insert(0, 'kept');
    const copy = storedDocumentCopy(
      issued(storedDatabaseName('ydoc-v1', LOCAL, ['main', 'instance-1', 'notes/plan'])),
      doc,
    );
    await copy.whenSynced;
    await copy.destroy();

    expect((await indexedDB.databases()).map(({ name }) => name)).toEqual([
      'ok@local/11111111-2222-4333-8444-555555555555:ydoc-v1:main:instance-1:notes%2Fplan',
    ]);
  });

  test('is listed with its tail under its scope only, never under an account whose id begins the same', async () => {
    await created('ydoc-v1', SHOWN, ['main', 'notes/plan']);
    await created('ydoc-v1', SHOWN, ['main', 'guides/setup']);
    await created('ydoc-v1', LONGER_ID, ['main', 'notes/plan']);
    await created('replay-outbox-v1', SHOWN, ['main', 'notes/plan']);

    const listed = (await storedDatabasesWithBase('ydoc-v1', SHOWN)).map(({ tail }) => tail);

    expect(listed).toEqual(
      expect.arrayContaining([
        ['main', 'notes/plan'],
        ['main', 'guides/setup'],
      ]),
    );
    expect(listed).toHaveLength(2);
  });

  test('exists once opened and is gone once deleted', async () => {
    const name = await created('recovered-edits-v1', SHOWN);

    expect(await storedDatabaseExists(name)).toBe(true);
    await settled(deleteStoredDatabase(name));
    expect(await storedDatabaseExists(name)).toBe(false);
  });
});
