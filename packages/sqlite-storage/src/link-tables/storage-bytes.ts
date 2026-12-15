import { getTableColumns, getTableName } from 'drizzle-orm';
import {
  lgBackfillRetry,
  lgDep,
  lgDoc,
  lgEdge,
  lgExt,
  lgMirrorWait,
  lgRename,
  lgState,
  lgTag,
  linkResolvePending,
  linkResolveQueue,
} from '../db/link-tables-schema.ts';

export const LINK_STORAGE_FIELDS = ['link_rows', 'link_bytes'] as const;

const LINK_TABLES = [
  lgDoc,
  lgEdge,
  lgExt,
  lgDep,
  lgTag,
  linkResolvePending,
  linkResolveQueue,
  lgState,
  lgMirrorWait,
  lgRename,
  lgBackfillRetry,
].map((table) => ({
  name: getTableName(table),
  columns: Object.values(getTableColumns(table)).map((column) => column.name),
}));

export function linkStorageSql(rowFixedBytes: number): string {
  const rows = LINK_TABLES.map(({ name }) => `(SELECT COUNT(*) FROM ${name})`).join(' + ');
  const bytes = LINK_TABLES.map(({ name, columns }) => {
    const columnBytes = columns
      .map((column) => `COALESCE(length(CAST(${column} AS BLOB)), 0)`)
      .join(' + ');
    return `(SELECT COALESCE(SUM(${columnBytes} + ${rowFixedBytes}), 0) FROM ${name})`;
  }).join('\n    + ');
  return `SELECT ${rows},\n  ${bytes}`;
}
