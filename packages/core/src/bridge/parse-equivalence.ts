import { stripFrontmatter } from '../extensions/frontmatter.ts';
import { splitDocumentHeadBom } from '../markdown/doc-edge-blank-runs.ts';
import { trimTrailingSpacesAndTabs } from '../markdown/strip-trailing-edge.ts';
import { spellLineEndings } from './line-endings.ts';
import type { BridgeToleranceClass } from './normalize.ts';
import { isSubsequence } from './subsequence.ts';

export const PARSE_EQUIVALENCE_TOLERANCE = 'parse-equivalence' as const;

export type BridgeToleranceSignal = BridgeToleranceClass | typeof PARSE_EQUIVALENCE_TOLERANCE;

function comparableBody(body: string): string {
  return stripDocBoundary(stripTrailingLineWhitespace(spellLineEndings(body, '\n')));
}

function leadingFeffRun(text: string): string {
  let end = 0;
  while (text.charCodeAt(end) === 0xfeff) end++;
  return text.slice(0, end);
}

function stripDocBoundary(body: string): string {
  return body.replace(/^\n+/, '').replace(/(?<!\n)\n+$/, '');
}

const LINE_TERMINATOR_RE = /([\n\r\u2028\u2029])/;

function stripTrailingLineWhitespace(body: string): string {
  return body.split(LINE_TERMINATOR_RE).map(trimTrailingSpacesAndTabs).join('');
}

export type MarkupSpan = readonly [start: number, end: number];

export const MARK_KINDS = ['emphasis', 'strong', 'delete'] as const;

export type MarkKind = (typeof MARK_KINDS)[number];

export interface RespelledMarkup {
  readonly source: string;
  readonly markDelimiters: readonly MarkupSpan[];
  readonly blankQuoteLines: readonly MarkupSpan[];
  readonly listNumberZeros: readonly MarkupSpan[];
  readonly markedText: Readonly<Record<MarkKind, string>>;
}

export type RespelledMarkupReader = (body: string) => RespelledMarkup | undefined;

export function nonWhitespaceSkeleton(text: string): string {
  return text.replace(/\s+/g, '');
}

function skeletonWithout(text: string, spans: readonly MarkupSpan[]): string {
  const kept: string[] = [];
  let cursor = 0;
  for (const [start, end] of [...spans].sort((a, b) => a[0] - b[0])) {
    if (start > cursor) kept.push(text.slice(cursor, start));
    cursor = Math.max(cursor, end);
  }
  kept.push(text.slice(cursor));
  return nonWhitespaceSkeleton(kept.join(''));
}

function isPreparedFrom(markup: RespelledMarkup, body: string): boolean {
  return nonWhitespaceSkeleton(markup.source) === nonWhitespaceSkeleton(body);
}

const MAX_CANONICAL_GROWTH = 2;

function marksTheSameText(left: RespelledMarkup, right: RespelledMarkup): boolean {
  return MARK_KINDS.every((kind) => left.markedText[kind] === right.markedText[kind]);
}

const MARKER_LINE_ZEROS_RE =
  /^([ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*)0+(?=\d{1,8}[.)](?:[ \t]|$))/gm;

function keepsTextPastMarkerZeros(sourceBody: string, canonicalSkeleton: string): boolean {
  const withoutZeros = sourceBody.replace(MARKER_LINE_ZEROS_RE, '$1');
  return (
    withoutZeros !== sourceBody &&
    isSubsequence(nonWhitespaceSkeleton(withoutZeros), canonicalSkeleton)
  );
}

function keepsTextPastRespelledMarkup(
  sourceBody: string,
  canonicalBody: string,
  readRespelledMarkup: RespelledMarkupReader,
): boolean {
  const canonicalSkeleton = nonWhitespaceSkeleton(canonicalBody);
  const source = readRespelledMarkup(sourceBody);
  if (source === undefined) return keepsTextPastMarkerZeros(sourceBody, canonicalSkeleton);
  if (!isPreparedFrom(source, sourceBody)) return false;
  const exempt = [...source.markDelimiters, ...source.blankQuoteLines, ...source.listNumberZeros];
  if (exempt.length === 0) return false;
  const needle = skeletonWithout(source.source, exempt);
  if (!isSubsequence(needle, canonicalSkeleton)) return false;
  if (source.markDelimiters.length === 0 && source.blankQuoteLines.length === 0) return true;
  if (canonicalBody.length > MAX_CANONICAL_GROWTH * sourceBody.length) return false;
  const canonical = readRespelledMarkup(canonicalBody);
  if (canonical === undefined || !isPreparedFrom(canonical, canonicalBody)) return false;
  if (source.markDelimiters.length > 0 && !marksTheSameText(source, canonical)) return false;
  return (
    source.blankQuoteLines.length === 0 ||
    isSubsequence(needle, skeletonWithout(canonical.source, canonical.blankQuoteLines))
  );
}

const MAX_WARNED_ERRORS_PER_STEP = 8;
const warnedErrors = new Map<string, Set<string>>();

function warnOnce(step: string, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  const warned = warnedErrors.get(step) ?? new Set<string>();
  warnedErrors.set(step, warned);
  if (warned.size >= MAX_WARNED_ERRORS_PER_STEP || warned.has(message)) return;
  warned.add(message);
  console.warn(`[parse-equivalence] ${step} threw; treating as not equivalent:`, message);
}

export function isParseEquivalentBridge(
  left: string,
  right: string,
  canonicalizeBody: (body: string) => string,
  readRespelledMarkup: RespelledMarkupReader,
): boolean {
  const leftSplit = stripFrontmatter(left);
  const rightSplit = stripFrontmatter(right);
  if (leftSplit.frontmatter !== rightSplit.frontmatter) return false;
  if (leftSplit.body === rightSplit.body) return true;
  let canonicalLeftBody: string;
  try {
    canonicalLeftBody = canonicalizeBody(leftSplit.body);
  } catch (err) {
    warnOnce('canonicalizeBody', err);
    return false;
  }
  const renderedBody = comparableBody(rightSplit.body);
  if (comparableBody(canonicalLeftBody) !== renderedBody) {
    const leftHead = splitDocumentHeadBom(left);
    if (
      leftSplit.frontmatter !== '' ||
      !leftHead.hadBom ||
      !renderedBody.startsWith(leadingFeffRun(leftHead.source)) ||
      comparableBody(splitDocumentHeadBom(canonicalLeftBody).source) !== renderedBody
    ) {
      return false;
    }
  }
  if (
    isSubsequence(nonWhitespaceSkeleton(leftSplit.body), nonWhitespaceSkeleton(canonicalLeftBody))
  ) {
    return true;
  }
  try {
    return keepsTextPastRespelledMarkup(leftSplit.body, canonicalLeftBody, readRespelledMarkup);
  } catch (err) {
    warnOnce('readRespelledMarkup', err);
    return false;
  }
}
