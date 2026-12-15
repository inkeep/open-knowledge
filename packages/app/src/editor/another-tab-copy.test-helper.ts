const UPDATES = 'updates';

function openCopy(dbName: string, createLayout: boolean): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(dbName);
    if (createLayout) {
      request.onupgradeneeded = () => {
        request.result.createObjectStore(UPDATES, { autoIncrement: true });
        request.result.createObjectStore('custom');
      };
    }
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function writeRowsAsAnotherTab(
  dbName: string,
  rows: readonly Uint8Array[],
): Promise<void> {
  const db = await openCopy(dbName, true);
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(UPDATES, 'readwrite');
      for (const row of rows) tx.objectStore(UPDATES).add(row);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export async function readCopyRows(dbName: string): Promise<Uint8Array[]> {
  const db = await openCopy(dbName, false);
  try {
    return await new Promise<Uint8Array[]>((resolve, reject) => {
      const request = db.transaction(UPDATES).objectStore(UPDATES).getAll();
      request.onsuccess = () => resolve(request.result as Uint8Array[]);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}
