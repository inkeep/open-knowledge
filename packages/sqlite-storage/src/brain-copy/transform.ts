import { isResourceId, RESOURCE_ID_PREFIXES } from '@inkeep/openknowledge-core/resource-ids';
import { uploadObjectKey, uploadObjectKeyParts } from '@inkeep/openknowledge-core/uploads';
import {
  NotAV1UpdateError,
  rewriteDocumentLineage,
} from '@inkeep/openknowledge-server/comments-api';
import { type BrainImportEntry, DEFAULT_IMPORT_BATCH_BYTES } from '../brain-import/export.ts';
import {
  BRAIN_IMPORT_FORMAT_VERSION,
  type BrainImportBatch,
  type BrainImportManifest,
  type BrainImportRow,
  type BrainImportTable,
  type BrainImportValue,
  decodeImportValue,
  encodeImportValue,
  importValueBytes,
} from '../brain-import/format.ts';
import { ROOT_PARENT_SENTINEL } from '../db/schema.ts';
import { PAYLOAD_CHUNK_BYTES } from '../db/storage-limits.ts';
import { decodeArtifactVersionId, encodeArtifactVersionId } from '../history/version-id.ts';
import {
  type BrainCopyFileBatch,
  type BrainCopyFileEntry,
  type BrainCopyFileObject,
  type BrainCopyFilesReceipt,
  type BrainCopyFileTable,
  brainCopyFilesReceipt,
  fileObjectOf,
  sameFileContent,
} from './files.ts';
import {
  type BrainCopyIdKind,
  BrainCopyRefusedError,
  copiedIdFor,
  requireCopyDestination,
} from './ids.ts';
import type { BrainCopyCatalog, BrainCopyLogRef, BrainCopySetting } from './source.ts';

export interface ThreadMarkRewriteResult {
  readonly updates: readonly Uint8Array[];
  readonly rewrittenUpdates: number;
  readonly rewrittenMarks: number;
  readonly unknownThreadIds: readonly string[];
  readonly unrecognisedMarkKeys: readonly string[];
}

export type ThreadMarkRewriter = (
  updates: readonly Uint8Array[],
  threadIds: ReadonlyMap<string, string>,
  carriedThreadIds: ReadonlySet<string>,
) => ThreadMarkRewriteResult;

export interface ThreadMarkTools {
  readonly rewrite: ThreadMarkRewriter;
  readonly threadIdsIn: (updates: readonly Uint8Array[]) => readonly string[];
}

export interface BrainCopySourceLog {
  readonly ref: BrainCopyLogRef;
  readonly rows: readonly BrainImportRow[];
}

export type BrainCopyObjectPlan = BrainCopyFileObject & { readonly sourceKey: string };

export interface BrainCopyPlan {
  readonly sourceBrainId: string;
  readonly destinationBrainId: string;
  readonly sourceDigest: string;
  readonly manifest: BrainImportManifest;
  readonly batches: readonly BrainImportBatch[];
  readonly files: readonly BrainCopyFileEntry[];
  readonly fileBatches: readonly BrainCopyFileBatch[];
  readonly filesReceipt: BrainCopyFilesReceipt;
  readonly objects: readonly BrainCopyObjectPlan[];
  readonly settings: readonly BrainCopySetting[];
  readonly ids: ReadonlyMap<string, string>;
  readonly threadIds: ReadonlyMap<string, string>;
  readonly deletedThreadIds: ReadonlySet<string>;
  readonly deletedThreadMarks: { readonly threads: number; readonly documents: number };
  readonly changedIds: number;
  readonly rewrittenUpdates: number;
  readonly rewrittenMarks: number;
}

const MAX_ROWS_PER_BATCH = 2000;

type BrainCopyTable = BrainImportTable | BrainCopyFileTable;

const ID_COLUMNS: Partial<Record<BrainCopyTable, Readonly<Record<string, BrainCopyIdKind>>>> = {
  assets: { asset_id: 'asset', parent_folder_id: 'folder', demoted_from_doc_id: 'document' },
  asset_versions: { asset_id: 'asset', version_id: 'assetVersion' },
  folders: { folder_id: 'folder', parent_folder_id: 'folder' },
  docs: { doc_id: 'document', parent_folder_id: 'folder' },
  symlinks: { symlink_id: 'symlink', parent_folder_id: 'folder' },
  catalog_events: {
    event_id: 'catalogEvent',
    doc_id: 'document',
    folder_id: 'folder',
    symlink_id: 'symlink',
    asset_id: 'asset',
  },
  doc_updates: { doc_id: 'document' },
  doc_update_chunks: { doc_id: 'document' },
  comment_threads: { thread_id: 'commentThread', doc_id: 'document' },
  comment_messages: { message_id: 'commentMessage', thread_id: 'commentThread' },
  skill_baselines: { capture_id: 'historyCapture' },
  skill_baseline_chunks: { capture_id: 'historyCapture' },
};

const UNSCANNED_COLUMNS: ReadonlySet<string> = new Set([
  'body',
  'target',
  'summary',
  'label',
  'name',
  'name_fold',
  'from_name',
  'to_name',
  'path',
  'display_name',
  'display_email',
  'bytes0',
  'bytes',
]);

export class IdMapper {
  readonly ids = new Map<string, string>();
  readonly sources = new Set<string>();
  readonly destinationBrainId: string;

  constructor(destinationBrainId: string) {
    this.destinationBrainId = destinationBrainId;
  }

  map(kind: BrainCopyIdKind, table: string, column: string, value: unknown): string {
    if (typeof value !== 'string' || value.length === 0)
      throw new BrainCopyRefusedError(
        'unmappable-id',
        `${table}.${column} holds ${JSON.stringify(value)}, not an id`,
        { table, column },
      );
    let copied: string;
    try {
      copied = copiedIdFor(kind, value);
    } catch (cause) {
      if (!(cause instanceof BrainCopyRefusedError)) throw cause;
      throw new BrainCopyRefusedError(
        cause.code,
        `${table}.${column} holds ${JSON.stringify(value)}, which is neither a UUID nor a ${RESOURCE_ID_PREFIXES[kind]} id`,
        { ...cause.details, table, column },
      );
    }
    this.ids.set(`${kind}:${value}`, copied);
    if (copied !== value) this.sources.add(value);
    return copied;
  }

  mapNullable(kind: BrainCopyIdKind, table: string, column: string, value: unknown): string | null {
    return value === null || value === undefined ? null : this.map(kind, table, column, value);
  }
}

function copiedStoredKey(
  mapper: IdMapper,
  table: string,
  storedKey: BrainImportValue | undefined,
): BrainImportValue {
  if (typeof storedKey !== 'string') return storedKey ?? null;
  const upload = uploadObjectKeyParts(storedKey);
  if (upload === undefined) return storedKey;
  return uploadObjectKey(mapper.map('upload', table, 'stored_key', upload.uploadId), upload.ext);
}

export function rekeyRow(
  mapper: IdMapper,
  table: BrainCopyTable,
  source: BrainImportRow,
): BrainImportRow {
  const row: BrainImportRow = { ...source };
  if ('brain_id' in row) row.brain_id = mapper.destinationBrainId;
  for (const [column, kind] of Object.entries(ID_COLUMNS[table] ?? {}))
    if (column in row) row[column] = mapper.mapNullable(kind, table, column, row[column]);
  if (table === 'directory_revisions' && row.parent_folder_key !== ROOT_PARENT_SENTINEL)
    row.parent_folder_key = mapper.map('folder', table, 'parent_folder_key', row.parent_folder_key);
  if ((table === 'assets' || table === 'asset_versions') && 'stored_key' in row)
    row.stored_key = copiedStoredKey(mapper, table, row.stored_key);
  return row;
}

function bytesOfValue(value: BrainImportValue | undefined, where: string): Uint8Array {
  const decoded = decodeImportValue(value ?? null);
  if (!(decoded instanceof Uint8Array))
    throw new BrainCopyRefusedError('archive-unreadable', `${where} is not binary`);
  return decoded;
}

export function chunkedUpdate(
  row: BrainImportRow,
  payload: Uint8Array,
): { readonly update: BrainImportRow; readonly chunks: BrainImportRow[] } {
  const chunkCount = Math.max(1, Math.ceil(payload.byteLength / PAYLOAD_CHUNK_BYTES));
  const chunks: BrainImportRow[] = [];
  for (let index = 1; index < chunkCount; index++)
    chunks.push({
      doc_id: row.doc_id ?? null,
      epoch: row.epoch ?? null,
      seq: row.seq ?? null,
      chunk_index: index,
      bytes: encodeImportValue(
        payload.subarray(index * PAYLOAD_CHUNK_BYTES, (index + 1) * PAYLOAD_CHUNK_BYTES),
      ),
    });
  return {
    update: {
      ...row,
      bytes0: encodeImportValue(payload.subarray(0, PAYLOAD_CHUNK_BYTES)),
      total_bytes: payload.byteLength,
      chunk_count: chunkCount,
    },
    chunks,
  };
}

function requireContiguous(log: BrainCopySourceLog): void {
  log.rows.forEach((row, index) => {
    if (row.seq !== index + 1)
      throw new BrainCopyRefusedError(
        'archive-gap',
        `The history of document ${log.ref.docId} does not run from seq 1 without gaps: position ${index + 1} holds seq ${String(row.seq)}`,
        { docId: log.ref.docId },
      );
  });
  if (log.rows.length !== log.ref.headSeq)
    throw new BrainCopyRefusedError(
      'archive-gap',
      `The history of document ${log.ref.docId} ends at seq ${log.rows.length}, not its head ${log.ref.headSeq}`,
      { docId: log.ref.docId },
    );
}

export function rekeySkillRecord(row: BrainImportRow, mapper: IdMapper): BrainImportRow {
  const json = row.entry_json;
  if (typeof json !== 'string') return row;
  const parsed: unknown = JSON.parse(json);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return row;
  const record = parsed as Record<string, unknown>;
  const ref = record.baselineRef;
  const captureId = typeof ref === 'string' ? decodeArtifactVersionId(ref) : null;
  if (captureId === null || !isResourceId('historyCapture', captureId)) return row;
  const copied = mapper.map('historyCapture', 'skill_imports', 'entry_json', captureId);
  if (copied === captureId) return row;
  return {
    ...row,
    entry_json: JSON.stringify({ ...record, baselineRef: encodeArtifactVersionId(copied) }),
  };
}

function namedSourceId(
  value: string,
  sources: ReadonlySet<string>,
  lengths: readonly number[],
): string | undefined {
  for (const length of lengths)
    for (let at = 0; at + length <= value.length; at++) {
      const candidate = value.slice(at, at + length);
      if (sources.has(candidate)) return candidate;
    }
  return undefined;
}

export function scanForSourceIds(
  entries: readonly { readonly table: string; readonly row: BrainImportRow }[],
  sources: ReadonlySet<string>,
): void {
  const lengths = [...new Set([...sources].map((id) => id.length))];
  for (const { table, row } of entries)
    for (const [column, value] of Object.entries(row)) {
      if (UNSCANNED_COLUMNS.has(column) || typeof value !== 'string') continue;
      const id = namedSourceId(value, sources, lengths);
      if (id !== undefined)
        throw new BrainCopyRefusedError(
          'unmapped-id-reference',
          `${table}.${column} still names the source id ${id} after re-keying`,
          { table, column, id },
        );
    }
}

function withLiveChildCounts(
  entries: BrainImportEntry[],
  files: readonly BrainCopyFileEntry[],
): void {
  const children = new Map<string, number>();
  const add = (parent: unknown) => {
    const key = typeof parent === 'string' ? parent : ROOT_PARENT_SENTINEL;
    children.set(key, (children.get(key) ?? 0) + 1);
  };
  for (const { table, row } of entries)
    if (table === 'folders' || table === 'docs' || table === 'symlinks') add(row.parent_folder_id);
  for (const { table, row } of files) if (table === 'assets') add(row.parent_folder_id);
  entries.forEach((entry, index) => {
    if (entry.table !== 'directory_revisions') return;
    entries[index] = {
      table: entry.table,
      row: {
        ...entry.row,
        child_count: children.get(String(entry.row.parent_folder_key)) ?? 0,
      },
    };
  });
}

function rowBytes(row: BrainImportRow): number {
  let bytes = 0;
  for (const value of Object.values(row)) bytes += importValueBytes(value);
  return bytes;
}

function grouped<Table extends string>(
  entries: readonly { readonly table: Table; readonly row: BrainImportRow }[],
): { table: Table; rows: BrainImportRow[] }[] {
  const groups: { table: Table; rows: BrainImportRow[] }[] = [];
  let table: Table | undefined;
  let rows: BrainImportRow[] = [];
  let bytes = 0;
  const flush = () => {
    if (table === undefined || rows.length === 0) return;
    groups.push({ table, rows });
    table = undefined;
    rows = [];
    bytes = 0;
  };
  for (const entry of entries) {
    const size = rowBytes(entry.row);
    if (
      table !== undefined &&
      (table !== entry.table ||
        bytes + size > DEFAULT_IMPORT_BATCH_BYTES ||
        rows.length >= MAX_ROWS_PER_BATCH)
    )
      flush();
    table = entry.table;
    rows.push(entry.row);
    bytes += size;
  }
  flush();
  return groups;
}

export function batchesOf(entries: readonly BrainImportEntry[]): BrainImportBatch[] {
  return grouped(entries).map(({ table, rows }) => ({
    formatVersion: BRAIN_IMPORT_FORMAT_VERSION,
    table,
    rows,
  }));
}

function filePaths(
  head: readonly BrainImportEntry[],
  files: readonly BrainCopyFileEntry[],
): (row: BrainImportRow) => string {
  const folders = new Map<unknown, { name: unknown; parent: unknown }>();
  for (const { table, row } of head)
    if (table === 'folders')
      folders.set(row.folder_id, { name: row.name, parent: row.parent_folder_id });
  const parents = new Map<unknown, unknown>();
  for (const { table, row } of files)
    if (table === 'assets') parents.set(row.asset_id, row.parent_folder_id);
  return (row) => {
    const names = [String(row.name)];
    for (
      let folder = folders.get(parents.get(row.asset_id));
      folder !== undefined && names.length <= folders.size;
      folder = folders.get(folder.parent)
    )
      names.unshift(String(folder.name));
    return names.join('/');
  };
}

function objectsOf(
  sources: readonly BrainCopyFileEntry[],
  copies: readonly BrainCopyFileEntry[],
  pathOf: (row: BrainImportRow) => string,
): BrainCopyObjectPlan[] {
  const objects = new Map<string, BrainCopyObjectPlan>();
  sources.forEach((source, index) => {
    const copy = copies[index];
    const from = fileObjectOf(source.table, source.row, pathOf);
    const to = copy === undefined ? null : fileObjectOf(copy.table, copy.row);
    if (from === null || to === null) return;
    const known = objects.get(to.leaf);
    if (known === undefined) {
      objects.set(to.leaf, { ...to, file: from.file, sourceKey: from.leaf });
      return;
    }
    if (!sameFileContent(known, to) || known.sourceKey !== from.leaf)
      throw new BrainCopyRefusedError(
        'asset-unreadable',
        `${known.file} and ${from.file} are stored under ${from.leaf} but record different contents, so the copy cannot tell which bytes belong there`,
        { leaf: from.leaf },
      );
  });
  return [...objects.values()];
}

function copiedThreadIdOf(threadId: string, docId: string): string {
  try {
    return copiedIdFor('commentThread', threadId);
  } catch (cause) {
    if (!(cause instanceof BrainCopyRefusedError)) throw cause;
    throw new BrainCopyRefusedError(
      'unknown-thread-mark',
      `Document ${docId} holds a comment mark naming ${JSON.stringify(threadId)}, which is not a comment thread id this copy can re-key`,
      { docId },
    );
  }
}

function decodedMarks<T>(
  log: BrainCopySourceLog,
  payloads: readonly Uint8Array[],
  read: (updates: readonly Uint8Array[]) => T,
): T {
  try {
    return read(payloads);
  } catch (cause) {
    if (!(cause instanceof NotAV1UpdateError)) throw cause;
    const index = payloads.findIndex((payload) => {
      try {
        read([payload]);
        return false;
      } catch (single) {
        if (single instanceof NotAV1UpdateError) return true;
        throw single;
      }
    });
    const seq = String(log.rows[index]?.seq ?? 'unknown');
    throw new BrainCopyRefusedError(
      'undecodable-update',
      `Update ${seq} of document ${log.ref.docId} is not a Yjs V1 update, so the copy cannot read its comment marks (${cause.message})`,
      { docId: log.ref.docId, seq },
    );
  }
}

export function planBrainCopy(
  catalog: BrainCopyCatalog,
  logs: readonly BrainCopySourceLog[],
  marks: ThreadMarkTools,
  destinationBrainId: string,
): BrainCopyPlan {
  requireCopyDestination(catalog.sourceBrainId, destinationBrainId);
  const mapper = new IdMapper(destinationBrainId);
  mapper.ids.set(`brain:${catalog.sourceBrainId}`, destinationBrainId);
  mapper.sources.add(catalog.sourceBrainId);
  const threadIds = new Map<string, string>();
  const carriedThreadIds = new Set<string>();
  const heldThreads = new Set<string>();
  const keyThread = (threadId: string, copied: string) => {
    if (copied === threadId) carriedThreadIds.add(threadId);
    else threadIds.set(threadId, copied);
  };
  for (const { table, row } of catalog.trailing)
    if (table === 'comment_threads' && typeof row.thread_id === 'string') {
      heldThreads.add(row.thread_id);
      keyThread(row.thread_id, copiedIdFor('commentThread', row.thread_id));
    }
  const deletedThreadIds = new Set<string>();
  let documentsWithDeletedThreadMarks = 0;
  const entries: BrainImportEntry[] = catalog.head.map(({ table, row }) => ({
    table,
    row: rekeyRow(mapper, table, row),
  }));
  const expected = new Map(catalog.logs.map((ref) => [`${ref.docId}\u0000${ref.epoch}`, ref]));
  let rewrittenUpdates = 0;
  let rewrittenMarks = 0;
  for (const log of logs) {
    if (!expected.delete(`${log.ref.docId}\u0000${log.ref.epoch}`))
      throw new BrainCopyRefusedError(
        'source-changed',
        `The history of document ${log.ref.docId} was read but is not in the catalog`,
      );
    requireContiguous(log);
    const payloads = log.rows.map((row) =>
      bytesOfValue(row.bytes0, `seq ${String(row.seq)} of ${log.ref.docId}`),
    );
    let marksDeletedThread = false;
    for (const threadId of decodedMarks(log, payloads, marks.threadIdsIn)) {
      if (heldThreads.has(threadId)) continue;
      marksDeletedThread = true;
      const copied = copiedThreadIdOf(threadId, log.ref.docId);
      deletedThreadIds.add(copied);
      keyThread(threadId, copied);
    }
    if (marksDeletedThread) documentsWithDeletedThreadMarks += 1;
    const rewritten = decodedMarks(log, payloads, (updates) =>
      marks.rewrite(updates, threadIds, carriedThreadIds),
    );
    if (rewritten.unknownThreadIds.length > 0 || rewritten.unrecognisedMarkKeys.length > 0)
      throw new BrainCopyRefusedError(
        'unknown-thread-mark',
        `Document ${log.ref.docId} holds comment marks this copy cannot re-key: ${[...rewritten.unknownThreadIds, ...rewritten.unrecognisedMarkKeys].join(', ')}`,
        { docId: log.ref.docId },
      );
    rewrittenUpdates += rewritten.rewrittenUpdates;
    rewrittenMarks += rewritten.rewrittenMarks;
    const relineaged = rewriteDocumentLineage(rewritten.updates, {
      docId: mapper.ids.get(`document:${log.ref.docId}`) ?? log.ref.docId,
      epoch: log.ref.epoch,
    });
    log.rows.forEach((source, index) => {
      const payload = relineaged[index];
      if (payload === undefined)
        throw new BrainCopyRefusedError('archive-unreadable', 'The mark rewrite lost an update');
      const row = rekeyRow(mapper, 'doc_updates', source);
      const { update, chunks } = chunkedUpdate(row, payload);
      entries.push({ table: 'doc_updates', row: update });
      for (const chunk of chunks) entries.push({ table: 'doc_update_chunks', row: chunk });
    });
  }
  const missing = [...expected.values()][0];
  if (missing !== undefined)
    throw new BrainCopyRefusedError(
      'source-changed',
      `The history of document ${missing.docId} is in the catalog but was not read`,
    );
  for (const { table, row } of catalog.trailing)
    if (table === 'skill_baselines')
      mapper.map('historyCapture', table, 'capture_id', row.capture_id);
  for (const { table, row } of catalog.trailing) {
    const rekeyed = rekeyRow(mapper, table, row);
    entries.push({
      table,
      row: table === 'skill_imports' ? rekeySkillRecord(rekeyed, mapper) : rekeyed,
    });
  }
  const files = catalog.files.map(
    ({ table, row }): BrainCopyFileEntry => ({ table, row: rekeyRow(mapper, table, row) }),
  );
  const objects = objectsOf(catalog.files, files, filePaths(catalog.head, catalog.files));
  withLiveChildCounts(entries, files);
  scanForSourceIds([...entries, ...files], mapper.sources);
  const batches = batchesOf(entries);
  const counts: Partial<Record<BrainImportTable, number>> = {};
  for (const entry of entries) counts[entry.table] = (counts[entry.table] ?? 0) + 1;
  return {
    sourceBrainId: catalog.sourceBrainId,
    destinationBrainId,
    sourceDigest: catalog.digest,
    manifest: {
      formatVersion: BRAIN_IMPORT_FORMAT_VERSION,
      migrationTag: catalog.migrationTag,
      migrationCount: catalog.migrationCount,
      ownerLocalIds: [],
      counts,
      batches: batches.length,
    },
    batches,
    files,
    fileBatches: grouped(files),
    filesReceipt: brainCopyFilesReceipt(files),
    objects,
    settings: catalog.settings,
    ids: mapper.ids,
    threadIds,
    deletedThreadIds,
    deletedThreadMarks: {
      threads: deletedThreadIds.size,
      documents: documentsWithDeletedThreadMarks,
    },
    changedIds: new Set([...mapper.sources, ...threadIds.keys()]).size - 1,
    rewrittenUpdates,
    rewrittenMarks,
  };
}
