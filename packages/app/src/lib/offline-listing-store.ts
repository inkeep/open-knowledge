import { getBrowserBrainPrincipal } from './brain-capabilities';
import {
  indexedDbAvailable,
  openStoredDatabase,
  type StoredDatabaseName,
  storedDatabaseName,
} from './browser-storage/indexed-db';
import type { CloudBrainRef } from './data/clients/clients';
import { brainStorageScope } from './storage-scope';

const DATABASE_BASE = 'offline-listing-v1';
const STORE_NAME = 'listings';

export function offlineListingDatabaseName(): StoredDatabaseName | undefined {
  const scope = brainStorageScope();
  if (scope === undefined || getBrowserBrainPrincipal() === null) return undefined;
  return storedDatabaseName(DATABASE_BASE, scope);
}

function openListingDatabase(name: StoredDatabaseName): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = openStoredDatabase(name, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function readStoredListing<T>(db: IDBDatabase, key: string): Promise<T | null> {
  return new Promise<T | null>((resolve, reject) => {
    const request = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).get(key);
    request.onsuccess = () => resolve((request.result as T | undefined) ?? null);
    request.onerror = () => reject(request.error);
  });
}

export async function readOfflineListing<T>(key: string, brain?: CloudBrainRef): Promise<T | null> {
  if (!indexedDbAvailable()) return null;
  const name =
    brain === undefined
      ? offlineListingDatabaseName()
      : storedDatabaseName(DATABASE_BASE, { per: 'brain', brain });
  if (name === undefined) return null;
  try {
    const db = await openListingDatabase(name);
    try {
      return await readStoredListing<T>(db, key);
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export async function writeOfflineListing(
  key: string,
  value: unknown,
  isAlreadyStored?: (stored: unknown) => boolean,
): Promise<void> {
  if (!indexedDbAvailable()) return;
  const name = offlineListingDatabaseName();
  if (name === undefined) return;
  try {
    const db = await openListingDatabase(name);
    try {
      if (isAlreadyStored?.(await readStoredListing<unknown>(db, key).catch(() => null))) return;
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  } catch (error) {
    console.warn('[offline] could not save offline listing', error);
  }
}
