import {
  documentSourceBytes,
  documentSourceLimitDetail,
  documentStateLimitDetail,
} from '@inkeep/openknowledge-core/cloud-constants';
import {
  growsPastPageLine,
  pageGrowthLimitDetail,
} from '@inkeep/openknowledge-core/constants/document-open';
import {
  AgentWriteRefusedError,
  MAX_DOCUMENT_STATE_BYTES,
} from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';

export const DEFAULT_MAX_DOC_BYTES = 16 * 1024 * 1024;

export class DocumentSizeLimitError extends AgentWriteRefusedError {
  readonly bytes: number;
  readonly maxBytes: number;

  constructor(bytes: number, maxBytes: number) {
    super('document-too-large', documentSourceLimitDetail(bytes, maxBytes), {
      bytes,
      limit: maxBytes,
    });
    this.bytes = bytes;
    this.maxBytes = maxBytes;
    this.name = 'DocumentSizeLimitError';
  }
}

function assertSourceWithinCap(bytes: number, maxBytes: number): void {
  if (bytes > maxBytes) throw new DocumentSizeLimitError(bytes, maxBytes);
}

function assertGrowthWithinLine(beforeBytes: number, bytes: number, line: number): void {
  if (growsPastPageLine(beforeBytes, bytes, line)) throw new PageGrowthLimitError(bytes, line);
}

export function assertDocWithinLimit(doc: Y.Doc, maxBytes: number): number {
  assertSourceWithinCap(documentSourceBytes(doc.getText('source').toString()), maxBytes);
  const stateBytes = Y.encodeStateAsUpdate(doc).byteLength;
  if (stateBytes > MAX_DOCUMENT_STATE_BYTES) {
    throw new AgentWriteRefusedError(
      'document-too-large',
      documentStateLimitDetail(MAX_DOCUMENT_STATE_BYTES),
    );
  }
  return stateBytes;
}

export interface SourceLimits {
  readonly maxDocBytes?: number;
  readonly pageGrowthLimit?: number;
}

export function assertSourceAdmitted(
  beforeBytes: number,
  nextBytes: number,
  limits: SourceLimits,
): void {
  if (limits.maxDocBytes !== undefined) assertSourceWithinCap(nextBytes, limits.maxDocBytes);
  if (limits.pageGrowthLimit !== undefined)
    assertGrowthWithinLine(beforeBytes, nextBytes, limits.pageGrowthLimit);
}

export class PageGrowthLimitError extends AgentWriteRefusedError {
  readonly bytes: number;
  readonly line: number;

  constructor(bytes: number, line: number) {
    super('document-too-large', pageGrowthLimitDetail(bytes, line), { bytes, limit: line });
    this.bytes = bytes;
    this.line = line;
    this.name = 'PageGrowthLimitError';
  }
}

export function assertPageGrowthWithinLine(beforeBytes: number, after: Y.Doc, line: number): void {
  assertGrowthWithinLine(
    beforeBytes,
    documentSourceBytes(after.getText('source').toString()),
    line,
  );
}
