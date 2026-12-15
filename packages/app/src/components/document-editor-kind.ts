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

export function documentEditorKind(docName: string, docExt?: ListedDocExt): DocumentEditorKind {
  const listedExt = typeof docExt === 'string' ? docExt.toLowerCase() : docExt;
  if (listedExt === '.md' || listedExt === '.mdx') return 'markdown';
  if (isMermaidDocFile(docName)) return 'mermaid';
  if (isExcalidrawDocFile(docName)) return 'excalidraw';
  if (hasEditableTextExtension(docName)) return 'text';
  if (listedExt === '') return 'text';
  if (listedExt === LISTED_AS_FILE && isTextDocumentBareName(docName)) return 'text';
  return 'markdown';
}

type ListedFileSets = Pick<PageListCacheSnapshot, 'filePaths' | 'assetPaths'>;

function isListedAsFile(listing: ListedFileSets | null, docName: string): boolean {
  return listing?.filePaths?.has(docName) === true || listing?.assetPaths?.has(docName) === true;
}

export function editorKindKnown(
  docName: string,
  listedExt: ListedDocExt | undefined,
  listingPlaced: boolean,
): boolean {
  return listedExt !== undefined || listingPlaced || !isTextDocumentBareName(docName);
}

export function listedDocExt(
  listing: PageListCacheSnapshot | null,
  docName: string,
): ListedDocExt | undefined {
  const pageExt = listing?.pageExtensions?.get(docName);
  if (pageExt !== undefined) return pageExt;
  return isListedAsFile(listing, docName) ? LISTED_AS_FILE : undefined;
}

export function snapshotDocumentEditorKind(
  listing: PageListCacheSnapshot | null,
  docName: string,
): DocumentEditorKind | undefined {
  const ext = listedDocExt(listing, docName);
  return ext === undefined ? undefined : documentEditorKind(docName, ext);
}

export function isListedTextDocument(listing: ListedFileSets, docName: string): boolean {
  return isListedAsFile(listing, docName) && isTextDocumentName(docName);
}

export function listedDocumentEditorKind(docName: string): DocumentEditorKind {
  return documentEditorKind(docName, listedDocExt(getPageListCache(), docName));
}
