import { afterEach } from 'vitest';

const openConnections = new Set<IDBDatabase>();
const pendingOpens = new Map<Promise<IDBDatabase | null>, string>();
const pendingTransactions = new Set<Promise<void>>();
const openDatabase = IDBFactory.prototype.open;
let opensStarted = 0;

IDBFactory.prototype.open = function trackedOpen(
  this: IDBFactory,
  ...args: Parameters<IDBFactory['open']>
): IDBOpenDBRequest {
  const request = openDatabase.apply(this, args);
  const completion = Promise.withResolvers<IDBDatabase | null>();
  opensStarted += 1;
  pendingOpens.set(completion.promise, args[0]);
  request.addEventListener('success', () => {
    const connection = request.result;
    const createTransaction = connection.transaction;
    connection.transaction = function trackedTransaction(
      this: IDBDatabase,
      ...transactionArgs: Parameters<IDBDatabase['transaction']>
    ): IDBTransaction {
      const transaction = createTransaction.apply(this, transactionArgs);
      const finished = Promise.withResolvers<void>();
      pendingTransactions.add(finished.promise);
      const finish = () => {
        pendingTransactions.delete(finished.promise);
        finished.resolve();
      };
      transaction.addEventListener('complete', finish, { once: true });
      transaction.addEventListener('abort', finish, { once: true });
      return transaction;
    };
    const closeConnection = connection.close;
    connection.close = function trackedClose(this: IDBDatabase): void {
      openConnections.delete(this);
      closeConnection.call(this);
    };
    openConnections.add(connection);
    pendingOpens.delete(completion.promise);
    completion.resolve(connection);
  });
  request.addEventListener('error', () => {
    pendingOpens.delete(completion.promise);
    completion.resolve(null);
  });
  return request;
};

function connectionsHolding(name: string): Promise<IDBDatabase | null>[] {
  return [
    ...[...openConnections].flatMap((connection) =>
      connection.name === name ? [Promise.resolve(connection)] : [],
    ),
    ...[...pendingOpens].flatMap(([opened, opening]) => (opening === name ? [opened] : [])),
  ];
}

async function closeOnceItsOpenerHadATurn(connection: IDBDatabase | null): Promise<void> {
  await waitForStorageEventDispatch();
  connection?.close();
}

function deleteDatabase(name: string): Promise<void> {
  const heldByThisPage = connectionsHolding(name);
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () =>
      reject(new Error(`IndexedDB ${name} could not be deleted`, { cause: request.error }));
    request.onblocked = () => {
      if (heldByThisPage.length === 0) {
        reject(
          new Error(
            `IndexedDB ${name} could not be deleted: a connection the browser storage guard does not track is still open`,
          ),
        );
        return;
      }
      for (const held of heldByThisPage) void held.then(closeOnceItsOpenerHadATurn);
    };
  });
}

function waitForStorageEventDispatch(): Promise<void> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      port2.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

async function closeTrackedWork(): Promise<void> {
  while (openConnections.size > 0 || pendingOpens.size > 0 || pendingTransactions.size > 0) {
    for (const connection of openConnections) connection.close();
    openConnections.clear();
    await Promise.all([...pendingOpens.keys(), ...pendingTransactions]);
    await waitForStorageEventDispatch();
  }
}

async function deleteAllDatabases(): Promise<void> {
  let opensBeforeListing: number;
  do {
    await closeTrackedWork();
    opensBeforeListing = opensStarted;
    const databases = await indexedDB.databases();
    await Promise.all(
      databases.flatMap(({ name }) => (name === undefined ? [] : [deleteDatabase(name)])),
    );
  } while (opensStarted !== opensBeforeListing);
}

async function waitForIndexedDbIdle(): Promise<void> {
  while (pendingOpens.size > 0 || pendingTransactions.size > 0) {
    await Promise.all([...pendingOpens.keys(), ...pendingTransactions]);
    await waitForStorageEventDispatch();
  }
}

export {
  deleteAllDatabases as __test_deleteAllDatabases,
  waitForIndexedDbIdle as __test_waitForIndexedDbIdle,
};

localStorage.clear();
sessionStorage.clear();
await deleteAllDatabases();

afterEach(deleteAllDatabases);
