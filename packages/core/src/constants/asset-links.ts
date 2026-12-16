export const ASSET_DELIVERY_HEADER = 'openknowledge-asset-delivery';

export const ASSET_DELIVERY_BYTES = 'bytes';

export const ASSET_DOWNLOAD_PARAM = 'download';

export const ASSET_DOWNLOAD_NAME_PARAM = 'filename';

export const ASSET_VERSION_PARAM = 'v';

export const ASSET_ETAG_PARAM = 'etag';

export const ASSET_DISPOSITION_PARAM = 'disposition';

export const ASSET_DISPOSITIONS = ['inline', 'attachment'] as const;

export type AssetDisposition = (typeof ASSET_DISPOSITIONS)[number];

export const ASSET_ID_PARAM = 'assetId';

export const ASSET_FILE_VERSION_PARAM = 'version';

export const ASSET_LINK_TTL_MS = 60 * 60_000;

export const ASSET_LINK_SIGNING_WINDOW_MS = 15 * 60_000;

export const ASSET_LINK_SKEW_MS = 60_000;

export const ASSET_AGENT_LINK_TTL_MS = 15 * 60_000;

export const ASSET_AGENT_LINK_SIGNING_WINDOW_MS = 60_000;

export const ASSET_LINK_MIN_EXPIRY_AGE_MS =
  ASSET_LINK_TTL_MS - ASSET_LINK_SIGNING_WINDOW_MS - ASSET_LINK_SKEW_MS;

export const ARRIVING_ASSET_LINK_GRACE_MS = 10_000;

export const ASSET_RENAME_REFERENCE_CEILING = 500;

export const ASSET_LINK_REMOVE_PATH_CEILING = 8;

export const LINK_CANDIDATE_PAGE_CAP = 5_000;
