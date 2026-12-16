import type { Text } from 'mdast';
import type { Point, Position } from 'unist';
import {
  type EntityReferenceSpan,
  type EscapeProvenanceEntry,
  type EscapeProvenanceTextData,
  hasEscapeProvenance,
} from './mdast-augmentation.ts';

interface ValueWalk {
  readonly source: string;
  readonly start: number;
  readonly value: string;
  readonly sourceOffsets: number[];
}

interface EscapeCheck {
  readonly escapedChars: unknown;
  readonly valid: boolean;
}

interface SharedPositionLookups {
  readonly newlines: Map<string, readonly number[]>;
  readonly valueWalks: WeakMap<Text, ValueWalk>;
  readonly escapeChecks: WeakMap<NonNullable<Text['data']>, EscapeCheck>;
}

let sharedLookups: SharedPositionLookups | undefined;

export function withSharedPositionLookups<T>(run: () => T): T {
  const outer = sharedLookups;
  sharedLookups = { newlines: new Map(), valueWalks: new WeakMap(), escapeChecks: new WeakMap() };
  try {
    return run();
  } finally {
    sharedLookups = outer;
  }
}

function firstIndexNotBefore(count: number, isBefore: (index: number) => boolean): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (isBefore(middle)) low = middle + 1;
    else high = middle;
  }
  return low;
}

function consumesEscape(source: string, i: number, valueChar: string): boolean {
  return source[i] === '\\' && i + 1 < source.length && source[i + 1] === valueChar;
}

function valueWalk(source: string, node: Text, start: number): ValueWalk {
  const shared = sharedLookups?.valueWalks.get(node);
  if (shared?.source === source && shared.start === start && shared.value === node.value) {
    return shared;
  }
  const walk = { source, start, value: node.value, sourceOffsets: [start] };
  sharedLookups?.valueWalks.set(node, walk);
  return walk;
}

function valueOffsetToSourceOffset(
  source: string,
  parentNode: Text,
  parentSourceStart: number,
  targetValueOffset: number,
): number {
  const { value: valueText, sourceOffsets } = valueWalk(source, parentNode, parentSourceStart);
  let valCursor = sourceOffsets.length - 1;
  let srcCursor = sourceOffsets[valCursor];
  while (valCursor < targetValueOffset && srcCursor < source.length) {
    const continuationEnd =
      valCursor > 0 && valueText[valCursor - 1] === '\n'
        ? containerContinuationEnd(source, srcCursor, valueText[valCursor])
        : null;
    if (continuationEnd !== null) srcCursor = continuationEnd;
    srcCursor += consumesEscape(source, srcCursor, valueText[valCursor]) ? 2 : 1;
    valCursor += 1;
    sourceOffsets.push(srcCursor);
  }
  const steps = targetValueOffset > 0 ? Math.ceil(targetValueOffset) : 0;
  return sourceOffsets[Math.min(steps, valCursor)];
}

function sourceMatchesValueAt(source: string, offset: number, valueChar: string): boolean {
  return source[offset] === valueChar || consumesEscape(source, offset, valueChar);
}

function containerContinuationEnd(
  source: string,
  sourceOffset: number,
  valueChar: string,
): number | null {
  let cursor = sourceOffset;
  let consumed = false;
  for (;;) {
    const indentStart = cursor;
    while (cursor < source.length && (source[cursor] === ' ' || source[cursor] === '\t')) {
      cursor += 1;
    }
    if (source[cursor] === '>') {
      cursor += 1;
      if (source[cursor] === ' ' || source[cursor] === '\t') cursor += 1;
      consumed = true;
      continue;
    }
    if (cursor > indentStart) consumed = true;
    break;
  }
  return consumed && sourceMatchesValueAt(source, cursor, valueChar) ? cursor : null;
}

export function escapedValueOffsets(node: Text): ReadonlySet<number> | null {
  if (!hasEscapeProvenance(node.data)) return null;
  return new Set(node.data.escapedChars.map((entry) => entry.offset));
}

function hasSharedEscapeProvenance<T extends Text['data']>(
  data: T,
): data is T & EscapeProvenanceTextData {
  if (data === undefined || sharedLookups === undefined) return hasEscapeProvenance(data);
  const checked = sharedLookups.escapeChecks.get(data);
  if (checked !== undefined && checked.escapedChars === data.escapedChars) return checked.valid;
  const valid = hasEscapeProvenance(data);
  sharedLookups.escapeChecks.set(data, { escapedChars: data.escapedChars, valid });
  return valid;
}

function sliceEscapedChars(
  entries: readonly EscapeProvenanceEntry[],
  from: number,
  to: number,
): EscapeProvenanceEntry[] {
  const first = firstIndexNotBefore(entries.length, (index) => entries[index].offset < from);
  const end = firstIndexNotBefore(entries.length, (index) => entries[index].offset < to);
  return entries.slice(first, end).map((entry) => ({ ...entry, offset: entry.offset - from }));
}

function sliceEntityRefSpans(
  spans: readonly EntityReferenceSpan[],
  from: number,
  to: number,
): EntityReferenceSpan[] {
  const first = firstIndexNotBefore(spans.length, (index) => spans[index].offset < from);
  const end = firstIndexNotBefore(spans.length, (index) => spans[index].offset <= to);
  return spans
    .slice(first, end)
    .filter((span) => span.offset + span.length <= to)
    .map((span) => ({ ...span, offset: span.offset - from }));
}

export function sliceTextWithProvenance(
  source: string,
  node: Text,
  from: number,
  to: number,
): Text {
  const sliced: Text = { type: 'text', value: node.value.slice(from, to) };
  const position = deriveFragmentPosition(source, node, from, to);
  if (position) sliced.position = position;

  let data: Text['data'];
  if (hasSharedEscapeProvenance(node.data)) {
    data = { escapedChars: sliceEscapedChars(node.data.escapedChars, from, to) };
  }
  if (node.data?.entityRefSpans?.length) {
    const entityRefSpans = sliceEntityRefSpans(node.data.entityRefSpans, from, to);
    if (entityRefSpans.length > 0) data = { ...data, entityRefSpans };
  }
  if (data) sliced.data = data;
  return sliced;
}

export function isEscapeDerivedRun(
  escaped: ReadonlySet<number> | null,
  valueOffset: number,
  length: number,
): boolean {
  if (escaped === null || escaped.size === 0) return false;
  for (let k = 0; k < length; k++) {
    if (escaped.has(valueOffset + k)) return true;
  }
  return false;
}

function newlineOffsets(source: string): readonly number[] {
  const shared = sharedLookups?.newlines.get(source);
  if (shared !== undefined) return shared;
  const newlines: number[] = [];
  for (let at = source.indexOf('\n'); at !== -1; at = source.indexOf('\n', at + 1)) {
    newlines.push(at);
  }
  sharedLookups?.newlines.set(source, newlines);
  return newlines;
}

function offsetToPoint(source: string, offset: number): Point {
  const scanned = offset > 0 ? Math.min(Math.ceil(offset), source.length) : 0;
  const newlines = newlineOffsets(source);
  const newlinesBefore = firstIndexNotBefore(newlines.length, (index) => newlines[index] < scanned);
  const lineStart = newlinesBefore === 0 ? 0 : newlines[newlinesBefore - 1] + 1;
  return { line: newlinesBefore + 1, column: scanned - lineStart + 1, offset };
}

export function makePosition(source: string, startOffset: number, endOffset: number): Position {
  return {
    start: offsetToPoint(source, startOffset),
    end: offsetToPoint(source, endOffset),
  };
}

export function deriveFragmentPosition(
  source: string,
  parentNode: Text,
  valueStart: number,
  valueEnd: number,
): Position | undefined {
  if (!source || !parentNode.position || typeof parentNode.position.start?.offset !== 'number') {
    return undefined;
  }
  const parentOff = parentNode.position.start.offset;
  const srcStart = valueOffsetToSourceOffset(source, parentNode, parentOff, valueStart);
  const srcEnd = valueOffsetToSourceOffset(source, parentNode, parentOff, valueEnd);
  return makePosition(source, srcStart, srcEnd);
}

export function valueOffsetAtSourceOffset(
  source: string,
  node: Text,
  sourceOffset: number,
): number | null {
  const start = node.position?.start?.offset;
  if (typeof start !== 'number') return null;
  let srcCursor = start;
  for (let valCursor = 0; valCursor < node.value.length; valCursor++) {
    const continuationEnd =
      valCursor > 0 && node.value[valCursor - 1] === '\n'
        ? containerContinuationEnd(source, srcCursor, node.value[valCursor])
        : null;
    if (continuationEnd !== null) srcCursor = continuationEnd;
    if (srcCursor === sourceOffset) return valCursor;
    if (srcCursor > sourceOffset) return null;
    srcCursor += consumesEscape(source, srcCursor, node.value[valCursor]) ? 2 : 1;
  }
  return null;
}
