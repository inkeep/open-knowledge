import { foldCatalogName, getLogger } from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from './contract.ts';

const log = getLogger('sqlite-storage:catalog-name-folds');

export const CATALOG_NAME_FOLDS_MIGRATION_MILLIS = 1790788193848;

const COLLISION_SAMPLE_SIZE = 20;

export interface FoldCollision {
  readonly kind: 'doc' | 'folder';
  readonly parentFolderId: string | null;
  readonly ids: readonly string[];
}

export function summarizeFoldCollisions(collisions: readonly FoldCollision[]) {
  const ids = collisions.flatMap((collision) => collision.ids);
  return {
    groups: collisions.length,
    records: ids.length,
    sampleIds: ids.slice(0, COLLISION_SAMPLE_SIZE),
  };
}

interface CatalogRow {
  readonly id: string;
  readonly project_id: string;
  readonly parent_folder_id: string | null;
  readonly name: string;
  readonly deleted_at: number | null;
}

export function backfillCatalogNameFolds(conn: BrainTransaction): FoldCollision[] {
  const collisions = [...foldTable(conn, 'folder'), ...foldTable(conn, 'doc')];
  if (collisions.length > 0) {
    log.warn(
      { collisions: summarizeFoldCollisions(collisions) },
      'live catalog names collide once Unicode-normalized; the oldest of each group keeps the fold and the rest stay addressable only by their exact spelling until renamed',
    );
  }
  return collisions;
}

function foldTable(conn: BrainTransaction, kind: FoldCollision['kind']): FoldCollision[] {
  const [table, idColumn] = kind === 'doc' ? ['docs', 'doc_id'] : ['folders', 'folder_id'];
  conn.wrote(kind === 'doc' ? 'document' : 'folder');
  const setFold = (row: CatalogRow) =>
    conn.query(`UPDATE ${table} SET name_fold = $1 WHERE ${idColumn} = $2`, [
      foldCatalogName(row.name),
      row.id,
    ]);
  const rows = conn.query<CatalogRow>(
    `SELECT ${idColumn} AS id, project_id, parent_folder_id, name, deleted_at
       FROM ${table} ORDER BY created_at, ${idColumn}`,
  ).rows;
  const liveGroups = new Map<string, { readonly owner: CatalogRow; readonly rest: CatalogRow[] }>();
  for (const row of rows) {
    if (row.deleted_at !== null) {
      setFold(row);
      continue;
    }
    const key = JSON.stringify([row.project_id, row.parent_folder_id, foldCatalogName(row.name)]);
    const group = liveGroups.get(key);
    if (group) group.rest.push(row);
    else liveGroups.set(key, { owner: row, rest: [] });
  }

  const collisions: FoldCollision[] = [];
  for (const { owner, rest } of liveGroups.values()) {
    setFold(owner);
    if (rest.length === 0) continue;
    collisions.push({
      kind,
      parentFolderId: owner.parent_folder_id,
      ids: [owner.id, ...rest.map((row) => row.id)],
    });
  }
  return collisions;
}
