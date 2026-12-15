import { randomUUID } from 'node:crypto';
import {
  getLogger,
  type LinkRenameSettlement,
  type LinkRenameWindows,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb, BrainTransaction } from '../db/contract.ts';
import { dbErrorFields } from '../db/error-fields.ts';
import { jsonArrayBatches } from '../db/json-batches.ts';
import type { RebuildGuard } from '../persistence/rebuild-guard.ts';
import { readStoredHeadInTransaction } from '../persistence/stored-head-read.ts';
import { HeadMirrorProjection, readHeadMirrorState, searchAdmitted } from '../search-projection.ts';
import { enqueueMovedDocs, forgetQueuedSource, LINK_RESOLVE_BATCH } from './enqueue.ts';
import { classifyLinkFailure } from './failures.ts';
import { writeLinkIndex } from './index-write.ts';
import { closeLinkRenameWindow, openLinkRenameWindow } from './readiness.ts';
import { acknowledgeRenameWait, waitForRenameMirror } from './rename-wait.ts';
import { reresolveSources, writePageLinks } from './writer.ts';

interface PageLineage {
  readonly docId: string;
  readonly epoch: string;
}

export interface RewrittenPageLinks {
  readonly closesRenameWindow?: string;
  readonly rewritten: readonly (PageLineage & {
    readonly markdown: string;
    readonly indexedThrough?: number | undefined;
  })[];
  readonly moved?: readonly string[];
  readonly requeued?: readonly string[];
}

const log = getLogger('sqlite-storage:link-rename-window');

function queuedSourceIds(tx: BrainTransaction, docIds: readonly string[]): number[] {
  return [...jsonArrayBatches(docIds)].flatMap((batch) =>
    tx
      .query<{ source_id: number }>(
        `SELECT q.source_id FROM link_resolve_queue q JOIN lg_doc l ON l.id = q.source_id
          WHERE l.doc_id IN (SELECT value FROM json_each(?))`,
        [batch],
      )
      .rows.map((row) => row.source_id),
  );
}

function resolveQueuedMovedPages(tx: BrainTransaction, docIds: readonly string[]): void {
  const queued = queuedSourceIds(tx, docIds);
  if (queued.length > LINK_RESOLVE_BATCH) return;
  for (const sourceId of queued)
    try {
      tx.nested(() => {
        reresolveSources(tx, [sourceId]);
        forgetQueuedSource(tx, sourceId);
      });
    } catch (error) {
      if (classifyLinkFailure(error) === 'infrastructure') throw error;
      log.warn(
        { sourceId, err: dbErrorFields(error) },
        'a rename left a moved page queued for the alarm after its re-resolution failed',
      );
    }
}

export function writeRewrittenPageLinks(
  tx: BrainTransaction,
  rewrite: RewrittenPageLinks,
  now: number,
): void {
  const written = new Set<string>();
  for (const { docId, epoch, markdown, indexedThrough } of rewrite.rewritten)
    if (searchAdmitted(tx, docId, epoch)) {
      writePageLinks(tx, { docId, mdText: markdown, now });
      if (indexedThrough !== undefined)
        acknowledgeRenameWait(tx, { docId, epoch, seq: indexedThrough });
      written.add(docId);
    }
  resolveQueuedMovedPages(
    tx,
    (rewrite.moved ?? []).filter((docId) => !written.has(docId)),
  );
  enqueueMovedDocs(tx, rewrite.requeued ?? [], now);
  if (rewrite.closesRenameWindow !== undefined)
    closeLinkRenameWindow(tx, rewrite.closesRenameWindow);
}

export function clearLinkRenameWindows(tx: BrainTransaction): void {
  writeLinkIndex(tx, 'DELETE FROM lg_rename');
}

const FILE_MOVE_CLOSE_PHASES = {
  settle: { writesLinks: true, requeues: false },
  requeue: { writesLinks: false, requeues: true },
  'wait-only': { writesLinks: false, requeues: false },
} as const satisfies Record<
  LinkRenameSettlement['phase'],
  { readonly writesLinks: boolean; readonly requeues: boolean }
>;

function closeFileMoveWindow(
  tx: BrainTransaction,
  renameId: string,
  { phase, referrers }: LinkRenameSettlement,
  { now, guard }: { readonly now: number; readonly guard: RebuildGuard | undefined },
): void {
  const { writesLinks, requeues } = FILE_MOVE_CLOSE_PHASES[phase];
  const rewritten: RewrittenPageLinks['rewritten'][number][] = [];
  const requeued: string[] = [];
  for (const { id, epoch, seq, markdown } of referrers) {
    const head = readHeadMirrorState(tx, id);
    if (head?.epoch !== epoch || head.headSeq < seq) continue;
    if (!head.deleted && writesLinks) {
      if (head.headSeq === seq) rewritten.push({ docId: id, epoch, markdown, indexedThrough: seq });
      else {
        const current = readStoredHeadInTransaction(tx, id, epoch, undefined, guard);
        rewritten.push({
          docId: id,
          epoch,
          markdown: current.content,
          indexedThrough: current.seq,
        });
      }
      continue;
    }
    if (!head.deleted && !searchAdmitted(tx, id, epoch)) continue;
    if (!head.deleted && requeues) requeued.push(id);
    if (!head.mirrorLags) continue;
    waitForRenameMirror(tx, { docId: id, epoch, headSeq: head.headSeq });
    if (!head.deleted) HeadMirrorProjection.enqueue(tx, id, epoch, head.headSeq, now);
  }
  writeRewrittenPageLinks(tx, { closesRenameWindow: renameId, rewritten, requeued }, now);
}

export function linkRenameWindows(db: BrainDb): LinkRenameWindows {
  return {
    async open() {
      const renameId = randomUUID();
      await db.transaction((tx) => openLinkRenameWindow(tx, renameId, db.now()));
      return renameId;
    },
    async close(renameId, settlement) {
      await db.transaction((tx) => {
        if (settlement === undefined) closeLinkRenameWindow(tx, renameId);
        else
          closeFileMoveWindow(tx, renameId, settlement, { now: db.now(), guard: db.rebuildGuard });
      });
    },
  };
}
