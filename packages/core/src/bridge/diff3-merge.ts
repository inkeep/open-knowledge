/*!
 * Adapted from node-diff3 3.2.1 (https://github.com/bhousel/node-diff3), MIT License.
 * Copyright (c) 2006, 2008 Tony Garnock-Jones, LShift Ltd.; 2019-2026 Bryan Housel.
 * @license MIT
 */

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

interface LcsCandidate {
  readonly buffer1index: number;
  readonly buffer2index: number;
  readonly chain: LcsCandidate | null;
}

interface DiffHunk {
  readonly buffer1Start: number;
  readonly buffer1Length: number;
  readonly buffer2Start: number;
  readonly buffer2Length: number;
}

type Side = 'a' | 'b';

interface SideHunk {
  readonly side: Side;
  readonly oStart: number;
  readonly oLength: number;
  readonly sideStart: number;
  readonly sideLength: number;
}

type MergeRegion =
  | { readonly stable: true; readonly content: string[] }
  | {
      readonly stable: false;
      readonly aStart: number;
      readonly aContent: string[];
      readonly oStart: number;
      readonly oContent: string[];
      readonly bStart: number;
      readonly bContent: string[];
    };

function lastCandidateBefore(
  candidates: readonly LcsCandidate[],
  from: number,
  buffer2index: number,
): number {
  let low = from;
  let high = candidates.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (candidates[mid].buffer2index < buffer2index) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

function longestCommonSubsequence(
  buffer1: readonly string[],
  buffer2: readonly string[],
): LcsCandidate {
  const equivalenceClasses = new Map<string, number[]>();
  for (let j = 0; j < buffer2.length; j++) {
    const indices = equivalenceClasses.get(buffer2[j]);
    if (indices) indices.push(j);
    else equivalenceClasses.set(buffer2[j], [j]);
  }

  const candidates: LcsCandidate[] = [{ buffer1index: -1, buffer2index: -1, chain: null }];
  for (let i = 0; i < buffer1.length; i++) {
    const buffer2indices = equivalenceClasses.get(buffer1[i]) ?? [];
    let r = 0;
    let c = candidates[0];
    for (const j of buffer2indices) {
      const s = lastCandidateBefore(candidates, r, j);
      if (s === -1) continue;
      if (s < candidates.length - 1 && candidates[s + 1].buffer2index <= j) continue;
      const newCandidate: LcsCandidate = { buffer1index: i, buffer2index: j, chain: candidates[s] };
      if (r === candidates.length) candidates.push(c);
      else candidates[r] = c;
      r = s + 1;
      c = newCandidate;
      if (r === candidates.length) break;
    }
    candidates[r] = c;
  }
  return candidates[candidates.length - 1];
}

function diffHunks(buffer1: readonly string[], buffer2: readonly string[]): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let tail1 = buffer1.length;
  let tail2 = buffer2.length;
  for (
    let candidate: LcsCandidate | null = longestCommonSubsequence(buffer1, buffer2);
    candidate !== null;
    candidate = candidate.chain
  ) {
    const mismatchLength1 = tail1 - candidate.buffer1index - 1;
    const mismatchLength2 = tail2 - candidate.buffer2index - 1;
    tail1 = candidate.buffer1index;
    tail2 = candidate.buffer2index;
    if (mismatchLength1 || mismatchLength2) {
      hunks.push({
        buffer1Start: tail1 + 1,
        buffer1Length: mismatchLength1,
        buffer2Start: tail2 + 1,
        buffer2Length: mismatchLength2,
      });
    }
  }
  return hunks.reverse();
}

function mergeRegions(a: string[], o: string[], b: string[]): MergeRegion[] {
  const toSideHunk =
    (side: Side) =>
    (h: DiffHunk): SideHunk => ({
      side,
      oStart: h.buffer1Start,
      oLength: h.buffer1Length,
      sideStart: h.buffer2Start,
      sideLength: h.buffer2Length,
    });
  const hunks = [...diffHunks(o, a).map(toSideHunk('a')), ...diffHunks(o, b).map(toSideHunk('b'))];
  hunks.sort((x, y) => x.oStart - y.oStart);

  const regions: MergeRegion[] = [];
  let currOffset = 0;
  const advanceTo = (endOffset: number): void => {
    if (endOffset > currOffset) {
      regions.push({ stable: true, content: o.slice(currOffset, endOffset) });
      currOffset = endOffset;
    }
  };

  let next = 0;
  while (next < hunks.length) {
    const first = hunks[next++];
    const regionStart = first.oStart;
    let regionEnd = first.oStart + first.oLength;
    const regionHunks = [first];
    advanceTo(regionStart);
    while (next < hunks.length && hunks[next].oStart <= regionEnd) {
      const nextHunk = hunks[next++];
      regionEnd = Math.max(regionEnd, nextHunk.oStart + nextHunk.oLength);
      regionHunks.push(nextHunk);
    }

    if (regionHunks.length === 1) {
      if (first.sideLength > 0) {
        const buffer = first.side === 'a' ? a : b;
        regions.push({
          stable: true,
          content: buffer.slice(first.sideStart, first.sideStart + first.sideLength),
        });
      }
    } else {
      const bounds = {
        a: [a.length, -1, o.length, -1],
        b: [b.length, -1, o.length, -1],
      };
      for (const hunk of regionHunks) {
        const sideBounds = bounds[hunk.side];
        sideBounds[0] = Math.min(hunk.sideStart, sideBounds[0]);
        sideBounds[1] = Math.max(hunk.sideStart + hunk.sideLength, sideBounds[1]);
        sideBounds[2] = Math.min(hunk.oStart, sideBounds[2]);
        sideBounds[3] = Math.max(hunk.oStart + hunk.oLength, sideBounds[3]);
      }
      const aStart = bounds.a[0] + (regionStart - bounds.a[2]);
      const aEnd = bounds.a[1] + (regionEnd - bounds.a[3]);
      const bStart = bounds.b[0] + (regionStart - bounds.b[2]);
      const bEnd = bounds.b[1] + (regionEnd - bounds.b[3]);
      regions.push({
        stable: false,
        aStart,
        aContent: a.slice(aStart, aEnd),
        oStart: regionStart,
        oContent: o.slice(regionStart, regionEnd),
        bStart,
        bContent: b.slice(bStart, bEnd),
      });
    }
    currOffset = regionEnd;
  }
  advanceTo(o.length);
  return regions;
}

function sameLines(x: readonly string[], y: readonly string[]): boolean {
  return x.length === y.length && x.every((line, i) => line === y[i]);
}

export function diff3Merge(a: string[], o: string[], b: string[]): Diff3MergeRegion[] {
  const results: Diff3MergeRegion[] = [];
  let okBuffer: string[] = [];
  const flushOk = (): void => {
    if (okBuffer.length) results.push({ ok: okBuffer });
    okBuffer = [];
  };

  for (const region of mergeRegions(a, o, b)) {
    if (region.stable) {
      okBuffer.push(...region.content);
    } else if (sameLines(region.aContent, region.bContent)) {
      okBuffer.push(...region.aContent);
    } else {
      flushOk();
      results.push({
        conflict: {
          a: region.aContent,
          aIndex: region.aStart,
          o: region.oContent,
          oIndex: region.oStart,
          b: region.bContent,
          bIndex: region.bStart,
        },
      });
    }
  }
  flushOk();
  return results;
}
