import { readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { parseCsv } from './csv.ts';

const TRAILING_ID = /\s+[0-9a-f]{32}$/i;
const MD = /\.mdx?$/i;

export interface DatabaseInfo {
  csvPath: string;
  stubPath: string | null;
  stubTargetPath: string;
  folderPath: string;
  propertyKeys: Set<string>;
  csv: ReturnType<typeof parseCsv>;
  csvText: string;
  sharedFolder: boolean;
  folderMatch: 'exact' | 'short-id' | 'inferred';
  rowFiles: string[];
  fallbackTitle: string;
}

function rowFolder(
  base: string,
  folders: ReadonlyMap<string, string[]>,
): Pick<DatabaseInfo, 'folderPath' | 'folderMatch'> {
  if (folders.has(base)) return { folderPath: base, folderMatch: 'exact' };
  const exact = base.replace(TRAILING_ID, '');
  const id = base.match(TRAILING_ID)?.[0].trim();
  const siblings = [...folders.keys()].filter((dir) => dirname(dir) === dirname(base));
  if (id) {
    const suffix = ` ${id.slice(0, 4)}-${id.slice(-4)}`;
    const qualified = siblings.filter(
      (dir) => dir.endsWith(suffix) && `${exact} `.startsWith(`${dir.slice(0, -suffix.length)} `),
    );
    if (qualified.length === 1) return { folderPath: qualified[0], folderMatch: 'short-id' };
  }
  if (folders.has(exact)) return { folderPath: exact, folderMatch: 'exact' };
  const shorter = siblings.filter((dir) => exact.startsWith(`${dir} `));
  return shorter.length === 1
    ? { folderPath: shorter[0], folderMatch: 'inferred' }
    : { folderPath: exact, folderMatch: 'exact' };
}

export function detectDatabases(
  files: readonly string[],
  opts: { onUnreadable?: (path: string) => void } = {},
): DatabaseInfo[] {
  const fileSet = new Set(files);
  const out: DatabaseInfo[] = [];
  const byDirectory = Map.groupBy(
    files.filter((path) => MD.test(path)),
    (path) => dirname(path),
  );

  for (const csvPath of files) {
    if (!csvPath.endsWith('_all.csv')) continue;
    const base = csvPath.slice(0, -'_all.csv'.length);
    const stubPath = fileSet.has(`${base}.md`)
      ? `${base}.md`
      : fileSet.has(`${base}.mdx`)
        ? `${base}.mdx`
        : null;

    let csvText = '';
    try {
      csvText = readFileSync(csvPath, 'utf8');
    } catch {
      opts.onUnreadable?.(csvPath);
    }
    const csv = parseCsv(csvText);
    const propertyKeys = new Set(csv.header.map((h) => h.trim()).filter((h) => h.length > 0));

    const { folderPath, folderMatch } = rowFolder(base, byDirectory);
    const rowFiles = byDirectory.get(folderPath) ?? [];

    out.push({
      csvPath,
      stubPath,
      stubTargetPath: `${base}.md`,
      folderPath,
      propertyKeys,
      csvText,
      sharedFolder: false,
      folderMatch,
      csv,
      rowFiles,
      fallbackTitle: basename(base).replace(TRAILING_ID, ''),
    });
  }

  for (const group of Map.groupBy(out, (db) => db.folderPath).values()) {
    if (group.length > 1) for (const db of group) db.sharedFolder = true;
  }
  return out;
}
