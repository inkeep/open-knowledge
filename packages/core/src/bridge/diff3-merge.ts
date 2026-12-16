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

function firstGreaterThan(sorted: readonly number[], from: number, value: number): number {
  let low = from;
  let high = sorted.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = low + ((high - low) >> 1);
    if (sorted[mid] > value) {
      found = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return found;
}

function lastCandidateBefore(
  thresholds: Int32Array,
  from: number,
  length: number,
  value: number,
): number {
  let low = from;
  let high = length - 1;
  let found = -1;
  while (low <= high) {
    const mid = low + ((high - low) >> 1);
    if (thresholds[mid] < value) {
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
  let prefix = 0;
  const shorter = Math.min(buffer1.length, buffer2.length);
  while (prefix < shorter && buffer1[prefix] === buffer2[prefix]) prefix++;

  let chain: LcsCandidate = { buffer1index: -1, buffer2index: -1, chain: null };
  for (let k = 0; k < prefix; k++) chain = { buffer1index: k, buffer2index: k, chain };
  if (prefix === buffer1.length || prefix === buffer2.length) return chain;

  const remainingLines = new Set<string>();
  for (let i = prefix; i < buffer1.length; i++) remainingLines.add(buffer1[i]);

  const originalIndex: number[] = [];
  const equivalenceClasses = new Map<string, number[]>();
  for (let j = prefix; j < buffer2.length; j++) {
    const line = buffer2[j];
    if (!remainingLines.has(line)) continue;
    const indices = equivalenceClasses.get(line);
    if (indices) indices.push(originalIndex.length);
    else equivalenceClasses.set(line, [originalIndex.length]);
    originalIndex.push(j);
  }
  if (originalIndex.length === 0) return chain;

  const slots = Math.min(buffer1.length - prefix, originalIndex.length) + 2;
  const thresholds = new Int32Array(slots);
  thresholds[0] = -1;
  const candidates: LcsCandidate[] = [chain];
  let length = 1;

  const gapPrev = new Int32Array(slots).fill(-1);
  const gapNext = new Int32Array(slots).fill(-1);
  let gapHead = 0;
  let gapCount = 1;

  const insertGapAfter = (prev: number, slot: number): void => {
    const next = gapNext[prev];
    if (next === slot) return;
    gapPrev[slot] = prev;
    gapNext[slot] = next;
    gapNext[prev] = slot;
    if (next !== -1) gapPrev[next] = slot;
    gapCount++;
  };

  const removeGap = (slot: number): void => {
    const prev = gapPrev[slot];
    const next = gapNext[slot];
    if (prev === -1) gapHead = next;
    else gapNext[prev] = next;
    if (next !== -1) gapPrev[next] = prev;
    gapPrev[slot] = -1;
    gapNext[slot] = -1;
    gapCount--;
  };

  const updateSlots: number[] = [];
  const updateIndices: number[] = [];
  for (let i = prefix; i < buffer1.length; i++) {
    const matches = equivalenceClasses.get(buffer1[i]);
    if (matches === undefined) continue;
    updateSlots.length = 0;
    updateIndices.length = 0;

    if (matches.length <= gapCount || matches[gapCount - 1] > thresholds[length - 1]) {
      let from = 0;
      for (const j of matches) {
        const s = lastCandidateBefore(thresholds, from, length, j);
        if (s === -1) continue;
        if (s < length - 1 && thresholds[s + 1] <= j) continue;
        updateSlots.push(s);
        updateIndices.push(j);
        from = s + 1;
        if (from === length) break;
      }
    } else {
      let position = 0;
      for (let s = gapHead; s !== -1; s = gapNext[s]) {
        const found = firstGreaterThan(matches, position, thresholds[s]);
        if (found === -1) break;
        const j = matches[found];
        position = found;
        if (s === length - 1 || j < thresholds[s + 1]) {
          updateSlots.push(s);
          updateIndices.push(j);
          position = found + 1;
        }
      }
    }

    for (let u = updateSlots.length - 1; u >= 0; u--) {
      const s = updateSlots[u];
      const j = updateIndices[u];
      const target = s + 1;
      const candidate: LcsCandidate = {
        buffer1index: i,
        buffer2index: originalIndex[j],
        chain: candidates[s],
      };
      thresholds[target] = j;
      if (target === length) {
        candidates.push(candidate);
        length++;
      } else {
        candidates[target] = candidate;
      }
      insertGapAfter(s, target);
      if (thresholds[s] + 1 === j) removeGap(s);
    }
  }
  return candidates[length - 1];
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
      for (const line of region.content) okBuffer.push(line);
    } else if (sameLines(region.aContent, region.bContent)) {
      for (const line of region.aContent) okBuffer.push(line);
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
