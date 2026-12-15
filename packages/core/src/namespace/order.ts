import { extensionOf } from '../utils/extension.ts';

export const DIRECTORY_SORT_ORDERS = [
  'default',
  'mixed',
  'files_first',
  'type',
  'modified',
  'folders_nests_files',
] as const;

export const DIRECTORY_LEXICOGRAPHIC_ORDERS = ['default', 'upper', 'lower', 'unicode'] as const;

export type DirectorySortOrder = (typeof DIRECTORY_SORT_ORDERS)[number];
export type DirectoryLexicographicOrder = (typeof DIRECTORY_LEXICOGRAPHIC_ORDERS)[number];
export type NamespaceEntryKind = 'folder' | 'document' | 'asset' | 'symlink';

export interface DirectorySortSpec {
  readonly order: DirectorySortOrder;
  readonly lexicographic: DirectoryLexicographicOrder;
  readonly reverse: boolean;
}

export const DEFAULT_DIRECTORY_SORT: DirectorySortSpec = {
  order: 'default',
  lexicographic: 'default',
  reverse: false,
};

export interface NamespaceOrderEntry {
  readonly kind: NamespaceEntryKind;
  readonly sourceId: string;
  readonly name: string;
  readonly sortExtension: string;
  readonly contentModifiedAt: number;
}

type OrderValue = number | string | Uint8Array;

const KIND_RANK: Readonly<Record<NamespaceEntryKind, number>> = {
  folder: 0,
  document: 1,
  asset: 2,
  symlink: 3,
};

const utf8 = new TextEncoder();

function pushUint32(bytes: number[], value: number): void {
  bytes.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

export function namespaceNaturalKey(name: string): Uint8Array {
  const normalized = name.normalize('NFD').toLocaleLowerCase('en-US');
  const characters = [...normalized];
  const bytes: number[] = [];
  for (let index = 0; index < characters.length; ) {
    const character = characters[index] ?? '';
    if (character >= '0' && character <= '9') {
      let end = index + 1;
      while ((characters[end] ?? '') >= '0' && (characters[end] ?? '') <= '9') end += 1;
      const run = characters.slice(index, end).join('');
      const significant = run.replace(/^0+(?=\d)/, '');
      bytes.push(1);
      pushUint32(bytes, significant.length);
      for (const digit of significant) bytes.push(Number(digit) + 1);
      bytes.push(0);
      pushUint32(bytes, run.length);
      index = end;
      continue;
    }
    bytes.push(2);
    pushUint32(bytes, character.codePointAt(0) ?? 0);
    index += 1;
  }
  bytes.push(0);
  return Uint8Array.from(bytes);
}

export function namespaceSortExtension(fileName: string): string {
  const extension = extensionOf(fileName);
  return extension === '' ? '' : `.${extension}`;
}

export function namespaceUnicodeKey(name: string): Uint8Array {
  return utf8.encode(name);
}

export function namespaceCaseRanks(name: string): {
  readonly upperRank: 0 | 1 | 2;
  readonly lowerRank: 0 | 1 | 2;
} {
  const first = [...name][0] ?? '';
  const upper = first.toLocaleUpperCase('en-US');
  const lower = first.toLocaleLowerCase('en-US');
  if (upper === lower) return { upperRank: 1, lowerRank: 1 };
  if (first === upper) return { upperRank: 0, lowerRank: 2 };
  if (first === lower) return { upperRank: 2, lowerRank: 0 };
  return { upperRank: 1, lowerRank: 1 };
}

export function compareNamespaceBytes(left: Uint8Array, right: Uint8Array): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return left.length === right.length ? 0 : left.length < right.length ? -1 : 1;
}

function compareValues(left: OrderValue, right: OrderValue): number {
  if (left instanceof Uint8Array && right instanceof Uint8Array)
    return compareNamespaceBytes(left, right);
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function namespaceSortGroup(kind: NamespaceEntryKind, order: DirectorySortOrder): number {
  if (order === 'mixed') return 0;
  if (order === 'files_first') return kind === 'folder' ? 1 : 0;
  return kind === 'folder' ? 0 : 1;
}

function lexicographicValues(
  entry: NamespaceOrderEntry,
  lexicographic: DirectoryLexicographicOrder,
): OrderValue[] {
  if (lexicographic === 'unicode') return [namespaceUnicodeKey(entry.name)];
  const natural = namespaceNaturalKey(entry.name);
  if (lexicographic === 'upper')
    return [namespaceCaseRanks(entry.name).upperRank, natural, entry.name];
  if (lexicographic === 'lower')
    return [namespaceCaseRanks(entry.name).lowerRank, natural, entry.name];
  return [natural, entry.name];
}

function primaryValues(entry: NamespaceOrderEntry, sort: DirectorySortSpec): OrderValue[] {
  const lexicographic = lexicographicValues(entry, sort.lexicographic);
  if (sort.order === 'type' && entry.kind !== 'folder')
    return [entry.sortExtension, ...lexicographic];
  if (sort.order === 'modified') return [entry.contentModifiedAt, ...lexicographic];
  return lexicographic;
}

export function compareNamespaceOrderEntries(
  left: NamespaceOrderEntry,
  right: NamespaceOrderEntry,
  sort: DirectorySortSpec,
): number {
  const multiplier = sort.reverse ? -1 : 1;
  const group =
    (namespaceSortGroup(left.kind, sort.order) - namespaceSortGroup(right.kind, sort.order)) *
    multiplier;
  if (group !== 0) return group;
  const a = primaryValues(left, sort);
  const b = primaryValues(right, sort);
  for (let index = 0; index < a.length; index += 1) {
    const direction = sort.order === 'modified' && index === 0 ? -multiplier : multiplier;
    const compared = compareValues(a[index] ?? '', b[index] ?? '') * direction;
    if (compared !== 0) return compared;
  }
  const kind = (KIND_RANK[left.kind] - KIND_RANK[right.kind]) * multiplier;
  if (kind !== 0) return kind;
  return left.sourceId < right.sourceId
    ? -multiplier
    : left.sourceId > right.sourceId
      ? multiplier
      : 0;
}

export function directorySortSpecKey(sort: DirectorySortSpec): string {
  return `${sort.order}:${sort.lexicographic}:${sort.reverse ? 'r' : 'f'}`;
}
