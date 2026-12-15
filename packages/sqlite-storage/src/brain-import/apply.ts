import { Buffer } from 'node:buffer';
import { SkillLockEntrySchema } from '@inkeep/openknowledge-core';
import { reservedAppFolderOf } from '@inkeep/openknowledge-core/constants/cc1';
import { MAX_NEW_IMPORTED_DOCUMENT_ID_BYTES } from '@inkeep/openknowledge-core/public-api/import-records';
import { isSafePathSegment } from '@inkeep/openknowledge-core/resource-ids';
import {
  isSecretPath,
  pathHasSecretBearingDirSegment,
} from '@inkeep/openknowledge-core/secret-paths';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { isAgentWriterId } from '@inkeep/openknowledge-core/utils/identity';
import { foldCatalogName, parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { getTableColumns, type Table } from 'drizzle-orm';
import type { BrainTransaction } from '../db/contract.ts';
import { dbErrorCode, isForeignKeyViolation, isUniqueViolation } from '../db/errors.ts';
import {
  catalogEvents,
  commentMessages,
  commentThreads,
  directoryRevisions,
  docs,
  docUpdateChunks,
  docUpdates,
  folders,
  principals,
  ROOT_PARENT_SENTINEL,
  skillBaselineChunks,
  skillBaselines,
  skillImports,
  symlinks,
} from '../db/schema.ts';
import type { WriterAttribution } from '../db/writer-attribution.ts';
import { appendLogRowAtSeq, appendLogRowChunk } from '../doclog/append.ts';
import { type ReplayedKeyframeWrite, writeReplayedKeyframe } from '../doclog/keyframes.ts';
import { readLiveDocumentLogHeads, storedLogHeadSql } from '../doclog/log-state.ts';
import {
  applyLogPending,
  type PreparedLogPending,
  recomputeLogPending,
} from '../doclog/pending.ts';
import { pauseBrainFeedStamping, resumeBrainFeedAfterReset } from '../feed/brain-feed.ts';
import { keyframeDue } from '../persistence/keyframe.ts';
import { isReservedDocName, splitDocFileName } from '../registry/catalog/names.ts';
import { portableNameKey } from '../registry/catalog/portable-name.ts';
import { symlinkRecordRefusal } from '../registry/symlink-records.ts';
import { HeadMirrorProjection } from '../search-projection.ts';
import {
  type BrainImportBatch,
  type BrainImportManifest,
  BrainImportRefusedError,
  type BrainImportRow,
  type BrainImportTable,
  currentMigrationTag,
  decodeImportValue,
  IMPORT_RECORD_BREAKS_A_RULE,
} from './format.ts';
import {
  IMPORTED_CONTRIBUTOR_DISPLAY_NAME,
  IMPORTED_CONTRIBUTOR_SOURCE,
  type ImportPrincipalContext,
  type MappedPrincipal,
  mapImportPrincipal,
  mapNullableImportPrincipal,
} from './principals.ts';
import { recordFieldOf, recordKindOf } from './records.ts';

export type ImportedContentRules = 'refuse' | 'carry';

export interface BrainImportApplyContext {
  readonly brainId: string;
  readonly principals: ImportPrincipalContext;
  readonly chargeGrowth?: (bytes: number) => void;
  readonly contentRules?: ImportedContentRules;
}

const TABLES: Record<BrainImportTable, Table> = {
  principals,
  folders,
  directory_revisions: directoryRevisions,
  docs,
  symlinks,
  catalog_events: catalogEvents,
  doc_updates: docUpdates,
  doc_update_chunks: docUpdateChunks,
  comment_threads: commentThreads,
  comment_messages: commentMessages,
  skill_imports: skillImports,
  skill_baselines: skillBaselines,
  skill_baseline_chunks: skillBaselineChunks,
};

const columnCache = new Map<BrainImportTable, ReadonlySet<string>>();

export function importTableColumns(table: BrainImportTable): ReadonlySet<string> {
  let cached = columnCache.get(table);
  if (!cached) {
    cached = new Set(Object.values(getTableColumns(TABLES[table])).map((column) => column.name));
    columnCache.set(table, cached);
  }
  return cached;
}

type DecodedRow = Record<string, string | number | null | Uint8Array>;

type RecordValueFault =
  | 'is missing or empty'
  | 'must be text'
  | 'must be an integer'
  | 'must be bytes'
  | 'is not part of this record';

class RecordValueProblem extends Error {
  readonly column: string;
  readonly fault: RecordValueFault;
  constructor(column: string, fault: RecordValueFault) {
    super(fault);
    this.name = 'RecordValueProblem';
    this.column = column;
    this.fault = fault;
  }
}

function decodeRow(table: BrainImportTable, row: BrainImportRow): DecodedRow {
  const allowed = importTableColumns(table);
  const decoded: DecodedRow = {};
  for (const [column, value] of Object.entries(row)) {
    if (!allowed.has(column)) throw new RecordValueProblem(column, 'is not part of this record');
    decoded[column] = decodeImportValue(value);
  }
  return decoded;
}

function text(row: DecodedRow, column: string): string {
  const value = row[column];
  if (typeof value !== 'string' || value.length === 0)
    throw new RecordValueProblem(column, 'is missing or empty');
  return value;
}

const IMPORT_RECORD_NAMES_UNSUPPLIED = 'This record names a record the import has not supplied';

function refuseDeletedComment(table: BrainImportTable, row: DecodedRow): void {
  const comment =
    table === 'comment_threads'
      ? `thread ${String(row.thread_id)} and its messages`
      : `message ${String(row.message_id)}`;
  for (const column of ['deleted_at', 'deleted_by'])
    if (row[column] !== null && row[column] !== undefined)
      throw new BrainImportRefusedError(
        'invalid-record',
        `An import carries only live comments: leave out the deleted ${comment} instead of sending it`,
        {},
        { column },
      );
}

function nullableText(row: DecodedRow, column: string): string | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new RecordValueProblem(column, 'must be text');
  return value;
}

function importedAttribution(row: DecodedRow, map: ImportPrincipalContext): WriterAttribution {
  return {
    principalId: mapNullableImportPrincipal(nullableText(row, 'principal_id'), map),
    actorClientId: nullableText(row, 'actor_client_id'),
    actorConnectionType: nullableText(row, 'actor_connection_type'),
    actorSessionId: nullableText(row, 'actor_session_id'),
    actorSessionName: nullableText(row, 'actor_session_name'),
  };
}

function remapAttributionPrincipal(row: DecodedRow, map: ImportPrincipalContext): void {
  row.principal_id = mapNullableImportPrincipal(nullableText(row, 'principal_id'), map);
}

function integer(row: DecodedRow, column: string): number {
  const value = row[column];
  if (typeof value !== 'number' || !Number.isSafeInteger(value))
    throw new RecordValueProblem(column, 'must be an integer');
  return value;
}

const EARLIEST_LISTED_TIME = Date.parse('0000-01-01T00:00:00.000Z');
const LATEST_LISTED_TIME = Date.parse('9999-12-31T23:59:59.999Z');

function refuseUnlistedCreationTime(row: DecodedRow, path: string): void {
  const value = row.created_at;
  if (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= EARLIEST_LISTED_TIME &&
    value <= LATEST_LISTED_TIME
  )
    return;
  throw new BrainImportRefusedError(
    'invalid-record',
    `${escapeNameForDisplay(path)} can't be imported: its creation time must be a whole millisecond from the year 0000 through 9999.`,
    { path, reason: 'invalid-created-at' },
    { column: 'created_at' },
  );
}

function binary(row: DecodedRow, column: string): Uint8Array {
  const value = row[column];
  if (!(value instanceof Uint8Array)) throw new RecordValueProblem(column, 'must be bytes');
  return value;
}

function insertRow(
  tx: BrainTransaction,
  table: Exclude<BrainImportTable, 'doc_updates' | 'doc_update_chunks'>,
  row: DecodedRow,
): void {
  const columns = Object.keys(row);
  const placeholders = columns.map(() => '?').join(', ');
  tx.query(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`,
    columns.map((column) => row[column] ?? null),
  );
  if (table === 'docs') tx.wrote('document');
  if (table === 'folders' || table === 'symlinks') tx.wrote('folder');
}

function importedFolderPath(
  tx: BrainTransaction,
  parentFolderId: string | null,
): string | undefined {
  if (parentFolderId === null) return '';
  const path = tx.query<{ path: string }>(
    `WITH RECURSIVE chain(folder_id, parent_folder_id, path) AS (
       SELECT folder_id, parent_folder_id, name FROM folders WHERE folder_id = ?
       UNION ALL
       SELECT f.folder_id, f.parent_folder_id, f.name || '/' || chain.path
         FROM folders f JOIN chain ON f.folder_id = chain.parent_folder_id
     )
     SELECT path FROM chain WHERE parent_folder_id IS NULL`,
    [parentFolderId],
  ).rows[0]?.path;
  return path === undefined ? undefined : `${path}/`;
}

function importedParentPath(tx: BrainTransaction, parentFolderId: string | null): string {
  const path = importedFolderPath(tx, parentFolderId);
  if (path === undefined)
    throw new BrainImportRefusedError(
      'orphaned-folder',
      'An imported record names a parent folder the import has not supplied',
      {},
      { column: 'parent_folder_id' },
    );
  return path;
}

function importedRowPath(tx: BrainTransaction, row: DecodedRow): string {
  return `${importedParentPath(tx, nullableText(row, 'parent_folder_id'))}${text(row, 'name')}`;
}

function isSingleSegmentName(name: string): boolean {
  return (
    name.length > 0 &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0')
  );
}

function refuseMultiSegmentName(name: string, path: string): void {
  if (!isSingleSegmentName(name))
    throw new BrainImportRefusedError(
      'invalid-record',
      `${escapeNameForDisplay(path)} can't be imported: a page, folder or link name can't be empty, . or .. (not counting a page's extension) or contain a slash, backslash or NUL character. Rename it and try again.`,
      { path, reason: 'invalid-path' },
      { column: 'name' },
    );
}

function refuseImportedSymlink(row: DecodedRow, path: string): void {
  refuseMultiSegmentName(text(row, 'name'), path);
  const refusal = symlinkRecordRefusal(path, text(row, 'target'));
  if (refusal === 'reserved-path')
    throw new BrainImportRefusedError(
      'reserved-path',
      'An imported link is in a reserved folder or points into one',
    );
  if (refusal !== undefined)
    throw new BrainImportRefusedError('invalid-record', `An imported link is refused (${refusal})`);
  refuseUnlistedCreationTime(row, path);
}

function reservedNameRefusal(path: string, shown: string): string {
  const folder = reservedAppFolderOf(path);
  return folder === undefined
    ? `${shown} uses a name OpenKnowledge reserves, so it can't be imported. Rename it and try again.`
    : `${shown} is inside ${folder}, a root folder reserved for the app, so it can't be imported. Rename that folder and try again.`;
}

function importedEntryPath(
  tx: BrainTransaction,
  table: 'folders' | 'docs',
  row: DecodedRow,
): { readonly path: string; readonly fileName: string } {
  const fileName = importedRowPath(tx, row);
  return { path: table === 'folders' ? fileName : splitDocFileName(fileName).leaf, fileName };
}

function refusesContent(context: { readonly contentRules?: ImportedContentRules }): boolean {
  return (context.contentRules ?? 'refuse') === 'refuse';
}

function refuseImportedPath(
  table: 'folders' | 'docs',
  row: DecodedRow,
  path: string,
  fileName: string,
): void {
  const name = text(row, 'name');
  refuseMultiSegmentName(table === 'folders' ? name : splitDocFileName(name).leaf, fileName);
  const shown = escapeNameForDisplay(fileName);
  if (isReservedDocName(path))
    throw new BrainImportRefusedError('reserved-path', reservedNameRefusal(path, shown), {
      path: fileName,
    });
  const secret =
    table === 'folders' ? pathHasSecretBearingDirSegment(path) : isSecretPath(fileName);
  if (secret)
    throw new BrainImportRefusedError(
      'secret-path',
      `${shown} has a credentials name, which stays on the computer it came from`,
      { path: fileName },
    );
  refuseUnlistedCreationTime(row, fileName);
}

function ensurePrincipalRow(tx: BrainTransaction, mapped: MappedPrincipal): void {
  if (mapped.kind === 'system' || mapped.kind === 'agent') return;
  if (mapped.kind === 'owner' || mapped.kind === 'verbatim') {
    tx.query(
      'INSERT INTO principals (principal_id, display_name, display_email, source) VALUES (?, NULL, NULL, ?) ON CONFLICT(principal_id) DO NOTHING',
      [mapped.id, 'okcloud'],
    );
    return;
  }
  tx.query(
    'INSERT INTO principals (principal_id, display_name, display_email, source) VALUES (?, ?, NULL, ?) ON CONFLICT(principal_id) DO NOTHING',
    [mapped.id, IMPORTED_CONTRIBUTOR_DISPLAY_NAME, IMPORTED_CONTRIBUTOR_SOURCE],
  );
}

function requireSuppliedThread(tx: BrainTransaction, threadId: string): void {
  if (tx.query('SELECT 1 FROM comment_threads WHERE thread_id = ?', [threadId]).rows.length === 0)
    throw new BrainImportRefusedError('batch-rejected', IMPORT_RECORD_NAMES_UNSUPPLIED);
}

function dropLeftOutCommentThreads(tx: BrainTransaction): void {
  tx.query(
    'DELETE FROM comment_messages WHERE thread_id IN (SELECT thread_id FROM comment_threads WHERE deleted_at IS NOT NULL)',
  );
  tx.query('DELETE FROM comment_threads WHERE deleted_at IS NOT NULL');
}

const CONTENT_TABLES = [
  'docs',
  'folders',
  'symlinks',
  'doc_updates',
  'comment_threads',
  'assets',
  'skill_imports',
] as const;

function importedSkillRecord(json: string, map: ImportPrincipalContext): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    parsed = undefined;
  }
  const entry = SkillLockEntrySchema.safeParse(parsed);
  if (!entry.success)
    throw new BrainImportRefusedError(
      'invalid-record',
      'An imported skill record is not valid',
      {},
      { column: 'entry_json' },
    );
  const { importedBy } = entry.data;
  if (importedBy === undefined) return json;
  const mapped = mapImportPrincipal(importedBy, map).id;
  return mapped === importedBy ? json : JSON.stringify({ ...entry.data, importedBy: mapped });
}

export function assertBrainImportTargetEmpty(tx: BrainTransaction): void {
  for (const table of CONTENT_TABLES) {
    const count = tx.query<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`).rows[0]
      ?.count;
    if ((count ?? 0) !== 0)
      throw new BrainImportRefusedError(
        'destination-not-empty',
        'The destination brain is not empty',
      );
  }
}

export function assertBrainImportManifest(manifest: BrainImportManifest): void {
  const current = currentMigrationTag();
  if (manifest.migrationTag !== current.tag)
    throw new BrainImportRefusedError(
      manifest.migrationCount > current.count ? 'source-schema-newer' : 'source-schema-older',
      'The local brain was written by a different storage schema than the cloud',
    );
}

function applyRow(
  tx: BrainTransaction,
  table: BrainImportTable,
  raw: BrainImportRow,
  context: BrainImportApplyContext,
): void {
  const row = decodeRow(table, raw);
  const map = context.principals;
  switch (table) {
    case 'principals': {
      if (isAgentWriterId(text(row, 'principal_id'))) return;
      if (map.mode === 'verbatim') {
        tx.query(
          'INSERT INTO principals (principal_id, display_name, display_email, source, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(principal_id) DO NOTHING',
          [
            text(row, 'principal_id'),
            nullableText(row, 'display_name'),
            nullableText(row, 'display_email'),
            text(row, 'source'),
            integer(row, 'created_at'),
          ],
        );
        return;
      }
      ensurePrincipalRow(tx, mapImportPrincipal(text(row, 'principal_id'), map));
      return;
    }
    case 'folders':
    case 'docs': {
      if (table === 'docs' && refusesContent(context)) {
        const docId = text(row, 'doc_id');
        if (
          !isSafePathSegment(docId) ||
          Buffer.byteLength(docId, 'utf8') > MAX_NEW_IMPORTED_DOCUMENT_ID_BYTES
        )
          throw new BrainImportRefusedError(
            'invalid-record',
            `The document ID must be one safe archive key segment of at most ${MAX_NEW_IMPORTED_DOCUMENT_ID_BYTES} UTF-8 bytes`,
            {},
            { column: 'doc_id' },
          );
      }
      const { path, fileName } = importedEntryPath(tx, table, row);
      if (refusesContent(context)) refuseImportedPath(table, row, path, fileName);
      row.brain_id = context.brainId;
      insertRow(tx, table, row);
      return;
    }
    case 'symlinks': {
      const path = importedRowPath(tx, row);
      if (refusesContent(context)) refuseImportedSymlink(row, path);
      row.brain_id = context.brainId;
      insertRow(tx, table, row);
      return;
    }
    case 'directory_revisions':
      tx.query(
        `INSERT INTO directory_revisions (parent_folder_key, revision, child_count, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(parent_folder_key) DO UPDATE SET revision = excluded.revision,
           child_count = excluded.child_count, updated_at = excluded.updated_at`,
        [
          text(row, 'parent_folder_key'),
          integer(row, 'revision'),
          integer(row, 'child_count'),
          integer(row, 'updated_at'),
        ],
      );
      return;
    case 'catalog_events': {
      if (row.asset_id !== null && row.asset_id !== undefined)
        throw new BrainImportRefusedError(
          'invalid-record',
          'Attachment catalog events are not imported',
        );
      row.brain_id = context.brainId;
      remapAttributionPrincipal(row, map);
      insertRow(tx, table, row);
      return;
    }
    case 'doc_updates': {
      const docId = parseDocId(text(row, 'doc_id'));
      const seq = integer(row, 'seq');
      const appended = appendLogRowAtSeq(tx, {
        docId,
        epoch: text(row, 'epoch'),
        seq,
        bytes0: binary(row, 'bytes0'),
        totalBytes: integer(row, 'total_bytes'),
        chunkCount: integer(row, 'chunk_count'),
        session: text(row, 'session'),
        brainId: context.brainId,
        actorTimestamp: integer(row, 'actor_timestamp'),
        summary: nullableText(row, 'summary'),
        attribution: importedAttribution(row, map),
      });
      if (!appended.ok)
        throw new BrainImportRefusedError(
          'invalid-record',
          `The document_update records of document ${docId} must run from sequence 1 without gaps: expected sequence ${appended.expectedSeq}, got sequence ${seq}`,
          {},
          { column: 'seq' },
        );
      return;
    }
    case 'doc_update_chunks':
      appendLogRowChunk(tx, {
        docId: parseDocId(text(row, 'doc_id')),
        epoch: text(row, 'epoch'),
        seq: integer(row, 'seq'),
        chunkIndex: integer(row, 'chunk_index'),
        bytes: binary(row, 'bytes'),
      });
      return;
    case 'comment_threads': {
      refuseDeletedComment(table, row);
      const leftOut = isAgentWriterId(text(row, 'created_by'));
      const mapped = mapImportPrincipal(text(row, 'created_by'), map);
      const visibility = text(row, 'visibility');
      const creator =
        leftOut ||
        (visibility === 'private' && mapped.kind !== 'owner' && mapped.kind !== 'verbatim')
          ? mapImportPrincipal(map.ownerSubject, map)
          : mapped;
      ensurePrincipalRow(tx, creator);
      row.created_by = creator.id;
      if (leftOut) {
        row.deleted_at = integer(row, 'created_at');
        row.deleted_by = creator.id;
      }
      remapAttributionPrincipal(row, map);
      insertRow(tx, table, row);
      return;
    }
    case 'comment_messages': {
      refuseDeletedComment(table, row);
      if (isAgentWriterId(text(row, 'created_by'))) {
        requireSuppliedThread(tx, text(row, 'thread_id'));
        return;
      }
      const mapped = mapImportPrincipal(text(row, 'created_by'), map);
      ensurePrincipalRow(tx, mapped);
      row.created_by = mapped.id;
      remapAttributionPrincipal(row, map);
      insertRow(tx, table, row);
      return;
    }
    case 'skill_imports':
      row.brain_id = context.brainId;
      row.entry_json = importedSkillRecord(text(row, 'entry_json'), map);
      insertRow(tx, table, row);
      return;
    case 'skill_baselines':
      row.brain_id = context.brainId;
      row.created_by = mapImportPrincipal(text(row, 'created_by'), map).id;
      insertRow(tx, table, row);
      return;
    case 'skill_baseline_chunks':
      insertRow(tx, table, row);
      return;
  }
}

function requireImportedKeyframe(write: ReplayedKeyframeWrite, docId: string, seq: number): void {
  if (write.written) return;
  throw new BrainImportRefusedError(
    'invalid-record',
    write.reason === 'gap'
      ? `The history of document ${docId} at sequence ${seq} needs sequence ${write.firstMissingSeq}, which the import has not supplied`
      : `The history of document ${docId} has a gap`,
  );
}

function locatedRefusal(cause: unknown, table: BrainImportTable, recordIndex: number): unknown {
  if (cause instanceof RecordValueProblem) {
    const field = recordFieldOf(table, cause.column);
    return new BrainImportRefusedError(
      'invalid-record',
      `${recordKindOf(table)} record ${recordIndex}: ${field ?? cause.column} ${cause.fault}`,
      field === undefined ? { recordIndex } : { recordIndex, field },
    );
  }
  if (cause instanceof BrainImportRefusedError)
    return cause.locatedAt(
      recordIndex,
      cause.column === undefined ? undefined : recordFieldOf(table, cause.column),
    );
  if (dbErrorCode(cause)?.startsWith('SQLITE_CONSTRAINT'))
    return new BrainImportRefusedError('batch-rejected', constraintRefusal(cause), { recordIndex });
  return cause;
}

function constraintRefusal(cause: unknown): string {
  if (isUniqueViolation(cause))
    return 'This record repeats one the import already supplied: the same ID, or the same name in its folder';
  if (isForeignKeyViolation(cause)) return IMPORT_RECORD_NAMES_UNSUPPLIED;
  return IMPORT_RECORD_BREAKS_A_RULE;
}

export function applyBrainImportBatch(
  tx: BrainTransaction,
  batch: BrainImportBatch,
  context: BrainImportApplyContext,
): number {
  for (const [recordIndex, row] of batch.rows.entries()) {
    try {
      applyRow(tx, batch.table, row, context);
    } catch (cause) {
      throw locatedRefusal(cause, batch.table, recordIndex);
    }
  }
  return batch.rows.length;
}

function assertDocumentLeafFree(
  tx: BrainTransaction,
  documentSlots: Map<string, string>,
  parent: string | null,
  spelling: string,
): void {
  const slot = `${parent ?? ''}\u0000${foldCatalogName(splitDocFileName(spelling).leaf)}`;
  const earlier = documentSlots.get(slot);
  if (earlier === undefined) {
    documentSlots.set(slot, spelling);
    return;
  }
  const folder = importedFolderPath(tx, parent) ?? '';
  throw new BrainImportRefusedError(
    'invalid-record',
    `${escapeNameForDisplay(`${folder}${spelling}`)} and ${escapeNameForDisplay(`${folder}${earlier}`)} have the same name apart from the extension, so the two documents can't share a folder`,
    { reason: 'name-collision', path: `${folder}${earlier}` },
  );
}

function assertImportedNamesDistinct(tx: BrainTransaction, brainId: string): void {
  const entries = tx.query<{ kind: number; parent_folder_id: string | null; spelling: string }>(
    `SELECT 0 AS kind, rowid AS seq, parent_folder_id, name AS spelling FROM folders
      WHERE brain_id = ? AND deleted_at IS NULL
     UNION ALL
     SELECT 1, rowid, parent_folder_id, name FROM docs
      WHERE brain_id = ? AND deleted_at IS NULL
     UNION ALL
     SELECT 2, rowid, parent_folder_id, name FROM assets
      WHERE brain_id = ? AND deleted_at IS NULL
     UNION ALL
     SELECT 3, rowid, parent_folder_id, name FROM symlinks
      WHERE brain_id = ? AND deleted_at IS NULL
     ORDER BY kind, seq`,
    [brainId, brainId, brainId, brainId],
  ).rows;
  const seen = new Map<string, string>();
  const documentSlots = new Map<string, string>();
  for (const { kind, parent_folder_id: parent, spelling } of entries) {
    const slot = `${parent ?? ''}\u0000${portableNameKey(spelling)}`;
    const earlier = seen.get(slot);
    if (earlier === undefined) seen.set(slot, spelling);
    if (earlier === undefined || earlier === spelling) {
      if (kind === 1) assertDocumentLeafFree(tx, documentSlots, parent, spelling);
      continue;
    }
    const folder = importedFolderPath(tx, parent) ?? '';
    throw new BrainImportRefusedError(
      'invalid-record',
      `${folder}${spelling} differs from ${folder}${earlier} only in letter case or Unicode form, so the two can't share a folder`,
      { reason: 'case-clash', path: `${folder}${earlier}` },
    );
  }
}

export function sealBrainImport(
  tx: BrainTransaction,
  context: {
    readonly brainId: string;
    readonly now: number;
    readonly contentRules?: ImportedContentRules;
    readonly preparedPending?: ReadonlyMap<string, PreparedLogPending>;
  },
): { readonly documents: number } {
  if (refusesContent(context)) assertImportedNamesDistinct(tx, context.brainId);
  dropLeftOutCommentThreads(tx);
  const heads = readLiveDocumentLogHeads(tx);
  const prepared: PreparedLogPending[] = [];
  for (const head of heads) {
    const pending = context.preparedPending?.get(head.docId);
    if (pending?.epoch === head.epoch) prepared.push(pending);
    else recomputeLogPending(tx, head.docId, head.epoch);
  }
  applyLogPending(tx, prepared);
  HeadMirrorProjection.enqueueMany(tx, heads, context.now);
  tx.query(
    'UPDATE brains SET namespace_revision = namespace_revision + 1, search_initialized = 0 WHERE brain_id = ?',
    [context.brainId],
  );
  resumeBrainFeedAfterReset(tx);
  return { documents: heads.length };
}

export interface FolderContentTime {
  readonly folder_id: string;
  readonly content_modified_at: number;
}

export function readFolderContentTimes(tx: BrainTransaction): readonly FolderContentTime[] {
  return tx.query<FolderContentTime>('SELECT folder_id, content_modified_at FROM folders').rows;
}

export function restoreFolderContentTimes(
  tx: BrainTransaction,
  times: readonly FolderContentTime[],
): void {
  for (const time of times)
    tx.query('UPDATE folders SET content_modified_at = ? WHERE folder_id = ?', [
      time.content_modified_at,
      time.folder_id,
    ]);
}

export function recountImportedDirectoryChildren(tx: BrainTransaction): void {
  tx.query(
    `UPDATE directory_revisions SET child_count = (
       SELECT (SELECT COUNT(*) FROM folders WHERE parent_folder_id IS p.id AND deleted_at IS NULL) +
              (SELECT COUNT(*) FROM docs WHERE parent_folder_id IS p.id AND deleted_at IS NULL) +
              (SELECT COUNT(*) FROM assets WHERE parent_folder_id IS p.id AND deleted_at IS NULL) +
              (SELECT COUNT(*) FROM symlinks WHERE parent_folder_id IS p.id AND deleted_at IS NULL)
         FROM (SELECT CASE WHEN directory_revisions.parent_folder_key = ? THEN NULL
                      ELSE directory_revisions.parent_folder_key END AS id) p)`,
    [ROOT_PARENT_SENTINEL],
  );
}

export interface DocumentRange {
  readonly after: string;
  readonly through: string;
}

export function writeImportedHeadKeyframes(
  tx: BrainTransaction,
  chargeGrowth?: (bytes: number) => void,
  range?: DocumentRange,
): void {
  const tails = tx.query<{
    doc_id: string;
    epoch: string;
    keyframe_bytes: number | null;
    tail_rows: number;
    tail_bytes: number;
    head_seq: number;
  }>(
    `SELECT d.doc_id AS doc_id, d.current_epoch AS epoch, k.total_bytes AS keyframe_bytes,
            COUNT(*) AS tail_rows, SUM(u.total_bytes) AS tail_bytes,
            ${storedLogHeadSql('d.doc_id', 'd.current_epoch')} AS head_seq
       FROM docs d
       LEFT JOIN doc_keyframes k ON k.doc_id = d.doc_id AND k.epoch = d.current_epoch
        AND k.upto_seq = (SELECT MAX(upto_seq) FROM doc_keyframes
                           WHERE doc_id = d.doc_id AND epoch = d.current_epoch)
       JOIN doc_updates u ON u.doc_id = d.doc_id AND u.epoch = d.current_epoch
        AND u.seq > COALESCE(k.upto_seq, -1)
      WHERE d.deleted_at IS NULL${range === undefined ? '' : ' AND d.doc_id > ? AND d.doc_id <= ?'}
      GROUP BY d.doc_id, d.current_epoch`,
    range === undefined ? [] : [range.after, range.through],
  ).rows;
  for (const tail of tails) {
    const due = keyframeDue({
      rows: Number(tail.tail_rows),
      bytes: Number(tail.tail_bytes),
      keyframeBytes: tail.keyframe_bytes === null ? null : Number(tail.keyframe_bytes),
    });
    if (!due) continue;
    const headSeq = Number(tail.head_seq);
    requireImportedKeyframe(
      writeReplayedKeyframe(tx, parseDocId(tail.doc_id), tail.epoch, headSeq, chargeGrowth),
      tail.doc_id,
      headSeq,
    );
  }
}

const WIPE_ORDER = [
  'skill_imports',
  'comment_messages',
  'comment_threads',
  'doc_keyframe_chunks',
  'doc_keyframes',
  'doc_update_chunks',
  'doc_updates',
  'doc_seal_attempts',
  'doc_prune_attempts',
  'doc_archive_objects',
  'archive_pacing',
  'doc_cleanup',
  'doc_cleanup_schedule',
  'doc_log_state',
  'recent_writes',
  'search_jobs',
  'doc_md_chunks',
  'doc_md_heads',
  'catalog_events',
  'symlinks',
  'lg_mirror_wait',
  'lg_backfill_retry',
  'lg_rename',
  'lg_state',
  'link_resolve_queue',
  'link_resolve_pending',
  'lg_edge',
  'lg_ext',
  'lg_dep',
  'lg_tag',
  'lg_doc',
  'docs',
  'folders',
  'directory_revisions',
] as const;

export function wipeBrainImport(tx: BrainTransaction, context: { readonly brainId: string }): void {
  pauseBrainFeedStamping(tx);
  tx.wrote('document');
  tx.wrote('document-head');
  tx.wrote('folder');
  tx.wrote('search-job');
  tx.wrote('link-index');
  tx.query('DELETE FROM skill_baselines');
  for (const table of WIPE_ORDER) tx.query(`DELETE FROM ${table}`);
  tx.query('DELETE FROM principals WHERE source = ?', [IMPORTED_CONTRIBUTOR_SOURCE]);
  tx.query(
    'UPDATE brains SET namespace_revision = namespace_revision + 1, search_initialized = 0 WHERE brain_id = ?',
    [context.brainId],
  );
  resumeBrainFeedAfterReset(tx);
}
