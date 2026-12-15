import { IMAGE_EXTENSIONS } from '@inkeep/openknowledge-core/constants/upload';
import { parseWikiLink } from '@inkeep/openknowledge-core/extensions/wiki-link';
import { isSafeUrl } from '@inkeep/openknowledge-core/markdown/safe-url';
import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { resolveAssetBrainPath } from '@inkeep/openknowledge-core/utils/link-targets';
import { type AssetVersion, assetRequestHref } from '@/editor/components/asset-upload-view';

const MAX_VALUE_LENGTH = 2048;

const MAX_EMOJI_CODE_POINTS = 24;

export type ResolvedPageIcon =
  | { kind: 'emoji' | 'url' | 'unsupported'; value: string }
  | { kind: 'path'; value: string | undefined };

function pageIconTarget(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > MAX_VALUE_LENGTH) return null;
  return trimmed;
}

export function resolvePageIcon(raw: unknown, version?: AssetVersion): ResolvedPageIcon {
  const trimmed = pageIconTarget(raw);
  if (trimmed === null) return { kind: 'unsupported', value: '' };

  if (isLikelyEmoji(trimmed)) {
    return { kind: 'emoji', value: trimmed };
  }

  const imageKind = classifyImageRef(trimmed);
  if (imageKind === 'url') {
    return { kind: 'url', value: trimmed };
  }
  if (imageKind === 'path') {
    return {
      kind: 'path',
      value: assetRequestHref(assetHref(toContentDirRelative(trimmed)), version),
    };
  }
  return { kind: 'unsupported', value: '' };
}

export function pageIconAssetPath(raw: unknown): string | null {
  const trimmed = pageIconTarget(raw);
  if (trimmed === null || classifyImageRef(trimmed) !== 'path') return null;
  return resolveAssetBrainPath(trimmed, '', { literal: true });
}

export type ResolvedPageCover =
  | { kind: 'url' | 'unsupported'; value: string }
  | { kind: 'path'; value: string | undefined };

export type PageCoverKey = 'banner' | 'cover';

const BANNER_ONLY: readonly PageCoverKey[] = ['banner'];
const EITHER_COVER_KEY: readonly PageCoverKey[] = ['banner', 'cover'];

export function isPageCoverKey(key: string): key is PageCoverKey {
  return key === 'banner' || key === 'cover';
}

export function pickCoverKey(map: Record<string, unknown>): PageCoverKey | null {
  if (resolvePageCover(map.banner).kind !== 'unsupported') return 'banner';
  if (resolvePageCover(map.cover).kind !== 'unsupported') return 'cover';
  return null;
}

export function coverKeysShownOver(map: Record<string, unknown>): readonly PageCoverKey[] {
  return pickCoverKey(map) === 'banner' ? BANNER_ONLY : EITHER_COVER_KEY;
}

export function parseFocalY(raw: unknown): number | null {
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n)) return null;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

export function focalYToObjectPosition(y: number | null): string {
  if (y === null) return 'center';
  return `center ${Math.round(y * 100)}%`;
}

function pageCoverTarget(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const rawTrim = raw.trim();
  const wiki = parseWikiLink(rawTrim);
  const trimmed = wiki ? wiki.target : rawTrim;
  if (trimmed === '' || trimmed.length > MAX_VALUE_LENGTH) return null;
  return trimmed;
}

export function resolvePageCover(raw: unknown, version?: AssetVersion): ResolvedPageCover {
  const trimmed = pageCoverTarget(raw);
  if (trimmed === null) return { kind: 'unsupported', value: '' };
  const imageKind = classifyImageRef(trimmed);
  if (imageKind === 'url') {
    return { kind: 'url', value: trimmed };
  }
  if (imageKind === 'path') {
    return {
      kind: 'path',
      value: assetRequestHref(assetHref(toContentDirRelative(trimmed)), version),
    };
  }
  return { kind: 'unsupported', value: '' };
}

export function pageCoverAssetPath(raw: unknown): string | null {
  const trimmed = pageCoverTarget(raw);
  if (trimmed === null || classifyImageRef(trimmed) !== 'path') return null;
  return resolveAssetBrainPath(trimmed, '', { literal: true });
}

function toContentDirRelative(value: string): string {
  return value.startsWith('/') ? value.slice(1) : value;
}

function isLikelyEmoji(value: string): boolean {
  if (/\p{L}/u.test(value)) return false;
  if (value.includes('/')) return false;
  let codePointCount = 0;
  for (const _ of value) codePointCount++;
  if (codePointCount > MAX_EMOJI_CODE_POINTS) return false;
  const dotIdx = value.lastIndexOf('.');
  if (dotIdx > -1) {
    const ext = value.slice(dotIdx + 1).toLowerCase();
    if (IMAGE_EXTENSIONS.has(ext)) return false;
  }
  return true;
}

function classifyImageRef(value: string): 'url' | 'path' | 'unsupported' {
  const ext = extractExtension(value);
  if (!ext || !IMAGE_EXTENSIONS.has(ext)) return 'unsupported';

  const colonIdx = value.indexOf(':');
  const slashIdx = value.indexOf('/');
  const hasScheme = colonIdx > -1 && (slashIdx === -1 || colonIdx < slashIdx);

  if (hasScheme) {
    return isSafeUrl(value) ? 'url' : 'unsupported';
  }
  if (value.startsWith('//')) return 'unsupported';
  if (value.includes('?') || value.includes('#')) return 'unsupported';
  if (value.startsWith('../') || value.includes('/../')) return 'unsupported';
  return 'path';
}

function extractExtension(value: string): string | null {
  const lastSlash = value.lastIndexOf('/');
  const lastSegment = lastSlash > -1 ? value.slice(lastSlash + 1) : value;
  const queryIdx = lastSegment.search(/[?#]/);
  const filename = queryIdx > -1 ? lastSegment.slice(0, queryIdx) : lastSegment;
  const dotIdx = filename.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === filename.length - 1) return null;
  return filename.slice(dotIdx + 1).toLowerCase();
}
