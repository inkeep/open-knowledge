/**
 * Before consolidation each site owned a subtly different regex, so a link could count for
 * backlinks yet be missed by rename rewriting — the divergence class the canonical link contract
 * (precedent #internal-link-forms) exists to prevent.
 */

import { unwrapAngleHref } from '@inkeep/openknowledge-core/markdown/inline-link';

export {
  type MarkdownLinkMatch,
  markdownLinkScanner,
  matchMarkdownLinks,
  matchWikiLinks,
  type ReferenceUses,
  readMarkdownLinkAt,
  readWikiLinkAt,
  type WikiLinkMatch,
} from '@inkeep/openknowledge-core/markdown/inline-link';

const MD_REFERENCE_SOURCE = String.raw`(!?)\[([^\]\n]*)\](?:\[([^\]\n]*)\])?`;
const MD_REFERENCE_AT_RE = new RegExp(MD_REFERENCE_SOURCE, 'y');

const NON_FOOTNOTE_LABEL_SOURCE = String.raw`(?!\^(?=[^ \t\r\n\]]{1,999}\]:)(?:[^\\[\]]|\\[^\]])+\]:)([^\]\n]+)`;
const REFERENCE_DEFINITION_OPENER_SOURCE = String.raw` {0,3}\[${NON_FOOTNOTE_LABEL_SOURCE}\]:`;

const REFERENCE_DEFINITION_RE = new RegExp(
  String.raw`^(${REFERENCE_DEFINITION_OPENER_SOURCE}[ \t]*)(<[^>\n]*>|[^\s\n]+)((?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*)$`,
);
type MarkdownReferenceForm = 'full' | 'collapsed' | 'shortcut';

export interface MarkdownReferenceMatch {
  image: boolean;
  label: string;
  form: MarkdownReferenceForm;
  referenceLabelRaw: string;
  start: number;
  end: number;
  labelEnd: number;
}

export interface ReferenceDefinitionMatch {
  label: string;
  destinationRaw: string;
  destination: string;
  destinationStart: number;
  destinationEnd: number;
  titleSuffix: string;
}

export interface HtmlImgMatch {
  src: string;
  selfClosing: boolean;
  start: number;
  end: number;
}

function toMarkdownReferenceMatch(match: RegExpExecArray, start: number): MarkdownReferenceMatch {
  const image = match[1] === '!';
  const label = match[2] ?? '';
  const secondBracket = match[3];
  const labelEnd = start + (image ? 2 : 1) + label.length + 1;
  const end = start + match[0].length;
  if (secondBracket === undefined) {
    return { image, label, form: 'shortcut', referenceLabelRaw: label, start, end, labelEnd };
  }
  if (secondBracket === '') {
    return { image, label, form: 'collapsed', referenceLabelRaw: label, start, end, labelEnd };
  }
  return { image, label, form: 'full', referenceLabelRaw: secondBracket, start, end, labelEnd };
}

export function readMarkdownReferenceAt(
  line: string,
  start: number,
): MarkdownReferenceMatch | null {
  MD_REFERENCE_AT_RE.lastIndex = start;
  const match = MD_REFERENCE_AT_RE.exec(line);
  if (!match) return null;
  return toMarkdownReferenceMatch(match, start);
}

export function readReferenceDefinition(line: string): ReferenceDefinitionMatch | null {
  const match = REFERENCE_DEFINITION_RE.exec(line);
  if (!match) return null;
  const prefix = match[1] ?? '';
  const destinationRaw = match[3] ?? '';
  return {
    label: match[2] ?? '',
    destinationRaw,
    destination: unwrapAngleHref(destinationRaw),
    destinationStart: prefix.length,
    destinationEnd: prefix.length + destinationRaw.length,
    titleSuffix: match[4] ?? '',
  };
}

function isHtmlSpace(char: string | undefined): boolean {
  return char === ' ' || char === '\t' || char === '\r' || char === '\n' || char === '\f';
}

function htmlTagEndsFrom(line: string): Int32Array {
  const ends = new Int32Array(line.length + 1).fill(-1);
  const nextQuote = { '"': -1, "'": -1 };
  for (let i = line.length - 1; i >= 0; i--) {
    const char = line[i];
    if (char === '>') {
      ends[i] = i;
    } else if (char === '"' || char === "'") {
      const close = nextQuote[char];
      ends[i] = close === -1 ? -1 : (ends[close + 1] ?? -1);
      nextQuote[char] = i;
    } else {
      ends[i] = ends[i + 1] ?? -1;
    }
  }
  return ends;
}

const TAG_ENDS_PER_POSITION = 3;

interface ImgSrcWalks {
  readonly walksAt: Int32Array[];
  readonly tagEnds: number[];
  readonly srcs: (string | null)[];
}

function earlierWalkOrMark(
  walks: ImgSrcWalks,
  lineLength: number,
  cursor: number,
  walk: number,
): number {
  const tagEnd = walks.tagEnds[walk];
  for (let way = 0; way < TAG_ENDS_PER_POSITION; way++) {
    let walkAt = walks.walksAt[way];
    if (walkAt === undefined) {
      walkAt = new Int32Array(lineLength);
      walks.walksAt.push(walkAt);
    }
    const earlier = (walkAt[cursor] ?? 0) - 1;
    if (earlier < 0) {
      walkAt[cursor] = walk + 1;
      return -1;
    }
    if (walks.tagEnds[earlier] === tagEnd) return earlier;
  }
  return -1;
}

function readImgSrcAttribute(
  line: string,
  attributesStart: number,
  tagEnd: number,
  walks: ImgSrcWalks,
): string | null {
  const walk = walks.srcs.length;
  walks.tagEnds.push(tagEnd);
  walks.srcs.push(null);
  const settle = (src: string | null): string | null => {
    walks.srcs[walk] = src;
    return src;
  };
  let cursor = attributesStart;
  while (cursor < tagEnd) {
    const earlier = earlierWalkOrMark(walks, line.length, cursor, walk);
    if (earlier >= 0) return settle(walks.srcs[earlier] ?? null);
    while (isHtmlSpace(line[cursor]) || line[cursor] === '/') cursor += 1;
    if (cursor >= tagEnd) break;

    const nameStart = cursor;
    while (
      cursor < tagEnd &&
      !isHtmlSpace(line[cursor]) &&
      line[cursor] !== '=' &&
      line[cursor] !== '/' &&
      line[cursor] !== '>'
    ) {
      cursor += 1;
    }
    const name = line.slice(nameStart, cursor).toLowerCase();
    if (!name) {
      cursor += 1;
      continue;
    }
    while (isHtmlSpace(line[cursor])) cursor += 1;
    if (line[cursor] !== '=') continue;
    cursor += 1;
    while (isHtmlSpace(line[cursor])) cursor += 1;
    if (cursor >= tagEnd) return settle(null);

    const quote = line[cursor];
    let value: string;
    if (quote === '"' || quote === "'") {
      const valueStart = cursor + 1;
      const valueEnd = line.indexOf(quote, valueStart);
      if (valueEnd < 0 || valueEnd > tagEnd) return settle(null);
      value = line.slice(valueStart, valueEnd);
      cursor = valueEnd + 1;
    } else {
      const valueStart = cursor;
      while (cursor < tagEnd && !isHtmlSpace(line[cursor]) && line[cursor] !== '>') cursor += 1;
      value = line.slice(valueStart, cursor);
    }
    if (name === 'src') return settle(value);
  }
  return settle(null);
}

export function htmlImgScanner(line: string): (start: number) => HtmlImgMatch | null {
  let tagEnds: Int32Array | undefined;
  let walks: ImgSrcWalks | undefined;
  return (start) => {
    if (line.slice(start, start + 4).toLowerCase() !== '<img') return null;
    const boundary = line[start + 4];
    if (boundary !== '>' && boundary !== '/' && !isHtmlSpace(boundary)) return null;
    tagEnds ??= htmlTagEndsFrom(line);
    const tagEnd = tagEnds[start + 4] ?? -1;
    if (tagEnd === -1) return null;
    walks ??= { walksAt: [], tagEnds: [], srcs: [] };
    const src = readImgSrcAttribute(line, start + 4, tagEnd, walks);
    if (src === null) return null;
    let beforeClose = tagEnd - 1;
    while (beforeClose >= start && isHtmlSpace(line[beforeClose])) beforeClose -= 1;
    return {
      src,
      selfClosing: line[beforeClose] === '/',
      start,
      end: tagEnd + 1,
    };
  };
}

export function readHtmlImgAt(line: string, start: number): HtmlImgMatch | null {
  return htmlImgScanner(line)(start);
}

export function matchHtmlImgs(line: string): HtmlImgMatch[] {
  const matches: HtmlImgMatch[] = [];
  const lower = line.toLowerCase();
  const htmlImgAt = htmlImgScanner(line);
  for (let cursor = 0; cursor < line.length; ) {
    const start = lower.indexOf('<img', cursor);
    if (start < 0) break;
    const match = htmlImgAt(start);
    if (match) {
      matches.push(match);
      cursor = match.end;
    } else {
      cursor = start + 1;
    }
  }
  return matches;
}
