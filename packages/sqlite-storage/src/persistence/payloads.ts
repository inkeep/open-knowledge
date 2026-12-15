import { Buffer } from 'node:buffer';
import type { BrainTransaction } from '../db/contract.ts';
import { MARKDOWN_OVERLAP_CHARS, PAYLOAD_CHUNK_BYTES } from '../db/storage-limits.ts';

export function binaryManifest(bytes: Uint8Array) {
  return {
    bytes0: Buffer.from(bytes.subarray(0, PAYLOAD_CHUNK_BYTES)),
    totalBytes: bytes.byteLength,
    chunkCount: Math.max(1, Math.ceil(bytes.byteLength / PAYLOAD_CHUNK_BYTES)),
  };
}

export type BinaryKind = 'update' | 'keyframe';
export const binaryTables = {
  update: { parent: 'doc_updates', child: 'doc_update_chunks', sequence: 'seq' },
  keyframe: { parent: 'doc_keyframes', child: 'doc_keyframe_chunks', sequence: 'upto_seq' },
} as const;

export interface PayloadKey {
  readonly docId: string;
  readonly epoch: string;
  readonly seq: number;
}

export function* overflowChunks(
  bytes: Uint8Array,
): Generator<{ readonly index: number; readonly bytes: Uint8Array }> {
  for (
    let offset = PAYLOAD_CHUNK_BYTES, index = 1;
    offset < bytes.byteLength;
    offset += PAYLOAD_CHUNK_BYTES, index++
  ) {
    yield { index, bytes: bytes.subarray(offset, offset + PAYLOAD_CHUNK_BYTES) };
  }
}

export function insertBinaryChunks(
  tx: BrainTransaction,
  kind: BinaryKind,
  key: PayloadKey,
  bytes: Uint8Array,
): void {
  const table = binaryTables[kind];
  for (const chunk of overflowChunks(bytes)) {
    tx.query(
      `INSERT INTO ${table.child} (doc_id, epoch, ${table.sequence}, chunk_index, bytes) VALUES (?, ?, ?, ?, ?)`,
      [key.docId, key.epoch, key.seq, chunk.index, chunk.bytes],
    );
  }
}

export function insertKeyframe(
  tx: BrainTransaction,
  input: {
    readonly docId: string;
    readonly epoch: string;
    readonly uptoSeq: number;
    readonly bytes: Uint8Array;
  },
): void {
  const manifest = binaryManifest(input.bytes);
  const inserted = tx.query(
    `INSERT INTO doc_keyframes (doc_id, epoch, upto_seq, bytes0, total_bytes, chunk_count, log_bytes)
     VALUES ($1, $2, $3, $4, $5, $6, MAX(0,
       COALESCE((SELECT log_bytes FROM doc_log_state WHERE doc_id = $1 AND epoch = $2), 0)
       - (SELECT COALESCE(SUM(total_bytes), 0) FROM doc_updates WHERE doc_id = $1 AND epoch = $2 AND seq > $3)))
     ON CONFLICT DO NOTHING RETURNING upto_seq`,
    [
      input.docId,
      input.epoch,
      input.uptoSeq,
      manifest.bytes0,
      manifest.totalBytes,
      manifest.chunkCount,
    ],
  );
  if (inserted.rows.length === 0) return;
  insertBinaryChunks(
    tx,
    'keyframe',
    { docId: input.docId, epoch: input.epoch, seq: input.uptoSeq },
    input.bytes,
  );
}

export class StoredPayloadIntegrityError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StoredPayloadIntegrityError';
  }
}

function validateManifest(total: number, count: number): void {
  if (
    !Number.isSafeInteger(total) ||
    total < 0 ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > Math.max(1, total)
  ) {
    throw new StoredPayloadIntegrityError('Invalid stored payload manifest');
  }
}

export interface BinaryParentRow {
  readonly bytes0: Uint8Array;
  readonly total_bytes: number;
  readonly chunk_count: number;
}

export function validateBinaryParent(parent: BinaryParentRow): void {
  validateManifest(parent.total_bytes, parent.chunk_count);
  if (parent.chunk_count !== Math.max(1, Math.ceil(parent.total_bytes / PAYLOAD_CHUNK_BYTES)))
    throw new StoredPayloadIntegrityError('Invalid binary chunk count');
}

export function assembleBinaryPayload(
  parent: BinaryParentRow,
  overflow: readonly Uint8Array[],
): Buffer {
  if (overflow.length !== parent.chunk_count - 1)
    throw new StoredPayloadIntegrityError(
      'Stored payload chunks are missing or do not match manifest',
    );
  const bytes = Buffer.alloc(parent.total_bytes);
  let offset = 0;
  [parent.bytes0, ...overflow].forEach((part, index) => {
    const expected = Math.min(
      PAYLOAD_CHUNK_BYTES,
      parent.total_bytes - index * PAYLOAD_CHUNK_BYTES,
    );
    if (part.byteLength !== expected)
      throw new StoredPayloadIntegrityError('Invalid binary chunk length');
    bytes.set(part, offset);
    offset += part.byteLength;
  });
  if (offset !== parent.total_bytes)
    throw new StoredPayloadIntegrityError('Stored payload chunks do not match manifest');
  return bytes;
}

export function readBinaryPayload(tx: BrainTransaction, kind: BinaryKind, key: PayloadKey): Buffer {
  const table = binaryTables[kind];
  const params = [key.docId, key.epoch, key.seq];
  const parent = tx.query<BinaryParentRow>(
    `SELECT bytes0,total_bytes,chunk_count FROM ${table.parent} WHERE doc_id=? AND epoch=? AND ${table.sequence}=?`,
    params,
  ).rows[0];
  if (!parent) throw new StoredPayloadIntegrityError('Stored payload parent is missing');
  validateBinaryParent(parent);
  const summary = tx.query<{ count: number; bytes: number }>(
    `SELECT count(*) AS count,coalesce(sum(length(bytes)),0) AS bytes FROM ${table.child} WHERE doc_id=? AND epoch=? AND ${table.sequence}=?`,
    params,
  ).rows[0];
  if (
    summary?.count !== parent.chunk_count - 1 ||
    summary.bytes + parent.bytes0.byteLength !== parent.total_bytes
  )
    throw new StoredPayloadIntegrityError(
      'Stored payload chunks are missing or do not match manifest',
    );
  const overflow: Uint8Array[] = [];
  for (let index = 1; index < parent.chunk_count; index++) {
    const row = tx.query<{ bytes: Uint8Array }>(
      `SELECT bytes FROM ${table.child} WHERE doc_id=? AND epoch=? AND ${table.sequence}=? AND chunk_index=?`,
      [...params, index],
    ).rows[0];
    if (!row) throw new StoredPayloadIntegrityError('Stored payload chunk is missing');
    overflow.push(row.bytes);
  }
  return assembleBinaryPayload(parent, overflow);
}

interface PayloadSegment {
  readonly docId: string;
  readonly epoch: string;
}

export function readBinaryPayloadRange(
  tx: BrainTransaction,
  kind: BinaryKind,
  segment: PayloadSegment,
  afterSeq: number,
  throughSeq: number,
): Buffer[] {
  const table = binaryTables[kind];
  const range = `doc_id=? AND epoch=? AND ${table.sequence}>? AND ${table.sequence}<=?`;
  const params = [segment.docId, segment.epoch, afterSeq, throughSeq];
  const parents = tx.query<BinaryParentRow & { seq: number }>(
    `SELECT ${table.sequence} AS seq,bytes0,total_bytes,chunk_count FROM ${table.parent} WHERE ${range} ORDER BY ${table.sequence}`,
    params,
  ).rows;
  const overflow = new Map<number, Uint8Array[]>();
  for (const row of tx.query<{ seq: number; chunk_index: number; bytes: Uint8Array }>(
    `SELECT ${table.sequence} AS seq,chunk_index,bytes FROM ${table.child} WHERE ${range} ORDER BY ${table.sequence},chunk_index`,
    params,
  ).rows) {
    const parts = overflow.get(row.seq) ?? [];
    if (row.chunk_index !== parts.length + 1)
      throw new StoredPayloadIntegrityError('Stored payload chunk is missing');
    parts.push(row.bytes);
    overflow.set(row.seq, parts);
  }
  const payloads = parents.map((parent) => {
    validateBinaryParent(parent);
    const parts = overflow.get(parent.seq) ?? [];
    overflow.delete(parent.seq);
    return assembleBinaryPayload(parent, parts);
  });
  if (overflow.size > 0)
    throw new StoredPayloadIntegrityError('Stored payload chunks do not match manifest');
  return payloads;
}

function leadingChars(text: string, count: number): string {
  let units = 0;
  for (let taken = 0; units < text.length && taken < count; taken++) {
    units += (text.codePointAt(units) ?? 0) > 0xffff ? 2 : 1;
  }
  return text.slice(0, units);
}

function trailingChars(text: string, count: number): string {
  let units = text.length;
  for (let taken = 0; units > 0 && taken < count; taken++) {
    const last = units - 1;
    const low = text.charCodeAt(last);
    const high = last > 0 ? text.charCodeAt(last - 1) : 0;
    units = low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff ? last - 1 : last;
  }
  return text.slice(units);
}

export function markdownOverlap(chunk: string, next: string | undefined): string {
  if (next === undefined) return '';
  return trailingChars(chunk, MARKDOWN_OVERLAP_CHARS) + leadingChars(next, MARKDOWN_OVERLAP_CHARS);
}

export function markdownChunks(text: string): {
  readonly totalBytes: number;
  readonly chunks: readonly string[];
  readonly overlaps: readonly string[];
} {
  const bytes = Buffer.from(text, 'utf8');
  const chunks: string[] = [];
  let start = 0;
  do {
    let end = Math.min(start + PAYLOAD_CHUNK_BYTES, bytes.length);
    while (end < bytes.length && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
    chunks.push(bytes.toString('utf8', start, end));
    start = end;
  } while (start < bytes.length);
  const overlaps = chunks.map((chunk, index) => markdownOverlap(chunk, chunks[index + 1]));
  return { totalBytes: bytes.length, chunks, overlaps };
}

interface StoredMarkdownChunk {
  readonly chunkId: number;
  readonly mdText: string;
  readonly overlap: string;
}

export class StoredMarkdownManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoredMarkdownManifestError';
  }
}

export interface StoredMarkdownHead {
  readonly epoch: string;
  readonly seq: number;
  readonly totalBytes: number;
  readonly chunks: readonly StoredMarkdownChunk[];
}

export function readMarkdownChunks(
  tx: BrainTransaction,
  docId: string,
): StoredMarkdownHead | undefined {
  const parent = tx.query<{ epoch: string; seq: number; total_bytes: number; chunk_count: number }>(
    'SELECT epoch,seq,total_bytes,chunk_count FROM doc_md_heads WHERE doc_id=?',
    [docId],
  ).rows[0];
  if (!parent) return undefined;
  if (
    !Number.isSafeInteger(parent.total_bytes) ||
    parent.total_bytes < 0 ||
    !Number.isSafeInteger(parent.chunk_count) ||
    parent.chunk_count < 1 ||
    parent.chunk_count > Math.max(1, parent.total_bytes)
  )
    throw new StoredMarkdownManifestError('Invalid stored markdown manifest');
  const summary = tx.query<{ count: number; bytes: number }>(
    'SELECT count(*) AS count,coalesce(sum(length(CAST(md_text AS BLOB))),0) AS bytes FROM doc_md_chunks WHERE doc_id=?',
    [docId],
  ).rows[0];
  if (summary?.count !== parent.chunk_count || summary.bytes !== parent.total_bytes)
    throw new StoredMarkdownManifestError(
      'Stored markdown chunks are missing or do not match manifest',
    );
  const chunks: StoredMarkdownChunk[] = [];
  let offset = 0;
  for (let index = 0; index < parent.chunk_count; index++) {
    const row = tx.query<{ chunk_id: number; md_text: string; overlap: string }>(
      'SELECT chunk_id,md_text,overlap FROM doc_md_chunks WHERE doc_id=? AND chunk_index=?',
      [docId, index],
    ).rows[0];
    if (!row) throw new StoredMarkdownManifestError('Stored markdown chunk is missing');
    const size = Buffer.byteLength(row.md_text, 'utf8');
    if (
      size > PAYLOAD_CHUNK_BYTES ||
      offset + size > parent.total_bytes ||
      (size === 0 && parent.chunk_count !== 1)
    )
      throw new StoredMarkdownManifestError('Invalid markdown chunk length');
    offset += size;
    chunks.push({ chunkId: row.chunk_id, mdText: row.md_text, overlap: row.overlap });
  }
  if (offset !== parent.total_bytes)
    throw new StoredMarkdownManifestError('Stored markdown chunks do not match manifest');
  return { epoch: parent.epoch, seq: parent.seq, totalBytes: parent.total_bytes, chunks };
}

export function readMarkdownHead(
  tx: BrainTransaction,
  docId: string,
): { readonly epoch: string; readonly seq: number; readonly mdText: string } | undefined {
  const stored = readMarkdownChunks(tx, docId);
  if (!stored) return undefined;
  return {
    epoch: stored.epoch,
    seq: stored.seq,
    mdText: stored.chunks.map((chunk) => chunk.mdText).join(''),
  };
}
