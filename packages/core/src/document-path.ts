import * as z from 'zod';
import { DEFAULT_DOC_EXTENSION, type DocExtension } from './constants/doc-extensions.ts';

export const DocumentPathSchema = z.string().min(1).brand<'DocumentPath'>();

export type DocumentPath = z.infer<typeof DocumentPathSchema>;

export function storedDocumentPath(path: string): DocumentPath {
  return path as DocumentPath;
}

export function newPagePath(
  documentPath: string,
  // oxlint-disable-next-line ok/no-document-name-guess -- the default extension for a page a person names while creating it
  extension: DocExtension = DEFAULT_DOC_EXTENSION,
): DocumentPath {
  return `${documentPath}${extension}` as DocumentPath;
}
