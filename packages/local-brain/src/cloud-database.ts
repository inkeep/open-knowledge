import {
  carryLocalPrincipalId,
  documentSourceBytes,
  isReservedConfigSegment,
  SkillLockEntrySchema,
} from '@inkeep/openknowledge-core';
import { ARCHIVE_MAX_TEXT_BYTES } from '@inkeep/openknowledge-core/cloud-constants';
import type { CloudConvertInclude } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  IMPORT_COMMENT_TARGET_MAX_BYTES,
  IMPORT_RECORD_SCHEMAS,
} from '@inkeep/openknowledge-core/public-api/import-records';
import { sourceWithoutCredentials } from '@inkeep/openknowledge-core/skills-catalog/source-fields';
import { seedEmptyFragment, stageFileContentInto } from '@inkeep/openknowledge-server';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { stageTextOnlyContentInto } from '@inkeep/openknowledge-server/text-only-write';
import {
  BRAIN_IMPORT_FORMAT_VERSION,
  type BrainImportBatch,
  type BrainImportCounts,
  type BrainImportPayload,
  type BrainImportRow,
  type BrainImportTable,
  buildBrainImportManifest,
  currentMigrationTag,
  DEFAULT_IMPORT_BATCH_BYTES,
  documentIdsByName,
  encodeImportValue,
  type ImportedDocumentDisposition,
  type ImportedDocumentSize,
  importedDocumentDisposition,
  readSourceMigrationTag,
} from '@inkeep/openknowledge-sqlite-storage/brain-import';
import { importValueBytes } from '@inkeep/openknowledge-sqlite-storage/brain-import/format';
import type { BrainDb } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { resolveCurrentNativeBinding } from '@inkeep/openknowledge-sqlite-storage/db/native-binding';
import { type NodeBrainDb, openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { ROOT_PARENT_SENTINEL } from '@inkeep/openknowledge-sqlite-storage/db/schema';
import { PAYLOAD_CHUNK_BYTES } from '@inkeep/openknowledge-sqlite-storage/db/storage-limits';
import { readStoredBrainNames } from '@inkeep/openknowledge-sqlite-storage/db/stored-brain-names';
import {
  WRITER_ATTRIBUTION_SQL_COLUMNS,
  type WriterAttributionRow,
} from '@inkeep/openknowledge-sqlite-storage/db/writer-attribution';
import { binaryManifest } from '@inkeep/openknowledge-sqlite-storage/persistence/payloads';
import { replayDocStateInTransaction } from '@inkeep/openknowledge-sqlite-storage/persistence/replay';
import * as Y from 'yjs';
import type { WaitingRow } from './cloud-waiting.ts';
import { lexicalDocClass } from './document-class.ts';

export interface NativeBindingChoice {
  readonly nativeBinding?: string;
  readonly nativeBindingRoot?: string;
}

function resolveNativeBindingChoice(choice: NativeBindingChoice): string | undefined {
  if (choice.nativeBinding && choice.nativeBindingRoot)
    throw new Error('Choose one native binding source');
  return choice.nativeBindingRoot
    ? resolveCurrentNativeBinding(choice.nativeBindingRoot)
    : choice.nativeBinding;
}

export async function openBrainDatabaseForReading(
  path: string,
  choice: NativeBindingChoice,
): Promise<NodeBrainDb> {
  const nativeBinding = resolveNativeBindingChoice(choice);
  const db = openNodeSqliteDb(path, { fileMustExist: true, nativeBinding });
  try {
    await db.query('PRAGMA query_only = ON');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const LIVE_DOCS = 'SELECT doc_id FROM docs WHERE deleted_at IS NULL';

interface BrainDatabaseStats {
  readonly documents: number;
  readonly historyEntries: number;
  readonly commentThreads: number;
  readonly privateThreadsFromOthers: number;
}

function isOwnerPrincipal(id: string, ownerLocalIds: ReadonlySet<string>): boolean {
  if (ownerLocalIds.has(id)) return true;
  const carried = carryLocalPrincipalId(id);
  return carried !== null && ownerLocalIds.has(carried);
}

async function perDocumentCounts(db: BrainDb, table: string): Promise<Map<string, number>> {
  return new Map(
    (
      await db.query<{ doc_id: string; count: number }>(
        `SELECT doc_id, COUNT(*) AS count FROM ${table} WHERE doc_id IN (${LIVE_DOCS}) GROUP BY doc_id`,
      )
    ).rows.map((row) => [row.doc_id, Number(row.count)]),
  );
}

async function hasColumn(db: BrainDb, table: string, column: string): Promise<boolean> {
  const columns = await db.query<{ name: string }>(`PRAGMA table_info(${table})`);
  return columns.rows.some(({ name }) => name === column);
}

async function liveThreadFilter(db: BrainDb): Promise<string> {
  return (await hasColumn(db, 'comment_threads', 'deleted_at')) ? ' AND deleted_at IS NULL' : '';
}

const importedTarget = IMPORT_RECORD_SCHEMAS.comment_thread.shape.target;
const importedBody = IMPORT_RECORD_SCHEMAS.comment_message.shape.body;
const IMPORTED_BODY_MAX_LENGTH = importedBody.maxLength ?? Number.POSITIVE_INFINITY;

export async function commentThreadsOverImportLimits(db: BrainDb): Promise<Map<string, string>> {
  const liveThreads = (await hasColumn(db, 'comment_threads', 'deleted_at'))
    ? 't.deleted_at IS NULL'
    : '1';
  const liveMessages = (await hasColumn(db, 'comment_messages', 'deleted_at'))
    ? 'm.deleted_at IS NULL'
    : '1';
  const { rows } = await db.query<{
    thread_id: string;
    doc_id: string;
    target: string | null;
    body: string | null;
  }>(
    `SELECT t.thread_id, t.doc_id, t.target, NULL AS body FROM comment_threads t
       WHERE ${liveThreads} AND length(CAST(t.target AS BLOB)) > ?
     UNION ALL
     SELECT t.thread_id, t.doc_id, NULL AS target, m.body FROM comment_messages m
       JOIN comment_threads t ON t.thread_id = m.thread_id
       WHERE ${liveThreads} AND ${liveMessages} AND length(CAST(m.body AS BLOB)) > ?`,
    [IMPORT_COMMENT_TARGET_MAX_BYTES, IMPORTED_BODY_MAX_LENGTH],
  );
  const refused = new Map<string, string>();
  for (const { thread_id, doc_id, target, body } of rows) {
    const fits =
      target !== null
        ? importedTarget.safeParse(target).success
        : importedBody.safeParse(body).success;
    if (!fits) refused.set(thread_id, doc_id);
  }
  return refused;
}

function sumFor(counts: ReadonlyMap<string, number>, docIds: ReadonlySet<string>): number {
  let total = 0;
  for (const [docId, value] of counts) if (docIds.has(docId)) total += value;
  return total;
}

async function readBrainDatabaseStats(
  db: BrainDb,
  ownerLocalIds: ReadonlySet<string>,
  measured: readonly MeasuredDocument[],
  refusedThreads: ReadonlySet<string>,
): Promise<BrainDatabaseStats> {
  const pages = new Set<string>();
  const withHistory = new Set<string>();
  for (const { document, disposition, keepHistory } of measured) {
    if (disposition !== 'attachment') pages.add(document.docId);
    if (keepHistory) withHistory.add(document.docId);
  }
  const threads = (
    await db.query<{ thread_id: string; doc_id: string; visibility: string; created_by: string }>(
      `SELECT thread_id, doc_id, visibility, created_by FROM comment_threads WHERE doc_id IN (${LIVE_DOCS})${await liveThreadFilter(db)}`,
    )
  ).rows.filter((row) => pages.has(row.doc_id) && !refusedThreads.has(row.thread_id));
  return {
    documents: pages.size,
    historyEntries: sumFor(await perDocumentCounts(db, 'doc_updates'), withHistory),
    commentThreads: threads.length,
    privateThreadsFromOthers: threads.filter(
      (row) => row.visibility === 'private' && !isOwnerPrincipal(row.created_by, ownerLocalIds),
    ).length,
  };
}

export interface LiveDocument {
  readonly docId: string;
  readonly path: string;
  readonly parentFolderId: string | null;
  readonly epoch: string;
  readonly projectId: string;
  readonly updatedAt: number;
}

export interface LiveFolder {
  readonly folderId: string;
  readonly parentFolderId: string | null;
  readonly path: string;
}

export async function liveAssetParents(db: BrainDb): Promise<(string | null)[]> {
  return (
    await db.query<{ parent_folder_id: string | null }>(
      'SELECT parent_folder_id FROM assets WHERE deleted_at IS NULL',
    )
  ).rows.map((row) => row.parent_folder_id);
}

export async function liveFolders(db: BrainDb): Promise<LiveFolder[]> {
  const rows = (
    await db.query<{ folder_id: string; parent_folder_id: string | null; name: string }>(
      'SELECT folder_id, parent_folder_id, name FROM folders WHERE deleted_at IS NULL',
    )
  ).rows;
  const byId = new Map(rows.map((row) => [row.folder_id, row]));
  const paths = new Map<string, string>();
  const pathOf = (id: string, depth = 0): string => {
    const cached = paths.get(id);
    if (cached !== undefined) return cached;
    const row = byId.get(id);
    if (!row || depth > 256) return '';
    const parent = row.parent_folder_id === null ? '' : pathOf(row.parent_folder_id, depth + 1);
    const path = parent ? `${parent}/${row.name}` : row.name;
    paths.set(id, path);
    return path;
  };
  return rows.map((row) => ({
    folderId: row.folder_id,
    parentFolderId: row.parent_folder_id,
    path: pathOf(row.folder_id),
  }));
}

export async function liveDocuments(db: BrainDb): Promise<LiveDocument[]> {
  const paths = new Map<string, string>();
  for (const [path, docId] of await documentIdsByName(db)) paths.set(docId, path);
  const { brainId } = await readStoredBrainNames(db);
  const rows = (
    await db.query<{
      doc_id: string;
      parent_folder_id: string | null;
      current_epoch: string;
      brain_id: string;
      updated_at: number;
    }>(
      `SELECT doc_id, parent_folder_id, current_epoch, ${brainId} AS brain_id, updated_at FROM docs WHERE deleted_at IS NULL ORDER BY doc_id`,
    )
  ).rows;
  return rows.flatMap((row) => {
    const path = paths.get(row.doc_id);
    if (path === undefined) return [];
    return [
      {
        docId: row.doc_id,
        path,
        parentFolderId: row.parent_folder_id,
        epoch: row.current_epoch,
        projectId: row.brain_id,
        updatedAt: Number(row.updated_at),
      },
    ];
  });
}

export interface CloudExclusions {
  readonly docIds: ReadonlySet<string>;
  readonly folderIds: ReadonlySet<string>;
  readonly childDecrements: ReadonlyMap<string, number>;
  readonly documentPaths: readonly string[];
}

export interface CloudFolderFiles {
  readonly kept: readonly string[];
  readonly local: readonly string[];
}

function ancestorFolders(paths: readonly string[]): Set<string> {
  const folders = new Set<string>();
  for (const path of paths) {
    const segments = path.split('/');
    for (let depth = 1; depth < segments.length; depth++)
      folders.add(segments.slice(0, depth).join('/'));
  }
  return folders;
}

export function cloudExclusions(
  documents: readonly LiveDocument[],
  folders: readonly LiveFolder[],
  admitsDocument: (path: string) => boolean,
  files: CloudFolderFiles = { kept: [], local: [] },
  assetParents: readonly (string | null)[] = [],
): CloudExclusions {
  const docIds = new Set<string>();
  const keptPaths: string[] = [];
  const documentPaths: string[] = [];
  const filePaths = new Set([...files.kept, ...files.local]);
  for (const doc of documents) {
    if (filePaths.has(doc.path)) docIds.add(doc.docId);
    else if (admitsDocument(doc.path)) keptPaths.push(doc.path);
    else {
      docIds.add(doc.docId);
      documentPaths.push(doc.path);
    }
  }
  const holdsKept = ancestorFolders([...keptPaths, ...files.kept]);
  const holdsLocal = ancestorFolders([...documentPaths, ...files.local]);
  const folderIds = new Set<string>();
  for (const folder of folders) {
    if (holdsKept.has(folder.path)) continue;
    if (folder.path.split('/').some(isReservedConfigSegment) || holdsLocal.has(folder.path))
      folderIds.add(folder.folderId);
  }
  const childDecrements = new Map<string, number>();
  const decrement = (parent: string | null): void => {
    if (parent !== null && folderIds.has(parent)) return;
    const key = parent ?? ROOT_PARENT_SENTINEL;
    childDecrements.set(key, (childDecrements.get(key) ?? 0) + 1);
  };
  for (const doc of documents) if (docIds.has(doc.docId)) decrement(doc.parentFolderId);
  for (const parent of assetParents) decrement(parent);
  return { docIds, folderIds, childDecrements, documentPaths: documentPaths.sort() };
}

export const NO_CLOUD_EXCLUSIONS: CloudExclusions = {
  docIds: new Set(),
  folderIds: new Set(),
  childDecrements: new Map(),
  documentPaths: [],
};

function excludeDocuments(
  exclusions: CloudExclusions,
  documents: readonly LiveDocument[],
): CloudExclusions {
  const docIds = new Set(exclusions.docIds);
  const childDecrements = new Map(exclusions.childDecrements);
  for (const doc of documents) {
    if (docIds.has(doc.docId)) continue;
    docIds.add(doc.docId);
    if (doc.parentFolderId !== null && exclusions.folderIds.has(doc.parentFolderId)) continue;
    const key = doc.parentFolderId ?? ROOT_PARENT_SENTINEL;
    childDecrements.set(key, (childDecrements.get(key) ?? 0) + 1);
  }
  return { ...exclusions, docIds, childDecrements };
}

export function keptDocuments(
  documents: readonly LiveDocument[],
  exclusions: CloudExclusions,
): LiveDocument[] {
  return documents.filter((doc) => !exclusions.docIds.has(doc.docId));
}

export interface PageText {
  readonly document: LiveDocument;
  readonly source: string;
}

interface MeasuredDocument extends ImportedDocumentSize, PageText {
  readonly disposition: ImportedDocumentDisposition;
  readonly keepHistory: boolean;
}

async function measureDocument(db: BrainDb, document: LiveDocument) {
  const ydoc = new Y.Doc();
  try {
    const oversizedMetadata = await db.transaction(
      (tx) => {
        replayDocStateInTransaction(tx, ydoc, parseDocId(document.docId), document.epoch);
        const candidates = tx.query<{ session: string; summary: string | null }>(
          `SELECT session, summary FROM doc_updates
             WHERE doc_id = ? AND (length(CAST(session AS BLOB)) > ?
                OR length(CAST(summary AS BLOB)) > ? OR instr(summary, '@') > 0)`,
          [document.docId, ARCHIVE_MAX_TEXT_BYTES, ARCHIVE_MAX_TEXT_BYTES],
        );
        return candidates.rows.some(
          ({ session, summary }) =>
            documentSourceBytes(session) > ARCHIVE_MAX_TEXT_BYTES ||
            (summary !== null &&
              documentSourceBytes(exportedSummary(summary)) > ARCHIVE_MAX_TEXT_BYTES),
        );
      },
      { mode: 'deferred' },
    );
    const source = ydoc.getText('source').toString();
    const update = Y.encodeStateAsUpdate(ydoc);
    const size = { sourceBytes: documentSourceBytes(source), stateBytes: update.byteLength };
    const disposition = importedDocumentDisposition(size);
    const keepHistory = disposition === 'page' && !oversizedMetadata;
    return { measured: { document, source, ...size, disposition, keepHistory }, update };
  } finally {
    ydoc.destroy();
  }
}

export interface DocumentPreflight {
  readonly stats: BrainDatabaseStats;
  readonly pages: readonly PageText[];
  readonly readOnlyPages: readonly string[];
  readonly tooLargePages: readonly string[];
  readonly pagesWithOversizedHistory: readonly string[];
  readonly pagesWithOversizedComments: readonly string[];
}

export async function preflightDocuments(
  db: BrainDb,
  documents: readonly LiveDocument[],
  ownerLocalIds: ReadonlySet<string>,
  maxFileBytes: number,
): Promise<DocumentPreflight> {
  const measured: MeasuredDocument[] = [];
  const readOnlyPages: string[] = [];
  const tooLargePages: string[] = [];
  const pagesWithOversizedHistory: string[] = [];
  for (const document of documents) {
    const { measured: page } = await measureDocument(db, document);
    measured.push(page);
    const { disposition, sourceBytes, keepHistory } = page;
    if (disposition === 'attachment')
      (sourceBytes > maxFileBytes ? tooLargePages : readOnlyPages).push(document.path);
    else if (!keepHistory) pagesWithOversizedHistory.push(document.path);
  }
  const refusedThreads = await commentThreadsOverImportLimits(db);
  const refusedThreadDocs = new Set(refusedThreads.values());
  const pagesWithOversizedComments = measured
    .filter(
      ({ document, disposition }) =>
        disposition !== 'attachment' && refusedThreadDocs.has(document.docId),
    )
    .map(({ document }) => document.path);
  return {
    stats: await readBrainDatabaseStats(
      db,
      ownerLocalIds,
      measured,
      new Set(refusedThreads.keys()),
    ),
    pages: measured.filter(({ disposition }) => disposition !== 'attachment'),
    readOnlyPages,
    tooLargePages,
    pagesWithOversizedHistory,
    pagesWithOversizedComments,
  };
}

export async function bindingWorkspaceId(db: BrainDb, bindingId: string): Promise<string | null> {
  const binding = (
    await db.query<{ generation: string; binding_epoch: number }>(
      'SELECT generation, binding_epoch FROM local_projection_bindings WHERE binding_id = ?',
      [bindingId],
    )
  ).rows[0];
  return binding ? `${bindingId}:${binding.generation}:${binding.binding_epoch}` : null;
}

export async function newerSchemaBlockers(db: BrainDb): Promise<string[]> {
  const source = await readSourceMigrationTag(db);
  const current = currentMigrationTag();
  return source.tag !== current.tag && source.count > current.count ? [source.tag] : [];
}

export async function unresolvedCustodyRows(
  db: BrainDb,
  bindingId: string,
  documents: readonly LiveDocument[],
): Promise<WaitingRow[]> {
  const workspaceId = await bindingWorkspaceId(db, bindingId);
  if (workspaceId === null) return [];
  const { rows } = await db.query<{ doc_id: string; reason: string }>(
    `SELECT DISTINCT doc_id, reason FROM conflict_record WHERE workspace_id = ? AND resolved_at IS NULL
     UNION SELECT doc_id, 'quarantine' FROM quarantine WHERE workspace_id = ?`,
    [workspaceId, workspaceId],
  );
  const paths = new Map(documents.map((doc) => [doc.docId, doc.path]));
  const mapped = await docMappings(db, workspaceId);
  return rows
    .map((row) => {
      const ownPath = paths.get(row.doc_id);
      const mappedPath = mapped.get(row.doc_id);
      return {
        docId: row.doc_id,
        path: ownPath ?? mappedPath ?? row.doc_id,
        reason: row.reason,
        mappedAtOwnPath: ownPath !== undefined && mappedPath === ownPath,
      };
    })
    .sort((a, b) =>
      a.path === b.path ? (a.reason < b.reason ? -1 : 1) : a.path < b.path ? -1 : 1,
    );
}

export async function docMappings(
  db: BrainDb,
  workspaceId: string | null,
): Promise<ReadonlyMap<string, string>> {
  if (workspaceId === null) return new Map();
  return new Map(
    (
      await db.query<{ doc_id: string; rel_path: string }>(
        'SELECT doc_id, rel_path FROM doc_mapping WHERE workspace_id = ?',
        [workspaceId],
      )
    ).rows.map((row) => [row.doc_id, row.rel_path]),
  );
}

interface LatestStateRows {
  readonly docIds: ReadonlySet<string>;
  readonly updates: BrainImportRow[];
  readonly chunks: BrainImportRow[];
}

interface LastUpdate extends WriterAttributionRow {
  readonly session: string;
  readonly actor_timestamp: number;
}

const LAST_UPDATE_COLUMNS = `session, actor_timestamp, ${WRITER_ATTRIBUTION_SQL_COLUMNS}`;

export interface ReplayedDocument extends MeasuredDocument {
  readonly update: Uint8Array;
}

function freshPageUpdate(doc: LiveDocument, source: string): Uint8Array {
  const fresh = new Y.Doc();
  try {
    if (lexicalDocClass(doc.path) === 'markdown') {
      seedEmptyFragment(fresh, { docId: doc.docId, epoch: doc.epoch });
      stageFileContentInto(fresh, source);
    } else stageTextOnlyContentInto(fresh, source);
    return Y.encodeStateAsUpdate(fresh);
  } finally {
    fresh.destroy();
  }
}

async function replayDocuments(
  db: BrainDb,
  documents: readonly LiveDocument[],
): Promise<ReplayedDocument[]> {
  const replayed: ReplayedDocument[] = [];
  for (const doc of documents) {
    const { measured, update } = await measureDocument(db, doc);
    replayed.push({
      ...measured,
      update:
        measured.disposition === 'fresh-page' ? freshPageUpdate(doc, measured.source) : update,
    });
  }
  return replayed;
}

async function latestStateRows(
  db: BrainDb,
  replayed: readonly ReplayedDocument[],
): Promise<LatestStateRows> {
  const updates: BrainImportRow[] = [];
  const chunks: BrainImportRow[] = [];
  for (const { document: doc, update: bytes } of replayed) {
    const last =
      (
        await db.query<LastUpdate>(
          `SELECT ${LAST_UPDATE_COLUMNS} FROM doc_updates
            WHERE doc_id = ? AND epoch = ? ORDER BY seq DESC LIMIT 1`,
          [doc.docId, doc.epoch],
        )
      ).rows[0] ??
      (
        await db.query<LastUpdate>(
          `SELECT ${LAST_UPDATE_COLUMNS} FROM doc_updates
            WHERE doc_id = ? ORDER BY actor_timestamp DESC, seq DESC LIMIT 1`,
          [doc.docId],
        )
      ).rows[0];
    const manifest = binaryManifest(bytes);
    updates.push({
      doc_id: doc.docId,
      epoch: doc.epoch,
      seq: 1,
      bytes0: encodeImportValue(manifest.bytes0),
      total_bytes: manifest.totalBytes,
      chunk_count: manifest.chunkCount,
      session:
        last && documentSourceBytes(last.session) <= ARCHIVE_MAX_TEXT_BYTES
          ? last.session
          : 'local-import',
      brain_id: doc.projectId,
      actor_timestamp: last ? Number(last.actor_timestamp) : doc.updatedAt,
      summary: null,
      principal_id: last?.principal_id ?? null,
      actor_client_id: last?.actor_client_id ?? null,
      actor_connection_type: last?.actor_connection_type ?? null,
      actor_session_id: last?.actor_session_id ?? null,
      actor_session_name: last?.actor_session_name ?? null,
    });
    for (
      let offset = PAYLOAD_CHUNK_BYTES, index = 1;
      offset < bytes.byteLength;
      offset += PAYLOAD_CHUNK_BYTES, index++
    )
      chunks.push({
        doc_id: doc.docId,
        epoch: doc.epoch,
        seq: 1,
        chunk_index: index,
        bytes: encodeImportValue(bytes.subarray(offset, offset + PAYLOAD_CHUNK_BYTES)),
      });
  }
  return { docIds: new Set(replayed.map(({ document }) => document.docId)), updates, chunks };
}

const MAX_ROWS_PER_BATCH = 2000;

function rowBytes(row: BrainImportRow): number {
  let bytes = 0;
  for (const value of Object.values(row)) bytes += importValueBytes(value);
  return bytes;
}

function batchRows(table: BrainImportTable, rows: readonly BrainImportRow[]): BrainImportBatch[] {
  const batches: BrainImportBatch[] = [];
  let current: BrainImportRow[] = [];
  let bytes = 0;
  for (const row of rows) {
    const size = rowBytes(row);
    if (
      current.length > 0 &&
      (bytes + size > DEFAULT_IMPORT_BATCH_BYTES || current.length >= MAX_ROWS_PER_BATCH)
    ) {
      batches.push({ formatVersion: BRAIN_IMPORT_FORMAT_VERSION, table, rows: current });
      current = [];
      bytes = 0;
    }
    current.push(row);
    bytes += size;
  }
  if (current.length > 0)
    batches.push({ formatVersion: BRAIN_IMPORT_FORMAT_VERSION, table, rows: current });
  return batches;
}

const HISTORY_TABLES: ReadonlySet<BrainImportTable> = new Set(['doc_updates', 'doc_update_chunks']);
const COMMENT_TABLES: ReadonlySet<BrainImportTable> = new Set([
  'comment_threads',
  'comment_messages',
]);

function text(row: BrainImportRow, column: string): string | null {
  const value = row[column];
  return typeof value === 'string' ? value : null;
}

function skillImportWithoutCredentials(row: BrainImportRow): BrainImportRow {
  const entry = SkillLockEntrySchema.safeParse(JSON.parse(text(row, 'entry_json') ?? 'null'));
  if (!entry.success) return row;
  const source = sourceWithoutCredentials(entry.data.source);
  return source === entry.data.source
    ? row
    : { ...row, entry_json: JSON.stringify({ ...entry.data, source }) };
}

function exportedSummary(summary: string): string {
  return summary.split(' ').map(sourceWithoutCredentials).join(' ');
}

function summaryWithoutCredentials(row: BrainImportRow): BrainImportRow {
  const summary = text(row, 'summary');
  if (summary === null) return row;
  const cleaned = exportedSummary(summary);
  return cleaned === summary ? row : { ...row, summary: cleaned };
}

function eventSummaryWithinArchiveLimit(row: BrainImportRow): BrainImportRow {
  const summary = text(row, 'summary');
  return summary !== null && documentSourceBytes(summary) > ARCHIVE_MAX_TEXT_BYTES
    ? { ...row, summary: null }
    : row;
}

function excludeRows(
  batches: readonly BrainImportBatch[],
  exclusions: CloudExclusions,
): BrainImportBatch[] {
  const excludedThreads = new Set<string>();
  const excludedLinks = new Set<string>();
  const docExcluded = (row: BrainImportRow): boolean =>
    exclusions.docIds.has(text(row, 'doc_id') ?? '');
  const keep = (table: BrainImportTable, row: BrainImportRow): BrainImportRow | null => {
    switch (table) {
      case 'folders':
        return exclusions.folderIds.has(text(row, 'folder_id') ?? '') ? null : row;
      case 'directory_revisions': {
        const key = text(row, 'parent_folder_key') ?? '';
        if (exclusions.folderIds.has(key)) return null;
        const decrement = exclusions.childDecrements.get(key) ?? 0;
        const childCount = row.child_count;
        return decrement > 0 && typeof childCount === 'number'
          ? { ...row, child_count: Math.max(0, childCount - decrement) }
          : row;
      }
      case 'symlinks':
        if (!exclusions.folderIds.has(text(row, 'parent_folder_id') ?? '')) return row;
        excludedLinks.add(text(row, 'symlink_id') ?? '');
        return null;
      case 'catalog_events':
        return docExcluded(row) ||
          exclusions.folderIds.has(text(row, 'folder_id') ?? '') ||
          excludedLinks.has(text(row, 'symlink_id') ?? '')
          ? null
          : eventSummaryWithinArchiveLimit(summaryWithoutCredentials(row));
      case 'docs':
      case 'doc_update_chunks':
        return docExcluded(row) ? null : row;
      case 'doc_updates':
        return docExcluded(row) ? null : summaryWithoutCredentials(row);
      case 'comment_threads':
        if (!docExcluded(row)) return row;
        excludedThreads.add(text(row, 'thread_id') ?? '');
        return null;
      case 'comment_messages':
        return excludedThreads.has(text(row, 'thread_id') ?? '') ? null : row;
      case 'skill_imports':
        return skillImportWithoutCredentials(row);
      case 'principals':
      case 'skill_baselines':
      case 'skill_baseline_chunks':
        return row;
    }
  };
  return batches.flatMap((batch) => {
    const rows = batch.rows.flatMap((row) => {
      const kept = keep(batch.table, row);
      return kept ? [kept] : [];
    });
    return rows.length > 0 ? [{ ...batch, rows }] : [];
  });
}

function withoutRowsOf(
  batches: readonly BrainImportBatch[],
  docIds: ReadonlySet<string>,
): BrainImportBatch[] {
  return batches.flatMap((batch) => {
    const rows = batch.rows.filter((row) => !docIds.has(text(row, 'doc_id') ?? ''));
    return rows.length > 0 ? [{ ...batch, rows }] : [];
  });
}

function withoutThreads(
  batches: readonly BrainImportBatch[],
  threadIds: ReadonlySet<string>,
): BrainImportBatch[] {
  if (threadIds.size === 0) return [...batches];
  return batches.flatMap((batch) => {
    const rows = batch.rows.filter((row) => !threadIds.has(text(row, 'thread_id') ?? ''));
    return rows.length > 0 ? [{ ...batch, rows }] : [];
  });
}

function shapeBrainImport(
  original: BrainImportPayload,
  options: {
    readonly latestOnly: LatestStateRows;
    readonly comments: boolean;
    readonly exclusions: CloudExclusions;
    readonly refusedThreads: ReadonlySet<string>;
  },
): BrainImportPayload {
  const kept = excludeRows(original.batches, options.exclusions);
  const { latestOnly } = options;
  const head = kept.filter(
    (batch) => !HISTORY_TABLES.has(batch.table) && !COMMENT_TABLES.has(batch.table),
  );
  const history = [
    ...withoutRowsOf(
      kept.filter((batch) => HISTORY_TABLES.has(batch.table)),
      latestOnly.docIds,
    ),
    ...batchRows('doc_updates', latestOnly.updates),
    ...batchRows('doc_update_chunks', latestOnly.chunks),
  ];
  const tail = options.comments
    ? withoutThreads(
        kept.filter((batch) => COMMENT_TABLES.has(batch.table)),
        options.refusedThreads,
      )
    : [];
  const batches: BrainImportBatch[] = [...head, ...history, ...tail].map((batch) => ({
    formatVersion: BRAIN_IMPORT_FORMAT_VERSION,
    table: batch.table,
    rows: batch.rows,
  }));
  const counts: BrainImportCounts = {};
  for (const batch of batches) counts[batch.table] = (counts[batch.table] ?? 0) + batch.rows.length;
  return {
    manifest: { ...original.manifest, counts, batches: batches.length },
    batches,
  };
}

export interface CloudImportPlan extends BrainImportPayload {
  readonly pages: readonly ReplayedDocument[];
  readonly readOnlyPages: readonly ReplayedDocument[];
}

export async function planCloudImport(
  db: BrainDb,
  options: {
    readonly documents: readonly LiveDocument[];
    readonly exclusions: CloudExclusions;
    readonly ownerLocalIds: readonly string[];
    readonly include: Pick<CloudConvertInclude, 'history' | 'comments'>;
  },
): Promise<CloudImportPlan> {
  const replayed = await replayDocuments(db, options.documents);
  const pages = replayed.filter(({ disposition }) => disposition !== 'attachment');
  const readOnlyPages = replayed.filter(({ disposition }) => disposition === 'attachment');
  const shaped = shapeBrainImport(
    await buildBrainImportManifest(db, { ownerLocalIds: options.ownerLocalIds }),
    {
      comments: options.include.comments,
      refusedThreads: new Set(
        options.include.comments ? (await commentThreadsOverImportLimits(db)).keys() : [],
      ),
      exclusions: excludeDocuments(
        options.exclusions,
        readOnlyPages.map(({ document }) => document),
      ),
      latestOnly: await latestStateRows(
        db,
        options.include.history ? pages.filter(({ keepHistory }) => !keepHistory) : pages,
      ),
    },
  );
  return { ...shaped, pages, readOnlyPages };
}
