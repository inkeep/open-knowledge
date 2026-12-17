import { decodeInlineWhitespaceNumericCharRef } from '../markdown/whitespace-char-ref.ts';

export interface PassageMatch {
  readonly start: number;
  readonly end: number;
}

export interface PassageMatchOptions {
  readonly syntaxIn: 'haystack' | 'needle';
}

const INLINE_SYNTAX = new Set(['*', '_', '`', '~', '\\', '$']);

const HIGHLIGHT_DELIM = /^={2,}/;

const AUTOLINK = /^<(?:[A-Za-z][A-Za-z0-9+.-]*:[^<>\s]*|[^\s<>@]+@[^\s<>]+)>/;

const AUTOLINK_WINDOW = 512;

function opensAutolink(text: string, i: number): boolean {
  return AUTOLINK.test(text.slice(i, i + AUTOLINK_WINDOW));
}

function closesAutolink(text: string, i: number): boolean {
  const base = Math.max(0, i - AUTOLINK_WINDOW);
  const open = base + text.slice(base, i).lastIndexOf('<');
  if (open < base) return false;
  return AUTOLINK.exec(text.slice(open, i + 1))?.[0].length === i + 1 - open;
}

const HTML_TAG = /^<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^>]*?)?\/?>/;

const HTML_TAG_WINDOW = 512;

const IMAGE_BANG = /^!(?=\[)/;

const FOOTNOTE_HEAD = /^\[\^/;

const REFERENCE_TAIL = /^\]\[[^\]]*\]/;

const WIKI_ALIAS_HEAD = /^\[\[[^\][|]*\|/;

const WIKI_ANCHOR_TAIL = /^#[^\][|]*(?=\]\])/;

const BRACKET_WINDOW = 512;

const LINK_TAIL = /^\]\([^)]*\)/;

const LINK_TAIL_WINDOW = 512;

const BLOCK_MARKER = /^(?:#{1,6}[ \t]+|>[ \t]?|(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)/;

const BLOCK_MARKER_WINDOW = 32;

const TABLE_PIPE = '|';

const INVISIBLE_LINE = /^(?:`{3,}[^`\n]*|~{3,}[^\n]*)$/;

const INVISIBLE_RULE_LINE = /^(?:(?:[-*_][ \t]*){3,}|=+[ \t]*|[|\-: \t]*-[|\-: \t]*)$/;

const INVISIBLE_LINE_WINDOW = 1024;

function invisibleLineRunAt(text: string, i: number): number {
  const brk = text.indexOf('\n', i);
  let end = brk === -1 ? text.length : brk;
  if (end > i && text[end - 1] === '\r') end -= 1;
  if (end - i > INVISIBLE_LINE_WINDOW) return 0;
  const line = text.slice(i, end);
  if (line.length === 0) return 0;
  if (!INVISIBLE_LINE.test(line) && !INVISIBLE_RULE_LINE.test(line)) return 0;
  return line.length;
}

const NUMERIC_CHAR_REF_TOKEN = /&#(?:x[0-9A-Fa-f]+|X[0-9A-Fa-f]+|[0-9]+);/y;

function renderedCharRefRunAt(
  text: string,
  i: number,
): { length: number; rendered: string } | null {
  if (text[i] !== '&') return null;
  let end = i;
  let rendered = '';
  for (;;) {
    NUMERIC_CHAR_REF_TOKEN.lastIndex = end;
    const token = NUMERIC_CHAR_REF_TOKEN.exec(text)?.[0];
    if (token === undefined) break;
    const char = decodeInlineWhitespaceNumericCharRef(token);
    if (char === null) break;
    rendered += char;
    end += token.length;
  }
  return end === i ? null : { length: end - i, rendered };
}

function isSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';
}

function isLineStart(text: string, i: number): boolean {
  for (let k = i - 1; k >= 0; k -= 1) {
    const ch = text[k];
    if (ch === '\n') return true;
    if (ch !== ' ' && ch !== '\t') return false;
  }
  return true;
}

function syntaxRunAt(text: string, i: number): number {
  const ch = text[i];
  if (ch === undefined) return 0;
  if (isLineStart(text, i)) {
    const line = invisibleLineRunAt(text, i);
    if (line > 0) return line;
  }
  if (ch === TABLE_PIPE) return 1;
  if (ch === '<') {
    const tag = HTML_TAG.exec(text.slice(i, i + HTML_TAG_WINDOW))?.[0].length;
    if (tag !== undefined) return tag;
    return opensAutolink(text, i) ? 1 : 0;
  }
  if (ch === '>' && closesAutolink(text, i)) return 1;
  if (ch === '=') {
    const highlight = HIGHLIGHT_DELIM.exec(text.slice(i, i + 3))?.[0].length;
    if (highlight !== undefined) return highlight;
  }
  if (ch === '!') return IMAGE_BANG.test(text.slice(i, i + 2)) ? 1 : 0;
  if (INLINE_SYNTAX.has(ch)) return 1;
  if (ch === '[') {
    const window = text.slice(i, i + BRACKET_WINDOW);
    const alias = WIKI_ALIAS_HEAD.exec(window)?.[0].length;
    if (alias !== undefined) return alias;
    if (FOOTNOTE_HEAD.test(window)) return 2;
    return 1;
  }
  if (ch === '#') {
    const anchor = WIKI_ANCHOR_TAIL.exec(text.slice(i, i + BRACKET_WINDOW))?.[0].length;
    if (anchor !== undefined) return anchor;
  }
  if (ch === ']') {
    if (text[i + 1] === ']') return 2;
    const window = text.slice(i, i + Math.max(LINK_TAIL_WINDOW, BRACKET_WINDOW));
    const inline = LINK_TAIL.exec(window)?.[0].length;
    if (inline !== undefined) return inline;
    const reference = REFERENCE_TAIL.exec(window)?.[0].length;
    if (reference !== undefined) return reference;
    return 1;
  }
  if (!isLineStart(text, i)) return 0;
  return BLOCK_MARKER.exec(text.slice(i, i + BLOCK_MARKER_WINDOW))?.[0].length ?? 0;
}

function quoteWhitespaceSkips(needle: string, stopAt: string): Int32Array {
  const skips = new Int32Array(needle.length + 1);
  skips[needle.length] = needle.length;
  for (let i = needle.length - 1; i >= 0; i -= 1) {
    const ch = needle[i] as string;
    skips[i] = isSpace(ch) && ch !== stopAt ? (skips[i + 1] as number) : i;
  }
  return skips;
}

interface CompactText {
  readonly raw: string;
  readonly text: string;
  readonly offsets: Int32Array;
  suffixes?: ReturnType<typeof suffixOrder>;
}

function compact(raw: string): CompactText {
  const offsets = new Int32Array(raw.length + 1);
  let count = 0;
  for (let i = 0; i < raw.length; i++) {
    if (!isSpace(raw[i])) offsets[count++] = i;
  }
  offsets[count] = raw.length;
  return { raw, text: raw.replace(/[ \t\n\r\f\v]+/g, ''), offsets };
}

export function literalPassages(
  haystack: string,
  needle: string,
  limit = Number.POSITIVE_INFINITY,
): PassageMatch[] {
  const hits: PassageMatch[] = [];
  if (
    !needle.length ||
    needle.length > haystack.length ||
    !haystack.includes(needle[needle.length - 1])
  )
    return hits;
  const fallback = new Int32Array(needle.length);
  let matched = 0;
  for (let i = 1; i < needle.length; i++) {
    while (matched && needle[i] !== needle[matched]) matched = fallback[matched - 1];
    if (needle[i] === needle[matched]) matched++;
    fallback[i] = matched;
  }
  matched = 0;
  for (let i = 0; i < haystack.length; i++) {
    if (!matched) {
      i = haystack.indexOf(needle[0], i);
      if (i < 0) break;
    }
    while (matched && haystack[i] !== needle[matched]) matched = fallback[matched - 1];
    if (haystack[i] === needle[matched]) matched++;
    if (matched === needle.length) {
      hits.push({ start: i + 1 - matched, end: i + 1 });
      if (hits.length === limit) break;
      matched = fallback[matched - 1];
    }
  }
  return hits;
}

function prefixLengths(text: string, pattern: string): Int32Array {
  const lengths = new Int32Array(text.length);
  const prefix = text === pattern ? lengths : prefixLengths(pattern, pattern);
  let left = 0;
  let right = 0;
  for (let i = prefix === lengths ? 1 : 0; i < text.length; i++) {
    let length = i < right ? Math.min(right - i, prefix[i - left]) : 0;
    while (length < pattern.length && text[i + length] === pattern[length]) length++;
    lengths[i] = length;
    if (i + length > right) {
      left = i;
      right = i + length;
    }
  }
  if (prefix === lengths) lengths[0] = pattern.length;
  return lengths;
}

function indexRefs(source: CompactText) {
  const end = new Int32Array(source.text.length + 1);
  const spaces = new Int32Array(source.text.length + 1);
  for (let i = source.text.length - 1; i >= 0; i--) {
    if (source.text[i] !== '&') continue;
    NUMERIC_CHAR_REF_TOKEN.lastIndex = source.offsets[i];
    const token = NUMERIC_CHAR_REF_TOKEN.exec(source.raw)?.[0];
    if (token === undefined) continue;
    const char = decodeInlineWhitespaceNumericCharRef(token);
    if (char === null) continue;
    const next = i + token.length;
    const adjacent = source.offsets[next] === source.offsets[i] + token.length;
    end[i] = adjacent && end[next] ? end[next] : next;
    spaces[i] = (adjacent ? spaces[next] : 0) + (isSpace(char) ? 0 : 1);
  }
  return { end, spaces };
}

function syntaxIndex(source: CompactText) {
  const skips = new Int32Array(source.text.length + 1);
  const delimiters = new Set<string>();
  const refs = indexRefs(source);
  for (let i = 0; i < source.text.length; i++) {
    const length = syntaxRunAt(source.raw, source.offsets[i]);
    if (length) {
      let next = i + 1;
      while (source.offsets[next] < source.offsets[i] + length) next++;
      skips[i] = next;
    } else if (refs.end[i] && !refs.spaces[i]) {
      skips[i] = refs.end[i];
    } else continue;
    delimiters.add(source.text[i]);
  }
  const jumps = new Map<string, Int32Array>();
  function skip(from: number, target: string): number {
    if (!skips[from]) return from;
    const key = delimiters.has(target) ? target : '';
    let jump = jumps.get(key);
    if (jump === undefined) {
      jump = new Int32Array(skips.length);
      jump[source.text.length] = source.text.length;
      for (let i = source.text.length - 1; i >= 0; i--) {
        if (!skips[i] || source.text[i] === key) jump[i] = i;
        else {
          const next = jump[skips[i]];
          jump[i] = refs.end[i] ? -Math.abs(next) : next;
        }
      }
      jumps.set(key, jump);
    }
    return jump[from];
  }
  return { skip, skips, delimiters, ...refs };
}

function literalProjection(
  source: CompactText,
  other: CompactText,
  syntax: ReturnType<typeof syntaxIndex>,
  inPage: boolean,
): CompactText | null {
  if (syntax.end.some(Boolean)) return null;
  if (!syntax.delimiters.size) return source;
  for (const ch of syntax.delimiters) if (other.text.includes(ch)) return null;
  const units: string[] = [];
  const offsets = new Int32Array(source.text.length + 1);
  for (let i = 0; i < source.text.length; ) {
    const next = syntax.skips[i];
    if (next) {
      if (inPage && next !== i + 1) return null;
      i = next;
    } else {
      offsets[units.length] = source.offsets[i];
      units.push(source.text[i++]);
    }
  }
  offsets[units.length] = source.raw.length;
  return { raw: source.raw, text: units.join(''), offsets };
}

function suffixOrder(text: string, syntax?: ReturnType<typeof syntaxIndex>) {
  const size = text.length;
  const alphabet = new Map<string, number>();
  let rank = new Int32Array(size);
  for (let i = 0; i < size; i++) {
    let key = text[i];
    if (syntax?.skips[i]) key += `:${syntax.skips[i] - i}`;
    if (syntax?.end[i]) key += `&${syntax.end[i] - i}:${syntax.spaces[i]}`;
    let id = alphabet.get(key);
    if (id === undefined) {
      id = alphabet.size + 1;
      alphabet.set(key, id);
    }
    rank[i] = id;
  }
  const symbols = rank.slice();
  const order = new Int32Array(size);
  const bySecond = new Int32Array(size);
  const counts = new Int32Array(size + 1);
  let next = new Int32Array(size);
  for (let width = 0; width < size; width = width === 0 ? 1 : width * 2) {
    for (let i = 0; i < width; i++) bySecond[i] = size - width + i;
    let at = width;
    for (let i = 0; i < size; i++) {
      if (!width) bySecond[i] = i;
      else if (order[i] >= width) bySecond[at++] = order[i] - width;
    }
    counts.fill(0);
    for (const r of rank) counts[r]++;
    for (let i = 1; i <= size; i++) counts[i] += counts[i - 1];
    for (let i = size - 1; i >= 0; i--) {
      const pos = bySecond[i];
      order[--counts[rank[pos]]] = pos;
    }
    let distinct = 1;
    next[order[0]] = distinct;
    for (let i = 1; i < size; i++) {
      const a = order[i - 1];
      const b = order[i];
      if (rank[a] !== rank[b] || rank[a + width] !== rank[b + width]) distinct++;
      next[b] = distinct;
    }
    [rank, next] = [next, rank];
    if (distinct === size) break;
  }
  const common = new Int32Array(size);
  let length = 0;
  for (let i = 0; i < size; i++) {
    const r = rank[i] - 1;
    if (r === 0) {
      length = 0;
      continue;
    }
    const j = order[r - 1];
    while (i + length < size && j + length < size && symbols[i + length] === symbols[j + length])
      length++;
    common[r] = length;
    if (length) length--;
  }
  return { order, common };
}

function matchPassages(
  page: CompactText,
  needle: string,
  { syntaxIn }: PassageMatchOptions,
): PassageMatch[] {
  const out: PassageMatch[] = [];
  if (!needle.length) return out;
  const quote = compact(needle);
  const inPage = syntaxIn === 'haystack';
  const source = inPage ? page : quote;
  const other = inPage ? quote : page;
  const syntax = syntaxIndex(source);
  if (
    !inPage &&
    quote.text.length &&
    !syntax.skips[0] &&
    !syntax.end[0] &&
    !page.text.includes(quote.text[0])
  )
    return out;

  const whitespace = new Map<string, Int32Array>();
  const trailingEnds = new Map<string, number>();
  function coveredEnd(hi: number, ni: number): number {
    if (!isSpace(page.raw[hi]) || !isSpace(needle[ni])) return hi;
    const key = `${hi}:${ni}`;
    const cached = trailingEnds.get(key);
    if (cached !== undefined) return cached;
    while (isSpace(page.raw[hi]) && isSpace(needle[ni])) {
      const ch = page.raw[hi];
      let skips = whitespace.get(ch);
      if (skips === undefined) {
        skips = quoteWhitespaceSkips(needle, ch);
        whitespace.set(ch, skips);
      }
      ni = skips[ni];
      if (needle[ni] !== ch) break;
      hi++;
      ni++;
    }
    trailingEnds.set(key, hi);
    return hi;
  }
  const projection = literalProjection(source, other, syntax, inPage);
  if (quote.text.length && projection?.text.length) {
    const body = inPage ? projection : page;
    const pattern = inPage ? quote : projection;
    const last = pattern.offsets[pattern.text.length - 1];
    const needsLookahead = last !== quote.offsets[quote.text.length - 1];
    for (const hit of literalPassages(body.text, pattern.text)) {
      if (needsLookahead && hit.end === body.text.length) continue;
      out.push({
        start: body.offsets[hit.start],
        end: coveredEnd(body.offsets[hit.end - 1] + 1, last + 1),
      });
    }
    return out;
  }
  const prefix = prefixLengths(page.text, quote.text);
  let nbsp: Int32Array | undefined;
  const size = page.text.length;
  let budget = (size + quote.text.length) * (page.suffixes ? 2 : 32 - Math.clz32(size));
  let suffixes: ReturnType<typeof suffixOrder> | undefined;
  let traceH = new Int32Array(0);
  let traceN = new Int32Array(0);
  const ends = new Int32Array(size);
  let depth = 0;
  for (let r = 0; r < size; r++) {
    if (!suffixes && budget < 0) {
      page.suffixes ??= suffixOrder(page.text, inPage ? syntax : undefined);
      suffixes = page.suffixes;
      traceH = new Int32Array(size + 1);
      traceN = new Int32Array(size + 1);
      r = 0;
    }
    const start = suffixes ? suffixes.order[r] : r;
    if (suffixes) {
      while (depth && traceH[depth] > suffixes.common[r]) depth--;
    }
    if (inPage && page.text[start] !== needle[0] && (syntax.skips[start] || syntax.end[start]))
      continue;
    let n = suffixes ? traceN[depth] : prefix[start];
    let h = start + (suffixes ? traceH[depth] : n);
    let covered = n ? page.offsets[h - 1] + 1 : page.offsets[start];
    let after = n ? quote.offsets[n - 1] + 1 : 0;
    while (h < page.text.length && n < quote.text.length) {
      budget--;
      if (page.text[h] === quote.text[n]) {
        covered = page.offsets[h++] + 1;
        after = quote.offsets[n++] + 1;
      } else {
        const i = inPage ? h : n;
        const j = inPage ? n : h;
        const next = syntax.skip(i, other.text[j]);
        if (next !== i) {
          if (inPage) h = Math.abs(next);
          else {
            n = Math.abs(next);
            if (next < 0) covered = page.offsets[h];
          }
        } else {
          const end = syntax.end[i];
          if (!end) break;
          const count = syntax.spaces[i];
          if (count) {
            if (!nbsp) {
              nbsp = new Int32Array(other.text.length + 1);
              for (let k = other.text.length - 1; k >= 0; k--) {
                if (other.text[k] === '\u00a0') nbsp[k] = 1 + nbsp[k + 1];
              }
            }
            if (nbsp[j] < count) break;
          }
          h = inPage ? end : h + count;
          n = inPage ? n + count : end;
          covered = inPage || count ? page.offsets[h - 1] + 1 : page.offsets[h];
          after = !inPage || count ? quote.offsets[n - 1] + 1 : quote.offsets[n];
        }
      }
      if (suffixes && h - start > traceH[depth]) {
        depth++;
        traceH[depth] = h - start;
        traceN[depth] = n;
      }
    }
    if (n === quote.text.length) ends[start] = coveredEnd(covered, after) + 1;
  }
  for (let start = 0; start < size; start++) {
    if (ends[start]) out.push({ start: page.offsets[start], end: ends[start] - 1 });
  }
  return out;
}

function contextIndex(page: CompactText) {
  const rank = new Int32Array(page.raw.length + 1);
  let count = 0;
  for (let i = 0; i < page.raw.length; i++) {
    if (page.offsets[count] === i) count++;
    rank[i + 1] = count;
  }
  const reversed = page.text.split('').reverse().join('');
  return ({ prefix, suffix }: { prefix: string; suffix: string }) => {
    const left = prefix.length * CONTEXT_WINDOW_FACTOR + CONTEXT_WINDOW_FLOOR;
    const right = suffix.length * CONTEXT_WINDOW_FACTOR + CONTEXT_WINDOW_FLOOR;
    const size = page.text.length;
    const before = prefix.length
      ? prefixLengths(
          reversed,
          condense(prefix, 0, prefix.length, true).split('').reverse().join(''),
        )
      : null;
    const after = suffix.length
      ? prefixLengths(page.text, condense(suffix, 0, suffix.length, true))
      : null;
    return ({ start, end }: PassageMatch) => {
      let score = 0;
      if (before && rank[start] > 0)
        score += Math.min(
          before[size - rank[start]],
          rank[start] - rank[Math.max(0, start - left)],
        );
      if (after && rank[end] < size)
        score += Math.min(
          after[rank[end]],
          rank[Math.min(page.raw.length, end + right)] - rank[end],
        );
      return score;
    };
  };
}

export function createPassageSearch(text: string) {
  let page: CompactText | undefined;
  let indexedScore: ReturnType<typeof contextIndex> | undefined;
  return {
    find(needle: string) {
      page ??= compact(text);
      return matchPassages(page, needle, { syntaxIn: 'needle' });
    },
    scorer(context: { prefix: string; suffix: string }, hits: number) {
      const window =
        (context.prefix.length + context.suffix.length) * CONTEXT_WINDOW_FACTOR +
        2 * CONTEXT_WINDOW_FLOOR;
      if (hits * window <= text.length)
        return (hit: PassageMatch) =>
          contextMatchScore(text, hit, context, { syntaxIn: 'none', syntaxInContext: true });
      page ??= compact(text);
      indexedScore ??= contextIndex(page);
      return indexedScore(context);
    },
  };
}

export function findAllPassages(
  haystack: string,
  needle: string,
  options: PassageMatchOptions,
): PassageMatch[] {
  return matchPassages(compact(haystack), needle, options);
}

export function findPassage(
  haystack: string,
  needle: string,
  options: PassageMatchOptions,
): PassageMatch | null {
  return findAllPassages(haystack, needle, options)[0] ?? null;
}

export interface ContextMatchOptions {
  readonly syntaxIn: 'haystack' | 'none';
  readonly syntaxInContext?: boolean;
}

const CONTEXT_WINDOW_FACTOR = 8;
const CONTEXT_WINDOW_FLOOR = 64;

function condense(text: string, from: number, to: number, syntax: boolean): string {
  let out = '';
  let i = Math.max(0, from);
  const end = Math.min(text.length, to);
  while (i < end) {
    const ch = text[i] as string;
    if (isSpace(ch)) {
      i += 1;
      continue;
    }
    if (syntax) {
      const run = syntaxRunAt(text, i);
      if (run > 0) {
        i += run;
        continue;
      }
      const decoded = renderedCharRefRunAt(text, i);
      if (decoded !== null) {
        for (const ch of decoded.rendered) {
          if (!isSpace(ch)) out += ch;
        }
        i += decoded.length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function commonSuffixLen(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[a.length - 1 - i] === b[b.length - 1 - i]) i += 1;
  return i;
}

function commonPrefixLen(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i += 1;
  return i;
}

export function contextMatchScore(
  text: string,
  span: { readonly start: number; readonly end: number },
  context: { readonly prefix?: string; readonly suffix?: string },
  { syntaxIn, syntaxInContext = false }: ContextMatchOptions,
): number {
  const prefix = context.prefix ?? '';
  const suffix = context.suffix ?? '';
  const syntax = syntaxIn === 'haystack';
  let score = 0;
  if (prefix.length > 0) {
    const window = prefix.length * CONTEXT_WINDOW_FACTOR + CONTEXT_WINDOW_FLOOR;
    score += commonSuffixLen(
      condense(prefix, 0, prefix.length, syntaxInContext),
      condense(text, span.start - window, span.start, syntax),
    );
  }
  if (suffix.length > 0) {
    const window = suffix.length * CONTEXT_WINDOW_FACTOR + CONTEXT_WINDOW_FLOOR;
    score += commonPrefixLen(
      condense(suffix, 0, suffix.length, syntaxInContext),
      condense(text, span.end, span.end + window, syntax),
    );
  }
  return score;
}

export function contextEvidenceFloor(
  context: {
    readonly prefix?: string;
    readonly suffix?: string;
  },
  {
    syntaxInContext = false,
    cap = 8,
  }: { readonly syntaxInContext?: boolean; readonly cap?: number } = {},
): number {
  const available =
    condense(context.prefix ?? '', 0, Number.POSITIVE_INFINITY, syntaxInContext).length +
    condense(context.suffix ?? '', 0, Number.POSITIVE_INFINITY, syntaxInContext).length;
  return Math.min(cap, available);
}

export function rewriteCeiling(quoteLength: number): number {
  const MAX_GROWTH = 4;
  const GROWTH_FLOOR = 64;
  return Math.max(quoteLength * MAX_GROWTH, quoteLength + GROWTH_FLOOR);
}
