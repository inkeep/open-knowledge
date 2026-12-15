import { dependencySlug, identityKey } from '@inkeep/openknowledge-core';
import {
  type DependencyKey,
  pageDependencyKeys,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../db/contract.ts';
import { jsonArrayBatches } from '../db/json-batches.ts';
import type { CatalogNameChange } from './catalog.ts';
import { writeLinkIndex } from './index-write.ts';

export const LINK_RESOLVE_BATCH = 250;
export const LINK_ENQUEUE_KEYS_PER_TRANSACTION = 1_024;

interface TransactionShare {
  keysLookedUp: number;
  enqueued: boolean;
}

const shares = new WeakMap<BrainTransaction, TransactionShare>();

export function transactionShare(tx: BrainTransaction): TransactionShare {
  const known = shares.get(tx);
  if (known !== undefined) return known;
  const share = { keysLookedUp: 0, enqueued: false };
  shares.set(tx, share);
  return share;
}

export function splitPending(tx: BrainTransaction): boolean {
  return tx.query('SELECT 1 FROM link_resolve_pending LIMIT 1').rowCount > 0;
}

export function enqueueDependents(
  tx: BrainTransaction,
  keys: readonly DependencyKey[],
  now: number,
): void {
  for (const batch of jsonArrayBatches(keys))
    tx.query(
      `INSERT OR IGNORE INTO link_resolve_queue (source_id, enqueued_at, available_at)
         SELECT DISTINCT source_id, $1, $1 FROM lg_dep WHERE key IN (SELECT value FROM json_each($2))`,
      [now, batch],
    );
}

export function enqueueMovedDocs(
  tx: BrainTransaction,
  docIds: readonly string[],
  now: number,
): void {
  for (const batch of jsonArrayBatches(docIds))
    tx.query(
      `INSERT OR IGNORE INTO link_resolve_queue (source_id, enqueued_at, available_at)
         SELECT id, $1, $1 FROM lg_doc WHERE doc_id IN (SELECT value FROM json_each($2))`,
      [now, batch],
    );
}

function prefixUpperBound(prefix: string): string {
  return `${prefix.slice(0, -1)}${String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)}`;
}

export function enqueueLinkDependents(
  tx: BrainTransaction,
  linkPaths: readonly string[],
  now: number,
): void {
  if (linkPaths.length === 0) return;
  transactionShare(tx).enqueued = true;
  for (const path of linkPaths)
    for (const prefix of [`p:${dependencySlug(path)}`, `f:${identityKey('folder', path)}`])
      tx.query(
        `INSERT OR IGNORE INTO link_resolve_queue (source_id, enqueued_at, available_at)
           SELECT DISTINCT source_id, $1, $1 FROM lg_dep WHERE key >= $2 AND key < $3`,
        [now, prefix, prefixUpperBound(prefix)],
      );
}

function inlineShare(tx: BrainTransaction, wanted: number): number {
  const share = transactionShare(tx);
  share.enqueued = true;
  const inline = Math.min(
    wanted,
    Math.max(0, LINK_ENQUEUE_KEYS_PER_TRANSACTION - share.keysLookedUp),
  );
  share.keysLookedUp += inline;
  return inline;
}

export type PendingChunkKind = 'keys' | 'docs';

function deferChunks(
  tx: BrainTransaction,
  values: readonly string[],
  kind: PendingChunkKind,
  now: number,
): void {
  for (let start = 0; start < values.length; start += LINK_ENQUEUE_KEYS_PER_TRANSACTION)
    tx.query('INSERT INTO link_resolve_pending (kind, items, available_at) VALUES (?, ?, ?)', [
      kind,
      JSON.stringify(values.slice(start, start + LINK_ENQUEUE_KEYS_PER_TRANSACTION)),
      now,
    ]);
}

export function enqueueMovedPages(
  tx: BrainTransaction,
  docIds: readonly string[],
  now: number,
): void {
  const inline = inlineShare(tx, docIds.length);
  enqueueMovedDocs(tx, docIds.slice(0, inline), now);
  deferChunks(tx, docIds.slice(inline), 'docs', now);
}

export function enqueueKeys(
  tx: BrainTransaction,
  keys: readonly DependencyKey[],
  now: number,
): void {
  const unique = [...new Set(keys)];
  const inline = inlineShare(tx, unique.length);
  enqueueDependents(tx, unique.slice(0, inline), now);
  deferChunks(tx, unique.slice(inline), 'keys', now);
}

export function changedNameKeys(changes: readonly CatalogNameChange[]): DependencyKey[] {
  return changes.flatMap((change) =>
    [change.before, change.after].flatMap((name) =>
      name === null ? [] : pageDependencyKeys(name),
    ),
  );
}

export function forgetQueuedSource(tx: BrainTransaction, sourceId: number): void {
  writeLinkIndex(tx, 'DELETE FROM link_resolve_queue WHERE source_id = ?', [sourceId]);
}
