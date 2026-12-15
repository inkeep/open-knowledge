import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb, BrainQueryable } from '../db/contract.ts';
import { type CleanupRun, cleanupDocument } from './cleanup.ts';

export type ErasedSubject =
  | {
      readonly kind: 'doc';
      readonly id: string;
      readonly brainId: string;
      readonly names: readonly string[];
      readonly linkIds: readonly number[];
    }
  | { readonly kind: 'asset'; readonly id: string }
  | { readonly kind: 'folder'; readonly id: string };

export type ErasedKind = ErasedSubject['kind'];

export interface LeftoverOptions {
  readonly removedDocsRecords?: () => Promise<readonly string[]>;
}

export const DISCLOSED_LEFTOVER_TABLES: readonly string[] = [
  'local_displaced_versions',
  'recent_writes',
];

export const LINK_ID_COLUMNS: readonly (readonly [table: string, column: string])[] = [
  ['lg_doc', 'id'],
  ['lg_edge', 'source_id'],
  ['lg_edge', 'target_id'],
  ['lg_ext', 'source_id'],
  ['lg_dep', 'source_id'],
  ['lg_tag', 'source_id'],
];

export const SUBJECT_COLUMNS: Readonly<
  Record<
    ErasedKind,
    {
      readonly idColumn: string;
      readonly feedKind: string;
      readonly named: readonly (readonly [table: string, column: string])[];
    }
  >
> = {
  doc: {
    idColumn: 'doc_id',
    feedKind: 'doc',
    named: [
      ['assets', 'demoted_from_doc_id'],
      ['uploads', 'demoted_from_doc_id'],
      ['asset_link', 'page_id'],
    ],
  },
  asset: {
    idColumn: 'asset_id',
    feedKind: 'asset',
    named: [],
  },
  folder: {
    idColumn: 'folder_id',
    feedKind: 'folder',
    named: [
      ['folders', 'parent_folder_id'],
      ['docs', 'parent_folder_id'],
      ['assets', 'parent_folder_id'],
      ['uploads', 'parent_folder_id'],
    ],
  },
};

async function countWhere(
  db: BrainQueryable,
  table: string,
  where: string,
  params: readonly unknown[],
): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM "${table}" WHERE ${where}`,
    params,
  );
  return Number(rows[0]?.n ?? 0);
}

export async function tablesWithColumn(
  db: BrainQueryable,
  column: string,
): Promise<readonly string[]> {
  const { rows } = await db.query<{ name: string }>(
    `SELECT DISTINCT m.name FROM sqlite_master m, pragma_table_info(m.name) c
      WHERE m.type = 'table' AND c.name = ? ORDER BY m.name`,
    [column],
  );
  return rows.map(({ name }) => name);
}

export async function erasedPage(db: BrainQueryable, docId: string): Promise<ErasedSubject> {
  const { rows } = await db.query<{ brain_id: string; name: string }>(
    'SELECT brain_id, name FROM docs WHERE doc_id = ?',
    [docId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error(`no page ${docId} to describe before its erase`);
  const links = await db.query<{ id: number }>('SELECT id FROM lg_doc WHERE doc_id = ?', [docId]);
  return {
    kind: 'doc',
    id: docId,
    brainId: row.brain_id,
    names: [row.name],
    linkIds: links.rows.map(({ id }) => Number(id)),
  };
}

export async function leftoversNaming(
  db: BrainQueryable,
  subject: ErasedSubject,
  options: LeftoverOptions = {},
): Promise<Record<string, number>> {
  const columns = SUBJECT_COLUMNS[subject.kind];
  const found: Record<string, number> = {};
  const note = (store: string, n: number) => {
    if (n > 0) found[store] = (found[store] ?? 0) + n;
  };
  for (const table of await tablesWithColumn(db, columns.idColumn)) {
    if (DISCLOSED_LEFTOVER_TABLES.includes(table)) continue;
    note(table, await countWhere(db, table, `"${columns.idColumn}" = ?`, [subject.id]));
  }
  for (const [table, column] of columns.named)
    note(`${table}.${column}`, await countWhere(db, table, `"${column}" = ?`, [subject.id]));
  note(
    `brain_feed.${columns.feedKind}`,
    await countWhere(db, 'brain_feed', 'kind = ? AND entity_id = ?', [
      columns.feedKind,
      subject.id,
    ]),
  );
  if (subject.kind !== 'doc') return found;
  for (const name of subject.names)
    note(
      `removed_docs_journal.doc_name:${name}`,
      await countWhere(db, 'removed_docs_journal', 'brain_id = ? AND doc_name = ?', [
        subject.brainId,
        name,
      ]),
    );
  for (const id of subject.linkIds)
    for (const [table, column] of LINK_ID_COLUMNS)
      note(`${table}.${column}`, await countWhere(db, table, `"${column}" = ?`, [id]));
  if (options.removedDocsRecords !== undefined) {
    const recorded = await options.removedDocsRecords();
    note('removed-docs.json', recorded.filter((name) => subject.names.includes(name)).length);
  }
  return found;
}

export async function eraseDeletedPage(
  db: BrainDb,
  docId: string,
  leaseKey: string,
): Promise<CleanupRun['outcome']> {
  await db.query(
    'UPDATE docs SET deleted_at = COALESCE(deleted_at, ?), restorable_until = NULL WHERE doc_id = ?',
    [db.now(), docId],
  );
  const run = await cleanupDocument({
    db,
    archive: { deletePrefix: async () => ({ ok: true, deleted: 0, more: false }) },
    leaseKey,
    docId: parseDocId(docId),
  });
  return run.outcome;
}
