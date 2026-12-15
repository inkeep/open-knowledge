import {
  type CommentThread,
  CommentThreadAnswerSchema,
  commentThreadFilledIn,
} from '@inkeep/openknowledge-core/comments-api';
import type { CloudAccountRef } from '@inkeep/openknowledge-core/names';
import { z } from 'zod';
import {
  appDatabaseName,
  indexedDbAvailable,
  openStoredDatabase,
} from '@/lib/browser-storage/indexed-db';
import { localItemsWithBaseInEveryScope } from '@/lib/browser-storage/scoped-names';
import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';
import { pageAccountChangeNoted } from '@/lib/page-account';
import { pageAccountForStorage, pageBrain, pageBrainKey } from '@/lib/storage-scope';
import { accountKey, type CommentDraftScope, scopeKey } from './comment-draft-repository';
import { storedThread } from './comment-thread-list-cache-shape.ts';

export type CommentThreadListCacheScope = Omit<CommentDraftScope, 'branch'> & {
  readonly generation: number;
};

export const CACHED_THREAD_LISTS_PER_ACCOUNT = 100;
export const CACHED_THREAD_LIST_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const CACHED_THREAD_LIST_REMOVAL_WAIT_MS = 1500;

export class CachedCommentListRemovalStalled extends Error {
  constructor(waitedMs: number) {
    super(`The cached comment lists were not removed within ${waitedMs} ms`);
    this.name = 'CachedCommentListRemovalStalled';
  }
}

const DATABASE_NAME = 'ok-comment-thread-lists';
const DATABASE = appDatabaseName(DATABASE_NAME, {
  per: 'app',
  because:
    'removals for accounts this page does not name reach the lists of every account in one transaction',
});
const REMOVAL_MARKER = 'comment-thread-lists-removal-v1';
const LISTS = 'lists';
const BY_ACCOUNT = 'account';
const BY_ACCOUNT_AGE = 'account-saved-at';
const BY_AGE = 'saved-at';
const LIST_VERSION = 4;

const storedListSchema = z.strictObject({
  version: z.literal(LIST_VERSION),
  account: z.string().min(1),
  savedAt: z.number().int().nonnegative(),
  threads: z.array(z.preprocess(commentThreadFilledIn, CommentThreadAnswerSchema)).min(1),
});
const forgottenMessageSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('forgotten'),
    server: z.string().min(1),
    accountId: z.string().min(1),
  }),
  z.object({ kind: z.literal('forgotten-every') }),
]);
type ForgottenMessage = z.infer<typeof forgottenMessageSchema>;

// precedent #project-scope-as-one-unit app-wide: how many times this page saw each account's lists forgotten, which fences reads begun before
const forgetGenerations = new Map<string, number>();
// precedent #project-scope-as-one-unit app-wide: how many times this page saw every account's lists forgotten at once
let forgetEveryGeneration = 0;
// precedent #project-scope-as-one-unit app-wide: the page's one channel for removals announced by any tab
let forgetChannel: BroadcastChannel | null = null;
// precedent #project-scope-as-one-unit app-wide: each account's removal still under way, which a later sign-out step waits on instead of starting another
const removalsUnderway = new Map<string, Promise<void>>();

function announce(message: ForgottenMessage): void {
  forgetChannel?.postMessage(message);
}

function noteForgotten(key: string): void {
  forgetGenerations.set(key, (forgetGenerations.get(key) ?? 0) + 1);
}

function listenForForgets(): void {
  if (forgetChannel !== null || typeof BroadcastChannel === 'undefined') return;
  forgetChannel = new BroadcastChannel(DATABASE_NAME);
  forgetChannel.onmessage = (event: MessageEvent<unknown>) => {
    const message = forgottenMessageSchema.safeParse(event.data);
    if (!message.success) return;
    if (message.data.kind === 'forgotten-every') forgetEveryGeneration += 1;
    else noteForgotten(accountKey(message.data.server, message.data.accountId));
  };
}

function generationOf(key: string): number {
  return forgetEveryGeneration + (forgetGenerations.get(key) ?? 0);
}

function accountOf(scope: Pick<CommentDraftScope, 'backendId' | 'principalId'>): string {
  return accountKey(scope.backendId, scope.principalId);
}

function removalMarker(account: CloudAccountRef): StoredItem | undefined {
  return localItem(REMOVAL_MARKER, { per: 'account', account });
}

function pendingRemovals(): readonly { readonly key: string; readonly item: StoredItem }[] {
  return localItemsWithBaseInEveryScope(REMOVAL_MARKER).flatMap(({ item, tail, scope }) =>
    tail.length === 0 && scope.per === 'account' && scope.account !== undefined
      ? [{ key: accountKey(scope.account.server, scope.account.accountId), item }]
      : [],
  );
}

function withinAge(savedAt: number, now: number): boolean {
  return savedAt <= now && now - savedAt <= CACHED_THREAD_LIST_MAX_AGE_MS;
}

function listKey(scope: CommentThreadListCacheScope, docId: string | null): string {
  return JSON.stringify([scopeKey(scope), docId]);
}

export function commentThreadListCacheScope(): CommentThreadListCacheScope | null {
  listenForForgets();
  const page = pageAccountForStorage();
  const brainKey = pageBrainKey();
  if (
    brainKey === null ||
    pageBrain()?.kind !== 'cloud' ||
    page?.signedIn !== true ||
    pageAccountChangeNoted()
  )
    return null;
  const backendId = page.account.server;
  const principalId = page.account.accountId;
  return {
    backendId,
    principalId,
    brainKey,
    generation: generationOf(accountKey(backendId, principalId)),
  };
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = openStoredDatabase(DATABASE, 1);
    request.onupgradeneeded = () => {
      const lists = request.result.createObjectStore(LISTS);
      lists.createIndex(BY_ACCOUNT, 'account');
      lists.createIndex(BY_ACCOUNT_AGE, ['account', 'savedAt']);
      lists.createIndex(BY_AGE, 'savedAt');
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('the cached comment lists database is blocked'));
    request.onsuccess = () => resolve(request.result);
  });
}

function deleteEvery(lists: IDBObjectStore, source: IDBIndex, range: IDBKeyRange): void {
  const cursor = source.openKeyCursor(range);
  cursor.onsuccess = () => {
    const at = cursor.result;
    if (at === null) return;
    lists.delete(at.primaryKey);
    at.continue();
  };
}

async function withLists(
  current: string | null,
  work: (lists: IDBObjectStore, removing: ReadonlySet<string>) => void,
): Promise<void> {
  const db = await openDatabase();
  try {
    const removals = pendingRemovals();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(LISTS, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      const lists = tx.objectStore(LISTS);
      const now = Date.now();
      const byAge = lists.index(BY_AGE);
      const byAccount = lists.index(BY_ACCOUNT);
      deleteEvery(lists, byAge, IDBKeyRange.upperBound(now - CACHED_THREAD_LIST_MAX_AGE_MS, true));
      deleteEvery(lists, byAge, IDBKeyRange.lowerBound(now, true));
      if (current !== null) {
        deleteEvery(lists, byAccount, IDBKeyRange.upperBound(current, true));
        deleteEvery(lists, byAccount, IDBKeyRange.lowerBound(current, true));
      }
      for (const { key } of removals) deleteEvery(lists, byAccount, IDBKeyRange.only(key));
      work(lists, new Set(removals.map(({ key }) => key)));
    });
    for (const { item } of removals) item.remove();
  } finally {
    db.close();
  }
}

function boundCount(lists: IDBObjectStore, account: string): void {
  const byAge = lists.index(BY_ACCOUNT_AGE);
  const range = IDBKeyRange.bound([account, -Infinity], [account, Infinity]);
  const counted = byAge.count(range);
  counted.onsuccess = () => {
    let excess = counted.result - CACHED_THREAD_LISTS_PER_ACCOUNT;
    if (excess <= 0) return;
    const cursor = byAge.openKeyCursor(range);
    cursor.onsuccess = () => {
      const at = cursor.result;
      if (at === null || excess <= 0) return;
      lists.delete(at.primaryKey);
      excess -= 1;
      at.continue();
    };
  };
}

export async function __testStoredThreadListEntry(
  scope: CommentThreadListCacheScope,
  docId: string | null,
): Promise<unknown> {
  const key = listKey(scope, docId);
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction(LISTS, 'readonly').objectStore(LISTS).get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

export async function readCachedCommentThreadList(
  scope: CommentThreadListCacheScope,
  docId: string | null,
): Promise<readonly CommentThread[] | null> {
  if (!indexedDbAvailable()) return null;
  const account = accountOf(scope);
  const key = listKey(scope, docId);
  let threads: readonly CommentThread[] | null = null;
  try {
    await withLists(account, (lists, removing) => {
      if (removing.has(account)) return;
      const request = lists.get(key);
      request.onsuccess = () => {
        const stored = storedListSchema.safeParse(request.result);
        if (stored.success && withinAge(stored.data.savedAt, Date.now()))
          threads = stored.data.threads;
        else if (request.result !== undefined) lists.delete(key);
      };
    });
    return scope.generation === generationOf(account) ? threads : null;
  } catch (error) {
    console.warn('[comments] cached comments could not be read on this device', error);
    return null;
  }
}

export async function writeCachedCommentThreadList(
  scope: CommentThreadListCacheScope,
  docId: string | null,
  threads: readonly CommentThread[],
): Promise<void> {
  const account = accountOf(scope);
  if (!indexedDbAvailable() || scope.generation !== generationOf(account)) return;
  const key = listKey(scope, docId);
  const savedAt = Date.now();
  try {
    await withLists(account, (lists, removing) => {
      if (removing.has(account) || scope.generation !== generationOf(account)) return;
      if (threads.length === 0 || threads.some((thread) => thread.target.kind === 'unknown'))
        lists.delete(key);
      else
        lists.put(
          { version: LIST_VERSION, account, savedAt, threads: threads.map(storedThread) },
          key,
        );
      boundCount(lists, account);
    });
  } catch (error) {
    console.warn('[comments] comments could not be cached on this device', error);
  }
}

function waitedOn(removal: Promise<void>): Promise<void> {
  const stalled = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => stalled.reject(new CachedCommentListRemovalStalled(CACHED_THREAD_LIST_REMOVAL_WAIT_MS)),
    CACHED_THREAD_LIST_REMOVAL_WAIT_MS,
  );
  return Promise.race([removal, stalled.promise]).finally(() => clearTimeout(timer));
}

export async function forgetCachedCommentThreadLists(account: CloudAccountRef): Promise<void> {
  const key = accountKey(account.server, account.accountId);
  const underway = removalsUnderway.get(key);
  if (underway !== undefined) return underway;
  const removal = removeAccountLists(account, key);
  const waited = waitedOn(removal);
  removalsUnderway.set(key, waited);
  const settled = () => {
    removalsUnderway.delete(key);
  };
  void removal.then(settled, settled);
  return waited;
}

async function removeAccountLists(account: CloudAccountRef, key: string): Promise<void> {
  listenForForgets();
  noteForgotten(key);
  announce({ kind: 'forgotten', server: account.server, accountId: account.accountId });
  const marker = removalMarker(account);
  if (marker?.write('1') !== true)
    console.warn('[comments] cached comment list removal is not armed to finish later', {
      reason: marker === undefined ? 'no-account-storage-name' : 'storage-refused',
    });
  if (!indexedDbAvailable()) {
    marker?.remove();
    return;
  }
  await withLists(null, (lists) =>
    deleteEvery(lists, lists.index(BY_ACCOUNT), IDBKeyRange.only(key)),
  );
}

export async function forgetEveryCachedCommentThreadList(): Promise<void> {
  return waitedOn(removeEveryList());
}

async function removeEveryList(): Promise<void> {
  listenForForgets();
  forgetEveryGeneration += 1;
  announce({ kind: 'forgotten-every' });
  if (!indexedDbAvailable()) return;
  await withLists(null, (lists) => {
    lists.clear();
  });
}
