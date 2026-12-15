import type { DependencyKey } from '@inkeep/openknowledge-server/storage-runtime';
import type { StoredOccurrence } from './occurrences.ts';
import { isRenameCandidateKey, type RenameCandidateKey } from './rename-keys.ts';

type LinkStateTable = 'lg_doc' | 'link_resolve_pending';

export class UnreadableLinkStateError extends Error {
  readonly table: LinkStateTable;
  readonly rowId: number;

  constructor(table: LinkStateTable, rowId: number, cause: unknown) {
    super(`${table} row ${rowId} holds stored link state that does not parse`, { cause });
    this.name = 'UnreadableLinkStateError';
    this.table = table;
    this.rowId = rowId;
  }
}

function parseList<T>(
  table: LinkStateTable,
  rowId: number,
  text: string,
  isItem: (item: unknown) => item is T,
): T[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new UnreadableLinkStateError(table, rowId, error);
  }
  if (!Array.isArray(value) || !value.every(isItem))
    throw new UnreadableLinkStateError(
      table,
      rowId,
      new TypeError('stored link state is not a list of the expected items'),
    );
  return value;
}

function isString(item: unknown): item is string {
  return typeof item === 'string';
}

function isDependencyKey(item: unknown): item is DependencyKey {
  return typeof item === 'string' && /^[pbfx]:/.test(item);
}

function isLinkPageDep(item: unknown): item is DependencyKey | RenameCandidateKey {
  return isDependencyKey(item) || (typeof item === 'string' && isRenameCandidateKey(item));
}

function isNullableString(item: unknown): item is string | null {
  return item === null || typeof item === 'string';
}

function isStoredOccurrence(item: unknown): item is StoredOccurrence {
  if (!Array.isArray(item)) return false;
  switch (item[0]) {
    case 0:
    case 1:
      return item.length === 3 && isString(item[1]) && isNullableString(item[2]);
    case 2:
      return item.length === 2 && isString(item[1]);
    case 3:
      return item.length === 3 && isString(item[1]) && isString(item[2]);
    default:
      return false;
  }
}

export function parseDocIds(table: LinkStateTable, rowId: number, text: string): string[] {
  return parseList(table, rowId, text, isString);
}

export function parseDependencyKeys(
  table: LinkStateTable,
  rowId: number,
  text: string,
): DependencyKey[] {
  return parseList(table, rowId, text, isDependencyKey);
}

export function parseLinkPageDeps(
  rowId: number,
  text: string,
): (DependencyKey | RenameCandidateKey)[] {
  return parseList('lg_doc', rowId, text, isLinkPageDep);
}

export function parseStoredOccurrences(rowId: number, text: string): StoredOccurrence[] {
  return parseList('lg_doc', rowId, text, isStoredOccurrence);
}
