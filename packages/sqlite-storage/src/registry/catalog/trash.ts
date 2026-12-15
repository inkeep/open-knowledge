import type { TrashEntry } from '@inkeep/openknowledge-core';
import { foldCatalogName } from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../../db/open.ts';
import { storedLogHeadSql } from '../../doclog/log-state.ts';
import { namespaceSortMetadata } from '../../namespace/sort-key.ts';
import { type CatalogContext, sqlEndTrashEntriesUnder, TOMBSTONED_SUBTREE } from './statements.ts';

export type TrashRowKind = 'doc' | 'folder' | 'asset';

export interface TrashRowRef {
  readonly kind: TrashRowKind;
  readonly id: string;
  readonly deletedAt: number;
}

const ENTRY_ID = /^(doc|folder|asset):(.+):(\d+)$/;

function isTrashRowKind(kind: string | undefined): kind is TrashRowKind {
  return kind === 'doc' || kind === 'folder' || kind === 'asset';
}

export function trashEntryId(ref: TrashRowRef): string {
  return `${ref.kind}:${ref.id}:${ref.deletedAt}`;
}

export function parseTrashEntryId(entryId: string): TrashRowRef | undefined {
  const [, kind, id, deletedAt] = ENTRY_ID.exec(entryId) ?? [];
  if (!isTrashRowKind(kind) || id === undefined || deletedAt === undefined) return undefined;
  const ref = { kind, id, deletedAt: Number(deletedAt) };
  if (!Number.isFinite(new Date(ref.deletedAt).getTime()) || trashEntryId(ref) !== entryId)
    return undefined;
  return ref;
}

const ENTRY_KIND: Record<TrashRowKind, TrashEntry['kind']> = {
  doc: 'file',
  folder: 'folder',
  asset: 'asset',
};

const FOLDER_PATH = `WITH RECURSIVE up(folder_id, path, depth) AS (
  SELECT parent_folder_id, name, 0 FROM folders WHERE folder_id = $1 AND brain_id = $2
  UNION ALL
  SELECT f.parent_folder_id, f.name || '/' || up.path, up.depth + 1
    FROM folders f JOIN up ON f.folder_id = up.folder_id
   WHERE up.depth < 1024
) SELECT path FROM up WHERE folder_id IS NULL`;

export function sqlFolderPathIfRooted(
  conn: BrainTransaction,
  brainId: string,
  folderId: string,
): string | undefined {
  return conn.query<{ path: string }>(FOLDER_PATH, [folderId, brainId]).rows[0]?.path;
}

export function sqlPathUnderIfRooted(
  conn: BrainTransaction,
  brainId: string,
  parentFolderId: string | null,
  leaf: string,
): string | undefined {
  if (parentFolderId === null) return leaf;
  const folder = sqlFolderPathIfRooted(conn, brainId, parentFolderId);
  return folder === undefined ? undefined : `${folder}/${leaf}`;
}

export function sqlFolderPath(
  ctx: CatalogContext,
  conn: BrainTransaction,
  folderId: string,
): string {
  const path = sqlFolderPathIfRooted(conn, ctx.brainId, folderId);
  if (path === undefined) throw new Error(`Folder has no path to the brain root: ${folderId}`);
  return path;
}

export function sqlPathUnder(
  ctx: CatalogContext,
  conn: BrainTransaction,
  parentFolderId: string | null,
  leaf: string,
): string {
  return parentFolderId === null ? leaf : `${sqlFolderPath(ctx, conn, parentFolderId)}/${leaf}`;
}

interface EntryRow {
  readonly id: string;
  readonly parent_folder_id: string | null;
  readonly name: string;
  readonly deleted_at: number;
  readonly restorable_until: number;
}

export const ENTRY_OF_ITS_OWN = `(p.folder_id IS NULL OR p.deleted_at IS NULL OR p.deleted_at <> t.deleted_at)`;

function currentHeadBytesSql(doc: string, head: string): string {
  const logHead = storedLogHeadSql(`${doc}.doc_id`, `${doc}.current_epoch`);
  return `CASE WHEN ${logHead} IS NULL THEN 0
            WHEN ${head}.epoch = ${doc}.current_epoch AND ${head}.seq = ${logHead}
          THEN ${head}.total_bytes END`;
}

function docEntries(ctx: CatalogContext, conn: BrainTransaction, now: number): TrashEntry[] {
  return conn
    .query<EntryRow & { readonly bytes: number | null }>(
      `SELECT t.doc_id AS id, t.parent_folder_id, t.name, t.deleted_at,
              t.restorable_until, ${currentHeadBytesSql('t', 'h')} AS bytes
         FROM docs t
         LEFT JOIN folders p ON p.folder_id = t.parent_folder_id
         LEFT JOIN doc_md_heads h ON h.doc_id = t.doc_id
        WHERE t.brain_id = $1 AND t.restorable_until > $2 AND ${ENTRY_OF_ITS_OWN}`,
      [ctx.brainId, now],
    )
    .rows.map((row) =>
      entryOf(ctx, conn, 'doc', row, row.name, {
        bytes: row.bytes,
        fileCount: 1,
      }),
    );
}

function assetEntries(ctx: CatalogContext, conn: BrainTransaction, now: number): TrashEntry[] {
  return conn
    .query<EntryRow & { readonly byte_length: number }>(
      `SELECT t.asset_id AS id, t.parent_folder_id, t.name, t.deleted_at, t.restorable_until,
              t.byte_length
         FROM assets t
         LEFT JOIN folders p ON p.folder_id = t.parent_folder_id
        WHERE t.brain_id = $1 AND t.restorable_until > $2 AND ${ENTRY_OF_ITS_OWN}`,
      [ctx.brainId, now],
    )
    .rows.map((row) =>
      entryOf(ctx, conn, 'asset', row, row.name, {
        bytes: row.byte_length,
        fileCount: 1,
      }),
    );
}

interface EntryContents {
  readonly bytes: number | null;
  readonly fileCount: number;
}

function subtreeContents(
  conn: BrainTransaction,
  subtree: string,
  inSubtree: string,
  params: readonly unknown[],
): EntryContents {
  const row = conn.query<{
    docs: number;
    sized_docs: number;
    doc_bytes: number;
    assets: number;
    asset_bytes: number;
  }>(
    `${subtree}
     SELECT pages.docs, pages.sized_docs, pages.doc_bytes,
       (SELECT COUNT(*) FROM assets WHERE ${inSubtree}) AS assets,
       (SELECT COALESCE(SUM(byte_length), 0) FROM assets WHERE ${inSubtree}) AS asset_bytes
       FROM (SELECT COUNT(*) AS docs, COUNT(bytes) AS sized_docs,
                    COALESCE(SUM(bytes), 0) AS doc_bytes
               FROM (SELECT ${currentHeadBytesSql('docs', 'h')} AS bytes
                       FROM docs LEFT JOIN doc_md_heads h ON h.doc_id = docs.doc_id
                      WHERE ${inSubtree})) pages`,
    params,
  ).rows[0];
  if (row === undefined) return { bytes: 0, fileCount: 0 };
  return {
    bytes: row.sized_docs === row.docs ? row.doc_bytes + row.asset_bytes : null,
    fileCount: row.docs + row.assets,
  };
}

function folderContents(
  ctx: CatalogContext,
  conn: BrainTransaction,
  folderId: string,
  deletedAt: number,
): EntryContents {
  return subtreeContents(
    conn,
    TOMBSTONED_SUBTREE,
    'brain_id = $2 AND deleted_at = $3 AND parent_folder_id IN (SELECT folder_id FROM subtree)',
    [folderId, ctx.brainId, deletedAt],
  );
}

function folderEntries(ctx: CatalogContext, conn: BrainTransaction, now: number): TrashEntry[] {
  return conn
    .query<EntryRow>(
      `SELECT t.folder_id AS id, t.parent_folder_id, t.name, t.deleted_at, t.restorable_until
         FROM folders t
         LEFT JOIN folders p ON p.folder_id = t.parent_folder_id
        WHERE t.brain_id = $1 AND t.restorable_until > $2 AND ${ENTRY_OF_ITS_OWN}`,
      [ctx.brainId, now],
    )
    .rows.map((row) =>
      entryOf(
        ctx,
        conn,
        'folder',
        row,
        row.name,
        folderContents(ctx, conn, row.id, row.deleted_at),
      ),
    );
}

function entryOf(
  ctx: CatalogContext,
  conn: BrainTransaction,
  kind: TrashRowKind,
  row: EntryRow,
  leaf: string,
  contents: EntryContents,
): TrashEntry {
  return {
    id: trashEntryId({ kind, id: row.id, deletedAt: row.deleted_at }),
    kind: ENTRY_KIND[kind],
    path: sqlPathUnder(ctx, conn, row.parent_folder_id, leaf),
    deletedAt: row.deleted_at,
    expiresAt: row.restorable_until,
    ...contents,
  };
}

export function sqlListTrashEntries(
  ctx: CatalogContext,
  conn: BrainTransaction,
  now: number,
): TrashEntry[] {
  return [
    ...docEntries(ctx, conn, now),
    ...assetEntries(ctx, conn, now),
    ...folderEntries(ctx, conn, now),
  ].sort((a, b) => b.deletedAt - a.deletedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export type TrashRowState =
  | { readonly kind: 'missing' }
  | { readonly kind: 'stale' }
  | { readonly kind: 'live'; readonly path: string }
  | {
      readonly kind: 'trashed';
      readonly parentFolderId: string | null;
      readonly name: string;
      readonly entry: TrashEntry;
    };

interface ItemRow {
  readonly parent_folder_id: string | null;
  readonly name: string;
  readonly deleted_at: number | null;
  readonly restorable_until: number | null;
  readonly bytes: number | null;
}

function itemRow(
  ctx: CatalogContext,
  conn: BrainTransaction,
  ref: TrashRowRef,
): (ItemRow & { readonly leaf: string }) | undefined {
  if (ref.kind === 'doc') {
    const row = conn.query<ItemRow>(
      `SELECT t.parent_folder_id, t.name, t.deleted_at, t.restorable_until,
              ${currentHeadBytesSql('t', 'h')} AS bytes
         FROM docs t LEFT JOIN doc_md_heads h ON h.doc_id = t.doc_id
        WHERE t.doc_id = $1 AND t.brain_id = $2`,
      [ref.id, ctx.brainId],
    ).rows[0];
    return row === undefined ? undefined : { ...row, leaf: row.name };
  }
  const table = ref.kind === 'asset' ? 'assets' : 'folders';
  const idColumn = ref.kind === 'asset' ? 'asset_id' : 'folder_id';
  const bytes = ref.kind === 'asset' ? 'byte_length' : '0';
  const row = conn.query<ItemRow>(
    `SELECT parent_folder_id, name, deleted_at, restorable_until, ${bytes} AS bytes
       FROM ${table} WHERE ${idColumn} = $1 AND brain_id = $2`,
    [ref.id, ctx.brainId],
  ).rows[0];
  return row === undefined ? undefined : { ...row, leaf: row.name };
}

function deletedWithItsFolder(
  ctx: CatalogContext,
  conn: BrainTransaction,
  row: Pick<ItemRow, 'parent_folder_id' | 'deleted_at'>,
): boolean {
  if (row.parent_folder_id === null) return false;
  const parent = conn.query<{ deleted_at: number | null }>(
    'SELECT deleted_at FROM folders WHERE folder_id = $1 AND brain_id = $2',
    [row.parent_folder_id, ctx.brainId],
  ).rows[0];
  return parent?.deleted_at === row.deleted_at;
}

export function sqlTrashRowState(
  ctx: CatalogContext,
  conn: BrainTransaction,
  ref: TrashRowRef,
  now: number,
): TrashRowState {
  const row = itemRow(ctx, conn, ref);
  if (row === undefined) return { kind: 'missing' };
  if (row.deleted_at === null)
    return { kind: 'live', path: sqlPathUnder(ctx, conn, row.parent_folder_id, row.leaf) };
  if (row.deleted_at !== ref.deletedAt) return { kind: 'stale' };
  if (row.restorable_until === null || row.restorable_until <= now) return { kind: 'missing' };
  if (deletedWithItsFolder(ctx, conn, row)) return { kind: 'missing' };
  const contents =
    ref.kind === 'folder'
      ? folderContents(ctx, conn, ref.id, row.deleted_at)
      : { bytes: row.bytes, fileCount: 1 };
  return {
    kind: 'trashed',
    parentFolderId: row.parent_folder_id,
    name: row.name,
    entry: entryOf(
      ctx,
      conn,
      ref.kind,
      {
        id: ref.id,
        parent_folder_id: row.parent_folder_id,
        name: row.name,
        deleted_at: row.deleted_at,
        restorable_until: row.restorable_until,
      },
      row.leaf,
      contents,
    ),
  };
}

export function sqlRenameTrashedFolder(
  ctx: CatalogContext,
  conn: BrainTransaction,
  folder: { readonly folderId: string; readonly deletedAt: number; readonly name: string },
): void {
  const sort = namespaceSortMetadata(folder.name);
  const renamed = conn.query(
    `UPDATE folders SET name = $1, name_fold = $2, sort_key = $3, sort_unicode_key = $4,
       sort_upper_rank = $5, sort_lower_rank = $6
     WHERE folder_id = $7 AND brain_id = $8 AND deleted_at = $9`,
    [
      folder.name,
      foldCatalogName(folder.name),
      sort.defaultKey,
      sort.unicodeKey,
      sort.upperRank,
      sort.lowerRank,
      folder.folderId,
      ctx.brainId,
      folder.deletedAt,
    ],
  );
  if (renamed.rowCount === 0)
    throw new Error(`Deleted folder changed before it was renamed: ${folder.folderId}`);
}

export function sqlLiveFilePathsUnder(
  ctx: CatalogContext,
  conn: BrainTransaction,
  folder: { readonly folderId: string; readonly path: string },
): string[] {
  return conn
    .query<{ folder: string; name: string }>(
      `WITH RECURSIVE sub(folder_id, path, depth) AS (
         SELECT $1, $2, 0
         UNION ALL
         SELECT f.folder_id, sub.path || '/' || f.name, sub.depth + 1
           FROM folders f JOIN sub ON f.parent_folder_id = sub.folder_id
          WHERE f.brain_id = $3 AND f.deleted_at IS NULL AND sub.depth < 1024
       )
       SELECT sub.path AS folder, d.name
         FROM docs d JOIN sub ON d.parent_folder_id = sub.folder_id
        WHERE d.brain_id = $3 AND d.deleted_at IS NULL
       UNION ALL
       SELECT sub.path, a.name
         FROM assets a JOIN sub ON a.parent_folder_id = sub.folder_id
        WHERE a.brain_id = $3 AND a.deleted_at IS NULL`,
      [folder.folderId, folder.path, ctx.brainId],
    )
    .rows.map((row) => `${row.folder}/${row.name}`);
}

export interface DeletedAncestor {
  readonly folderId: string;
  readonly parentFolderId: string | null;
  readonly name: string;
  readonly deletedAt: number;
}

export function sqlDeletedAncestors(
  ctx: CatalogContext,
  conn: BrainTransaction,
  parentFolderId: string | null,
): { readonly liveAncestorId: string | null; readonly deleted: readonly DeletedAncestor[] } {
  if (parentFolderId === null) return { liveAncestorId: null, deleted: [] };
  const chain = conn.query<{
    folder_id: string;
    parent_folder_id: string | null;
    name: string;
    deleted_at: number | null;
  }>(
    `WITH RECURSIVE chain(folder_id, parent_folder_id, name, deleted_at, depth) AS (
       SELECT folder_id, parent_folder_id, name, deleted_at, 0
         FROM folders WHERE folder_id = $1 AND brain_id = $2
       UNION ALL
       SELECT f.folder_id, f.parent_folder_id, f.name, f.deleted_at, c.depth + 1
         FROM folders f JOIN chain c ON f.folder_id = c.parent_folder_id
        WHERE c.deleted_at IS NOT NULL AND c.depth < 1024
     ) SELECT folder_id, parent_folder_id, name, deleted_at FROM chain ORDER BY depth`,
    [parentFolderId, ctx.brainId],
  ).rows;
  const live = chain.find((row) => row.deleted_at === null);
  const deleted = chain
    .filter((row): row is typeof row & { deleted_at: number } => row.deleted_at !== null)
    .map((row) => ({
      folderId: row.folder_id,
      parentFolderId: row.parent_folder_id,
      name: row.name,
      deletedAt: row.deleted_at,
    }))
    .reverse();
  return { liveAncestorId: live?.folder_id ?? null, deleted };
}

export type TrashEntryForDelete =
  | { readonly kind: 'missing' }
  | { readonly kind: 'stale' }
  | { readonly kind: 'trashed'; readonly entry: TrashEntry; readonly expired: boolean };

export function sqlTrashEntryForDelete(
  ctx: CatalogContext,
  conn: BrainTransaction,
  ref: TrashRowRef,
  now: number,
): TrashEntryForDelete {
  const row = itemRow(ctx, conn, ref);
  if (row === undefined) return { kind: 'missing' };
  if (row.deleted_at === null || row.deleted_at !== ref.deletedAt) return { kind: 'stale' };
  if (row.restorable_until === null) return { kind: 'missing' };
  if (deletedWithItsFolder(ctx, conn, row)) return { kind: 'missing' };
  const contents =
    ref.kind === 'folder'
      ? folderContents(ctx, conn, ref.id, row.deleted_at)
      : { bytes: row.bytes, fileCount: 1 };
  return {
    kind: 'trashed',
    expired: row.restorable_until <= now,
    entry: entryOf(
      ctx,
      conn,
      ref.kind,
      {
        id: ref.id,
        parent_folder_id: row.parent_folder_id,
        name: row.name,
        deleted_at: row.deleted_at,
        restorable_until: row.restorable_until,
      },
      row.leaf,
      contents,
    ),
  };
}

function lowerCleanupSchedule(ctx: CatalogContext, conn: BrainTransaction, now: number): void {
  conn.query(
    `UPDATE doc_cleanup_schedule SET due_at = $1
      WHERE brain_id = $2 AND (due_at IS NULL OR due_at > $1)`,
    [now, ctx.brainId],
  );
}

export function sqlDeleteTrashEntryForGood(
  ctx: CatalogContext,
  conn: BrainTransaction,
  ref: TrashRowRef,
  now: number,
): void {
  if (ref.kind === 'folder') {
    sqlEndTrashEntriesUnder(ctx, conn, { folderId: ref.id, deletedAt: ref.deletedAt }, now);
  } else {
    const table = ref.kind === 'doc' ? 'docs' : 'assets';
    const idColumn = ref.kind === 'doc' ? 'doc_id' : 'asset_id';
    conn.query(
      `UPDATE ${table} SET restorable_until = $4
        WHERE ${idColumn} = $1 AND brain_id = $2 AND deleted_at = $3 AND restorable_until > $4`,
      [ref.id, ctx.brainId, ref.deletedAt, now],
    );
  }
  lowerCleanupSchedule(ctx, conn, now);
}

export function sqlEmptyTrash(ctx: CatalogContext, conn: BrainTransaction, now: number): number {
  const removed = sqlListTrashEntries(ctx, conn, now).length;
  for (const table of ['docs', 'assets', 'folders'])
    conn.query(
      `UPDATE ${table} SET restorable_until = $1 WHERE brain_id = $2 AND restorable_until > $1`,
      [now, ctx.brainId],
    );
  lowerCleanupSchedule(ctx, conn, now);
  return removed;
}

export function sqlJoinFolderTombstone(
  ctx: CatalogContext,
  conn: BrainTransaction,
  folderId: string,
  rows: {
    readonly docIds: readonly string[];
    readonly assetIds: readonly string[];
    readonly folderIds: readonly string[];
  },
): void {
  const folder = conn.query<{ deleted_at: number | null; restorable_until: number | null }>(
    'SELECT deleted_at, restorable_until FROM folders WHERE folder_id = $1 AND brain_id = $2',
    [folderId, ctx.brainId],
  ).rows[0];
  if (folder?.deleted_at === null || folder === undefined)
    throw new Error(`Folder is not deleted after its subtree delete: ${folderId}`);
  for (const [table, idColumn, ids] of [
    ['docs', 'doc_id', rows.docIds],
    ['assets', 'asset_id', rows.assetIds],
    ['folders', 'folder_id', rows.folderIds],
  ] as const)
    for (const id of ids)
      conn.query(
        `UPDATE ${table} SET deleted_at = $1, restorable_until = $2
          WHERE ${idColumn} = $3 AND brain_id = $4 AND deleted_at IS NOT NULL`,
        [folder.deleted_at, folder.restorable_until, id, ctx.brainId],
      );
}

const LIVE_SUBTREE = `WITH RECURSIVE subtree(folder_id) AS (
  SELECT folder_id FROM folders WHERE folder_id = $1 AND brain_id = $2 AND deleted_at IS NULL
  UNION ALL
  SELECT f.folder_id FROM folders f JOIN subtree s ON f.parent_folder_id = s.folder_id
  WHERE f.brain_id = $2 AND f.deleted_at IS NULL
)`;

function liveContents(
  ctx: CatalogContext,
  conn: BrainTransaction,
  ref: TrashRowRef,
): EntryContents {
  if (ref.kind === 'doc') {
    const bytes = conn.query<{ bytes: number | null }>(
      `SELECT ${currentHeadBytesSql('d', 'h')} AS bytes
         FROM docs d LEFT JOIN doc_md_heads h ON h.doc_id = d.doc_id
        WHERE d.doc_id = $1 AND d.brain_id = $2`,
      [ref.id, ctx.brainId],
    ).rows[0]?.bytes;
    return { bytes: bytes ?? null, fileCount: 1 };
  }
  if (ref.kind === 'asset') {
    const bytes = conn.query<{ bytes: number }>(
      'SELECT byte_length AS bytes FROM assets WHERE asset_id = $1 AND brain_id = $2',
      [ref.id, ctx.brainId],
    ).rows[0]?.bytes;
    return { bytes: bytes ?? 0, fileCount: 1 };
  }
  return subtreeContents(
    conn,
    LIVE_SUBTREE,
    'brain_id = $2 AND deleted_at IS NULL AND parent_folder_id IN (SELECT folder_id FROM subtree)',
    [ref.id, ctx.brainId],
  );
}

export function sqlLiveEntryOf(
  ctx: CatalogContext,
  conn: BrainTransaction,
  ref: TrashRowRef,
  path: string,
  lifetimeMs: number,
): TrashEntry {
  return {
    id: trashEntryId(ref),
    kind: ENTRY_KIND[ref.kind],
    path,
    deletedAt: ref.deletedAt,
    expiresAt: ref.deletedAt + lifetimeMs,
    ...liveContents(ctx, conn, ref),
  };
}
