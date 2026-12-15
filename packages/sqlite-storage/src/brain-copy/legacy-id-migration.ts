import {
  commentThreadIdsInUpdates,
  type DocumentLineageStamp,
  NotAV1UpdateError,
  rewriteCommentThreadMarks,
  rewriteDocumentLineage,
} from '@inkeep/openknowledge-server/comments-api';
import type { BrainImportEntry, BrainImportPayload } from '../brain-import/export.ts';
import {
  type BrainImportCounts,
  type BrainImportRow,
  decodeImportValue,
} from '../brain-import/format.ts';
import {
  assembleBinaryPayload,
  StoredPayloadIntegrityError,
  validateBinaryParent,
} from '../persistence/payloads.ts';
import { BrainCopyRefusedError, copiedIdFor } from './ids.ts';
import {
  batchesOf,
  chunkedUpdate,
  IdMapper,
  rekeyRow,
  rekeySkillRecord,
  scanForSourceIds,
} from './transform.ts';

interface LoggedUpdate {
  readonly key: string;
  readonly seq: string;
  readonly row: BrainImportRow;
  readonly chunks: Map<number, BrainImportRow>;
}

interface UpdateLog {
  readonly docId: string;
  readonly epoch: string;
  readonly updates: LoggedUpdate[];
}

interface RekeyedUpdates {
  readonly updates: readonly Uint8Array[];
  readonly namedThreadIds: readonly string[];
}

interface RewrittenLogs {
  readonly payloads: ReadonlyMap<string, Uint8Array>;
  readonly threadIdsByDoc: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface LegacyIdMove {
  readonly payload: BrainImportPayload;
  readonly rekeySeed: (lineage: DocumentLineageStamp, update: Uint8Array) => Uint8Array;
}

function bytesOf(row: BrainImportRow, column: string): Uint8Array {
  const decoded = decodeImportValue(row[column] ?? null);
  if (!(decoded instanceof Uint8Array))
    throw new BrainCopyRefusedError('archive-unreadable', `An exported ${column} is not binary`);
  return decoded;
}

function logKey(row: BrainImportRow): string {
  return `${String(row.doc_id)}\u0000${String(row.epoch)}`;
}

function updateKey(row: BrainImportRow): string {
  return `${logKey(row)}\u0000${String(row.seq)}`;
}

function assembled(update: LoggedUpdate, docId: string): Uint8Array {
  const parent = {
    bytes0: bytesOf(update.row, 'bytes0'),
    total_bytes: Number(update.row.total_bytes),
    chunk_count: Number(update.row.chunk_count),
  };
  const chunks = [...update.chunks].sort(([a], [b]) => a - b);
  try {
    validateBinaryParent(parent);
    if (chunks.some(([index], at) => index !== at + 1))
      throw new StoredPayloadIntegrityError('Stored payload chunk is missing');
    return assembleBinaryPayload(
      parent,
      chunks.map(([, row]) => bytesOf(row, 'bytes')),
    );
  } catch (cause) {
    if (!(cause instanceof StoredPayloadIntegrityError)) throw cause;
    throw new BrainCopyRefusedError(
      'archive-unreadable',
      `Update ${update.seq} of document ${docId} does not match its recorded size and chunks: ${cause.message}`,
      { docId, seq: update.seq },
    );
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && a.every((byte, index) => byte === b[index]);
}

function movedThreadIdOf(threadId: string, docId: string): string {
  try {
    return copiedIdFor('commentThread', threadId);
  } catch (cause) {
    if (!(cause instanceof BrainCopyRefusedError)) throw cause;
    throw new BrainCopyRefusedError(
      'unknown-thread-mark',
      `Document ${docId} holds a comment mark naming ${JSON.stringify(threadId)}, which is not a comment thread id the move can re-key`,
      { docId },
    );
  }
}

function rekeyLegacyThreadMarks(
  docId: string,
  updates: readonly Uint8Array[],
  loggedThreadIds: ReadonlySet<string>,
): RekeyedUpdates {
  const named = commentThreadIdsInUpdates(updates);
  const threadIds = new Map<string, string>();
  const carried = new Set<string>();
  for (const threadId of new Set([...named, ...loggedThreadIds])) {
    const moved = movedThreadIdOf(threadId, docId);
    if (moved === threadId) carried.add(threadId);
    else threadIds.set(threadId, moved);
  }
  if (threadIds.size === 0) return { updates, namedThreadIds: named };
  const rewritten = rewriteCommentThreadMarks(updates, threadIds, carried);
  const left = commentThreadIdsInUpdates(rewritten.updates).filter((threadId) =>
    threadIds.has(threadId),
  );
  if (left.length > 0) {
    const named = rewritten.unrecognisedMarkKeys.length > 0 ? rewritten.unrecognisedMarkKeys : left;
    throw new BrainCopyRefusedError(
      'unknown-thread-mark',
      `Document ${docId} holds comment marks the move cannot re-key: ${named.join(', ')}`,
      { docId },
    );
  }
  return { updates: rewritten.updates, namedThreadIds: named };
}

function rekeyedDocumentUpdates(
  lineage: DocumentLineageStamp,
  updates: readonly Uint8Array[],
  loggedThreadIds: ReadonlySet<string> = new Set(),
): RekeyedUpdates {
  const marked = rekeyLegacyThreadMarks(lineage.docId, updates, loggedThreadIds);
  return {
    updates: rewriteDocumentLineage(marked.updates, {
      docId: copiedIdFor('document', lineage.docId),
      epoch: lineage.epoch,
    }),
    namedThreadIds: marked.namedThreadIds,
  };
}

function rekeyedUpdate(rekeyed: RekeyedUpdates, index: number): Uint8Array {
  const payload = rekeyed.updates[index];
  if (payload === undefined)
    throw new BrainCopyRefusedError('archive-unreadable', 'The mark rewrite lost an update');
  return payload;
}

function rekeyedLog(log: UpdateLog, payloads: readonly Uint8Array[]): RekeyedUpdates {
  try {
    return rekeyedDocumentUpdates(log, payloads);
  } catch (cause) {
    if (!(cause instanceof NotAV1UpdateError)) throw cause;
    const index = payloads.findIndex((payload) => {
      try {
        commentThreadIdsInUpdates([payload]);
        return false;
      } catch (single) {
        if (single instanceof NotAV1UpdateError) return true;
        throw single;
      }
    });
    const seq = log.updates[index]?.seq ?? 'unknown';
    throw new BrainCopyRefusedError(
      'undecodable-update',
      `Update ${seq} of document ${log.docId} is not a Yjs V1 update, so the move cannot read its comment marks (${cause.message})`,
      { docId: log.docId, seq },
    );
  }
}

function rewrittenLogs(entries: readonly BrainImportEntry[]): RewrittenLogs {
  const updates = new Map<string, LoggedUpdate>();
  const logs = new Map<string, UpdateLog>();
  for (const { table, row } of entries) {
    if (table === 'doc_updates') {
      const update: LoggedUpdate = {
        key: updateKey(row),
        seq: String(row.seq),
        row,
        chunks: new Map(),
      };
      updates.set(update.key, update);
      const log = logs.get(logKey(row));
      if (log === undefined)
        logs.set(logKey(row), {
          docId: String(row.doc_id),
          epoch: String(row.epoch),
          updates: [update],
        });
      else log.updates.push(update);
    } else if (table === 'doc_update_chunks')
      updates.get(updateKey(row))?.chunks.set(Number(row.chunk_index), row);
  }
  const rewritten = new Map<string, Uint8Array>();
  const threadIdsByDoc = new Map<string, Set<string>>();
  for (const log of logs.values()) {
    const originals = log.updates.map((update) => ({
      update,
      bytes: assembled(update, log.docId),
    }));
    const rekeyed = rekeyedLog(
      log,
      originals.map(({ bytes }) => bytes),
    );
    const named = threadIdsByDoc.get(log.docId) ?? new Set<string>();
    for (const threadId of rekeyed.namedThreadIds) named.add(threadId);
    threadIdsByDoc.set(log.docId, named);
    originals.forEach(({ update, bytes }, index) => {
      const payload = rekeyedUpdate(rekeyed, index);
      if (!sameBytes(payload, bytes)) rewritten.set(update.key, payload);
    });
  }
  return { payloads: rewritten, threadIdsByDoc };
}

export function rekeyLegacyImportIds(
  exported: BrainImportPayload,
  localBrainId: string,
): LegacyIdMove {
  const mapper = new IdMapper(copiedIdFor('brain', localBrainId));
  const entries: BrainImportEntry[] = exported.batches.flatMap((batch) =>
    batch.rows.map((row) => ({ table: batch.table, row })),
  );
  const { payloads, threadIdsByDoc } = rewrittenLogs(entries);
  const rekeySeed = (lineage: DocumentLineageStamp, update: Uint8Array): Uint8Array =>
    rekeyedUpdate(rekeyedDocumentUpdates(lineage, [update], threadIdsByDoc.get(lineage.docId)), 0);
  const rekeyed: BrainImportEntry[] = [];
  for (const { table, row } of entries) {
    const payload =
      table === 'doc_updates' || table === 'doc_update_chunks'
        ? payloads.get(updateKey(row))
        : undefined;
    if (table === 'doc_update_chunks' && payload !== undefined) continue;
    const carried = rekeyRow(mapper, table, row);
    if (table === 'doc_updates' && payload !== undefined) {
      const { update, chunks } = chunkedUpdate(carried, payload);
      rekeyed.push({ table, row: update });
      for (const chunk of chunks) rekeyed.push({ table: 'doc_update_chunks', row: chunk });
    } else
      rekeyed.push({
        table,
        row: table === 'skill_imports' ? rekeySkillRecord(carried, mapper) : carried,
      });
  }
  scanForSourceIds(rekeyed, mapper.sources);
  if (mapper.sources.size === 0 && payloads.size === 0) return { payload: exported, rekeySeed };
  const batches = batchesOf(rekeyed);
  const counts: BrainImportCounts = {};
  for (const entry of rekeyed) counts[entry.table] = (counts[entry.table] ?? 0) + 1;
  return {
    payload: { manifest: { ...exported.manifest, counts, batches: batches.length }, batches },
    rekeySeed,
  };
}
