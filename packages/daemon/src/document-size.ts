import {
  CLOUD_DOCUMENT_MAX_BYTES,
  DOCUMENT_OPEN_BYTE_LIMIT,
  documentSourceBytes,
  growsPastPageLine,
} from '@inkeep/openknowledge-core';
import { isWholeFileUtf8 } from '@inkeep/openknowledge-core/route-admit';

export class CloudDocumentTooLargeError extends Error {
  readonly bytes: number;
  readonly maxBytes: number;

  constructor(bytes: number, maxBytes: number) {
    super(
      `The document source text is ${bytes} UTF-8 bytes, over the ${maxBytes}-byte cloud limit.`,
    );
    this.name = 'CloudDocumentTooLargeError';
    this.bytes = bytes;
    this.maxBytes = maxBytes;
  }
}

export class PageTooLargeError extends Error {
  readonly bytes: number;
  readonly line: number;

  constructor(bytes: number, line: number) {
    super(
      `The page source text would be ${bytes} UTF-8 bytes, over the ${line}-byte page limit, so the edit was not uploaded.`,
    );
    this.name = 'PageTooLargeError';
    this.bytes = bytes;
    this.line = line;
  }
}

export class PageNotUtf8Error extends Error {
  constructor() {
    super(
      'The page file on disk is not UTF-8 text, so it was not read into the page and the edit was not uploaded.',
    );
    this.name = 'PageNotUtf8Error';
  }
}

export function assertCloudDocumentSize(
  markdown: string,
  maxBytes = CLOUD_DOCUMENT_MAX_BYTES,
): void {
  const bytes = documentSourceBytes(markdown);
  if (bytes > maxBytes) throw new CloudDocumentTooLargeError(bytes, maxBytes);
}

export function assertPageGrowth(
  cloudMarkdown: string,
  markdown: string,
  line = DOCUMENT_OPEN_BYTE_LIMIT,
): void {
  const bytes = documentSourceBytes(markdown);
  if (growsPastPageLine(documentSourceBytes(cloudMarkdown), bytes, line))
    throw new PageTooLargeError(bytes, line);
}

export type PageSizeRefusal = PageTooLargeError | CloudDocumentTooLargeError;

export type PageRefusal = PageSizeRefusal | PageNotUtf8Error;

export function pageEncodingRefusal(bytes: Uint8Array): PageNotUtf8Error | undefined {
  return isWholeFileUtf8(bytes) ? undefined : new PageNotUtf8Error();
}

export function pageSizeRefusal(
  bytes: number,
  cloudBytes: number,
  line = DOCUMENT_OPEN_BYTE_LIMIT,
  maxBytes = CLOUD_DOCUMENT_MAX_BYTES,
): PageSizeRefusal | undefined {
  if (growsPastPageLine(cloudBytes, bytes, line)) return new PageTooLargeError(bytes, line);
  if (bytes > maxBytes) return new CloudDocumentTooLargeError(bytes, maxBytes);
  return undefined;
}
