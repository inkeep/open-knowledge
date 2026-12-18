import { Buffer } from 'node:buffer';
import {
  isDocExtension,
  parseBrainSkillBundleDoc,
  parseGlobalSkillBundleDoc,
  stripFrontmatter,
  tagHierarchyPrefixes,
} from '@inkeep/openknowledge-core';
import {
  extractAuthoredTags,
  extractPageTitle,
  extractRawLinks,
  getLogger,
  incrementLinkTablesOversizedPage,
  type LinkEdge,
  parseFrontmatterMetadata,
  type RawLink,
  resolveRawLinks,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../db/contract.ts';
import { dbErrorFields } from '../db/error-fields.ts';
import { boundBatchBytes, jsonArrayBatches } from '../db/json-batches.ts';
import { LINK_PAGE_STATE, type LinkPageState } from '../db/link-page-state.ts';
import { readMarkdownHead, StoredMarkdownManifestError } from '../persistence/payloads.ts';
import { docFileSuffix } from '../registry/catalog/names.ts';
import {
  type CatalogPage,
  expandedTags,
  forgetBackfillRetry,
  SqlLinkTargetCatalog,
  syncLinkCatalog,
} from './catalog.ts';
import { changedNameKeys, enqueueKeys, forgetQueuedSource } from './enqueue.ts';
import { writeLinkIndex } from './index-write.ts';
import { parseLinkPageDeps, parseStoredOccurrences } from './link-state.ts';
import { linksOfOccurrences, storedOccurrences } from './occurrences.ts';
import { pageRenameKeys, withStoredRenameKeys } from './rename-keys.ts';

interface EdgeRow {
  readonly target: string;
  readonly target_id: number | null;
  readonly anchor: string | null;
  readonly form: string;
}

interface ExternalRow {
  readonly url: string;
  readonly label: string | null;
}

interface PageRow extends CatalogPage {
  readonly brain_id: string;
  readonly file_name: string;
  readonly indexed: LinkPageState;
  readonly title: string | null;
  readonly meta: string | null;
  readonly links: string;
}

interface StoredSource {
  readonly id: number;
  readonly name: string;
  readonly links: string;
  readonly deps: string;
  readonly brain_id: string;
}

interface PageLinkState {
  readonly indexed: Exclude<LinkPageState, typeof LINK_PAGE_STATE.unmirrored>;
  readonly links: string;
  readonly deps: readonly string[];
  readonly tags: readonly string[];
  readonly tagRows: readonly string[];
  readonly title: string | null;
  readonly meta: string | null;
  readonly edges: readonly EdgeRow[];
  readonly externals: readonly ExternalRow[];
}

const log = getLogger('sqlite-storage:link-tables');

export const LINK_ROW_BYTE_LIMIT = 1_048_576;
export const LINK_PAGE_BYTE_LIMIT = 4_194_304;

function boundBytes(...values: readonly (string | null)[]): number {
  return values.reduce((sum, value) => sum + Buffer.byteLength(value ?? ''), 0);
}

function edgeValue(row: EdgeRow): readonly unknown[] {
  return [row.target, row.target_id, row.anchor, row.form];
}

function externalValue(row: ExternalRow): readonly unknown[] {
  return [row.url, row.label];
}

function untaggedRowBytes(state: PageLinkState): number[] {
  return [
    boundBytes(
      state.links,
      JSON.stringify(state.deps),
      JSON.stringify(state.tags),
      state.title,
      state.meta,
    ),
    ...state.edges.map((edge) => boundBatchBytes(edgeValue(edge))),
    ...state.externals.map((external) => boundBatchBytes(externalValue(external))),
    ...state.deps.map((key) => boundBatchBytes(key)),
  ];
}

interface MeasuredRows {
  readonly largest: number;
  readonly total: number;
}

function measure(rows: Iterable<number>, from: MeasuredRows): MeasuredRows {
  let { largest, total } = from;
  for (const row of rows) {
    largest = Math.max(largest, row);
    total += row;
  }
  return { largest, total };
}

function withinLimits(measured: MeasuredRows): boolean {
  return measured.largest <= LINK_ROW_BYTE_LIMIT && measured.total <= LINK_PAGE_BYTE_LIMIT;
}

function boundedTagRows(
  tags: readonly string[],
  from: MeasuredRows,
): { readonly rows: readonly string[]; readonly measured: MeasuredRows } {
  const rows = new Set<string>();
  let measured = from;
  for (const tag of tags)
    for (const prefix of tagHierarchyPrefixes(tag)) {
      if (rows.has(prefix)) continue;
      rows.add(prefix);
      measured = measure([boundBatchBytes(prefix)], measured);
      if (!withinLimits(measured)) return { rows: [...rows], measured };
    }
  return { rows: [...rows], measured };
}

function withoutLinkRows(facts: PageFacts): PageLinkState {
  const keepsFacts = boundBytes(facts.title, facts.meta) <= LINK_ROW_BYTE_LIMIT;
  return {
    indexed: LINK_PAGE_STATE.linksOverLimit,
    links: '[]',
    deps: [],
    tags: [],
    tagRows: [],
    title: keepsFacts ? facts.title : null,
    meta: keepsFacts ? facts.meta : null,
    edges: [],
    externals: [],
  };
}

function rawLinkBytesFloor(raw: readonly RawLink[]): MeasuredRows {
  const sizes = new Map<string, number>();
  const bytes = (...values: readonly (string | null)[]): number => {
    let sum = 0;
    for (const value of values) {
      if (value === null) continue;
      let size = sizes.get(value);
      if (size === undefined) {
        size = Buffer.byteLength(value);
        sizes.set(value, size);
      }
      sum += size;
    }
    return sum;
  };
  let occurrences = 0;
  const externals: number[] = [];
  for (const link of raw) {
    switch (link.form) {
      case 'external':
        externals.push(bytes(link.url, link.label));
        break;
      case 'markdown':
        occurrences += bytes(link.href);
        break;
      case 'jsx':
        occurrences += bytes(link.tag, link.src);
        break;
      default:
        occurrences += bytes(link.target, link.anchor);
    }
  }
  return measure([occurrences, ...externals], { largest: 0, total: 0 });
}

const PAGE_SQL = `SELECT l.id, l.name, l.indexed, l.title, l.meta, l.links, l.deps, l.tags_lit,
    d.brain_id, d.name AS file_name FROM lg_doc l JOIN docs d ON d.doc_id = l.doc_id WHERE l.doc_id = ?`;

function edgeRow(edge: LinkEdge, catalog: SqlLinkTargetCatalog): EdgeRow {
  return {
    target: edge.target,
    target_id: edge.resolved ? (catalog.idOf(edge.target) ?? null) : null,
    anchor: edge.anchor,
    form: edge.sourceForm ?? 'wiki',
  };
}

function frontmatterMeta(markdown: string): string | null {
  const { cluster, category, tags } = parseFrontmatterMetadata(
    stripFrontmatter(markdown).frontmatter,
  );
  if (cluster === undefined && category === undefined && tags === undefined) return null;
  return JSON.stringify({ cluster, category, tags });
}

function boundedPageLinkState(
  docId: string,
  page: PageRow,
  markdown: string,
  catalog: SqlLinkTargetCatalog,
): PageLinkState {
  if (!isDocExtension(docFileSuffix(page.file_name))) return TEXT_ONLY_PAGE_STATE;
  const raw = parseGlobalSkillBundleDoc(page.name) ? [] : extractRawLinks(markdown);
  const floor = rawLinkBytesFloor(raw);
  const state = withinLimits(floor) ? pageLinkState(page.name, markdown, raw, catalog) : undefined;
  const untagged = state && measure(untaggedRowBytes(state), { largest: 0, total: 0 });
  const tagged =
    state && untagged && withinLimits(untagged) ? boundedTagRows(state.tags, untagged) : undefined;
  if (state && tagged && withinLimits(tagged.measured)) return { ...state, tagRows: tagged.rows };
  const measured = tagged?.measured ?? untagged ?? floor;
  incrementLinkTablesOversizedPage();
  log.warn(
    {
      docId,
      rowBytes: measured.largest,
      pageBytes: measured.total,
      rowLimit: LINK_ROW_BYTE_LIMIT,
      pageLimit: LINK_PAGE_BYTE_LIMIT,
      links: raw.length,
    },
    'link tables left out a page whose stored links exceed the row limit',
  );
  return withoutLinkRows(state ?? pageFacts(markdown));
}

const TEXT_ONLY_PAGE_STATE: PageLinkState = {
  indexed: LINK_PAGE_STATE.indexed,
  links: '[]',
  deps: [],
  tags: [],
  tagRows: [],
  title: null,
  meta: null,
  edges: [],
  externals: [],
};

interface PageFacts {
  readonly title: string | null;
  readonly meta: string | null;
}

function pageFacts(markdown: string): PageFacts {
  return { title: extractPageTitle(markdown, '') || null, meta: frontmatterMeta(markdown) };
}

function pageLinkState(
  name: string,
  markdown: string,
  raw: readonly RawLink[],
  catalog: SqlLinkTargetCatalog,
): PageLinkState {
  const stored = storedOccurrences(raw);
  const links = [...linksOfOccurrences(stored), ...raw.filter((link) => link.form === 'external')];
  const resolved = resolveRawLinks(links, name, catalog);
  return {
    indexed: LINK_PAGE_STATE.indexed,
    links: JSON.stringify(stored),
    deps: [...resolved.dependencies, ...pageRenameKeys(markdown)],
    tags: [...extractAuthoredTags(markdown)].sort(),
    tagRows: [],
    ...pageFacts(markdown),
    edges: resolved.edges.map((edge) => edgeRow(edge, catalog)),
    externals: resolved.externals.map(({ url, label }) => ({ url, label })),
  };
}

function sameRow<T extends object>(left: T, right: T): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function changedRows<T extends object>(
  current: readonly T[],
  next: readonly T[],
  key: (row: T) => string,
): { readonly removed: string[]; readonly upserted: T[] } {
  const before = new Map(current.map((row) => [key(row), row]));
  const after = new Set(next.map(key));
  return {
    removed: [...before.keys()].filter((id) => !after.has(id)),
    upserted: next.filter((row) => {
      const previous = before.get(key(row));
      return previous === undefined || !sameRow(previous, row);
    }),
  };
}

function changedKeys(
  current: Iterable<string>,
  next: Iterable<string>,
): { readonly removed: string[]; readonly added: string[] } {
  const before = new Set(current);
  const after = new Set(next);
  return {
    removed: [...before].filter((key) => !after.has(key)),
    added: [...after].filter((key) => !before.has(key)),
  };
}

type BatchWrite = (text: string, params: readonly unknown[]) => unknown;

const indexWrite =
  (tx: BrainTransaction): BatchWrite =>
  (text, params) =>
    writeLinkIndex(tx, text, params);

function eachBatch(
  write: BatchWrite,
  values: readonly unknown[],
  sql: string,
  sourceId: number,
): number {
  for (const batch of jsonArrayBatches(values)) write(sql, [sourceId, batch]);
  return values.length;
}

function writeEdges(
  tx: BrainTransaction,
  sourceId: number,
  indexed: boolean,
  next: readonly EdgeRow[],
): number {
  const current = indexed
    ? tx.query<EdgeRow>('SELECT target, target_id, anchor, form FROM lg_edge WHERE source_id = ?', [
        sourceId,
      ]).rows
    : [];
  const { removed, upserted } = changedRows(current, next, (row) => row.target);
  return (
    eachBatch(
      indexWrite(tx),
      removed,
      'DELETE FROM lg_edge WHERE source_id = ? AND target IN (SELECT value FROM json_each(?))',
      sourceId,
    ) +
    eachBatch(
      indexWrite(tx),
      upserted.map(edgeValue),
      `INSERT INTO lg_edge (source_id, target, target_id, anchor, form)
         SELECT ?, value->>0, value->>1, value->>2, value->>3 FROM json_each(?) WHERE true
       ON CONFLICT (source_id, target) DO UPDATE SET target_id = excluded.target_id,
         anchor = excluded.anchor, form = excluded.form`,
      sourceId,
    )
  );
}

function writeExternals(
  tx: BrainTransaction,
  sourceId: number,
  indexed: boolean,
  next: readonly ExternalRow[],
): number {
  const current = indexed
    ? tx.query<ExternalRow>('SELECT url, label FROM lg_ext WHERE source_id = ?', [sourceId]).rows
    : [];
  const { removed, upserted } = changedRows(current, next, (row) => row.url);
  return (
    eachBatch(
      indexWrite(tx),
      removed,
      'DELETE FROM lg_ext WHERE source_id = ? AND url IN (SELECT value FROM json_each(?))',
      sourceId,
    ) +
    eachBatch(
      indexWrite(tx),
      upserted.map(externalValue),
      `INSERT INTO lg_ext (source_id, url, label)
         SELECT ?, value->>0, value->>1 FROM json_each(?) WHERE true
       ON CONFLICT (source_id, url) DO UPDATE SET label = excluded.label`,
      sourceId,
    )
  );
}

function writeKeyed(
  tx: BrainTransaction,
  table: 'lg_dep' | 'lg_tag',
  sourceId: number,
  change: { readonly removed: readonly string[]; readonly added: readonly string[] },
): number {
  const keyColumn = table === 'lg_dep' ? 'key' : 'tag';
  const write: BatchWrite =
    table === 'lg_dep' ? (text, params) => tx.query(text, params) : indexWrite(tx);
  return (
    eachBatch(
      write,
      change.removed,
      `DELETE FROM ${table} WHERE source_id = ? AND ${keyColumn} IN (SELECT value FROM json_each(?))`,
      sourceId,
    ) +
    eachBatch(
      write,
      change.added,
      `INSERT INTO ${table} (source_id, ${keyColumn}) SELECT ?, value FROM json_each(?)`,
      sourceId,
    )
  );
}

interface StoredResolution {
  readonly indexed: boolean;
  readonly deps: string;
}

interface Resolution {
  readonly edges: readonly EdgeRow[];
  readonly deps: readonly string[];
}

function writeResolution(
  tx: BrainTransaction,
  sourceId: number,
  current: StoredResolution,
  next: Resolution,
): { readonly rows: number; readonly deps: string } {
  return {
    rows:
      writeEdges(tx, sourceId, current.indexed, next.edges) +
      writeKeyed(
        tx,
        'lg_dep',
        sourceId,
        changedKeys(parseLinkPageDeps(sourceId, current.deps), next.deps),
      ),
    deps: JSON.stringify(next.deps),
  };
}

function writePage(tx: BrainTransaction, page: PageRow, next: PageLinkState): number {
  const sourceId = page.id;
  const indexed = page.indexed === LINK_PAGE_STATE.indexed;
  const tags = JSON.stringify(next.tags);
  const resolution = writeResolution(tx, sourceId, { indexed, deps: page.deps }, next);
  const deps = resolution.deps;
  let rows =
    resolution.rows +
    writeExternals(tx, sourceId, indexed, next.externals) +
    writeKeyed(
      tx,
      'lg_tag',
      sourceId,
      changedKeys(expandedTags(JSON.parse(page.tags_lit) as string[]), next.tagRows),
    );
  if (
    page.indexed !== next.indexed ||
    page.links !== next.links ||
    page.deps !== deps ||
    page.tags_lit !== tags ||
    page.title !== next.title ||
    page.meta !== next.meta
  ) {
    writeLinkIndex(
      tx,
      'UPDATE lg_doc SET indexed = ?, links = ?, deps = ?, tags_lit = ?, title = ?, meta = ? WHERE id = ?',
      [next.indexed, next.links, deps, tags, next.title, next.meta, sourceId],
    );
    rows += 1;
  }
  return rows;
}

function catalogPage(tx: BrainTransaction, docId: string, now: number): PageRow | undefined {
  const read = () => tx.query<PageRow>(PAGE_SQL, [docId]).rows[0];
  const page = read();
  if (page !== undefined) return page;
  enqueueKeys(tx, changedNameKeys(syncLinkCatalog(tx, [docId])), now);
  return read();
}

const SKILL_LINK_SOURCES_KEY = 'skill_link_sources';

export function setSkillLinkSources(tx: BrainTransaction, sources: boolean): void {
  writeLinkIndex(
    tx,
    sources
      ? 'INSERT INTO lg_state (key, value) VALUES (?, 1) ON CONFLICT (key) DO NOTHING'
      : 'DELETE FROM lg_state WHERE key = ?',
    [SKILL_LINK_SOURCES_KEY],
  );
}

export function skillLinkSources(tx: BrainTransaction): boolean {
  return tx.query('SELECT 1 FROM lg_state WHERE key = ?', [SKILL_LINK_SOURCES_KEY]).rowCount > 0;
}

export function writePageLinks(
  tx: BrainTransaction,
  input: { readonly docId: string; readonly mdText: string; readonly now: number },
): number {
  const page = catalogPage(tx, input.docId, input.now);
  if (page === undefined) return 0;
  if (parseBrainSkillBundleDoc(page.name)?.kind === 'skill' && !skillLinkSources(tx)) return 0;
  const catalog = new SqlLinkTargetCatalog(tx, page.brain_id);
  const rows = writePage(tx, page, boundedPageLinkState(input.docId, page, input.mdText, catalog));
  forgetQueuedSource(tx, page.id);
  forgetBackfillRetry(tx, input.docId);
  return rows;
}

function mirroredMarkdown(tx: BrainTransaction, docId: string): string | undefined {
  try {
    return readMarkdownHead(tx, docId)?.mdText;
  } catch (error) {
    if (!(error instanceof StoredMarkdownManifestError)) throw error;
    log.warn(
      { docId, err: dbErrorFields(error) },
      'link tables left a page without link rows because its stored head failed manifest validation',
    );
    return undefined;
  }
}

export function rewritePageLinks(tx: BrainTransaction, docId: string, now: number): void {
  const mdText = mirroredMarkdown(tx, docId);
  if (mdText !== undefined) writePageLinks(tx, { docId, mdText, now });
}

export function rewriteRevivedPageLinks(
  tx: BrainTransaction,
  docIds: readonly string[],
  now: number,
): void {
  for (const docId of docIds) rewritePageLinks(tx, docId, now);
}

function storedSources(tx: BrainTransaction, sourceIds: readonly number[]): StoredSource[] {
  return [...jsonArrayBatches(sourceIds)].flatMap(
    (batch) =>
      tx.query<StoredSource>(
        `SELECT l.id, l.name, l.links, l.deps, d.brain_id
           FROM lg_doc l JOIN docs d ON d.doc_id = l.doc_id
          WHERE l.id IN (SELECT value FROM json_each(?))`,
        [batch],
      ).rows,
  );
}

export function reresolveSources(tx: BrainTransaction, sourceIds: readonly number[]): number {
  const catalogs = new Map<string, SqlLinkTargetCatalog>();
  let rows = 0;
  for (const source of storedSources(tx, sourceIds)) {
    const catalog = catalogs.get(source.brain_id) ?? new SqlLinkTargetCatalog(tx, source.brain_id);
    catalogs.set(source.brain_id, catalog);
    const stored = parseGlobalSkillBundleDoc(source.name)
      ? []
      : parseStoredOccurrences(source.id, source.links);
    const resolved = resolveRawLinks(linksOfOccurrences(stored), source.name, catalog);
    const resolution = writeResolution(
      tx,
      source.id,
      { indexed: true, deps: source.deps },
      {
        edges: resolved.edges.map((edge) => edgeRow(edge, catalog)),
        deps: withStoredRenameKeys(
          resolved.dependencies,
          parseLinkPageDeps(source.id, source.deps),
        ),
      },
    );
    rows += resolution.rows;
    if (resolution.deps !== source.deps) {
      writeLinkIndex(tx, 'UPDATE lg_doc SET deps = ? WHERE id = ?', [resolution.deps, source.id]);
      rows += 1;
    }
  }
  return rows;
}
