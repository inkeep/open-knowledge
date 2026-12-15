import type { AssetItem } from '@inkeep/openknowledge-core/schemas/api';

export type LinkedAsset = AssetItem & {
  readonly link: string;
  readonly expiresAt: string;
  readonly etag: string;
  readonly contentType: string;
};

export class AssetNotReadyError extends Error {
  readonly status: AssetItem['status'];

  constructor(status: AssetItem['status']) {
    super(`The asset has not finished uploading (${status})`);
    this.name = 'AssetNotReadyError';
    this.status = status;
  }
}

export function assertAssetReady(read: AssetItem): void {
  if (read.status !== 'complete') throw new AssetNotReadyError(read.status);
}

export function linkedAsset(read: AssetItem): LinkedAsset {
  const { link, expiresAt, etag, contentType } = read;
  if (
    read.status !== 'complete' ||
    link == null ||
    expiresAt == null ||
    etag === null ||
    contentType === null
  )
    throw new AssetNotReadyError(read.status);
  return { ...read, link, expiresAt, etag, contentType };
}
