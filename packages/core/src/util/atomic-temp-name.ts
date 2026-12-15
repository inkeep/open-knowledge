import { escapeRegExp } from './escape-regexp.ts';

export const ATOMIC_TEMP_INFIX = '.tmp.';

const UUID_HEX_GROUP_LENGTHS = [8, 4, 4, 4, 12] as const;

const UUID_HEX_GLOB = UUID_HEX_GROUP_LENGTHS.map((length) => '[0-9a-f]'.repeat(length)).join('-');

const UUID_HEX_PATTERN = UUID_HEX_GROUP_LENGTHS.map((length) => `[0-9a-f]{${length}}`).join('-');

export const ATOMIC_TEMP_GLOB = `*${ATOMIC_TEMP_INFIX}${UUID_HEX_GLOB}`;

export const ATOMIC_TEMP_PATH_RE = new RegExp(
  `${escapeRegExp(ATOMIC_TEMP_INFIX)}${UUID_HEX_PATTERN}$`,
);

export const ASSET_PUBLISH_TEMP_STEM = '.ok-upload';

const ASSET_PUBLISH_TEMP_RE = new RegExp(
  `^${escapeRegExp(`${ASSET_PUBLISH_TEMP_STEM}${ATOMIC_TEMP_INFIX}`)}${UUID_HEX_PATTERN}$`,
);

export function isAssetPublishTemp(basename: string): boolean {
  return ASSET_PUBLISH_TEMP_RE.test(basename);
}
