import { isPrincipalId } from '@inkeep/openknowledge-core';
import { isImportedContributorId } from '../brain-import/principals.ts';
import type { BrainTransaction } from '../db/contract.ts';
import type { ErasedItemKind } from '../db/schema.ts';
import { sqlPathUnderIfRooted } from '../registry/catalog/trash.ts';

interface ItemRow {
  readonly brain_id: string;
  readonly parent_folder_id: string | null;
  readonly leaf: string;
  readonly created_at: number;
  readonly deleted_at: number;
}

interface Attribution {
  readonly principal_id: string | null;
}

function itemSql(table: string, idColumn: string, leaf: string): string {
  return `SELECT brain_id, parent_folder_id, ${leaf} AS leaf, created_at, deleted_at
    FROM ${table} WHERE ${idColumn} = ? AND deleted_at IS NOT NULL`;
}

const ITEMS: Readonly<Record<ErasedItemKind, { readonly row: string; readonly events: string }>> = {
  document: {
    row: itemSql('docs', 'doc_id', 'name'),
    events: 'doc_id = ?',
  },
  folder: {
    row: itemSql('folders', 'folder_id', 'name'),
    events: 'folder_id = ? AND doc_id IS NULL AND asset_id IS NULL AND symlink_id IS NULL',
  },
  asset: {
    row: itemSql('assets', 'asset_id', 'name'),
    events: 'asset_id = ?',
  },
};

const DELETED_WITH = `WITH RECURSIVE up(folder_id, parent_folder_id, depth) AS (
    SELECT folder_id, parent_folder_id, 0 FROM folders WHERE folder_id = $1 AND deleted_at = $2
    UNION ALL
    SELECT f.folder_id, f.parent_folder_id, up.depth + 1
      FROM folders f JOIN up ON f.folder_id = up.parent_folder_id
     WHERE f.deleted_at = $2 AND up.depth < 1024
  ) SELECT folder_id FROM up ORDER BY depth DESC LIMIT 1`;

function erasedRow(tx: BrainTransaction, kind: ErasedItemKind, id: string): ItemRow {
  const row = tx.query<ItemRow>(ITEMS[kind].row, [id]).rows[0];
  if (row === undefined) throw new Error(`no deleted ${kind} ${id} to record before its erase`);
  return row;
}

function firstCreation(
  tx: BrainTransaction,
  kind: ErasedItemKind,
  id: string,
): Attribution | undefined {
  return tx.query<Attribution>(
    `SELECT principal_id FROM catalog_events
      WHERE ${ITEMS[kind].events} AND op = 'create' ORDER BY rowid LIMIT 1`,
    [id],
  ).rows[0];
}

function standingDeletion(
  tx: BrainTransaction,
  kind: ErasedItemKind,
  id: string,
): Attribution | undefined {
  const last = tx.query<Attribution & { readonly op: 'delete' | 'restore' }>(
    `SELECT op, principal_id FROM catalog_events
      WHERE ${ITEMS[kind].events} AND op IN ('delete', 'restore') ORDER BY rowid DESC LIMIT 1`,
    [id],
  ).rows[0];
  return last?.op === 'delete' ? last : undefined;
}

function pathOf(tx: BrainTransaction, item: ItemRow): string | null {
  return sqlPathUnderIfRooted(tx, item.brain_id, item.parent_folder_id, item.leaf) ?? null;
}

function principalOnly(id: string | null | undefined): string | null {
  if (id === null || id === undefined) return null;
  return isPrincipalId(id) || isImportedContributorId(id) ? id : null;
}

function folderDeletedWith(tx: BrainTransaction, item: ItemRow): string | undefined {
  if (item.parent_folder_id === null) return undefined;
  return tx.query<{ folder_id: string }>(DELETED_WITH, [item.parent_folder_id, item.deleted_at])
    .rows[0]?.folder_id;
}

export interface ErasedItemRecorder {
  record(kind: ErasedItemKind, id: string): void;
}

export function erasedItemRecorder(tx: BrainTransaction, erasedAt: number): ErasedItemRecorder {
  const folderDeletions = new Map<string, Attribution | undefined>();
  const deletionOfFolder = (folderId: string): Attribution | undefined => {
    if (!folderDeletions.has(folderId))
      folderDeletions.set(folderId, standingDeletion(tx, 'folder', folderId));
    return folderDeletions.get(folderId);
  };
  return {
    record(kind, id) {
      const item = erasedRow(tx, kind, id);
      const created = firstCreation(tx, kind, id);
      const entryFolder = folderDeletedWith(tx, item);
      const deleted =
        entryFolder === undefined ? standingDeletion(tx, kind, id) : deletionOfFolder(entryFolder);
      tx.query(
        `INSERT INTO erased_items
           (brain_id, item_id, kind, path, created_by, created_at, deleted_by, deleted_at, erased_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          item.brain_id,
          id,
          kind,
          pathOf(tx, item),
          principalOnly(created?.principal_id),
          item.created_at,
          principalOnly(deleted?.principal_id),
          item.deleted_at,
          erasedAt,
        ],
      );
    },
  };
}
