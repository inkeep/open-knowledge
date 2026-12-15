import {
  accessSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DOCUMENT_OPEN_BYTE_LIMIT, OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import {
  type CloudAssetNameRefusalReason,
  foldAssetName,
  resolveCloudAssetName,
} from '@inkeep/openknowledge-core/asset-naming';
import {
  BRAIN_SETTINGS_COPY_FILE,
  hasExternalBrainState,
  OPENKNOWLEDGE_BRAIN_MARKER,
} from '@inkeep/openknowledge-core/brain-discovery';
import {
  LOCAL_DIR,
  RETIRED_HYPHENATED_CONFIG_DIR,
} from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import { escapeDisplayPath } from '../../../utils/escape-display-path.ts';
import { asideToCallout } from './aside-callout.ts';
import { extractBase64Images } from './base64-images.ts';
import { detectDatabases } from './databases.ts';
import { isNotionExport } from './detect.ts';
import { exportLinks } from './export-links.ts';
import { walkFiles } from './fs-walk.ts';
import { planPaths } from './paths.ts';
import { matchRows } from './rows.ts';
import { splitPage } from './split.ts';
import { renderCsvTable, renderDatabasePage } from './tables.ts';

export type TransformId = 'links' | 'frontmatter' | 'callouts' | 'images' | 'tables' | 'split';

export const ALL_TRANSFORMS: readonly TransformId[] = [
  'links',
  'frontmatter',
  'callouts',
  'images',
  'tables',
  'split',
];

export interface Report {
  isNotionExport: boolean;
  transforms: Record<TransformId, number>;
  assetsExtracted: number;
  stubsCreated: number;
  csvsRemoved: number;
  wideTables: string[];
  ambiguousTitleLinks: number;
  renames: Array<{ from: string; to: string }>;
  collisions: string[];
  skippedTables: string[];
  malformedCsvs: string[];
  splitParts: string[];
  unsplittable: string[];
  unknownAttachments: string[];
  unresolvedLinks: Array<{
    path: string;
    line: number;
    href: string;
    reason: 'missing' | 'ambiguous' | 'notion-missing' | 'notion-ambiguous';
  }>;
  notionLinksFixed: number;
  caseFixed: number;
  parenthesesEncoded: number;
  rowsLinked: number;
  cellsFilled: number;
  unmatchedRows: Array<{
    database: string;
    row: number;
    title: string;
    reason: 'no-match' | 'ambiguous' | 'empty-title';
  }>;
  unreadable: string[];
  filesChanged: number;
}

export interface Plan {
  changes: Array<{ path: string; content: string; create?: boolean }>;
  root: string;
  originals: ReadonlyMap<string, string>;
  cleanup: string[];
  assets: Array<{ path: string; bytes: Uint8Array }>;
  deletions: string[];
  report: Report;
}

export interface PlanOptions {
  selected?: ReadonlySet<TransformId>;
  stripBase64?: boolean;
  removeCsv?: boolean;
  stripIds?: boolean;
  force?: boolean;
}

const MD = /\.mdx?$/i;

function emptyReport(isNotionExport: boolean): Report {
  return {
    isNotionExport,
    transforms: { links: 0, frontmatter: 0, callouts: 0, images: 0, tables: 0, split: 0 },
    assetsExtracted: 0,
    stubsCreated: 0,
    csvsRemoved: 0,
    wideTables: [],
    ambiguousTitleLinks: 0,
    splitParts: [],
    unsplittable: [],
    skippedTables: [],
    malformedCsvs: [],
    renames: [],
    collisions: [],
    unknownAttachments: [],
    unresolvedLinks: [],
    notionLinksFixed: 0,
    caseFixed: 0,
    parenthesesEncoded: 0,
    rowsLinked: 0,
    cellsFilled: 0,
    unmatchedRows: [],
    unreadable: [],
    filesChanged: 0,
  };
}

export class PlanRefusalError extends Error {
  readonly reason: string;
  readonly paths: readonly string[];

  constructor(message: string, reason = 'cannot-plan', paths: readonly string[] = []) {
    super(message);
    this.reason = reason;
    this.paths = paths;
  }
}

function reserveAssetName(
  pagePath: string,
  preferredName: string,
  takenByDirectory: Map<string, Set<string>>,
): string {
  const directory = dirname(pagePath);
  let takenFolds = takenByDirectory.get(directory);
  if (!takenFolds) {
    takenFolds = new Set(readdirSync(directory).map(foldAssetName));
    takenByDirectory.set(directory, takenFolds);
  }

  const resolution = resolveCloudAssetName({
    filename: preferredName,
    now: new Date(),
    takenFolds,
  });
  if (!resolution.ok) {
    throw new PlanRefusalError(assetNameRefusalMessage(resolution.reason, preferredName, pagePath));
  }
  takenFolds.add(resolution.fold);
  return resolution.name;
}

function assetNameRefusalMessage(
  reason: CloudAssetNameRefusalReason,
  preferredName: string,
  pagePath: string,
): string {
  const subject = `Cannot extract "${preferredName}" from "${escapeDisplayPath(pagePath)}" because`;
  switch (reason) {
    case 'invalid-name':
      return (
        `${subject} the generated filename is too long. ` +
        'Shorten the page filename and update any links to it, then run again.'
      );
    case 'collision-exhausted':
      return (
        `${subject} no usable filename is available. ` +
        'Free a name in that folder or rename the page, update any affected links, then run again.'
      );
  }
}

function insideBrain(root: string) {
  if (existsSync(join(root, OPENKNOWLEDGE_DIR))) return true;
  for (let path = root; ; path = dirname(path)) {
    if (
      hasExternalBrainState(path) ||
      existsSync(join(path, OPENKNOWLEDGE_BRAIN_MARKER)) ||
      existsSync(join(path, OPENKNOWLEDGE_DIR, LOCAL_DIR, BRAIN_SETTINGS_COPY_FILE)) ||
      existsSync(join(path, RETIRED_HYPHENATED_CONFIG_DIR, 'config.yml'))
    )
      return true;
    if (dirname(path) === path) return false;
  }
}

export function buildPlan(dir: string, opts: PlanOptions = {}): Plan {
  dir = resolve(dir);
  const selected = opts.selected ?? new Set(ALL_TRANSFORMS);
  const unreadable: string[] = [];
  const symlinks: string[] = [];
  const directories = new Set<string>();
  const files = walkFiles(
    dir,
    (path) => unreadable.push(path),
    (path) => symlinks.push(path),
    (path) => directories.add(path),
  );
  if (unreadable.includes(dir)) {
    throw new PlanRefusalError(
      `Can't read ${escapeDisplayPath(dir)}. Check the folder's path and permissions, then run again.`,
      'unreadable',
      [dir],
    );
  }
  const root = realpathSync.native(dir);
  if (opts.stripIds && insideBrain(root)) {
    throw new PlanRefusalError(
      'This folder is inside an existing brain. Run --strip-ids on an export copy outside the brain.',
    );
  }
  const onDisk = new Set(files);
  const aliases = new Map<string, string>();
  for (const file of symlinks) {
    if (unreadable.includes(file)) continue;
    const target = relative(root, realpathSync.native(file));
    if (
      opts.stripIds ||
      (opts.removeCsv && file.endsWith('_all.csv')) ||
      target.startsWith(`..${sep}`) ||
      target === '..' ||
      isAbsolute(target)
    ) {
      throw new PlanRefusalError(
        `Cannot safely migrate the symbolic link "${escapeDisplayPath(file)}". Remove the link from the export and run again.`,
      );
    }
    if (MD.test(file)) {
      const page = join(dir, target);
      if (dirname(file) !== dirname(page) || !MD.test(page) || !onDisk.has(page)) {
        throw new PlanRefusalError(
          `Cannot migrate "${escapeDisplayPath(file)}" and "${escapeDisplayPath(page)}" as one page. Move the extra link out of the export and run again.`,
        );
      }
      aliases.set(file, page);
    }
  }
  const notion = isNotionExport(files, (path) => unreadable.push(path));
  if (!notion && !opts.force && unreadable.length > 0) {
    throw new PlanRefusalError(
      `Can't tell whether ${escapeDisplayPath(dir)} is a Notion export, because these could not be read. ` +
        `Fix their permissions, then run again:\n${unreadable.map((p) => `  ${escapeDisplayPath(p)}`).join('\n')}`,
      'unreadable',
      unreadable,
    );
  }
  if (!notion && !opts.force) {
    return {
      root: dir,
      changes: [],
      originals: new Map(),
      assets: [],
      deletions: [],
      cleanup: [],
      report: emptyReport(false),
    };
  }

  if (opts.removeCsv && !selected.has('tables')) {
    throw new PlanRefusalError('Include the tables and links transforms when using --remove-csv.');
  }
  if (!selected.has('links') && (opts.stripIds || opts.removeCsv)) {
    throw new PlanRefusalError(
      'Include the links transform to update references before moving pages or deleting CSV files.',
    );
  }
  const report = emptyReport(notion);
  report.unreadable.push(...unreadable);
  const doTables = selected.has('tables');
  const originals = new Map<string, string>();
  const pages = new Map<string, string>();
  const redirects = new Map<string, string>();
  const changes: Plan['changes'] = [];
  const assets: Plan['assets'] = [];
  const removableCsvs: string[] = [];
  const takenByDirectory = new Map<string, Set<string>>();

  for (const file of files) {
    if (!MD.test(file) || aliases.has(file)) continue;

    let original: string;
    try {
      original = readFileSync(file, 'utf8');
    } catch {
      report.unreadable.push(file);
      continue;
    }
    originals.set(file, original);
    let content = original;
    const bump = (id: TransformId, before: string) => {
      if (content !== before) report.transforms[id] += 1;
    };

    if (selected.has('images')) {
      const before = content;
      const directory = dirname(file);
      const res = extractBase64Images(content, basename(file), {
        strip: opts.stripBase64,
        selectFilename: (preferredName) => reserveAssetName(file, preferredName, takenByDirectory),
      });
      content = res.markdown;
      for (const a of res.assets)
        assets.push({ path: join(directory, a.filename), bytes: a.bytes });
      report.assetsExtracted += res.assets.length;
      bump('images', before);
    }

    if (selected.has('callouts')) {
      const before = content;
      content = asideToCallout(content);
      bump('callouts', before);
    }

    pages.set(file, content);
  }

  for (const [alias, page] of aliases) {
    const content = pages.get(page);
    if (content !== undefined) pages.set(alias, content);
  }

  const databases = detectDatabases(files, {
    onUnreadable: (path) => report.unreadable.push(path),
  });
  const tables = new Map<string, ReadonlySet<string>>();
  const keepIds = new Set<string>();
  for (const db of databases) {
    const writePath = db.stubPath ?? db.stubTargetPath;
    if (db.folderMatch === 'short-id') {
      keepIds.add(db.csvPath);
      keepIds.add(writePath);
    }
    if (report.unreadable.length > 0 || (!doTables && !selected.has('frontmatter'))) continue;
    if (db.csv.malformed || db.csv.header.length === 0) {
      report.malformedCsvs.push(db.csvPath);
      continue;
    }
    const matched = matchRows(db, pages);
    if (selected.has('frontmatter')) {
      for (const [path, content] of matched.lifted) pages.set(path, content);
      report.transforms.frontmatter += matched.lifted.size;
    }
    if (!doTables) continue;
    const existing = pages.get(writePath);
    if (db.stubPath && existing === undefined) continue;
    const rendered = renderCsvTable(db.csv, {
      titleColumn: matched.titleColumn,
      linkForTitle: (_, index) => {
        const path = matched.links[index];
        return path ? relative(dirname(writePath), path).split(sep).join('/') : null;
      },
    });
    const content = renderDatabasePage(db, existing, rendered.table);
    if (content === null) {
      report.skippedTables.push(writePath);
      continue;
    }
    report.rowsLinked += matched.rowsLinked;
    report.cellsFilled += matched.cellsFilled;
    for (const row of matched.unmatchedRows) {
      if (row.reason === 'ambiguous') report.ambiguousTitleLinks++;
      report.unmatchedRows.push(row);
    }
    if (rendered.wide) report.wideTables.push(writePath);
    if (existing === undefined) report.stubsCreated++;
    originals.set(db.csvPath, db.csvText);
    pages.set(writePath, content);
    redirects.set(db.csvPath, writePath);
    tables.set(writePath, db.propertyKeys);

    if (opts.removeCsv) {
      removableCsvs.push(db.csvPath);
      keepIds.delete(writePath);
      keepIds.delete(db.csvPath);
    }
  }

  const allFiles = new Set([...files, ...pages.keys(), ...assets.map((a) => a.path)]);
  const { paths, cleanup, reserved } = planPaths(dir, allFiles, report, {
    directories,
    keepIds,
    stripIds: !!opts.stripIds,
    attachments: selected.has('images') && selected.has('links') && !symlinks.length,
  });
  report.unreadable = [...new Set(report.unreadable)];
  const deletions = report.unreadable.length === 0 ? removableCsvs : [];
  report.csvsRemoved = deletions.length;
  const removed = new Set(deletions);
  const fragmentTargets = new Set<string>();
  const links = selected.has('links');
  const repair = exportLinks(
    paths,
    redirects,
    pages,
    links ? report : emptyReport(notion),
    tables,
    { root: dir, fragmentTargets },
  );
  for (const [path, before] of pages) {
    if (!links && !(selected.has('split') && before.includes('#'))) continue;
    const content = repair(path, before);
    if (links && content !== before) {
      pages.set(path, content);
      report.transforms.links++;
    }
  }
  for (const [alias, page] of aliases) {
    if (pages.get(alias) !== pages.get(page)) {
      throw new PlanRefusalError(
        `Conflicting changes to "${escapeDisplayPath(page)}" and its alias "${escapeDisplayPath(alias)}". Move the extra link out of the export and run again.`,
      );
    }
    if (fragmentTargets.has(alias)) fragmentTargets.add(page);
  }
  for (const [from, to] of paths) {
    if (removed.has(from) || aliases.has(from)) continue;
    const moving = from !== to;
    if (moving && onDisk.has(from)) report.renames.push({ from, to });
    let content = pages.get(from);
    if (content === undefined) continue;
    if (selected.has('split') && Buffer.byteLength(content) > DOCUMENT_OPEN_BYTE_LIMIT) {
      const split =
        report.unreadable.length > 0 || fragmentTargets.has(from)
          ? null
          : splitPage(to, content, reserved);
      if (split) {
        content = split.first;
        changes.push(...split.additions);
        report.transforms.split++;
        report.splitParts.push(...split.additions.map((c) => c.path));
      } else report.unsplittable.push(to);
    }
    if (content === originals.get(from)) continue;
    if (tables.has(from)) report.transforms.tables++;
    changes.push({ path: to, content, create: moving || !onDisk.has(from) });
  }
  for (const asset of assets) asset.path = paths.get(asset.path) ?? asset.path;
  report.filesChanged = new Set([
    ...changes.map((c) => c.path),
    ...report.renames.map((move) => move.to),
  ]).size;
  return { root: dir, changes, originals, assets, deletions, cleanup, report };
}

export function applyPlan(plan: Plan): void {
  for (const [path, original] of plan.originals) {
    if (readFileSync(path, 'utf8') !== original) {
      throw new Error(`File changed since preview: ${escapeDisplayPath(path)}. Run again.`);
    }
  }
  const creates = new Set(plan.changes.filter((c) => c.create).map((c) => c.path));
  const destinations = new Set([
    ...creates,
    ...plan.assets.map((a) => a.path),
    ...plan.report.renames.map((move) => move.to),
  ]);
  const checked = new Set([plan.root]);
  const missing = new Set<string>();
  const writable = new Set<string>();
  for (const path of destinations) {
    if (lstatSync(path, { throwIfNoEntry: false }))
      throw new Error(`Destination already exists: ${escapeDisplayPath(path)}`);
    let parent = dirname(path);
    while (!checked.has(parent)) {
      checked.add(parent);
      const info = lstatSync(parent, { throwIfNoEntry: false });
      if (info && !info.isDirectory())
        throw new Error(`Unsafe destination folder: ${escapeDisplayPath(parent)}`);
      if (!info) missing.add(parent);
      parent = dirname(parent);
    }
    writable.add(dirname(path));
  }
  for (const dir of missing) writable.add(dirname(dir));
  for (const { from } of plan.report.renames) writable.add(dirname(from));
  for (const path of plan.deletions) writable.add(dirname(path));
  for (const change of plan.changes) if (!change.create) writable.add(change.path);
  for (const dir of plan.cleanup) writable.add(dirname(dir));
  for (const path of writable) if (!missing.has(path)) accessSync(path, constants.W_OK);

  const undo: Array<() => void> = [];
  const removedSources = new Map<string, string>();
  function undoDestination(path: string) {
    const from = removedSources.get(path);
    if (from) {
      const original = plan.originals.get(from);
      if (original === undefined) copyFileSync(path, from, constants.COPYFILE_EXCL);
      else writeFileSync(from, original, { flag: 'wx', mode: lstatSync(path).mode });
    }
    unlinkSync(path);
  }
  function createFile(path: string, data: string | Uint8Array, mode?: number) {
    const fd = openSync(path, 'wx', mode);
    undo.push(() => undoDestination(path));
    try {
      writeFileSync(fd, data);
    } finally {
      closeSync(fd);
    }
  }
  try {
    for (const dir of [...missing].sort((a, b) => a.length - b.length)) {
      mkdirSync(dir);
      undo.push(() => rmdirSync(dir));
    }
    for (const asset of plan.assets) createFile(asset.path, asset.bytes);
    const sourceModes = new Map<string, number>();
    for (const { from, to } of plan.report.renames) {
      if (creates.has(to)) {
        sourceModes.set(to, lstatSync(from).mode);
        continue;
      }
      copyFileSync(from, to, constants.COPYFILE_EXCL);
      undo.push(() => undoDestination(to));
    }
    for (const change of plan.changes) {
      if (!change.create) continue;
      createFile(change.path, change.content, sourceModes.get(change.path));
    }
    for (const { path, content, create } of plan.changes) {
      if (create) continue;
      const original = plan.originals.get(path);
      if (original === undefined)
        throw new Error(`Missing original for ${escapeDisplayPath(path)}`);
      undo.push(() => writeFileSync(path, original));
      writeFileSync(path, content);
    }
    for (const { from, to } of plan.report.renames) {
      unlinkSync(from);
      removedSources.set(to, from);
    }
    for (const path of plan.deletions) {
      const csv = plan.originals.get(path);
      if (csv === undefined) throw new Error(`Missing original for ${escapeDisplayPath(path)}`);
      const mode = lstatSync(path).mode;
      unlinkSync(path);
      undo.push(() => writeFileSync(path, csv, { flag: 'wx', mode }));
    }
  } catch (error) {
    const failures: unknown[] = [];
    for (const restore of undo.reverse()) {
      try {
        restore();
      } catch (failure) {
        failures.push(failure);
      }
    }
    if (failures.length) {
      throw new AggregateError(
        [error, ...failures],
        `${String(error)}. Rollback incomplete: ${failures.join(', ')}`,
        { cause: error },
      );
    }
    throw error;
  }
  for (const dir of plan.cleanup) {
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  }
}
