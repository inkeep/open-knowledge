import { escapeDisplayPath } from '../../../utils/escape-display-path.ts';
import type { Report, TransformId } from './plan.ts';

const LABELS: Record<TransformId, string> = {
  images: 'Inline base64 images extracted',
  callouts: 'Notion <aside> callouts converted',
  frontmatter: 'Row properties lifted to frontmatter',
  tables: 'Databases rendered as tables',
  links: 'Pages with repaired links',
  split: 'Oversized pages split',
};

const ORDER: readonly TransformId[] = [
  'images',
  'callouts',
  'frontmatter',
  'tables',
  'links',
  'split',
];

function hasWrites(report: Report): boolean {
  return report.filesChanged + report.assetsExtracted + report.csvsRemoved > 0;
}

export function hasExceptions(report: Report): boolean {
  return (
    report.unreadable.length +
      report.malformedCsvs.length +
      report.unmatchedRows.length +
      report.wideTables.length +
      report.unresolvedLinks.length +
      report.unknownAttachments.length +
      report.collisions.length +
      report.skippedTables.length +
      report.unsplittable.length >
    0
  );
}

export function formatReport(report: Report, o: { applied: boolean; dir: string }): string {
  const lines: string[] = [];
  lines.push(
    o.applied ? `Applied Notion cleanup in ${o.dir}` : `Dry run — no changes written (${o.dir})`,
  );
  for (const id of ORDER) {
    lines.push(`  ${LABELS[id]}: ${report.transforms[id]}`);
  }
  lines.push(`  Assets written: ${report.assetsExtracted}`);
  if (report.stubsCreated > 0) {
    lines.push(`  Database pages created (CSVs without a stub): ${report.stubsCreated}`);
  }
  if (report.csvsRemoved > 0) {
    lines.push(`  CSV files removed: ${report.csvsRemoved}`);
  }
  lines.push(`  Files changed: ${report.filesChanged}`);
  lines.push(`  Rows linked: ${report.rowsLinked}, empty cells filled: ${report.cellsFilled}`);
  lines.push(
    `  Notion links converted: ${report.notionLinksFixed}, case corrections: ${report.caseFixed}, paths with parentheses encoded: ${report.parenthesesEncoded}`,
  );
  for (const { database, row, title, reason } of report.unmatchedRows) {
    lines.push(
      `    ${escapeDisplayPath(database)} row ${row} (${reason}): ${escapeDisplayPath(title)}`,
    );
  }
  for (const { path, line, reason, href } of report.unresolvedLinks) {
    lines.push(`    ${escapeDisplayPath(path)}:${line} (${reason}): ${escapeDisplayPath(href)}`);
  }
  for (const [label, paths] of [
    ['Name collision, kept original', report.collisions],
    ['Unknown attachment type', report.unknownAttachments],
    ['Malformed or empty CSV, skipped conversion', report.malformedCsvs],
    [
      'Kept existing page and CSV, compare the page with the source before retrying',
      report.skippedTables,
    ],
    ['Cannot safely split', report.unsplittable],
    ['New part', report.splitParts],
  ] as const) {
    for (const path of paths) lines.push(`    ${label}: ${escapeDisplayPath(path)}`);
  }
  if (report.renames.length)
    lines.push(`  Files moved or renamed: ${report.renames.length} (see --json for paths)`);
  if (report.ambiguousTitleLinks > 0) {
    lines.push(`  Ambiguous title links left as plain text: ${report.ambiguousTitleLinks}`);
  }
  if (report.wideTables.length > 0) {
    lines.push(`  Wide tables (>15 columns): ${report.wideTables.length}`);
  }
  if (report.unreadable.length > 0) {
    lines.push(
      `  Couldn't read ${report.unreadable.length} file(s) or folder(s); fix their permissions, then run again:`,
    );
    for (const path of report.unreadable) lines.push(`    ${escapeDisplayPath(path)}`);
  }
  if (!hasWrites(report) && !hasExceptions(report)) {
    lines.push('');
    lines.push('Nothing to change.');
  }
  if (!o.applied && hasWrites(report)) {
    lines.push('');
    lines.push('Re-run with --apply to write these changes.');
  }
  return lines.join('\n');
}

export function formatReportJson(report: Report, o: { applied: boolean }): string {
  return JSON.stringify({ applied: o.applied, ...report }, null, 2);
}
