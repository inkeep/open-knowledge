export const DOCUMENT_OPEN_BYTE_LIMIT = 512 * 1024;

export function isDocumentOverOpenByteLimit(
  bytes: number | null | undefined,
  limit = DOCUMENT_OPEN_BYTE_LIMIT,
): boolean {
  return typeof bytes === 'number' && Number.isFinite(bytes) && bytes > limit;
}

export function growsPastPageLine(
  beforeBytes: number,
  afterBytes: number,
  line = DOCUMENT_OPEN_BYTE_LIMIT,
): boolean {
  return afterBytes > line && afterBytes >= beforeBytes;
}

function lineSize(line: number): string {
  return line % 1024 === 0 ? `${line / 1024} KiB` : `${line}-byte`;
}

export function pageGrowthLimitDetail(
  bytes: number,
  line = DOCUMENT_OPEN_BYTE_LIMIT,
  page?: string,
): string {
  return `${page === undefined ? 'document source text' : `the document source text of ${page}`} would be ${bytes} UTF-8 bytes, over the ${lineSize(line)} document limit, so the change was not applied. Move some content to another document without losing text, or shorten it with the user's approval.`;
}

export const TEXT_DOC_OPEN_BYTE_LIMIT = 10 * 1024 * 1024;

export const LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT = 1024 * 1024;
