import { createHash } from 'node:crypto';
import { getTableColumns, type Table } from 'drizzle-orm';
import { encodeImportRow } from '../brain-import/export.ts';
import {
  BrainImportRefusedError,
  type BrainImportRow,
  decodeImportValue,
} from '../brain-import/format.ts';
import type { BrainTransaction } from '../db/contract.ts';
import { type AssetDigestKind, assets, assetVersions, catalogEvents } from '../db/schema.ts';
import { assetStoredLeafOf } from '../registry/asset-records.ts';
import { BrainCopyRefusedError } from './ids.ts';
import type { BrainCopyPaging } from './source.ts';

export const BRAIN_COPY_FILE_TABLES = ['assets', 'asset_versions', 'catalog_events'] as const;
export type BrainCopyFileTable = (typeof BRAIN_COPY_FILE_TABLES)[number];

export interface BrainCopyFileEntry {
  readonly table: BrainCopyFileTable;
  readonly row: BrainImportRow;
}

export interface BrainCopyFileBatch {
  readonly table: BrainCopyFileTable;
  readonly rows: readonly BrainImportRow[];
}

export const BRAIN_COPY_FILE_KEYS: Readonly<Record<BrainCopyFileTable, readonly string[]>> = {
  assets: ['asset_id'],
  asset_versions: ['asset_id', 'seq'],
  catalog_events: ['event_id'],
};

const FILE_TABLES: Readonly<Record<BrainCopyFileTable, Table>> = {
  assets,
  asset_versions: assetVersions,
  catalog_events: catalogEvents,
};

const ORDER: Readonly<Record<BrainCopyFileTable, string>> = {
  assets: 'asset_id',
  asset_versions: 'asset_id, seq',
  catalog_events: 'event_id',
};

const FILTER: Readonly<Record<BrainCopyFileTable, string>> = {
  assets: 'deleted_at IS NULL',
  asset_versions: '1 = 1',
  catalog_events: 'asset_id IS NOT NULL',
};

const columnCache = new Map<BrainCopyFileTable, ReadonlySet<string>>();

function columnsOf(table: BrainCopyFileTable): ReadonlySet<string> {
  let cached = columnCache.get(table);
  if (cached === undefined) {
    cached = new Set(
      Object.values(getTableColumns(FILE_TABLES[table])).map((column) => column.name),
    );
    columnCache.set(table, cached);
  }
  return cached;
}

export function insertCopiedFileBatch(
  tx: BrainTransaction,
  batch: BrainCopyFileBatch,
  projectId: string,
): void {
  const allowed = columnsOf(batch.table);
  for (const raw of batch.rows) {
    const row: Record<string, string | number | null | Uint8Array> = {};
    for (const [column, value] of Object.entries(raw)) {
      if (!allowed.has(column))
        throw new BrainImportRefusedError(
          'invalid-record',
          `Copied file column ${batch.table}.${column} is not part of this brain's schema`,
        );
      row[column] = decodeImportValue(value);
    }
    if (batch.table === 'catalog_events' && (row.asset_id ?? null) === null)
      throw new BrainImportRefusedError(
        'invalid-record',
        'A batch of copied files carries only the catalog events of files',
      );
    if (allowed.has('brain_id')) row.brain_id = projectId;
    const columns = Object.keys(row);
    tx.query(
      `INSERT INTO ${batch.table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      columns.map((column) => row[column] ?? null),
    );
  }
  if (batch.table !== 'catalog_events') tx.wrote('asset');
}

const PAGE_ROWS = 500;

export function* copiedFileRows(
  tx: BrainTransaction,
  table: BrainCopyFileTable,
  paging: BrainCopyPaging = {},
): Generator<BrainImportRow> {
  const limit = paging.rowsPerPage ?? PAGE_ROWS;
  for (let offset = 0; ; offset += limit) {
    const rows = tx.query<Record<string, unknown>>(
      `SELECT * FROM ${table} WHERE ${FILTER[table]} ORDER BY ${ORDER[table]} LIMIT ? OFFSET ?`,
      [limit, offset],
    ).rows;
    for (const row of rows) yield encodeImportRow(row);
    if (rows.length < limit) return;
  }
}

export interface BrainCopyFilesReceipt {
  readonly digest: string;
  readonly counts: {
    readonly files: number;
    readonly versions: number;
    readonly events: number;
  };
}

function compareKeys(table: BrainCopyFileTable, left: BrainImportRow, right: BrainImportRow) {
  for (const column of BRAIN_COPY_FILE_KEYS[table]) {
    const a = left[column] ?? null;
    const b = right[column] ?? null;
    if (a === b) continue;
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    return String(a) < String(b) ? -1 : 1;
  }
  return 0;
}

function receiptLine(table: BrainCopyFileTable, row: BrainImportRow): string {
  const columns = Object.keys(row).sort();
  return `${table}|${JSON.stringify(columns.map((column) => [column, row[column] ?? null]))}\n`;
}

function filesReceipt(rowsOf: (table: BrainCopyFileTable) => Iterable<BrainImportRow>) {
  const overall = createHash('sha256');
  const counted: Record<BrainCopyFileTable, number> = {
    assets: 0,
    asset_versions: 0,
    catalog_events: 0,
  };
  for (const table of BRAIN_COPY_FILE_TABLES)
    for (const row of rowsOf(table)) {
      overall.update(receiptLine(table, row));
      counted[table] += 1;
    }
  return {
    digest: overall.digest('hex'),
    counts: {
      files: counted.assets,
      versions: counted.asset_versions,
      events: counted.catalog_events,
    },
  };
}

export function brainCopyFilesReceipt(
  entries: readonly BrainCopyFileEntry[],
): BrainCopyFilesReceipt {
  return filesReceipt((table) =>
    entries
      .filter((entry) => entry.table === table)
      .map((entry) => entry.row)
      .sort((left, right) => compareKeys(table, left, right)),
  );
}

export function copiedFilesReceipt(
  tx: BrainTransaction,
  paging: BrainCopyPaging = {},
): BrainCopyFilesReceipt {
  return filesReceipt((table) => copiedFileRows(tx, table, paging));
}

export type BrainCopyFileDigest =
  | { readonly digestKind: Extract<AssetDigestKind, 'sha256'>; readonly partSize: null }
  | { readonly digestKind: Extract<AssetDigestKind, 'sha256-parts'>; readonly partSize: number };

export type BrainCopyFileObject = BrainCopyFileDigest & {
  readonly leaf: string;
  readonly byteLength: number;
  readonly sha256: string;
  readonly contentType: string;
  readonly file: string;
};

function text(row: BrainImportRow, column: string): string {
  const value = row[column];
  if (typeof value !== 'string')
    throw new BrainCopyRefusedError('asset-unreadable', `A stored file record holds no ${column}`, {
      column,
    });
  return value;
}

function count(row: BrainImportRow, column: string): number {
  const value = row[column];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new BrainCopyRefusedError('asset-unreadable', `A stored file record holds no ${column}`, {
      column,
    });
  return value;
}

function digestOf(row: BrainImportRow): BrainCopyFileDigest {
  const kind = row.digest_kind;
  if (kind === 'sha256') return { digestKind: kind, partSize: null };
  if (kind === 'sha256-parts' && typeof row.part_size === 'number' && row.part_size > 0)
    return { digestKind: kind, partSize: count(row, 'part_size') };
  throw new BrainCopyRefusedError(
    'asset-unreadable',
    `The file ${String(row.name)} records a ${String(kind)} digest with part size ${String(row.part_size)}, which the copy cannot check its bytes against`,
  );
}

export function fileObjectOf(
  table: BrainCopyFileTable,
  row: BrainImportRow,
  pathOf: (row: BrainImportRow) => string = (named) => text(named, 'name'),
): BrainCopyFileObject | null {
  if (table === 'catalog_events') return null;
  const sha256 = text(row, 'sha256');
  return {
    ...digestOf(row),
    leaf: assetStoredLeafOf({ storedKey: text(row, 'stored_key'), sha256, ext: text(row, 'ext') }),
    byteLength: count(row, 'byte_length'),
    sha256,
    contentType: text(row, 'content_type'),
    file:
      table === 'assets'
        ? `the file ${pathOf(row)}`
        : `version ${String(row.seq)} of the file ${pathOf(row)}`,
  };
}

export type BrainCopyFileContent = Pick<
  BrainCopyFileObject,
  'byteLength' | 'digestKind' | 'sha256' | 'partSize'
>;

export function sameFileContent(left: BrainCopyFileContent, right: BrainCopyFileContent): boolean {
  return (
    left.byteLength === right.byteLength &&
    left.digestKind === right.digestKind &&
    left.sha256 === right.sha256 &&
    left.partSize === right.partSize
  );
}

export function wipeCopiedFiles(tx: BrainTransaction): void {
  tx.query('DELETE FROM catalog_events WHERE asset_id IS NOT NULL');
  tx.query('DELETE FROM asset_versions');
  tx.query('DELETE FROM assets');
  tx.wrote('asset');
}
