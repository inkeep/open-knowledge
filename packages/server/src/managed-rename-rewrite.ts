import { posix } from 'node:path';
import {
  createWikiEmbedResolver,
  decodeHrefPath,
  getWikiLinkText,
  parseWikiLink,
  resolveName,
  resolveSkillBundleWikiTarget,
  resolveWikiLinkAssetTarget,
  resolveWikiLinkTargetPath,
  VFileMessage,
  type WikiLinkLookupIndex,
} from '@inkeep/openknowledge-core';
import {
  encodeHrefPath,
  formatAngleDestination,
  formatRawDestination,
  isExternalHref,
  type JsxSrcRefTagSpec,
  rawSegmentOr,
  resolveAssetBrainPath,
  resolveInternalHrefPath,
} from '@inkeep/openknowledge-core/rename-links';
import type { Nodes as MdastNodes, Root as MdastRoot } from 'mdast';
import { isScalar, Scalar, type YAMLMap } from 'yaml';
import { buildBrainWikiLinkLookup } from './brain-wiki-link-lookup.ts';
import { wikiLinkStem } from './doc-extensions.ts';
import { resolveJsxSrcRefTarget } from './jsx-src-ref-tags.ts';
import {
  type MarkdownLinkMatch,
  markdownLinkScanner,
  type ReferenceUses,
  readWikiLinkAt,
  type WikiLinkMatch,
} from './link-syntax.ts';
import { markdownReferences } from './local-target-occurrences.ts';
import { mdManager } from './md-manager.ts';
import {
  type AttrQuote,
  braceCloses,
  coverBrainPath,
  coverValuePath,
  type FenceState,
  finishLineWalk,
  HTML_TAG_READING,
  htmlCommentEnd,
  isFenceClose,
  isFileEmbedTag,
  JSX_TAG_READING,
  keepUntil,
  leadingMarkdownPrefixLength,
  matchFence,
  opaqueSpanScanner,
  PAGE_COVER_KEYS,
  pageCoverScalars,
  type RenameRewriteResult,
  readFrontmatterMap,
  readImageRef,
  readPageFrontmatter,
  replaceFileEmbedTargetAttrs,
  replaceTagReferenceAttrs,
  replaceUntil,
  rewriteAssetReferenceSitesInLine,
  rewriteJsxSrcRefSitesInLine,
  rewriteLinesOutsideFences,
  rewriteMarkdownLinkSitesInLine,
  rewriteSourceMoveFileSitesInLine,
  rewriteWikiLinkSitesInLine,
  splitLines,
  startLineWalk,
  tagEndScanner,
} from './rename-reference-sites.ts';
import { foldCatalogName } from './storage/asset-naming-policy.ts';
import { doubleQuotedYamlScalar, singleQuotedYamlScalar } from './yaml-scalar-quoting.ts';

export type { RenameRewriteResult } from './rename-reference-sites.ts';

function formatDestination(hrefRaw: string, nextHref: string): string {
  return hrefRaw.startsWith('<') && hrefRaw.endsWith('>')
    ? formatAngleDestination(nextHref)
    : formatRawDestination(nextHref);
}

function renderMarkdownLink(link: MarkdownLinkMatch, nextHref: string): string {
  const href = formatDestination(link.hrefRaw, nextHref);
  return `${link.image ? '!' : ''}[${link.label}](${href}${link.titleSuffix})`;
}

function gfmTableRows(markdown: string): ReadonlySet<number> {
  const rows = new Set<number>();
  if (!markdown.includes('|')) return rows;
  let root: MdastRoot;
  try {
    root = mdManager.parseToMdast(markdown);
  } catch (error) {
    if (!(error instanceof VFileMessage)) throw error;
    for (const [row, { line }] of splitLines(markdown).entries()) {
      if (line.includes('|')) rows.add(row);
    }
    return rows;
  }
  const visit = (node: MdastNodes): void => {
    if (node.type === 'table' && node.position) {
      for (let line = node.position.start.line; line <= node.position.end.line; line++)
        rows.add(line - 1);
    }
    if ('children' in node) for (const child of node.children) visit(child);
  };
  visit(root);
  return rows;
}

type WikiLinkRenameSegments = Pick<
  WikiLinkMatch,
  'targetRaw' | 'anchor' | 'anchorRaw' | 'alias' | 'aliasRaw'
>;

function renderWikiLinkSegments(
  segments: WikiLinkRenameSegments,
  nextTarget: string,
  escapeAliasSeparator = false,
): string {
  let out = `[[${nextTarget}`;
  const anchorRaw = segments.anchorRaw;
  const anchorSegmentSurvived = anchorRaw !== null && anchorRaw.trim() !== '';
  if (segments.anchor) {
    out += `#${rawSegmentOr(anchorRaw, segments.anchor, 'separatorAdjacent')}`;
  } else if (anchorSegmentSurvived) {
    const emptyAnchorRaw = rawSegmentOr(anchorRaw, '', 'separatorAdjacent');
    if (emptyAnchorRaw.length > 0) out += `#${emptyAnchorRaw}`;
  }
  const alias = segments.alias
    ? rawSegmentOr(segments.aliasRaw, segments.alias, 'alias')
    : rawSegmentOr(segments.aliasRaw, '', 'alias');
  if (alias.length > 0) {
    if (!anchorSegmentSurvived && segments.targetRaw.trim().endsWith('\\')) out += '\\';
    out += escapeAliasSeparator ? `\\|${alias.replaceAll('|', '\\|')}` : `|${alias}`;
  }
  return `${out}]]`;
}

function rewriteWikiLinksInLine(
  line: string,
  oldDocumentPath: string,
  newDocumentPath: string,
  rewriteTarget?: (
    link: WikiLinkRenameSegments & { target: string },
    inTable: () => boolean,
  ) => string | null,
  inTable: () => boolean = () => false,
): RenameRewriteResult {
  return rewriteWikiLinkSitesInLine(line, (wikiLink) => {
    if (rewriteTarget) return rewriteTarget(wikiLink, inTable);
    return wikiLink.target === oldDocumentPath
      ? renderWikiLinkSegments(wikiLink, newDocumentPath)
      : null;
  });
}

function splitHrefPathAndSuffix(href: string): {
  pathPart: string;
  suffix: string;
} {
  const hashIndex = href.indexOf('#');
  const hashSuffix = hashIndex >= 0 ? href.slice(hashIndex) : '';
  const beforeHash = hashIndex >= 0 ? href.slice(0, hashIndex) : href;
  const queryIndex = beforeHash.indexOf('?');
  const querySuffix = queryIndex >= 0 ? beforeHash.slice(queryIndex) : '';
  const pathPart = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
  return { pathPart, suffix: `${querySuffix}${hashSuffix}` };
}

function splitInternalHrefPathAndSuffix(href: string): {
  pathPart: string;
  suffix: string;
} {
  const { pathPart, suffix } = splitHrefPathAndSuffix(href.trim());
  return { pathPart: pathPart.trim(), suffix };
}

function relativeRef(fromDocumentPath: string, targetPath: string, originalPath: string): string {
  const fromDir = posix.dirname(fromDocumentPath);
  let ref = posix.relative(fromDir === '.' ? '' : fromDir, targetPath);
  ref ||= posix.basename(targetPath);
  if (originalPath.startsWith('./') && !ref.startsWith('./') && !ref.startsWith('../')) {
    ref = `./${ref}`;
  }
  return ref;
}

function recomputeRelativeImageHref(
  originalHref: string,
  oldSourcePath: string,
  newSourcePath: string,
): string | null {
  const { pathPart, suffix } = splitHrefPathAndSuffix(originalHref);
  if (pathPart.startsWith('/') || isExternalHref(pathPart)) return null;

  const oldDir = posix.dirname(oldSourcePath);
  if (oldDir === posix.dirname(newSourcePath)) return null;

  const oldDirAnchored = oldDir === '.' ? '/' : `/${oldDir}/`;
  const assetFromRoot = posix.resolve(oldDirAnchored, pathPart).slice(1);
  return `${relativeRef(newSourcePath, assetFromRoot, pathPart)}${suffix}`;
}

function buildAssetHrefFromSource(
  originalHref: string,
  sourceDocumentPath: string,
  newAssetPath: string,
  options: { encodePath?: boolean } = {},
): string {
  const encodePath = options.encodePath ?? true;
  const formatPath = (path: string) =>
    encodePath ? encodeHrefPath(path).replaceAll('%5C', '\\') : path;
  const { pathPart, suffix } = splitHrefPathAndSuffix(originalHref);
  if (pathPart.startsWith('/')) return `/${formatPath(newAssetPath)}${suffix}`;
  return `${formatPath(relativeRef(sourceDocumentPath, newAssetPath, pathPart))}${suffix}`;
}

interface AssetMove {
  readonly from: string;
  readonly to: string;
}

type AssetMoveLookup = (path: string) => AssetMove | undefined;

function assetMoveLookup(moves: ReadonlyMap<string, string>): AssetMoveLookup {
  const folded = new Map(
    [...moves].map(([from, to]) => [foldCatalogName(from), { from, to }] as const),
  );
  const lookup: AssetMoveLookup = (path) => folded.get(foldCatalogName(path));
  return lookup;
}

interface AssetHrefRewrite {
  readonly resolveFrom: string;
  readonly buildFrom: string;
  readonly move: AssetMoveLookup;
  readonly rewritten: Set<string>;
  readonly wikiResolveFrom: string;
  readonly resolveWikiBefore: ReturnType<typeof createWikiEmbedResolver>;
  readonly resolveWikiAfter: ReturnType<typeof createWikiEmbedResolver>;
  readonly wikiFilesBefore: ReadonlySet<string>;
  readonly wikiFilesAfter: ReadonlySet<string>;
}

function rewriteAssetHrefWithMove(
  originalHref: string,
  rewrite: AssetHrefRewrite,
  options: { literal: boolean; encodePath?: boolean },
): { readonly href: string; readonly move: AssetMove } | null {
  const resolved = resolveAssetBrainPath(originalHref, rewrite.resolveFrom, {
    literal: options.literal,
  });
  const move = resolved === null ? undefined : rewrite.move(resolved);
  if (move === undefined) return null;
  const href = buildAssetHrefFromSource(originalHref, rewrite.buildFrom, move.to, options);
  if (href === originalHref) return null;
  rewrite.rewritten.add(move.from);
  return { href, move };
}

function rewriteAssetHrefForRename(
  originalHref: string,
  rewrite: AssetHrefRewrite,
  options: { literal: boolean; encodePath?: boolean },
): string | null {
  return rewriteAssetHrefWithMove(originalHref, rewrite, options)?.href ?? null;
}

function sameBrainPath(left: string, right: string): boolean {
  return foldCatalogName(left) === foldCatalogName(right);
}

function formatRenameHref(pathPart: string, suffix: string, targetPath: string): string {
  const encodedPath = encodeHrefPath(targetPath);
  if (
    pathPart.startsWith('./') &&
    !encodedPath.startsWith('./') &&
    !encodedPath.startsWith('../')
  ) {
    return `./${encodedPath}${suffix}`;
  }
  return `${encodedPath}${suffix}`;
}

function authoredPathEnding(href: string): string {
  const { pathPart } = splitInternalHrefPathAndSuffix(href);
  return pathPart.endsWith('.mdx')
    ? '.mdx'
    : pathPart.endsWith('.md')
      ? '.md'
      : pathPart.endsWith('/')
        ? '/'
        : '';
}

function recomputeRelativeDocHref(
  originalHref: string,
  sourceDocumentPath: string,
  documentPath: string,
  pathEnding: string,
): string {
  const { pathPart, suffix } = splitInternalHrefPathAndSuffix(originalHref);
  const docPath = pathPart.startsWith('/')
    ? `/${documentPath}${pathEnding}`
    : posix.join(
        posix.relative(posix.dirname(sourceDocumentPath), posix.dirname(documentPath)),
        `${posix.basename(documentPath)}${pathEnding}`,
      );
  return formatRenameHref(pathPart, suffix, docPath);
}

function recomputeRelativePageHref(
  originalHref: string,
  sourceDocumentPath: string,
  pagePath: string,
): string {
  const exact = recomputeRelativeDocHref(originalHref, sourceDocumentPath, pagePath, '');
  const authoredEnding = authoredPathEnding(originalHref);
  if (authoredEnding === '.md' || authoredEnding === '.mdx') return exact;
  const linkText = wikiLinkStem(pagePath);
  if (linkText === pagePath || PAGE_PATH_SUFFIX_RE.test(linkText)) return exact;
  const bare = recomputeRelativeDocHref(originalHref, sourceDocumentPath, linkText, '');
  return resolveInternalHrefPath(bare, sourceDocumentPath)?.documentPath === linkText
    ? bare
    : exact;
}

function linkTextFor(authored: string, pagePath: string): string {
  return PAGE_PATH_SUFFIX_RE.test(authored) ? pagePath : wikiLinkStem(pagePath);
}

function recomputeRelativeFolderHref(
  originalHref: string,
  sourceDocumentPath: string,
  target: FolderLinkTarget,
): string {
  const { pathPart, suffix } = splitInternalHrefPathAndSuffix(originalHref);
  const trailingSlash = pathPart.endsWith('/') || target.pageHoldsName ? '/' : '';
  const folderPath = pathPart.startsWith('/')
    ? `/${target.folder}`
    : posix.relative(posix.dirname(sourceDocumentPath), target.folder) ||
      `../${posix.basename(target.folder)}`;
  return formatRenameHref(pathPart, suffix, `${folderPath}${trailingSlash}`);
}

const PAGE_PATH_SUFFIX_RE = /\.(md|mdx)$/i;

type RenamedFolderDestination = (path: string) => string | undefined;

function folderMoveDestination(folders: ReadonlyMap<string, string>): RenamedFolderDestination {
  const moves = [...folders]
    .map(([from, to]) => ({ from: foldCatalogName(from), depth: from.split('/').length, to }))
    .sort((left, right) => right.depth - left.depth);
  return (path) => {
    const key = foldCatalogName(path);
    for (const { from, depth, to } of moves) {
      if (key === from) return to;
      if (key.startsWith(`${from}/`)) return `${to}/${path.split('/').slice(depth).join('/')}`;
    }
    return undefined;
  };
}

export function foldersMovedWith(
  folders: ReadonlyMap<string, string>,
  movedPaths: Iterable<string>,
): Map<string, string> {
  const destination = folderMoveDestination(folders);
  const moved = new Map(folders);
  for (const path of movedPaths)
    for (let slash = path.lastIndexOf('/'); slash > 0; slash = path.lastIndexOf('/', slash - 1)) {
      const folder = path.slice(0, slash);
      const to = destination(folder);
      if (to === undefined) break;
      moved.set(folder, to);
    }
  return moved;
}

interface FolderLinkTarget {
  readonly folder: string;
  readonly pageHoldsName: boolean;
}

export type FolderLinkDestination = (
  href: string,
  documentPath: string,
) => FolderLinkTarget | undefined;

export interface FolderLinkDestinations {
  readonly named: FolderLinkDestination;
  readonly holding: FolderLinkDestination;
}

export function folderLinkDestinations(
  folders: ReadonlyMap<string, string>,
  movedPaths: Iterable<string>,
  context: WikiRenameContext,
): FolderLinkDestinations {
  const holding = folderMoveDestination(folders);
  const named = new Map(
    [...foldersMovedWith(folders, movedPaths)].map(([from, to]) => [foldCatalogName(from), to]),
  );
  const namesFolder = (href: string, documentPath: string) => {
    const { pathPart } = splitInternalHrefPathAndSuffix(href);
    if (pathPart.endsWith('/')) return true;
    return (
      !PAGE_PATH_SUFFIX_RE.test(decodeHrefPath(pathPart)) &&
      resolveName(context.before.pages, documentPath) === undefined
    );
  };
  const when = (to: string | undefined, href: string, documentPath: string) =>
    to !== undefined && namesFolder(href, documentPath)
      ? { folder: to, pageHoldsName: resolveName(context.after.pages, to) !== undefined }
      : undefined;
  return {
    named: (href, documentPath) =>
      when(named.get(foldCatalogName(documentPath)), href, documentPath),
    holding: (href, documentPath) => when(holding(documentPath), href, documentPath),
  };
}

export type CanonicalPath = (documentPath: string) => string;

const exactPath: CanonicalPath = (documentPath) => documentPath;

export type RenamedDocDestination = (documentPath: string) => string | undefined;

interface LinkRetargeting {
  readonly destination: RenamedDocDestination;
  readonly containingDocTo: string | undefined;
  readonly folder?: FolderLinkDestination;
}

function singleRenameRetargeting(
  sourceDocumentPath: string,
  oldDocumentPath: string,
  newDocumentPath: string,
  rebaseContainingDoc: boolean,
): LinkRetargeting {
  return {
    destination: (documentPath) => (documentPath === oldDocumentPath ? newDocumentPath : undefined),
    containingDocTo:
      rebaseContainingDoc &&
      sourceDocumentPath === oldDocumentPath &&
      oldDocumentPath !== newDocumentPath
        ? newDocumentPath
        : undefined,
  };
}

export interface MarkdownLinkRenameOptions {
  readonly rebaseContainingDocImages?: boolean;
}

function rewritePageLinkDestinations(
  markdown: string,
  linkHref: (href: string) => string | null,
  imageHref: (href: string) => string | null,
): RenameRewriteResult {
  const references = markdownReferences(markdown);
  const render = (link: MarkdownLinkMatch, next: string | null) =>
    next === null ? null : renderMarkdownLink(link, next);
  return rewriteLinesOutsideFences(markdown, (line, row) => {
    if (references?.definitionLines.has(row)) {
      const site = references.destinations.get(row);
      if (site) {
        const { definition, column } = site;
        const next = linkHref(definition.href);
        if (next !== null)
          return {
            markdown:
              line.slice(0, column) +
              formatDestination(definition.hrefRaw, next) +
              line.slice(column + definition.hrefRaw.length),
            rewrites: 1,
          };
      }
      return { markdown: line, rewrites: 0 };
    }
    return rewriteMarkdownLinkSitesInLine(line, {
      referenceUses: references?.uses.get(row),
      link: (link) => render(link, linkHref(link.href)),
      image: (image) => render(image, imageHref(image.href)),
    });
  });
}

function rewriteMarkdownLinks(
  markdown: string,
  sourceDocumentPath: string,
  retarget: LinkRetargeting,
  canonical: CanonicalPath,
): RenameRewriteResult {
  return rewritePageLinkDestinations(
    markdown,
    (href) => {
      const resolved = resolveInternalHrefPath(href, sourceDocumentPath);
      if (resolved === null) return null;
      const nextPath = retarget.destination(canonical(resolved.documentPath));
      if (nextPath !== undefined)
        return recomputeRelativePageHref(href, sourceDocumentPath, nextPath);
      const folder = retarget.folder?.(href, resolved.documentPath);
      return folder === undefined
        ? null
        : recomputeRelativeFolderHref(href, sourceDocumentPath, folder);
    },
    (href) =>
      retarget.containingDocTo === undefined
        ? null
        : recomputeRelativeImageHref(href, sourceDocumentPath, retarget.containingDocTo),
  );
}

function renderWikiLinkOrEmbed(link: WikiLinkMatch, target: string): string {
  return `${link.embed ? '!' : ''}${renderWikiLinkSegments(link, target)}`;
}

const ATTR_VALUE_BREAKERS: Readonly<Record<AttrQuote, RegExp>> = {
  '"': /"/,
  "'": /'/,
  '“': /[“”]/,
  '': /[\s"'=<>`]/,
};

function quotedAttr(prefix: string, quote: AttrQuote, value: string): string {
  return quote === '“' ? `${prefix}“${value}”` : `${prefix}${quote}${value}${quote}`;
}

function renderAttr(prefix: string, quote: AttrQuote, value: string): string | null {
  return ATTR_VALUE_BREAKERS[quote].test(value) ? null : quotedAttr(prefix, quote, value);
}

function rewriteWikiAssetTarget(
  value: string,
  rewrite: AssetHrefRewrite,
  embed = true,
): { readonly href: string; readonly move: AssetMove } | null {
  const resolved = embed
    ? rewrite.resolveWikiBefore(value, rewrite.wikiResolveFrom)
    : resolveWikiLinkAssetTarget(value, rewrite.wikiFilesBefore);
  const move = resolved === null ? undefined : rewrite.move(resolved);
  if (move === undefined) return null;
  return rewriteWikiAssetTargetForMove(value, move, rewrite, embed);
}

function rewriteWikiAssetTargetForMove(
  value: string,
  move: AssetMove,
  rewrite: AssetHrefRewrite,
  embed: boolean,
): { readonly href: string; readonly move: AssetMove } | null {
  const { pathPart, suffix } = splitHrefPathAndSuffix(value);
  let target = pathPart.startsWith('/') ? `/${move.to}` : move.to;
  if (!pathPart.includes('/')) {
    const basename = posix.basename(move.to);
    const resolvedAfter = embed
      ? rewrite.resolveWikiAfter(basename, rewrite.buildFrom)
      : resolveWikiLinkAssetTarget(basename, rewrite.wikiFilesAfter);
    if (resolvedAfter === move.to) target = basename;
  }
  const next = `${target}${suffix}`;
  if (next === value) return null;
  return { href: next, move };
}

function rewriteHtmlAssetAttrsInTag(tag: string, rewrite: AssetHrefRewrite): RenameRewriteResult {
  let rewrites = 0;
  const linked: AssetMove[] = [];
  const markdown = replaceTagReferenceAttrs(tag, ({ prefix, value, quote }) => {
    const rewritten = rewriteAssetHrefWithMove(value, rewrite, { literal: false });
    if (rewritten === null) return null;
    rewrites++;
    linked.push(rewritten.move);
    return quotedAttr(prefix, quote, rewritten.href);
  });
  if (!isFileEmbedTag(markdown)) return { markdown, rewrites };
  const withTarget = replaceFileEmbedTargetAttrs(markdown, ({ prefix, value, quote }) => {
    const linkedMove = value.includes('/')
      ? undefined
      : linked.find(({ from }) => sameBrainPath(value, posix.basename(from)));
    const nextTarget =
      linkedMove !== undefined
        ? rewriteWikiAssetTargetForMove(value, linkedMove, rewrite, true)
        : value.includes('/')
          ? rewriteWikiAssetTarget(value, rewrite)
          : null;
    const rendered = nextTarget === null ? null : renderAttr(prefix, quote, nextTarget.href);
    if (rendered === null || nextTarget === null) return null;
    rewrite.rewritten.add(nextTarget.move.from);
    rewrites++;
    return rendered;
  });
  return { markdown: withTarget, rewrites };
}

function rewriteAssetReferencesInLine(
  line: string,
  rewrite: AssetHrefRewrite,
  referenceUses: ReferenceUses | undefined,
): RenameRewriteResult {
  const markdownHref = (link: MarkdownLinkMatch) => {
    const nextHref = rewriteAssetHrefForRename(link.href, rewrite, { literal: false });
    return nextHref === null ? null : renderMarkdownLink(link, nextHref);
  };
  return rewriteAssetReferenceSitesInLine(line, {
    referenceUses,
    wiki: (link) => {
      const nextTarget = rewriteWikiAssetTarget(link.target, rewrite, link.embed);
      if (nextTarget === null) return null;
      rewrite.rewritten.add(nextTarget.move.from);
      return renderWikiLinkOrEmbed(link, nextTarget.href);
    },
    tag: (tag) => rewriteHtmlAssetAttrsInTag(tag, rewrite),
    image: markdownHref,
    link: markdownHref,
  });
}

function rewriteJsxSrcAttrValue(
  spec: JsxSrcRefTagSpec,
  value: string,
  sourceDocumentPath: string,
  retarget: LinkRetargeting,
  canonical: CanonicalPath,
): string | null {
  const next = computeNextJsxSrcAttrValue(spec, value, sourceDocumentPath, retarget, canonical);
  if (next !== null && /["'<>]/.test(next)) return null;
  return next;
}

function computeNextJsxSrcAttrValue(
  spec: JsxSrcRefTagSpec,
  value: string,
  sourceDocumentPath: string,
  retarget: LinkRetargeting,
  canonical: CanonicalPath,
): string | null {
  if (spec.resolution === 'bare-doc-name') {
    const renamed = retarget.destination(canonical(value));
    return renamed === undefined ? null : linkTextFor(value, renamed);
  }
  const resolved = resolveJsxSrcRefTarget(spec, value, sourceDocumentPath);
  if (resolved === null) return null;
  const renamedTo = retarget.destination(canonical(resolved));
  if (renamedTo === undefined && retarget.containingDocTo === undefined) return null;
  const target = renamedTo ?? resolved;
  if (value.startsWith('/')) {
    return renamedTo === undefined ? null : `/${target}`;
  }
  const anchorPath = retarget.containingDocTo ?? sourceDocumentPath;
  const candidate = relativeRef(anchorPath, target, value);
  const next =
    resolveJsxSrcRefTarget(spec, candidate, anchorPath) === target ? candidate : `/${target}`;
  return next === value ? null : next;
}

function rewriteJsxSrcRefsInLine(
  line: string,
  sourceDocumentPath: string,
  retarget: LinkRetargeting,
  canonical: CanonicalPath,
): RenameRewriteResult {
  return rewriteJsxSrcRefSitesInLine(line, (spec, value) =>
    rewriteJsxSrcAttrValue(spec, value, sourceDocumentPath, retarget, canonical),
  );
}

export function rewriteJsxSrcRefsForDocumentRename(
  markdown: string,
  sourceDocumentPath: string,
  oldDocumentPath: string,
  newDocumentPath: string,
  canonical: CanonicalPath = exactPath,
): RenameRewriteResult {
  const retarget = singleRenameRetargeting(
    sourceDocumentPath,
    oldDocumentPath,
    newDocumentPath,
    true,
  );
  return rewriteLinesOutsideFences(markdown, (line) =>
    rewriteJsxSrcRefsInLine(line, sourceDocumentPath, retarget, canonical),
  );
}

export function rewriteJsxSrcRefsForRenameMap(
  markdown: string,
  sourceDocumentPath: string,
  destination: RenamedDocDestination,
  canonical: CanonicalPath = exactPath,
): RenameRewriteResult {
  const retarget: LinkRetargeting = { destination, containingDocTo: undefined };
  return rewriteLinesOutsideFences(markdown, (line) =>
    rewriteJsxSrcRefsInLine(line, sourceDocumentPath, retarget, canonical),
  );
}

export interface WikiRenameContext {
  readonly before: WikiLinkLookupIndex;
  readonly after: WikiLinkLookupIndex;
  readonly renames: ReadonlyMap<string, string>;
}

export function createWikiRenameContext(
  documentPaths: Iterable<string>,
  renameMap: ReadonlyMap<string, string>,
): WikiRenameContext {
  const renames = new Map(renameMap);
  const before = buildBrainWikiLinkLookup(documentPaths);
  const after = buildBrainWikiLinkLookup(
    [...before.pages].map((page) => renames.get(page) ?? page),
  );
  return { before, after, renames };
}

export function canonicalPathBeforeRename(context: WikiRenameContext): CanonicalPath {
  return (documentPath) => resolveName(context.before.pages, documentPath) ?? documentPath;
}

function resolveRenameWikiTarget(
  target: string,
  sourceDocumentPath: string,
  lookup: WikiLinkLookupIndex,
): string | undefined {
  return resolveWikiLinkTargetPath(
    resolveSkillBundleWikiTarget(target, sourceDocumentPath) ?? target,
    lookup,
  );
}

function wikiLinkRenameDestination(
  target: string,
  sourceDocumentPath: string,
  context: WikiRenameContext,
): string | null {
  const originalTarget = resolveRenameWikiTarget(target, sourceDocumentPath, context.before);
  if (originalTarget === undefined) return null;
  const desired = context.renames.get(originalTarget) ?? originalTarget;
  const nextSource = context.renames.get(sourceDocumentPath) ?? sourceDocumentPath;
  return resolveRenameWikiTarget(target, nextSource, context.after) === desired ? null : desired;
}

export function rewriteWikiLinksForRenameMap(
  markdown: string,
  sourceDocumentPath: string,
  context: WikiRenameContext,
): RenameRewriteResult {
  const nextSource = context.renames.get(sourceDocumentPath) ?? sourceDocumentPath;
  return rewriteWikiLinksForDocumentRename(markdown, '', '', (link, inTable) => {
    const desired = wikiLinkRenameDestination(link.target, sourceDocumentPath, context);
    if (desired === null) return null;
    const authored = linkTextFor(link.target, desired);
    const nextTarget =
      resolveRenameWikiTarget(authored, nextSource, context.after) === desired ? authored : desired;
    if (link.alias) return renderWikiLinkSegments(link, nextTarget);
    const display = getWikiLinkText({ target: link.target, alias: null, anchor: link.anchor });
    return renderWikiLinkSegments(
      { ...link, alias: display, aliasRaw: display },
      nextTarget,
      inTable(),
    );
  });
}

export function rewriteWikiLinksForDocumentRename(
  markdown: string,
  oldDocumentPath: string,
  newDocumentPath: string,
  rewriteTarget?: (
    link: WikiLinkRenameSegments & { target: string },
    inTable: () => boolean,
  ) => string | null,
): RenameRewriteResult {
  let tableRows: ReadonlySet<number> | undefined;
  return rewriteLinesOutsideFences(markdown, (line, row) =>
    rewriteWikiLinksInLine(line, oldDocumentPath, newDocumentPath, rewriteTarget, () => {
      tableRows ??= gfmTableRows(markdown);
      return tableRows.has(row);
    }),
  );
}

export function rewriteMarkdownLinksForDocumentRename(
  markdown: string,
  sourceDocumentPath: string,
  oldDocumentPath: string,
  newDocumentPath: string,
  canonical: CanonicalPath = exactPath,
  options: MarkdownLinkRenameOptions = {},
): RenameRewriteResult {
  const retarget = singleRenameRetargeting(
    sourceDocumentPath,
    oldDocumentPath,
    newDocumentPath,
    options.rebaseContainingDocImages !== false,
  );
  return rewriteMarkdownLinks(markdown, sourceDocumentPath, retarget, canonical);
}

export function rewriteMarkdownLinksForRenameMap(
  markdown: string,
  sourceDocumentPath: string,
  destination: RenamedDocDestination,
  canonical: CanonicalPath = exactPath,
  folder?: FolderLinkDestination,
): RenameRewriteResult {
  const retarget: LinkRetargeting = {
    destination,
    containingDocTo: undefined,
    ...(folder === undefined ? {} : { folder }),
  };
  return rewriteMarkdownLinks(markdown, sourceDocumentPath, retarget, canonical);
}

export function rewriteAssetReferencesForRename(
  markdown: string,
  sourceDocumentPath: string,
  oldAssetPath: string,
  newAssetPath: string,
  filePaths: readonly string[],
): RenameRewriteResult {
  const rewritten = rewriteAssetReferencesForMoves(
    markdown,
    { from: sourceDocumentPath, to: sourceDocumentPath },
    createAssetMoveRewriteContext(new Map([[oldAssetPath, newAssetPath]]), filePaths),
  );
  return { markdown: rewritten.markdown, rewrites: rewritten.rewrites };
}

export interface AssetLinkingPage {
  readonly from: string;
  readonly to: string;
  readonly wikiFrom?: string;
}

export interface AssetMovesRewriteResult extends RenameRewriteResult {
  readonly rewrittenAssets: ReadonlySet<string>;
}

export type AssetMoveRewriteContext = Pick<
  AssetHrefRewrite,
  'move' | 'resolveWikiBefore' | 'resolveWikiAfter' | 'wikiFilesBefore' | 'wikiFilesAfter'
>;

export type AssetMoveCatalogStage = 'before-commit' | 'after-commit';

export function assetPathsBeforeMoves(
  moves: ReadonlyMap<string, string>,
  paths: readonly string[],
  stage: AssetMoveCatalogStage,
): readonly string[] {
  const previous = new Map([...moves].map(([from, to]) => [foldCatalogName(to), from]));
  const before =
    stage === 'after-commit'
      ? paths.map((path) => previous.get(foldCatalogName(path)) ?? path)
      : paths;
  return [...new Set([...before, ...moves.keys()])];
}

export function createAssetMoveRewriteContext(
  moves: ReadonlyMap<string, string>,
  beforePaths: readonly string[],
  afterPaths?: readonly string[],
): AssetMoveRewriteContext {
  const move = assetMoveLookup(moves);
  const before = new Set(beforePaths);
  const after = new Set(afterPaths ?? [...before].map((path) => move(path)?.to ?? path));
  return {
    move,
    resolveWikiBefore: createWikiEmbedResolver(before),
    resolveWikiAfter: createWikiEmbedResolver(after),
    wikiFilesBefore: before,
    wikiFilesAfter: after,
  };
}

export function rewriteAssetReferencesForMoves(
  markdown: string,
  page: AssetLinkingPage,
  context: AssetMoveRewriteContext,
): AssetMovesRewriteResult {
  const rewrite: AssetHrefRewrite = {
    resolveFrom: page.from,
    buildFrom: page.to,
    rewritten: new Set(),
    wikiResolveFrom: page.wikiFrom ?? page.from,
    ...context,
  };
  const references = markdownReferences(markdown);
  const rewritten = rewriteLinesOutsideFences(markdown, (line, row) =>
    references?.definitionLines.has(row)
      ? { markdown: line, rewrites: 0 }
      : rewriteAssetReferencesInLine(line, rewrite, references?.uses.get(row)),
  );
  return { ...rewritten, rewrittenAssets: rewrite.rewritten };
}

interface CoverRewrite {
  readonly asset: string;
  readonly value: string;
}

function rewriteCoverReference(reference: string, moves: AssetMoveLookup): CoverRewrite | null {
  const path = coverBrainPath(reference);
  const move = path === null ? undefined : moves(path);
  if (move === undefined) return null;
  if (reference.startsWith('/')) return { asset: move.from, value: `/${move.to}` };
  if (reference.startsWith('./')) return { asset: move.from, value: `./${move.to}` };
  return { asset: move.from, value: move.to };
}

function rewriteCoverValue(value: string, moves: AssetMoveLookup): CoverRewrite | null {
  const reference = value.trim();
  const lead = value.slice(0, value.length - value.trimStart().length);
  const trail = value.slice(value.trimEnd().length);
  const wiki = parseWikiLink(reference);
  if (wiki === null) {
    const next = rewriteCoverReference(reference, moves);
    return next === null ? null : { asset: next.asset, value: `${lead}${next.value}${trail}` };
  }
  const targetAt = reference.indexOf(wiki.target, 2);
  const next = rewriteCoverReference(wiki.target, moves);
  if (next === null || targetAt === -1) return null;
  const after = reference.slice(targetAt + wiki.target.length);
  return {
    asset: next.asset,
    value: `${lead}${reference.slice(0, targetAt)}${next.value}${after}${trail}`,
  };
}

function coverScalarRenderings(type: Scalar.Type | undefined, value: string): readonly string[] {
  const doubleQuoted = doubleQuotedYamlScalar(value);
  if (type === Scalar.PLAIN) return [value, doubleQuoted];
  if (type === Scalar.QUOTE_DOUBLE) return [doubleQuoted];
  if (type === Scalar.QUOTE_SINGLE) return [singleQuotedYamlScalar(value), doubleQuoted];
  return [];
}

interface CoverEdit {
  readonly item: number;
  readonly start: number;
  readonly end: number;
  readonly type: Scalar.Type | undefined;
  readonly value: string;
  readonly asset: string;
}

function coverEditHolds(region: string, edit: CoverEdit): boolean {
  const pair = readFrontmatterMap(region)?.items[edit.item];
  return isScalar(pair?.value) && pair.value.value === edit.value;
}

export function rewriteAssetCoverForRename(
  markdown: string,
  oldAssetPath: string,
  newAssetPath: string,
): RenameRewriteResult {
  const rewritten = rewriteAssetCoverForMoves(markdown, new Map([[oldAssetPath, newAssetPath]]));
  return { markdown: rewritten.markdown, rewrites: rewritten.rewrites };
}

export function rewriteAssetCoverForMoves(
  markdown: string,
  moves: ReadonlyMap<string, string>,
): AssetMovesRewriteResult {
  return rewriteAssetCoverWithLookup(markdown, assetMoveLookup(moves));
}

function rewriteAssetCoverWithLookup(
  markdown: string,
  lookup: AssetMoveLookup,
): AssetMovesRewriteResult {
  const unchanged = { markdown, rewrites: 0, rewrittenAssets: new Set<string>() };
  const frontmatter = readPageFrontmatter(markdown);
  if (frontmatter === null) return unchanged;
  const original = frontmatter.region;

  const edits: CoverEdit[] = [];
  for (const { item, node } of pageCoverScalars(frontmatter.map)) {
    const rewritten = rewriteCoverValue(node.value, lookup);
    if (rewritten === null) continue;
    edits.push({
      item,
      start: node.range[0],
      end: node.range[1],
      type: node.type,
      value: rewritten.value,
      asset: rewritten.asset,
    });
  }

  let region = original;
  let rewrites = 0;
  const rewrittenAssets = new Set<string>();
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    for (const rendered of coverScalarRenderings(edit.type, edit.value)) {
      const candidate = `${region.slice(0, edit.start)}${rendered}${region.slice(edit.end)}`;
      if (!coverEditHolds(candidate, edit)) continue;
      region = candidate;
      rewrites++;
      rewrittenAssets.add(edit.asset);
      break;
    }
  }
  if (rewrites === 0) return unchanged;
  return {
    markdown: `${frontmatter.opening}${region}${frontmatter.closing}${frontmatter.body}`,
    rewrites,
    rewrittenAssets,
  };
}

export function rewriteAssetLinksForMoves(
  markdown: string,
  page: AssetLinkingPage,
  context: AssetMoveRewriteContext,
): AssetMovesRewriteResult {
  const body = rewriteAssetReferencesForMoves(markdown, page, context);
  const cover = rewriteAssetCoverWithLookup(body.markdown, context.move);
  return {
    markdown: cover.markdown,
    rewrites: body.rewrites + cover.rewrites,
    rewrittenAssets: new Set([...body.rewrittenAssets, ...cover.rewrittenAssets]),
  };
}

function linksToAnyAsset(
  href: string,
  sourceDocumentPath: string,
  assetPaths: ReadonlySet<string>,
  literal: boolean,
): boolean {
  const resolved = resolveAssetBrainPath(href, sourceDocumentPath, { literal });
  return resolved !== null && assetPaths.has(resolved);
}

const VOID_HTML_ELEMENTS: ReadonlySet<string> = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'source',
  'track',
  'wbr',
]);
const INTRINSIC_TAG_NAME_RE = /^<([a-z][a-z0-9-]*)(?=[\s/>])/;
const TAG_SPACE_RE = /\s+/y;
const TAG_ATTRIBUTE_NAME_RE = /[A-Za-z_:][\w.:-]*/y;
const TAG_VALUE_SEPARATOR_RE = /\s*=\s*/y;
const HTML_LITERAL_VALUE_RE = /"[^"]*"|'[^']*'|[^\s"'=<>`]+/y;
const JSX_LITERAL_VALUE_RE = /"[^"]*"|'[^']*'/y;
const TAG_CLOSE_RE = /\s*\/?>$/y;
const PRIMARY_ASSET_ATTRIBUTES: ReadonlySet<string> = new Set(['href', 'src']);

function stickyEnd(re: RegExp, text: string, at: number): number | null {
  re.lastIndex = at;
  return re.test(text) ? re.lastIndex : null;
}

function attributeValueEnd(
  tag: string,
  closes: Int32Array,
  at: number,
  literalValue: RegExp,
): number | null {
  if (tag[at] !== '{') return stickyEnd(literalValue, tag, at);
  const close = closes[at] ?? -1;
  return close === -1 ? null : close + 1;
}

function attributeEnd(
  tag: string,
  closes: Int32Array,
  at: number,
  literalValue: RegExp,
): number | null {
  if (tag[at] === '{') return attributeValueEnd(tag, closes, at, literalValue);
  const named = stickyEnd(TAG_ATTRIBUTE_NAME_RE, tag, at);
  if (named === null) return null;
  const separated = stickyEnd(TAG_VALUE_SEPARATOR_RE, tag, named);
  return separated === null ? named : attributeValueEnd(tag, closes, separated, literalValue);
}

function holdsOnlyAttributes(tag: string, at: number, literalValue: RegExp): boolean {
  const closes = braceCloses(tag);
  let idx: number | null = at;
  while (idx !== null && stickyEnd(TAG_CLOSE_RE, tag, idx) === null) {
    const spaced = stickyEnd(TAG_SPACE_RE, tag, idx);
    idx = spaced === null ? null : attributeEnd(tag, closes, spaced, literalValue);
  }
  return idx !== null;
}

function isOneChildlessElement(tag: string): boolean {
  const name = INTRINSIC_TAG_NAME_RE.exec(tag)?.[1];
  if (name === undefined || !holdsOnlyAttributes(tag, name.length + 1, HTML_LITERAL_VALUE_RE))
    return false;
  return VOID_HTML_ELEMENTS.has(name) || tag.endsWith('/>');
}

function isOneSelfClosingJsxElement(tag: string): boolean {
  const name = INTRINSIC_TAG_NAME_RE.exec(tag)?.[1];
  return (
    name !== undefined &&
    tag.endsWith('/>') &&
    holdsOnlyAttributes(tag, name.length + 1, JSX_LITERAL_VALUE_RE)
  );
}

function removeHtmlAssetAttrsInTag(
  tag: string,
  sourceDocumentPath: string,
  assetPaths: ReadonlySet<string>,
  isOneElement: (tag: string) => boolean,
): RenameRewriteResult {
  let rewrites = 0;
  let removedPrimary = false;
  let keptPrimary = false;
  const cleared = replaceTagReferenceAttrs(tag, ({ prefix, name, value, quote }) => {
    const primary = PRIMARY_ASSET_ATTRIBUTES.has(name.toLowerCase());
    if (!linksToAnyAsset(value, sourceDocumentPath, assetPaths, false)) {
      keptPrimary ||= primary;
      return null;
    }
    rewrites++;
    removedPrimary ||= primary;
    if (quote === "'") return `${prefix}''`;
    if (quote === '“') return `${prefix}“”`;
    return `${prefix}""`;
  });
  if (removedPrimary && !keptPrimary && isOneElement(tag)) {
    return { markdown: '', rewrites };
  }
  return { markdown: cleared, rewrites };
}

function removeAssetReferencesInLine(
  line: string,
  sourceDocumentPath: string,
  assetPaths: ReadonlySet<string>,
  referenceUses: ReferenceUses | undefined,
): RenameRewriteResult {
  const walk = startLineWalk(line, leadingMarkdownPrefixLength(line));
  let tagsFrom = 0;
  const tagEndAt = tagEndScanner(line);
  const jsxTagEndAt = tagEndScanner(line, JSX_TAG_READING);
  const htmlTagEndAt = tagEndScanner(line, HTML_TAG_READING);
  const markdownLinkAt = markdownLinkScanner(line, { referenceUses });
  const opaqueSpanEndAt = opaqueSpanScanner(line);

  while (walk.idx < line.length) {
    const { idx } = walk;
    const opaqueEnd = referenceUses?.get(idx)?.end ?? opaqueSpanEndAt(idx);
    if (opaqueEnd !== null) {
      keepUntil(walk, opaqueEnd);
      continue;
    }

    const wikiLink = readWikiLinkAt(line, idx);
    if (wikiLink) {
      if (wikiLink.embed && linksToAnyAsset(wikiLink.target, sourceDocumentPath, assetPaths, true))
        replaceUntil(walk, wikiLink.end, '', 1);
      else keepUntil(walk, wikiLink.end);
      continue;
    }

    const commentEnd = htmlCommentEnd(line, idx);
    if (commentEnd !== null) {
      keepUntil(walk, commentEnd);
      continue;
    }

    if (line[idx] === '<' && idx >= tagsFrom) {
      const tagStart = idx;
      const tagEnd = tagEndAt(tagStart);
      if (tagEnd !== null) {
        tagsFrom = tagEnd + 1;
        const removed = removeHtmlAssetAttrsInTag(
          line.slice(tagStart, tagEnd + 1),
          sourceDocumentPath,
          assetPaths,
          (tag) =>
            jsxTagEndAt(tagStart) === tagEnd &&
            (htmlTagEndAt(tagStart) === tagEnd
              ? isOneChildlessElement(tag)
              : isOneSelfClosingJsxElement(tag)),
        );
        if (removed.rewrites > 0) {
          replaceUntil(walk, tagEnd + 1, removed.markdown, removed.rewrites);
          continue;
        }
      }
    }

    const construct =
      line[idx] === '!' && line[idx + 1] === '['
        ? readImageRef(markdownLinkAt, idx)
        : line[idx] === '['
          ? markdownLinkAt(idx)
          : null;
    if (construct) {
      if (linksToAnyAsset(construct.href, sourceDocumentPath, assetPaths, false))
        replaceUntil(walk, construct.end, '', 1);
      else keepUntil(walk, construct.end);
      continue;
    }

    keepUntil(walk, idx + 1);
  }

  return finishLineWalk(walk);
}

export function removeAssetReferences(
  markdown: string,
  sourceDocumentPath: string,
  assetPaths: readonly string[],
): RenameRewriteResult {
  const paths = new Set(assetPaths);
  const references = markdownReferences(markdown);
  let fence: FenceState | null = null;
  let rewrites = 0;

  const kept = splitLines(markdown)
    .map(({ line, ending }, row) => {
      if (references?.definitionLines.has(row)) return `${line}${ending}`;
      if (fence) {
        if (isFenceClose(line, fence)) fence = null;
        return `${line}${ending}`;
      }
      const nextFence = matchFence(line);
      if (nextFence) {
        fence = nextFence;
        return `${line}${ending}`;
      }
      const removed = removeAssetReferencesInLine(
        line,
        sourceDocumentPath,
        paths,
        references?.uses.get(row),
      );
      if (removed.rewrites === 0) return `${line}${ending}`;
      rewrites += removed.rewrites;
      return removed.markdown.trim() === '' ? '' : `${removed.markdown}${ending}`;
    })
    .join('');

  return { markdown: kept, rewrites };
}

function topLevelKey(pair: YAMLMap['items'][number]): string | null {
  return isScalar(pair.key) && typeof pair.key.value === 'string' ? pair.key.value : null;
}

function pairLineSpan(region: string, pair: YAMLMap['items'][number]): [number, number] | null {
  if (!isScalar(pair.key) || !pair.key.range || !isScalar(pair.value) || !pair.value.range)
    return null;
  if (pair.key.anchor !== undefined || pair.value.anchor !== undefined) return null;
  const start = region.lastIndexOf('\n', pair.key.range[0] - 1) + 1;
  const newline = region.indexOf('\n', pair.value.range[1]);
  return [start, newline === -1 ? region.length : newline + 1];
}

export function removeAssetCover(
  markdown: string,
  assetPaths: readonly string[],
): RenameRewriteResult {
  const unchanged = { markdown, rewrites: 0 };
  const paths = new Set(assetPaths);
  const frontmatter = readPageFrontmatter(markdown);
  if (frontmatter === null || frontmatter.map.flow) return unchanged;
  const original = frontmatter.region;
  const map = frontmatter.map;

  const removedCovers = new Set<string>();
  const doomed = new Set<number>();
  for (const [item, pair] of map.items.entries()) {
    const key = topLevelKey(pair);
    if (key === null || !PAGE_COVER_KEYS.has(key)) continue;
    if (!isScalar(pair.value) || typeof pair.value.value !== 'string') continue;
    if (pair.value.type === Scalar.BLOCK_LITERAL || pair.value.type === Scalar.BLOCK_FOLDED)
      continue;
    const path = coverValuePath(pair.value.value);
    if (path === null || !paths.has(path)) continue;
    doomed.add(item);
    removedCovers.add(key);
  }
  if (doomed.size === 0) return unchanged;
  for (const [item, pair] of map.items.entries()) {
    const key = topLevelKey(pair);
    if (key?.endsWith('_y') && removedCovers.has(key.slice(0, -2))) doomed.add(item);
  }

  const spans: [number, number][] = [];
  for (const item of doomed) {
    const span = pairLineSpan(original, map.items[item]);
    if (span === null) return unchanged;
    spans.push(span);
  }
  let region = original;
  for (const [start, end] of spans.sort((a, b) => b[0] - a[0]))
    region = `${region.slice(0, start)}${region.slice(end)}`;

  return {
    markdown: `${frontmatter.opening}${region}${frontmatter.closing}${frontmatter.body}`,
    rewrites: removedCovers.size,
  };
}

export interface SourceMoveTargets {
  readonly pages?: ReadonlyMap<string, string>;
  readonly files?: ReadonlyMap<string, string>;
  readonly folder?: FolderLinkDestination;
  readonly canonical?: CanonicalPath;
}

interface MoveLookup {
  readonly page: (documentPath: string) => string | undefined;
  readonly file: (path: string) => string | undefined;
  readonly folder: FolderLinkDestination;
}

const foldedFileMoves = new WeakMap<ReadonlyMap<string, string>, ReadonlyMap<string, string>>();

function foldFileMoves(files: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  const known = foldedFileMoves.get(files);
  if (known) return known;
  const folded = new Map([...files].map(([from, to]) => [foldCatalogName(from), to] as const));
  foldedFileMoves.set(files, folded);
  return folded;
}

function moveLookup(targets: SourceMoveTargets): MoveLookup {
  const canonical = targets.canonical ?? exactPath;
  const files = targets.files === undefined ? undefined : foldFileMoves(targets.files);
  return {
    page: (documentPath) => targets.pages?.get(canonical(documentPath)),
    file: (path) => files?.get(foldCatalogName(path)),
    folder: targets.folder ?? (() => undefined),
  };
}

function movedTargetPath(path: string, lookup: MoveLookup): string {
  const movedFile = lookup.file(path);
  if (movedFile !== undefined) return movedFile;
  const movedPage = lookup.page(path);
  return movedPage === undefined ? path : linkTextFor(path, movedPage);
}

function rebaseSourceMoveHref(
  value: string,
  oldSourcePath: string,
  newSourcePath: string,
  lookup: MoveLookup,
  options: { literal: boolean; encodePath?: boolean },
): string | null {
  const oldTarget = resolveAssetBrainPath(value, oldSourcePath, { literal: options.literal });
  if (oldTarget === null) return null;
  const nextTarget = movedTargetPath(oldTarget, lookup);
  const fromNewSource = resolveAssetBrainPath(value, newSourcePath, {
    literal: options.literal,
  });
  if (fromNewSource !== null && sameBrainPath(fromNewSource, nextTarget)) return null;
  const next = buildAssetHrefFromSource(value, newSourcePath, nextTarget, options);
  return next === value ? null : next;
}

function rebaseOutboundMarkdownHref(
  href: string,
  oldSourcePath: string,
  newSourcePath: string,
  lookup: MoveLookup,
): string | null {
  const resolved = resolveInternalHrefPath(href, oldSourcePath);
  if (resolved === null) return null;
  const movedPage = lookup.page(resolved.documentPath);
  const movedFolder =
    movedPage === undefined ? lookup.folder(href, resolved.documentPath) : undefined;
  const desired = movedPage ?? movedFolder?.folder ?? resolved.documentPath;
  const fromNewSource = resolveInternalHrefPath(href, newSourcePath);
  if (fromNewSource !== null && sameBrainPath(fromNewSource.documentPath, desired)) return null;
  const next =
    movedFolder !== undefined
      ? recomputeRelativeFolderHref(href, newSourcePath, movedFolder)
      : movedPage !== undefined
        ? recomputeRelativePageHref(href, newSourcePath, movedPage)
        : recomputeRelativeDocHref(
            href,
            newSourcePath,
            desired,
            authoredPathEnding(href) === '/' ? '/' : '',
          );
  return next === href ? null : next;
}

export function rewriteOutboundMarkdownLinksForSourceMove(
  markdown: string,
  oldSourcePath: string,
  newSourcePath: string,
  targets: SourceMoveTargets = {},
): RenameRewriteResult {
  const lookup = moveLookup(targets);
  return rewritePageLinkDestinations(
    markdown,
    (href) => rebaseOutboundMarkdownHref(href, oldSourcePath, newSourcePath, lookup),
    () => null,
  );
}

function rebaseTagAttrsForSourceMove(
  tag: string,
  oldSourcePath: string,
  newSourcePath: string,
  lookup: MoveLookup,
): RenameRewriteResult {
  let rewrites = 0;
  const markdown = replaceTagReferenceAttrs(tag, ({ prefix, value, quote }) => {
    const nextValue = rebaseSourceMoveHref(value, oldSourcePath, newSourcePath, lookup, {
      literal: false,
    });
    const rendered = nextValue === null ? null : renderAttr(prefix, quote, nextValue);
    if (rendered === null) return null;
    rewrites++;
    return rendered;
  });
  return { markdown, rewrites };
}

function rebaseFileReferencesInLine(
  line: string,
  oldSourcePath: string,
  newSourcePath: string,
  lookup: MoveLookup,
  referenceUses: ReferenceUses | undefined,
): RenameRewriteResult {
  const rebaseHref = (link: MarkdownLinkMatch) => {
    const nextHref = rebaseSourceMoveHref(link.href, oldSourcePath, newSourcePath, lookup, {
      literal: false,
    });
    return nextHref === null ? null : renderMarkdownLink(link, nextHref);
  };
  return rewriteSourceMoveFileSitesInLine(line, {
    referenceUses,
    tag: (tag) => rebaseTagAttrsForSourceMove(tag, oldSourcePath, newSourcePath, lookup),
    image: rebaseHref,
    link: (markdownLink) =>
      resolveInternalHrefPath(markdownLink.href, oldSourcePath) === null
        ? rebaseHref(markdownLink)
        : null,
  });
}

export function rebaseFileReferencesForSourceMove(
  markdown: string,
  oldSourcePath: string,
  newSourcePath: string,
  targets: SourceMoveTargets = {},
): RenameRewriteResult {
  if (oldSourcePath === newSourcePath) return { markdown, rewrites: 0 };
  const lookup = moveLookup(targets);
  const references = markdownReferences(markdown);
  return rewriteLinesOutsideFences(markdown, (line, row) =>
    references?.definitionLines.has(row)
      ? { markdown: line, rewrites: 0 }
      : rebaseFileReferencesInLine(
          line,
          oldSourcePath,
          newSourcePath,
          lookup,
          references?.uses.get(row),
        ),
  );
}
