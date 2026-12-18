import type { DocId, WriterActor } from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../db/contract.ts';
import {
  WRITER_ATTRIBUTION_SQL_COLUMNS,
  type WriterAttribution,
} from '../db/writer-attribution.ts';
import { touchDocumentNamespaceContent } from '../namespace/revisions.ts';
import { binaryManifest, insertBinaryChunks } from '../persistence/payloads.ts';
import { isResidualEchoSession } from '../writer-sessions.ts';
import { allocateLogSeqs, appendedLogRows, readLogHead, recordHeldLogRow } from './log-state.ts';
import { recordRecentWrites } from './recent-writes.ts';
import { writerColumns } from './writer-columns.ts';

export interface LogUpdate {
  readonly bytes: Uint8Array;
  readonly principal: string;
  readonly session: string;
  readonly writer?: WriterActor;
  readonly brainId: string;
  readonly actorTimestamp: number;
  readonly summary?: string | null;
  readonly command?: { readonly hash: string };
}

interface LogLineage {
  readonly docId: DocId;
  readonly epoch: string;
}

export interface LogAppendResult {
  readonly rows: number;
  readonly bytes: number;
  readonly firstSeq: number | null;
  readonly lastSeq: number | null;
}

const COLUMNS_PER_ROW = 15;
const MAX_LIVE_SESSION_BYTES = 1024;
const INSERT_HEAD = `INSERT INTO doc_updates (doc_id, epoch, seq, bytes0, total_bytes, chunk_count, session, brain_id, actor_timestamp, summary, ${WRITER_ATTRIBUTION_SQL_COLUMNS}) VALUES `;

export function assertLiveSessionSize(session: string): void {
  if (Buffer.byteLength(session) > MAX_LIVE_SESSION_BYTES)
    throw new RangeError(`Write session exceeds ${MAX_LIVE_SESSION_BYTES} UTF-8 bytes.`);
}

function insertRows(
  tx: BrainTransaction,
  lineage: LogLineage,
  updates: readonly LogUpdate[],
  startSeq: number,
  maxRows: number,
): void {
  for (let offset = 0; offset < updates.length; offset += maxRows) {
    const batch = updates.slice(offset, offset + maxRows);
    const tuples: string[] = [];
    const params: unknown[] = [];
    batch.forEach((input, index) => {
      const base = index * COLUMNS_PER_ROW;
      const slots = Array.from({ length: COLUMNS_PER_ROW }, (_, column) => `$${base + column + 1}`);
      tuples.push(`(${slots.join(', ')})`);
      const payload = binaryManifest(input.bytes);
      params.push(
        lineage.docId,
        lineage.epoch,
        startSeq + offset + index,
        payload.bytes0,
        payload.totalBytes,
        payload.chunkCount,
        input.session,
        input.brainId,
        input.actorTimestamp,
        input.summary ?? null,
        ...writerColumns(input.writer),
      );
    });
    tx.query(INSERT_HEAD + tuples.join(', '), params);
    batch.forEach((input, index) => {
      insertBinaryChunks(tx, 'update', { ...lineage, seq: startSeq + offset + index }, input.bytes);
    });
  }
}

function appendRows(
  tx: BrainTransaction,
  lineage: LogLineage,
  updates: readonly LogUpdate[],
  maxRows: number,
): number {
  for (const update of updates) assertLiveSessionSize(update.session);
  const firstSeq = allocateLogSeqs(
    tx,
    lineage.docId,
    lineage.epoch,
    appendedLogRows(
      updates.map((input) => ({ bytes: input.bytes.byteLength, at: input.actorTimestamp })),
    ),
  );
  insertRows(tx, lineage, updates, firstSeq, maxRows);
  recordRecentWrites(
    tx,
    updates.map((input) => ({
      docId: lineage.docId,
      session: input.session,
      principal: input.principal,
      commandHash: input.command?.hash ?? null,
      actorTimestamp: input.actorTimestamp,
    })),
  );
  const contentTimes = updates
    .filter((input) => !isResidualEchoSession(input.session))
    .map((input) => input.actorTimestamp);
  if (contentTimes.length > 0)
    touchDocumentNamespaceContent(tx, lineage.docId, lineage.epoch, Math.max(...contentTimes));
  return firstSeq;
}

export function appendLogUpdates(
  tx: BrainTransaction,
  input: LogLineage & {
    readonly updates: readonly LogUpdate[];
    readonly maxBoundParameters: number;
  },
): LogAppendResult {
  if (input.updates.length === 0) return { rows: 0, bytes: 0, firstSeq: null, lastSeq: null };
  const maxRows = Math.floor(input.maxBoundParameters / COLUMNS_PER_ROW);
  if (!Number.isSafeInteger(maxRows) || maxRows < 1)
    throw new Error(
      `cloud storage supports ${input.maxBoundParameters} bound parameter(s), fewer than one update row requires`,
    );
  const firstSeq = appendRows(tx, input, input.updates, maxRows);
  return {
    rows: input.updates.length,
    bytes: input.updates.reduce((sum, update) => sum + update.bytes.byteLength, 0),
    firstSeq,
    lastSeq: firstSeq + input.updates.length - 1,
  };
}

export function appendLogUpdate(tx: BrainTransaction, update: LogLineage & LogUpdate): number {
  return appendRows(tx, update, [update], 1);
}

export interface ChunkedLogRow {
  readonly docId: DocId;
  readonly epoch: string;
  readonly seq: number;
  readonly bytes0: Uint8Array;
  readonly totalBytes: number;
  readonly chunkCount: number;
  readonly session: string;
  readonly brainId: string;
  readonly actorTimestamp: number;
  readonly summary: string | null;
  readonly attribution: WriterAttribution;
}

export type LogRowAppend =
  | { readonly ok: true }
  | { readonly ok: false; readonly expectedSeq: number };

export function appendLogRowAtSeq(tx: BrainTransaction, row: ChunkedLogRow): LogRowAppend {
  const expectedSeq = readLogHead(tx, row.docId, row.epoch) + 1;
  if (row.seq !== expectedSeq) return { ok: false, expectedSeq };
  tx.query(
    `INSERT INTO doc_updates (doc_id, epoch, seq, bytes0, total_bytes, chunk_count, session, brain_id, actor_timestamp, summary, ${WRITER_ATTRIBUTION_SQL_COLUMNS})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.docId,
      row.epoch,
      row.seq,
      row.bytes0,
      row.totalBytes,
      row.chunkCount,
      row.session,
      row.brainId,
      row.actorTimestamp,
      row.summary,
      row.attribution.principalId,
      row.attribution.actorClientId,
      row.attribution.actorConnectionType,
      row.attribution.actorSessionId,
      row.attribution.actorSessionName,
    ],
  );
  recordHeldLogRow(tx, row.docId, row.epoch, row.seq, row.totalBytes);
  return { ok: true };
}

export interface LogRowChunk {
  readonly docId: DocId;
  readonly epoch: string;
  readonly seq: number;
  readonly chunkIndex: number;
  readonly bytes: Uint8Array;
}

export function appendLogRowChunk(tx: BrainTransaction, chunk: LogRowChunk): void {
  tx.query(
    'INSERT INTO doc_update_chunks (doc_id, epoch, seq, chunk_index, bytes) VALUES (?, ?, ?, ?, ?)',
    [chunk.docId, chunk.epoch, chunk.seq, chunk.chunkIndex, chunk.bytes],
  );
}
