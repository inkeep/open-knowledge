import { basename, dirname, extname, resolve } from 'node:path';
import { decodeHrefPath, encodeHrefPath, readMarkdownLinkAt } from '@inkeep/openknowledge-core';
import { markdownSourcePositions } from '@inkeep/openknowledge-core/markdown';
import { type ParsedCsv, parseCsv } from './csv.ts';
import type { DatabaseInfo } from './databases.ts';
import { settingsLength } from './link-targets.ts';

export interface RenderTableOptions {
  wideThreshold?: number;
  titleColumn?: number;
  linkForTitle?: (title: string, index: number) => string | null;
}

export interface RenderedTable {
  table: string;
  columns: number;
  wide: boolean;
}

function escapeCell(value: string): string {
  return value.replace(/\r\n|\r|\n/g, '<br>').replace(/(?<!\\)(\\*)\|/g, '$1$1\\|');
}

export function renderCsvTable(
  csvText: string | ParsedCsv,
  opts: RenderTableOptions = {},
): RenderedTable {
  const { header, rows } = typeof csvText === 'string' ? parseCsv(csvText) : csvText;
  const columns = header.length;
  if (columns === 0) return { table: '', columns: 0, wide: false };

  const wideThreshold = opts.wideThreshold ?? 15;
  const titleCol = opts.titleColumn ?? 0;

  const headerLine = `| ${header.map(escapeCell).join(' | ')} |`;
  const sepLine = `| ${header.map(() => '---').join(' | ')} |`;
  const bodyLines = rows.map((row, index) => {
    const cells = header.map((_h, ci) => {
      const raw = row[ci] ?? '';
      const display = escapeCell(raw);
      if (ci === titleCol && opts.linkForTitle && raw.trim() !== '') {
        const link = opts.linkForTitle(raw, index);
        if (link) {
          const label = display.replace(/[[\]]/g, '\\$&');
          return `[${label}](${encodeHrefPath(link)})`;
        }
      }
      return display;
    });
    return `| ${cells.join(' | ')} |`;
  });

  return {
    table: [headerLine, sepLine, ...bodyLines].join('\n'),
    columns,
    wide: columns > wideThreshold,
  };
}

export function extractStubTitle(stubMarkdown: string, fallback: string): string {
  const match = stubMarkdown.match(/^#\s+(.+)$/m);
  return match ? (match[1] as string).trim() : fallback;
}

export function buildStubPage(title: string, table: string): string {
  return `# ${title}\n\n${table}\n`;
}

export function isTableStub(markdown: string, db: DatabaseInfo) {
  const body = markdown.replace(/^# [^\n]*\n?/, '').trim();
  if (!body) return true;
  const lines = body.split('\n');
  const link = readMarkdownLinkAt(lines[0], 0);
  return (
    !!link &&
    !link.image &&
    link.end === lines[0].trimEnd().length &&
    decodeHrefPath(link.href) === basename(db.csvPath) &&
    1 + settingsLength(lines, 1, db.propertyKeys) === lines.length
  );
}

export function renderDatabasePage(db: DatabaseInfo, existing: string | undefined, table: string) {
  const title = extractStubTitle(existing ?? '', db.fallbackTitle);
  if (existing === undefined || isTableStub(existing, db)) return buildStubPage(title, table);
  if (existing.trimEnd().endsWith(`\n\n${table}`)) return existing;
  if (!/ [a-f0-9]{32}_all\.csv$/i.test(db.csvPath)) return null;
  const { hasTable, destinations } = markdownSourcePositions(existing);
  if (hasTable) return null;
  const path = db.stubPath ?? db.stubTargetPath;
  const ext = extname(path);
  const continuation = `${basename(path, ext)} - part 2${ext}`;
  if (
    destinations.some(
      ({ node }) => node.type === 'link' && decodeHrefPath(node.url) === continuation,
    )
  )
    return null;
  const rows = new Set(db.rowFiles);
  const lines = existing.split('\n');
  for (const { node } of destinations) {
    const pos = node.position;
    if (
      pos?.start.offset === undefined ||
      pos.end.offset === undefined ||
      lines[pos.start.line - 1].trim() !== existing.slice(pos.start.offset, pos.end.offset)
    )
      continue;
    if (node.type === 'link' && rows.has(resolve(dirname(db.csvPath), decodeHrefPath(node.url)))) {
      return `${existing.trimEnd()}\n\n${table}\n`;
    }
  }
  return null;
}
