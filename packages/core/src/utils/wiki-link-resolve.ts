import {
  type AssetLinkTarget,
  classifyWikiLinkTarget,
  type DocLinkTarget,
  type ExternalLinkTarget,
  resolveAssetBrainPath,
  wikiAssetTargetPath,
} from './link-targets.ts';
import { createBasenameIndex } from './path-resolve.ts';
import { toWikiLinkSlug } from './slug.ts';
import { compareSpellings, leafKey, wikiAssetPathKey } from './target-identity.ts';
import { asTargetNamespace, resolveName } from './target-namespace.ts';

export interface WikiLinkLookupIndex {
  readonly pages: ReadonlySet<string>;
  readonly pagesBySlug: ReadonlyMap<string, string>;
  readonly pagesByBasename?: ReadonlyMap<string, string>;
  readonly assetPaths?: ReadonlySet<string>;
  readonly assetTargetKeys?: ReadonlySet<string>;
  readonly filePaths?: ReadonlySet<string>;
}

export type WikiLinkPagesInput = ReadonlySet<string> | WikiLinkLookupIndex;

function isLookupIndex(input: WikiLinkPagesInput): input is WikiLinkLookupIndex {
  return 'pagesBySlug' in input;
}

function getPagesSet(input: WikiLinkPagesInput): ReadonlySet<string> {
  return isLookupIndex(input) ? input.pages : input;
}

function getAssetPathsSet(input: WikiLinkPagesInput, assetPaths?: ReadonlySet<string>) {
  return isLookupIndex(input) ? (input.assetPaths ?? new Set<string>()) : (assetPaths ?? new Set());
}

function getFilePathsSet(input: WikiLinkPagesInput, filePaths?: ReadonlySet<string>) {
  return isLookupIndex(input) ? (input.filePaths ?? new Set<string>()) : (filePaths ?? new Set());
}

export function buildPagesBySlugIndex(
  pages: ReadonlySet<string>,
  slugFn: (text: string) => string,
): ReadonlyMap<string, string> {
  const index = new Map<string, string>();
  for (const page of pages) {
    const key = slugFn(page);
    const previous = index.get(key);
    if (key && (previous === undefined || compareSpellings(page, previous) < 0)) {
      index.set(key, page);
    }
  }
  return index;
}

export function buildPagesByBasenameIndex(
  pages: ReadonlySet<string>,
  slugFn: (text: string) => string,
): ReadonlyMap<string, string> {
  const index = new Map<string, string>();
  const sorted = [...pages].sort(compareSpellings);
  for (const page of sorted) {
    const key = slugFn(leafOf(page));
    if (key && !index.has(key)) index.set(key, page);
  }
  return index;
}

export interface WikiLinkTargetLookup {
  readonly resolvePage: (spelling: string) => string | undefined;
  readonly pageWithSlug: (slug: string) => string | undefined;
  readonly pagesWithSlug: (slug: string) => readonly string[];
  readonly pageWithBasenameSlug: (slug: string) => string | undefined;
}

function pagesMatching(
  pages: ReadonlySet<string>,
  slug: string,
  slugOf: (page: string) => string,
): string[] {
  return [...pages].filter((page) => slugOf(page) === slug).sort(compareSpellings);
}

function bestPage(
  pages: ReadonlySet<string>,
  slug: string,
  slugOf: (page: string) => string,
): string | undefined {
  let bestMatch: string | undefined;
  for (const page of pages) {
    if (slugOf(page) !== slug) continue;
    if (bestMatch === undefined || compareSpellings(page, bestMatch) < 0) bestMatch = page;
  }
  return bestMatch;
}

function leafOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function basenameSlugOf(page: string): string {
  return toWikiLinkSlug(leafOf(page));
}

export function wikiLinkTargetLookup(input: WikiLinkPagesInput): WikiLinkTargetLookup {
  const pages = getPagesSet(input);
  if (isLookupIndex(input)) {
    return {
      resolvePage: (spelling) => resolveName(pages, spelling),
      pageWithSlug: (slug) => input.pagesBySlug.get(slug),
      pagesWithSlug: (slug) => pagesMatching(pages, slug, toWikiLinkSlug),
      pageWithBasenameSlug: (slug) => input.pagesByBasename?.get(slug),
    };
  }
  return {
    resolvePage: (spelling) => resolveName(pages, spelling),
    pageWithSlug: (slug) => bestPage(pages, slug, toWikiLinkSlug),
    pagesWithSlug: (slug) => pagesMatching(pages, slug, toWikiLinkSlug),
    pageWithBasenameSlug: (slug) => bestPage(pages, slug, basenameSlugOf),
  };
}

export function getWikiLinkResolutionCandidates(target: string): string[] {
  const trimmed = target.trim();
  if (!trimmed) return [];
  const slug = toWikiLinkSlug(trimmed);
  return slug.length > 0 && slug !== trimmed ? [slug] : [];
}

export function resolveWikiLinkTargetDocName(
  target: string,
  input: WikiLinkPagesInput,
): string | undefined {
  return resolveWikiLinkTargetIn(target, wikiLinkTargetLookup(input));
}

export function resolveWikiLinkTargetIn(
  target: string,
  lookup: WikiLinkTargetLookup,
): string | undefined {
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  const viaIdentity = lookup.resolvePage(trimmed);
  if (viaIdentity !== undefined) return viaIdentity;
  const withoutMarkdownSuffix = trimmed.replace(/\.(md|mdx)$/i, '');
  if (withoutMarkdownSuffix !== trimmed) {
    const strippedMatch = resolveWithoutSuffixFallback(withoutMarkdownSuffix, lookup);
    if (strippedMatch !== undefined) return strippedMatch;
  }
  return resolveWithoutSuffixFallback(trimmed, lookup);
}

function resolveWithoutSuffixFallback(
  target: string,
  lookup: WikiLinkTargetLookup,
): string | undefined {
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  const viaIdentity = lookup.resolvePage(trimmed);
  if (viaIdentity !== undefined) return viaIdentity;
  const targetSlug = toWikiLinkSlug(trimmed);
  const viaSlug = targetSlug ? lookup.pageWithSlug(targetSlug) : undefined;
  if (viaSlug) return viaSlug;
  for (const candidate of getWikiLinkResolutionCandidates(trimmed)) {
    const viaCandidate = lookup.resolvePage(candidate);
    if (viaCandidate !== undefined) return viaCandidate;
  }
  const folderIndexDocName = resolveFolderIndexDocName(trimmed, lookup);
  if (folderIndexDocName) return folderIndexDocName;
  if (trimmed.includes('/') || !targetSlug) return undefined;
  return lookup.pageWithBasenameSlug(targetSlug);
}

export function folderIndexDocNames(folder: string): string[] {
  const leaf = leafOf(folder);
  return leaf ? [`${folder}/index`, `${folder}/${leaf}`] : [`${folder}/index`];
}

function resolveFolderIndexDocName(
  target: string,
  lookup: WikiLinkTargetLookup,
): string | undefined {
  const names = folderIndexDocNames(target);
  for (const name of names) {
    const page = lookup.resolvePage(name);
    if (page !== undefined) return page;
  }
  for (const name of names) {
    const slug = toWikiLinkSlug(name);
    const leafSlug = basenameSlugOf(name);
    const isIndexPage = (page: string) => page.includes('/') && basenameSlugOf(page) === leafSlug;
    const winner = lookup.pageWithSlug(slug);
    if (winner === undefined) continue;
    if (isIndexPage(winner)) return winner;
    const page = lookup.pagesWithSlug(slug).find(isIndexPage);
    if (page !== undefined) return page;
  }
  return undefined;
}

function normalizeAssetTarget(target: string): string {
  const path = wikiAssetTargetPath(target);
  return path.startsWith('/') ? path.slice(1) : path;
}

function foldWikiAssetPaths(paths: Iterable<string>): Map<string, string> {
  const folded = new Map<string, string>();
  for (const path of paths) {
    const key = wikiAssetPathKey(path);
    const current = folded.get(key);
    if (current === undefined || compareSpellings(path, current) < 0) folded.set(key, path);
  }
  return folded;
}

export function createWikiAssetResolver(
  paths: Iterable<string>,
): (spelling: string) => string | undefined {
  const files = asTargetNamespace('file', paths);
  let folded: Map<string, string> | undefined;
  return (spelling) => {
    const resolved = files.resolve(spelling);
    if (resolved !== undefined) return resolved;
    folded ??= foldWikiAssetPaths(files);
    return folded.get(wikiAssetPathKey(spelling));
  };
}

export function createWikiEmbedResolver(
  paths: Iterable<string>,
): (target: string, sourcePath: string) => string | null {
  const files = [...paths];
  const basenames = createBasenameIndex();
  for (const path of files) basenames.add(path);
  const resolvePath = createWikiAssetResolver(files);
  return (target, sourcePath) => {
    const wikiPath = resolveAssetBrainPath(target, '', { literal: true });
    if (wikiPath === null || !wikiPath.includes('/')) {
      return basenames.resolveEmbed(target, sourcePath);
    }
    return resolvePath(wikiPath) ?? null;
  };
}

export function resolveWikiLinkAssetTarget(
  target: string,
  assetPaths: ReadonlySet<string>,
  filePaths?: ReadonlySet<string>,
): string | null {
  const normalized = normalizeAssetTarget(target);
  if (!normalized) return null;

  const partitions: ReadonlyArray<ReadonlySet<string>> = filePaths
    ? [assetPaths, filePaths]
    : [assetPaths];

  for (const partition of partitions) {
    const resolved = createWikiAssetResolver(partition)(normalized);
    if (resolved !== undefined) return resolved;
  }

  if (normalized.includes('/')) return null;
  const targetLeaf = leafKey('file', normalized);
  const matches: string[] = [];
  for (const partition of partitions) {
    for (const path of partition) {
      const slash = path.lastIndexOf('/');
      const basename = slash === -1 ? path : path.slice(slash + 1);
      if (leafKey('file', basename) === targetLeaf) matches.push(path);
    }
  }
  if (matches.length === 0) return null;
  return matches.sort(compareSpellings)[0] ?? null;
}

export function buildWikiLinkAssetTargetKeys(
  ...partitions: ReadonlyArray<Iterable<string>>
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const partition of partitions) {
    for (const path of partition) {
      keys.add(`path:${wikiAssetPathKey(path)}`);
      keys.add(`basename:${leafKey('file', path.slice(path.lastIndexOf('/') + 1))}`);
    }
  }
  return keys;
}

export function isResolvedWikiLinkTarget(
  target: string,
  pages: WikiLinkPagesInput,
  assetPaths?: ReadonlySet<string>,
  filePaths?: ReadonlySet<string>,
): boolean {
  const trimmed = target.trim();
  if (!trimmed) return false;
  const normalizedAsset = normalizeAssetTarget(trimmed);
  const indexedAsset = isLookupIndex(pages) ? pages.assetTargetKeys : undefined;
  if (indexedAsset !== undefined) {
    if (
      indexedAsset.has(`path:${wikiAssetPathKey(normalizedAsset)}`) ||
      (!normalizedAsset.includes('/') &&
        indexedAsset.has(`basename:${leafKey('file', normalizedAsset)}`))
    )
      return true;
  } else if (
    resolveWikiLinkAssetTarget(
      trimmed,
      getAssetPathsSet(pages, assetPaths),
      getFilePathsSet(pages, filePaths),
    )
  ) {
    return true;
  }

  return resolveWikiLinkTargetDocName(trimmed, pages) !== undefined;
}

export function resolveWikiLinkTarget(
  target: string,
  anchor: string | null,
  lookup: WikiLinkPagesInput,
): DocLinkTarget | ExternalLinkTarget | AssetLinkTarget | null {
  const classified = classifyWikiLinkTarget(target, anchor);
  if (classified === null || classified.kind !== 'asset') return classified;

  const asset = resolveWikiLinkAssetTarget(
    classified.url,
    getAssetPathsSet(lookup),
    getFilePathsSet(lookup),
  );
  if (asset !== null) return classified;

  if (resolveWikiLinkTargetDocName(target, lookup) === undefined) return classified;

  return {
    kind: 'doc',
    docName: target.trim(),
    anchor: anchor?.trim() || null,
  };
}
