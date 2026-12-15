import { isCloudHost } from './brain-capabilities';

export type AssetVersionHost = 'cloud' | 'local';

interface VersionedRow {
  readonly sha256?: unknown;
  readonly etag?: unknown;
  readonly changeKey?: unknown;
  readonly size?: unknown;
  readonly modified?: unknown;
}

export function currentAssetVersionHost(): AssetVersionHost {
  return isCloudHost() ? 'cloud' : 'local';
}

export function listedAssetVersion(row: VersionedRow, host: AssetVersionHost): string | null {
  const recorded = host === 'cloud' ? [row.etag, row.sha256] : [row.sha256, row.etag];
  for (const key of [...recorded, row.changeKey]) if (typeof key === 'string') return key;
  if (typeof row.size === 'number' && typeof row.modified === 'string')
    return `${row.size}-${row.modified}`;
  return null;
}
