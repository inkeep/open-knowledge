import { useOptionalDocumentContext } from '@/editor/DocumentContext';
import type { PageListCacheSnapshot } from '@/editor/page-list-cache';
import { usePageListCacheValue } from '@/editor/use-page-list-cache';
import {
  type DocumentEditorKind,
  documentEditorKind,
  editorKindKnown,
  type ListedDocExt,
  listedDocExt,
} from './document-editor-kind';

export function useListedDocExt(documentPath: string | null): ListedDocExt | undefined {
  const access = useOptionalDocumentContext()?.readOnlyDocument;
  const listed = usePageListCacheValue((cache) =>
    documentPath === null ? undefined : listedDocExt(cache, documentPath),
  );
  return access?.documentPath === documentPath ? access.docExt : listed;
}

export function useDocumentEditorKind(documentPath: string | null): DocumentEditorKind | null {
  const docExt = useListedDocExt(documentPath);
  const listingPlaced = useListingPlaced();
  if (documentPath === null || !editorKindKnown(documentPath, docExt, listingPlaced)) return null;
  return documentEditorKind(documentPath, docExt);
}

function listingPlaced(cache: PageListCacheSnapshot | null): boolean {
  return cache !== null;
}

export function useListingPlaced(): boolean {
  return usePageListCacheValue(listingPlaced);
}
