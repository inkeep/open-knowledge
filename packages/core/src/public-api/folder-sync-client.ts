import type { UploadCreateRequest } from '../schemas/api/uploads.ts';
import type { FolderSyncBatch, FolderSyncOperation } from './families/folder-sync.ts';
import type { FolderSyncUploadAssociation } from './folder-sync-ids.ts';
import {
  folderSyncCanonicalJson as canonicalJson,
  type FolderSyncTerminalOutcome,
  type FolderSyncTerminalSummary,
} from './folder-sync-protocol.ts';
import {
  earlierSpelledFolderSyncOperation,
  earlierSpelledFolderSyncSummary,
} from './folder-sync-spellings.ts';

export type {
  FolderSyncTerminalOutcome,
  FolderSyncTerminalSummary,
} from './folder-sync-protocol.ts';

const DIGEST_PREFIX = 'sha256:';

export type FolderSyncAssetPublicationOperation = Extract<
  FolderSyncOperation,
  { readonly kind: 'asset_create' | 'asset_update' }
>;

async function digestOf(value: unknown): Promise<string> {
  const hash = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(value))),
  );
  let hex = '';
  for (const byte of hash) hex += byte.toString(16).padStart(2, '0');
  return `${DIGEST_PREFIX}${hex}`;
}

export function folderSyncOperationHash(operation: FolderSyncOperation): Promise<string> {
  return digestOf(earlierSpelledFolderSyncOperation(operation));
}

export async function folderSyncManifestHash(
  operations: readonly FolderSyncOperation[],
): Promise<string> {
  const operationHashes = await Promise.all(operations.map(folderSyncOperationHash));
  return digestOf({ protocol: 1, operations: operationHashes });
}

export function folderSyncTerminalSummary(
  batch: FolderSyncBatch,
): FolderSyncTerminalSummary | undefined {
  if (batch.kind !== 'detailed' || (batch.status !== 'sealed' && batch.status !== 'completed'))
    return undefined;
  const operations: FolderSyncTerminalOutcome[] = [];
  for (const outcome of batch.operations) {
    if (outcome.kind === 'pending' || outcome.kind === 'unknown') return undefined;
    const { operationId, operationHash } = outcome;
    if (outcome.kind === 'applied')
      operations.push({ operationId, operationHash, state: 'applied', receipt: outcome.receipt });
    else operations.push({ operationId, operationHash, state: 'refused', reason: outcome.reason });
  }
  return {
    batchId: batch.id,
    bindingId: batch.bindingId,
    incarnationId: batch.incarnationId,
    sequence: batch.sequence,
    manifestHash: batch.manifestHash,
    operations,
  };
}

export function folderSyncSummaryDigest(summary: FolderSyncTerminalSummary): Promise<string> {
  return digestOf({ protocol: 1, summary: earlierSpelledFolderSyncSummary(summary) });
}

export function folderSyncUploadRequest(
  operation: FolderSyncAssetPublicationOperation,
  association: FolderSyncUploadAssociation,
): UploadCreateRequest {
  const { path, content } = operation;
  return {
    target: {
      kind: 'folder_sync',
      name: path.slice(path.lastIndexOf('/') + 1),
      operation: association,
    },
    size: content.length,
    contentType: content.contentType,
    sha256: content.digest.slice(DIGEST_PREFIX.length),
  };
}
