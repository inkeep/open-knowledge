import { MAX_BREADCRUMB_CHARS } from './diagnostic-breadcrumb';

export function stuckSaveLogLine<Row>(
  fields: Readonly<Record<string, string | number>>,
  rows: readonly Row[],
): string {
  const pages: Row[] = [];
  let line = JSON.stringify({ ...fields, pages });
  for (const row of rows) {
    const next = JSON.stringify({ ...fields, pages: [...pages, row] });
    if (next.length > MAX_BREADCRUMB_CHARS) continue;
    pages.push(row);
    line = next;
  }
  return line;
}
