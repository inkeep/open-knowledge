import { namespaceSortExtension, type StoredAssetScanVerdict } from '@inkeep/openknowledge-core';
import { rewriteCommentFileLinks } from '@inkeep/openknowledge-core/comments-api';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import type {
  AssetTombstone,
  CatalogSessionEvent,
  DocDeleteEntry,
  DocFileSuffix,
  DocId,
  DocMutationAttribution,
  DocRestoreRefusal,
  DocRestoreState,
  DocTombstone,
} from '@inkeep/openknowledge-server/storage-runtime';
import { foldCatalogName, parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { hashCommentBody, PRESERVE_ORIGINAL_BODY_HASH } from '../../comment-body.ts';
import type { BrainTransaction } from '../../db/open.ts';
import type { AssetDigestKind, CatalogEventOp, SymlinkTargetKind } from '../../db/schema.ts';
import { lowerEraseSchedule } from '../../doclog/cleanup-purged.ts';
import {
  docHasCleanupJob,
  RestoreArchivedError,
  restorableUntil,
  restoreRefusedAsArchived,
} from '../../doclog/cleanup-restore.ts';
import { EMPTY_LOG_HEAD } from '../../doclog/log-state.ts';
import { recomputeLogPending, suspendLogPending } from '../../doclog/pending.ts';
import { writerColumns } from '../../doclog/writer-columns.ts';
import {
  rebuildDirectoryRevision,
  recordNamespaceContentChange,
  recordNamespaceCreate,
  recordNamespaceDelete,
  recordNamespaceRename,
} from '../../namespace/revisions.ts';
import { namespaceSortMetadata } from '../../namespace/sort-key.ts';
import type { RebuildGuard } from '../../persistence/rebuild-guard.ts';
import { readStoredHeadInTransaction } from '../../persistence/stored-head-read.ts';
import { type AssetRecordRef, assetStoredLeafOf } from '../asset-records.ts';
import type { AssetRowInput, FolderRowInput } from '../namespace-replica.ts';
import { docFileSuffix } from './names.ts';

export interface CatalogObserver {
  docsMoved?(conn: BrainTransaction, docIds: readonly string[]): void;
  docsCataloged?(conn: BrainTransaction, docIds: readonly string[]): void;
  filesCataloged?(conn: BrainTransaction, contentRootRelativePaths: readonly string[]): void;
  linksCataloged?(conn: BrainTransaction, linkPaths: readonly string[]): void;
  docsRevived?(conn: BrainTransaction, docIds: readonly string[]): void;
  docKindChanged?(conn: BrainTransaction, docId: string): void;
  removed?(conn: BrainTransaction): void;
  settled?(conn: BrainTransaction): void;
}

export interface CatalogContext {
  readonly brainId: string;
  readonly rebuildGuard?: RebuildGuard;
  readonly deletedDocCleanup?: true;
  now(): number;
  readonly observer?: CatalogObserver;
}

function pathUpFrom(
  table: 'assets' | 'folders' | 'symlinks',
  idColumn: 'asset_id' | 'folder_id' | 'symlink_id',
): string {
  return `WITH RECURSIVE up(folder_id, path, depth) AS (
    SELECT parent_folder_id, name, 0 FROM ${table} WHERE ${idColumn} = $1 AND brain_id = $2
    UNION ALL
    SELECT f.parent_folder_id, f.name || '/' || up.path, up.depth + 1
      FROM folders f JOIN up ON f.folder_id = up.folder_id
     WHERE up.depth < 1024
  ) SELECT path FROM up WHERE folder_id IS NULL`;
}

const ASSET_PATH_SQL = pathUpFrom('assets', 'asset_id');
const FOLDER_PATH_SQL = pathUpFrom('folders', 'folder_id');
const SYMLINK_PATH_SQL = pathUpFrom('symlinks', 'symlink_id');

function symlinkPaths(ctx: CatalogContext, conn: BrainTransaction, symlinkId: string): string[] {
  return ctx.observer?.linksCataloged ? catalogPath(ctx, conn, SYMLINK_PATH_SQL, symlinkId) : [];
}

function forgetCopiesUnderLink(
  ctx: CatalogContext,
  conn: BrainTransaction,
  symlinkId: string,
): number {
  const [path] = catalogPath(ctx, conn, SYMLINK_PATH_SQL, symlinkId);
  if (path === undefined) return 0;
  return conn.query(
    `DELETE FROM skill_copy_placements
      WHERE brain_id = $1 AND (copy_path = $2 OR substr(copy_path, 1, length($2) + 1) = $2 || '/')
      RETURNING copy_path`,
    [ctx.brainId, path],
  ).rows.length;
}

function reportCatalogedLinks(
  ctx: CatalogContext,
  conn: BrainTransaction,
  linkPaths: readonly string[],
): void {
  if (linkPaths.length > 0) ctx.observer?.linksCataloged?.(conn, linkPaths);
}

function catalogPath(
  ctx: CatalogContext,
  conn: BrainTransaction,
  sql: string,
  id: string,
): string[] {
  const path = conn.query<{ path: string }>(sql, [id, ctx.brainId]).rows[0]?.path;
  return path === undefined ? [] : [path];
}

function assetPaths(ctx: CatalogContext, conn: BrainTransaction, assetId: string): string[] {
  return ctx.observer?.filesCataloged ? catalogPath(ctx, conn, ASSET_PATH_SQL, assetId) : [];
}

function filePathsUnder(ctx: CatalogContext, conn: BrainTransaction, folderId: string): string[] {
  if (!ctx.observer?.filesCataloged) return [];
  const [folder] = catalogPath(ctx, conn, FOLDER_PATH_SQL, folderId);
  if (folder === undefined) return [];
  return sqlLiveAssetsUnder(ctx, conn, folderId).map((asset) => `${folder}/${asset.relPath}`);
}

function reportCatalogedFiles(
  ctx: CatalogContext,
  conn: BrainTransaction,
  contentRootRelativePaths: readonly string[],
): void {
  if (contentRootRelativePaths.length > 0)
    ctx.observer?.filesCataloged?.(conn, contentRootRelativePaths);
}

function noteKindChange(
  ctx: CatalogContext,
  conn: BrainTransaction,
  docId: string,
  before: string | undefined,
  after: DocFileSuffix,
): void {
  if (before !== undefined && (docFileSuffix(before) === '') !== (after === ''))
    ctx.observer?.docKindChanged?.(conn, docId);
}

function vacatedNameStamp(ctx: CatalogContext, conn: BrainTransaction): number {
  const latest = conn.query<{ latest: number | null }>(
    `SELECT MAX(actor_timestamp) AS latest FROM catalog_events
      WHERE brain_id = $1 AND doc_id IS NOT NULL AND op IN ('rename', 'delete')`,
    [ctx.brainId],
  ).rows[0]?.latest;
  const now = ctx.now();
  return latest === null || latest === undefined ? now : Math.max(now, latest + 1);
}

export interface CatalogNameHolder {
  readonly docId: DocId;
  readonly epoch: string;
  readonly deletedAs?: DocumentPath;
}

function latestVacatingEvent<Row>(
  conn: BrainTransaction,
  match: 'brain_id = $1 AND from_name = $2' | 'doc_id = $1',
  params: readonly string[],
  select: string,
): Row | undefined {
  return conn.query<Row>(
    `SELECT ${select} FROM catalog_events
      WHERE ${match} AND doc_id IS NOT NULL AND op IN ('rename', 'delete')
      ORDER BY actor_timestamp DESC, rowid DESC
      LIMIT 1`,
    params,
  ).rows[0];
}

export function sqlNameHolder(
  conn: BrainTransaction,
  brainId: string,
  name: DocumentPath,
  now: number,
): CatalogNameHolder | undefined {
  const held = latestVacatingEvent<{ doc_id: string }>(
    conn,
    'brain_id = $1 AND from_name = $2',
    [brainId, name],
    'doc_id',
  );
  if (held === undefined) return undefined;
  return sqlIdHolder(conn, brainId, parseDocId(held.doc_id), now, name);
}

export function sqlIdHolder(
  conn: BrainTransaction,
  brainId: string,
  docId: DocId,
  now: number,
  lastName?: DocumentPath,
): CatalogNameHolder | undefined {
  const doc = conn.query<{
    current_epoch: string;
    deleted_at: number | null;
    restorable_until: number | null;
  }>(
    'SELECT current_epoch, deleted_at, restorable_until FROM docs WHERE doc_id = $1 AND brain_id = $2',
    [docId, brainId],
  ).rows[0];
  if (doc === undefined) return undefined;
  if (doc.deleted_at === null) return { docId, epoch: doc.current_epoch };
  const inCloudTrash = doc.restorable_until !== null && doc.restorable_until > now;
  if (!inCloudTrash) return undefined;
  const last = latestVacatingEvent<{
    op: CatalogEventOp;
    from_name: string;
    to_name: string | null;
  }>(conn, 'doc_id = $1', [docId], 'op, from_name, to_name');
  const deletedAs = last?.op === 'delete' ? last.from_name : (last?.to_name ?? lastName);
  return deletedAs === undefined
    ? undefined
    : { docId, epoch: doc.current_epoch, deletedAs: storedDocumentPath(deletedAs) };
}

export interface CarriedDocMove {
  readonly docId: DocId;
  readonly from: string;
  readonly to: string;
}

export function sqlRecordSubtreeDocRenames(
  ctx: CatalogContext,
  conn: BrainTransaction,
  input: {
    readonly folderId: string;
    readonly moves: readonly CarriedDocMove[];
    readonly attribution: DocMutationAttribution;
  },
): void {
  if (input.moves.length === 0) return;
  const timestamp = vacatedNameStamp(ctx, conn);
  for (const move of input.moves)
    insertCatalogEvent(ctx, conn, {
      docId: move.docId,
      folderId: input.folderId,
      op: 'rename',
      fromName: move.from,
      toName: move.to,
      attribution: input.attribution,
      timestamp,
    });
}

function restorableUntilOf(deletedAt: number, trashLifetimeMs: number | null): number | null {
  return trashLifetimeMs === null ? null : deletedAt + trashLifetimeMs;
}

function subtreeDeletionTime(
  ctx: CatalogContext,
  conn: BrainTransaction,
  folderId: string,
): number {
  const latest = conn.query<{ latest: number | null }>(
    `WITH RECURSIVE subtree(folder_id) AS (
       SELECT folder_id FROM folders WHERE folder_id = $1 AND brain_id = $2 AND deleted_at IS NULL
       UNION ALL
       SELECT f.folder_id FROM folders f JOIN subtree s ON f.parent_folder_id = s.folder_id
       WHERE f.brain_id = $2 AND f.deleted_at IS NULL
     )
     SELECT MAX(deleted_at) AS latest FROM (
       SELECT deleted_at FROM docs
        WHERE brain_id = $2 AND parent_folder_id IN (SELECT folder_id FROM subtree)
       UNION ALL
       SELECT deleted_at FROM assets
        WHERE brain_id = $2 AND parent_folder_id IN (SELECT folder_id FROM subtree)
       UNION ALL
       SELECT deleted_at FROM symlinks
        WHERE brain_id = $2 AND parent_folder_id IN (SELECT folder_id FROM subtree)
       UNION ALL
       SELECT deleted_at FROM folders
        WHERE brain_id = $2 AND parent_folder_id IN (SELECT folder_id FROM subtree)
     )`,
    [folderId, ctx.brainId],
  ).rows[0]?.latest;
  const now = ctx.now();
  return latest === null || latest === undefined ? now : Math.max(now, latest + 1);
}

const TRASHED_UNDER = `WITH RECURSIVE subtree(folder_id) AS (
  SELECT folder_id FROM folders WHERE folder_id = $1 AND brain_id = $2 AND deleted_at = $3
  UNION ALL
  SELECT f.folder_id FROM folders f JOIN subtree s ON f.parent_folder_id = s.folder_id
   WHERE f.brain_id = $2 AND f.deleted_at IS NOT NULL
)`;

export function sqlEndTrashEntriesUnder(
  ctx: CatalogContext,
  conn: BrainTransaction,
  folder: { readonly folderId: string; readonly deletedAt: number },
  now: number,
): void {
  const args = [folder.folderId, ctx.brainId, folder.deletedAt, now];
  conn.query(
    `${TRASHED_UNDER} UPDATE folders SET restorable_until = $4
      WHERE folder_id IN (SELECT folder_id FROM subtree) AND restorable_until > $4`,
    args,
  );
  for (const table of ['docs', 'assets'])
    conn.query(
      `${TRASHED_UNDER} UPDATE ${table} SET restorable_until = $4
        WHERE brain_id = $2 AND deleted_at IS NOT NULL AND restorable_until > $4
          AND parent_folder_id IN (SELECT folder_id FROM subtree)`,
      args,
    );
}

export function sqlDeleteSubtree(
  ctx: CatalogContext,
  conn: BrainTransaction,
  folderId: string,
  name: string,
  attribution: DocMutationAttribution,
  trashLifetimeMs: number | null,
): DocDeleteEntry[] {
  conn.wrote('document');
  conn.wrote('folder');
  conn.wrote('asset');
  const deletedAt = subtreeDeletionTime(ctx, conn, folderId);
  const restorableUntil = restorableUntilOf(deletedAt, trashLifetimeMs);
  lowerEraseSchedule(conn, ctx.brainId, { deletedAt, restorableUntil });
  const source = conn.query<{ parent_folder_id: string | null }>(
    'SELECT parent_folder_id FROM folders WHERE folder_id = $1 AND brain_id = $2 AND deleted_at IS NULL',
    [folderId, ctx.brainId],
  ).rows[0];
  if (source === undefined)
    throw new Error(`Folder disappeared before subtree deletion: ${folderId}`);
  const removedFiles = filePathsUnder(ctx, conn, folderId);
  const removedFolders = conn.query<{ folder_id: string }>(
    `WITH RECURSIVE subtree(folder_id) AS (
       SELECT folder_id FROM folders WHERE folder_id = $1 AND brain_id = $2 AND deleted_at IS NULL
       UNION ALL
       SELECT f.folder_id FROM folders f JOIN subtree s ON f.parent_folder_id = s.folder_id
       WHERE f.brain_id = $2 AND f.deleted_at IS NULL
     ) SELECT folder_id FROM subtree`,
    [folderId, ctx.brainId],
  ).rows;
  const removed = conn.query<{ doc_id: string; current_epoch: string; rel_path: string }>(
    `WITH RECURSIVE subtree AS (
         SELECT folder_id, '' AS rel_path
           FROM folders
          WHERE folder_id = $1 AND brain_id = $2 AND deleted_at IS NULL
         UNION ALL
         SELECT f.folder_id,
                CASE WHEN s.rel_path = '' THEN f.name
                     ELSE s.rel_path || '/' || f.name END
           FROM folders f
           JOIN subtree s ON f.parent_folder_id = s.folder_id
          WHERE f.brain_id = $2 AND f.deleted_at IS NULL
       )
       SELECT d.doc_id, d.current_epoch,
              CASE WHEN s.rel_path = '' THEN d.name
                   ELSE s.rel_path || '/' || d.name END AS rel_path
         FROM docs d
         JOIN subtree s ON d.parent_folder_id = s.folder_id
        WHERE d.brain_id = $2 AND d.deleted_at IS NULL`,
    [folderId, ctx.brainId],
  );
  conn.query(
    `UPDATE docs
          SET deleted_at = $1, restorable_until = $4, updated_at = $1,
              path_revision = path_revision + 1
        WHERE brain_id = $2
          AND deleted_at IS NULL
          AND parent_folder_id IN (
            WITH RECURSIVE subtree AS (
              SELECT folder_id
                FROM folders
               WHERE folder_id = $3 AND brain_id = $2 AND deleted_at IS NULL
              UNION ALL
              SELECT f.folder_id
                FROM folders f
                JOIN subtree s ON f.parent_folder_id = s.folder_id
               WHERE f.brain_id = $2 AND f.deleted_at IS NULL
            )
            SELECT folder_id FROM subtree
          )`,
    [deletedAt, ctx.brainId, folderId, restorableUntil],
  );
  for (const doc of removed.rows) suspendLogPending(conn, parseDocId(doc.doc_id));
  for (const folder of removedFolders) {
    conn.query('DELETE FROM directory_revisions WHERE parent_folder_key = ?', [folder.folder_id]);
  }
  recordNamespaceDelete(conn, {
    brainId: ctx.brainId,
    parentFolderId: source.parent_folder_id,
    timestamp: deletedAt,
  });
  conn.query(
    `UPDATE assets
          SET deleted_at = $1, restorable_until = $4, updated_at = $1,
              path_revision = path_revision + 1
        WHERE brain_id = $2
          AND deleted_at IS NULL
          AND parent_folder_id IN (
            WITH RECURSIVE subtree AS (
              SELECT folder_id
                FROM folders
               WHERE folder_id = $3 AND brain_id = $2 AND deleted_at IS NULL
              UNION ALL
              SELECT f.folder_id
                FROM folders f
                JOIN subtree s ON f.parent_folder_id = s.folder_id
               WHERE f.brain_id = $2 AND f.deleted_at IS NULL
            )
            SELECT folder_id FROM subtree
          )`,
    [deletedAt, ctx.brainId, folderId, restorableUntil],
  );
  conn.query(
    `UPDATE symlinks
          SET deleted_at = $1, updated_at = $1
        WHERE brain_id = $2
          AND deleted_at IS NULL
          AND parent_folder_id IN (
            WITH RECURSIVE subtree AS (
              SELECT folder_id
                FROM folders
               WHERE folder_id = $3 AND brain_id = $2 AND deleted_at IS NULL
              UNION ALL
              SELECT f.folder_id
                FROM folders f
                JOIN subtree s ON f.parent_folder_id = s.folder_id
               WHERE f.brain_id = $2 AND f.deleted_at IS NULL
            )
            SELECT folder_id FROM subtree
          )`,
    [deletedAt, ctx.brainId, folderId],
  );
  conn.query(
    `UPDATE folders
          SET deleted_at = $1, restorable_until = $4, updated_at = $1
        WHERE brain_id = $2
          AND folder_id IN (
            WITH RECURSIVE subtree AS (
              SELECT folder_id
                FROM folders
               WHERE folder_id = $3 AND brain_id = $2 AND deleted_at IS NULL
              UNION ALL
              SELECT f.folder_id
                FROM folders f
                JOIN subtree s ON f.parent_folder_id = s.folder_id
               WHERE f.brain_id = $2 AND f.deleted_at IS NULL
            )
            SELECT folder_id FROM subtree
          )`,
    [deletedAt, ctx.brainId, folderId, restorableUntil],
  );
  if (restorableUntil === null)
    sqlEndTrashEntriesUnder(ctx, conn, { folderId, deletedAt }, deletedAt);
  ctx.observer?.removed?.(conn);
  ctx.observer?.docsCataloged?.(
    conn,
    removed.rows.map((row) => row.doc_id),
  );
  reportCatalogedFiles(ctx, conn, removedFiles);
  insertCatalogEvent(ctx, conn, {
    docId: null,
    folderId,
    op: 'delete',
    fromName: name,
    toName: null,
    attribution,
  });
  const deleted = removed.rows.map((row) => ({
    id: parseDocId(row.doc_id),
    path: storedDocumentPath(`${name}/${row.rel_path}`),
    epoch: row.current_epoch,
  }));
  if (deleted.length > 0) {
    const timestamp = vacatedNameStamp(ctx, conn);
    for (const doc of deleted)
      insertCatalogEvent(ctx, conn, {
        docId: doc.id,
        folderId,
        op: 'delete',
        fromName: doc.path,
        toName: null,
        attribution,
        timestamp,
      });
  }
  return deleted;
}

export function sqlLiveAssetsUnder(
  ctx: CatalogContext,
  conn: BrainTransaction,
  folderId: string,
): { readonly assetId: string; readonly relPath: string }[] {
  return conn.query<{ assetId: string; relPath: string }>(
    `WITH RECURSIVE subtree AS (
         SELECT folder_id, '' AS rel_path
           FROM folders
          WHERE folder_id = $1 AND brain_id = $2 AND deleted_at IS NULL
         UNION ALL
         SELECT f.folder_id,
                CASE WHEN s.rel_path = '' THEN f.name
                     ELSE s.rel_path || '/' || f.name END
           FROM folders f
           JOIN subtree s ON f.parent_folder_id = s.folder_id
          WHERE f.brain_id = $2 AND f.deleted_at IS NULL
       )
       SELECT a.asset_id AS "assetId",
              CASE WHEN s.rel_path = '' THEN a.name
                   ELSE s.rel_path || '/' || a.name END AS "relPath"
         FROM assets a
         JOIN subtree s ON a.parent_folder_id = s.folder_id
        WHERE a.brain_id = $2 AND a.deleted_at IS NULL
        ORDER BY "relPath"`,
    [folderId, ctx.brainId],
  ).rows;
}

export function sqlDeleteDoc(
  ctx: CatalogContext,
  conn: BrainTransaction,
  id: DocId,
  name: DocumentPath | undefined,
  attribution: DocMutationAttribution | undefined,
  trashLifetimeMs: number | null,
  assertContent?: (content: string) => void,
): string {
  conn.wrote('document');
  const deletedAt = ctx.now();
  const source = conn.query<{ parent_folder_id: string | null; current_epoch: string }>(
    'SELECT parent_folder_id, current_epoch FROM docs WHERE doc_id = $1 AND brain_id = $2 AND deleted_at IS NULL',
    [id, ctx.brainId],
  ).rows[0];
  if (source === undefined) throw new Error(`Document disappeared before deletion: ${id}`);
  assertContent?.(
    readStoredHeadInTransaction(conn, id, source.current_epoch, undefined, ctx.rebuildGuard)
      .content,
  );
  conn.query(
    `UPDATE docs SET deleted_at = $1, restorable_until = $4, updated_at = $1,
       path_revision = path_revision + 1
       WHERE doc_id = $2 AND brain_id = $3`,
    [deletedAt, id, ctx.brainId, restorableUntilOf(deletedAt, trashLifetimeMs)],
  );
  suspendLogPending(conn, id);
  ctx.observer?.removed?.(conn);
  ctx.observer?.docsCataloged?.(conn, [id]);
  recordNamespaceDelete(conn, {
    brainId: ctx.brainId,
    parentFolderId: source.parent_folder_id,
    timestamp: deletedAt,
  });
  if (name !== undefined && attribution !== undefined)
    insertCatalogEvent(ctx, conn, {
      docId: id,
      folderId: null,
      op: 'delete',
      fromName: name,
      toName: null,
      attribution,
      timestamp: vacatedNameStamp(ctx, conn),
    });
  return source.current_epoch;
}

function resumeLogPending(conn: BrainTransaction, id: DocId, now: number): void {
  const row = conn.query<{ current_epoch: string }>(
    'SELECT current_epoch FROM docs WHERE doc_id = $1',
    [id],
  ).rows[0];
  if (row !== undefined) recomputeLogPending(conn, id, row.current_epoch, now);
}

function undeleteDoc(
  ctx: CatalogContext,
  conn: BrainTransaction,
  id: DocId,
  parentFolderId: string | null,
  restoredAt: number,
): void {
  conn.wrote('document');
  conn.query(
    `UPDATE docs SET deleted_at = NULL, restorable_until = NULL, updated_at = $1,
       path_revision = path_revision + 1 WHERE doc_id = $2`,
    [restoredAt, id],
  );
  resumeLogPending(conn, id, restoredAt);
  ctx.observer?.docsCataloged?.(conn, [id]);
  ctx.observer?.docsRevived?.(conn, [id]);
  recordNamespaceCreate(conn, {
    brainId: ctx.brainId,
    parentFolderId,
    timestamp: restoredAt,
  });
}

export interface DeletedDocRow {
  readonly id: DocId;
  readonly deletedAt: number;
  readonly currentEpoch: string;
  readonly createdAt: number;
}

interface DeletedDocQueryRow {
  readonly doc_id: string;
  readonly deleted_at: number;
  readonly current_epoch: string;
  readonly created_at: number;
}

function deletedDocRowOf(row: DeletedDocQueryRow | undefined): DeletedDocRow | undefined {
  return row === undefined
    ? undefined
    : {
        id: parseDocId(row.doc_id),
        deletedAt: row.deleted_at,
        currentEpoch: row.current_epoch,
        createdAt: Number(row.created_at),
      };
}

export function sqlDeletedDoc(
  ctx: CatalogContext,
  conn: BrainTransaction,
  id: DocId,
): DeletedDocRow | undefined {
  return deletedDocRowOf(
    conn.query<DeletedDocQueryRow>(
      `SELECT doc_id, deleted_at, current_epoch, created_at FROM docs
         WHERE doc_id = $1 AND brain_id = $2 AND deleted_at IS NOT NULL`,
      [id, ctx.brainId],
    ).rows[0],
  );
}

export function sqlCatalogEventsOfSession(
  ctx: CatalogContext,
  conn: BrainTransaction,
  session: string,
): CatalogSessionEvent[] {
  return conn
    .query<{
      op: CatalogEventOp;
      doc_id: string | null;
      asset_id: string | null;
      from_name: string | null;
      to_name: string | null;
    }>(
      `SELECT op, doc_id, asset_id, from_name, to_name FROM catalog_events
         WHERE brain_id = $1 AND session = $2
         ORDER BY created_at, rowid`,
      [ctx.brainId, session],
    )
    .rows.map((row) => ({
      op: row.op,
      docId: row.doc_id === null ? null : parseDocId(row.doc_id),
      assetId: row.asset_id,
      fromName: row.from_name,
      toName: row.to_name,
    }));
}

export function sqlReviveDocAt(
  ctx: CatalogContext,
  conn: BrainTransaction,
  deleted: DeletedDocRow,
  plan: {
    readonly parentFolderId: string | null;
    readonly leaf: string;
    readonly path: DocumentPath;
    readonly attribution: DocMutationAttribution;
  },
): void {
  conn.wrote('document');
  const fileName = plan.leaf;
  const sort = namespaceSortMetadata(fileName);
  const revivedAt = ctx.now();
  const before = conn.query<{ name: string }>(
    'SELECT name FROM docs WHERE doc_id = $1 AND brain_id = $2',
    [deleted.id, ctx.brainId],
  ).rows[0]?.name;
  const revived = conn.query(
    // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- a revived document is never executable
    `UPDATE docs SET deleted_at = NULL, restorable_until = NULL, executable = 0,
       parent_folder_id = $1, name = $2,
       name_fold = $3, sort_extension = $4, sort_key = $5, sort_unicode_key = $6,
       sort_upper_rank = $7, sort_lower_rank = $8, updated_at = $9,
       path_revision = path_revision + 1
       WHERE doc_id = $10 AND brain_id = $11 AND deleted_at = $12`,
    [
      plan.parentFolderId,
      fileName,
      foldCatalogName(fileName),
      namespaceSortExtension(fileName),
      sort.defaultKey,
      sort.unicodeKey,
      sort.upperRank,
      sort.lowerRank,
      revivedAt,
      deleted.id,
      ctx.brainId,
      deleted.deletedAt,
    ],
  );
  if (revived.rowCount === 0)
    throw new Error(`Deleted document changed before it was revived: ${deleted.id}`);
  resumeLogPending(conn, deleted.id, revivedAt);
  noteKindChange(ctx, conn, deleted.id, before, docFileSuffix(plan.leaf));
  ctx.observer?.docsMoved?.(conn, [deleted.id]);
  ctx.observer?.docsCataloged?.(conn, [deleted.id]);
  ctx.observer?.docsRevived?.(conn, [deleted.id]);
  recordNamespaceCreate(conn, {
    brainId: ctx.brainId,
    parentFolderId: plan.parentFolderId,
    timestamp: revivedAt,
  });
  insertCatalogEvent(ctx, conn, {
    docId: deleted.id,
    folderId: null,
    op: 'restore',
    fromName: null,
    toName: plan.path,
    attribution: plan.attribution,
  });
}

function archivedRestore(
  ctx: CatalogContext,
  deadline: { readonly deletedAt: number; readonly restorableUntil: number | null },
  now: number,
  hasCleanupJob: () => boolean,
): boolean {
  return restoreRefusedAsArchived({
    deletedDocCleanup: ctx.deletedDocCleanup === true,
    restorableUntil: restorableUntil(deadline),
    now,
    hasCleanupJob,
  });
}

export function sqlDocRestoreRefusedAsArchived(
  ctx: CatalogContext,
  conn: BrainTransaction,
  deleted: Pick<DeletedDocRow, 'id' | 'deletedAt'>,
  now: number = ctx.now(),
): boolean {
  const until = conn.query<{ restorable_until: number | null }>(
    'SELECT restorable_until FROM docs WHERE doc_id = $1 AND brain_id = $2',
    [deleted.id, ctx.brainId],
  ).rows[0]?.restorable_until;
  return archivedRestore(
    ctx,
    { deletedAt: deleted.deletedAt, restorableUntil: until ?? null },
    now,
    () => docHasCleanupJob(conn, deleted.id),
  );
}

export function sqlRestoreDoc(ctx: CatalogContext, conn: BrainTransaction, id: DocId): void {
  const source = conn.query<{ parent_folder_id: string | null; deleted_at: number }>(
    'SELECT parent_folder_id, deleted_at FROM docs WHERE doc_id = $1 AND brain_id = $2 AND deleted_at IS NOT NULL',
    [id, ctx.brainId],
  ).rows[0];
  if (source === undefined) throw new Error(`Deleted document disappeared before restore: ${id}`);
  const now = ctx.now();
  if (sqlDocRestoreRefusedAsArchived(ctx, conn, { id, deletedAt: source.deleted_at }, now))
    throw new RestoreArchivedError(id);
  undeleteDoc(ctx, conn, id, source.parent_folder_id, now);
}

export type TombstoneRestoreOutcome =
  | { readonly ok: true; readonly docIds: readonly DocId[]; readonly state: DocRestoreState }
  | { readonly ok: false; readonly reason: Exclude<DocRestoreRefusal, 'duplicate'> };

function liveParent(
  ctx: CatalogContext,
  conn: BrainTransaction,
  parentFolderId: string | null,
): boolean {
  if (parentFolderId === null) return true;
  return (
    conn.query(
      'SELECT 1 FROM folders WHERE folder_id = $1 AND brain_id = $2 AND deleted_at IS NULL',
      [parentFolderId, ctx.brainId],
    ).rows.length === 1
  );
}

interface TombstonedRow {
  readonly parent_folder_id: string | null;
  readonly deleted_at: number | null;
}

function liveDocsUnder(
  ctx: CatalogContext,
  conn: BrainTransaction,
  folderId: string,
): readonly DocId[] {
  return conn
    .query<{ doc_id: string }>(
      `WITH RECURSIVE subtree(folder_id) AS (
        SELECT folder_id FROM folders WHERE folder_id = $1 AND brain_id = $2 AND deleted_at IS NULL
        UNION ALL
        SELECT f.folder_id FROM folders f JOIN subtree s ON f.parent_folder_id = s.folder_id
        WHERE f.brain_id = $2 AND f.deleted_at IS NULL
      )
      SELECT doc_id FROM docs
        WHERE brain_id = $2 AND deleted_at IS NULL
          AND parent_folder_id IN (SELECT folder_id FROM subtree)`,
      [folderId, ctx.brainId],
    )
    .rows.map((row) => parseDocId(row.doc_id));
}

export const TOMBSTONED_SUBTREE = `WITH RECURSIVE subtree(folder_id) AS (
  SELECT folder_id FROM folders WHERE folder_id = $1 AND brain_id = $2 AND deleted_at = $3
  UNION ALL
  SELECT f.folder_id FROM folders f JOIN subtree s ON f.parent_folder_id = s.folder_id
  WHERE f.brain_id = $2 AND f.deleted_at = $3
)`;

function subtreeRestoreRefusedAsArchived(
  ctx: CatalogContext,
  conn: BrainTransaction,
  args: readonly [string, string, number],
  restoredAt: number,
): boolean {
  const until = conn.query<{ until: number | null }>(
    `${TOMBSTONED_SUBTREE} SELECT MAX(restorable_until) AS until FROM (
       SELECT restorable_until FROM folders
        WHERE folder_id IN (SELECT folder_id FROM subtree) AND deleted_at = $3
       UNION ALL
       SELECT restorable_until FROM docs
        WHERE brain_id = $2 AND deleted_at = $3
          AND parent_folder_id IN (SELECT folder_id FROM subtree)
     )`,
    [...args],
  ).rows[0]?.until;
  return archivedRestore(
    ctx,
    { deletedAt: args[2], restorableUntil: until ?? null },
    restoredAt,
    () =>
      conn.query(
        `${TOMBSTONED_SUBTREE} SELECT 1 FROM doc_cleanup c JOIN docs d ON d.doc_id = c.doc_id
          WHERE d.brain_id = $2 AND d.deleted_at = $3
            AND d.parent_folder_id IN (SELECT folder_id FROM subtree)
          LIMIT 1`,
        [...args],
      ).rows.length > 0,
  );
}

function undeleteSubtreeRows(
  ctx: CatalogContext,
  conn: BrainTransaction,
  args: readonly [string, string, number],
  restoredAt: number,
): DocId[] {
  const folderIds = conn
    .query<{ folder_id: string }>(`${TOMBSTONED_SUBTREE} SELECT folder_id FROM subtree`, [...args])
    .rows.map((row) => row.folder_id);
  const docIds = conn
    .query<{ doc_id: string }>(
      `${TOMBSTONED_SUBTREE} SELECT doc_id FROM docs
        WHERE brain_id = $2 AND deleted_at = $3
          AND parent_folder_id IN (SELECT folder_id FROM subtree)`,
      [...args],
    )
    .rows.map((row) => parseDocId(row.doc_id));
  for (const table of ['docs', 'assets'] as const) {
    conn.query(
      `${TOMBSTONED_SUBTREE} UPDATE ${table}
          SET deleted_at = NULL, restorable_until = NULL, updated_at = $4,
              path_revision = path_revision + 1
        WHERE brain_id = $2 AND deleted_at = $3
          AND parent_folder_id IN (SELECT folder_id FROM subtree)`,
      [...args, restoredAt],
    );
  }
  conn.query(
    `${TOMBSTONED_SUBTREE} UPDATE symlinks SET deleted_at = NULL, updated_at = $4
      WHERE brain_id = $2 AND deleted_at = $3
        AND parent_folder_id IN (SELECT folder_id FROM subtree)`,
    [...args, restoredAt],
  );
  for (const docId of docIds) resumeLogPending(conn, docId, restoredAt);
  conn.query(
    `${TOMBSTONED_SUBTREE} UPDATE folders SET deleted_at = NULL, restorable_until = NULL, updated_at = $4
      WHERE folder_id IN (SELECT folder_id FROM subtree) AND deleted_at = $3`,
    [...args, restoredAt],
  );
  ctx.observer?.docsCataloged?.(conn, docIds);
  reportCatalogedFiles(ctx, conn, filePathsUnder(ctx, conn, args[0]));
  ctx.observer?.docsRevived?.(conn, docIds);
  for (const folderId of folderIds) rebuildDirectoryRevision(conn, folderId, restoredAt);
  return docIds;
}

export function sqlMoveTombstone(
  ctx: CatalogContext,
  conn: BrainTransaction,
  row: {
    readonly table: 'assets' | 'folders';
    readonly id: string;
    readonly deletedAt: number;
    readonly parentFolderId: string | null;
  },
): void {
  const idColumn = row.table === 'assets' ? 'asset_id' : 'folder_id';
  const moved = conn.query(
    `UPDATE ${row.table} SET parent_folder_id = $1
     WHERE ${idColumn} = $2 AND brain_id = $3 AND deleted_at = $4`,
    [row.parentFolderId, row.id, ctx.brainId, row.deletedAt],
  );
  if (moved.rowCount === 0) throw new Error(`Deleted row changed before it was moved: ${row.id}`);
}

export class RestoreNameTakenError extends Error {
  constructor() {
    super('Another item in the folder already holds this name');
    this.name = 'RestoreNameTakenError';
  }
}

export function sqlRestoreTombstone(
  ctx: CatalogContext,
  conn: BrainTransaction,
  tombstone: DocTombstone,
  name: string,
  attribution: DocMutationAttribution,
  nameTaken: () => boolean,
): TombstoneRestoreOutcome {
  conn.wrote('document');
  conn.wrote('folder');
  conn.wrote('asset');
  const restoredAt = ctx.now();
  if (tombstone.scope === 'doc') {
    const source = conn.query<TombstonedRow>(
      'SELECT parent_folder_id, deleted_at FROM docs WHERE doc_id = $1 AND brain_id = $2',
      [tombstone.id, ctx.brainId],
    ).rows[0];
    if (source?.deleted_at === null)
      return { ok: true, docIds: [tombstone.id], state: 'already-live' };
    if (source?.deleted_at !== tombstone.deletedAt) return { ok: false, reason: 'stale' };
    if (!liveParent(ctx, conn, source.parent_folder_id))
      return { ok: false, reason: 'parent-deleted' };
    if (
      sqlDocRestoreRefusedAsArchived(
        ctx,
        conn,
        { id: tombstone.id, deletedAt: tombstone.deletedAt },
        restoredAt,
      )
    )
      return { ok: false, reason: 'archived' };
    if (nameTaken()) throw new RestoreNameTakenError();
    undeleteDoc(ctx, conn, tombstone.id, source.parent_folder_id, restoredAt);
    insertCatalogEvent(ctx, conn, {
      docId: tombstone.id,
      folderId: null,
      op: 'restore',
      fromName: null,
      toName: name,
      attribution,
    });
    return { ok: true, docIds: [tombstone.id], state: 'restored' };
  }
  const source = conn.query<TombstonedRow>(
    'SELECT parent_folder_id, deleted_at FROM folders WHERE folder_id = $1 AND brain_id = $2',
    [tombstone.folderId, ctx.brainId],
  ).rows[0];
  if (source?.deleted_at === null)
    return {
      ok: true,
      docIds: liveDocsUnder(ctx, conn, tombstone.folderId),
      state: 'already-live',
    };
  if (source?.deleted_at !== tombstone.deletedAt) return { ok: false, reason: 'stale' };
  if (!liveParent(ctx, conn, source.parent_folder_id))
    return { ok: false, reason: 'parent-deleted' };
  const args = [tombstone.folderId, ctx.brainId, tombstone.deletedAt] as const;
  if (subtreeRestoreRefusedAsArchived(ctx, conn, args, restoredAt))
    return { ok: false, reason: 'archived' };
  if (nameTaken()) throw new RestoreNameTakenError();
  const docIds = undeleteSubtreeRows(ctx, conn, args, restoredAt);
  recordNamespaceCreate(conn, {
    brainId: ctx.brainId,
    parentFolderId: source.parent_folder_id,
    timestamp: restoredAt,
  });
  insertCatalogEvent(ctx, conn, {
    docId: null,
    folderId: tombstone.folderId,
    op: 'restore',
    fromName: null,
    toName: name,
    attribution,
  });
  return { ok: true, docIds, state: 'restored' };
}

export function sqlRenameDoc(
  ctx: CatalogContext,
  conn: BrainTransaction,
  id: DocId,
  plan: {
    readonly parentFolderId: string | null;
    readonly leaf: string;
    readonly from: string;
    readonly to: string;
    readonly attribution: DocMutationAttribution;
    readonly assertContent?: (content: string) => void;
  },
): string {
  conn.wrote('document');
  const fileName = plan.leaf;
  const sort = namespaceSortMetadata(fileName);
  const source = conn.query<{
    parent_folder_id: string | null;
    name: string;
    current_epoch: string;
  }>(
    'SELECT parent_folder_id, name, current_epoch FROM docs WHERE doc_id = $1 AND brain_id = $2 AND deleted_at IS NULL',
    [id, ctx.brainId],
  ).rows[0];
  if (source === undefined) throw new Error(`Document disappeared before rename: ${id}`);
  plan.assertContent?.(
    readStoredHeadInTransaction(conn, id, source.current_epoch, undefined, ctx.rebuildGuard)
      .content,
  );
  const timestamp = ctx.now();
  conn.query(
    `UPDATE docs SET parent_folder_id = $1, name = $2, name_fold = $3,
       sort_extension = $4, sort_key = $5, sort_unicode_key = $6, sort_upper_rank = $7,
       sort_lower_rank = $8, updated_at = $9, path_revision = path_revision + 1
       WHERE doc_id = $10 AND brain_id = $11`,
    [
      plan.parentFolderId,
      fileName,
      foldCatalogName(fileName),
      namespaceSortExtension(fileName),
      sort.defaultKey,
      sort.unicodeKey,
      sort.upperRank,
      sort.lowerRank,
      timestamp,
      id,
      ctx.brainId,
    ],
  );
  noteKindChange(ctx, conn, id, source.name, docFileSuffix(plan.leaf));
  ctx.observer?.docsMoved?.(conn, [id]);
  ctx.observer?.docsCataloged?.(conn, [id]);
  recordNamespaceRename(conn, {
    brainId: ctx.brainId,
    sourceParentFolderId: source.parent_folder_id,
    targetParentFolderId: plan.parentFolderId,
    timestamp,
  });
  insertCatalogEvent(ctx, conn, {
    docId: id,
    folderId: null,
    op: 'rename',
    fromName: plan.from,
    toName: plan.to,
    attribution: plan.attribution,
    timestamp: vacatedNameStamp(ctx, conn),
  });
  return source.current_epoch;
}

export function sqlSetDocExecutable(
  ctx: CatalogContext,
  conn: BrainTransaction,
  id: DocId,
  executable: boolean,
): void {
  conn.wrote('document');
  const updated = conn.query(
    // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- the document bit statement, whose callers pass the bit they are sanctioned to write
    `UPDATE docs SET executable = $1, updated_at = $2
       WHERE doc_id = $3 AND brain_id = $4 AND deleted_at IS NULL`,
    [executable ? 1 : 0, ctx.now(), id, ctx.brainId],
  );
  if (updated.rowCount === 0)
    throw new Error(`Document disappeared before its mode changed: ${id}`);
}

export function sqlCreateDoc(
  ctx: CatalogContext,
  conn: BrainTransaction,
  plan: {
    readonly id: DocId;
    readonly currentEpoch: string;
    readonly parentFolderId: string | null;
    readonly leaf: string;
    readonly path: DocumentPath;
    readonly createdAt: number;
    readonly attribution?: DocMutationAttribution;
  },
): void {
  conn.wrote('document');
  const fileName = plan.leaf;
  const sort = namespaceSortMetadata(fileName);
  const timestamp = ctx.now();
  conn.query(
    `INSERT INTO docs
       (doc_id, brain_id, parent_folder_id, name, name_fold, sort_extension,
        current_epoch, sort_key, sort_unicode_key, sort_upper_rank, sort_lower_rank,
        content_modified_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [
      plan.id,
      ctx.brainId,
      plan.parentFolderId,
      fileName,
      foldCatalogName(fileName),
      namespaceSortExtension(fileName),
      plan.currentEpoch,
      sort.defaultKey,
      sort.unicodeKey,
      sort.upperRank,
      sort.lowerRank,
      timestamp,
      plan.createdAt,
    ],
  );
  ctx.observer?.docsCataloged?.(conn, [plan.id]);
  recordNamespaceCreate(conn, {
    brainId: ctx.brainId,
    parentFolderId: plan.parentFolderId,
    timestamp,
  });
  if (plan.attribution !== undefined)
    insertCatalogEvent(ctx, conn, {
      docId: plan.id,
      folderId: null,
      op: 'create',
      fromName: null,
      toName: plan.path,
      attribution: plan.attribution,
    });
}

export function insertFolderRows(
  ctx: CatalogContext,
  conn: BrainTransaction,
  rows: readonly FolderRowInput[],
): void {
  conn.wrote('folder');
  for (const folder of rows) {
    const sort = namespaceSortMetadata(folder.name);
    const timestamp = ctx.now();
    conn.query(
      `INSERT INTO folders
       (folder_id, brain_id, parent_folder_id, name, name_fold, sort_key, sort_unicode_key,
        sort_upper_rank, sort_lower_rank, content_modified_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        folder.folderId,
        ctx.brainId,
        folder.parentFolderId,
        folder.name,
        foldCatalogName(folder.name),
        sort.defaultKey,
        sort.unicodeKey,
        sort.upperRank,
        sort.lowerRank,
        timestamp,
        folder.createdAt,
      ],
    );
    recordNamespaceCreate(conn, {
      brainId: ctx.brainId,
      parentFolderId: folder.parentFolderId,
      folderId: folder.folderId,
      timestamp,
    });
  }
}

export function sqlRenameFolder(
  ctx: CatalogContext,
  conn: BrainTransaction,
  input: {
    readonly folderId: string;
    readonly name: string;
    readonly parentFolderId: string | null;
    readonly timestamp: number;
  },
): void {
  conn.wrote('document');
  conn.wrote('folder');
  conn.wrote('asset');
  const source = conn.query<{ parent_folder_id: string | null }>(
    'SELECT parent_folder_id FROM folders WHERE folder_id = $1 AND brain_id = $2 AND deleted_at IS NULL',
    [input.folderId, ctx.brainId],
  ).rows[0];
  if (source === undefined) throw new Error(`Folder disappeared before rename: ${input.folderId}`);
  const movedFrom = filePathsUnder(ctx, conn, input.folderId);
  const sort = namespaceSortMetadata(input.name);
  conn.query(
    `UPDATE folders SET parent_folder_id = $1, name = $2, name_fold = $3, sort_key = $4,
       sort_unicode_key = $5, sort_upper_rank = $6, sort_lower_rank = $7, updated_at = $8
     WHERE folder_id = $9 AND brain_id = $10`,
    [
      input.parentFolderId,
      input.name,
      foldCatalogName(input.name),
      sort.defaultKey,
      sort.unicodeKey,
      sort.upperRank,
      sort.lowerRank,
      input.timestamp,
      input.folderId,
      ctx.brainId,
    ],
  );
  recordNamespaceRename(conn, {
    brainId: ctx.brainId,
    sourceParentFolderId: source.parent_folder_id,
    targetParentFolderId: input.parentFolderId,
    timestamp: input.timestamp,
  });
  for (const table of ['docs', 'assets'] as const)
    conn.query(
      `UPDATE ${table} SET path_revision = path_revision + 1
        WHERE brain_id = $2 AND deleted_at IS NULL
          AND parent_folder_id IN (
            WITH RECURSIVE subtree(folder_id) AS (
              SELECT folder_id FROM folders WHERE folder_id = $1 AND brain_id = $2 AND deleted_at IS NULL
              UNION ALL
              SELECT f.folder_id FROM folders f JOIN subtree s ON f.parent_folder_id = s.folder_id
              WHERE f.brain_id = $2 AND f.deleted_at IS NULL
            )
            SELECT folder_id FROM subtree
          )`,
      [input.folderId, ctx.brainId],
    );
  if (ctx.observer?.docsCataloged)
    ctx.observer?.docsCataloged(conn, liveDocsUnder(ctx, conn, input.folderId));
  reportCatalogedFiles(ctx, conn, [...movedFrom, ...filePathsUnder(ctx, conn, input.folderId)]);
}

export function sqlCreateAsset(
  ctx: CatalogContext,
  conn: BrainTransaction,
  plan: {
    readonly assetId: string;
    readonly parentFolderId: string | null;
    readonly name: string;
    readonly nameFold: string;
    readonly ext: string;
    readonly sha256: string;
    readonly digestKind?: AssetDigestKind;
    readonly partSize?: number | null;
    readonly storedKey?: string;
    readonly byteLength: number;
    readonly contentType: string;
    readonly executable: boolean;
    readonly scanVerdict: StoredAssetScanVerdict;
    readonly demotedFromDocId?: string | null;
    readonly uploadedBy: string;
    readonly uploadedVia: string | null;
    readonly timestamp: number;
  },
): void {
  conn.wrote('asset');
  const sort = namespaceSortMetadata(plan.name);
  conn.query(
    // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- the stored-file insert, whose callers pass the bit they are sanctioned to write
    `INSERT INTO assets
       (asset_id, brain_id, parent_folder_id, name, name_fold, ext, sha256,
        byte_length, content_type, uploaded_by, uploaded_via, created_at, updated_at,
        content_modified_at, sort_key, sort_unicode_key, sort_upper_rank, sort_lower_rank,
        digest_kind, part_size, stored_key, executable, scan_verdict, demoted_from_doc_id,
        sort_extension)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12, $12, $13, $14, $15, $16,
       $17, $18, $19, $20, $21, $22, $23)`,
    [
      plan.assetId,
      ctx.brainId,
      plan.parentFolderId,
      plan.name,
      plan.nameFold,
      plan.ext,
      plan.sha256,
      plan.byteLength,
      plan.contentType,
      plan.uploadedBy,
      plan.uploadedVia,
      plan.timestamp,
      sort.defaultKey,
      sort.unicodeKey,
      sort.upperRank,
      sort.lowerRank,
      plan.digestKind ?? 'sha256',
      plan.partSize ?? null,
      plan.storedKey ?? '',
      plan.executable ? 1 : 0,
      plan.scanVerdict,
      plan.demotedFromDocId ?? null,
      namespaceSortExtension(plan.name),
    ],
  );
  recordStoredObject(ctx, conn, { ...plan, storedKey: plan.storedKey ?? '' });
  recordNamespaceCreate(conn, {
    brainId: ctx.brainId,
    parentFolderId: plan.parentFolderId,
    timestamp: plan.timestamp,
  });
  reportCatalogedFiles(ctx, conn, assetPaths(ctx, conn, plan.assetId));
}

export function sqlRenameAsset(
  ctx: CatalogContext,
  conn: BrainTransaction,
  plan: {
    readonly assetId: string;
    readonly parentFolderId: string | null;
    readonly name: string;
    readonly nameFold: string;
    readonly timestamp: number;
  },
): void {
  conn.wrote('asset');
  const sort = namespaceSortMetadata(plan.name);
  const source = conn.query<{ parent_folder_id: string | null }>(
    'SELECT parent_folder_id FROM assets WHERE asset_id = $1 AND brain_id = $2 AND deleted_at IS NULL',
    [plan.assetId, ctx.brainId],
  ).rows[0];
  if (source === undefined) throw new Error(`Asset disappeared before rename: ${plan.assetId}`);
  const movedFrom = assetPaths(ctx, conn, plan.assetId);
  conn.query(
    `UPDATE assets SET parent_folder_id = $1, name = $2, name_fold = $3, sort_key = $4,
       sort_unicode_key = $5, sort_upper_rank = $6, sort_lower_rank = $7, updated_at = $8,
       sort_extension = $11, path_revision = path_revision + 1
       WHERE asset_id = $9 AND brain_id = $10`,
    [
      plan.parentFolderId,
      plan.name,
      plan.nameFold,
      sort.defaultKey,
      sort.unicodeKey,
      sort.upperRank,
      sort.lowerRank,
      plan.timestamp,
      plan.assetId,
      ctx.brainId,
      namespaceSortExtension(plan.name),
    ],
  );
  recordNamespaceRename(conn, {
    brainId: ctx.brainId,
    sourceParentFolderId: source.parent_folder_id,
    targetParentFolderId: plan.parentFolderId,
    timestamp: plan.timestamp,
  });
  reportCatalogedFiles(ctx, conn, [...movedFrom, ...assetPaths(ctx, conn, plan.assetId)]);
}

export function sqlReplaceAsset(
  ctx: CatalogContext,
  conn: BrainTransaction,
  plan: {
    readonly assetId: string;
    readonly expectedSha256: string;
    readonly sha256: string;
    readonly ext: string;
    readonly byteLength: number;
    readonly contentType: string;
    readonly scanVerdict: StoredAssetScanVerdict;
    readonly uploadedBy: string;
    readonly uploadedVia: string | null;
    readonly timestamp: number;
  },
): boolean {
  conn.wrote('asset');
  const source = conn.query<{ parent_folder_id: string | null }>(
    'SELECT parent_folder_id FROM assets WHERE asset_id = $1 AND brain_id = $2 AND deleted_at IS NULL',
    [plan.assetId, ctx.brainId],
  ).rows[0];
  if (source === undefined) return false;
  const updated = conn.query(
    `UPDATE assets SET sha256 = $1, byte_length = $2, content_type = $3, ext = $4,
       content_modified_at = $5, updated_at = $5, digest_kind = 'sha256', part_size = NULL,
       stored_key = '', scan_verdict = $9, uploaded_by = $10, uploaded_via = $11,
       content_revision = content_revision + 1
       WHERE asset_id = $6 AND brain_id = $7 AND deleted_at IS NULL AND sha256 = $8
         AND digest_kind = 'sha256'`,
    [
      plan.sha256,
      plan.byteLength,
      plan.contentType,
      plan.ext,
      plan.timestamp,
      plan.assetId,
      ctx.brainId,
      plan.expectedSha256,
      plan.scanVerdict,
      plan.uploadedBy,
      plan.uploadedVia,
    ],
  );
  if (updated.rowCount !== 1) return false;
  recordStoredObject(ctx, conn, { ...plan, storedKey: '' });
  recordNamespaceContentChange(conn, {
    brainId: ctx.brainId,
    parentFolderId: source.parent_folder_id,
    timestamp: plan.timestamp,
  });
  return true;
}

export function sqlLiveAssetContent(
  ctx: CatalogContext,
  conn: BrainTransaction,
  assetId: string,
):
  | {
      readonly sha256: string;
      readonly digestKind: AssetDigestKind;
      readonly partSize: number | null;
      readonly storedKey: string;
      readonly ext: string;
      readonly byteLength: number;
      readonly contentType: string;
      readonly scanVerdict: StoredAssetScanVerdict;
    }
  | undefined {
  return conn.query<{
    sha256: string;
    digestKind: AssetDigestKind;
    partSize: number | null;
    storedKey: string;
    ext: string;
    byteLength: number;
    contentType: string;
    scanVerdict: StoredAssetScanVerdict;
  }>(
    `SELECT sha256, digest_kind AS "digestKind", part_size AS "partSize",
       stored_key AS "storedKey", ext, byte_length AS "byteLength",
       content_type AS "contentType", scan_verdict AS "scanVerdict" FROM assets
       WHERE asset_id = $1 AND brain_id = $2 AND deleted_at IS NULL`,
    [assetId, ctx.brainId],
  ).rows[0];
}

export function sqlReplaceAssetContent(
  ctx: CatalogContext,
  conn: BrainTransaction,
  plan: {
    readonly assetId: string;
    readonly expected: {
      readonly sha256: string;
      readonly digestKind: AssetDigestKind;
      readonly partSize: number | null;
    };
    readonly sha256: string;
    readonly digestKind: AssetDigestKind;
    readonly partSize: number | null;
    readonly storedKey: string;
    readonly ext: string;
    readonly byteLength: number;
    readonly contentType: string;
    readonly executable: boolean;
    readonly scanVerdict: StoredAssetScanVerdict;
    readonly uploadedBy: string;
    readonly uploadedVia: string | null;
    readonly timestamp: number;
  },
): boolean {
  conn.wrote('asset');
  const source = conn.query<{ parent_folder_id: string | null }>(
    'SELECT parent_folder_id FROM assets WHERE asset_id = $1 AND brain_id = $2 AND deleted_at IS NULL',
    [plan.assetId, ctx.brainId],
  ).rows[0];
  if (source === undefined) return false;
  const updated = conn.query(
    // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- the stored-file content statement, whose callers pass the bit they are sanctioned to write
    `UPDATE assets SET sha256 = $1, digest_kind = $2, part_size = $3, stored_key = $4,
       byte_length = $5, content_type = $6, ext = $7, content_modified_at = $8, updated_at = $8,
       scan_verdict = $14, executable = $15, uploaded_by = $16, uploaded_via = $17,
       content_revision = content_revision + 1
     WHERE asset_id = $9 AND brain_id = $10 AND deleted_at IS NULL AND sha256 = $11
       AND digest_kind = $12 AND part_size IS $13`,
    [
      plan.sha256,
      plan.digestKind,
      plan.partSize,
      plan.storedKey,
      plan.byteLength,
      plan.contentType,
      plan.ext,
      plan.timestamp,
      plan.assetId,
      ctx.brainId,
      plan.expected.sha256,
      plan.expected.digestKind,
      plan.expected.partSize,
      plan.scanVerdict,
      plan.executable ? 1 : 0,
      plan.uploadedBy,
      plan.uploadedVia,
    ],
  );
  if (updated.rowCount !== 1) return false;
  recordStoredObject(ctx, conn, plan);
  recordNamespaceContentChange(conn, {
    brainId: ctx.brainId,
    parentFolderId: source.parent_folder_id,
    timestamp: plan.timestamp,
  });
  return true;
}

function recordStoredObject(
  ctx: CatalogContext,
  conn: BrainTransaction,
  object: Pick<AssetRecordRef, 'storedKey' | 'sha256' | 'ext' | 'byteLength'>,
): void {
  sqlRecordStoredObject(conn, ctx.brainId, assetStoredLeafOf(object), object.byteLength);
}

export function sqlRecordStoredObject(
  conn: BrainTransaction,
  brainId: string,
  storedKey: string,
  byteLength: number,
): void {
  conn.wrote('stored-object');
  const inserted = conn.query(
    `INSERT INTO stored_objects (brain_id, stored_key, byte_length) VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING RETURNING byte_length`,
    [brainId, storedKey, byteLength],
  );
  if (inserted.rowCount === 0) return;
  conn.query(
    'UPDATE brains SET committed_asset_bytes = committed_asset_bytes + $1 WHERE brain_id = $2',
    [byteLength, brainId],
  );
}

export function sqlDeleteAsset(
  ctx: CatalogContext,
  conn: BrainTransaction,
  assetId: string,
  timestamp: number,
  trashLifetimeMs: number | null,
): void {
  conn.wrote('asset');
  const source = conn.query<{ parent_folder_id: string | null }>(
    'SELECT parent_folder_id FROM assets WHERE asset_id = $1 AND brain_id = $2 AND deleted_at IS NULL',
    [assetId, ctx.brainId],
  ).rows[0];
  if (source === undefined) throw new Error(`Asset disappeared before deletion: ${assetId}`);
  const removed = assetPaths(ctx, conn, assetId);
  conn.query(
    `UPDATE assets SET deleted_at = $1, restorable_until = $4, updated_at = $1,
       path_revision = path_revision + 1
       WHERE asset_id = $2 AND brain_id = $3`,
    [timestamp, assetId, ctx.brainId, restorableUntilOf(timestamp, trashLifetimeMs)],
  );
  ctx.observer?.removed?.(conn);
  lowerEraseSchedule(conn, ctx.brainId, {
    deletedAt: timestamp,
    restorableUntil: restorableUntilOf(timestamp, trashLifetimeMs),
  });
  recordNamespaceDelete(conn, {
    brainId: ctx.brainId,
    parentFolderId: source.parent_folder_id,
    timestamp,
  });
  reportCatalogedFiles(ctx, conn, removed);
}

export function sqlRestoreAsset(
  ctx: CatalogContext,
  conn: BrainTransaction,
  plan: {
    readonly tombstone: AssetTombstone;
    readonly parentFolderId: string | null;
    readonly name: string;
    readonly nameFold: string;
    readonly path: string;
    readonly attribution: DocMutationAttribution;
  },
): AssetRowInput {
  conn.wrote('asset');
  const restoredAt = ctx.now();
  const until = conn.query<{ restorable_until: number | null }>(
    'SELECT restorable_until FROM assets WHERE asset_id = $1 AND brain_id = $2 AND deleted_at = $3',
    [plan.tombstone.assetId, ctx.brainId, plan.tombstone.deletedAt],
  ).rows[0];
  if (
    until !== undefined &&
    archivedRestore(
      ctx,
      { deletedAt: plan.tombstone.deletedAt, restorableUntil: until.restorable_until },
      restoredAt,
      () => false,
    )
  )
    throw new RestoreArchivedError(plan.tombstone.assetId);
  const sort = namespaceSortMetadata(plan.name);
  const restored = conn.query<
    Pick<
      AssetRowInput,
      | 'ext'
      | 'sha256'
      | 'digestKind'
      | 'partSize'
      | 'storedKey'
      | 'byteLength'
      | 'contentType'
      | 'scanVerdict'
      | 'contentModifiedAt'
      | 'createdAt'
    > & { readonly executable: number }
  >(
    `UPDATE assets SET deleted_at = NULL, restorable_until = NULL, name = $1, name_fold = $2,
       sort_key = $3,
       sort_unicode_key = $4, sort_upper_rank = $5, sort_lower_rank = $6, updated_at = $7,
       sort_extension = $11, path_revision = path_revision + 1
       WHERE asset_id = $8 AND brain_id = $9 AND deleted_at = $10
       RETURNING ext, sha256, digest_kind AS "digestKind", part_size AS "partSize",
         stored_key AS "storedKey", byte_length AS "byteLength", content_type AS "contentType",
         executable, scan_verdict AS "scanVerdict", content_modified_at AS "contentModifiedAt",
         created_at AS "createdAt"`,
    [
      plan.name,
      plan.nameFold,
      sort.defaultKey,
      sort.unicodeKey,
      sort.upperRank,
      sort.lowerRank,
      restoredAt,
      plan.tombstone.assetId,
      ctx.brainId,
      plan.tombstone.deletedAt,
      namespaceSortExtension(plan.name),
    ],
  );
  const [content] = restored.rows;
  if (restored.rows.length !== 1 || content === undefined)
    throw new Error(`Deleted asset disappeared before restore: ${plan.tombstone.assetId}`);
  recordNamespaceCreate(conn, {
    brainId: ctx.brainId,
    parentFolderId: plan.parentFolderId,
    timestamp: restoredAt,
  });
  reportCatalogedFiles(ctx, conn, assetPaths(ctx, conn, plan.tombstone.assetId));
  insertCatalogEvent(ctx, conn, {
    docId: null,
    folderId: null,
    assetId: plan.tombstone.assetId,
    op: 'restore',
    fromName: null,
    toName: plan.path,
    attribution: plan.attribution,
  });
  return {
    ...content,
    executable: content.executable === 1,
    assetId: plan.tombstone.assetId,
    parentFolderId: plan.parentFolderId,
    name: plan.name,
    nameFold: plan.nameFold,
    updatedAt: restoredAt,
  };
}

function docLogHead(conn: BrainTransaction, docId: string): number {
  const [row] = conn.query<{ head_seq: number }>(
    `SELECT s.head_seq FROM docs d
       JOIN doc_log_state s ON s.doc_id = d.doc_id AND s.epoch = d.current_epoch
      WHERE d.doc_id = $1`,
    [docId],
  ).rows;
  return row === undefined ? EMPTY_LOG_HEAD : Number(row.head_seq);
}

export function insertCatalogEvent(
  ctx: CatalogContext,
  conn: BrainTransaction,
  event: {
    readonly docId: DocId | null;
    readonly folderId: string | null;
    readonly assetId?: string | null;
    readonly symlinkId?: string | null;
    readonly op: CatalogEventOp;
    readonly fromName: string | null;
    readonly toName: string | null;
    readonly attribution: DocMutationAttribution;
    readonly timestamp?: number;
  },
): void {
  conn.query(
    `INSERT INTO catalog_events
       (event_id, brain_id, doc_id, folder_id, asset_id, symlink_id, op, from_name, to_name,
        session, actor_timestamp, doc_log_seq, summary,
        principal_id, actor_client_id, actor_connection_type, actor_session_id, actor_session_name)
     VALUES ($1, $2, $3, $4, $5, $13, $6, $7, $8, $9, $10, $11, $12, $14, $15, $16, $17, $18)`,
    [
      generateResourceId('catalogEvent'),
      ctx.brainId,
      event.docId,
      event.folderId,
      event.assetId ?? null,
      event.op,
      event.fromName,
      event.toName,
      event.attribution.session,
      event.timestamp ?? ctx.now(),
      event.docId !== null && event.op === 'rename' ? docLogHead(conn, event.docId) : null,
      event.attribution.summary ?? null,
      event.symlinkId ?? null,
      ...writerColumns(event.attribution.writer),
    ],
  );
}

export interface SymlinkRowPlan {
  readonly symlinkId: string;
  readonly parentFolderId: string | null;
  readonly name: string;
  readonly nameFold: string;
  readonly target: string;
  readonly targetKind: SymlinkTargetKind;
  readonly createdAt: number;
}

export function sqlCreateSymlink(
  ctx: CatalogContext,
  conn: BrainTransaction,
  plan: SymlinkRowPlan,
): number {
  conn.wrote('folder');
  const timestamp = plan.createdAt;
  conn.query(
    `INSERT INTO symlinks
       (symlink_id, brain_id, parent_folder_id, name, name_fold, target, target_kind,
        created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
    [
      plan.symlinkId,
      ctx.brainId,
      plan.parentFolderId,
      plan.name,
      plan.nameFold,
      plan.target,
      plan.targetKind,
      timestamp,
    ],
  );
  recordNamespaceCreate(conn, {
    brainId: ctx.brainId,
    parentFolderId: plan.parentFolderId,
    timestamp,
  });
  reportCatalogedLinks(ctx, conn, symlinkPaths(ctx, conn, plan.symlinkId));
  return forgetCopiesUnderLink(ctx, conn, plan.symlinkId);
}

export function sqlRenameSymlink(
  ctx: CatalogContext,
  conn: BrainTransaction,
  plan: Pick<SymlinkRowPlan, 'symlinkId' | 'parentFolderId' | 'name' | 'nameFold'>,
): number {
  conn.wrote('folder');
  const source = conn.query<{ parent_folder_id: string | null }>(
    `SELECT parent_folder_id FROM symlinks
      WHERE symlink_id = $1 AND brain_id = $2 AND deleted_at IS NULL`,
    [plan.symlinkId, ctx.brainId],
  ).rows[0];
  if (source === undefined) throw new Error(`Symlink disappeared before rename: ${plan.symlinkId}`);
  const before = symlinkPaths(ctx, conn, plan.symlinkId);
  const timestamp = ctx.now();
  conn.query(
    `UPDATE symlinks SET parent_folder_id = $1, name = $2, name_fold = $3, updated_at = $4
      WHERE symlink_id = $5 AND brain_id = $6`,
    [plan.parentFolderId, plan.name, plan.nameFold, timestamp, plan.symlinkId, ctx.brainId],
  );
  recordNamespaceRename(conn, {
    brainId: ctx.brainId,
    sourceParentFolderId: source.parent_folder_id,
    targetParentFolderId: plan.parentFolderId,
    timestamp,
  });
  reportCatalogedLinks(ctx, conn, [...before, ...symlinkPaths(ctx, conn, plan.symlinkId)]);
  return forgetCopiesUnderLink(ctx, conn, plan.symlinkId);
}

export function sqlRepointSymlink(
  ctx: CatalogContext,
  conn: BrainTransaction,
  plan: Pick<SymlinkRowPlan, 'symlinkId' | 'target' | 'targetKind'>,
): void {
  conn.wrote('folder');
  const timestamp = ctx.now();
  const repointed = conn.query<{ parent_folder_id: string | null }>(
    `UPDATE symlinks SET target = $1, target_kind = $2, updated_at = $3
      WHERE symlink_id = $4 AND brain_id = $5 AND deleted_at IS NULL
      RETURNING parent_folder_id`,
    [plan.target, plan.targetKind, timestamp, plan.symlinkId, ctx.brainId],
  ).rows;
  const [row] = repointed;
  if (repointed.length !== 1 || row === undefined)
    throw new Error(`Symlink disappeared before repoint: ${plan.symlinkId}`);
  recordNamespaceContentChange(conn, {
    brainId: ctx.brainId,
    parentFolderId: row.parent_folder_id,
    timestamp,
  });
  reportCatalogedLinks(ctx, conn, symlinkPaths(ctx, conn, plan.symlinkId));
}

export function sqlDeleteSymlink(
  ctx: CatalogContext,
  conn: BrainTransaction,
  symlinkId: string,
): void {
  conn.wrote('folder');
  const timestamp = ctx.now();
  const removed = conn.query<{ parent_folder_id: string | null }>(
    `UPDATE symlinks SET deleted_at = $1, updated_at = $1
      WHERE symlink_id = $2 AND brain_id = $3 AND deleted_at IS NULL
      RETURNING parent_folder_id`,
    [timestamp, symlinkId, ctx.brainId],
  ).rows;
  const [row] = removed;
  if (removed.length !== 1 || row === undefined)
    throw new Error(`Symlink disappeared before deletion: ${symlinkId}`);
  recordNamespaceDelete(conn, {
    brainId: ctx.brainId,
    parentFolderId: row.parent_folder_id,
    timestamp,
  });
  reportCatalogedLinks(ctx, conn, symlinkPaths(ctx, conn, symlinkId));
}

export function sqlRewriteCommentFileLinks(
  ctx: CatalogContext,
  conn: BrainTransaction,
  renames: ReadonlyMap<string, string>,
): void {
  const messages = conn.query<{ messageId: string; body: string }>(
    'SELECT m.message_id AS messageId, m.body FROM comment_messages m JOIN comment_threads t ON t.thread_id = m.thread_id JOIN docs d ON d.doc_id = t.doc_id WHERE d.brain_id = ? AND m.deleted_at IS NULL AND t.deleted_at IS NULL',
    [ctx.brainId],
  );
  for (const message of messages.rows) {
    const body = rewriteCommentFileLinks(message.body, renames);
    if (body !== message.body)
      conn.query(
        `UPDATE comment_messages SET body = ?, ${PRESERVE_ORIGINAL_BODY_HASH} WHERE message_id = ?`,
        [body, hashCommentBody(message.body), message.messageId],
      );
  }
}
