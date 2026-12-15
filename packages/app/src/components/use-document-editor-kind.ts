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

export function useListedDocExt(docName: string | null): ListedDocExt | undefined {
  const access = useOptionalDocumentContext()?.readOnlyDocument;
  const listed = usePageListCacheValue((cache) =>
    docName === null ? undefined : listedDocExt(cache, docName),
  );
  return access?.docName === docName ? access.docExt : listed;
}

export function useDocumentEditorKind(docName: string | null): DocumentEditorKind | null {
  const docExt = useListedDocExt(docName);
  const listingPlaced = useListingPlaced();
  if (docName === null || !editorKindKnown(docName, docExt, listingPlaced)) return null;
  return documentEditorKind(docName, docExt);
}

function listingPlaced(cache: PageListCacheSnapshot | null): boolean {
  return cache !== null;
}

export function useListingPlaced(): boolean {
  return usePageListCacheValue(listingPlaced);
}
