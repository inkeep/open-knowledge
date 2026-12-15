import { unescapeLinkDestination } from './angle-destination-escapes.ts';
import { normalizeWikiSeparatorEscapes } from './wiki-escape.ts';

const WIKI_BODY_SOURCE = String.raw`\[\[([^\n#[\]|]+)(?:#([^\n[\]|]+))?(?:\|([^\n[\]]+))?\]\]`;

const TITLE_LEAD_SOURCE = String.raw`(?:[^\S\r\n]+(?:\r?\n[^\S\r\n]*)?|\r?\n[^\S\r\n]*)`;
const PAREN_TITLE_START_RE = new RegExp(String.raw`${TITLE_LEAD_SOURCE}\(`, 'y');
const QUOTED_TITLE_AND_CLOSE_RE = new RegExp(
  String.raw`(?:${TITLE_LEAD_SOURCE}(?:"[^"\n]*"|'[^'\n]*'))?\)`,
  'y',
);
const ANGLE_DESTINATION_RE = /<(?:[^<>\\\r\n]|\\[^\r\n])*>/y;
const PARSER_DESTINATION_NESTING_LIMIT = 32;

const LABEL_CHAR_SOURCE = String.raw`(?:[^\\[\]\n]|\\.)`;
const STRICT_LABEL_RE = new RegExp(String.raw`(!?)\[(${LABEL_CHAR_SOURCE}*)\]\(`, 'y');
const BADGE_INNER_RE = new RegExp(String.raw`\[!\[(${LABEL_CHAR_SOURCE}*)\]\(`, 'y');

const wikiPattern = (flags: string) => new RegExp(`(!?)${WIKI_BODY_SOURCE}`, flags);
const WIKI_AT_RE = wikiPattern('y');
const WIKI_SCAN_RE = wikiPattern('g');

export interface WikiLinkMatch {
  embed: boolean;
  target: string;
  targetRaw: string;
  anchor: string | null;
  anchorRaw: string | null;
  alias: string | null;
  aliasRaw: string | null;
  start: number;
  end: number;
}

export interface MarkdownLinkMatch {
  image: boolean;
  label: string;
  hrefRaw: string;
  href: string;
  titleSuffix: string;
  start: number;
  end: number;
}

function toWikiLinkMatch(match: RegExpExecArray, start: number): WikiLinkMatch | null {
  const targetRaw = match[2] ?? '';
  const anchorRaw = match[3] ?? null;
  const aliasRaw = match[4] ?? null;
  const { target, anchor, alias } = normalizeWikiSeparatorEscapes(
    {
      target: targetRaw.trim(),
      anchor: anchorRaw?.trim() || null,
      alias: aliasRaw?.trim() || null,
    },
    { separatorCrossed: aliasRaw !== null },
  );
  if (!target) return null;
  return {
    embed: match[1] === '!',
    target,
    targetRaw,
    anchor,
    anchorRaw,
    alias,
    aliasRaw,
    start,
    end: start + match[0].length,
  };
}

export function unwrapAngleHref(rawHref: string): string {
  return rawHref.startsWith('<') && rawHref.endsWith('>') ? rawHref.slice(1, -1) : rawHref;
}

function bareDestinationEnd(line: string, start: number): number | null {
  let depth = 0;
  for (let i = start; i < line.length; i++) {
    const char = line.charAt(i);
    if (char === '\\') {
      const next = line[i + 1];
      if (next === '(' || next === ')' || next === '\\') i++;
    } else if (char === '(') {
      if (depth === PARSER_DESTINATION_NESTING_LIMIT) return null;
      depth++;
    } else if (char === ')' && depth > 0) {
      depth--;
    } else if (char === ')' || /\s/.test(char)) {
      return depth === 0 && i > start ? i : null;
    }
  }
  return null;
}

interface LineMemo {
  readonly balancedMisses?: Set<number>;
  parenTitleStop(contentStart: number): number;
}

function findParenTitleStop(
  line: string,
  contentStart: number,
  knownStopsPlusOne: Int32Array | undefined,
): number {
  let scanned = contentStart;
  while (
    scanned < line.length &&
    !knownStopsPlusOne?.[scanned] &&
    line[scanned] !== ')' &&
    line[scanned] !== '\n'
  ) {
    scanned++;
  }
  const known = knownStopsPlusOne?.[scanned];
  const stop = known ? known - 1 : scanned;
  knownStopsPlusOne?.fill(stop + 1, contentStart, scanned);
  return stop;
}

function unrememberedLine(line: string): LineMemo {
  return { parenTitleStop: (contentStart) => findParenTitleStop(line, contentStart, undefined) };
}

function rememberedTitleStops(line: string): LineMemo['parenTitleStop'] {
  let knownStopsPlusOne: Int32Array | undefined;
  return (contentStart) => {
    knownStopsPlusOne ??= new Int32Array(line.length + 1);
    return findParenTitleStop(line, contentStart, knownStopsPlusOne);
  };
}

function titleAndCloseEnd(line: string, hrefEnd: number, memo: LineMemo): number | null {
  PAREN_TITLE_START_RE.lastIndex = hrefEnd;
  if (PAREN_TITLE_START_RE.test(line)) {
    const stop = memo.parenTitleStop(PAREN_TITLE_START_RE.lastIndex);
    return line[stop] === ')' && line[stop + 1] === ')' ? stop + 2 : null;
  }
  QUOTED_TITLE_AND_CLOSE_RE.lastIndex = hrefEnd;
  return QUOTED_TITLE_AND_CLOSE_RE.test(line) ? QUOTED_TITLE_AND_CLOSE_RE.lastIndex : null;
}

function readWithLabel(
  line: string,
  start: number,
  labelPattern: RegExp,
  memo: LineMemo,
): MarkdownLinkMatch | null {
  labelPattern.lastIndex = start;
  const label = labelPattern.exec(line);
  if (!label) return null;
  return readDestination(line, start, labelPattern.lastIndex, memo);
}

export function markdownDestinationScanner(
  line: string,
): (start: number, hrefStart: number) => MarkdownLinkMatch | null {
  const memo = { parenTitleStop: rememberedTitleStops(line) };
  return (start, hrefStart) => readDestination(line, start, hrefStart, memo);
}

function readDestination(
  line: string,
  start: number,
  hrefStart: number,
  memo: LineMemo,
): MarkdownLinkMatch | null {
  ANGLE_DESTINATION_RE.lastIndex = hrefStart;
  let hrefEnd = ANGLE_DESTINATION_RE.test(line) ? ANGLE_DESTINATION_RE.lastIndex : null;
  let end = hrefEnd === null ? null : titleAndCloseEnd(line, hrefEnd, memo);
  if (hrefEnd === null || end === null) {
    if (line[hrefStart] === '<') return null;
    hrefEnd = bareDestinationEnd(line, hrefStart);
    if (hrefEnd === null) return null;
    end = titleAndCloseEnd(line, hrefEnd, memo);
    if (end === null) return null;
  }
  const hrefRaw = line.slice(hrefStart, hrefEnd);
  return {
    image: line[start] === '!',
    label: line.slice(start + (line[start] === '!' ? 2 : 1), hrefStart - 2),
    hrefRaw,
    href: unescapeLinkDestination(unwrapAngleHref(hrefRaw)),
    titleSuffix: line.slice(hrefEnd, end - 1),
    start,
    end,
  };
}

export function readWikiLinkAt(line: string, start: number): WikiLinkMatch | null {
  WIKI_AT_RE.lastIndex = start;
  const match = WIKI_AT_RE.exec(line);
  if (!match) return null;
  return toWikiLinkMatch(match, start);
}

export type ReferenceUses = ReadonlyMap<number, { readonly end: number }>;

function scanBalancedLabelLink(
  line: string,
  start: number,
  options: MatchMarkdownLinksOptions | undefined,
  memo: LineMemo,
): MarkdownLinkMatch | null {
  const knownMisses = memo.balancedMisses;
  if (knownMisses?.has(start)) return null;
  const referenceUses = options?.referenceUses;
  const allowImages = options?.nestedBracketLabels ?? false;
  const opening = allowImages && line.startsWith('![', start) ? start + 1 : start;
  if (line[opening] !== '[' || (opening === start && line[start - 1] === '!')) return null;
  const unclosed: number[] = [];
  for (let i = opening + 1; i < line.length; i++) {
    const char = line[i];
    if (char === '\\') {
      if (line[i + 1] === '\n' || line[i + 1] === '\r') break;
      i++;
    } else if (char === '\n' || char === '\r' || char === '`' || char === '<') {
      break;
    } else if (allowImages && char === '!' && line[i + 1] === '[') {
      const imageEnd =
        referenceUses?.get(i)?.end ?? readWithLabel(line, i, STRICT_LABEL_RE, memo)?.end;
      if (imageEnd === undefined) break;
      i = imageEnd - 1;
    } else if (char === '[') {
      if (readWikiLinkAt(line, i - 1) || line[i - 1] === '!') break;
      if (referenceUses?.has(i)) break;
      unclosed.push(i);
    } else if (char === ']') {
      const closed = unclosed.pop();
      if (closed === undefined) {
        return line[i + 1] === '(' ? readDestination(line, start, i + 2, memo) : null;
      }
      if (line[i + 1] === '(' && readDestination(line, start, i + 2, memo)) break;
      knownMisses?.add(closed);
    }
  }
  if (knownMisses) for (const opener of unclosed) knownMisses.add(opener);
  return null;
}

function readLinkAt(
  line: string,
  start: number,
  options: MatchMarkdownLinksOptions | undefined,
  memo: LineMemo,
): MarkdownLinkMatch | null {
  const plain = readWithLabel(line, start, STRICT_LABEL_RE, memo);
  if (plain) return plain;
  const balanced = scanBalancedLabelLink(line, start, options, memo);
  if (balanced) return balanced;
  return line.startsWith('[![', start) ? readWithLabel(line, start, BADGE_INNER_RE, memo) : null;
}

export function readMarkdownLinkAt(
  line: string,
  start: number,
  options?: MatchMarkdownLinksOptions,
): MarkdownLinkMatch | null {
  return readLinkAt(line, start, options, unrememberedLine(line));
}

export function markdownLinkScanner(
  line: string,
  options?: MatchMarkdownLinksOptions,
): (start: number) => MarkdownLinkMatch | null {
  const memo = { balancedMisses: new Set<number>(), parenTitleStop: rememberedTitleStops(line) };
  return (start) => readLinkAt(line, start, options, memo);
}

export function matchWikiLinks(line: string): WikiLinkMatch[] {
  const matches: WikiLinkMatch[] = [];
  WIKI_SCAN_RE.lastIndex = 0;
  for (const match of line.matchAll(WIKI_SCAN_RE)) {
    const wikiLink = toWikiLinkMatch(match, match.index);
    if (wikiLink) matches.push(wikiLink);
  }
  return matches;
}

export interface MatchMarkdownLinksOptions {
  nestedBracketLabels?: boolean;
  referenceUses?: ReferenceUses;
}

export function matchMarkdownLinks(
  line: string,
  options?: MatchMarkdownLinksOptions,
): MarkdownLinkMatch[] {
  const matches: MarkdownLinkMatch[] = [];
  const linkAt = markdownLinkScanner(line, options);
  const openers = /\\.|!?\[/g;
  for (let opener = openers.exec(line); opener; opener = openers.exec(line)) {
    if (opener[0][0] === '\\') continue;
    const use = options?.referenceUses?.get(opener.index);
    if (use) {
      openers.lastIndex = use.end;
      continue;
    }
    const link = linkAt(opener.index);
    if (link) {
      matches.push(link);
      openers.lastIndex = link.end;
    }
  }
  return matches;
}
