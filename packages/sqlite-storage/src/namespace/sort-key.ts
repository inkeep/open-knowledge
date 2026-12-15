import {
  compareNamespaceBytes,
  namespaceCaseRanks,
  namespaceNaturalKey,
  namespaceUnicodeKey,
} from '@inkeep/openknowledge-core';

export const NAMESPACE_SORT_KEY_VERSION = 2;

export interface NamespaceSortMetadata {
  readonly defaultKey: Buffer;
  readonly lowerRank: 0 | 1 | 2;
  readonly unicodeKey: Buffer;
  readonly upperRank: 0 | 1 | 2;
}

export function namespaceSortMetadata(name: string): NamespaceSortMetadata {
  return {
    defaultKey: Buffer.from(namespaceNaturalKey(name)),
    unicodeKey: Buffer.from(namespaceUnicodeKey(name)),
    ...namespaceCaseRanks(name),
  };
}

export function compareNamespaceNames(left: string, right: string): number {
  return (
    compareNamespaceBytes(namespaceNaturalKey(left), namespaceNaturalKey(right)) ||
    compareNamespaceBytes(namespaceUnicodeKey(left), namespaceUnicodeKey(right))
  );
}
