import { randomUUID } from 'node:crypto';
import { expect, onTestFinished, test, vi } from 'vitest';
import { IndexeddbPersistence, PREFERRED_TRIM_SIZE, storeState } from 'y-indexeddb';
import * as Y from 'yjs';
import { readCopyRows, writeRowsAsAnotherTab } from './another-tab-copy.test-helper';

function uniqueDatabaseName(): string {
  return `y-indexeddb-patch-${randomUUID()}`;
}

async function storedCopy(name: string): Promise<Y.Map<unknown>> {
  const rows = await readCopyRows(name);
  const stored = new Y.Doc();
  Y.transact(stored, () => {
    for (const row of rows) Y.applyUpdate(stored, row);
  });
  return stored.getMap('m');
}

function anotherTabsEdits(count: number): Uint8Array[] {
  const otherTab = new Y.Doc();
  const updates: Uint8Array[] = [];
  otherTab.on('update', (update: Uint8Array) => updates.push(update));
  for (let i = 0; i < count; i += 1) otherTab.getMap('m').set('otherTab', `edit ${i}`);
  otherTab.destroy();
  return updates;
}

function abortLoadAtCommit(persistence: IndexeddbPersistence): { readonly engaged: () => boolean } {
  const transactions: IDBTransaction[] = [];
  const realTransaction = IDBDatabase.prototype.transaction;
  const spy = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
    this: IDBDatabase,
    ...args
  ) {
    const tx = realTransaction.apply(this, args);
    transactions.push(tx);
    return tx;
  });
  onTestFinished(() => spy.mockRestore());
  let engaged = false;
  let dbsize = persistence._dbsize;
  Object.defineProperty(persistence, '_dbsize', {
    configurable: true,
    get: () => dbsize,
    set: (value: number) => {
      dbsize = value;
      const load = transactions[0];
      if (engaged || load === undefined) return;
      engaged = true;
      spy.mockRestore();
      load.abort();
    },
  });
  return { engaged: () => engaged };
}

test('a trim that a teardown interrupts keeps the edits another tab stored', async () => {
  const name = uniqueDatabaseName();
  const doc = new Y.Doc();
  const persistence = new IndexeddbPersistence(name, doc);
  await persistence.whenSynced;
  doc.getMap('m').set('thisTab', 'kept');
  await writeRowsAsAnotherTab(name, anotherTabsEdits(PREFERRED_TRIM_SIZE));

  const trim = storeState(persistence, false);
  const teardown = persistence.destroy();
  await Promise.all([trim, teardown]);
  await writeRowsAsAnotherTab(name, []);

  const stored = await storedCopy(name);
  expect(stored.get('thisTab')).toBe('kept');
  expect(stored.get('otherTab')).toBe(`edit ${PREFERRED_TRIM_SIZE - 1}`);
  doc.destroy();
});

test("a load interrupted at commit leaves another tab's next edit for the following trim to read", async () => {
  const name = uniqueDatabaseName();
  const earlier = new Y.Doc();
  earlier.getMap('m').set('earlier', 'stored');
  await writeRowsAsAnotherTab(name, [
    Y.encodeStateAsUpdate(earlier),
    ...anotherTabsEdits(PREFERRED_TRIM_SIZE),
  ]);
  const doc = new Y.Doc();
  doc.getMap('m').set('thisTab', 'from the server');

  const persistence = new IndexeddbPersistence(name, doc);
  const abort = abortLoadAtCommit(persistence);
  await persistence.whenSynced;
  await writeRowsAsAnotherTab(name, []);
  expect(abort.engaged()).toBe(true);

  const next = new Y.Doc();
  next.getMap('m').set('nextEdit', 'from another tab');
  await writeRowsAsAnotherTab(name, [Y.encodeStateAsUpdate(next)]);
  await storeState(persistence, false);
  await writeRowsAsAnotherTab(name, []);

  const stored = await storedCopy(name);
  expect(stored.get('earlier')).toBe('stored');
  expect(stored.get('nextEdit')).toBe('from another tab');
  await persistence.destroy();
  doc.destroy();
  next.destroy();
  earlier.destroy();
});
