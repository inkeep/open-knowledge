import type { StoredAssetScanVerdict } from '@inkeep/openknowledge-core';
import {
  contentAddressedAssetLeaf,
  formatUploadEtag,
  type UploadDigest,
} from '@inkeep/openknowledge-core/uploads';
import type {
  AssetRecordDeleteRequest,
  AssetRecordDeleteResult,
  AssetRecordDuplicateRequest,
  AssetRecordDuplicateResult,
  AssetRecordRenameRequest,
  AssetRecordRenameResult,
  CloudAssetNameRefusalReason,
  WriterActor,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { AssetDigestKind } from '../db/schema.ts';

export type {
  AssetRecordDeleteRequest,
  AssetRecordDeleteResult,
  AssetRecordDuplicateRequest,
  AssetRecordRenameRequest,
  AssetRecordRenameResult,
} from '@inkeep/openknowledge-server/storage-runtime';

export interface AssetRecordRef {
  readonly assetId: string;
  readonly path: string;
  readonly name: string;
  readonly sha256: string;
  readonly digestKind: AssetDigestKind;
  readonly partSize: number | null;
  readonly storedKey: string;
  readonly ext: string;
  readonly byteLength: number;
  readonly contentType: string;
  readonly executable: boolean;
  readonly scanVerdict: StoredAssetScanVerdict;
}

export function storedDigestKind(digest: UploadDigest): AssetDigestKind {
  return digest.kind === 'sha256_parts' ? 'sha256-parts' : 'sha256';
}

export function assetDigestOf(
  record: Pick<AssetRecordRef, 'sha256' | 'digestKind' | 'partSize'>,
): UploadDigest {
  return record.digestKind === 'sha256-parts' && record.partSize !== null
    ? { kind: 'sha256_parts', value: record.sha256, partSize: record.partSize }
    : { kind: 'sha256', value: record.sha256 };
}

export function assetEtagOf(
  record: Pick<AssetRecordRef, 'sha256' | 'digestKind' | 'partSize'>,
): string {
  return formatUploadEtag(assetDigestOf(record));
}

export function assetStoredLeafOf(
  record: Pick<AssetRecordRef, 'storedKey' | 'sha256' | 'ext'>,
): string {
  return record.storedKey === ''
    ? contentAddressedAssetLeaf(record.sha256, record.ext)
    : record.storedKey;
}

export interface AssetRecordCreateRequest {
  readonly folder: string;
  readonly filename: string;
  readonly ext: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly contentType: string;
  readonly uploadedBy: string;
  readonly uploadedVia: string | undefined;
  readonly now: Date;
}

export type AssetRecordRefusal = CloudAssetNameRefusalReason | 'reserved-path' | 'name-taken';

export type AssetRecordCreateResult =
  | { readonly ok: true; readonly record: AssetRecordRef; readonly deduped: boolean }
  | { readonly ok: false; readonly reason: AssetRecordRefusal | 'name-collision' }
  | { readonly ok: false; readonly reason: 'case-clash'; readonly clashesWith: string };

export interface AssetRecordReplaceRequest {
  readonly assetId: string;
  readonly expectedSha256: string;
  readonly sha256: string;
  readonly ext: string;
  readonly byteLength: number;
  readonly contentType: string;
  readonly replacedBy: string;
  readonly replacedVia: string | undefined;
  readonly writer?: WriterActor;
}

export type AssetRecordReplaceResult =
  | { readonly kind: 'replaced'; readonly record: AssetRecordRef }
  | { readonly kind: 'unchanged'; readonly record: AssetRecordRef }
  | { readonly kind: 'precondition-failed'; readonly current: AssetRecordRef }
  | { readonly kind: 'not-found' };

export type AssetRecordDuplicateOutcome =
  | (Extract<AssetRecordDuplicateResult, { ok: true }> & { readonly record: AssetRecordRef })
  | Extract<AssetRecordDuplicateResult, { ok: false }>;

export type AssetHashLiveness =
  | { readonly kind: 'live'; readonly leafUnstored?: true }
  | { readonly kind: 'deleted' }
  | { readonly kind: 'unreferenced' };

export interface AssetRecords {
  hashLiveness(sha256: string, leaf?: string): Promise<AssetHashLiveness>;
  createAsset(request: AssetRecordCreateRequest): Promise<AssetRecordCreateResult>;
  resolveAssetPath(path: string): AssetRecordRef | undefined;
  resolveAssetId(assetId: string): AssetRecordRef | undefined;
  replaceAsset(request: AssetRecordReplaceRequest): Promise<AssetRecordReplaceResult>;
  renameAssetRecord(request: AssetRecordRenameRequest): Promise<AssetRecordRenameResult>;
  deleteAssetRecord(request: AssetRecordDeleteRequest): Promise<AssetRecordDeleteResult>;
  duplicateAssetRecord(request: AssetRecordDuplicateRequest): Promise<AssetRecordDuplicateOutcome>;
}
