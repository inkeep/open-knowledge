import { type DocExtension, docExtensionOf, wikiLinkStem } from '../constants/doc-extensions.ts';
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
import { compareSpellings, identityKey, leafKey, wikiAssetPathKey } from './target-identity.ts';
import { asTargetNamespace } from './target-namespace.ts';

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
    const key = slugFn(wikiLinkStem(page));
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
    const key = slugFn(leafOf(wikiLinkStem(page)));
    if (key && !index.has(key)) index.set(key, page);
  }
  return index;
}

export interface WikiLinkTargetLookup {
  readonly resolvePage: (spelling: string) => string | undefined;
  readonly pageWithSlug: (slug: string) => string | undefined;
  readonly pagesWithSlug: (slug: string) => readonly string[];
  readonly pageWithBasenameSlug: (slug: string) => string | undefined;
  readonly pagesWithBasenameSlug: (slug: string) => readonly string[];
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

function pathSlugOf(page: string): string {
  return toWikiLinkSlug(wikiLinkStem(page));
}

function basenameSlugOf(page: string): string {
  return toWikiLinkSlug(leafOf(wikiLinkStem(page)));
}

export function wikiLinkTargetLookup(input: WikiLinkPagesInput): WikiLinkTargetLookup {
  const pages = asTargetNamespace('document', getPagesSet(input));
  if (isLookupIndex(input)) {
    return {
      resolvePage: (spelling) => pages.resolve(spelling),
      pageWithSlug: (slug) => input.pagesBySlug.get(slug),
      pagesWithSlug: (slug) => pagesMatching(pages, slug, pathSlugOf),
      pageWithBasenameSlug: (slug) => input.pagesByBasename?.get(slug),
      pagesWithBasenameSlug: (slug) => pagesMatching(pages, slug, basenameSlugOf),
    };
  }
  return {
    resolvePage: (spelling) => pages.resolve(spelling),
    pageWithSlug: (slug) => bestPage(pages, slug, pathSlugOf),
    pagesWithSlug: (slug) => pagesMatching(pages, slug, pathSlugOf),
    pageWithBasenameSlug: (slug) => bestPage(pages, slug, basenameSlugOf),
    pagesWithBasenameSlug: (slug) => pagesMatching(pages, slug, basenameSlugOf),
  };
}

export function getWikiLinkResolutionCandidates(target: string): string[] {
  const trimmed = target.trim();
  if (!trimmed) return [];
  const slug = toWikiLinkSlug(trimmed);
  return slug.length > 0 && slug !== trimmed ? [slug] : [];
}

export function resolveWikiLinkTargetPath(
  target: string,
  input: WikiLinkPagesInput,
): string | undefined {
  return resolveWikiLinkTargetIn(target, wikiLinkTargetLookup(input));
}

export function wikiLinkTargetForPage(path: string, pages: Iterable<string>): string {
  const stem = wikiLinkStem(path);
  if (stem === path) return path;
  const pageSet = new Set(pages).add(path);
  const stemId = identityKey('document', stem);
  for (const candidate of pageSet) {
    if (candidate !== path && identityKey('document', wikiLinkStem(candidate)) === stemId) {
      return path;
    }
  }
  return resolveWikiLinkTargetPath(stem, pageSet) === path ? stem : path;
}

function matchesDocExtension(path: string, ext: DocExtension | ''): boolean {
  return ext === '' || docExtensionOf(path) === ext;
}

export function resolveWikiLinkTargetIn(
  target: string,
  lookup: WikiLinkTargetLookup,
): string | undefined {
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  const viaIdentity = lookup.resolvePage(trimmed);
  if (viaIdentity !== undefined) return viaIdentity;
  const ext = docExtensionOf(trimmed);
  if (ext !== '') {
    const stem = trimmed.slice(0, -ext.length);
    const stemMatch = resolveBySlug(stem, lookup, ext);
    if (stemMatch !== undefined) return stemMatch;
  }
  return resolveBySlug(trimmed, lookup);
}

function resolveBySlug(
  target: string,
  lookup: WikiLinkTargetLookup,
  ext: DocExtension | '' = '',
): string | undefined {
  const trimmed = target.trim();
  if (!trimmed) return undefined;
  const targetSlug = toWikiLinkSlug(trimmed);
  const viaSlug = targetSlug
    ? withDocExtension(lookup.pageWithSlug(targetSlug), () => lookup.pagesWithSlug(targetSlug), ext)
    : undefined;
  if (viaSlug) return viaSlug;
  for (const candidate of getWikiLinkResolutionCandidates(trimmed)) {
    const viaCandidate = lookup.resolvePage(ext === '' ? candidate : `${candidate}${ext}`);
    if (viaCandidate !== undefined) return viaCandidate;
  }
  const folderIndexPath = resolveFolderIndexPath(trimmed, lookup, ext);
  if (folderIndexPath) return folderIndexPath;
  if (trimmed.includes('/') || !targetSlug) return undefined;
  return withDocExtension(
    lookup.pageWithBasenameSlug(targetSlug),
    () => lookup.pagesWithBasenameSlug(targetSlug),
    ext,
  );
}

function withDocExtension(
  winner: string | undefined,
  candidates: () => readonly string[],
  ext: DocExtension | '',
): string | undefined {
  if (winner === undefined || matchesDocExtension(winner, ext)) return winner;
  return candidates().find((page) => matchesDocExtension(page, ext));
}

export function folderIndexPaths(folder: string): string[] {
  const leaf = leafOf(folder);
  return leaf ? [`${folder}/index`, `${folder}/${leaf}`] : [`${folder}/index`];
}

function resolveFolderIndexPath(
  target: string,
  lookup: WikiLinkTargetLookup,
  ext: DocExtension | '' = '',
): string | undefined {
  const names = folderIndexPaths(target);
  for (const name of names) {
    const page = lookup.resolvePage(ext === '' ? name : `${name}${ext}`);
    if (page !== undefined) return page;
  }
  for (const name of names) {
    const slug = toWikiLinkSlug(name);
    const leafSlug = toWikiLinkSlug(leafOf(name));
    const isIndexPage = (page: string) =>
      page.includes('/') && basenameSlugOf(page) === leafSlug && matchesDocExtension(page, ext);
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

  return resolveWikiLinkTargetPath(trimmed, pages) !== undefined;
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

  if (resolveWikiLinkTargetPath(target, lookup) === undefined) return classified;

  return {
    kind: 'doc',
    documentPath: target.trim(),
    anchor: anchor?.trim() || null,
  };
}
