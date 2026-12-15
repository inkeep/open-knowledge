import { processFile } from '@pierre/diffs';
import { diffArrays, formatPatch } from 'diff';
import {
  acceptsSourceInput,
  type PreparedSourceDiff,
  SOURCE_COMPARISON_BUDGET,
  SOURCE_ROW_CEILING,
} from './protocol';

const FILE_NAME = 'document.md';
const NO_NEWLINE_AT_END = '\\ No newline at end of file';

class ComparisonBudgetSpent extends Error {}

function splitRows(text: string): string[] {
  const rows: string[] = [];
  let start = 0;
  for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
    rows.push(text.slice(start, end + 1));
    start = end + 1;
  }
  if (start < text.length) rows.push(text.slice(start));
  return rows;
}

function sharedRowCount(before: readonly string[], after: readonly string[]): number {
  const unmatched = new Map<string, number>();
  for (const row of before) unmatched.set(row, (unmatched.get(row) ?? 0) + 1);
  let shared = 0;
  for (const row of after) {
    const count = unmatched.get(row) ?? 0;
    if (count === 0) continue;
    unmatched.set(row, count - 1);
    shared += 1;
  }
  return shared;
}

function compareRows(before: string[], after: string[], maxEditLength: number) {
  const shared = sharedRowCount(before, after);
  const minimumEdits = before.length + after.length - 2 * shared;
  const fullWidthEdits = Math.min(before.length, after.length) - shared;
  const unavoidableComparisons = (fullWidthEdits * (fullWidthEdits + 3)) / 2;
  if (minimumEdits > maxEditLength || unavoidableComparisons > SOURCE_COMPARISON_BUDGET) {
    return undefined;
  }
  let comparisons = 0;
  try {
    return diffArrays(before, after, {
      maxEditLength,
      comparator: (left, right) => {
        comparisons += 1;
        if (comparisons > SOURCE_COMPARISON_BUDGET) throw new ComparisonBudgetSpent();
        return left === right;
      },
    });
  } catch (error) {
    if (error instanceof ComparisonBudgetSpent) return undefined;
    throw error;
  }
}

function pushRows(lines: string[], sign: ' ' | '+' | '-', rows: readonly string[]) {
  for (const row of rows) {
    if (row.endsWith('\n')) lines.push(`${sign}${row.slice(0, -1)}`);
    else lines.push(`${sign}${row}`, NO_NEWLINE_AT_END);
  }
}

export function prepareSourceDiff(before: string, after: string): PreparedSourceDiff | null {
  if (!acceptsSourceInput(before, after)) return null;
  const beforeRows = splitRows(before);
  const afterRows = splitRows(after);
  const rowBudget = 2 * SOURCE_ROW_CEILING - beforeRows.length - afterRows.length;
  if (rowBudget < 0) return null;
  let prefix = 0;
  while (
    prefix < beforeRows.length &&
    prefix < afterRows.length &&
    beforeRows[prefix] === afterRows[prefix]
  )
    prefix++;
  let suffix = 0;
  while (
    suffix < beforeRows.length - prefix &&
    suffix < afterRows.length - prefix &&
    beforeRows[beforeRows.length - 1 - suffix] === afterRows[afterRows.length - 1 - suffix]
  )
    suffix++;
  const changes = compareRows(
    beforeRows.slice(prefix, beforeRows.length - suffix),
    afterRows.slice(prefix, afterRows.length - suffix),
    rowBudget,
  );
  if (changes === undefined) return null;
  const lines: string[] = [];
  pushRows(lines, ' ', beforeRows.slice(0, prefix));
  for (const change of changes) {
    pushRows(lines, change.added ? '+' : change.removed ? '-' : ' ', change.value);
  }
  pushRows(lines, ' ', beforeRows.slice(beforeRows.length - suffix));
  const hunks =
    changes.length === 0
      ? []
      : [
          {
            oldStart: 1,
            oldLines: beforeRows.length,
            newStart: 1,
            newLines: afterRows.length,
            lines,
          },
        ];
  const patch = formatPatch({
    oldFileName: FILE_NAME,
    newFileName: FILE_NAME,
    oldHeader: undefined,
    newHeader: undefined,
    hunks,
  });
  const fileDiff = processFile(patch, {
    cacheKey: `${FILE_NAME}:${FILE_NAME}`,
    oldFile: { name: FILE_NAME, contents: before, lang: 'text' },
    newFile: { name: FILE_NAME, contents: after, lang: 'text' },
    throwOnError: true,
  });
  if (fileDiff === undefined) throw new Error('Source patch could not be parsed');
  fileDiff.lang = 'text';
  let additions = 0;
  let deletions = 0;
  for (const hunk of fileDiff.hunks) {
    additions += hunk.additionLines;
    deletions += hunk.deletionLines;
  }
  return {
    beforeLength: before.length,
    afterLength: after.length,
    fileDiff,
    stat: { additions, deletions },
  };
}
