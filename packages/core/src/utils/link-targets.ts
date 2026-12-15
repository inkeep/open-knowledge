import { resolveSkillBundleWikiTarget, resolveSkillSlashTarget } from '../constants/cc1.ts';
import { DEFAULT_DOC_EXTENSION } from '../constants/doc-extensions.ts';
import {
  decodeHrefPath,
  decodeHrefPathSegment,
  encodeHrefPath,
  type ResolvedInternalHref,
  resolveInternalHref,
} from './resolve-internal-href.ts';

export interface DocLinkTarget extends ResolvedInternalHref {
  kind: 'doc';
}

export interface ExternalLinkTarget {
  kind: 'external';
  url: string;
}

export interface AnchorLinkTarget {
  kind: 'anchor';
  anchor: string;
}

export interface AssetLinkTarget {
  kind: 'asset';
  url: string;
  ext: string;
  literal: boolean;
}

export type ClassifiedLinkTarget =
  | DocLinkTarget
  | ExternalLinkTarget
  | AnchorLinkTarget
  | AssetLinkTarget;

export function assertNeverLinkTarget(value: never): never {
  throw new Error(`Unhandled ClassifiedLinkTarget variant: ${JSON.stringify(value as unknown)}`);
}

const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+\-.]*:/;

export function extractAssetPathExtension(path: string): string | null {
  const match = path.trimEnd().match(/\.([a-z0-9]+)$/i);
  return match ? (match[1] ?? '').toLowerCase() : null;
}

export function extractAssetExtension(href: string): string | null {
  return extractAssetPathExtension(href.split(/[?#]/)[0] ?? href);
}

export function wikiAssetTargetPath(target: string): string {
  const withoutAnchor = (target.trim().split('#')[0] ?? '').trim();
  return (withoutAnchor.split('?')[0] ?? '').trim();
}

function splitDocNameSegments(docName: string): string[] {
  return docName.split('/').filter(Boolean);
}

export function isExternalHref(value: string): boolean {
  const trimmed = value.trim();
  return URI_SCHEME_RE.test(trimmed) || trimmed.startsWith('//');
}

const IDE_LINKS: readonly { readonly protocol: string; readonly navigation: RegExp }[] = [
  {
    protocol: 'jetbrains',
    navigation: /^jetbrains:\/\/[a-z0-9][a-z0-9.-]*\/navigate\/[a-z][a-z-]*(?:[?#]|$)/i,
  },
];

export const IDE_LINK_PROTOCOLS: readonly string[] = IDE_LINKS.map(({ protocol }) => protocol);

export function isIdeLink(address: string): boolean {
  const protocol = URL.parse(address)?.protocol;
  return IDE_LINKS.some((link) => `${link.protocol}:` === protocol);
}

export function isIdeNavigationLink(address: string): boolean {
  return IDE_LINKS.some((link) => link.navigation.test(address));
}

export function classifyMarkdownHref(
  href: string,
  sourceDocName: string,
): ClassifiedLinkTarget | null {
  const trimmed = href.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('#')) {
    const anchor = trimmed.slice(1).trim();
    return anchor ? { kind: 'anchor', anchor } : null;
  }

  if (isExternalHref(trimmed)) {
    return { kind: 'external', url: trimmed };
  }

  const hashAt = trimmed.indexOf('#');
  const bundlePath = decodeHrefPath(hashAt < 0 ? trimmed : trimmed.slice(0, hashAt));
  const bundleDoc = resolveSkillBundleWikiTarget(bundlePath, sourceDocName);
  if (bundleDoc) {
    return {
      kind: 'doc',
      docName: bundleDoc,
      anchor: hashAt < 0 ? null : trimmed.slice(hashAt + 1),
    };
  }

  const slashDoc = resolveSkillSlashTarget(bundlePath, sourceDocName);
  if (slashDoc) {
    return {
      kind: 'doc',
      docName: slashDoc,
      anchor: hashAt < 0 ? null : trimmed.slice(hashAt + 1),
    };
  }

  const internal = resolveInternalHref(trimmed, sourceDocName);
  if (internal) {
    return {
      kind: 'doc',
      docName: internal.docName,
      anchor: internal.anchor,
    };
  }

  const suffixAt = trimmed.search(/[?#]/);
  const assetPath = decodeHrefPath(suffixAt < 0 ? trimmed : trimmed.slice(0, suffixAt));
  const ext = extractAssetPathExtension(assetPath);
  if (ext && ext !== 'md' && ext !== 'mdx') {
    return { kind: 'asset', url: href, ext, literal: false };
  }

  return null;
}

export function classifyWikiLinkTarget(
  target: string,
  anchor: string | null,
): DocLinkTarget | ExternalLinkTarget | AssetLinkTarget | null {
  const trimmed = target.trim();
  if (!trimmed) return null;

  if (isExternalHref(trimmed)) {
    return {
      kind: 'external',
      url: anchor ? `${trimmed}#${anchor}` : trimmed,
    };
  }

  const ext = extractAssetExtension(trimmed);
  if (ext && ext !== 'md' && ext !== 'mdx') {
    return { kind: 'asset', url: trimmed, ext, literal: true };
  }

  return {
    kind: 'doc',
    docName: trimmed,
    anchor: anchor?.trim() || null,
  };
}

export interface ResolveAssetBrainPathOptions {
  literal: boolean;
}

export function htmlAttributeUrl(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value.charCodeAt(start) <= 0x20) start++;
  while (end > start && value.charCodeAt(end - 1) <= 0x20) end--;
  return value.slice(start, end);
}

export function resolveAssetBrainPath(
  href: string,
  sourceDocName: string,
  options: ResolveAssetBrainPathOptions,
): string | null {
  const trimmed = href.trim();
  if (!trimmed) return null;

  if (URI_SCHEME_RE.test(trimmed)) return null;
  if (trimmed.startsWith('//')) return null;
  if (trimmed.startsWith('#')) return null;

  const hashIdx = href.indexOf('#');
  const pathPart = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
  const cleanPath = pathPart.split('?')[0] ?? '';
  if (!cleanPath.trim()) return null;

  const isServerAbsolute = cleanPath.startsWith('/');
  const effectivePath = isServerAbsolute ? cleanPath.slice(1) : cleanPath;
  const dirParts: string[] = isServerAbsolute
    ? []
    : sourceDocName.includes('/')
      ? sourceDocName.split('/').slice(0, -1)
      : [];

  for (const seg of effectivePath.split('/')) {
    if (seg === '..') {
      if (dirParts.length === 0) return null;
      dirParts.pop();
    } else if (seg !== '.' && seg !== '') {
      dirParts.push(options.literal ? seg : decodeHrefPathSegment(seg));
    }
  }

  if (dirParts.length === 0) return null;
  return dirParts.join('/');
}

export function buildRelativeMarkdownHref(
  sourceDocName: string,
  targetDocName: string,
  anchor: string | null = null,
  ext: string = DEFAULT_DOC_EXTENSION,
): string {
  const sourceDirSegments = splitDocNameSegments(sourceDocName);
  sourceDirSegments.pop();

  const targetSegments = splitDocNameSegments(targetDocName);

  let commonPrefixLength = 0;
  while (
    commonPrefixLength < sourceDirSegments.length &&
    commonPrefixLength < targetSegments.length &&
    sourceDirSegments[commonPrefixLength] === targetSegments[commonPrefixLength]
  ) {
    commonPrefixLength += 1;
  }

  const upSegments = sourceDirSegments.slice(commonPrefixLength).map(() => '..');
  const downSegments = targetSegments.slice(commonPrefixLength);
  let relativePath = [...upSegments, ...downSegments].join('/');

  relativePath ||= targetSegments.at(-1) ?? targetDocName;

  if (!relativePath.startsWith('./') && !relativePath.startsWith('../')) {
    relativePath = `./${relativePath}`;
  }

  return `${encodeHrefPath(relativePath)}${ext}${anchor ? `#${anchor}` : ''}`;
}

export function buildAbsoluteMarkdownHref(
  docName: string,
  ext: string = DEFAULT_DOC_EXTENSION,
  anchor: string | null = null,
): string {
  return `/${encodeHrefPath(docName)}${ext}${anchor ? `#${anchor}` : ''}`;
}
