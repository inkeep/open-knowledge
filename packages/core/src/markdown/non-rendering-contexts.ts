import { createCodeFenceTracker } from '../utils/code-fence-tracker.ts';

export interface MaskableLine {
  text: string;
  start: number;
}

interface MaskedText {
  readonly text: string;
  masked: string;
  maskedTo: number;
}

function maskRange(out: MaskedText, start: number, end: number): void {
  out.masked += out.text.slice(out.maskedTo, start) + ' '.repeat(end - start);
  out.maskedTo = end;
}

function maskedResult(out: MaskedText): string {
  return out.masked + out.text.slice(out.maskedTo);
}

function rawTagAt(line: string, start: number): 'pre' | 'code' | null {
  if (line[start] !== '<') return null;
  for (const tag of ['pre', 'code'] as const) {
    if (line.slice(start, start + tag.length + 1).toLowerCase() !== `<${tag}`) continue;
    const boundary = line[start + tag.length + 1];
    if (boundary === '>' || boundary === '/' || boundary === ' ' || boundary === '\t') return tag;
  }
  return null;
}

function htmlTagEnd(line: string, start: number): number | null {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < line.length; i++) {
    const char = line[i];
    if (quote !== null) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '>') {
      return i + 1;
    }
  }
  return null;
}

function rawClosingTagEnd(line: string, start: number, tag: 'pre' | 'code'): number | null {
  const match = new RegExp(`</${tag}\\s*>`, 'i').exec(line.slice(start));
  return match?.index === undefined ? null : start + match.index + match[0].length;
}

function backtickRunEndsByLength(line: string): Map<number, number[]> {
  const endsByLength = new Map<number, number[]>();
  for (const run of line.matchAll(/`+/g)) {
    const length = run[0].length;
    const end = run.index + length;
    const ends = endsByLength.get(length);
    if (ends === undefined) endsByLength.set(length, [end]);
    else ends.push(end);
  }
  return endsByLength;
}

function firstAfter(sorted: readonly number[], after: number): number | null {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (sorted[middle] <= after) low = middle + 1;
    else high = middle;
  }
  return low < sorted.length ? sorted[low] : null;
}

export function inlineCodeEndScanner(line: string): (start: number) => number | null {
  let runEndsByLength: Map<number, number[]> | undefined;
  return (start) => {
    if (line[start] !== '`') return null;
    let openEnd = start + 1;
    while (line[openEnd] === '`') openEnd += 1;
    runEndsByLength ??= backtickRunEndsByLength(line);
    const ends = runEndsByLength.get(openEnd - start);
    return (ends === undefined ? null : firstAfter(ends, openEnd)) ?? openEnd;
  };
}

function forwardSearch(find: (from: number) => number): (from: number) => number {
  let searchedFrom = Number.POSITIVE_INFINITY;
  let found = -1;
  return (from) => {
    if (from < searchedFrom || (found !== -1 && found < from)) {
      found = find(from);
      searchedFrom = from;
    }
    return found;
  };
}

function firstRawTagFrom(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (rawTagAt(text, i) !== null) return i;
  }
  return -1;
}

export function maskNonRenderingContextLines(lines: MaskableLine[]): MaskableLine[] {
  const inFence = createCodeFenceTracker();
  let inComment = false;
  let rawTag: 'pre' | 'code' | null = null;

  return lines.map(({ text, start }) => {
    if (rawTag === null && !inComment) {
      const fenced = inFence(text);
      if (fenced) {
        return { text: ' '.repeat(text.length), start };
      }
    }

    const out: MaskedText = { text, masked: '', maskedTo: 0 };
    const commentStartFrom = forwardSearch((from) => text.indexOf('<!--', from));
    const rawStartFrom = forwardSearch((from) => firstRawTagFrom(text, from));
    const inlineCodeStartFrom = forwardSearch((from) => text.indexOf('`', from));
    const inlineCodeEndAt = inlineCodeEndScanner(text);
    let cursor = 0;
    while (cursor < text.length) {
      if (inComment) {
        const close = text.indexOf('-->', cursor);
        const end = close < 0 ? text.length : close + 3;
        maskRange(out, cursor, end);
        cursor = end;
        if (close < 0) break;
        inComment = false;
        continue;
      }
      if (rawTag !== null) {
        const end = rawClosingTagEnd(text, cursor, rawTag);
        maskRange(out, cursor, end ?? text.length);
        if (end === null) break;
        cursor = end;
        rawTag = null;
        continue;
      }

      const commentStart = commentStartFrom(cursor);
      const rawStart = rawStartFrom(cursor);
      const nextRawTag = rawStart < 0 ? null : rawTagAt(text, rawStart);
      const inlineCodeStart = inlineCodeStartFrom(cursor);
      const firstHtmlStart =
        commentStart < 0
          ? rawStart
          : rawStart < 0
            ? commentStart
            : Math.min(commentStart, rawStart);
      if (inlineCodeStart >= 0 && (firstHtmlStart < 0 || inlineCodeStart < firstHtmlStart)) {
        cursor = inlineCodeEndAt(inlineCodeStart) ?? inlineCodeStart + 1;
        continue;
      }
      if (commentStart < 0 && rawStart < 0) break;
      if (commentStart >= 0 && (rawStart < 0 || commentStart < rawStart)) {
        const close = text.indexOf('-->', commentStart + 4);
        const end = close < 0 ? text.length : close + 3;
        maskRange(out, commentStart, end);
        cursor = end;
        inComment = close < 0;
        if (inComment) break;
        continue;
      }

      const openEnd = htmlTagEnd(text, rawStart);
      if (openEnd === null || nextRawTag === null) break;
      const closeEnd = rawClosingTagEnd(text, openEnd, nextRawTag);
      const end = closeEnd ?? text.length;
      maskRange(out, rawStart, end);
      cursor = end;
      rawTag = closeEnd === null ? nextRawTag : null;
      if (rawTag !== null) break;
    }
    return { text: maskedResult(out), start };
  });
}

export function maskNonRenderingContexts(source: string): string {
  const lines: MaskableLine[] = [];
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\n') {
      lines.push({ text: source.slice(start, i), start });
      start = i + 1;
    } else if (ch === '\r') {
      lines.push({ text: source.slice(start, i), start });
      if (source[i + 1] === '\n') i += 1;
      start = i + 1;
    }
  }
  lines.push({ text: source.slice(start), start });

  const masked = maskNonRenderingContextLines(lines);
  let out = '';
  let copiedTo = 0;
  for (const [index, line] of masked.entries()) {
    if (line.text === lines[index].text) continue;
    out += source.slice(copiedTo, line.start) + line.text;
    copiedTo = line.start + line.text.length;
  }
  return out + source.slice(copiedTo);
}

export function isNonRenderingRange(
  source: string,
  maskedSource: string,
  start: number,
  end: number,
): boolean {
  if (end <= start) return false;
  const original = source.slice(start, end);
  if (original.trim().length === 0) return false;
  return maskedSource.slice(start, end).trim().length === 0;
}
