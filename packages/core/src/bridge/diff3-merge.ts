/*!
 * Adapted from node-diff3 3.2.1 (https://github.com/bhousel/node-diff3), MIT License.
 * Copyright (c) 2006, 2008 Tony Garnock-Jones, LShift Ltd.; 2019-2026 Bryan Housel.
 * @license MIT
 */

import { alignTokens, type TokenHunk } from './align-tokens.ts';

export type Diff3MergeRegion =
  | { readonly ok: string[]; readonly conflict?: never }
  | {
      readonly ok?: never;
      readonly conflict: {
        readonly a: string[];
        readonly aIndex: number;
        readonly o: string[];
        readonly oIndex: number;
        readonly b: string[];
        readonly bIndex: number;
      };
    };

export function diff3Merge(a: string[], o: string[], b: string[]): Diff3MergeRegion[] {
  return mergeAligned(a, o, b, alignLines(o, a), alignLines(o, b), 'compose-keeping-splits');
}

function allBlank(lines: string[], start: number, end: number) {
  for (let i = start; i < end; i++) {
    if (lines[i] !== '') return false;
  }
  return true;
}

function alignLines(base: string[], side: string[]): TokenHunk[] {
  const changes: TokenHunk[] = [];
  const append = (change: TokenHunk) => {
    const prior = changes.at(-1);
    if (prior && prior.baseEnd === change.baseStart) {
      changes[changes.length - 1] = { ...prior, baseEnd: change.baseEnd, sideEnd: change.sideEnd };
    } else changes.push(change);
  };
  for (const hunk of alignTokens(base, side)) {
    const { baseStart, baseEnd, sideStart, sideEnd } = hunk;
    if (
      sideStart === sideEnd &&
      baseStart - (changes.at(-1)?.baseEnd ?? 0) >= 2 &&
      base[baseEnd] !== '' &&
      allBlank(base, baseStart - 2, baseEnd)
    ) {
      append({
        baseStart: baseStart - 1,
        baseEnd: baseEnd - 1,
        sideStart: sideStart - 1,
        sideEnd: sideEnd - 1,
      });
      continue;
    }
    const k = Math.min(baseEnd - baseStart, sideEnd - sideStart);
    const x = baseStart + k;
    const y = sideStart + k;
    const anchoredRun =
      base[baseEnd] !== '' && baseEnd + 1 < base.length && base[baseEnd + 1] === side[sideEnd + 1];
    if (
      k > 0 &&
      baseEnd < base.length &&
      (x < baseEnd || y < sideEnd) &&
      base[x] === side[y] &&
      !anchoredRun
    ) {
      append({ baseStart, baseEnd: x, sideStart, sideEnd: y });
      append({ baseStart: x + 1, baseEnd: baseEnd + 1, sideStart: y + 1, sideEnd: sideEnd + 1 });
    } else append(hunk);
  }
  return changes;
}

export type TouchingChanges = 'group' | 'compose' | 'compose-keeping-splits';

export function mergeAligned(
  a: string[],
  o: string[],
  b: string[],
  left: TokenHunk[],
  right: TokenHunk[],
  touching: TouchingChanges = 'group',
): Diff3MergeRegion[] {
  const composeTouching = touching !== 'group';
  const results: Diff3MergeRegion[] = [];
  let okBuffer: string[] = [];
  const flushOk = (): void => {
    if (okBuffer.length) results.push({ ok: okBuffer });
    okBuffer = [];
  };

  let ai = 0;
  let bi = 0;
  let offsetA = 0;
  let offsetB = 0;
  let cursor = 0;
  while (ai < left.length || bi < right.length) {
    const start = Math.min(left[ai]?.baseStart ?? o.length, right[bi]?.baseStart ?? o.length);
    while (cursor < start) okBuffer.push(o[cursor++]);
    const aIndex = start + offsetA;
    const bIndex = start + offsetB;
    const firstA = ai;
    const firstB = bi;
    let end = start;
    let last: 'left' | 'right' | undefined;
    const pendingInside = (change: TokenHunk) => {
      const pending = last === 'left' ? left[ai] : right[bi];
      return pending !== undefined && pending.baseStart < change.baseEnd;
    };
    const joins = (change: TokenHunk, writer: 'left' | 'right') =>
      change.baseStart < end ||
      (change.baseStart === end &&
        (!composeTouching ||
          !last ||
          last === writer ||
          (end === start && change.baseEnd === end) ||
          (touching === 'compose-keeping-splits' && pendingInside(change))));
    while (true) {
      const l = left[ai];
      const r = right[bi];
      const takeLeft = l && joins(l, 'left');
      const takeRight = r && joins(r, 'right');
      if (
        takeLeft &&
        (!takeRight ||
          l.baseStart < r.baseStart ||
          (l.baseStart === r.baseStart && l.baseEnd <= r.baseEnd))
      ) {
        offsetA = l.sideEnd - l.baseEnd;
        end = Math.max(end, l.baseEnd);
        ai++;
        last = 'left';
      } else if (takeRight) {
        offsetB = r.sideEnd - r.baseEnd;
        end = Math.max(end, r.baseEnd);
        bi++;
        last = 'right';
      } else break;
    }
    cursor = end;
    const aEnd = end + offsetA;
    const bEnd = end + offsetB;
    if (firstA === ai || firstB === bi) {
      const ours = firstB === bi;
      const side = ours ? a : b;
      let from = ours ? aIndex : bIndex;
      let to = ours ? aEnd : bEnd;
      const width = end - start;
      if (composeTouching && width > 0 && to - from > width) {
        const other = ours ? b : a;
        const edits = ours ? right : left;
        const next = ours ? bi : ai;
        const extra = to - from - width;
        const shared = (insertion: TokenHunk | undefined, at: number) => {
          if (!insertion || insertion.baseStart !== at || insertion.baseEnd !== at) return 0;
          const length = insertion.sideEnd - insertion.sideStart;
          if (length > extra) return 0;
          const offset = at === start ? from : to - length;
          for (let i = 0; i < length; i++) {
            if (side[offset + i] !== other[insertion.sideStart + i]) return 0;
          }
          return length;
        };
        const lead = shared(edits[next - 1], start);
        const trail = shared(edits[next], end);
        if (lead + trail <= to - from) to -= trail;
        from += lead;
      }
      for (let i = from; i < to; i++) okBuffer.push(side[i]);
      continue;
    }
    const ours = a.slice(aIndex, aEnd);
    if (ours.length === bEnd - bIndex && ours.every((line, i) => line === b[bIndex + i])) {
      for (const line of ours) okBuffer.push(line);
      continue;
    }
    flushOk();
    results.push({
      conflict: {
        a: ours,
        aIndex,
        o: o.slice(start, end),
        oIndex: start,
        b: b.slice(bIndex, bEnd),
        bIndex,
      },
    });
  }
  while (cursor < o.length) okBuffer.push(o[cursor++]);
  flushOk();
  return results;
}
