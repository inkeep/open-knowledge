import {
  hasEditableTextExtension,
  isTextDocumentBareName,
} from '@inkeep/openknowledge-core/constants/code-languages';
import {
  isExcalidrawDocFile,
  isMermaidDocFile,
  isTextDocumentName,
} from '@inkeep/openknowledge-core/constants/upload';
import { getPageListCache, type PageListCacheSnapshot } from '@/editor/page-list-cache';

export type DocumentEditorKind = 'mermaid' | 'excalidraw' | 'text' | 'markdown';

const LISTED_AS_FILE = Symbol('listed-as-file');
export type ListedDocExt = string | typeof LISTED_AS_FILE;

export function documentEditorKind(
  documentPath: string,
  docExt?: ListedDocExt,
): DocumentEditorKind {
  const listedExt = typeof docExt === 'string' ? docExt.toLowerCase() : docExt;
  if (listedExt === '.md' || listedExt === '.mdx') return 'markdown';
  if (isMermaidDocFile(documentPath)) return 'mermaid';
  if (isExcalidrawDocFile(documentPath)) return 'excalidraw';
  if (hasEditableTextExtension(documentPath)) return 'text';
  if (listedExt === '') return 'text';
  if (listedExt === LISTED_AS_FILE && isTextDocumentBareName(documentPath)) return 'text';
  return 'markdown';
}

type ListedFileSets = Pick<PageListCacheSnapshot, 'filePaths' | 'assetPaths'>;

function isListedAsFile(listing: ListedFileSets | null, documentPath: string): boolean {
  return (
    listing?.filePaths?.has(documentPath) === true ||
    listing?.assetPaths?.has(documentPath) === true
  );
}

export function editorKindKnown(
  documentPath: string,
  listedExt: ListedDocExt | undefined,
  listingPlaced: boolean,
): boolean {
  return listedExt !== undefined || listingPlaced || !isTextDocumentBareName(documentPath);
}

export function listedDocExt(
  listing: PageListCacheSnapshot | null,
  documentPath: string,
): ListedDocExt | undefined {
  const pageExt = listing?.pageExtensions?.get(documentPath);
  if (pageExt !== undefined) return pageExt;
  return isListedAsFile(listing, documentPath) ? LISTED_AS_FILE : undefined;
}

export function snapshotDocumentEditorKind(
  listing: PageListCacheSnapshot | null,
  documentPath: string,
): DocumentEditorKind | undefined {
  const ext = listedDocExt(listing, documentPath);
  return ext === undefined ? undefined : documentEditorKind(documentPath, ext);
}

export function isListedTextDocument(listing: ListedFileSets, documentPath: string): boolean {
  return isListedAsFile(listing, documentPath) && isTextDocumentName(documentPath);
}

export function listedDocumentEditorKind(documentPath: string): DocumentEditorKind {
  return documentEditorKind(documentPath, listedDocExt(getPageListCache(), documentPath));
}
