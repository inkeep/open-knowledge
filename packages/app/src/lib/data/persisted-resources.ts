import { fnv1aDigest } from '@inkeep/openknowledge-core/bridge';
import { ACCOUNT_BASES_REMOVED_AT_SIGN_OUT } from '@inkeep/openknowledge-core/cloud-constants';
import {
  type CloudAccountRef,
  type ScopedStorageScope,
  storageName,
} from '@inkeep/openknowledge-core/names';
import { z } from 'zod';
import { advanceAccountSession, currentAccountSession } from '../account-session';
import { getBrowserBrainPrincipal } from '../brain-capabilities';
import { getShownBrain } from '../brain-scope';
import { baseWithTail, localItemsWithBaseInEveryScope } from '../browser-storage/scoped-names';
import { localItem, type StoredItem } from '../browser-storage/web-storage';
import { brainStorageScope, pageAccountForStorage } from '../storage-scope';

const CACHE_BASE = ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.cache;

export type PersistableScope = 'account' | 'project';
export type PersistedParam = string | number | boolean | null;

export interface PersistedEntry {
  readonly name: string;
  readonly item: StoredItem;
}

const StoredEntrySchema = z.strictObject({
  savedAt: z.number(),
  expiresAt: z.number(),
  value: z.unknown(),
});
const STORED_LIFETIME = /^\{"savedAt":(\d+),"expiresAt":(\d+),/;

const restoredValues = new Map<
  string,
  { readonly raw: string; readonly schema: z.ZodType; readonly value: unknown }
>();

function signedInAccount(): CloudAccountRef | undefined {
  const account = pageAccountForStorage();
  return account?.signedIn === true ? account.account : undefined;
}

function cacheScope(scope: PersistableScope): ScopedStorageScope | undefined {
  switch (scope) {
    case 'account': {
      const account = signedInAccount();
      return account === undefined ? undefined : { per: 'account', account };
    }
    case 'project':
      return getBrowserBrainPrincipal() === null ? undefined : brainStorageScope();
    default:
      return scope satisfies never;
  }
}

function cacheTail(
  resource: string,
  version: number,
  params: readonly PersistedParam[],
): readonly string[] {
  const tail = [resource, String(version)];
  return params.length === 0 ? tail : [...tail, fnv1aDigest(JSON.stringify(params))];
}

export function persistedEntry(
  scope: PersistableScope,
  resource: string,
  version: number,
  params: readonly PersistedParam[],
): PersistedEntry | undefined {
  const storageScope = cacheScope(scope);
  if (storageScope === undefined) return undefined;
  const base = baseWithTail(CACHE_BASE, cacheTail(resource, version, params));
  const name = storageName(base, storageScope);
  const item = localItem(base, storageScope);
  return name === undefined || item === undefined ? undefined : { name, item };
}

function withinLifetime(savedAt: number, expiresAtMs: number, now: number): boolean {
  return savedAt <= now && now <= expiresAtMs;
}

function withinStoredLifetime(raw: string | null, now: number): boolean {
  const lifetime = raw === null ? null : STORED_LIFETIME.exec(raw);
  return lifetime !== null && withinLifetime(Number(lifetime[1]), Number(lifetime[2]), now);
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function parseStored<T>(raw: string, schema: z.ZodType<T>): T | null {
  const stored = StoredEntrySchema.safeParse(parseJson(raw));
  if (!stored.success || !withinLifetime(stored.data.savedAt, stored.data.expiresAt, Date.now()))
    return null;
  const value = schema.safeParse(stored.data.value);
  return value.success ? value.data : null;
}

export function readPersisted<T>(entry: PersistedEntry, schema: z.ZodType<T>): T | null {
  const raw = entry.item.read();
  if (raw === null) {
    restoredValues.delete(entry.name);
    return null;
  }
  const cached = restoredValues.get(entry.name);
  if (cached?.raw === raw && cached.schema === schema && withinStoredLifetime(raw, Date.now()))
    return cached.value as T;
  const value = parseStored(raw, schema);
  if (value !== null) {
    restoredValues.set(entry.name, { raw, schema, value });
    return value;
  }
  restoredValues.delete(entry.name);
  entry.item.remove();
  return null;
}

export function bindPersistedWrite(
  entry: PersistedEntry,
  maxAge: number,
  currentName: () => string | undefined,
): (value: unknown) => void {
  const epoch = currentAccountSession();
  return (value) => {
    if (epoch !== currentAccountSession() || currentName() !== entry.name) return;
    const savedAt = Date.now();
    const expiresAt = Math.min(savedAt + maxAge, Number.MAX_SAFE_INTEGER);
    entry.item.write(JSON.stringify({ savedAt, expiresAt, value }));
    sweepPersistedResources();
  };
}

function sameAccount(left: CloudAccountRef, right: CloudAccountRef): boolean {
  return left.server === right.server && left.accountId === right.accountId;
}

function anotherAccountsCopyOfShownBrain(scope: ScopedStorageScope): boolean {
  if (scope.per !== 'brain' || scope.brain?.host !== 'cloud') return false;
  const { brain } = scope;
  const shown = getShownBrain();
  if (
    shown?.kind !== 'cloud' ||
    brain.brainId !== shown.brain.brainId ||
    brain.account.server !== shown.brain.account.server
  )
    return false;
  const account = signedInAccount();
  return account !== undefined && !sameAccount(brain.account, account);
}

export function sweepPersistedResources(): void {
  const now = Date.now();
  for (const { item, scope } of localItemsWithBaseInEveryScope(CACHE_BASE))
    if (!withinStoredLifetime(item.read(), now) || anotherAccountsCopyOfShownBrain(scope))
      item.remove();
}

export function purgePersistedAccountData(): void {
  advanceAccountSession();
  restoredValues.clear();
}
