import type { JSONContent } from '@tiptap/core';
import {
  incrementBlockFallback,
  incrementWholeDocBudgetFallback,
  incrementWholeDocFallback,
} from '../metrics/parse-health.ts';
import {
  carriedLeadingEmpties,
  LEADING_LINE_BREAKS_RE,
  MIN_CARRIED_TRAILING_EMPTIES,
  splitUncarriedDocHead,
  type UncarriedDocHead,
} from './doc-edge-blank-runs.ts';
import { findFencedRegions, isInsideFence, type SortedRegions } from './fence-regions.ts';
import { blankLineParagraphCount } from './interior-blank-runs.ts';
import { hoistRefDefs } from './ref-def-hoist.ts';

export const MAX_SPLIT_DEPTH = 20;

type ParseFn = (markdown: string) => JSONContent;

interface ParseWithFallbackOptions {
  parse: ParseFn;
}

export const MAX_FALLBACK_PARSE_CHARS = 256 * 1024;
export const MAX_TOTAL_PARSE_CALLS = 1000;

const BUDGET_EXHAUSTED = 'parse budget exhausted';

interface ParseBudget {
  calls: number;
  reparsedChars: number;
}

export function parseWithFallback(source: string, opts: ParseWithFallbackOptions): JSONContent {
  return parseRecursive(source, opts.parse, 0, { calls: 0, reparsedChars: 0 });
}

function budgetExhausted(budget: ParseBudget): boolean {
  return budget.calls >= MAX_TOTAL_PARSE_CALLS || budget.reparsedChars >= MAX_FALLBACK_PARSE_CHARS;
}

function chargeBudget(budget: ParseBudget, parsedSource: string, isFirstParse: boolean): void {
  budget.calls += 1;
  if (!isFirstParse) budget.reparsedChars += parsedSource.length;
}

const MAX_ERROR_MESSAGE_LEN = 500;

function errorPayload(err: unknown): { name: string; message: string; stack?: string } {
  if (err instanceof Error) {
    return {
      name: err.name,
      message: err.message.slice(0, MAX_ERROR_MESSAGE_LEN),
      stack: err.stack?.split('\n').slice(0, 4).join('\n'),
    };
  }
  return {
    name: 'UnknownError',
    message: String(err ?? 'unknown').slice(0, MAX_ERROR_MESSAGE_LEN),
  };
}

export function parseRecursive(
  source: string,
  parse: ParseFn,
  depth: number,
  budget?: ParseBudget,
  hoistedRefDefs = '',
): JSONContent {
  if (depth > MAX_SPLIT_DEPTH) {
    incrementWholeDocFallback();
    console.warn(
      JSON.stringify({ event: 'mdx-whole-doc-fallback', reason: 'MAX_SPLIT_DEPTH exceeded' }),
    );
    return rawSourceDoc(source, 'MAX_SPLIT_DEPTH exceeded');
  }

  const parseInput = hoistedRefDefs + source;
  if (budget) {
    if (budgetExhausted(budget)) {
      warnBudgetExhausted(budget);
      return rawSourceDoc(source, BUDGET_EXHAUSTED);
    }
    chargeBudget(budget, parseInput, depth === 0);
  }

  try {
    return parseCarryingDefinitions(parse, parseInput, hoistedRefDefs);
  } catch (e: unknown) {
    if (depth > 0) return recoverFromParseError(source, parse, depth, e, budget, hoistedRefDefs);
    const head = splitUncarriedDocHead(source);
    return withUncarriedDocHead(
      recoverFromParseError(source.slice(head.bom.length), parse, depth, e, budget, hoistedRefDefs),
      head,
    );
  }
}

function recoverFromParseError(
  source: string,
  parse: ParseFn,
  depth: number,
  err: unknown,
  budget: ParseBudget | undefined,
  hoistedRefDefs: string,
): JSONContent {
  const inputOffset = extractErrorOffset(err);
  const payload = errorPayload(err);
  if (inputOffset === undefined) {
    if (depth === 0) {
      const perBlock = tryPerBlockFallback(source, parse, err, budget);
      if (perBlock) return perBlock;
    }
    incrementWholeDocFallback();
    console.warn(
      JSON.stringify({
        event: 'mdx-whole-doc-fallback',
        reason: payload.message,
        error: payload,
      }),
    );
    return rawSourceDoc(source, payload.message);
  }

  const offset = inputOffset - hoistedRefDefs.length;
  incrementBlockFallback();
  console.warn(
    JSON.stringify({
      event: 'mdx-block-fallback',
      offset,
      reason: payload.message,
      error: payload,
    }),
  );

  try {
    const region = findFallbackRegion(source, offset);
    const brokenSrc = source.slice(region.start, region.end);
    const beforeRaw = source.slice(0, region.start);
    const afterRaw = source.slice(region.end);
    const beforeSrc = beforeRaw.replace(/(?<!\n)\n+$/, '');
    const afterSrc = afterRaw.replace(/^(?:\r?\n)+/, '');

    const beforeContent = beforeSrc.trim()
      ? [
          ...(parseRecursive(beforeSrc, parse, depth + 1, budget, hoistedRefDefs).content ?? []),
          ...blankParagraphs(blankLineParagraphCount(beforeRaw.slice(beforeSrc.length))),
        ]
      : blankParagraphs(carriedLeadingEmpties(beforeRaw));
    const afterContent = afterSrc.trim()
      ? [
          ...blankParagraphs(
            blankLineParagraphCount(afterRaw.slice(0, afterRaw.length - afterSrc.length)),
          ),
          ...(parseRecursive(
            afterSrc,
            parse,
            depth + 1,
            budget,
            hoistedRefDefs + hoistRefDefs(beforeSrc),
          ).content ?? []),
        ]
      : blankParagraphs(trailingBlankParagraphCount(afterRaw));

    const fallbackNode = rawFallbackNode(brokenSrc, region.start, region.end, payload.message);

    const merged: JSONContent[] = [...beforeContent, fallbackNode, ...afterContent];

    return {
      type: 'doc',
      content: merged.length > 0 ? merged : [{ type: 'paragraph', content: [] }],
    };
  } catch (recoveryErr) {
    incrementWholeDocFallback();
    const recoveryPayload = errorPayload(recoveryErr);
    console.warn(
      JSON.stringify({
        event: 'mdx-whole-doc-fallback',
        reason: `Recovery failed: ${recoveryPayload.message}`,
        recoveryPath: 'block-split-then-rejoin',
        error: recoveryPayload,
        originalError: payload,
      }),
    );
    return rawSourceDoc(source, `Recovery failed: ${recoveryPayload.message}`);
  }
}

function rawBlockOpensWith(doc: JSONContent, text: string): boolean {
  const first = doc.content?.[0];
  return first?.type === 'rawMdxFallback' && first.content?.[0]?.text?.startsWith(text) === true;
}

function withUncarriedDocHead(doc: JSONContent, head: UncarriedDocHead): JSONContent {
  const leading =
    head.leading === '\n' && !rawBlockOpensWith(doc, head.leading) ? head.leading : '';
  if (head.bom === '' && leading === '') return doc;
  return {
    ...doc,
    attrs: {
      ...doc.attrs,
      sourceDocBoundary: {
        ...(head.bom !== '' ? { bom: true } : {}),
        ...(leading !== '' ? { leading } : {}),
      },
    },
  };
}

function parseCarryingDefinitions(
  parse: ParseFn,
  parseInput: string,
  hoistedRefDefs: string,
): JSONContent {
  const doc = parse(parseInput);
  if (!hoistedRefDefs) return doc;
  const carried = (parse(hoistedRefDefs).content ?? []).filter(
    (node) => node.type !== 'paragraph' || (node.content?.length ?? 0) > 0,
  );
  const content = doc.content ?? [];
  if (JSON.stringify(content.slice(0, carried.length)) === JSON.stringify(carried)) {
    return { ...doc, content: content.slice(carried.length) };
  }
  return parse(parseInput.slice(hoistedRefDefs.length));
}

interface VFilePlace {
  offset?: number;
  start?: { offset?: number };
}

function extractErrorOffset(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { place?: VFilePlace; position?: VFilePlace };

  if (e.place && typeof e.place.offset === 'number') return e.place.offset;
  if (e.place?.start && typeof e.place.start.offset === 'number') return e.place.start.offset;
  if (e.position && typeof e.position.offset === 'number') return e.position.offset;
  if (e.position?.start && typeof e.position.start.offset === 'number')
    return e.position.start.offset;

  return undefined;
}

interface Region {
  start: number;
  end: number;
}

function blankLineSpans(src: string): Region[] {
  const BLANK_RE = /\n\s*\n/g;
  return Array.from(src.matchAll(BLANK_RE), (match) => ({
    start: match.index,
    end: match.index + match[0].length,
  }));
}

function firstSpanFrom(spans: Region[], offset: number): number {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (spans[mid].start >= offset) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function nearestBlankLineBefore(spans: Region[], offset: number): number | null {
  const next = firstSpanFrom(spans, offset);
  return next > 0 ? spans[next - 1].end : null;
}

function nearestBlankLineAfter(spans: Region[], offset: number): number | null {
  const next = firstSpanFrom(spans, offset);
  return next < spans.length ? spans[next].start : null;
}

export interface TagEvent {
  kind: 'open' | 'close' | 'self-close';
  name: string;
  start: number;
  end: number;
}

interface FallbackRegion {
  start: number;
  end: number;
  source: 'pair' | 'unmatched';
}

const MAX_TAG_SCAN_SPAN = 32 * 1024;
const TAG_START_RE = /<(\/?)([A-Z][A-Za-z0-9.]*)/g;

interface PendingTags {
  first: number;
  last: number;
}

function tagEnds(src: string): Uint32Array {
  const starts = new RegExp(TAG_START_RE);
  let count = 0;
  while (starts.test(src)) count++;

  const ends = new Uint32Array(count);
  if (count === 0) return ends;
  const nextTag = new Uint32Array(count);
  const primary = { level: 0, pending: new Map<number, PendingTags>() };
  const secondary = { level: 0, pending: new Map<number, PendingTags>() };
  let unquoted = primary;

  function joinPendingTags(
    pending: Map<number, PendingTags>,
    level: number,
    first: number,
    last: number,
  ): void {
    const group = pending.get(level);
    if (group) {
      nextTag[group.last] = first;
      group.last = last;
    } else {
      pending.set(level, { first, last });
    }
  }

  let index = 0;
  let tagStart = starts.exec(src)?.index;
  for (let pos = 0; pos < src.length; pos++) {
    const ch = src[pos];
    const { level, pending } = unquoted;
    if (pos === tagStart) {
      joinPendingTags(pending, level, index, index);
      index++;
      tagStart = starts.exec(src)?.index;
    } else if (ch === '"') {
      let slashes = 0;
      while (src[pos - slashes - 1] === '\\') slashes++;
      if (slashes % 2 === 0) {
        unquoted = unquoted === primary ? secondary : primary;
        continue;
      }
      for (const [startLevel, tags] of secondary.pending) {
        const depth = secondary.level - startLevel;
        joinPendingTags(primary.pending, primary.level - depth, tags.first, tags.last);
      }
      secondary.pending.clear();
      unquoted = secondary;
    } else if (ch === '{') {
      unquoted.level++;
    } else if (ch === '}') {
      unquoted.level--;
      const atZero = pending.get(level);
      if (atZero) {
        pending.delete(level);
        joinPendingTags(pending, unquoted.level, atZero.first, atZero.last);
      }
    } else if (ch === '>') {
      const group = pending.get(level);
      if (!group) continue;
      for (let i = group.first; ; i = nextTag[i]) {
        ends[i] = pos + 1;
        if (i === group.last) break;
      }
      pending.delete(level);
    }
  }
  return ends;
}

export function scanTagEvents(src: string, fences: SortedRegions): TagEvent[] {
  const events: TagEvent[] = [];
  const ends = tagEnds(src);
  let index = 0;
  let fence = 0;
  for (const match of src.matchAll(TAG_START_RE)) {
    const start = match.index;
    const end = ends[index++];
    if (!end || end > start + match[0].length + MAX_TAG_SCAN_SPAN) continue;
    while (fence < fences.length && fences[fence][1] <= start) fence++;
    if (fence < fences.length && fences[fence][0] <= start) continue;

    const kind = match[1] === '/' ? 'close' : src[end - 2] === '/' ? 'self-close' : 'open';
    events.push({ kind, name: match[2], start, end });
  }
  return events;
}

export function enumerateFallbackRegions(src: string): FallbackRegion[] {
  return fallbackRegionsOver(src, blankLineSpans(src));
}

function fallbackRegionsOver(src: string, blankLines: Region[]): FallbackRegion[] {
  const fences = findFencedRegions(src);
  const events = scanTagEvents(src, fences);
  const stack: { open: TagEvent; indices: number[]; blankCap: number }[] = [];
  let blank = 0;
  const openIndices = new Map<string, number[]>();
  const regions: FallbackRegion[] = [];

  for (const ev of events) {
    if (ev.kind === 'self-close') continue;

    if (ev.kind === 'open') {
      let indices = openIndices.get(ev.name);
      if (!indices) {
        indices = [];
        openIndices.set(ev.name, indices);
      }
      indices.push(stack.length);
      while (blank < blankLines.length && blankLines[blank].start < ev.start) blank++;
      const blankCap = blank < blankLines.length ? blankLines[blank].start : src.length;
      stack.push({ open: ev, indices, blankCap });
      continue;
    }

    const matchIdx = openIndices.get(ev.name)?.at(-1);
    if (matchIdx === undefined) continue;

    for (let i = stack.length - 1; i >= matchIdx; i--) {
      const { open, indices, blankCap } = stack[i];
      indices.pop();
      if (indices.length === 0) openIndices.delete(open.name);
      if (i === matchIdx) {
        regions.push({ start: open.start, end: ev.end, source: 'pair' });
        break;
      }
      regions.push({
        start: open.start,
        end: Math.min(ev.start, blankCap),
        source: 'unmatched',
      });
    }

    stack.length = matchIdx;
  }

  for (const { open, blankCap } of stack) {
    regions.push({
      start: open.start,
      end: blankCap,
      source: 'unmatched',
    });
  }

  return regions;
}

function findFallbackRegion(src: string, errorOffset: number): Region {
  const blankLines = blankLineSpans(src);
  const regions = fallbackRegionsOver(src, blankLines);

  let best: FallbackRegion | null = null;
  for (const r of regions) {
    if (r.start <= errorOffset && errorOffset <= r.end) {
      if (!best || r.end - r.start < best.end - best.start) best = r;
    }
  }
  if (best) return { start: best.start, end: best.end };

  const blockStart = nearestBlankLineBefore(blankLines, errorOffset) ?? 0;
  const blockEnd = nearestBlankLineAfter(blankLines, errorOffset) ?? src.length;
  return { start: blockStart, end: blockEnd };
}

interface SourceBlock {
  src: string;
  start: number;
  end: number;
}

function splitSourceIntoBlocks(source: string): SourceBlock[] {
  const fences = findFencedRegions(source);
  const BLANK_RUN_RE = /\n(?:[ \t]*\n)+/g;
  const blocks: SourceBlock[] = [];
  let start = 0;
  for (const match of source.matchAll(BLANK_RUN_RE)) {
    const runEnd = match.index + match[0].length;
    if (runEnd === source.length || isInsideFence(match.index, fences)) continue;
    blocks.push({ src: source.slice(start, match.index), start, end: match.index });
    start = runEnd;
  }
  blocks.push({ src: source.slice(start), start, end: source.length });
  return blocks.filter((block) => block.src.trim());
}

function blankParagraphs(count: number): JSONContent[] {
  return Array.from({ length: count }, () => ({ type: 'paragraph' }));
}

function trailingBlankParagraphCount(tail: string): number {
  const empties = tail.length - 1;
  return /^\n+$/.test(tail) && empties >= MIN_CARRIED_TRAILING_EMPTIES ? empties : 0;
}

function tryPerBlockFallback(
  source: string,
  parse: ParseFn,
  originalErr: unknown,
  budget?: ParseBudget,
): JSONContent | null {
  const blocks = splitSourceIntoBlocks(source);
  if (blocks.length < 2) return null;

  const gap = LEADING_LINE_BREAKS_RE.exec(source)?.[0] ?? '';
  const leading = carriedLeadingEmpties(gap);
  const first = blocks[0];
  if (leading > 0 && first.start < gap.length) {
    first.src = source.slice(gap.length, first.end);
    first.start = gap.length;
  }
  const merged = blankParagraphs(leading);
  const originalMsg = (originalErr as Error)?.message?.slice(0, 160) ?? 'unknown';
  let anySucceeded = false;
  let hoistedRefDefs = '';

  for (const [index, block] of blocks.entries()) {
    const previous = blocks[index - 1];
    if (previous) {
      merged.push(
        ...blankParagraphs(blankLineParagraphCount(source.slice(previous.end, block.start))),
      );
    }
    if (budget && budgetExhausted(budget)) {
      if (!anySucceeded) {
        warnBudgetExhausted(budget, { originalError: originalMsg });
        return rawSourceDoc(source, BUDGET_EXHAUSTED);
      }
      warnBudgetExhausted(budget, { offset: block.start, originalError: originalMsg });
      merged.push(unparsedRemainder(source, block.start));
      break;
    }
    const blockSource = hoistedRefDefs + block.src;
    if (budget) chargeBudget(budget, blockSource, false);
    try {
      const blockResult = parseCarryingDefinitions(parse, blockSource, hoistedRefDefs);
      const children = (blockResult.content as JSONContent[] | undefined) ?? [];
      hoistedRefDefs += hoistRefDefs(block.src);
      const nonEmpty = children.filter(
        (c) => c.type !== 'paragraph' || (Array.isArray(c.content) && c.content.length > 0),
      );
      if (nonEmpty.length === 0 && children.length > 0) {
        anySucceeded = true;
        continue;
      }
      merged.push(...nonEmpty);
      anySucceeded = true;
    } catch (blockErr) {
      incrementBlockFallback();
      const blockMsg = (blockErr as Error)?.message?.slice(0, 200) ?? 'unknown block error';
      console.warn(
        JSON.stringify({
          event: 'mdx-block-fallback',
          offset: block.start,
          reason: `Per-block recovery after position-less error: ${originalMsg}`,
          blockError: blockMsg,
          blockErrorName: (blockErr as Error)?.name,
        }),
      );
      merged.push(rawFallbackNode(block.src, block.start, block.end, blockMsg));
    }
  }

  if (!anySucceeded) return null;
  return {
    type: 'doc',
    content: merged.length > 0 ? merged : [{ type: 'paragraph', content: [] }],
  };
}

function warnBudgetExhausted(
  budget: ParseBudget,
  detail: { offset?: number; originalError?: string } = {},
): void {
  incrementWholeDocBudgetFallback();
  console.warn(
    JSON.stringify({
      event: 'mdx-whole-doc-fallback',
      reason: BUDGET_EXHAUSTED,
      calls: budget.calls,
      reparsedChars: budget.reparsedChars,
      ...detail,
    }),
  );
}

function unparsedRemainder(source: string, start: number): JSONContent {
  return rawFallbackNode(source.slice(start), start, source.length, BUDGET_EXHAUSTED);
}

export function rawSourceDoc(source: string, reason: string): JSONContent {
  return { type: 'doc', content: [rawFallbackNode(source, 0, source.length, reason)] };
}

function rawFallbackNode(text: string, start: number, end: number, reason: string): JSONContent {
  return {
    type: 'rawMdxFallback',
    attrs: { reason, originalSpan: { start, end } },
    content: text ? [{ type: 'text', text }] : [],
  };
}
