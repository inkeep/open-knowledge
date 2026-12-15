import {
  compareNamespaceBytes,
  type DirectorySortSpec,
  namespaceCaseRanks,
  namespaceNaturalKey,
  namespaceSortExtension,
  namespaceUnicodeKey,
} from '@inkeep/openknowledge-core/namespace/order';
import type {
  FileGroup,
  FileNameOrder,
  FileSortOrder,
} from '@inkeep/openknowledge-core/public-api';

export interface FilesOrder {
  readonly group: FileGroup;
  readonly sortBy: 'name' | 'extension' | 'updatedAt';
  readonly sortOrder: FileSortOrder;
  readonly nameOrder: FileNameOrder;
}

export interface FileOrderItem {
  readonly folder: boolean;
  readonly path: string;
  readonly id: string;
  readonly updatedAt: number;
}

export function filesOrderOf(sort: DirectorySortSpec): FilesOrder {
  const newestFirst = sort.order === 'modified';
  return {
    group: sort.order === 'mixed' ? 'none' : sort.order === 'files_first' ? 'files' : 'folders',
    sortBy: sort.order === 'type' ? 'extension' : newestFirst ? 'updatedAt' : 'name',
    sortOrder: newestFirst === sort.reverse ? 'asc' : 'desc',
    nameOrder: sort.lexicographic === 'default' ? 'natural' : sort.lexicographic,
  };
}

const UTF8 = new TextEncoder();

function leafOf(path: string): string {
  const trimmed = path.endsWith('/') ? path.slice(0, -1) : path;
  return trimmed.slice(trimmed.lastIndexOf('/') + 1);
}

function groupRank(item: FileOrderItem, group: FileGroup): number {
  if (group === 'none') return 0;
  return item.folder === (group === 'folders') ? 0 : 1;
}

function compareScalars(left: number | string, right: number | string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function comparePrimary(left: FileOrderItem, right: FileOrderItem, order: FilesOrder): number {
  if (order.sortBy === 'updatedAt') return compareScalars(left.updatedAt, right.updatedAt);
  if (order.sortBy === 'extension')
    return compareScalars(
      namespaceSortExtension(leafOf(left.path)).toLowerCase(),
      namespaceSortExtension(leafOf(right.path)).toLowerCase(),
    );
  return 0;
}

function compareNames(left: string, right: string, nameOrder: FileNameOrder): number {
  const unicode = () =>
    compareNamespaceBytes(namespaceUnicodeKey(left), namespaceUnicodeKey(right));
  if (nameOrder === 'unicode') return unicode();
  const rank =
    nameOrder === 'upper'
      ? namespaceCaseRanks(left).upperRank - namespaceCaseRanks(right).upperRank
      : nameOrder === 'lower'
        ? namespaceCaseRanks(left).lowerRank - namespaceCaseRanks(right).lowerRank
        : 0;
  return (
    Math.sign(rank) ||
    compareNamespaceBytes(namespaceNaturalKey(left), namespaceNaturalKey(right)) ||
    unicode()
  );
}

export function compareFileOrder(
  left: FileOrderItem,
  right: FileOrderItem,
  order: FilesOrder,
): number {
  const grouped = groupRank(left, order.group) - groupRank(right, order.group);
  if (grouped !== 0) return grouped;
  const direction = order.sortOrder === 'desc' ? -1 : 1;
  return (
    direction *
    (comparePrimary(left, right, order) ||
      compareNames(leafOf(left.path), leafOf(right.path), order.nameOrder) ||
      compareNamespaceBytes(UTF8.encode(left.path), UTF8.encode(right.path)) ||
      compareScalars(left.id, right.id))
  );
}
