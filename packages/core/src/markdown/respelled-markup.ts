import type { Blockquote, Delete, Emphasis, List, Nodes, Root, Strong } from 'mdast';
import {
  type MarkKind,
  type MarkupSpan,
  nonWhitespaceSkeleton,
  type RespelledMarkup,
} from '../bridge/parse-equivalence.ts';

type Mark = Emphasis | Strong | Delete;

const MARK_DELIMITERS: Readonly<Record<Mark['type'], ReadonlySet<string>>> = {
  emphasis: new Set(['*', '_']),
  strong: new Set(['**', '__']),
  delete: new Set(['~', '~~']),
};

const LONGEST_MARK_DELIMITER = 2;

const MARKER_ONLY_LINE_RE = /^[ \t>]*$/gm;

const LIST_NUMBER_ZEROS_RE = /0+(?=\d{1,8}[.)])/y;

function isMark(node: Nodes): node is Mark {
  return node.type === 'emphasis' || node.type === 'strong' || node.type === 'delete';
}

function spanOf(node: Nodes | undefined): MarkupSpan | undefined {
  const start = node?.position?.start.offset;
  const end = node?.position?.end.offset;
  return start === undefined || end === undefined ? undefined : [start, end];
}

function delimiterSpans(node: Mark, source: string): MarkupSpan[] {
  const own = spanOf(node);
  const first = spanOf(node.children[0]);
  const last = spanOf(node.children[node.children.length - 1]);
  if (!own || !first || !last) return [];
  if (first[0] - own[0] > LONGEST_MARK_DELIMITER || own[1] - last[1] > LONGEST_MARK_DELIMITER) {
    return [];
  }
  const opener = source.slice(own[0], first[0]);
  const closer = source.slice(last[1], own[1]);
  if (opener !== closer || !MARK_DELIMITERS[node.type].has(opener)) return [];
  return [
    [own[0], first[0]],
    [last[1], own[1]],
  ];
}

function blankQuoteLineCandidates(source: string): MarkupSpan[] {
  const lines: MarkupSpan[] = [];
  for (const match of source.matchAll(MARKER_ONLY_LINE_RE)) {
    if (match[0].includes('>')) lines.push([match.index, match.index + match[0].length]);
  }
  return lines;
}

function firstLineEndingAfter(lines: readonly MarkupSpan[], offset: number): number {
  let low = 0;
  let high = lines.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (lines[middle][1] <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

function blankQuoteLineSpans(node: Blockquote, candidates: readonly MarkupSpan[]): MarkupSpan[] {
  const own = spanOf(node);
  if (!own) return [];
  const children: MarkupSpan[] = [];
  for (const child of node.children) {
    const span = spanOf(child);
    if (!span) return [];
    children.push(span);
  }
  const lines: MarkupSpan[] = [];
  let child = 0;
  for (
    let index = firstLineEndingAfter(candidates, own[0]);
    index < candidates.length && candidates[index][0] < own[1];
    index++
  ) {
    const line = candidates[index];
    while (child < children.length && children[child][1] <= line[0]) child++;
    if (child === children.length || children[child][0] >= line[1]) lines.push(line);
  }
  return lines;
}

function listNumberZeroSpans(node: List, source: string): MarkupSpan[] {
  const spans: MarkupSpan[] = [];
  for (const item of node.children) {
    const start = spanOf(item)?.[0];
    if (start === undefined) continue;
    LIST_NUMBER_ZEROS_RE.lastIndex = start;
    const zeros = LIST_NUMBER_ZEROS_RE.exec(source);
    if (zeros) spans.push([start, start + zeros[0].length]);
  }
  return spans;
}

function keepsSourceVerbatim(node: Nodes): boolean {
  const data: object | undefined = node.data;
  return data !== undefined && 'sourceRaw' in data && typeof data.sourceRaw === 'string';
}

function isMarkOrLink(node: Nodes): boolean {
  return isMark(node) || node.type === 'link' || node.type === 'linkReference';
}

interface Visit {
  readonly node: Nodes;
  readonly insideMarkOrLink: boolean;
  readonly marks: ReadonlySet<MarkKind>;
}

export function findRespelledMarkup(tree: Root, source: string): RespelledMarkup {
  const markDelimiters: MarkupSpan[] = [];
  const blankQuoteLines: MarkupSpan[] = [];
  const listNumberZeros: MarkupSpan[] = [];
  const markedText: Record<MarkKind, string[]> = { emphasis: [], strong: [], delete: [] };
  let candidates: MarkupSpan[] | undefined;
  const pending: Visit[] = [{ node: tree, insideMarkOrLink: false, marks: new Set() }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { node, insideMarkOrLink, marks } = next;
    if (isMark(node) && insideMarkOrLink) markDelimiters.push(...delimiterSpans(node, source));
    else if (node.type === 'blockquote') {
      candidates ??= blankQuoteLineCandidates(source);
      blankQuoteLines.push(...blankQuoteLineSpans(node, candidates));
    } else if (node.type === 'list' && node.ordered) {
      listNumberZeros.push(...listNumberZeroSpans(node, source));
    } else if (node.type === 'text') {
      for (const kind of marks) markedText[kind].push(node.value);
    }
    if (!('children' in node) || keepsSourceVerbatim(node)) continue;
    const childVisit = {
      insideMarkOrLink: insideMarkOrLink || isMarkOrLink(node),
      marks: isMark(node) && !marks.has(node.type) ? new Set([...marks, node.type]) : marks,
    };
    for (let index = node.children.length - 1; index >= 0; index--) {
      pending.push({ node: node.children[index], ...childVisit });
    }
  }
  return {
    source,
    markDelimiters,
    blankQuoteLines,
    listNumberZeros,
    markedText: {
      emphasis: nonWhitespaceSkeleton(markedText.emphasis.join('')),
      strong: nonWhitespaceSkeleton(markedText.strong.join('')),
      delete: nonWhitespaceSkeleton(markedText.delete.join('')),
    },
  };
}
