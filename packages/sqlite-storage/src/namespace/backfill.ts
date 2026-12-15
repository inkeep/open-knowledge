import { randomBytes } from 'node:crypto';
import { namespaceSortExtension } from '@inkeep/openknowledge-core/namespace/order';
import type { BrainDb, WriteEntity } from '../db/contract.ts';
import { NAMESPACE_SORT_KEY_VERSION, namespaceSortMetadata } from './sort-key.ts';

const BATCH_SIZE = 500;

interface SortKeyTable {
  readonly id: string;
  readonly table: string;
  readonly entity: WriteEntity;
  readonly fileName: string | null;
}

const TABLES = [
  { table: 'folders', id: 'folder_id', entity: 'folder', fileName: null },
  {
    table: 'docs',
    id: 'doc_id',
    entity: 'document',
    fileName: 'name',
  },
  { table: 'assets', id: 'asset_id', entity: 'asset', fileName: 'name' },
  { table: 'uploads', id: 'upload_id', entity: 'upload', fileName: 'name' },
] as const satisfies readonly SortKeyTable[];

async function resetStaleKeys(db: BrainDb, brainId: string): Promise<void> {
  await db.transaction((tx) => {
    for (const { table, entity } of TABLES) {
      tx.wrote(entity);
      tx.query(
        `UPDATE ${table} SET sort_key = NULL, sort_unicode_key = NULL,
         sort_upper_rank = NULL, sort_lower_rank = NULL WHERE brain_id = ?`,
        [brainId],
      );
    }
  });
}

async function prepareNamespaceSortKeys(db: BrainDb, brainId: string): Promise<Buffer> {
  const brain = (
    await db.query<{
      namespace_cursor_secret: Uint8Array | null;
      namespace_sort_key_version: number;
    }>(
      'SELECT namespace_sort_key_version, namespace_cursor_secret FROM brains WHERE brain_id = ?',
      [brainId],
    )
  ).rows[0];
  if (brain === undefined)
    throw new Error(`Cannot prepare namespace keys for missing brain ${brainId}`);
  if (brain.namespace_sort_key_version > NAMESPACE_SORT_KEY_VERSION) {
    throw new Error(
      `Brain namespace sort keys use version ${brain.namespace_sort_key_version}, newer than supported version ${NAMESPACE_SORT_KEY_VERSION}`,
    );
  }
  if (
    brain.namespace_sort_key_version !== 0 &&
    brain.namespace_sort_key_version !== NAMESPACE_SORT_KEY_VERSION
  ) {
    await resetStaleKeys(db, brainId);
  }
  await db.transaction((tx) =>
    tx.query(
      'UPDATE brains SET namespace_sort_key_version = ? WHERE brain_id = ? AND namespace_sort_key_version <= ?',
      [NAMESPACE_SORT_KEY_VERSION, brainId, NAMESPACE_SORT_KEY_VERSION],
    ),
  );
  if (brain.namespace_cursor_secret !== null) return Buffer.from(brain.namespace_cursor_secret);
  const secret = randomBytes(32);
  const updated = await db.transaction((tx) =>
    tx.query(
      'UPDATE brains SET namespace_cursor_secret = ? WHERE brain_id = ? AND namespace_cursor_secret IS NULL',
      [secret, brainId],
    ),
  );
  if (updated.rowCount === 1) return secret;
  const raced = await db.query<{ namespace_cursor_secret: Uint8Array }>(
    'SELECT namespace_cursor_secret FROM brains WHERE brain_id = ?',
    [brainId],
  );
  const stored = raced.rows[0]?.namespace_cursor_secret;
  if (stored === undefined) throw new Error(`Namespace cursor secret is missing: ${brainId}`);
  return Buffer.from(stored);
}

async function backfillTable(
  db: BrainDb,
  brainId: string,
  { table, id, entity, fileName }: (typeof TABLES)[number],
): Promise<void> {
  for (;;) {
    const rows = await db.query<{ fileName: string; name: string; sourceId: string }>(
      `SELECT ${id} AS sourceId, name, ${fileName ?? 'name'} AS fileName FROM ${table}
       WHERE brain_id = ? AND (sort_key IS NULL OR sort_unicode_key IS NULL OR
         sort_upper_rank IS NULL OR sort_lower_rank IS NULL)
       ORDER BY ${id} LIMIT ?`,
      [brainId, BATCH_SIZE],
    );
    if (rows.rows.length === 0) return;
    await db.transaction((tx) => {
      tx.wrote(entity);
      for (const row of rows.rows) {
        const metadata = namespaceSortMetadata(row.name);
        tx.query(
          `UPDATE ${table} SET sort_key = ?, sort_unicode_key = ?, sort_upper_rank = ?,
           sort_lower_rank = ?${fileName === null ? '' : ', sort_extension = ?'}
           WHERE ${id} = ? AND brain_id = ?`,
          [
            metadata.defaultKey,
            metadata.unicodeKey,
            metadata.upperRank,
            metadata.lowerRank,
            ...(fileName === null ? [] : [namespaceSortExtension(row.fileName)]),
            row.sourceId,
            brainId,
          ],
        );
      }
    });
  }
}

export async function ensureNamespaceCursorSecret(db: BrainDb, brainId: string): Promise<Buffer> {
  return prepareNamespaceSortKeys(db, brainId);
}

export async function ensureNamespaceSortKeys(db: BrainDb, brainId: string): Promise<Buffer> {
  const secret = await prepareNamespaceSortKeys(db, brainId);
  for (const table of TABLES) await backfillTable(db, brainId, table);
  return secret;
}
