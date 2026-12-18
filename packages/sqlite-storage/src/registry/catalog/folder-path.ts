import type { BrainTransaction } from '../../db/open.ts';
import type { CatalogContext } from './statements.ts';

interface FolderRow {
  readonly folder_id: string;
  readonly parent_folder_id: string | null;
  readonly name: string;
  readonly deleted_at: number | null;
}

function folderAncestors(
  conn: BrainTransaction,
  brainId: string,
  folderId: string,
): { readonly chain: FolderRow[]; readonly rooted: boolean } {
  const { rows } = conn.query<FolderRow>(
    `WITH RECURSIVE up(folder_id, parent_folder_id, name, deleted_at) AS (
       SELECT folder_id, parent_folder_id, name, deleted_at FROM folders WHERE folder_id = $1 AND brain_id = $2
       UNION
       SELECT f.folder_id, f.parent_folder_id, f.name, f.deleted_at
         FROM folders f JOIN up ON f.folder_id = up.parent_folder_id
        WHERE f.brain_id = $2
     ) SELECT * FROM up`,
    [folderId, brainId],
  );
  const folders = new Map(rows.map((row) => [row.folder_id, row]));
  const chain: FolderRow[] = [];
  for (let id: string | null = folderId; id !== null; ) {
    const row = folders.get(id);
    if (!row) return { chain, rooted: false };
    folders.delete(id);
    chain.push(row);
    id = row.parent_folder_id;
  }
  return { chain, rooted: true };
}

function folderChain(
  conn: BrainTransaction,
  brainId: string,
  folderId: string,
): FolderRow[] | undefined {
  const { chain, rooted } = folderAncestors(conn, brainId, folderId);
  return rooted ? chain : undefined;
}

export function sqlTopFolderDeletedWith(
  conn: BrainTransaction,
  brainId: string,
  folderId: string,
  deletedAt: number,
): string | undefined {
  let top: string | undefined;
  for (const row of folderAncestors(conn, brainId, folderId).chain) {
    if (row.deleted_at !== deletedAt) break;
    top = row.folder_id;
  }
  return top;
}

export function sqlFolderPathIfRooted(
  conn: BrainTransaction,
  brainId: string,
  folderId: string,
): string | undefined {
  return folderChain(conn, brainId, folderId)
    ?.reverse()
    .map((row) => row.name)
    .join('/');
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
  const chain = folderChain(conn, ctx.brainId, parentFolderId);
  if (!chain) throw new Error(`Folder has no path to the brain root: ${parentFolderId}`);
  const deleted: DeletedAncestor[] = [];
  for (const row of chain) {
    if (row.deleted_at === null)
      return { liveAncestorId: row.folder_id, deleted: deleted.reverse() };
    deleted.push({
      folderId: row.folder_id,
      parentFolderId: row.parent_folder_id,
      name: row.name,
      deletedAt: row.deleted_at,
    });
  }
  return { liveAncestorId: null, deleted: deleted.reverse() };
}
