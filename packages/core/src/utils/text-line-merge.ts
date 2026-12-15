import { diffArrays } from 'diff';

export interface TextLineConflict {
  readonly baseLine: number;
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
}

export type TextLineMerge =
  | { readonly kind: 'merged'; readonly text: string; readonly lineCount: number }
  | { readonly kind: 'conflicts'; readonly conflicts: readonly TextLineConflict[] }
  | { readonly kind: 'over-budget' };

type Side = 'ours' | 'theirs';

interface Hunk {
  readonly side: Side;
  readonly baseStart: number;
  readonly baseLength: number;
  readonly sideStart: number;
  readonly sideLength: number;
}

interface SideSpan {
  start: number;
  end: number;
  baseStart: number;
  baseEnd: number;
}

const LINE_WITH_ENDING = /[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g;

function linesWithEndings(text: string): string[] {
  return text.match(LINE_WITH_ENDING) ?? [];
}

function sideHunks(
  side: Side,
  base: readonly string[],
  lines: readonly string[],
  workBudget: number,
): Hunk[] | undefined {
  let prefix = 0;
  while (prefix < base.length && prefix < lines.length && base[prefix] === lines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < base.length - prefix &&
    suffix < lines.length - prefix &&
    base[base.length - 1 - suffix] === lines[lines.length - 1 - suffix]
  )
    suffix++;
  const baseMiddle = base.slice(prefix, base.length - suffix);
  const sideMiddle = lines.slice(prefix, lines.length - suffix);
  if (baseMiddle.length === 0 && sideMiddle.length === 0) return [];
  if (baseMiddle.length === 0 || sideMiddle.length === 0)
    return [
      {
        side,
        baseStart: prefix,
        baseLength: baseMiddle.length,
        sideStart: prefix,
        sideLength: sideMiddle.length,
      },
    ];
  const changes = diffArrays(baseMiddle, sideMiddle, {
    maxEditLength: Math.max(1, Math.floor(workBudget / (baseMiddle.length + sideMiddle.length))),
  });
  if (changes === undefined) return undefined;
  const hunks: Hunk[] = [];
  let baseAt = prefix;
  let sideAt = prefix;
  let open: { baseStart: number; sideStart: number } | null = null;
  const close = (): void => {
    if (open === null) return;
    hunks.push({
      side,
      baseStart: open.baseStart,
      baseLength: baseAt - open.baseStart,
      sideStart: open.sideStart,
      sideLength: sideAt - open.sideStart,
    });
    open = null;
  };
  for (const change of changes) {
    if (!change.added && !change.removed) {
      close();
      baseAt += change.count;
      sideAt += change.count;
      continue;
    }
    open ??= { baseStart: baseAt, sideStart: sideAt };
    if (change.removed) baseAt += change.count;
    else sideAt += change.count;
  }
  close();
  return hunks;
}

function appendLines(
  target: string[],
  source: readonly string[],
  start: number,
  end: number,
): void {
  for (let at = start; at < end; at++) target.push(source[at]);
}

function sameLines(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((line, index) => line === right[index]);
}

interface Region {
  readonly start: number;
  end: number;
  readonly hunks: [Hunk, ...Hunk[]];
}

function regionsOf(hunks: readonly Hunk[]): Region[] {
  const regions: Region[] = [];
  for (const hunk of [...hunks].sort((left, right) => left.baseStart - right.baseStart)) {
    const last = regions.at(-1);
    if (last !== undefined && hunk.baseStart <= last.end) {
      last.hunks.push(hunk);
      last.end = Math.max(last.end, hunk.baseStart + hunk.baseLength);
    } else {
      regions.push({ start: hunk.baseStart, end: hunk.baseStart + hunk.baseLength, hunks: [hunk] });
    }
  }
  return regions;
}

export function mergeTextLines(
  base: string,
  ours: string,
  theirs: string,
  workBudget: number,
): TextLineMerge {
  const baseLines = linesWithEndings(base);
  const sides: Record<Side, string[]> = {
    ours: linesWithEndings(ours),
    theirs: linesWithEndings(theirs),
  };
  const ourHunks = sideHunks('ours', baseLines, sides.ours, workBudget);
  const theirHunks = sideHunks('theirs', baseLines, sides.theirs, workBudget);
  if (ourHunks === undefined || theirHunks === undefined) return { kind: 'over-budget' };

  const merged: string[] = [];
  const conflicts: TextLineConflict[] = [];
  let baseAt = 0;
  for (const region of regionsOf([...ourHunks, ...theirHunks])) {
    appendLines(merged, baseLines, baseAt, region.start);
    baseAt = region.end;
    const [first] = region.hunks;
    if (region.hunks.length === 1) {
      appendLines(merged, sides[first.side], first.sideStart, first.sideStart + first.sideLength);
      continue;
    }
    const spans: Record<Side, SideSpan> = {
      ours: { start: sides.ours.length, end: -1, baseStart: baseLines.length, baseEnd: -1 },
      theirs: { start: sides.theirs.length, end: -1, baseStart: baseLines.length, baseEnd: -1 },
    };
    for (const hunk of region.hunks) {
      const span = spans[hunk.side];
      span.start = Math.min(span.start, hunk.sideStart);
      span.end = Math.max(span.end, hunk.sideStart + hunk.sideLength);
      span.baseStart = Math.min(span.baseStart, hunk.baseStart);
      span.baseEnd = Math.max(span.baseEnd, hunk.baseStart + hunk.baseLength);
    }
    const contentOf = (side: Side): string[] => {
      const span = spans[side];
      return sides[side].slice(
        span.start + (region.start - span.baseStart),
        span.end + (region.end - span.baseEnd),
      );
    };
    const ourContent = contentOf('ours');
    const theirContent = contentOf('theirs');
    if (sameLines(ourContent, theirContent)) {
      appendLines(merged, ourContent, 0, ourContent.length);
      continue;
    }
    conflicts.push({
      baseLine: region.start,
      base: baseLines.slice(region.start, region.end).join(''),
      ours: ourContent.join(''),
      theirs: theirContent.join(''),
    });
  }
  appendLines(merged, baseLines, baseAt, baseLines.length);

  if (conflicts.length > 0) return { kind: 'conflicts', conflicts };
  return { kind: 'merged', text: merged.join(''), lineCount: merged.length };
}
