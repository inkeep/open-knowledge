import { posix } from 'node:path';
import { parseWikiLink, SUPPORTED_DOC_EXTENSIONS } from '@inkeep/openknowledge-core';
import { inlineCodeEndScanner } from '@inkeep/openknowledge-core/markdown/non-rendering-contexts';
import { type JsxSrcRefTagSpec, stripFrontmatter } from '@inkeep/openknowledge-core/rename-links';
import { htmlAttributeUrl } from '@inkeep/openknowledge-core/utils/link-targets';
import { isMap, isScalar, parseDocument, type Scalar, type YAMLMap } from 'yaml';
import {
  createJsxSrcAttrRe,
  isExternalJsxSrcValue,
  jsxSrcRefTagScanner,
} from './jsx-src-ref-tags.ts';
import {
  type MarkdownLinkMatch,
  markdownLinkScanner,
  type ReferenceUses,
  readWikiLinkAt,
  type WikiLinkMatch,
} from './link-syntax.ts';
import { markdownReferences } from './local-target-occurrences.ts';

export interface RenameRewriteResult {
  markdown: string;
  rewrites: number;
}

export interface FenceState {
  char: '`' | '~';
  length: number;
}

export function matchFence(line: string): FenceState | null {
  const match = /^\s{0,3}([`~]{3,})/.exec(line);
  if (!match) return null;
  const fence = match[1];
  const char = fence[0];
  if (char !== '`' && char !== '~') return null;
  return { char, length: fence.length };
}

export function isFenceClose(line: string, fence: FenceState): boolean {
  return new RegExp(`^\\s{0,3}\\${fence.char}{${fence.length},}\\s*$`).test(line);
}

export function splitLines(markdown: string): Array<{ line: string; ending: string }> {
  const parts = markdown.split(/(\r\n|\r|\n)/);
  const lines: Array<{ line: string; ending: string }> = [];

  for (let i = 0; i < parts.length; i += 2) {
    lines.push({
      line: parts[i] ?? '',
      ending: parts[i + 1] ?? '',
    });
  }

  return lines;
}

interface MarkdownLine {
  readonly line: string;
  readonly ending: string;
  readonly row: number;
  readonly fenced: boolean;
}

function markdownLines(markdown: string): MarkdownLine[] {
  let fence: FenceState | null = null;
  return splitLines(markdown).map(({ line, ending }, row) => {
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
      return { line, ending, row, fenced: true };
    }
    fence = matchFence(line);
    return { line, ending, row, fenced: fence !== null };
  });
}

export function rewriteLinesOutsideFences(
  markdown: string,
  rewriteLine: (line: string, row: number) => RenameRewriteResult,
): RenameRewriteResult {
  let rewrites = 0;
  const rewrittenMarkdown = markdownLines(markdown)
    .map(({ line, ending, row, fenced }) => {
      if (fenced) return `${line}${ending}`;
      const rewrittenLine = rewriteLine(line, row);
      rewrites += rewrittenLine.rewrites;
      return `${rewrittenLine.markdown}${ending}`;
    })
    .join('');
  return { markdown: rewrittenMarkdown, rewrites };
}

export function leadingMarkdownPrefixLength(line: string): number {
  const match = /^\s{0,3}(?:#{1,6}\s+|>\s+|(?:[-+*]|\d+[.)])\s+)/.exec(line);
  return match ? match[0].length : 0;
}

export function opaqueSpanScanner(line: string): (idx: number) => number | null {
  const inlineCodeEndAt = inlineCodeEndScanner(line);
  return (idx) => (line[idx] === '\\' && idx + 1 < line.length ? idx + 2 : inlineCodeEndAt(idx));
}

export function htmlCommentEnd(line: string, idx: number): number | null {
  if (!line.startsWith('<!--', idx)) return null;
  const close = line.indexOf('-->', idx + 4);
  return close === -1 ? line.length : close + 3;
}

export function readImageRef(
  markdownLinkAt: (start: number) => MarkdownLinkMatch | null,
  start: number,
): MarkdownLinkMatch | null {
  const match = markdownLinkAt(start);
  return match?.image ? match : null;
}

interface TagReading {
  readonly quoteClosers: Readonly<Record<string, string>>;
  readonly braces: boolean;
}
const STRAIGHT_TAG_QUOTE_CLOSERS: Readonly<Record<string, string>> = { '"': '"', "'": "'" };
const LENIENT_TAG_READING: TagReading = {
  quoteClosers: { ...STRAIGHT_TAG_QUOTE_CLOSERS, '“': '”' },
  braces: true,
};
export const JSX_TAG_READING: TagReading = {
  quoteClosers: STRAIGHT_TAG_QUOTE_CLOSERS,
  braces: true,
};
export const HTML_TAG_READING: TagReading = {
  quoteClosers: STRAIGHT_TAG_QUOTE_CLOSERS,
  braces: false,
};

export function braceCloses(text: string): Int32Array {
  const closes = new Int32Array(text.length).fill(-1);
  const opens: number[] = [];
  for (let idx = 0; idx < text.length; idx++) {
    if (text[idx] === '{') opens.push(idx);
    else if (text[idx] === '}') {
      const open = opens.pop();
      if (open !== undefined) closes[open] = idx;
    }
  }
  return closes;
}

function tagEndsFrom(line: string, { quoteClosers, braces }: TagReading): Int32Array {
  const closes = braces ? braceCloses(line) : null;
  const ends = new Int32Array(line.length + 1).fill(-1);
  const nextQuote: Record<string, number> = {};
  for (const closer of Object.values(quoteClosers)) nextQuote[closer] = -1;
  for (let idx = line.length - 1; idx >= 0; idx--) {
    const char = line[idx] ?? '';
    const closer = quoteClosers[char];
    const jump =
      closer !== undefined
        ? (nextQuote[closer] ?? -1)
        : char === '{' && closes !== null
          ? (closes[idx] ?? -1)
          : idx;
    if (char === '>') ends[idx] = idx;
    else if (char !== '<' && jump !== -1) ends[idx] = ends[jump + 1] ?? -1;
    if (char in nextQuote) nextQuote[char] = idx;
  }
  return ends;
}

export function tagEndScanner(
  line: string,
  reading: TagReading = LENIENT_TAG_READING,
): (start: number) => number | null {
  let ends: Int32Array | undefined;
  return (start) => {
    ends ??= tagEndsFrom(line, reading);
    const end = ends[start + 1] ?? -1;
    return end === -1 ? null : end;
  };
}

export type AttrQuote = '"' | "'" | '“' | '';

interface TagAttr {
  readonly whole: string;
  readonly prefix: string;
  readonly name: string;
  readonly value: string;
  readonly quote: AttrQuote;
}

type TagAttrReplacer = (attr: TagAttr) => string | null;

function attrQuote(double: unknown, single: unknown, curly: unknown): AttrQuote {
  if (double !== undefined) return '"';
  if (single !== undefined) return "'";
  return curly !== undefined ? '“' : '';
}

const TAG_REFERENCE_ATTRIBUTES = ['href', 'src', 'poster'] as const;

function tagAttrRe(names: readonly string[]): RegExp {
  return new RegExp(
    `(\\s(${names.join('|')})\\s*=\\s*)(?:"([^"\\n]*)"|'([^'\\n]*)'|“([^“”\\n]*)”|([^\\s"'=<>\`]+))`,
    'gi',
  );
}

const TAG_REFERENCE_ATTR_RE = tagAttrRe(TAG_REFERENCE_ATTRIBUTES);
const TAG_REFERENCE_OR_TARGET_ATTR_RE = tagAttrRe([...TAG_REFERENCE_ATTRIBUTES, 'target']);
const FILE_EMBED_TAG_RE = /^<WikiEmbedFile(?=[\s/>])/;
const FILE_EMBED_TARGET_ATTR_RE = /(\starget\s*=\s*)(?:"([^"\n]*)"|'([^'\n]*)')/g;

function replaceAttrs(tag: string, re: RegExp, replace: TagAttrReplacer): string {
  return tag.replace(re, (whole, prefix, name: string, double, single, curly, bare) => {
    const written: string = double ?? single ?? curly ?? bare;
    const value = name.toLowerCase() === 'target' ? written : htmlAttributeUrl(written);
    return (
      replace({ whole, prefix, name, value, quote: attrQuote(double, single, curly) }) ?? whole
    );
  });
}

export function replaceTagReferenceAttrs(tag: string, replace: TagAttrReplacer): string {
  return replaceAttrs(tag, TAG_REFERENCE_ATTR_RE, replace);
}

function replaceTagReferenceOrTargetAttrs(tag: string, replace: TagAttrReplacer): string {
  return replaceAttrs(tag, TAG_REFERENCE_OR_TARGET_ATTR_RE, replace);
}

export function isFileEmbedTag(tag: string): boolean {
  return FILE_EMBED_TAG_RE.test(tag);
}

export function replaceFileEmbedTargetAttrs(tag: string, replace: TagAttrReplacer): string {
  return tag.replace(FILE_EMBED_TARGET_ATTR_RE, (whole, prefix, double, single) => {
    const value: string = double ?? single;
    const quote = attrQuote(double, single, undefined);
    return replace({ whole, prefix, name: 'target', value, quote }) ?? whole;
  });
}

type SiteRewrite<T> = (match: T) => string | null;

export interface LineWalk {
  readonly line: string;
  idx: number;
  keptFrom: number;
  rewritten: string;
  rewrites: number;
}

export function startLineWalk(line: string, from: number): LineWalk {
  return { line, idx: from, keptFrom: 0, rewritten: '', rewrites: 0 };
}

export function keepUntil(walk: LineWalk, end: number): void {
  walk.idx = end;
}

export function replaceUntil(
  walk: LineWalk,
  end: number,
  replacement: string,
  rewrites: number,
): void {
  walk.rewritten += walk.line.slice(walk.keptFrom, walk.idx) + replacement;
  walk.rewrites += rewrites;
  walk.idx = end;
  walk.keptFrom = end;
}

function applyConstruct(walk: LineWalk, end: number, replacement: string | null): void {
  if (replacement === null) keepUntil(walk, end);
  else replaceUntil(walk, end, replacement, 1);
}

export function finishLineWalk(walk: LineWalk): RenameRewriteResult {
  return {
    markdown: walk.rewritten + walk.line.slice(walk.keptFrom, walk.idx),
    rewrites: walk.rewrites,
  };
}

export function rewriteWikiLinkSitesInLine(
  line: string,
  rewrite: SiteRewrite<WikiLinkMatch>,
): RenameRewriteResult {
  const walk = startLineWalk(line, leadingMarkdownPrefixLength(line));
  const opaqueSpanEndAt = opaqueSpanScanner(line);
  while (walk.idx < line.length) {
    const { idx } = walk;
    const opaqueEnd = opaqueSpanEndAt(idx);
    if (opaqueEnd !== null) {
      keepUntil(walk, opaqueEnd);
      continue;
    }
    const wikiLink = line[idx] === '[' && line[idx + 1] === '[' ? readWikiLinkAt(line, idx) : null;
    if (wikiLink) {
      applyConstruct(walk, wikiLink.end, rewrite(wikiLink));
      continue;
    }
    keepUntil(walk, idx + 1);
  }
  return finishLineWalk(walk);
}

interface MarkdownLinkSites {
  readonly referenceUses?: ReferenceUses;
  readonly image: SiteRewrite<MarkdownLinkMatch>;
  readonly link: SiteRewrite<MarkdownLinkMatch>;
}

function readDocumentLinkConstruct(
  line: string,
  idx: number,
  sites: MarkdownLinkSites,
  markdownLinkAt: (start: number) => MarkdownLinkMatch | null,
): { readonly end: number; readonly rewrite: () => string | null } | null {
  if (line[idx] === '[' && line[idx + 1] === '[') {
    const wikiLink = readWikiLinkAt(line, idx);
    if (wikiLink) return { end: wikiLink.end, rewrite: () => null };
  }
  if (line[idx] === '!' && line[idx + 1] === '[') {
    const imageRef = readImageRef(markdownLinkAt, idx);
    if (imageRef) return { end: imageRef.end, rewrite: () => sites.image(imageRef) };
  }
  if (line[idx] === '[') {
    const markdownLink = markdownLinkAt(idx);
    if (markdownLink) return { end: markdownLink.end, rewrite: () => sites.link(markdownLink) };
  }
  return null;
}

export function rewriteMarkdownLinkSitesInLine(
  line: string,
  sites: MarkdownLinkSites,
): RenameRewriteResult {
  const walk = startLineWalk(line, leadingMarkdownPrefixLength(line));
  const markdownLinkAt = markdownLinkScanner(line, { referenceUses: sites.referenceUses });
  const opaqueSpanEndAt = opaqueSpanScanner(line);
  while (walk.idx < line.length) {
    const { idx } = walk;
    const opaqueEnd = sites.referenceUses?.get(idx)?.end ?? opaqueSpanEndAt(idx);
    if (opaqueEnd !== null) {
      keepUntil(walk, opaqueEnd);
      continue;
    }
    const construct = readDocumentLinkConstruct(line, idx, sites, markdownLinkAt);
    if (construct) {
      applyConstruct(walk, construct.end, construct.rewrite());
      continue;
    }
    keepUntil(walk, idx + 1);
  }
  return finishLineWalk(walk);
}

interface SourceMoveFileSites extends MarkdownLinkSites {
  readonly tag: (tag: string) => RenameRewriteResult;
}

export function rewriteSourceMoveFileSitesInLine(
  line: string,
  sites: SourceMoveFileSites,
): RenameRewriteResult {
  const walk = startLineWalk(line, leadingMarkdownPrefixLength(line));
  let tagsFrom = 0;
  const tagEndAt = tagEndScanner(line);
  const jsxSrcRefTagAt = jsxSrcRefTagScanner(line);
  const markdownLinkAt = markdownLinkScanner(line, { referenceUses: sites.referenceUses });
  const opaqueSpanEndAt = opaqueSpanScanner(line);

  while (walk.idx < line.length) {
    const { idx } = walk;
    const opaqueEnd = sites.referenceUses?.get(idx)?.end ?? opaqueSpanEndAt(idx);
    if (opaqueEnd !== null) {
      keepUntil(walk, opaqueEnd);
      continue;
    }

    const wikiLink = readWikiLinkAt(line, idx);
    if (wikiLink) {
      keepUntil(walk, wikiLink.end);
      continue;
    }

    const commentEnd = htmlCommentEnd(line, idx);
    if (commentEnd !== null) {
      keepUntil(walk, commentEnd);
      continue;
    }

    if (line[idx] === '<' && idx >= tagsFrom) {
      const srcRefTag = jsxSrcRefTagAt(idx);
      if (srcRefTag) {
        keepUntil(walk, idx + srcRefTag.matchLength);
        tagsFrom = walk.idx;
        continue;
      }
      const tagEnd = tagEndAt(idx);
      if (tagEnd !== null) {
        tagsFrom = tagEnd + 1;
        const tagRewrite = sites.tag(line.slice(idx, tagEnd + 1));
        replaceUntil(walk, tagEnd + 1, tagRewrite.markdown, tagRewrite.rewrites);
        continue;
      }
    }

    const construct =
      line[idx] === '!' && line[idx + 1] === '['
        ? readImageRef(markdownLinkAt, idx)
        : line[idx] === '['
          ? markdownLinkAt(idx)
          : null;
    if (construct) {
      applyConstruct(
        walk,
        construct.end,
        construct.image ? sites.image(construct) : sites.link(construct),
      );
      continue;
    }

    keepUntil(walk, idx + 1);
  }

  return finishLineWalk(walk);
}

interface AssetReferenceSites {
  readonly referenceUses?: ReferenceUses;
  readonly wiki: SiteRewrite<WikiLinkMatch>;
  readonly tag: (tag: string) => RenameRewriteResult;
  readonly image: SiteRewrite<MarkdownLinkMatch>;
  readonly link: SiteRewrite<MarkdownLinkMatch>;
}

type AssetSite =
  | { readonly kind: 'kept'; readonly end: number }
  | { readonly kind: 'wiki'; readonly match: WikiLinkMatch }
  | { readonly kind: 'tag'; readonly end: number }
  | { readonly kind: 'image' | 'link'; readonly match: MarkdownLinkMatch };

function assetSiteAt(
  line: string,
  idx: number,
  tagsFrom: number,
  tagEndAt: (start: number) => number | null,
  markdownLinkAt: (start: number) => MarkdownLinkMatch | null,
  opaqueSpanEndAt: (idx: number) => number | null,
  referenceUses?: ReferenceUses,
): AssetSite | null {
  const opaqueEnd = referenceUses?.get(idx)?.end ?? opaqueSpanEndAt(idx);
  if (opaqueEnd !== null) return { kind: 'kept', end: opaqueEnd };
  const wikiLink = readWikiLinkAt(line, idx);
  if (wikiLink) return { kind: 'wiki', match: wikiLink };
  const commentEnd = htmlCommentEnd(line, idx);
  if (commentEnd !== null) return { kind: 'kept', end: commentEnd };
  if (line[idx] === '<' && idx >= tagsFrom) {
    const tagEnd = tagEndAt(idx);
    if (tagEnd !== null) return { kind: 'tag', end: tagEnd };
  }
  if (line[idx] === '!' && line[idx + 1] === '[') {
    const imageRef = readImageRef(markdownLinkAt, idx);
    if (imageRef) return { kind: 'image', match: imageRef };
  }
  if (line[idx] === '[') {
    const markdownLink = markdownLinkAt(idx);
    if (markdownLink) return { kind: 'link', match: markdownLink };
  }
  return null;
}

export function rewriteAssetReferenceSitesInLine(
  line: string,
  sites: AssetReferenceSites,
): RenameRewriteResult {
  const walk = startLineWalk(line, leadingMarkdownPrefixLength(line));
  let tagsFrom = 0;
  const tagEndAt = tagEndScanner(line);
  const markdownLinkAt = markdownLinkScanner(line, { referenceUses: sites.referenceUses });
  const opaqueSpanEndAt = opaqueSpanScanner(line);

  while (walk.idx < line.length) {
    const { idx } = walk;
    const site = assetSiteAt(
      line,
      idx,
      tagsFrom,
      tagEndAt,
      markdownLinkAt,
      opaqueSpanEndAt,
      sites.referenceUses,
    );
    if (site === null || site.kind === 'kept') {
      keepUntil(walk, site?.end ?? idx + 1);
      continue;
    }
    if (site.kind === 'tag') {
      tagsFrom = site.end + 1;
      const tagRewrite = sites.tag(line.slice(idx, site.end + 1));
      if (tagRewrite.rewrites > 0) {
        replaceUntil(walk, site.end + 1, tagRewrite.markdown, tagRewrite.rewrites);
      } else {
        keepUntil(walk, idx + 1);
      }
      continue;
    }
    const rewrite = site.kind === 'wiki' ? sites.wiki(site.match) : sites[site.kind](site.match);
    applyConstruct(walk, site.match.end, rewrite);
  }

  return finishLineWalk(walk);
}

interface AssetReferenceVisitor {
  readonly referenceUses?: ReferenceUses;
  readonly wiki: (link: WikiLinkMatch) => void;
  readonly tag: (tag: string) => void;
  readonly image: (link: MarkdownLinkMatch) => void;
  readonly link: (link: MarkdownLinkMatch) => void;
}

function visitAssetReferenceSitesInLine(line: string, visit: AssetReferenceVisitor): void {
  const tagEndAt = tagEndScanner(line);
  const markdownLinkAt = markdownLinkScanner(line, { referenceUses: visit.referenceUses });
  const opaqueSpanEndAt = opaqueSpanScanner(line);
  const span = line.length + 1;
  const reachedWithTags = new Uint8Array(line.length);
  let firstTagWindowReached: Int32Array | undefined;
  const otherTagWindowsReached = new Set<number>();
  const firstReach = (idx: number, tagsFrom: number): boolean => {
    if (tagsFrom <= idx) {
      if (reachedWithTags[idx] === 1) return false;
      reachedWithTags[idx] = 1;
      return true;
    }
    firstTagWindowReached ??= new Int32Array(line.length);
    const firstTagsFrom = firstTagWindowReached[idx];
    if (firstTagsFrom === tagsFrom) return false;
    if (firstTagsFrom === 0) {
      firstTagWindowReached[idx] = tagsFrom;
      return true;
    }
    const state = idx * span + tagsFrom;
    if (otherTagWindowsReached.has(state)) return false;
    otherTagWindowsReached.add(state);
    return true;
  };
  const pending: Array<readonly [number, number]> = [[leadingMarkdownPrefixLength(line), 0]];

  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    let [idx, tagsFrom] = next;
    while (idx < line.length) {
      if (!firstReach(idx, tagsFrom)) break;
      const site = assetSiteAt(
        line,
        idx,
        tagsFrom,
        tagEndAt,
        markdownLinkAt,
        opaqueSpanEndAt,
        visit.referenceUses,
      );
      if (site === null || site.kind === 'kept') {
        idx = site?.end ?? idx + 1;
      } else if (site.kind === 'tag') {
        visit.tag(line.slice(idx, site.end + 1));
        pending.push([site.end + 1, site.end + 1]);
        tagsFrom = site.end + 1;
        idx++;
      } else {
        if (site.kind === 'wiki') visit.wiki(site.match);
        else visit[site.kind](site.match);
        idx = site.match.end;
      }
    }
  }
}

export function rewriteJsxSrcRefSitesInLine(
  line: string,
  rewriteValue: (spec: JsxSrcRefTagSpec, value: string) => string | null,
): RenameRewriteResult {
  const walk = startLineWalk(line, 0);
  const jsxSrcRefTagAt = jsxSrcRefTagScanner(line);
  const opaqueSpanEndAt = opaqueSpanScanner(line);

  while (walk.idx < line.length) {
    const { idx } = walk;
    const opaqueEnd = opaqueSpanEndAt(idx);
    if (opaqueEnd !== null) {
      keepUntil(walk, opaqueEnd);
      continue;
    }

    if (line[idx] === '<') {
      const tag = jsxSrcRefTagAt(idx);
      if (tag) {
        let rewrites = 0;
        const attrRe = createJsxSrcAttrRe(tag.spec.attrName);
        const newAttrs = tag.attrs.replace(attrRe, (whole, prefix, quote, value) => {
          const nextValue = rewriteValue(tag.spec, value);
          if (nextValue === null) return whole;
          rewrites++;
          return `${prefix}${quote}${nextValue}${quote}`;
        });
        replaceUntil(walk, idx + tag.matchLength, `<${tag.spec.tagName}${newAttrs}/>`, rewrites);
        continue;
      }
    }

    keepUntil(walk, idx + 1);
  }

  return finishLineWalk(walk);
}

// WARN: keep in sync with pickCoverKey in packages/app/src/components/page-header-utils.ts
export const PAGE_COVER_KEYS: ReadonlySet<string> = new Set(['banner', 'cover']);
const FRONTMATTER_CLOSING_RE = /---[ \t]*(?:\r?\n)?$/;

export function readFrontmatterMap(region: string): YAMLMap | null {
  const document = parseDocument(region, { uniqueKeys: false });
  if (document.errors.length > 0 || !isMap(document.contents)) return null;
  return document.contents;
}

interface PageFrontmatter {
  readonly opening: string;
  readonly region: string;
  readonly closing: string;
  readonly body: string;
  readonly map: YAMLMap;
}

export function readPageFrontmatter(markdown: string): PageFrontmatter | null {
  const { frontmatter, body } = stripFrontmatter(markdown);
  const closing = FRONTMATTER_CLOSING_RE.exec(frontmatter);
  if (!closing) return null;
  const opening = frontmatter.slice(0, frontmatter.indexOf('\n') + 1);
  const region = frontmatter.slice(opening.length, closing.index);
  const map = readFrontmatterMap(region);
  if (map === null) return null;
  return { opening, region, closing: frontmatter.slice(closing.index), body, map };
}

interface PageCoverScalar {
  readonly item: number;
  readonly node: Scalar<string> & { range: NonNullable<Scalar['range']> };
}

export function pageCoverScalars(map: YAMLMap): PageCoverScalar[] {
  const covers: PageCoverScalar[] = [];
  for (const [item, pair] of map.items.entries()) {
    const { key, value: node } = pair;
    if (!isScalar(key) || typeof key.value !== 'string' || !PAGE_COVER_KEYS.has(key.value))
      continue;
    if (!isScalar(node) || typeof node.value !== 'string' || !node.range) continue;
    covers.push({ item, node: node as PageCoverScalar['node'] });
  }
  return covers;
}

export function coverBrainPath(reference: string): string | null {
  if (/^[^/]*:/.test(reference) || /[?#]/.test(reference) || reference.includes('/../'))
    return null;
  return posix.normalize(reference.startsWith('/') ? reference.slice(1) : reference);
}

export function coverValuePath(value: string): string | null {
  const reference = value.trim();
  const wiki = parseWikiLink(reference);
  return coverBrainPath(wiki === null ? reference : wiki.target);
}

type RenameReferenceForm =
  | 'wiki-target'
  | 'markdown-href'
  | 'tag-attribute'
  | 'jsx-src'
  | 'page-cover';

export interface RenameReference {
  readonly form: RenameReferenceForm;
  readonly value: string;
  readonly target: string;
}

function forEachLineOutsideFences(
  markdown: string,
  visit: (line: string, row: number) => void,
): void {
  for (const { line, row, fenced } of markdownLines(markdown)) {
    if (!fenced) visit(line, row);
  }
}

function frontmatterRowCount(frontmatter: string): number {
  if (frontmatter === '') return 0;
  const lines = splitLines(frontmatter);
  return lines.at(-1)?.line === '' ? lines.length - 1 : lines.length;
}

function namesDocumentFile(target: string): boolean {
  const extension = posix.extname(target.replace(/[?#].*$/s, '')).toLowerCase();
  return (SUPPORTED_DOC_EXTENSIONS as readonly string[]).includes(extension);
}

function visitTagReferenceAttrs(tag: string, visit: (value: string) => void): void {
  const fileEmbed = isFileEmbedTag(tag);
  const collect = (attr: TagAttr) => {
    visit(attr.value);
    return null;
  };
  replaceTagReferenceOrTargetAttrs(tag, (attr) =>
    attr.name.toLowerCase() !== 'target' || fileEmbed ? collect(attr) : null,
  );
}

export function extractRenameReferences(markdown: string): RenameReference[] {
  const out: RenameReference[] = [];
  const add = (form: RenameReferenceForm, value: string) =>
    out.push({ form, value, target: value });
  const page = readPageFrontmatter(markdown);
  for (const { node } of page === null ? [] : pageCoverScalars(page.map)) {
    const path = coverValuePath(node.value);
    if (path !== null) out.push({ form: 'page-cover', value: node.value, target: path });
  }

  const addTagAttr = (value: string) => add('tag-attribute', value);
  const addWiki = (link: WikiLinkMatch) => {
    add('wiki-target', link.target);
    return null;
  };
  const addHref = (link: MarkdownLinkMatch) => {
    add('markdown-href', link.href);
    return null;
  };
  const skip = () => null;
  const { frontmatter, body } = stripFrontmatter(markdown);
  const references = markdownReferences(markdown);
  const frontmatterRows = frontmatterRowCount(frontmatter);
  forEachLineOutsideFences(body, (line, row) => {
    if (references?.definitionLines.has(row + frontmatterRows)) return;
    const referenceUses = references?.uses.get(row + frontmatterRows);
    rewriteWikiLinkSitesInLine(line, addWiki);
    rewriteMarkdownLinkSitesInLine(line, { referenceUses, image: skip, link: addHref });
    rewriteJsxSrcRefSitesInLine(line, (spec, value) => {
      if (!isExternalJsxSrcValue(spec, value)) add('jsx-src', value);
      return null;
    });
    rewriteSourceMoveFileSitesInLine(line, {
      referenceUses,
      tag: (tag) => {
        visitTagReferenceAttrs(tag, addTagAttr);
        return { markdown: tag, rewrites: 0 };
      },
      image: addHref,
      link: addHref,
    });
  });

  forEachLineOutsideFences(markdown, (line, row) => {
    if (references?.definitionLines.has(row)) return;
    const referenceUses = references?.uses.get(row);
    const assetFileOnly = (form: RenameReferenceForm, value: string) => {
      if (row >= frontmatterRows || !namesDocumentFile(value)) add(form, value);
    };
    visitAssetReferenceSitesInLine(line, {
      referenceUses,
      wiki: (link) => assetFileOnly('wiki-target', link.target),
      tag: (tag) => visitTagReferenceAttrs(tag, addTagAttr),
      image: (link) => assetFileOnly('markdown-href', link.href),
      link: (link) => assetFileOnly('markdown-href', link.href),
    });
  });
  return out;
}
