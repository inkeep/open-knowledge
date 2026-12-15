import {
  type FolderSyncOperation,
  FolderSyncStoredOperationSchema,
  type FolderSyncUploadAssociation,
} from '@inkeep/openknowledge-core/public-api';
import type {
  FolderSyncOperationReadResult,
  FolderSyncStore,
} from '../storage/folder-sync-store.ts';

export interface FolderSyncUploadStagingRequest {
  readonly principalId: string;
  readonly association: FolderSyncUploadAssociation;
  readonly name: string;
  readonly size: number;
  readonly contentType: string;
  readonly sha256: string;
}

export type FolderSyncUploadStagingRefusal =
  | Exclude<FolderSyncOperationReadResult, { readonly ok: true }>['reason']
  | 'operation-terminal'
  | 'not-an-asset-publication'
  | 'content-mismatch'
  | 'name-mismatch';

export type FolderSyncUploadStagingTarget =
  | {
      readonly ok: true;
      readonly kind: 'asset_create';
      readonly path: string;
    }
  | {
      readonly ok: true;
      readonly kind: 'asset_update';
      readonly path: string;
      readonly assetId: string;
    }
  | { readonly ok: false; readonly reason: FolderSyncUploadStagingRefusal };

type AssetPublication = Extract<FolderSyncOperation, { kind: 'asset_create' | 'asset_update' }>;

function leafOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

export async function resolveFolderSyncUploadTarget(
  store: Pick<FolderSyncStore, 'readOperation'>,
  request: FolderSyncUploadStagingRequest,
): Promise<FolderSyncUploadStagingTarget> {
  const { association } = request;
  const read = await store.readOperation({
    principalId: request.principalId,
    bindingId: association.bindingId,
    incarnationId: association.incarnationId,
    batchId: association.batchId,
    operationId: association.operationId,
  });
  if (!read.ok) return { ok: false, reason: read.reason };
  if (read.state !== 'pending') return { ok: false, reason: 'operation-terminal' };
  if (read.kind !== 'asset_create' && read.kind !== 'asset_update')
    return { ok: false, reason: 'not-an-asset-publication' };
  const operation = FolderSyncStoredOperationSchema.parse(
    JSON.parse(read.descriptor),
  ) as AssetPublication;
  const intended = operation.content;
  if (
    request.size !== intended.length ||
    request.contentType !== intended.contentType ||
    `sha256:${request.sha256}` !== intended.digest
  )
    return { ok: false, reason: 'content-mismatch' };
  if (request.name !== leafOf(operation.path)) return { ok: false, reason: 'name-mismatch' };
  return operation.kind === 'asset_create'
    ? { ok: true, kind: 'asset_create', path: operation.path }
    : {
        ok: true,
        kind: 'asset_update',
        path: operation.path,
        assetId: operation.item.resource.itemId,
      };
}
