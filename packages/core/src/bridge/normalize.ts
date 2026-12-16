import { stripFrontmatter } from '../extensions/frontmatter.ts';
import { TAG_IN_TEXT_PATTERN_SOURCE } from '../markdown/tag-promotion.ts';
import { bodyEdgeEmpties } from './doc-boundary-space.ts';

const COMMONMARK_ESCAPE_RE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;

const LONE_COMMONMARK_ESCAPE_RE = /(?<!\\)\\([!"#$%&'()*+,\-./:;<=>?@[\]^_`{|}~])/g;

const ESCAPED_HASH_AT_WORD_START_RE = /(?<!\S)\\#/g;

const WHITESPACE_RE = /\s/g;

const CONTAINER_PREFIX_RE = /^(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])[ \t]))*[ \t]*/;

const TAG_AT_START_RE = new RegExp(`^${TAG_IN_TEXT_PATTERN_SOURCE}`, 'u');

const LINE_START_ESCAPE_RE =
  /(?<![^\n])((?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])[ \t]))*)[ \t]*(\d{1,9}\\[.)]|\\[-+*#>_=`~])/g;

const BLOCK_START_OPENER_RE =
  /^(?:[-+*](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|#{1,6}(?:[ \t]|$)|>|`{3,}|~{3,}|(?:\*[ \t]*){3,}$|(?:-[ \t]*){3,}$|(?:_[ \t]*){3,}$)/;

const PARAGRAPH_INTERRUPTER_RE =
  /^(?:[-+*][ \t]+\S|1[.)][ \t]+\S|#{1,6}(?:[ \t]|$)|>|`{3,}|~{3,}|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$|(?:-[ \t]*){3,}$|-+[ \t]*$|=+[ \t]*$)/;

const BLOCK_BOUNDARY_LINE_RE =
  /^(?:$|#{1,6}(?:[ \t]|$)|`{3,}|~{3,}|(?:\*[ \t]*){3,}$|(?:-[ \t]*){3,}$|(?:_[ \t]*){3,}$)/;

const JSX_CONTAINER_TAG_LINE_RE = /^<\/?[A-Z][A-Za-z0-9.]*(?:\s[^>]*)?>$/;

function previousLine(s: string, lineStart: number): string {
  return s.slice(s.lastIndexOf('\n', lineStart - 2) + 1, lineStart - 1);
}

function trimTrailingBlanks(s: string): string {
  let end = s.length;
  while (end > 0 && (s[end - 1] === ' ' || s[end - 1] === '\t')) end--;
  return s.slice(0, end);
}

function isBlockBoundaryLine(line: string): boolean {
  const content = line.replace(/^[ \t>]*/, '');
  return (
    BLOCK_BOUNDARY_LINE_RE.test(content) ||
    JSX_CONTAINER_TAG_LINE_RE.test(trimTrailingBlanks(content))
  );
}

function structuralEscapeOffsets(s: string): Set<number> {
  const offsets = new Set<number>();
  if (!s.includes('\\')) return offsets;
  for (const m of s.matchAll(LINE_START_ESCAPE_RE)) {
    const containerPrefix = m[1] ?? '';
    const marker = m[2] ?? '';
    const lineStart = m.index;
    const markerStart = lineStart + m[0].length - marker.length;
    const lineEnd = s.indexOf('\n', markerStart);
    const unescapedContent = s
      .slice(markerStart, lineEnd === -1 ? s.length : lineEnd)
      .replace(COMMONMARK_ESCAPE_RE, '$1');
    const opensListItem = /[^ \t>]/.test(containerPrefix);
    const followsBlockBoundary = lineStart === 0 || isBlockBoundaryLine(previousLine(s, lineStart));
    const opener =
      opensListItem || followsBlockBoundary ? BLOCK_START_OPENER_RE : PARAGRAPH_INTERRUPTER_RE;
    if (opener.test(unescapedContent)) offsets.add(markerStart + marker.indexOf('\\'));
  }
  const isDefinitionLine = definitionLineReader(s);
  let lineStart = 0;
  let lineEnd = -1;
  let isAttribute: (column: number) => boolean = () => false;
  for (const m of s.matchAll(ESCAPED_HASH_AT_WORD_START_RE)) {
    const hashStart = m.index + 1;
    WHITESPACE_RE.lastIndex = hashStart;
    const tokenEnd = WHITESPACE_RE.exec(s)?.index ?? s.length;
    const unescapedToken = s.slice(hashStart, tokenEnd).replace(COMMONMARK_ESCAPE_RE, '$1');
    if (!TAG_AT_START_RE.test(unescapedToken)) continue;
    if (m.index > lineEnd) {
      lineStart = s.lastIndexOf('\n', m.index) + 1;
      const nextNewline = s.indexOf('\n', m.index);
      lineEnd = nextNewline === -1 ? s.length : nextNewline;
      if (isDefinitionLine(lineStart)) {
        isAttribute = () => true;
      } else {
        const depths = attributeDepths(s.slice(lineStart, lineEnd));
        isAttribute = (column) => depths[column] > 0;
      }
    }
    if (!isAttribute(m.index - lineStart)) offsets.add(m.index);
  }
  return offsets;
}

function skipBlanks(text: string, from: number): number {
  let i = from;
  while (text[i] === ' ' || text[i] === '\t') i++;
  return i;
}

interface ParenIndex {
  readonly balance: Int32Array;
  readonly closeAt: Int32Array;
  readonly blankAt: Int32Array;
}

function indexParens(text: string): ParenIndex {
  const n = text.length;
  const balance = new Int32Array(n + 1);
  const isClose = new Uint8Array(n);
  let escaped = false;
  for (let i = 0; i < n; i++) {
    const ch = text[i];
    let step = 0;
    if (escaped) {
      escaped = false;
    } else if (ch === '\\') {
      escaped = true;
    } else if (ch === '(') {
      step = 1;
    } else if (ch === ')') {
      step = -1;
      isClose[i] = 1;
    }
    balance[i + 1] = balance[i] + step;
  }
  const closeAt = new Int32Array(n + 1).fill(-1);
  const blankAt = new Int32Array(n + 1).fill(n);
  const nearestCloseByBalance = new Int32Array(2 * n + 1).fill(-1);
  for (let i = n - 1; i >= 0; i--) {
    blankAt[i] = text[i] === ' ' || text[i] === '\t' ? i : blankAt[i + 1];
    if (isClose[i] === 1) nearestCloseByBalance[balance[i] + n] = i;
    closeAt[i] = nearestCloseByBalance[balance[i] + n];
  }
  return { balance, closeAt, blankAt };
}

function bareDestinationEnd(parens: ParenIndex, start: number): number {
  const blank = parens.blankAt[start];
  const close = parens.closeAt[start];
  if (close !== -1 && close < blank) return close;
  return parens.balance[blank] === parens.balance[start] ? blank : -1;
}

function angleDestinationEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') i++;
    else if (ch === '>') return i + 1;
    else if (ch === '<') return -1;
  }
  return -1;
}

function destinationEnd(text: string, start: number, parens: () => ParenIndex): number {
  return text[start] === '<'
    ? angleDestinationEnd(text, start)
    : bareDestinationEnd(parens(), start);
}

function titleEnd(text: string, start: number): number {
  const opener = text[start];
  const closer = opener === '(' ? ')' : opener === '"' || opener === "'" ? opener : null;
  if (closer === null) return -1;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') i++;
    else if (ch === closer) return i + 1;
    else if (opener === '(' && ch === '(') return -1;
  }
  return -1;
}

function resourceClose(text: string, open: number, parens: () => ParenIndex): number {
  const destinationStart = skipBlanks(text, open + 1);
  if (text[destinationStart] === ')') return destinationStart;
  const end = destinationEnd(text, destinationStart, parens);
  if (end === -1) return -1;
  const titleStart = skipBlanks(text, end);
  if (text[titleStart] === ')') return titleStart;
  if (titleStart === end) return -1;
  const afterTitle = titleEnd(text, titleStart);
  if (afterTitle === -1) return -1;
  const close = skipBlanks(text, afterTitle);
  return text[close] === ')' ? close : -1;
}

function attributeDepths(line: string): Int32Array {
  const depths = new Int32Array(line.length + 1);
  const mark = (from: number, to: number): void => {
    depths[from] += 1;
    depths[to + 1] -= 1;
  };
  let index: ParenIndex | null = null;
  const parens = (): ParenIndex => {
    index ??= indexParens(line);
    return index;
  };
  const openers: Array<{ readonly index: number; readonly image: boolean }> = [];
  let bangAt = -1;
  let lastClose = -1;
  let lastCloseOpener = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\') {
      i++;
    } else if (ch === '!') {
      bangAt = i;
    } else if (ch === '[') {
      openers.push({ index: i, image: i > 0 && bangAt === i - 1 });
    } else if (ch === ']') {
      const opener = openers.pop();
      if (opener === undefined) continue;
      const closesWikiLink = lastClose === i - 1 && lastCloseOpener === opener.index + 1;
      lastClose = i;
      lastCloseOpener = opener.index;
      if (closesWikiLink) continue;
      const close = line[i + 1] === '(' ? resourceClose(line, i + 1, parens) : -1;
      if (close !== -1) {
        mark(i + 1, close);
        if (opener.image) mark(opener.index, i);
        i = close;
      } else if (opener.image && line[i + 1] === '[') {
        mark(opener.index, i);
      }
    }
  }
  for (let i = 1; i < depths.length; i++) depths[i] += depths[i - 1];
  return depths;
}

type DefinitionProgress = 'complete' | 'awaiting-destination' | 'awaiting-title' | 'none';

function definitionLabelEnd(line: string, start: number): number {
  if (line[start] !== '[' || line[start + 1] === '^') return -1;
  let hasContent = false;
  for (let i = start + 1; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\') {
      i++;
      hasContent = true;
    } else if (ch === '[') {
      return -1;
    } else if (ch === ']') {
      return hasContent && line[i + 1] === ':' ? i + 2 : -1;
    } else if (ch !== ' ' && ch !== '\t') {
      hasContent = true;
    }
  }
  return -1;
}

function titleFillsLine(line: string, start: number): boolean {
  const end = titleEnd(line, start);
  return end !== -1 && skipBlanks(line, end) === line.length;
}

function definitionFromDestination(line: string, start: number): DefinitionProgress {
  const end = destinationEnd(line, start, () => indexParens(line));
  if (end === -1 || end === start) return 'none';
  const titleStart = skipBlanks(line, end);
  if (titleStart === line.length) return 'awaiting-title';
  return titleStart > end && titleFillsLine(line, titleStart) ? 'complete' : 'none';
}

function readDefinitionLine(
  line: string,
  previous: DefinitionProgress,
  followsBlockEnd: boolean,
): DefinitionProgress {
  const prefix = CONTAINER_PREFIX_RE.exec(line)?.[0] ?? '';
  const start = prefix.length;
  if (previous === 'awaiting-destination') return definitionFromDestination(line, start);
  if (previous === 'awaiting-title' && titleFillsLine(line, start)) return 'complete';
  if (!followsBlockEnd && !/[^ \t>]/.test(prefix)) return 'none';
  const labelEnd = definitionLabelEnd(line, start);
  if (labelEnd === -1) return 'none';
  const destinationStart = skipBlanks(line, labelEnd);
  if (destinationStart === line.length) return 'awaiting-destination';
  return definitionFromDestination(line, destinationStart);
}

function definitionLineReader(s: string): (lineStart: number) => boolean {
  let cursor = 0;
  let progress: DefinitionProgress = 'none';
  let followsBlockEnd = true;
  return (lineStart) => {
    while (cursor <= lineStart) {
      const newline = s.indexOf('\n', cursor);
      const line = s.slice(cursor, newline === -1 ? s.length : newline);
      progress = readDefinitionLine(line, progress, followsBlockEnd);
      followsBlockEnd = progress !== 'none' || isBlockBoundaryLine(line);
      cursor = newline === -1 ? s.length + 1 : newline + 1;
    }
    return progress !== 'none';
  };
}

const ESCAPED_FENCE_RUN_RE =
  /(?<![^\n])((?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])[ \t]))*[ \t]*)(([`~])(?:\\?\3)+)(.*)/g;

function firstEscapeFenceRuns(s: string): string {
  if (!s.includes('\\')) return s;
  return s.replace(
    ESCAPED_FENCE_RUN_RE,
    (line: string, prefix: string, run: string, char: string, rest: string) => {
      const leadingLength = run.indexOf('\\');
      const length = run.replaceAll('\\', '').length;
      if (leadingLength === -1 || leadingLength >= 3 || length < 3) return line;
      return `${prefix}\\${char.repeat(length)}${rest}`;
    },
  );
}

function collapseCommonMarkEscapes(text: string): string {
  const s = firstEscapeFenceRuns(text);
  const structural = structuralEscapeOffsets(s);
  return s.replace(LONE_COMMONMARK_ESCAPE_RE, (escaped: string, char: string, offset: number) =>
    structural.has(offset) ? escaped : char,
  );
}

const TABLE_ALIGN_ROW_RE = /^\s*(?:\|\s*)?:?-+:?(?:\s*\|\s*:?-+:?)+(?:\s*\|)?\s*$/;

const LIST_ITEM_INDENT_RE = /^[ \t]+([-+*]|\d+[.)]|[a-zA-Z][.)])\s/;

const ORDERED_LIST_MARKER_RE = /^\d+([.)])(?=\s)/;

const ORDERED_LIST_MARKER_CANONICAL = '1';

function canonicalOrderedMarker(line: string): string {
  return line.replace(ORDERED_LIST_MARKER_RE, `${ORDERED_LIST_MARKER_CANONICAL}$1`);
}

const EMPHASIS_AROUND_CODE_RE = /\*\*\s*(`[^`]+`)\s*\*\*/g;

function findTableRowLines(lines: readonly string[], codeLines: ReadonlySet<number>): Set<number> {
  const rows = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimEnd();
    if (codeLines.has(i) || i === 0) continue;
    if (!TABLE_ALIGN_ROW_RE.test(trimmed)) continue;
    const prev = lines[i - 1].trimEnd();
    if (!prev.startsWith('|') || TABLE_ALIGN_ROW_RE.test(prev)) continue;
    rows.add(i - 1);
    rows.add(i);
    let j = i + 1;
    while (j < lines.length && lines[j].trimEnd().startsWith('|')) {
      rows.add(j);
      j++;
    }
    i = j - 1;
  }
  return rows;
}

function stripTrailingPipe(line: string): string {
  return line.slice(0, -1).trimEnd();
}

const CONTINUATION_BLOCK_START_RE =
  /^(?:#{1,6}[ \t]|>|(?:[-+*]|\d{1,9}[.)])[ \t]|`{3,}|~{3,}|=+[ \t]*$|-+[ \t]*$|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$)/;

const NESTED_ITEM_MARKER_RE = /([-+*]|\d{1,9}[.)])([ \t]+)/y;

const FENCE_OPENER_RE = /^(?:`{3,}|~{3,})/;

const FENCE_CLOSER_RE = /^(`{3,}|~{3,})[ \t]*$/;

const LIST_ITEM_MARKER_RE = /^([-+*]|\d{1,9}[.)])([ \t]*)/;

const THEMATIC_BREAK_RE = /^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;

const PARAGRAPH_INTERRUPTING_ITEM_RE = /^(?:[-+*]|1[.)])[ \t]+\S/;

const NON_PARAGRAPH_CONTENT_RE = /^(?:#{1,6}(?:[ \t]|$)|`{3,}|~{3,})/;

function thematicBreakSuffixStarts(s: string): { first: number; last: number } | null {
  let breakChar: string | null = null;
  let count = 0;
  let last = -1;
  let i = s.length - 1;
  for (; i >= 0; i--) {
    const ch = s[i];
    if (ch === ' ' || ch === '\t') continue;
    if (breakChar === null) {
      if (ch !== '-' && ch !== '*' && ch !== '_') return null;
      breakChar = ch;
    }
    if (ch !== breakChar) break;
    count++;
    if (count === 3) last = i;
  }
  return count >= 3 ? { first: i + 1, last } : null;
}

function advanceColumn(column: number, text: string): number {
  let col = column;
  for (const ch of text) col = ch === '\t' ? col + 4 - (col % 4) : col + 1;
  return col;
}

function canonicalCodeLine(line: string, fenceColumn: number): string {
  let col = 0;
  let i = 0;
  let rest: string | null = null;
  while (i < line.length && col < fenceColumn) {
    const ch = line[i];
    if (ch === ' ') {
      col++;
    } else if (ch === '\t') {
      const next = col + 4 - (col % 4);
      if (next > fenceColumn) {
        rest = ' '.repeat(next - fenceColumn) + line.slice(i + 1);
        col = fenceColumn;
        break;
      }
      col = next;
    } else {
      break;
    }
    i++;
  }
  const indent = fenceColumn - col <= 3 ? fenceColumn : col;
  return ' '.repeat(indent) + (rest ?? line.slice(i));
}

interface ListAndFenceScan {
  readonly fenceColumnByNonBlankLine: ReadonlyMap<number, number>;
  readonly fenceOpenAfterNonBlankLine: ReadonlySet<number>;
  readonly listDepthByNonBlankLine: ReadonlyMap<number, number>;
}

function scanListsAndFences(lines: readonly string[]): ListAndFenceScan {
  const fenceColumnByNonBlankLine = new Map<number, number>();
  const fenceOpenAfterNonBlankLine = new Set<number>();
  const listDepthByNonBlankLine = new Map<number, number>();
  const openContentColumns: number[] = [];
  const itemsKeptAt = (col: number): number => {
    let low = 0;
    let high = openContentColumns.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if ((openContentColumns[mid] ?? 0) <= col) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  let fence: { readonly run: string; readonly column: number } | null = null;
  let nonBlankOrdinal = -1;
  let afterBlank = false;
  let afterParagraphLine = false;
  let paragraphInQuote = false;
  let afterEmptyItem = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const blank = line.trim() === '';
    if (blank) {
      afterBlank = true;
      afterParagraphLine = false;
      if (afterEmptyItem) openContentColumns.pop();
      afterEmptyItem = false;
      continue;
    }
    nonBlankOrdinal++;
    if (fence !== null) {
      const closer = FENCE_CLOSER_RE.exec(line.trimStart())?.[1];
      if (closer && closer[0] === fence.run[0] && closer.length >= fence.run.length) {
        fence = null;
      } else {
        fenceColumnByNonBlankLine.set(nonBlankOrdinal, fence.column);
        fenceOpenAfterNonBlankLine.add(nonBlankOrdinal);
      }
      afterBlank = false;
      afterParagraphLine = false;
      continue;
    }
    const followsBlank = afterBlank;
    const followsParagraphLine = afterParagraphLine;
    afterBlank = false;
    const indent = /^[ \t]*/.exec(line)?.[0] ?? '';
    const col = advanceColumn(0, indent);
    const rest = line.slice(indent.length).trimEnd();
    const marker = THEMATIC_BREAK_RE.test(rest) ? null : LIST_ITEM_MARKER_RE.exec(rest);
    const kept = itemsKeptAt(col);
    const interruptsParagraph =
      followsParagraphLine &&
      kept === openContentColumns.length &&
      !(paragraphInQuote && !rest.startsWith('>'));
    let content = rest;
    let opensItem = false;
    afterEmptyItem = false;
    if (
      marker &&
      (marker[2] !== '' || marker[0].length === rest.length) &&
      !(interruptsParagraph && !PARAGRAPH_INTERRUPTING_ITEM_RE.test(rest))
    ) {
      opensItem = true;
      openContentColumns.length = kept;
      listDepthByNonBlankLine.set(nonBlankOrdinal, kept);
      const markerEnd = col + (marker[1] ?? '').length;
      const isEmptyItem = marker[0].length === rest.length;
      afterEmptyItem = isEmptyItem;
      let itemColumn = isEmptyItem ? markerEnd + 1 : advanceColumn(markerEnd, marker[2] ?? '');
      openContentColumns.push(itemColumn);
      const afterMarker = rest.slice(marker[0].length);
      const breakStarts = thematicBreakSuffixStarts(afterMarker);
      let offset = 0;
      NESTED_ITEM_MARKER_RE.lastIndex = 0;
      for (
        let nested = NESTED_ITEM_MARKER_RE.exec(afterMarker);
        nested !== null &&
        NESTED_ITEM_MARKER_RE.lastIndex < afterMarker.length &&
        !(breakStarts !== null && offset >= breakStarts.first && offset <= breakStarts.last);
        nested = NESTED_ITEM_MARKER_RE.exec(afterMarker)
      ) {
        itemColumn = advanceColumn(itemColumn + (nested[1] ?? '').length, nested[2] ?? '');
        openContentColumns.push(itemColumn);
        offset = NESTED_ITEM_MARKER_RE.lastIndex;
      }
      content = afterMarker.slice(offset);
    } else if (followsBlank || !followsParagraphLine || CONTINUATION_BLOCK_START_RE.test(rest)) {
      openContentColumns.length = kept;
    }
    const run = FENCE_OPENER_RE.exec(content)?.[0];
    if (run && !(run.startsWith('`') && content.slice(run.length).includes('`'))) {
      fence = {
        run,
        column: advanceColumn(0, line.slice(0, indent.length + rest.length - content.length)),
      };
      fenceOpenAfterNonBlankLine.add(nonBlankOrdinal);
    }
    const continuesParagraph =
      !opensItem && followsParagraphLine && !CONTINUATION_BLOCK_START_RE.test(rest);
    if (!continuesParagraph) paragraphInQuote = content.startsWith('>');
    afterParagraphLine =
      content !== '' && !NON_PARAGRAPH_CONTENT_RE.test(content) && !THEMATIC_BREAK_RE.test(content);
  }
  return { fenceColumnByNonBlankLine, fenceOpenAfterNonBlankLine, listDepthByNonBlankLine };
}

function mapCodeLines(
  lines: readonly string[],
  scan: ListAndFenceScan,
): { readonly codeLines: ReadonlySet<number>; readonly columns: ReadonlyMap<number, number> } {
  const codeLines = new Set<number>();
  const columns = new Map<number, number>();
  let ordinal = -1;
  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] ?? '').trim() === '') {
      if (scan.fenceOpenAfterNonBlankLine.has(ordinal)) codeLines.add(i);
      continue;
    }
    ordinal++;
    const column = scan.fenceColumnByNonBlankLine.get(ordinal);
    if (column === undefined) continue;
    codeLines.add(i);
    columns.set(i, column);
  }
  return { codeLines, columns };
}

const JSX_CONTAINER_OPEN_RE = /^<[A-Z][A-Za-z0-9.]*(?:\s[^>]*)?>$/;
const JSX_CONTAINER_CLOSE_RE = /^<\/[A-Z][A-Za-z0-9.]*\s*>$/;
const CAPITALIZED_JSX_TAG_RE = /<\/?[A-Z]/;

function foldJsxContainerBoundaryBlanks(
  lines: readonly string[],
  codeLines: ReadonlySet<number>,
): string[] {
  let hasCapitalizedJsxTag = false;
  for (let i = 0; i < lines.length; i++) {
    if (CAPITALIZED_JSX_TAG_RE.test(lines[i] ?? '')) {
      hasCapitalizedJsxTag = true;
      break;
    }
  }
  if (!hasCapitalizedJsxTag) return lines as string[];

  const isTag: boolean[] = [];
  const depthAt: number[] = [];
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? '';
    const t = raw.trim();
    if (codeLines.has(i)) {
      isTag.push(false);
      depthAt.push(depth);
      continue;
    }
    const containerContext = depth >= 1 || !/^[ \t]/.test(raw);
    isTag.push(containerContext && JSX_CONTAINER_TAG_LINE_RE.test(t));
    const close = containerContext && JSX_CONTAINER_CLOSE_RE.test(t);
    const open = containerContext && !close && JSX_CONTAINER_OPEN_RE.test(t) && !t.endsWith('/>');
    if (close) {
      depth = Math.max(0, depth - 1);
      depthAt.push(depth);
    } else {
      depthAt.push(depth);
      if (open) depth += 1;
    }
  }
  const prevNonBlank: number[] = new Array(lines.length);
  for (let i = 0, last = -1; i < lines.length; i++) {
    prevNonBlank[i] = last;
    if ((lines[i] ?? '').trim() !== '') last = i;
  }
  const nextNonBlank: number[] = new Array(lines.length);
  for (let i = lines.length - 1, next = lines.length; i >= 0; i--) {
    nextNonBlank[i] = next;
    if ((lines[i] ?? '').trim() !== '') next = i;
  }
  const drop = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] ?? '').trim() !== '' || codeLines.has(i) || (depthAt[i] ?? 0) < 1) {
      continue;
    }
    const p = prevNonBlank[i] ?? -1;
    const n = nextNonBlank[i] ?? lines.length;
    if ((p >= 0 && isTag[p] === true) || (n < lines.length && isTag[n] === true)) {
      drop.add(i);
    }
  }
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (drop.has(i)) continue;
    const line = lines[i] ?? '';
    out.push(isTag[i] === true && (depthAt[i] ?? 0) >= 1 ? line.replace(/^[ \t]+/, '') : line);
  }
  return out;
}

export function normalizeBridge(s: string): string {
  const prepared = collapseCommonMarkEscapes(s.replace(/^﻿/, '').replace(/\r/g, ''))
    .replace(EMPHASIS_AROUND_CODE_RE, '$1')
    .replace(/^\n+/, '')
    .replace(/^[*-]{3,}(?=\n|$)/, '---');
  const scan = scanListsAndFences(prepared.split('\n'));
  const separated = prepared
    .replace(/(\n)([#>+-]|\d+[.)]|`{3,}|~{3,})/g, '\n\n$2')
    .replace(
      /^([#>+-].*|\d+[.)].*|`{3}.*|~{3}.*|<\/[A-Z][A-Za-z0-9]*>[ \t]*)\n([^\n])/gm,
      '$1\n\n$2',
    )
    .split('\n');
  const lines = foldJsxContainerBoundaryBlanks(separated, mapCodeLines(separated, scan).codeLines);
  const { codeLines, columns: fenceColumns } = mapCodeLines(lines, scan);
  const tableRowLines = findTableRowLines(lines, codeLines);
  let nonBlankOrdinal = -1;
  return lines
    .map((l, i) => {
      if (l.trim() === '') return '';
      nonBlankOrdinal++;
      const fenceColumn = fenceColumns.get(i);
      if (fenceColumn !== undefined) {
        return canonicalCodeLine(l, fenceColumn);
      }
      const trimmed = l.trimEnd();
      if (
        i > 0 &&
        /^[ \t]+\S/.test(trimmed) &&
        (lines[i - 1] ?? '').trim() !== '' &&
        !LIST_ITEM_INDENT_RE.test(trimmed) &&
        !CONTINUATION_BLOCK_START_RE.test(trimmed.trimStart())
      ) {
        const prev = (lines[i - 1] ?? '').trimStart();
        if (!CONTINUATION_BLOCK_START_RE.test(prev) && !prev.startsWith('|')) {
          return trimmed.replace(/^[ \t]+/, '');
        }
      }
      if (TABLE_ALIGN_ROW_RE.test(trimmed)) {
        const collapsed = trimmed.replace(/\s+/g, '');
        return tableRowLines.has(i) &&
          collapsed.length > 1 &&
          collapsed.startsWith('|') &&
          collapsed.endsWith('|')
          ? stripTrailingPipe(collapsed)
          : collapsed;
      }
      const listDepth = scan.listDepthByNonBlankLine.get(nonBlankOrdinal);
      if (listDepth !== undefined) {
        return '  '.repeat(listDepth) + canonicalOrderedMarker(trimmed.trimStart());
      }
      let line = LIST_ITEM_INDENT_RE.test(trimmed) ? trimmed.replace(/^[ \t]+/, '') : trimmed;
      if (tableRowLines.has(i) && line.length > 1 && line.startsWith('|') && line.endsWith('|')) {
        line = stripTrailingPipe(line);
      }
      return canonicalOrderedMarker(line);
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\n+$/, '');
}

export const BRIDGE_TOLERANCE_CLASSES = [
  'bom',
  'crlf',
  'commonmark-escape',
  'emphasis-around-code',
  'leading-newline',
  'doc-start-thematic',
  'block-separator-collapse',
  'table-align-row-spacing',
  'row-no-trailing-pipe',
  'list-indent-canonical',
  'ordered-list-marker-number',
  'paragraph-continuation-indent',
  'jsx-container-boundary-blank',
  'trailing-whitespace',
  'blank-line-collapse',
  'trailing-newline',
] as const;

export type BridgeToleranceClass = (typeof BRIDGE_TOLERANCE_CLASSES)[number];

function interiorBlankRunLengths(s: string): number[] {
  const interior = s.replace(/^\n+/, '').replace(/(?<!\n)\n+$/, '');
  return [...interior.matchAll(/\n{2,}/g)].map((m) => m[0].length);
}

export function addsBlankLines(baseline: string, candidate: string): boolean {
  const beforeEdges = bodyEdgeEmpties(baseline);
  const afterEdges = bodyEdgeEmpties(candidate);
  if (afterEdges.leading > beforeEdges.leading) return true;
  if (afterEdges.trailing > beforeEdges.trailing) return true;
  const before = interiorBlankRunLengths(stripFrontmatter(baseline).body);
  const after = interiorBlankRunLengths(stripFrontmatter(candidate).body);
  if (before.length !== after.length) return false;
  return after.some((length, i) => length > (before[i] ?? 0));
}

export function detectAppliedToleranceClasses(left: string, right: string): BridgeToleranceClass[] {
  const classes: BridgeToleranceClass[] = [];

  if (left.charCodeAt(0) === 0xfeff || right.charCodeAt(0) === 0xfeff) {
    classes.push('bom');
  }
  if (left.includes('\r') || right.includes('\r')) {
    classes.push('crlf');
  }

  if (
    /\\[!"#$%&'()*+,\-./:;<=>?@[\]^_`{|}~\\]/.test(left) ||
    /\\[!"#$%&'()*+,\-./:;<=>?@[\]^_`{|}~\\]/.test(right)
  ) {
    classes.push('commonmark-escape');
  }

  if (/\*\*\s*`[^`]+`\s*\*\*/.test(left) || /\*\*\s*`[^`]+`\s*\*\*/.test(right)) {
    classes.push('emphasis-around-code');
  }

  const leftNoBom = left.replace(/^﻿/, '');
  const rightNoBom = right.replace(/^﻿/, '');
  if (leftNoBom.startsWith('\n') !== rightNoBom.startsWith('\n')) {
    classes.push('leading-newline');
  }

  const leftStart = leftNoBom.replace(/^\n+/, '');
  const rightStart = rightNoBom.replace(/^\n+/, '');
  const isStarsLeft = /^\*{3,}(?=\n|$)/.test(leftStart);
  const isDashesLeft = /^-{3,}(?=\n|$)/.test(leftStart);
  const isStarsRight = /^\*{3,}(?=\n|$)/.test(rightStart);
  const isDashesRight = /^-{3,}(?=\n|$)/.test(rightStart);
  if ((isStarsLeft && isDashesRight) || (isDashesLeft && isStarsRight)) {
    classes.push('doc-start-thematic');
  }

  const blockSepBeforeRe = /\n\n([#>+-]|\d+[.)]|`{3,}|~{3,})/;
  const blockSepAfterRe =
    /^([#>+-].*|\d+[.)].*|`{3}.*|~{3}.*|<\/[A-Z][A-Za-z0-9]*>[ \t]*)\n\n[^\n]/m;
  const beforeLeft = blockSepBeforeRe.test(leftNoBom);
  const beforeRight = blockSepBeforeRe.test(rightNoBom);
  const afterLeft = blockSepAfterRe.test(leftNoBom);
  const afterRight = blockSepAfterRe.test(rightNoBom);
  if (beforeLeft !== beforeRight || afterLeft !== afterRight) {
    classes.push('block-separator-collapse');
  }

  const leftLf = leftNoBom.replace(/\r/g, '');
  const rightLf = rightNoBom.replace(/\r/g, '');

  const hasTableAlignRow = (s: string): boolean =>
    s.split('\n').some((line) => TABLE_ALIGN_ROW_RE.test(line));
  if (hasTableAlignRow(leftLf) || hasTableAlignRow(rightLf)) {
    classes.push('table-align-row-spacing');
  }

  const hasUnterminatedPipeRow = (s: string): boolean =>
    hasTableAlignRow(s) && /^\|[^\n]*[^|\s][ \t]*$/m.test(s);
  if (hasUnterminatedPipeRow(leftLf) !== hasUnterminatedPipeRow(rightLf)) {
    classes.push('row-no-trailing-pipe');
  }

  const listIndentMultiline = /^[ \t]+([-+*]|\d+[.)]|[a-zA-Z][.)])\s/m;
  if (listIndentMultiline.test(leftLf) || listIndentMultiline.test(rightLf)) {
    classes.push('list-indent-canonical');
  }

  const continuationIndentMultiline = /[^\n]\n[ \t]+(?![-+*>#]|\d+[.)])\S/;
  if (continuationIndentMultiline.test(leftLf) || continuationIndentMultiline.test(rightLf)) {
    classes.push('paragraph-continuation-indent');
  }

  const leftLines = leftLf.split('\n');
  const rightLines = rightLf.split('\n');

  const hasJsxBoundaryBlank = (ls: string[]): boolean => {
    for (let i = 0; i < ls.length - 1; i++) {
      const a = (ls[i] ?? '').trim();
      const b = (ls[i + 1] ?? '').trim();
      const adjacentTagBlank = a !== '' && b === '' && JSX_CONTAINER_TAG_LINE_RE.test(a);
      const adjacentBlankTag = a === '' && b !== '' && JSX_CONTAINER_TAG_LINE_RE.test(b);
      if (adjacentTagBlank || adjacentBlankTag) return true;
    }
    return false;
  };
  if (hasJsxBoundaryBlank(leftLines) || hasJsxBoundaryBlank(rightLines)) {
    classes.push('jsx-container-boundary-blank');
  }

  const canonMarkerLine = (line: string): string =>
    canonicalOrderedMarker(line.replace(/^[ \t]+/, ''));
  const markerLineCount = Math.min(leftLines.length, rightLines.length);
  for (let i = 0; i < markerLineCount; i++) {
    const l = leftLines[i] ?? '';
    const r = rightLines[i] ?? '';
    if (l !== r && canonMarkerLine(l) === canonMarkerLine(r) && /^[ \t]*\d+[.)]\s/.test(l)) {
      classes.push('ordered-list-marker-number');
      break;
    }
  }

  if (/[ \t]\n/.test(leftLf) || /[ \t]\n/.test(rightLf)) {
    classes.push('trailing-whitespace');
  }
  if (/[ \t]$/.test(leftLf) || /[ \t]$/.test(rightLf)) {
    if (!classes.includes('trailing-whitespace')) classes.push('trailing-whitespace');
  }

  if (/\n{3,}/.test(leftLf) || /\n{3,}/.test(rightLf)) {
    classes.push('blank-line-collapse');
  }
  if (leftLf.endsWith('\n') !== rightLf.endsWith('\n')) {
    classes.push('trailing-newline');
  }

  return classes;
}
