import { isUtf8 } from 'node:buffer';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { posix } from 'node:path';
import {
  ASSET_EXTENSIONS,
  isExcalidrawDocFile,
  isMermaidDocFile,
  isTextDocumentName,
} from '@inkeep/openknowledge-core';
import { isTextKind } from '@inkeep/openknowledge-core/asset-type';

export type ImportedDocClass = 'markdown' | 'mermaid' | 'excalidraw' | 'editable-text';

const MARKDOWN_FILE = /\.mdx?$/i;
const DOCUMENT_READ_CHUNK_BYTES = 64 * 1024;

export function lexicalDocClass(relPath: string): ImportedDocClass | undefined {
  if (MARKDOWN_FILE.test(relPath)) return 'markdown';
  if (!isTextDocumentName(relPath)) return undefined;
  if (isMermaidDocFile(relPath)) return 'mermaid';
  if (isExcalidrawDocFile(relPath)) return 'excalidraw';
  return 'editable-text';
}

function admitsOnlyWhenNonEmpty(relPath: string): boolean {
  return (
    lexicalDocClass(relPath) === 'editable-text' &&
    ASSET_EXTENSIONS.has(posix.extname(relPath).slice(1).toLowerCase())
  );
}

export function importedDocClassForFile(
  relPath: string,
  byteLength: number,
): ImportedDocClass | undefined {
  if (byteLength === 0 && admitsOnlyWhenNonEmpty(relPath)) return undefined;
  return lexicalDocClass(relPath);
}

export function importedDocNameForFile(relPath: string): string {
  return MARKDOWN_FILE.test(relPath) ? relPath.replace(MARKDOWN_FILE, '') : relPath;
}

export function importedSuffixForFile(relPath: string): '.md' | '.mdx' | '' {
  if (!MARKDOWN_FILE.test(relPath)) return '';
  return relPath.toLowerCase().endsWith('.mdx') ? '.mdx' : '.md';
}

function admitsDocumentHead(docClass: ImportedDocClass | undefined, head: Uint8Array): boolean {
  return docClass !== undefined && (docClass === 'markdown' || isTextKind(head));
}

export function holdsDocumentBytes(file: {
  readonly relPath: string;
  readonly bytes: Uint8Array;
}): boolean {
  const docClass = importedDocClassForFile(file.relPath, file.bytes.length);
  return admitsDocumentHead(docClass, file.bytes) && isUtf8(file.bytes);
}

function decodesStrictly(decoder: TextDecoder, bytes?: Uint8Array): boolean {
  try {
    if (bytes === undefined) decoder.decode();
    else decoder.decode(bytes, { stream: true });
    return true;
  } catch (error) {
    if (error instanceof TypeError) return false;
    throw error;
  }
}

export async function fileHoldsDocumentBytes(absPath: string, relPath: string): Promise<boolean> {
  const handle = await open(absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const docClass = importedDocClassForFile(relPath, (await handle.stat()).size);
    const chunk = new Uint8Array(DOCUMENT_READ_CHUNK_BYTES);
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    for (let at = 0; ; ) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, at);
      const bytes = chunk.subarray(0, bytesRead);
      if (at === 0 && !admitsDocumentHead(docClass, bytes)) return false;
      if (bytesRead === 0) return decodesStrictly(decoder);
      if (!decodesStrictly(decoder, bytes)) return false;
      at += bytesRead;
    }
  } finally {
    await handle.close();
  }
}

export function inImportScope(
  file: { readonly relPath: string; readonly bytes: Uint8Array },
  owned: boolean,
): boolean {
  return owned || holdsDocumentBytes(file);
}
