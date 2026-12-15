import type { BigIntStats } from 'node:fs';
import type { SQLOutputValue } from 'node:sqlite';

export type FileId = `${bigint}`;

const FILE_ID = /^(0|-?[1-9]\d{0,18})$/;
const FILE_ID_COLUMNS: ReadonlySet<string> = new Set(['inode', 'local_inode']);

export function fileIdOf(stats: Pick<BigIntStats, 'ino'>): FileId {
  return `${stats.ino}`;
}

export function parseFileId(value: unknown): FileId | null {
  return typeof value === 'string' && isFileId(value) ? value : null;
}

export function fileIdOfIdentity(fileIdentity: string): FileId | null {
  const [, ino, ...rest] = fileIdentity.split(':');
  return ino === undefined || rest.length > 0 ? null : parseFileId(ino);
}

export function fileIdsAsText(columns: string): string {
  return columns
    .split(',')
    .map((column) => column.trim())
    .map((column) =>
      FILE_ID_COLUMNS.has(column) ? `CAST(${column} AS TEXT) AS ${column}` : column,
    )
    .join(', ');
}

export function optFileId(value: SQLOutputValue): FileId | null {
  return value === null ? null : reqFileId(value);
}

export function reqFileId(value: SQLOutputValue): FileId {
  if (typeof value === 'string' && isFileId(value)) return value;
  throw new TypeError(`custody: expected a file ID read as text, got ${typeof value}`);
}

function isFileId(text: string): text is FileId {
  if (!FILE_ID.test(text)) return false;
  const value = BigInt(text);
  return BigInt.asIntN(64, value) === value;
}
