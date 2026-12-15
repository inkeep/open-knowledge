import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type DocumentListEntry,
  listedDocumentReferenceKind,
} from '@inkeep/openknowledge-core/schemas/api';
import type { TabItems } from './editor-tabs';

export interface DocumentIndex {
  readonly tabItems?: TabItems;
  pathOf(docName: string): DocumentPath | undefined;
  docNameAt(path: DocumentPath): string | undefined;
  readonly authoritative: boolean;
  readonly paths: ReadonlyMap<string, DocumentPath>;
}

export function documentIndexOf(
  paths: ReadonlyMap<string, DocumentPath>,
  authoritative: boolean,
  tabItems?: TabItems,
): DocumentIndex {
  const docNames = new Map<DocumentPath, string>();
  for (const [docName, path] of paths) docNames.set(path, docName);
  return {
    pathOf: (docName) => paths.get(docName),
    docNameAt: (path) => docNames.get(path),
    authoritative,
    tabItems,
    paths,
  };
}

export const UNLISTED_DOCUMENT_INDEX = documentIndexOf(new Map(), false);

export function listedDocumentPaths(
  entries: readonly Pick<DocumentListEntry, 'kind' | 'docName' | 'path'>[],
): Map<string, DocumentPath> {
  const paths = new Map<string, DocumentPath>();
  for (const entry of entries) {
    const kind = listedDocumentReferenceKind(entry.kind);
    if (kind !== 'document' && kind !== 'file' && kind !== 'asset') continue;
    if (entry.docName === undefined) continue;
    paths.set(entry.docName, storedDocumentPath(entry.path));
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
  for (const [docName, path] of a.paths) {
    if (b.paths.get(docName) !== path) return false;
  }
  return true;
}
