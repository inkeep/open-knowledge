export const MATCH_LINES_LIMIT = 100;

export interface Matches {
  readonly count: number;
  readonly offsets: readonly number[];
}

export function findMatches(
  source: string,
  find: string,
  { from = 0, occurrence = 1 }: { readonly from?: number; readonly occurrence?: number } = {},
): Matches {
  if (find === '') return { count: 0, offsets: [] };
  const keep = Math.max(MATCH_LINES_LIMIT, occurrence);
  const offsets: number[] = [];
  let count = 0;
  for (
    let at = source.indexOf(find, from);
    at !== -1;
    at = source.indexOf(find, at + find.length)
  ) {
    count += 1;
    if (offsets.length < keep) offsets.push(at);
  }
  return { count, offsets };
}

export function matchLines(source: string, offsets: readonly number[]): number[] {
  const lines: number[] = [];
  let line = 1;
  let scanned = 0;
  for (const offset of offsets.slice(0, MATCH_LINES_LIMIT)) {
    for (
      let at = source.indexOf('\n', scanned);
      at !== -1 && at < offset;
      at = source.indexOf('\n', at + 1)
    ) {
      line += 1;
      scanned = at + 1;
    }
    lines.push(line);
  }
  return lines;
}
