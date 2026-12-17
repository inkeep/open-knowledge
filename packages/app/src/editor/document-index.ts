import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type DocumentListEntry,
  listedDocumentReferenceKind,
} from '@inkeep/openknowledge-core/schemas/api';
import type { TabItems } from './editor-tabs';

export interface DocumentIndex {
  readonly tabItems?: TabItems;
  listedPath(path: string): DocumentPath | undefined;
  readonly authoritative: boolean;
  readonly paths: ReadonlySet<DocumentPath>;
}

export function documentIndexOf(
  paths: ReadonlySet<DocumentPath>,
  authoritative: boolean,
  tabItems?: TabItems,
): DocumentIndex {
  return {
    listedPath: (path) => {
      const candidate = storedDocumentPath(path);
      return paths.has(candidate) ? candidate : undefined;
    },
    authoritative,
    tabItems,
    paths,
  };
}

export const UNLISTED_DOCUMENT_INDEX = documentIndexOf(new Set(), false);

export function listedDocumentPaths(
  entries: readonly Pick<DocumentListEntry, 'kind' | 'documentPath' | 'path'>[],
): Set<DocumentPath> {
  const paths = new Set<DocumentPath>();
  for (const entry of entries) {
    const kind = listedDocumentReferenceKind(entry.kind);
    if (kind !== 'document' && kind !== 'file' && kind !== 'asset') continue;
    if (entry.documentPath === undefined) continue;
    paths.add(storedDocumentPath(entry.path));
  }
  return paths;
}

export function documentIndexesEqual(a: DocumentIndex, b: DocumentIndex): boolean {
  if (a === b) return true;
  if (a.tabItems !== b.tabItems) {
    if (a.tabItems?.byKey.size !== b.tabItems?.byKey.size) return false;
    for (const [key, address] of a.tabItems?.byKey ?? []) {
      if (b.tabItems?.byKey.get(key) !== address) return false;
    }
  }
  if (a.authoritative !== b.authoritative || a.paths.size !== b.paths.size) return false;
  for (const path of a.paths) {
    if (!b.paths.has(path)) return false;
  }
  return true;
}
