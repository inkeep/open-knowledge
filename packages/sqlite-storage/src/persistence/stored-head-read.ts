import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DocId, StoredHeadResult } from '@inkeep/openknowledge-server/storage-runtime';
import { withSpan } from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import type { BrainDb, BrainTransaction } from '../db/open.ts';
import { EMPTY_LOG_HEAD, storedLogHeadSql } from '../doclog/log-state.ts';
import type { DocLineageResolver } from './capture.ts';
import { readMarkdownHead, StoredMarkdownManifestError } from './payloads.ts';
import { assertNotQuarantined, type RebuildGuard } from './rebuild-guard.ts';
import { replayDocStateInTransaction } from './replay.ts';

const READ_STORED_HEAD_SPAN_NAME = 'persistence.cloud.readStoredHead';

export type ReplayedSink = (docId: DocId, epoch: string, replayed: number) => void;

interface StoredHeadRead {
  readonly content: string;
  readonly seq: number;
  readonly source: 'mirror' | 'replay' | 'reuse';
  readonly replayed: number;
}

function readCurrentMirror(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  seq: number,
): string | undefined {
  try {
    const head = readMarkdownHead(tx, docId);
    return head?.epoch === epoch && head.seq === seq ? head.mdText : undefined;
  } catch (error) {
    if (error instanceof StoredMarkdownManifestError) return undefined;
    throw error;
  }
}

export function readStoredHeadInTransaction(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  reuse: Map<string, { content: string; bytes: number }> | undefined,
  guard: RebuildGuard | undefined,
): StoredHeadRead {
  const head = tx.query<{ seq: number | null; mirror_seq: number | null }>(
    `SELECT ${storedLogHeadSql('?', '?')} AS seq,
            (SELECT seq FROM doc_md_heads WHERE doc_id=? AND epoch=?) AS mirror_seq`,
    [docId, epoch, docId, epoch],
  ).rows[0];
  const seq = head?.seq ?? EMPTY_LOG_HEAD;
  const key = JSON.stringify([docId, epoch, seq]);
  const cached = reuse?.get(key);
  if (cached !== undefined) {
    reuse?.delete(key);
    reuse?.set(key, cached);
    return { content: cached.content, seq, source: 'reuse', replayed: 0 };
  }
  if (head?.seq != null && head.mirror_seq === head.seq) {
    const content = readCurrentMirror(tx, docId, epoch, seq);
    if (content !== undefined) return { content, seq, source: 'mirror', replayed: 0 };
  }
  assertNotQuarantined(guard, { caller: 'stored-head-read', docId, epoch });
  const doc = new Y.Doc({ guid: docId });
  try {
    const { rows } = replayDocStateInTransaction(tx, doc, docId, epoch, seq);
    return { content: doc.getText('source').toString(), seq, source: 'replay', replayed: rows };
  } finally {
    doc.destroy();
  }
}

export function createStoredHeadReader(options: {
  readonly db: BrainDb;
  readonly registry: DocLineageResolver;
  readonly onReplayed?: ReplayedSink;
  readonly textReuse?: { readonly maxBytes: number; readonly maxEntries: number };
  readonly onRead?: (source: StoredHeadRead['source']) => void;
}): (name: DocumentPath) => Promise<StoredHeadResult> {
  const { db, registry, onReplayed } = options;
  const limits = options.textReuse;
  if (
    limits !== undefined &&
    (!Number.isSafeInteger(limits.maxBytes) ||
      limits.maxBytes < 1 ||
      !Number.isSafeInteger(limits.maxEntries) ||
      limits.maxEntries < 1)
  ) {
    throw new RangeError('Text reuse limits must be positive safe integers');
  }
  const reuse =
    limits === undefined ? undefined : new Map<string, { content: string; bytes: number }>();
  let retainedBytes = 0;
  return (name) =>
    withSpan(
      READ_STORED_HEAD_SPAN_NAME,
      { attributes: { 'doc.name': name, profile: 'cloud' } },
      async (span): Promise<StoredHeadResult> => {
        const lineage = registry.lookupForLoad(name);
        if (!lineage) {
          span.setAttribute('outcome', 'not-found');
          return { ok: false, reason: 'not-found' };
        }
        const read = await db.transaction(
          (tx) =>
            readStoredHeadInTransaction(tx, lineage.id, lineage.epoch, reuse, db.rebuildGuard),
          { mode: 'deferred' },
        );
        if (reuse !== undefined && limits !== undefined && read.source !== 'reuse') {
          const key = JSON.stringify([lineage.id, lineage.epoch, read.seq]);
          const bytes = 2 * (read.content.length + key.length);
          if (bytes <= limits.maxBytes && !reuse.has(key)) {
            while (reuse.size >= limits.maxEntries || retainedBytes + bytes > limits.maxBytes) {
              const first = reuse.entries().next().value;
              if (first === undefined) break;
              reuse.delete(first[0]);
              retainedBytes -= first[1].bytes;
            }
            retainedBytes += bytes;
            reuse.set(key, { content: read.content, bytes });
          }
        }
        options.onRead?.(read.source);
        span.setAttribute('outcome', 'hit');
        span.setAttribute('read.source', read.source);
        span.setAttribute('read.replayed_rows', read.replayed);
        if (read.source === 'replay') onReplayed?.(lineage.id, lineage.epoch, read.replayed);
        return {
          ok: true,
          content: read.content,
          version: { epoch: lineage.epoch, seq: read.seq },
        };
      },
    );
}
