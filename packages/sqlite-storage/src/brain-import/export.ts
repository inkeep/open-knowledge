import { getTableColumns } from 'drizzle-orm';
import type { BrainQueryable } from '../db/contract.ts';
import { docUpdates } from '../db/schema.ts';
import { readStoredDocFileName } from '../db/stored-brain-names.ts';
import { splitDocFileName } from '../registry/catalog/names.ts';
import {
  BRAIN_IMPORT_FORMAT_VERSION,
  type BrainImportBatch,
  type BrainImportCounts,
  type BrainImportManifest,
  BrainImportRefusedError,
  type BrainImportRow,
  type BrainImportTable,
  currentMigrationTag,
  encodeImportValue,
  importValueBytes,
} from './format.ts';

export const DEFAULT_IMPORT_BATCH_BYTES = 3 * 1024 * 1024;
const MAX_ROWS_PER_BATCH = 2000;

export interface BrainImportExportOptions {
  readonly ownerLocalIds: readonly string[];
  readonly batchBytes?: number;
}

export interface BrainImportTableQuery {
  readonly table: BrainImportTable;
  readonly sql: string;
}

export const DOCUMENT_UPDATE_COLUMNS = Object.values(getTableColumns(docUpdates))
  .map((column) => column.name)
  .join(', ');

const LIVE_DOCS = 'SELECT doc_id FROM docs WHERE deleted_at IS NULL';
const LIVE_SYMLINKS = 'SELECT symlink_id FROM symlinks WHERE deleted_at IS NULL';

export const BRAIN_IMPORT_HEAD_QUERIES: readonly BrainImportTableQuery[] = [
  { table: 'principals', sql: 'SELECT * FROM principals ORDER BY principal_id' },
  {
    table: 'directory_revisions',
    sql: 'SELECT * FROM directory_revisions ORDER BY parent_folder_key',
  },
  { table: 'docs', sql: 'SELECT * FROM docs WHERE deleted_at IS NULL ORDER BY doc_id' },
  {
    table: 'symlinks',
    sql: 'SELECT * FROM symlinks WHERE deleted_at IS NULL ORDER BY symlink_id',
  },
  {
    table: 'catalog_events',
    sql: `SELECT * FROM catalog_events WHERE asset_id IS NULL
            AND (symlink_id IS NULL OR symlink_id IN (${LIVE_SYMLINKS}))
            AND (doc_id IS NULL OR doc_id IN (${LIVE_DOCS}))
            AND (folder_id IS NULL OR folder_id IN (SELECT folder_id FROM folders WHERE deleted_at IS NULL))
          ORDER BY event_id`,
  },
];

export function encodeImportRow(raw: Record<string, unknown>): BrainImportRow {
  const row: BrainImportRow = {};
  for (const [column, value] of Object.entries(raw)) row[column] = encodeImportValue(value);
  return row;
}

function rowBytes(row: BrainImportRow): number {
  let bytes = 0;
  for (const value of Object.values(row)) bytes += importValueBytes(value);
  return bytes;
}

class BatchWriter {
  readonly #budget: number;
  #table: BrainImportTable | undefined;
  #rows: BrainImportRow[] = [];
  #bytes = 0;
  readonly counts: Record<string, number> = {};

  constructor(budget: number) {
    this.#budget = budget;
  }

  *push(table: BrainImportTable, row: BrainImportRow): Generator<BrainImportBatch> {
    const bytes = rowBytes(row);
    if (
      this.#table !== undefined &&
      (this.#table !== table ||
        this.#bytes + bytes > this.#budget ||
        this.#rows.length >= MAX_ROWS_PER_BATCH)
    )
      yield* this.flush();
    this.#table = table;
    this.#rows.push(row);
    this.#bytes += bytes;
    this.counts[table] = (this.counts[table] ?? 0) + 1;
  }

  *flush(): Generator<BrainImportBatch> {
    if (this.#table === undefined || this.#rows.length === 0) return;
    yield {
      formatVersion: BRAIN_IMPORT_FORMAT_VERSION,
      table: this.#table,
      rows: this.#rows,
    };
    this.#table = undefined;
    this.#rows = [];
    this.#bytes = 0;
  }
}

async function liveFoldersParentFirst(db: BrainQueryable): Promise<Record<string, unknown>[]> {
  const rows = (
    await db.query<Record<string, unknown>>(
      'SELECT * FROM folders WHERE deleted_at IS NULL ORDER BY folder_id',
    )
  ).rows;
  const byParent = new Map<string | null, Record<string, unknown>[]>();
  for (const row of rows) {
    const parent = (row.parent_folder_id as string | null) ?? null;
    const siblings = byParent.get(parent) ?? [];
    siblings.push(row);
    byParent.set(parent, siblings);
  }
  const ordered: Record<string, unknown>[] = [];
  const queue = [...(byParent.get(null) ?? [])];
  while (queue.length > 0) {
    const next = queue.shift();
    if (!next) break;
    ordered.push(next);
    queue.push(...(byParent.get(next.folder_id as string) ?? []));
  }
  if (ordered.length !== rows.length)
    throw new BrainImportRefusedError(
      'orphaned-folder',
      'A live folder has no live parent in the local brain',
    );
  return ordered;
}

export async function readSourceMigrationTag(
  db: BrainQueryable,
): Promise<{ readonly tag: string; readonly count: number }> {
  const rows = (
    await db.query<{ hash: string }>('SELECT hash FROM __drizzle_migrations ORDER BY created_at')
  ).rows;
  const last = rows.at(-1);
  if (!last)
    throw new BrainImportRefusedError('unreadable-source', 'The local brain has no schema history');
  return { tag: last.hash, count: rows.length };
}

export async function documentIdsByName(db: BrainQueryable): Promise<Map<string, string>> {
  const folderRows = (
    await db.query<{ folder_id: string; parent_folder_id: string | null; name: string }>(
      'SELECT folder_id, parent_folder_id, name FROM folders WHERE deleted_at IS NULL',
    )
  ).rows;
  const folders = new Map(folderRows.map((row) => [row.folder_id, row]));
  const pathCache = new Map<string, string>();
  const folderPath = (id: string | null): string => {
    if (id === null) return '';
    const cached = pathCache.get(id);
    if (cached !== undefined) return cached;
    const folder = folders.get(id);
    if (!folder) return '';
    const parent = folderPath(folder.parent_folder_id);
    const path = parent ? `${parent}/${folder.name}` : folder.name;
    pathCache.set(id, path);
    return path;
  };
  const docRows = (
    await db.query<{ doc_id: string; parent_folder_id: string | null; name: string }>(
      `SELECT doc_id, parent_folder_id, ${await readStoredDocFileName(db)} AS name FROM docs WHERE deleted_at IS NULL`,
    )
  ).rows;
  const byName = new Map<string, string>();
  for (const doc of docRows) {
    const parent = folderPath(doc.parent_folder_id);
    const { leaf } = splitDocFileName(doc.name);
    byName.set(parent ? `${parent}/${leaf}` : leaf, doc.doc_id);
  }
  return byName;
}

export interface BrainImportEntry {
  readonly table: BrainImportTable;
  readonly row: BrainImportRow;
}

export async function* brainImportCatalogEntries(
  db: BrainQueryable,
): AsyncGenerator<BrainImportEntry, readonly Record<string, unknown>[]> {
  const [principals, directories, liveDocs, links, events] = await Promise.all(
    BRAIN_IMPORT_HEAD_QUERIES.map(
      async (query) => (await db.query<Record<string, unknown>>(query.sql)).rows,
    ),
  );
  for (const row of principals) yield { table: 'principals', row: encodeImportRow(row) };
  for (const row of await liveFoldersParentFirst(db))
    yield { table: 'folders', row: encodeImportRow(row) };
  for (const row of directories) yield { table: 'directory_revisions', row: encodeImportRow(row) };
  for (const row of liveDocs) yield { table: 'docs', row: encodeImportRow(row) };
  for (const row of links) yield { table: 'symlinks', row: encodeImportRow(row) };
  for (const row of events) yield { table: 'catalog_events', row: encodeImportRow(row) };
  return liveDocs;
}

export const BRAIN_IMPORT_TRAILING_QUERIES: readonly BrainImportTableQuery[] = [
  {
    table: 'comment_threads',
    sql: `SELECT * FROM comment_threads WHERE doc_id IN (${LIVE_DOCS}) AND deleted_at IS NULL ORDER BY thread_id`,
  },
  {
    table: 'comment_messages',
    sql: `SELECT * FROM comment_messages WHERE deleted_at IS NULL AND thread_id IN (SELECT thread_id FROM comment_threads WHERE doc_id IN (${LIVE_DOCS}) AND deleted_at IS NULL) ORDER BY thread_id, created_at, rowid`,
  },
  { table: 'skill_imports', sql: 'SELECT * FROM skill_imports ORDER BY skill_name' },
  {
    table: 'skill_baselines',
    sql: 'SELECT * FROM skill_baselines ORDER BY capture_id',
  },
  {
    table: 'skill_baseline_chunks',
    sql: 'SELECT * FROM skill_baseline_chunks ORDER BY capture_id, chunk_index',
  },
];

export async function* brainImportTrailingEntries(
  db: BrainQueryable,
): AsyncGenerator<BrainImportEntry> {
  for (const query of BRAIN_IMPORT_TRAILING_QUERIES)
    for (const row of (await db.query<Record<string, unknown>>(query.sql)).rows)
      yield { table: query.table, row: encodeImportRow(row) };
}

export async function* exportBrainImportBatches(
  db: BrainQueryable,
  options: BrainImportExportOptions,
): AsyncGenerator<BrainImportBatch, BrainImportCounts> {
  const writer = new BatchWriter(options.batchBytes ?? DEFAULT_IMPORT_BATCH_BYTES);
  const catalog = brainImportCatalogEntries(db);
  let entry = await catalog.next();
  while (!entry.done) {
    yield* writer.push(entry.value.table, entry.value.row);
    entry = await catalog.next();
  }
  for (const doc of entry.value) {
    const docId = doc.doc_id as string;
    const updates = (
      await db.query<Record<string, unknown>>(
        `SELECT ${DOCUMENT_UPDATE_COLUMNS} FROM doc_updates WHERE doc_id = ? ORDER BY epoch, seq`,
        [docId],
      )
    ).rows;
    for (const update of updates) {
      yield* writer.push('doc_updates', encodeImportRow(update));
      if (Number(update.chunk_count) > 1) {
        const chunks = (
          await db.query<Record<string, unknown>>(
            'SELECT * FROM doc_update_chunks WHERE doc_id = ? AND epoch = ? AND seq = ? ORDER BY chunk_index',
            [docId, update.epoch, update.seq],
          )
        ).rows;
        for (const chunk of chunks) yield* writer.push('doc_update_chunks', encodeImportRow(chunk));
      }
    }
  }
  for await (const trailing of brainImportTrailingEntries(db))
    yield* writer.push(trailing.table, trailing.row);
  yield* writer.flush();
  return writer.counts;
}

export interface BrainImportPayload {
  readonly manifest: BrainImportManifest;
  readonly batches: BrainImportBatch[];
}

export async function buildBrainImportManifest(
  db: BrainQueryable,
  options: BrainImportExportOptions,
): Promise<BrainImportPayload> {
  const source = await readSourceMigrationTag(db);
  const current = currentMigrationTag();
  if (source.tag !== current.tag)
    throw new BrainImportRefusedError(
      source.count > current.count ? 'source-schema-newer' : 'source-schema-older',
      'The local brain database is on a different schema than this app',
    );
  const batches: BrainImportBatch[] = [];
  const iterator = exportBrainImportBatches(db, options);
  let result = await iterator.next();
  while (!result.done) {
    batches.push(result.value);
    result = await iterator.next();
  }
  return {
    manifest: {
      formatVersion: BRAIN_IMPORT_FORMAT_VERSION,
      migrationTag: current.tag,
      migrationCount: current.count,
      ownerLocalIds: [...options.ownerLocalIds],
      counts: result.value,
      batches: batches.length,
    },
    batches,
  };
}
