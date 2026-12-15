import { dirname, relative, resolve, sep } from 'node:path';
import {
  decodeHrefPath,
  encodeHrefPath,
  parseFrontmatterRecord,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';
import type { DatabaseInfo } from './databases.ts';
import { fixLinkTargets } from './link-targets.ts';
import { normalizeKey } from './normalized-index.ts';
import type { Report } from './plan.ts';
import { propertiesToFrontmatter } from './properties-frontmatter.ts';

export function pageHeading(markdown: string): string | undefined {
  return stripFrontmatter(markdown)
    .body.trimStart()
    .match(/^#[ \t]+([^\r\n]+)/)?.[1]
    ?.trim();
}

function titleKey(value: string): string {
  return value
    .split(/[\r\n]/, 1)[0]
    .trim()
    .normalize()
    .replace(/(^|[\s(])(?:https?:\/\/(?:www\.)?|www\.)/gi, '$1')
    .replace(/(^|[\s(])([\w-]+(?:\.[\w-]+)+(?:\/[^\s)]*)?)\/(?=$|[)\s])/g, '$1$2');
}

function propertyValue(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value).trim()
    : '';
}

function propertyForTable(value: string, page: string, csv: string) {
  return fixLinkTargets(value, {
    resolve(href) {
      if (/^(?:[a-z][\w+.-]*:|\/)/i.test(href)) return { href };
      const base = href.split(/[?#]/, 1)[0];
      const target = base ? resolve(dirname(page), decodeHrefPath(base)) : page;
      const fromTable = relative(dirname(csv), target).split(sep).join('/');
      return { href: encodeHrefPath(fromTable) + href.slice(base.length) };
    },
  });
}

interface RowPage {
  path: string;
  properties: Map<string, string>;
}

function corroborates(
  page: RowPage,
  header: string[],
  row: string[],
  titleColumn: number,
): boolean {
  let matches = false;
  for (let i = 0; i < header.length; i++) {
    if (i === titleColumn) continue;
    const value = row[i]?.split(/[\r\n]/, 1)[0].trim();
    const property = page.properties.get(header[i].trim());
    if (!value || !property) continue;
    if (property !== value) return false;
    matches = true;
  }
  return matches;
}

export function matchRows(db: DatabaseInfo, pages: ReadonlyMap<string, string>) {
  const unmatchedRows: Report['unmatchedRows'] = [];
  let cellsFilled = 0;
  const { header, rows } = db.csv;
  const lifted = new Map<string, string>();
  const propertyNames = new Set<string>();
  const headings = new Map<string, RowPage[]>();
  const filenames = new Map<string, RowPage[]>();
  for (const path of db.rowFiles) {
    const source = pages.get(path) ?? '';
    const markdown = propertiesToFrontmatter(source, db.propertyKeys);
    if (!db.sharedFolder && source !== markdown) lifted.set(path, markdown);
    const heading = pageHeading(markdown);
    const key = heading ? titleKey(heading) : normalizeKey(path);
    const index = heading ? headings : filenames;
    const candidates = index.get(key) ?? [];
    const properties = new Map(
      Object.entries(parseFrontmatterRecord(markdown) ?? {}).map(
        ([name, value]) => [name, propertyValue(value)] as const,
      ),
    );
    for (const name of properties.keys()) propertyNames.add(name);
    candidates.push({ path, properties });
    index.set(key, candidates);
  }

  function candidatesFor(title: string, headingsOnly = false) {
    const key = titleKey(title);
    if (!key) return undefined;
    if (headingsOnly || db.folderMatch === 'inferred') return headings.get(key);
    return (
      headings.get(key) ?? (/[\\/]/.test(title) ? undefined : filenames.get(normalizeKey(title)))
    );
  }
  function scoreColumns(byHeading: boolean) {
    return header.map((field, column) => {
      if (propertyNames.has(field.trim())) return 0;
      const matches = new Set<string>();
      for (const row of rows) {
        const cell = row[column] ?? '';
        if (candidatesFor(cell, byHeading)) matches.add(titleKey(cell));
      }
      return matches.size;
    });
  }
  const headingScores = scoreColumns(true);
  const scores = headingScores.some(Boolean) ? headingScores : scoreColumns(false);
  const best = Math.max(0, ...scores);
  const titleColumn = scores.indexOf(best);
  const ambiguous =
    db.sharedFolder ||
    (db.folderMatch === 'inferred' && best < 2) ||
    (best > 0 && scores.lastIndexOf(best) !== titleColumn);
  const proposals = rows.map((row) => {
    if (ambiguous) return { reason: 'ambiguous' } as const;
    const title = row[titleColumn] ?? '';
    const candidates = best ? candidatesFor(title) : undefined;
    if (!candidates) return { reason: title.trim() ? 'no-match' : 'empty-title' } as const;
    const hits =
      candidates.length === 1
        ? candidates
        : candidates.filter((page) => corroborates(page, header, row, titleColumn));
    return { page: hits.length === 1 ? hits[0] : undefined, reason: 'ambiguous' } as const;
  });
  const accepted = new Set<number>();
  const claims = Map.groupBy(proposals.keys(), (index) => proposals[index].page);
  for (const [page, indices] of claims) {
    if (!page) continue;
    const winners =
      indices.length === 1
        ? indices
        : indices.filter((index) => corroborates(page, header, rows[index], titleColumn));
    if (winners.length === 1) accepted.add(winners[0]);
  }
  const links = proposals.map(({ page, reason }, index) => {
    const row = rows[index];
    if (!page || !accepted.has(index)) {
      unmatchedRows.push({
        database: db.csvPath,
        row: index + 2,
        title: ambiguous ? '' : (row[titleColumn] ?? ''),
        reason,
      });
      return null;
    }
    for (let i = 0; i < header.length; i++) {
      if (i === titleColumn) continue;
      const value = page.properties.get(header[i].trim());
      if (value && !row[i]?.trim()) {
        row[i] = propertyForTable(value, page.path, db.csvPath);
        cellsFilled++;
      }
    }
    return page.path;
  });
  if (db.folderMatch === 'inferred') {
    const confirmed = new Set(links);
    for (const path of lifted.keys()) if (!confirmed.has(path)) lifted.delete(path);
  }
  return { lifted, titleColumn, links, cellsFilled, unmatchedRows, rowsLinked: accepted.size };
}
