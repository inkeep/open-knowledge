const FENCE_RE = /^(`{3,}|~{3,})/gm;

export type SortedRegions = Array<[number, number]> & { readonly __brand: 'SortedRegions' };

export function findFencedRegions(src: string): SortedRegions {
  const regions: Array<[number, number]> = [];
  let openFence: { marker: string; offset: number } | null = null;

  for (const match of src.matchAll(FENCE_RE)) {
    const marker = match[1];
    const offset = match.index;
    if (!openFence) {
      openFence = { marker, offset };
    } else if (marker[0] === openFence.marker[0] && marker.length >= openFence.marker.length) {
      regions.push([openFence.offset, offset + match[0].length]);
      openFence = null;
    }
  }
  if (openFence) {
    regions.push([openFence.offset, src.length]);
  }

  return regions as SortedRegions;
}

export function isInsideFence(offset: number, fences: SortedRegions): boolean {
  let lo = 0;
  let hi = fences.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (fences[mid][1] <= offset) lo = mid + 1;
    else hi = mid;
  }
  return lo < fences.length && fences[lo][0] <= offset;
}

const BACKTICK_RUN_RE = /`+/g;

export function findInlineCodeRegions(src: string): SortedRegions {
  const runs: Array<{ offset: number; length: number }> = [];
  BACKTICK_RUN_RE.lastIndex = 0;
  for (const match of src.matchAll(BACKTICK_RUN_RE)) {
    runs.push({ offset: match.index, length: match[0].length });
  }

  const nextSameLength: number[] = new Array(runs.length);
  const laterRunByLength = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    nextSameLength[i] = laterRunByLength.get(runs[i].length) ?? -1;
    laterRunByLength.set(runs[i].length, i);
  }

  const regions: Array<[number, number]> = [];
  for (let i = 0; i < runs.length; i++) {
    const j = nextSameLength[i];
    if (j === -1) continue;
    const close = runs[j];
    regions.push([runs[i].offset, close.offset + close.length]);
    i = j;
  }
  return regions as SortedRegions;
}
