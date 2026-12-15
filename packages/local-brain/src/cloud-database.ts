import {
  CLOUD_INTAKE_MAX_ASSET_BYTES,
  carryLocalPrincipalId,
  documentSourceBytes,
  isReservedConfigSegment,
} from '@inkeep/openknowledge-core';
import type { CloudConvertInclude } from '@inkeep/openknowledge-core/desktop-bridge';
import { seedEmptyFragment, stageFileContentInto } from '@inkeep/openknowledge-server';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { stageTextOnlyContentInto } from '@inkeep/openknowledge-server/text-only-write';
import { rekeyLegacyImportIds } from '@inkeep/openknowledge-sqlite-storage/brain-copy/legacy-id-migration';
import {
  buildBrainImportManifest as buildProjectImportManifest,
  currentMigrationTag,
  DEFAULT_IMPORT_BATCH_BYTES,
  documentIdsByName,
  encodeImportValue,
  type ImportedDocumentDisposition,
  type ImportedDocumentSize,
  importedDocumentDisposition,
  BRAIN_IMPORT_FORMAT_VERSION as PROJECT_IMPORT_FORMAT_VERSION,
  type BrainImportBatch as ProjectImportBatch,
  type BrainImportCounts as ProjectImportCounts,
  type BrainImportPayload as ProjectImportPayload,
  type BrainImportRow as ProjectImportRow,
  type BrainImportTable as ProjectImportTable,
  readSourceMigrationTag,
} from '@inkeep/openknowledge-sqlite-storage/brain-import';
import { importValueBytes } from '@inkeep/openknowledge-sqlite-storage/brain-import/format';
import type { BrainDb as ProjectDb } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { resolveCurrentNativeBinding } from '@inkeep/openknowledge-sqlite-storage/db/native-binding';
import {
  type NodeBrainDb as NodeProjectDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/db/open';
import { ROOT_PARENT_SENTINEL } from '@inkeep/openknowledge-sqlite-storage/db/schema';
import { PAYLOAD_CHUNK_BYTES } from '@inkeep/openknowledge-sqlite-storage/db/storage-limits';
import {
  readStoredBrainNames,
  readStoredDocFileName,
} from '@inkeep/openknowledge-sqlite-storage/db/stored-brain-names';
import {
  WRITER_ATTRIBUTION_SQL_COLUMNS,
  type WriterAttributionRow,
} from '@inkeep/openknowledge-sqlite-storage/db/writer-attribution';
import { binaryManifest } from '@inkeep/openknowledge-sqlite-storage/persistence/payloads';
import { replayDocStateInTransaction } from '@inkeep/openknowledge-sqlite-storage/persistence/replay';
import { docFileSuffix } from '@inkeep/openknowledge-sqlite-storage/registry/catalog/names';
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
): Promise<NodeProjectDb> {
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

async function perDocumentCounts(db: ProjectDb, table: string): Promise<Map<string, number>> {
  return new Map(
    (
      await db.query<{ doc_id: string; count: number }>(
        `SELECT doc_id, COUNT(*) AS count FROM ${table} WHERE doc_id IN (${LIVE_DOCS}) GROUP BY doc_id`,
      )
    ).rows.map((row) => [row.doc_id, Number(row.count)]),
  );
}

async function liveThreadFilter(db: ProjectDb): Promise<string> {
  const columns = await db.query<{ name: string }>('PRAGMA table_info(comment_threads)');
  return columns.rows.some((column) => column.name === 'deleted_at')
    ? ' AND deleted_at IS NULL'
    : '';
}

function sumFor(counts: ReadonlyMap<string, number>, docIds: ReadonlySet<string>): number {
  let total = 0;
  for (const [docId, value] of counts) if (docIds.has(docId)) total += value;
  return total;
}

async function readBrainDatabaseStats(
  db: ProjectDb,
  ownerLocalIds: ReadonlySet<string>,
  measured: readonly MeasuredDocument[],
): Promise<BrainDatabaseStats> {
  const ids = (moves: (disposition: ImportedDocumentDisposition) => boolean): Set<string> =>
    new Set(
      measured.flatMap(({ document, disposition }) => (moves(disposition) ? [document.docId] : [])),
    );
  const pages = ids((disposition) => disposition !== 'attachment');
  const withHistory = ids((disposition) => disposition === 'page');
  const threads = (
    await db.query<{ doc_id: string; visibility: string; created_by: string }>(
      `SELECT doc_id, visibility, created_by FROM comment_threads WHERE doc_id IN (${LIVE_DOCS})${await liveThreadFilter(db)}`,
    )
  ).rows.filter((row) => pages.has(row.doc_id));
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
  readonly docName: string;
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

export async function liveFolders(db: ProjectDb): Promise<LiveFolder[]> {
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

export async function liveDocuments(db: ProjectDb): Promise<LiveDocument[]> {
  const names = new Map<string, string>();
  for (const [name, docId] of await documentIdsByName(db)) names.set(docId, name);
  const { brainId } = await readStoredBrainNames(db);
  const fileName = await readStoredDocFileName(db);
  const rows = (
    await db.query<{
      doc_id: string;
      parent_folder_id: string | null;
      file_name: string;
      current_epoch: string;
      brain_id: string;
      updated_at: number;
    }>(
      `SELECT doc_id, parent_folder_id, ${fileName} AS file_name, current_epoch, ${brainId} AS brain_id, updated_at FROM docs WHERE deleted_at IS NULL ORDER BY doc_id`,
    )
  ).rows;
  return rows.flatMap((row) => {
    const docName = names.get(row.doc_id);
    if (docName === undefined) return [];
    return [
      {
        docId: row.doc_id,
        docName,
        path: `${docName}${docFileSuffix(row.file_name)}`,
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
  for (const folder of folders)
    if (folderIds.has(folder.folderId)) decrement(folder.parentFolderId);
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

async function replayLatestState(db: ProjectDb, doc: LiveDocument): Promise<Y.Doc> {
  const ydoc = new Y.Doc();
  try {
    await db.transaction(
      (tx) => {
        replayDocStateInTransaction(tx, ydoc, parseDocId(doc.docId), doc.epoch);
      },
      { mode: 'deferred' },
    );
    return ydoc;
  } catch (error) {
    ydoc.destroy();
    throw error;
  }
}

export interface PageText {
  readonly document: LiveDocument;
  readonly source: string;
}

interface MeasuredDocument extends ImportedDocumentSize, PageText {
  readonly disposition: ImportedDocumentDisposition;
}

function measure(document: LiveDocument, source: string, state: Uint8Array): MeasuredDocument {
  const size = { sourceBytes: documentSourceBytes(source), stateBytes: state.byteLength };
  return { document, source, ...size, disposition: importedDocumentDisposition(size) };
}

async function measureDocuments(
  db: ProjectDb,
  documents: readonly LiveDocument[],
): Promise<MeasuredDocument[]> {
  const measured: MeasuredDocument[] = [];
  for (const doc of documents) {
    const ydoc = await replayLatestState(db, doc);
    try {
      measured.push(measure(doc, ydoc.getText('source').toString(), Y.encodeStateAsUpdate(ydoc)));
    } finally {
      ydoc.destroy();
    }
  }
  return measured;
}

export interface DocumentPreflight {
  readonly stats: BrainDatabaseStats;
  readonly pages: readonly PageText[];
  readonly readOnlyPages: readonly string[];
  readonly tooLargePages: readonly string[];
  readonly freshPages: readonly string[];
}

export async function preflightDocuments(
  db: ProjectDb,
  documents: readonly LiveDocument[],
  ownerLocalIds: ReadonlySet<string>,
): Promise<DocumentPreflight> {
  const measured = await measureDocuments(db, documents);
  const readOnlyPages: string[] = [];
  const tooLargePages: string[] = [];
  const freshPages: string[] = [];
  for (const { document, disposition, sourceBytes } of measured) {
    if (disposition === 'fresh-page') freshPages.push(document.path);
    else if (disposition === 'attachment')
      (sourceBytes > CLOUD_INTAKE_MAX_ASSET_BYTES ? tooLargePages : readOnlyPages).push(
        document.path,
      );
  }
  return {
    stats: await readBrainDatabaseStats(db, ownerLocalIds, measured),
    pages: measured.filter(({ disposition }) => disposition !== 'attachment'),
    readOnlyPages,
    tooLargePages,
    freshPages,
  };
}

export async function bindingWorkspaceId(db: ProjectDb, bindingId: string): Promise<string | null> {
  const binding = (
    await db.query<{ generation: string; binding_epoch: number }>(
      'SELECT generation, binding_epoch FROM local_projection_bindings WHERE binding_id = ?',
      [bindingId],
    )
  ).rows[0];
  return binding ? `${bindingId}:${binding.generation}:${binding.binding_epoch}` : null;
}

export async function newerSchemaBlockers(db: ProjectDb): Promise<string[]> {
  const source = await readSourceMigrationTag(db);
  const current = currentMigrationTag();
  return source.tag !== current.tag && source.count > current.count ? [source.tag] : [];
}

export async function unresolvedCustodyRows(
  db: ProjectDb,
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
  db: ProjectDb,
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
  readonly updates: ProjectImportRow[];
  readonly chunks: ProjectImportRow[];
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
  db: ProjectDb,
  documents: readonly LiveDocument[],
): Promise<ReplayedDocument[]> {
  const replayed: ReplayedDocument[] = [];
  for (const doc of documents) {
    const ydoc = await replayLatestState(db, doc);
    try {
      const source = ydoc.getText('source').toString();
      const update = Y.encodeStateAsUpdate(ydoc);
      const measured = measure(doc, source, update);
      replayed.push({
        ...measured,
        update: measured.disposition === 'fresh-page' ? freshPageUpdate(doc, source) : update,
      });
    } finally {
      ydoc.destroy();
    }
  }
  return replayed;
}

async function latestStateRows(
  db: ProjectDb,
  replayed: readonly ReplayedDocument[],
): Promise<LatestStateRows> {
  const updates: ProjectImportRow[] = [];
  const chunks: ProjectImportRow[] = [];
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
      session: last?.session ?? 'local-import',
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

function rowBytes(row: ProjectImportRow): number {
  let bytes = 0;
  for (const value of Object.values(row)) bytes += importValueBytes(value);
  return bytes;
}

function batchRows(
  table: ProjectImportTable,
  rows: readonly ProjectImportRow[],
): ProjectImportBatch[] {
  const batches: ProjectImportBatch[] = [];
  let current: ProjectImportRow[] = [];
  let bytes = 0;
  for (const row of rows) {
    const size = rowBytes(row);
    if (
      current.length > 0 &&
      (bytes + size > DEFAULT_IMPORT_BATCH_BYTES || current.length >= MAX_ROWS_PER_BATCH)
    ) {
      batches.push({ formatVersion: PROJECT_IMPORT_FORMAT_VERSION, table, rows: current });
      current = [];
      bytes = 0;
    }
    current.push(row);
    bytes += size;
  }
  if (current.length > 0)
    batches.push({ formatVersion: PROJECT_IMPORT_FORMAT_VERSION, table, rows: current });
  return batches;
}

const HISTORY_TABLES: ReadonlySet<ProjectImportTable> = new Set([
  'doc_updates',
  'doc_update_chunks',
]);
const COMMENT_TABLES: ReadonlySet<ProjectImportTable> = new Set([
  'comment_threads',
  'comment_messages',
]);

function text(row: ProjectImportRow, column: string): string | null {
  const value = row[column];
  return typeof value === 'string' ? value : null;
}

function excludeRows(
  batches: readonly ProjectImportBatch[],
  exclusions: CloudExclusions,
): ProjectImportBatch[] {
  const excludedThreads = new Set<string>();
  const excludedLinks = new Set<string>();
  const docExcluded = (row: ProjectImportRow): boolean =>
    exclusions.docIds.has(text(row, 'doc_id') ?? '');
  const keep = (table: ProjectImportTable, row: ProjectImportRow): ProjectImportRow | null => {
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
          : row;
      case 'docs':
      case 'doc_updates':
      case 'doc_update_chunks':
        return docExcluded(row) ? null : row;
      case 'comment_threads':
        if (!docExcluded(row)) return row;
        excludedThreads.add(text(row, 'thread_id') ?? '');
        return null;
      case 'comment_messages':
        return excludedThreads.has(text(row, 'thread_id') ?? '') ? null : row;
      case 'principals':
      case 'skill_imports':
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
  batches: readonly ProjectImportBatch[],
  docIds: ReadonlySet<string>,
): ProjectImportBatch[] {
  return batches.flatMap((batch) => {
    const rows = batch.rows.filter((row) => !docIds.has(text(row, 'doc_id') ?? ''));
    return rows.length > 0 ? [{ ...batch, rows }] : [];
  });
}

function shapeBrainImport(
  original: ProjectImportPayload,
  options: {
    readonly latestOnly: LatestStateRows;
    readonly comments: boolean;
    readonly exclusions: CloudExclusions;
  },
): ProjectImportPayload {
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
  const tail = options.comments ? kept.filter((batch) => COMMENT_TABLES.has(batch.table)) : [];
  const batches: ProjectImportBatch[] = [...head, ...history, ...tail].map((batch) => ({
    formatVersion: PROJECT_IMPORT_FORMAT_VERSION,
    table: batch.table,
    rows: batch.rows,
  }));
  const counts: ProjectImportCounts = {};
  for (const batch of batches) counts[batch.table] = (counts[batch.table] ?? 0) + batch.rows.length;
  return {
    manifest: { ...original.manifest, counts, batches: batches.length },
    batches,
  };
}

export interface CloudImportPlan extends ProjectImportPayload {
  readonly pages: readonly ReplayedDocument[];
  readonly readOnlyPages: readonly ReplayedDocument[];
}

export async function planCloudImport(
  db: ProjectDb,
  options: {
    readonly localProjectId: string;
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
    await buildProjectImportManifest(db, { ownerLocalIds: options.ownerLocalIds }),
    {
      comments: options.include.comments,
      exclusions: excludeDocuments(
        options.exclusions,
        readOnlyPages.map(({ document }) => document),
      ),
      latestOnly: await latestStateRows(
        db,
        options.include.history
          ? pages.filter(({ disposition }) => disposition === 'fresh-page')
          : pages,
      ),
    },
  );
  const move = rekeyLegacyImportIds(shaped, options.localProjectId);
  return {
    ...move.payload,
    pages: pages.map((page) => ({
      ...page,
      update: move.rekeySeed(page.document, page.update),
    })),
    readOnlyPages,
  };
}
