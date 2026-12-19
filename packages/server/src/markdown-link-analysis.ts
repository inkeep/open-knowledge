import {
  asTargetNamespace,
  type BrokenLinkReason,
  classifyMarkdownHref,
  classifyWikiLinkTarget,
  getWikiLinkText,
  isExcalidrawDocFile,
  isExternalHref,
  isTextDocumentName,
  type JsxSrcRefTagSpec,
  resolveAssetBrainPath,
  resolveInternalHrefPath,
  resolveSkillBundleWikiTarget,
  resolveWikiLinkTarget,
  resolveWikiLinkTargetPath,
  stripFrontmatter,
  type WikiLinkLookupIndex,
} from '@inkeep/openknowledge-core';
import { inlineCodeEndScanner } from '@inkeep/openknowledge-core/markdown/non-rendering-contexts';
import type { JSONContent } from '@tiptap/core';
import { buildBrainWikiLinkLookup } from './brain-wiki-link-lookup.ts';
import { linkNamesDocumentFile } from './doc-extensions.ts';
import {
  createJsxSrcAttrRe,
  jsxSrcRefTagScanner,
  resolveJsxSrcRefTarget,
} from './jsx-src-ref-tags.ts';
import {
  markdownLinkScanner,
  matchMarkdownLinks,
  type ReferenceUses,
  readWikiLinkAt,
} from './link-syntax.ts';
import { extractLocalTargetOccurrences, markdownReferences } from './local-target-occurrences.ts';
import { structureMdManager } from './md-manager.ts';

interface InlineWikiLinkOccurrence {
  target: string;
  anchor: string | null;
  start: number;
  end: number;
  markup?: string;
  rawWikiTarget?: boolean;
}

export interface GraphFileOracle {
  hasFile(contentRootRelativePath: string): boolean;
}

export type MarkdownLinkClass =
  | {
      readonly kind: 'doc';
      readonly target: string;
      readonly anchor: string | null;
      readonly filePath: string | null;
    }
  | { readonly kind: 'file'; readonly filePath: string }
  | { readonly kind: 'text-document'; readonly target: string };

function textDocumentPathOf(href: string, sourceDocumentPath: string): string | null {
  const path = resolveAssetBrainPath(href, sourceDocumentPath, { literal: false });
  return path !== null && isTextDocumentName(path) ? path : null;
}

export function mayNameLocalTarget(href: string): boolean {
  const trimmed = href.trim();
  if (trimmed === '' || trimmed.startsWith('#')) return false;
  return classifyMarkdownHref(trimmed, '')?.kind !== 'external';
}

export function classifyMarkdownLink(
  href: string,
  sourceDocumentPath: string,
  oracle: GraphFileOracle | undefined,
): MarkdownLinkClass | null {
  const classified = classifyMarkdownHref(href, sourceDocumentPath);
  if (classified?.kind === 'asset') {
    const target = textDocumentPathOf(href, sourceDocumentPath);
    return target === null ? null : { kind: 'text-document', target };
  }
  if (classified?.kind !== 'doc') return null;
  const filePath = linkNamesDocumentFile(href, sourceDocumentPath)
    ? null
    : resolveAssetBrainPath(href, sourceDocumentPath, { literal: false });
  if (filePath !== null && oracle?.hasFile(filePath) === true) return { kind: 'file', filePath };
  return { kind: 'doc', target: classified.documentPath, anchor: classified.anchor, filePath };
}

interface FenceState {
  char: '`' | '~';
  length: number;
}

export interface ExtractedWikiLink {
  target: string;
  anchor: string | null;
  snippet: string | null;
  sourceForm?: 'wiki' | 'markdown' | 'jsx';
  line?: number;
  column?: number;
  rawWikiTarget?: boolean;
  textDocumentTarget?: boolean;
}

export interface ExtractedExternalLink {
  url: string;
  label: string | null;
  snippet: string | null;
}

function normalizeSnippet(snippet: string): string {
  return snippet.replace(/\s+/g, ' ').trim();
}

const SNIPPET_BOUNDARY = /[.?!\n]/g;

function firstIndexAtOrAfter(sorted: readonly number[], value: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((sorted[middle] ?? Number.POSITIVE_INFINITY) < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

export type LinkSnippets = 'context' | 'none';

function noSnippet(): null {
  return null;
}

function snippetsIn(text: string): (start: number, end: number) => string | null {
  if (!normalizeSnippet(text)) return noSnippet;
  const boundaries = Array.from(text.matchAll(SNIPPET_BOUNDARY), (match) => match.index);
  const windows = new Map<string, string | null>();
  return (start, end) => {
    const left = boundaries[firstIndexAtOrAfter(boundaries, Math.max(start - 1, 0) + 1) - 1] ?? -1;
    const right = boundaries[firstIndexAtOrAfter(boundaries, end)] ?? -1;
    const rawStart = left >= 0 ? left + 1 : Math.max(0, start - 60);
    const rawEnd = right >= 0 ? right + 1 : Math.min(text.length, end + 60);
    const key = `${rawStart}:${rawEnd}`;
    const known = windows.get(key);
    if (known !== undefined) return known;
    const normalized = normalizeSnippet(text.slice(rawStart, rawEnd));
    const snippet = normalized
      ? `${rawStart > 0 ? '…' : ''}${normalized}${rawEnd < text.length ? '…' : ''}`
      : null;
    windows.set(key, snippet);
    return snippet;
  };
}

function snippetWindows(
  text: string,
  snippets: LinkSnippets,
): (start: number, end: number) => string | null {
  return snippets === 'none' ? noSnippet : snippetsIn(text);
}

function matchFence(line: string): FenceState | null {
  const match = /^\s{0,3}([`~]{3,})/.exec(line);
  if (!match) return null;
  const fence = match[1];
  const char = fence[0];
  if (char !== '`' && char !== '~') return null;
  return { char, length: fence.length };
}

function isFenceClose(line: string, fence: FenceState): boolean {
  return new RegExp(`^\\s{0,3}\\${fence.char}{${fence.length},}\\s*$`).test(line);
}

function leadingMarkdownPrefixLength(line: string): number {
  const match = /^\s{0,3}(?:#{1,6}\s+|>\s+|(?:[-+*]|\d+[.)])\s+)/.exec(line);
  return match ? match[0].length : 0;
}

function inlineCodeReader(line: string) {
  const inlineCodeEndAt = inlineCodeEndScanner(line);
  return (start: number) => {
    let openEnd = start + 1;
    while (line[openEnd] === '`') openEnd++;
    const nextIndex = inlineCodeEndAt(start) ?? openEnd;
    if (nextIndex === openEnd) return { text: line.slice(start, openEnd), nextIndex };
    return { text: line.slice(openEnd, nextIndex - (openEnd - start)), nextIndex };
  };
}

function plainRunEnd(line: string, from: number): number {
  let end = from;
  while (end < line.length) {
    const char = line[end];
    if (char === '\\' || char === '`' || char === '[') return end;
    end++;
  }
  return end;
}

function readWikiLink(
  line: string,
  start: number,
): { target: string; alias: string | null; anchor: string | null; nextIndex: number } | null {
  const match = readWikiLinkAt(line, start);
  if (!match) return null;
  return {
    target: match.target,
    alias: match.alias,
    anchor: match.anchor,
    nextIndex: match.end,
  };
}

function extractWikiLinksFromLine(
  line: string,
  sourceDocumentPath: string,
): {
  text: string;
  occurrences: InlineWikiLinkOccurrence[];
} {
  let flatText = '';
  const occurrences: InlineWikiLinkOccurrence[] = [];
  let idx = leadingMarkdownPrefixLength(line);

  const inlineCodeAt = inlineCodeReader(line);
  while (idx < line.length) {
    if (line[idx] === '\\' && idx + 1 < line.length) {
      flatText += line[idx + 1];
      idx += 2;
      continue;
    }

    if (line[idx] === '`') {
      const inlineCode = inlineCodeAt(idx);
      flatText += inlineCode.text;
      idx = inlineCode.nextIndex;
      continue;
    }

    if (line[idx] === '[' && line[idx + 1] === '[') {
      const wikiLink = readWikiLink(line, idx);
      if (wikiLink) {
        const label = getWikiLinkText(wikiLink);
        const start = flatText.length;
        flatText += label;
        const classified = classifyWikiLinkTarget(wikiLink.target, wikiLink.anchor);
        if (classified?.kind === 'doc') {
          const target =
            resolveSkillBundleWikiTarget(wikiLink.target, sourceDocumentPath) ??
            classified.documentPath;
          occurrences.push({
            target,
            anchor: classified.anchor,
            start,
            end: start + label.length,
            markup: line.slice(idx, wikiLink.nextIndex),
          });
        } else if (classified?.kind === 'asset') {
          occurrences.push({
            target: classified.url,
            anchor: wikiLink.anchor?.trim() || null,
            start,
            end: start + label.length,
            markup: line.slice(idx, wikiLink.nextIndex),
            rawWikiTarget: true,
          });
        }
        idx = wikiLink.nextIndex;
        continue;
      }
    }

    const plainEnd = plainRunEnd(line, idx + 1);
    flatText += line.slice(idx, plainEnd);
    idx = plainEnd;
  }

  return { text: flatText, occurrences };
}

function extractExternalWikiLinksFromLine(line: string): {
  text: string;
  occurrences: Array<{ url: string; label: string | null; start: number; end: number }>;
} {
  let flatText = '';
  const occurrences: Array<{ url: string; label: string | null; start: number; end: number }> = [];
  let idx = leadingMarkdownPrefixLength(line);

  const inlineCodeAt = inlineCodeReader(line);
  while (idx < line.length) {
    if (line[idx] === '\\' && idx + 1 < line.length) {
      flatText += line[idx + 1];
      idx += 2;
      continue;
    }

    if (line[idx] === '`') {
      const inlineCode = inlineCodeAt(idx);
      flatText += inlineCode.text;
      idx = inlineCode.nextIndex;
      continue;
    }

    if (line[idx] === '[' && line[idx + 1] === '[') {
      const wikiLink = readWikiLink(line, idx);
      if (wikiLink) {
        const label = getWikiLinkText(wikiLink);
        const start = flatText.length;
        flatText += label;
        const classified = classifyWikiLinkTarget(wikiLink.target, wikiLink.anchor);
        if (classified?.kind === 'external') {
          occurrences.push({
            url: classified.url,
            label,
            start,
            end: start + label.length,
          });
        }
        idx = wikiLink.nextIndex;
        continue;
      }
    }

    const plainEnd = plainRunEnd(line, idx + 1);
    flatText += line.slice(idx, plainEnd);
    idx = plainEnd;
  }

  return { text: flatText, occurrences };
}

export function resolveMarkdownHref(href: string, sourceDocumentPath: string): string | null {
  return resolveInternalHrefPath(href, sourceDocumentPath)?.documentPath ?? null;
}

function extractMarkdownHrefsFromLine(
  line: string,
  referenceUses: ReferenceUses | undefined,
): {
  text: string;
  occurrences: Array<{ href: string; start: number; end: number }>;
} {
  let flatText = '';
  const occurrences: Array<{ href: string; start: number; end: number }> = [];
  let idx = leadingMarkdownPrefixLength(line);
  const markdownLinkAt = markdownLinkScanner(line, { referenceUses });

  const inlineCodeAt = inlineCodeReader(line);
  while (idx < line.length) {
    if (line[idx] === '\\' && idx + 1 < line.length) {
      flatText += line[idx + 1];
      idx += 2;
      continue;
    }

    if (line[idx] === '`') {
      const inlineCode = inlineCodeAt(idx);
      flatText += inlineCode.text;
      idx = inlineCode.nextIndex;
      continue;
    }

    if (line[idx] === '[' && line[idx + 1] === '[') {
      const wikiLink = readWikiLink(line, idx);
      if (wikiLink) {
        flatText += getWikiLinkText(wikiLink);
        idx = wikiLink.nextIndex;
        continue;
      }
    }

    const reference = referenceUses?.get(idx);
    if (reference) {
      flatText += line.slice(idx, reference.end);
      idx = reference.end;
      continue;
    }

    if (line[idx] === '[' && line[idx - 1] !== '!') {
      const mdLink = markdownLinkAt(idx);
      if (mdLink) {
        const start = flatText.length;
        flatText += mdLink.label;
        occurrences.push({ href: mdLink.href, start, end: start + mdLink.label.length });
        idx = mdLink.end;
        continue;
      }
    }

    const plainEnd = plainRunEnd(line, idx + 1);
    flatText += line.slice(idx, plainEnd);
    idx = plainEnd;
  }

  return { text: flatText, occurrences };
}

function extractExternalMarkdownLinksFromLine(
  line: string,
  sourceDocumentPath: string,
  referenceUses: ReferenceUses | undefined,
): {
  text: string;
  occurrences: Array<{ url: string; label: string | null; start: number; end: number }>;
} {
  let flatText = '';
  const occurrences: Array<{ url: string; label: string | null; start: number; end: number }> = [];
  let idx = leadingMarkdownPrefixLength(line);
  const markdownLinkAt = markdownLinkScanner(line, { referenceUses });

  const inlineCodeAt = inlineCodeReader(line);
  while (idx < line.length) {
    if (line[idx] === '\\' && idx + 1 < line.length) {
      flatText += line[idx + 1];
      idx += 2;
      continue;
    }

    if (line[idx] === '`') {
      const inlineCode = inlineCodeAt(idx);
      flatText += inlineCode.text;
      idx = inlineCode.nextIndex;
      continue;
    }

    if (line[idx] === '[' && line[idx + 1] === '[') {
      const wikiLink = readWikiLink(line, idx);
      if (wikiLink) {
        flatText += getWikiLinkText(wikiLink);
        idx = wikiLink.nextIndex;
        continue;
      }
    }

    const reference = referenceUses?.get(idx);
    if (reference) {
      flatText += line.slice(idx, reference.end);
      idx = reference.end;
      continue;
    }

    if (line[idx] === '[' && line[idx - 1] !== '!') {
      const mdLink = markdownLinkAt(idx);
      if (mdLink) {
        const classified = classifyMarkdownHref(mdLink.href, sourceDocumentPath);
        flatText += mdLink.label;
        if (classified?.kind === 'external') {
          const start = flatText.length - mdLink.label.length;
          occurrences.push({
            url: classified.url,
            label: mdLink.label || null,
            start,
            end: start + mdLink.label.length,
          });
        }
        idx = mdLink.end;
        continue;
      }
    }

    const plainEnd = plainRunEnd(line, idx + 1);
    flatText += line.slice(idx, plainEnd);
    idx = plainEnd;
  }

  return { text: flatText, occurrences };
}

export interface JsxSrcOccurrence {
  readonly spec: JsxSrcRefTagSpec;
  readonly value: string;
  readonly snippet: string;
  readonly line: number;
  readonly column: number;
}

export function extractJsxSrcOccurrencesFromMarkdown(
  markdown: string,
  lineOffset = 0,
): JsxSrcOccurrence[] {
  const source = markdown.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const lines = source.split('\n');
  const occurrences: JsxSrcOccurrence[] = [];
  let fence: FenceState | null = null;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex] ?? '';
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
      continue;
    }
    const nextFence = matchFence(line);
    if (nextFence) {
      fence = nextFence;
      continue;
    }
    let idx = 0;
    const jsxSrcRefTagAt = jsxSrcRefTagScanner(line);
    const inlineCodeAt = inlineCodeReader(line);
    while (idx < line.length) {
      if (line[idx] === '\\' && idx + 1 < line.length) {
        idx += 2;
        continue;
      }
      if (line[idx] === '`') {
        idx = inlineCodeAt(idx).nextIndex;
        continue;
      }
      if (line[idx] === '<') {
        const tag = jsxSrcRefTagAt(idx);
        if (tag) {
          for (const attrMatch of tag.attrs.matchAll(createJsxSrcAttrRe(tag.spec.attrName))) {
            const value = attrMatch[3] ?? '';
            if (isExternalHref(value)) continue;
            occurrences.push({
              spec: tag.spec,
              value,
              snippet: line.slice(idx, idx + tag.matchLength),
              line: lineOffset + lineIndex,
              column: idx,
            });
          }
          idx += tag.matchLength;
          continue;
        }
      }
      idx++;
    }
  }
  return occurrences;
}

export function extractJsxSrcRefsFromMarkdown(
  markdown: string,
  sourceDocumentPath: string,
  lineOffset = 0,
): ExtractedWikiLink[] {
  return extractJsxSrcOccurrencesFromMarkdown(markdown, lineOffset).flatMap((occurrence) => {
    const target = resolveJsxSrcRefTarget(occurrence.spec, occurrence.value, sourceDocumentPath);
    if (target === null) return [];
    return [
      {
        target,
        anchor: null,
        snippet: occurrence.snippet,
        line: occurrence.line,
        column: occurrence.column,
      },
    ];
  });
}

export function frontmatterLineCount(frontmatter: string): number {
  if (!frontmatter) return 0;
  const normalized = frontmatter.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  let count = 0;
  for (let i = 0; i < normalized.length; i++) {
    if (normalized[i] === '\n') count++;
  }
  return count;
}

export interface MarkdownHrefOccurrence {
  readonly href: string;
  readonly snippet: string | null;
  readonly line: number;
  readonly column: number;
}

function prepareMarkdownLinkSource(markdown: string) {
  const source = markdown.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  return { source, references: markdownReferences(source), lines: source.split('\n') };
}

export function extractMarkdownLinkOccurrences(
  markdown: string,
  sourceDocumentPath: string,
  lineOffset: number,
  snippets: LinkSnippets,
) {
  const source = prepareMarkdownLinkSource(markdown);
  return {
    hrefs: extractMarkdownHrefOccurrences(source, lineOffset, snippets),
    externals: extractExternalMarkdownLinks(source, sourceDocumentPath, snippets),
  };
}

export function extractMarkdownHrefOccurrencesFromMarkdown(
  markdown: string,
  lineOffset = 0,
  snippets: LinkSnippets = 'context',
): MarkdownHrefOccurrence[] {
  return extractMarkdownHrefOccurrences(prepareMarkdownLinkSource(markdown), lineOffset, snippets);
}

function extractMarkdownHrefOccurrences(
  { source, lines, references }: ReturnType<typeof prepareMarkdownLinkSource>,
  lineOffset: number,
  snippets: LinkSnippets,
): MarkdownHrefOccurrence[] {
  const occurrences: MarkdownHrefOccurrence[] = [];
  let fence: FenceState | null = null;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    if (references?.definitionLines.has(lineIndex)) continue;
    const line = lines[lineIndex] ?? '';

    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
    } else {
      const nextFence = matchFence(line);
      if (nextFence) {
        fence = nextFence;
      } else {
        const extracted = extractMarkdownHrefsFromLine(line, references?.uses.get(lineIndex));
        const snippetAround = snippetWindows(extracted.text, snippets);
        for (const { href, start, end } of extracted.occurrences) {
          occurrences.push({
            href,
            snippet: snippetAround(start, end),
            line: lineOffset + lineIndex,
            column: start,
          });
        }
      }
    }
  }

  if (references) {
    const refs = extractReferenceHrefOccurrences(source, lineOffset, snippets, references);
    for (const ref of refs) occurrences.push(ref);
  }

  return occurrences;
}

export function extractMarkdownLinksFromMarkdown(
  markdown: string,
  sourceDocumentPath: string,
  lineOffset = 0,
  fileOracle?: GraphFileOracle,
): ExtractedWikiLink[] {
  return extractMarkdownHrefOccurrencesFromMarkdown(markdown, lineOffset).flatMap((occurrence) => {
    const classified = classifyMarkdownLink(occurrence.href, sourceDocumentPath, fileOracle);
    if (classified?.kind !== 'doc') return [];
    return [
      {
        target: classified.target,
        anchor: classified.anchor,
        snippet: occurrence.snippet,
        line: occurrence.line,
        column: occurrence.column,
      },
    ];
  });
}

function extractReferenceHrefOccurrences(
  source: string,
  lineOffset: number,
  snippets: LinkSnippets,
  references: NonNullable<ReturnType<typeof markdownReferences>>,
): MarkdownHrefOccurrence[] {
  const occurrences: MarkdownHrefOccurrence[] = [];
  for (const occurrence of extractLocalTargetOccurrences(source, references)) {
    if (occurrence.sourceForm !== 'markdown-reference' || occurrence.role !== 'link') continue;
    occurrences.push({
      href: occurrence.href,
      snippet:
        snippets === 'none'
          ? null
          : source.slice(occurrence.range.start, occurrence.range.end) || null,
      line: lineOffset + occurrence.line,
      column: occurrence.column,
    });
  }
  return occurrences;
}

function* wikiLinkLines(
  markdown: string,
  sourceDocumentPath: string,
): Generator<{
  readonly lineIndex: number;
  readonly extracted: ReturnType<typeof extractWikiLinksFromLine>;
}> {
  const source = markdown.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const lines = source.split('\n');
  let fence: FenceState | null = null;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex] ?? '';

    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
    } else {
      const nextFence = matchFence(line);
      if (nextFence) {
        fence = nextFence;
      } else {
        yield { lineIndex, extracted: extractWikiLinksFromLine(line, sourceDocumentPath) };
      }
    }
  }
}

export function extractWikiLinksFromMarkdown(
  markdown: string,
  sourceDocumentPath = '',
  lineOffset = 0,
  snippets: LinkSnippets = 'context',
): ExtractedWikiLink[] {
  const links: ExtractedWikiLink[] = [];
  for (const { lineIndex, extracted } of wikiLinkLines(markdown, sourceDocumentPath)) {
    const snippetAround = snippetWindows(extracted.text, snippets);
    for (const { target, anchor, start, end, rawWikiTarget } of extracted.occurrences) {
      links.push({
        rawWikiTarget,
        target,
        anchor,
        snippet: snippetAround(start, end),
        line: lineOffset + lineIndex,
        column: start,
      });
    }
  }
  return links;
}

export function extractWikiLinkMarkup(
  markdown: string,
): { readonly target: string; readonly markup: string }[] {
  const links: { readonly target: string; readonly markup: string }[] = [];
  for (const { extracted } of wikiLinkLines(markdown, '')) {
    for (const { target, markup } of extracted.occurrences) {
      if (markup !== undefined) links.push({ target, markup });
    }
  }
  return links;
}

export function extractExternalWikiLinksFromMarkdown(
  markdown: string,
  snippets: LinkSnippets = 'context',
): ExtractedExternalLink[] {
  const source = markdown.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const lines = source.split('\n');
  const links: ExtractedExternalLink[] = [];
  let fence: FenceState | null = null;

  for (const line of lines) {
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
    } else {
      const nextFence = matchFence(line);
      if (nextFence) {
        fence = nextFence;
      } else {
        const extracted = extractExternalWikiLinksFromLine(line);
        const snippetAround = snippetWindows(extracted.text, snippets);
        for (const { url, label, start, end } of extracted.occurrences) {
          links.push({
            url,
            label,
            snippet: snippetAround(start, end),
          });
        }
      }
    }
  }

  return links;
}

const WEB_HREF = /^https?:\/\//i;
const WEB_CANDIDATE = /https?:\/\/|www\./i;
const UNCERTAIN_FENCE_CONTEXT = /<|\{|\$\$|`{3}|~{3}|^[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$))/;

function hasWebTextOrUncertainMarkup(text: string): boolean {
  let ticks = 0;
  for (const [part] of text.matchAll(/`+|[^`]+/g)) {
    if (part[0] === '`') {
      if (ticks === 0) ticks = part.length;
      else if (ticks === part.length) ticks = 0;
    } else if (ticks === 0 && (WEB_CANDIDATE.test(part) || /[\\<[\]{}]|\$\$/.test(part))) {
      return true;
    }
  }
  return ticks !== 0;
}

function mayRenderInlineWebLink(line: string, uses: ReferenceUses | undefined): boolean {
  if (uses?.size || line.includes('|')) return true;
  if (!hasWebTextOrUncertainMarkup(line)) return false;
  if (!line.includes('](')) return true;
  let from = 0;
  for (const { start, end, hrefRaw, label, titleSuffix } of matchMarkdownLinks(line)) {
    if (!WEB_CANDIDATE.test(hrefRaw)) continue;
    if (
      line[start - 1] === ']' ||
      line[end] === '[' ||
      titleSuffix !== '' ||
      /[\\`<>[\]{}\p{Cc}]/u.test(hrefRaw) ||
      /[\\<[\]]/.test(label) ||
      WEB_CANDIDATE.test(label) ||
      hasWebTextOrUncertainMarkup(label) ||
      hasWebTextOrUncertainMarkup(line.slice(from, start))
    )
      return true;
    from = end;
  }
  return hasWebTextOrUncertainMarkup(line.slice(from));
}

function mayRenderWebLink(
  lines: readonly string[],
  references: ReturnType<typeof markdownReferences>,
): boolean {
  let fence: string | undefined;
  let canOpenFence = !references?.definitionLines.size;
  let openTickInPara = false;
  for (const [row, line] of lines.entries()) {
    if (fence) {
      const close = /^[ \t]*(`+|~+)[ \t]*$/.exec(line)?.[1];
      if (close?.startsWith(fence)) {
        if (/^(?: {4}| {0,3}\t)/.test(line)) canOpenFence = false;
        fence = undefined;
      }
      continue;
    }
    if (canOpenFence) {
      const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (open && (open[1][0] === '~' || !line.includes('`', open[0].length))) {
        fence = open[1];
        continue;
      }
      if (UNCERTAIN_FENCE_CONTEXT.test(line)) canOpenFence = false;
    }
    if (/^[ \t]*$/.test(line)) openTickInPara = false;
    else if (WEB_CANDIDATE.test(line)) {
      if (openTickInPara || mayRenderInlineWebLink(line, references?.uses.get(row))) return true;
    } else if (line.includes('`') && (line.includes('|') || hasWebTextOrUncertainMarkup(line))) {
      openTickInPara = true;
    }
  }
  return false;
}

function hasWebReference(references: ReturnType<typeof markdownReferences>): boolean {
  if (!references) return false;
  for (const href of references.linkHrefs) {
    if (WEB_HREF.test(href)) return true;
  }
  return false;
}

function webLinkParseInput(
  source: string,
  lines: readonly string[],
  references: ReturnType<typeof markdownReferences>,
): string | null {
  const candidate = source.search(WEB_CANDIDATE);
  const webReference = hasWebReference(references);
  if (candidate === -1) return webReference ? source : null;
  if (!webReference && !mayRenderWebLink(lines, references)) return null;

  const prefix = source.slice(0, candidate);
  if (/[^A-Za-z0-9 #.,!?\n]/.test(prefix) || /^(?:import|export)\b/m.test(prefix)) return source;
  const separator = prefix.lastIndexOf('\n\n');
  const blockStart = separator < 0 ? 0 : separator + 2;
  const beforeLink = prefix.slice(blockStart);
  if (/^[A-Za-z][A-Za-z0-9 .,!?]* $/.test(beforeLink)) {
    const lastWord = beforeLink.trimEnd().lastIndexOf(' ') + 1;
    const word = beforeLink.slice(lastWord);
    if (/^[A-Za-z]+ $/.test(word) && !/^(?:import|export) /.test(word)) {
      return source.slice(blockStart + lastWord);
    }
  }
  return beforeLink === '' || /^[A-Za-z]/.test(beforeLink) ? source.slice(blockStart) : source;
}

function renderedText(node: JSONContent): string | undefined {
  return node.type === 'hardBreak' ? '\n' : node.text;
}

function collectRenderedWebLinks(
  node: JSONContent,
  links: Map<string, ExtractedExternalLink>,
  snippets: LinkSnippets,
): void {
  const children = node.content;
  if (!children) return;
  let label = '';
  let destination: string | undefined;
  let boundary: object | undefined;
  let start = 0;
  const text =
    snippets === 'context' ? children.map((child) => renderedText(child) ?? '').join('') : '';
  const snippetAt = snippetWindows(text, snippets);
  let offset = 0;
  function finish() {
    if (destination) {
      links.set(destination, {
        url: destination,
        label: label === '' || label === destination ? null : label,
        snippet: snippetAt(start, offset),
      });
    }
    label = '';
  }
  for (const child of children) {
    const link = child.marks?.find((mark) => mark.type === 'link');
    const href = link?.attrs?.href;
    const url =
      link?.attrs?.linkStyle !== 'inline' && typeof href === 'string' && WEB_HREF.test(href)
        ? href
        : undefined;
    const occurrence = url === undefined ? undefined : link?.attrs;
    if (occurrence !== boundary) {
      finish();
      destination = url;
      boundary = occurrence;
      start = offset;
    }
    const childText = renderedText(child);
    if (childText) {
      if (url) label += childText;
      offset += childText.length;
    } else {
      const alt = child.attrs?.alt;
      if (url && typeof alt === 'string') label += alt;
      collectRenderedWebLinks(child, links, snippets);
    }
  }
  finish();
}

function extractExternalMarkdownLinks(
  { source, lines, references }: ReturnType<typeof prepareMarkdownLinkSource>,
  sourceDocumentPath: string,
  snippets: LinkSnippets,
): ExtractedExternalLink[] {
  const links: ExtractedExternalLink[] = [];
  let fence: FenceState | null = null;

  for (const [row, line] of lines.entries()) {
    if (references?.definitionLines.has(row)) continue;
    const referenceUses = references?.uses.get(row);
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
    } else {
      const nextFence = matchFence(line);
      if (nextFence) {
        fence = nextFence;
      } else {
        const extracted = extractExternalMarkdownLinksFromLine(
          line,
          sourceDocumentPath,
          referenceUses,
        );
        const snippetAround = snippetWindows(extracted.text, snippets);
        for (const { url, label, start, end } of extracted.occurrences) {
          links.push({
            url,
            label,
            snippet: snippetAround(start, end),
          });
        }
      }
    }
  }

  const input = webLinkParseInput(source, lines, references);
  if (input !== null) {
    const rendered = new Map<string, ExtractedExternalLink>();
    collectRenderedWebLinks(
      structureMdManager.parseWithFallback(snippets === 'context' ? source : input),
      rendered,
      snippets,
    );
    const explicitUrls = new Set(links.map((link) => link.url));
    for (const link of rendered.values()) {
      if (!explicitUrls.has(link.url)) links.push(link);
    }
  }
  return links;
}

export interface BrokenOutboundLink {
  href: string;
  resolvedTo: string | null;
  reason: BrokenLinkReason;
  sourceForm?: 'jsx';
}

export function computeBrokenOutboundLinks(
  markdown: string,
  sourceDocumentPath: string,
  admittedDocs: Iterable<string>,
  fileExists?: (contentRootRelativePath: string) => boolean,
  folderExists?: (folderPath: string) => boolean,
  fileExcluded?: (contentRootRelativePath: string) => boolean,
): BrokenOutboundLink[] {
  const documents = asTargetNamespace('document', admittedDocs);
  const missingFileReason = (filePath: string): BrokenLinkReason =>
    fileExcluded?.(filePath) === true ? 'excluded' : 'no_such_asset';

  let body: string;
  try {
    ({ body } = stripFrontmatter(markdown));
  } catch {
    body = markdown;
  }

  const source = body.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  const references = markdownReferences(source);
  const lines = source.split('\n');
  const broken: BrokenOutboundLink[] = [];
  const seen = new Set<string>();
  let fence: FenceState | null = null;

  const record = (
    href: string,
    resolvedTo: string | null,
    reason: BrokenLinkReason,
    sourceForm?: 'jsx',
  ): void => {
    const key = `${sourceForm ?? 'md'}\0${href}`;
    if (seen.has(key)) return;
    seen.add(key);
    broken.push({
      href,
      resolvedTo,
      reason,
      ...(sourceForm ? { sourceForm } : {}),
    });
  };

  const recordMarkdownLink = (rawHref: string): void => {
    const trimmed = rawHref.trim();
    if (trimmed.startsWith('#')) return;
    const classified = classifyMarkdownHref(trimmed, sourceDocumentPath);
    if (!classified) {
      record(trimmed, null, 'unresolvable');
      return;
    }
    if (classified.kind === 'doc') {
      if (documents.resolve(classified.documentPath) !== undefined) return;
      const filePath = resolveAssetBrainPath(trimmed, sourceDocumentPath, { literal: false });
      if (
        filePath !== null &&
        !linkNamesDocumentFile(trimmed, sourceDocumentPath) &&
        fileExists?.(filePath) === true
      ) {
        return;
      }
      if (filePath !== null && fileExcluded?.(filePath) === true) {
        record(trimmed, filePath, 'excluded');
        return;
      }
      if (folderExists?.(classified.documentPath) !== true) {
        record(trimmed, classified.documentPath, 'no_such_document');
      }
      return;
    }
    if (classified.kind === 'asset') {
      if (!fileExists) return;
      const filePath = resolveAssetBrainPath(classified.url, sourceDocumentPath, {
        literal: classified.literal,
      });
      if (filePath === null) {
        record(trimmed, null, 'unresolvable');
        return;
      }
      if (!fileExists(filePath)) {
        record(trimmed, filePath, missingFileReason(filePath));
      }
      return;
    }
  };

  const recordJsxSrcRef = (spec: JsxSrcRefTagSpec, value: string): void => {
    if (value === '') return;
    if (isExternalHref(value)) {
      record(value, null, 'unresolvable', 'jsx');
      return;
    }
    const resolved = resolveJsxSrcRefTarget(spec, value, sourceDocumentPath);
    if (resolved === null) {
      record(value, null, 'unresolvable', 'jsx');
      return;
    }
    if (isExcalidrawDocFile(resolved)) {
      if (!fileExists) return;
      if (!fileExists(resolved)) record(value, resolved, missingFileReason(resolved), 'jsx');
      return;
    }
    if (documents.resolve(resolved) === undefined && folderExists?.(resolved) !== true) {
      record(value, resolved, 'no_such_document', 'jsx');
    }
  };

  let wikiLookup: WikiLinkLookupIndex | undefined;

  const recordWikiLink = (target: string, anchor: string | null): void => {
    wikiLookup ??= buildBrainWikiLinkLookup(documents);
    const resolved = resolveWikiLinkTarget(target, anchor, wikiLookup);
    if (resolved?.kind !== 'doc') return;
    if (
      resolveWikiLinkTargetPath(resolved.documentPath, wikiLookup) === undefined &&
      folderExists?.(resolved.documentPath) !== true
    ) {
      record(
        `[[${target}${anchor ? `#${anchor}` : ''}]]`,
        resolved.documentPath,
        'no_such_document',
      );
    }
  };

  for (const [row, line] of lines.entries()) {
    if (references?.definitionLines.has(row)) continue;
    const referenceUses = references?.uses.get(row);
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
      continue;
    }
    const nextFence = matchFence(line);
    if (nextFence) {
      fence = nextFence;
      continue;
    }

    let idx = leadingMarkdownPrefixLength(line);
    const markdownLinkAt = markdownLinkScanner(line, { referenceUses });
    const jsxSrcRefTagAt = jsxSrcRefTagScanner(line);
    const inlineCodeAt = inlineCodeReader(line);
    while (idx < line.length) {
      if (line[idx] === '\\' && idx + 1 < line.length) {
        idx += 2;
        continue;
      }
      if (line[idx] === '`') {
        idx = inlineCodeAt(idx).nextIndex;
        continue;
      }
      if (line[idx] === '<') {
        const tag = jsxSrcRefTagAt(idx);
        if (tag) {
          for (const attrMatch of tag.attrs.matchAll(createJsxSrcAttrRe(tag.spec.attrName))) {
            recordJsxSrcRef(tag.spec, attrMatch[3] ?? '');
          }
          idx += tag.matchLength;
          continue;
        }
      }
      if (line[idx] === '[' && line[idx + 1] === '[') {
        const wikiLink = readWikiLink(line, idx);
        if (wikiLink) {
          recordWikiLink(wikiLink.target, wikiLink.anchor);
          idx = wikiLink.nextIndex;
          continue;
        }
      }
      const reference = referenceUses?.get(idx);
      if (reference) {
        idx = reference.end;
        continue;
      }

      if (line[idx] === '[' && line[idx - 1] !== '!') {
        const mdLink = markdownLinkAt(idx);
        if (mdLink) {
          recordMarkdownLink(mdLink.href);
          idx = mdLink.end;
          continue;
        }
      }
      idx++;
    }
  }

  return broken;
}
