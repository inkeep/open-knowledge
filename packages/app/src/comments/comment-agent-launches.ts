import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { z } from 'zod';
import {
  openStoredDatabase,
  type StoredDatabaseName,
  storedDatabaseName,
} from '@/lib/browser-storage/indexed-db';
import { brainStorageScope } from '@/lib/storage-scope';

const DATABASE_BASE = 'comment-agent-launches-v1';
const VERSION = 2;
const LAUNCHES = 'launches';
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

const LaunchRowSchema = z.object({
  key: z.string(),
  threadId: z.string(),
  requestMessageId: z.string(),
  agentId: z.string(),
  claimedAt: z.number(),
  chat: z
    .object({ chatId: z.string(), sinceSeq: z.number().int(), deliveredAt: z.number() })
    .optional(),
  failed: z.literal(true).optional(),
});

export type CommentAgentLaunchRow = z.infer<typeof LaunchRowSchema>;

export interface CommentAgentLaunch {
  readonly threadId: string;
  readonly requestMessageId: string;
  readonly agentId: string;
}

export interface CommentAgentChat {
  readonly chatId: string;
  readonly sinceSeq: number;
}

const listeners = new Set<() => void>();

function commentAgentLaunchKey(launch: {
  readonly requestMessageId: string;
  readonly agentId: string;
}): string {
  return JSON.stringify([launch.requestMessageId, launch.agentId]);
}

export function subscribeCommentAgentLaunches(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function changed(): void {
  for (const listener of listeners) listener();
}

// precedent #scoped-storage-names: per project, and per signed-in account on a Cloud host.
function launchesDatabaseName(
  scope: ScopedStorageScope | undefined,
): StoredDatabaseName | undefined {
  return scope === undefined ? undefined : storedDatabaseName(DATABASE_BASE, scope);
}

function openLaunches(name: StoredDatabaseName): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = openStoredDatabase(name, VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (db.objectStoreNames.contains(LAUNCHES)) db.deleteObjectStore(LAUNCHES);
      db.createObjectStore(LAUNCHES, { keyPath: 'key' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function inLaunches<Result>(
  scope: ScopedStorageScope | undefined,
  mode: IDBTransactionMode,
  initial: Result,
  run: (store: IDBObjectStore, settle: (result: Result) => void) => void,
): Promise<Result> {
  const name = launchesDatabaseName(scope);
  if (name === undefined) return initial;
  const db = await openLaunches(name);
  try {
    return await new Promise<Result>((resolve, reject) => {
      const tx = db.transaction(LAUNCHES, mode);
      let result = initial;
      run(tx.objectStore(LAUNCHES), (value) => {
        result = value;
      });
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('Comment agent launch transaction aborted'));
    });
  } finally {
    db.close();
  }
}

function parseRow(value: unknown): CommentAgentLaunchRow | null {
  const parsed = LaunchRowSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function freshLaunch(launch: CommentAgentLaunch, now: number): CommentAgentLaunchRow {
  return {
    key: commentAgentLaunchKey(launch),
    threadId: launch.threadId,
    requestMessageId: launch.requestMessageId,
    agentId: launch.agentId,
    claimedAt: now,
  };
}

export async function claimCommentAgentLaunch(
  launch: CommentAgentLaunch,
  now = Date.now(),
  scope = brainStorageScope(),
): Promise<boolean> {
  const key = commentAgentLaunchKey(launch);
  const claimed = await inLaunches(scope, 'readwrite', false, (store, settle) => {
    const existing = store.getKey(key);
    existing.onsuccess = () => {
      if (existing.result !== undefined) return;
      store.add(freshLaunch(launch, now));
      settle(true);
    };
    const cursor = store.openCursor();
    cursor.onsuccess = () => {
      const row = cursor.result;
      if (row === null) return;
      if ((row.value as { claimedAt: number }).claimedAt < now - KEEP_MS) row.delete();
      row.continue();
    };
  });
  if (claimed) changed();
  return claimed;
}

export async function reopenCommentAgentLaunch(
  launch: CommentAgentLaunch,
  now = Date.now(),
  scope = brainStorageScope(),
): Promise<void> {
  await inLaunches(scope, 'readwrite', undefined, (store) => {
    store.put(freshLaunch(launch, now));
  });
  changed();
}

export function listCommentAgentLaunches(
  scope = brainStorageScope(),
): Promise<CommentAgentLaunchRow[]> {
  return inLaunches<CommentAgentLaunchRow[]>(scope, 'readonly', [], (store, settle) => {
    const all = store.getAll();
    all.onsuccess = () =>
      settle(
        all.result.flatMap((value: unknown) => {
          const row = parseRow(value);
          return row === null ? [] : [row];
        }),
      );
  });
}

async function changeLaunch(
  launch: CommentAgentLaunch,
  scope: ScopedStorageScope | undefined,
  change: (row: CommentAgentLaunchRow) => CommentAgentLaunchRow,
): Promise<void> {
  await inLaunches(scope, 'readwrite', undefined, (store) => {
    const read = store.get(commentAgentLaunchKey(launch));
    read.onsuccess = () => {
      const row = parseRow(read.result);
      if (row !== null) store.put(change(row));
    };
  });
  changed();
}

export function recordCommentAgentChat(
  launch: CommentAgentLaunch,
  chat: CommentAgentChat,
  now = Date.now(),
  scope = brainStorageScope(),
): Promise<void> {
  return changeLaunch(launch, scope, ({ failed: _failed, ...row }) => ({
    ...row,
    chat: { ...chat, deliveredAt: now },
  }));
}

export function failCommentAgentLaunch(
  launch: CommentAgentLaunch,
  scope = brainStorageScope(),
): Promise<void> {
  return changeLaunch(launch, scope, (row) => ({ ...row, failed: true }));
}
