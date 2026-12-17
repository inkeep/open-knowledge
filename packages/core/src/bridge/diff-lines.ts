import DiffMatchPatch from 'diff-match-patch';

import { alignTokens } from './align-tokens.ts';

const dmp = new DiffMatchPatch();
dmp.Diff_Timeout = Number.POSITIVE_INFINITY;
const LINE_TOKEN_LIMIT = 2048;

export interface DiffChange {
  value: string;
  added?: boolean;
  removed?: boolean;
}

function linesOf(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    if (newline < 0) {
      lines.push(text.slice(start));
      break;
    }
    lines.push(text.slice(start, newline + 1));
    start = newline + 1;
  }
  return lines;
}

function diffLongLines(before: string[], after: string[]): DiffChange[] {
  const changes: DiffChange[] = [];
  let cursor = 0;
  for (const { baseStart, baseEnd, sideStart, sideEnd } of alignTokens(before, after)) {
    if (cursor < baseStart) changes.push({ value: before.slice(cursor, baseStart).join('') });
    if (baseStart < baseEnd)
      changes.push({ value: before.slice(baseStart, baseEnd).join(''), removed: true });
    if (sideStart < sideEnd)
      changes.push({ value: after.slice(sideStart, sideEnd).join(''), added: true });
    cursor = baseEnd;
  }
  if (cursor < before.length) changes.push({ value: before.slice(cursor).join('') });
  return changes;
}

export function diffLinesFast(oldStr: string, newStr: string): DiffChange[] {
  if (oldStr === newStr) return [{ value: oldStr }];

  const before = linesOf(oldStr);
  const after = linesOf(newStr);
  if (before.length + after.length > LINE_TOKEN_LIMIT) return diffLongLines(before, after);

  const { chars1, chars2, lineArray } = dmp.diff_linesToChars_(oldStr, newStr);
  const diffs = dmp.diff_main(chars1, chars2, false);
  dmp.diff_charsToLines_(diffs, lineArray);

  const result: DiffChange[] = [];
  for (const [op, text] of diffs) {
    if (text.length === 0) continue;
    const prev = result[result.length - 1];
    const removed = op === DiffMatchPatch.DIFF_DELETE;
    const added = op === DiffMatchPatch.DIFF_INSERT;
    if (prev && Boolean(prev.removed) === removed && Boolean(prev.added) === added) {
      prev.value += text;
      continue;
    }
    if (removed) {
      result.push({ value: text, removed: true });
    } else if (added) {
      result.push({ value: text, added: true });
    } else {
      result.push({ value: text });
    }
  }

  return result;
}
