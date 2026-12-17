import type { Node as PMNode } from '@tiptap/pm/model';
import { commentLeafText, commentQuoteText, type MediaLeafText } from './leaf-text.ts';
import {
  contextEvidenceFloor,
  createPassageSearch,
  literalPassages,
  type PassageMatch,
  rewriteCeiling,
} from './passage-match.ts';

export interface TextIndex {
  text: string;
  positions: number[];
}

export interface AnchorContext {
  prefix?: string | null;
  suffix?: string | null;
}

export interface FindRangeOptions {
  onAmbiguous?: 'best' | 'reject';
  evidence?: 'floor' | 'full';
}

export function buildTextIndex(
  doc: PMNode,
  {
    includeBlockComponents = false,
    media = 'fileName',
  }: { includeBlockComponents?: boolean; media?: MediaLeafText } = {},
): TextIndex {
  let text = '';
  const positions: number[] = [];
  doc.descendants((node, pos) => {
    if (node.isText && node.text) {
      text += node.text;
      for (let i = 0; i < node.text.length; i++) {
        positions.push(pos + i);
      }
      return true;
    }
    if (node.isBlock && !includeBlockComponents) return true;
    const leaf = commentLeafText(node, { media });
    if (leaf.length > 0) {
      const last = pos + node.nodeSize - 1;
      text += leaf;
      for (let i = 0; i < leaf.length; i++) {
        positions.push(i === leaf.length - 1 ? last : pos);
      }
    }
    return true;
  });
  return { text, positions };
}

function searchable(index: TextIndex) {
  return { ...index, ...createPassageSearch(index.text) };
}

type SearchIndex = ReturnType<typeof searchable>;
type AnchorRange = { from: number; to: number };
type Match = { range: AnchorRange; tied: boolean };

function findBetweenBrackets(
  { text, find }: SearchIndex,
  quote: string,
  context?: AnchorContext,
): PassageMatch | null {
  const prefix = context?.prefix ?? '';
  const suffix = context?.suffix ?? '';
  if (prefix === '' && suffix === '') return null;

  const starts = prefix === '' ? [0] : find(prefix).map((hit) => hit.end);
  const ends = suffix === '' ? [text.length] : find(suffix).map((hit) => hit.start);
  if (starts.length !== 1 || ends.length !== 1) return null;

  let start = starts[0];
  let end = ends[0];
  while (start < end && /\s/.test(text[start] ?? '')) start += 1;
  while (end > start && /\s/.test(text[end - 1] ?? '')) end -= 1;
  if (end <= start) return null;
  const ceiling = rewriteCeiling(quote.length);
  if (end - start > ceiling) return null;
  return { start, end };
}

function toRange(index: TextIndex, hit: PassageMatch, tied = false): Match | null {
  const from = index.positions[hit.start];
  const to = index.positions[hit.end - 1];
  if (from == null || to == null) return null;
  return { range: { from, to: to + 1 }, tied };
}

export function findRangeInIndex(
  index: TextIndex,
  quote: string,
  context?: AnchorContext,
  { onAmbiguous = 'best', evidence: evidenceBar = 'floor' }: FindRangeOptions = {},
): { from: number; to: number } | null {
  const match = locate(searchable(index), quote, context, evidenceBar);
  if (!match || (match.tied && onAmbiguous === 'reject')) return null;
  return match.range;
}

function locate(
  index: SearchIndex,
  quote: string,
  context: AnchorContext | undefined,
  evidenceBar: FindRangeOptions['evidence'],
): Match | null {
  if (quote.length === 0) return null;
  const prefix = context?.prefix ?? '';
  const suffix = context?.suffix ?? '';
  const noContext = !prefix && !suffix;
  let hits = literalPassages(index.text, quote, noContext ? 2 : Number.POSITIVE_INFINITY);
  if (!hits.length) hits = index.find(quote);
  const recover = () => {
    const recovered = findBetweenBrackets(index, quote, context);
    return recovered === null ? null : toRange(index, recovered);
  };
  if (!hits.length) return recover();
  if (noContext) return toRange(index, hits[0], hits.length > 1);
  const present = (needle: string): boolean =>
    literalPassages(index.text, needle, 1).length > 0 || index.find(needle).length > 0;
  if (
    prefix !== '' &&
    suffix !== '' &&
    !present(prefix + quote + suffix) &&
    present(prefix + suffix)
  ) {
    return null;
  }
  const floor = contextEvidenceFloor(
    { prefix, suffix },
    { syntaxInContext: true, ...(evidenceBar === 'full' && { cap: Number.POSITIVE_INFINITY }) },
  );
  const scoreFor = index.scorer({ prefix, suffix }, hits.length);
  let best = hits[0];
  let tied = false;
  let bestScore = -1;
  for (const hit of hits) {
    const score = scoreFor(hit);
    if (score > bestScore) {
      best = hit;
      bestScore = score;
      tied = false;
    } else if (score === bestScore) tied = true;
  }
  if (bestScore < floor) return recover();
  return toRange(index, best, tied);
}

const SELECTION_CONTEXT_LEN = 64;

export function captureSelectionContext(
  doc: PMNode,
  from: number,
  to: number,
): { prefix: string; suffix: string } {
  return {
    prefix: commentQuoteText(doc, Math.max(0, from - SELECTION_CONTEXT_LEN), from),
    suffix: commentQuoteText(doc, to, Math.min(doc.content.size, to + SELECTION_CONTEXT_LEN)),
  };
}

export function findQuoteRange(
  doc: PMNode,
  quote: string,
  context?: AnchorContext,
): { from: number; to: number } | null {
  return createAnchorResolver(doc)(quote, context);
}

export type AnchorResolution =
  | { kind: 'found'; range: AnchorRange }
  | { kind: 'ambiguous' }
  | { kind: 'missing' };

function anchorLookup(
  doc: PMNode,
  evidence: FindRangeOptions['evidence'],
  skipTied: boolean,
): (quote: string, context?: AnchorContext) => AnchorResolution {
  const prose = searchable(buildTextIndex(doc));
  let components: SearchIndex | undefined;
  let markup: SearchIndex | undefined;
  function* indexes() {
    yield prose;
    if (!components) {
      const index = buildTextIndex(doc, { includeBlockComponents: true });
      components = index.text === prose.text ? prose : searchable(index);
    }
    if (components !== prose) yield components;
    if (!markup) {
      const index = buildTextIndex(doc, { includeBlockComponents: true, media: 'markup' });
      markup = index.text === components.text ? components : searchable(index);
    }
    if (markup !== components) yield markup;
  }
  return (quote, context) => {
    let ambiguous = false;
    for (const index of indexes()) {
      const hit = locate(index, quote, context, evidence);
      if (!hit) continue;
      if (hit.tied && skipTied) {
        ambiguous = true;
        continue;
      }
      return { kind: 'found', range: hit.range };
    }
    return ambiguous ? { kind: 'ambiguous' } : { kind: 'missing' };
  };
}

export function createAnchorResolver(
  doc: PMNode,
  { onAmbiguous = 'best', evidence }: FindRangeOptions = {},
): (quote: string, context?: AnchorContext) => AnchorRange | null {
  const lookup = anchorLookup(doc, evidence, onAmbiguous === 'reject');
  return (quote, context) => {
    const resolution = lookup(quote, context);
    return resolution.kind === 'found' ? resolution.range : null;
  };
}

export function createAnchorReporter(
  doc: PMNode,
  { evidence }: Pick<FindRangeOptions, 'evidence'> = {},
): (quote: string, context?: AnchorContext) => AnchorResolution {
  return anchorLookup(doc, evidence, true);
}
