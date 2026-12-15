import { type ScopedStorageScope, storageName } from '@inkeep/openknowledge-core/names';
import { IndexeddbPersistence } from 'y-indexeddb';
import type * as Y from 'yjs';
import type * as z from 'zod';
import { baseWithTail } from './scoped-names';
import type { BrowserStorageScope } from './web-storage';

export type StoredDatabaseName = string & z.$brand<'stored-database-name'>;

export interface StoredDatabaseEntry {
  readonly name: StoredDatabaseName;
  readonly tail: readonly string[];
}

export function storedDatabaseName(
  base: string,
  scope: ScopedStorageScope,
  tail: readonly string[] = [],
): StoredDatabaseName | undefined {
  return storageName(baseWithTail(base, tail), scope) as StoredDatabaseName | undefined;
}

export function appDatabaseName(
  base: string,
  scope: Extract<BrowserStorageScope, { readonly per: 'app' }>,
): StoredDatabaseName {
  return storageName(base, { per: scope.per }) as StoredDatabaseName;
}

export function indexedDbAvailable(): boolean {
  return typeof indexedDB !== 'undefined';
}

export function canListStoredDatabases(): boolean {
  return indexedDbAvailable() && typeof indexedDB.databases === 'function';
}

export function openStoredDatabase(name: StoredDatabaseName, version?: number): IDBOpenDBRequest {
  return version === undefined ? indexedDB.open(name) : indexedDB.open(name, version);
}

export function deleteStoredDatabase(name: StoredDatabaseName): IDBOpenDBRequest {
  return indexedDB.deleteDatabase(name);
}

export async function storedDatabaseExists(name: StoredDatabaseName): Promise<boolean> {
  return (await indexedDB.databases()).some((database) => database.name === name);
}

export async function storedDatabasesWithBase(
  base: string,
  scope: ScopedStorageScope,
): Promise<readonly StoredDatabaseEntry[]> {
  const prefix = storageName(base, scope);
  if (prefix === undefined) return [];
  const entries: StoredDatabaseEntry[] = [];
  for (const { name } of await indexedDB.databases()) {
    if (name === undefined || (name !== prefix && !name.startsWith(`${prefix}:`))) continue;
    const tail =
      name === prefix
        ? []
        : name
            .slice(prefix.length + 1)
            .split(':')
            .map(decodeURIComponent);
    entries.push({ name: name as StoredDatabaseName, tail });
  }
  return entries;
}

export function storedDocumentCopy(name: StoredDatabaseName, doc: Y.Doc): IndexeddbPersistence {
  return new IndexeddbPersistence(name, doc);
}
