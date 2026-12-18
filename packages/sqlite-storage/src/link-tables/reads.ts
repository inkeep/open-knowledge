import {
  isExcalidrawDocFile,
  isReservedBrainStatePath,
  MANAGED_ARTIFACT_PREFIX_SKILL,
  type OrphanMode,
} from '@inkeep/openknowledge-core';
import { compareSpellings, leafKey } from '@inkeep/openknowledge-core/utils/target-identity';
import {
  type BacklinkEntry,
  compareNameBytes,
  type DeadLinkChunk,
  type FactedAnswer,
  type FolderFact,
  type ForwardLinkEntry,
  type GraphChunk,
  type HubEntry,
  type HubPosition,
  keysetRows,
  type LinkedAnswer,
  LinkListChangedError,
  type LinkTablesReader,
  type NamePage,
  type NameRows,
  type NeighborChunk,
  type OrphanCountChunk,
  orphanPaths,
  type PageFact,
  parseSkillBundleDocAnyScope,
  resolveRawLinks,
  type StoredDeadLink,
  type StoredExternalEdge,
  type StoredGraphEdge,
  type StoredGraphExternal,
  type StoredLinkReads,
  skillBundleNeighbors,
  type TagDocMatch,
  type TagSummaryEntry,
  type UnindexedDocuments,
  withBundlePartners,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainDb, BrainTransaction, Synchronous } from '../db/contract.ts';
import { jsonArrayBatches } from '../db/json-batches.ts';
import { ROOT_PARENT_SENTINEL } from '../db/schema.ts';
import { LINK_TABLES_BACKFILL_MAX_ATTEMPTS } from './backfill.ts';
import { liveDocPath, SqlLinkTargetCatalog, textPageSql } from './catalog.ts';
import { parseStoredOccurrences } from './link-state.ts';
import { linksOfOccurrences } from './occurrences.ts';
import { LINK_RESOLVE_MAX_ATTEMPTS } from './queue.ts';
import { readWhenLinkTablesReady } from './readiness.ts';

const LINK_TABLES_CHUNK_PAGES = 500;

const SLASH = '/'.charCodeAt(0);

const NO_SKILL_REFS: ReadonlyMap<string, ReadonlySet<string>> = new Map();
function skillBundlePrefix(skillPath: string): string {
  return skillPath.startsWith(MANAGED_ARTIFACT_PREFIX_SKILL)
    ? MANAGED_ARTIFACT_PREFIX_SKILL
    : skillPath.slice(0, skillPath.lastIndexOf('/') + 1);
}

const NO_PARTNERS: ReadonlySet<string> = new Set();

function pathSql(page: string): string {
  return `${page}.name`;
}

function pageFactSql(page: string): string {
  return `${page}.name, ${page}.title, ${page}.meta, ${page}.doc_id, ${pathSql(page)} AS path`;
}

const LIVE_TARGET_SQL =
  'EXISTS (SELECT 1 FROM lg_doc t WHERE t.id = e.target_id AND t.name = e.target)';

const HUB_EDGES_SQL = `FROM lg_edge e
  WHERE NOT (e.form = 'jsx' AND e.target_id IS NULL
             AND e.target IN (SELECT value FROM json_each(?)))`;

const LIST_PAGE_SQL = 'd.name, d.title, NULL AS meta, d.doc_id, d.name AS path';

const BACKLINK_SOURCES_SQL = `FROM lg_edge e JOIN lg_doc d ON d.id = e.source_id
  WHERE e.target = ?`;

const TAGGED_DOCUMENTS_SQL = `FROM lg_tag t JOIN lg_doc d ON d.id = t.source_id
  WHERE t.tag = ?`;

const EDGE_TARGET_SQL = `e.target, e.anchor, e.form, e.target_id, ${LIVE_TARGET_SQL} AS live`;

const SOURCE_EDGES_SQL = `SELECT d.name AS source, ${EDGE_TARGET_SQL} FROM lg_edge e
  JOIN lg_doc d ON d.id = e.source_id WHERE d.name IN (SELECT value FROM json_each(?))`;

const TARGET_EDGES_SQL = `SELECT d.name AS source, ${EDGE_TARGET_SQL} FROM lg_edge e
  JOIN lg_doc d ON d.id = e.source_id WHERE e.target IN (SELECT value FROM json_each(?))`;

const SOURCE_TARGET_PAGES_SQL = `SELECT DISTINCT ${pageFactSql('t')} FROM lg_edge e
  JOIN lg_doc d ON d.id = e.source_id JOIN lg_doc t ON t.id = e.target_id
  WHERE d.name IN (SELECT value FROM json_each(?))`;

const SOURCE_EXTERNALS_SQL = `SELECT d.name AS source, x.url FROM lg_ext x
  JOIN lg_doc d ON d.id = x.source_id WHERE d.name IN (SELECT value FROM json_each(?))`;

const URL_EXTERNALS_SQL = `SELECT d.name AS source, x.url, x.label FROM lg_ext x
  JOIN lg_doc d ON d.id = x.source_id WHERE x.url IN (SELECT value FROM json_each(?))
  ORDER BY x.source_id`;

const LIVE_FOLDER_PATHS_SQL = `WITH RECURSIVE down(folder_id, path, display, depth) AS (
    SELECT folder_id, name_fold, name, 0 FROM folders
     WHERE brain_id = $1 AND coalesce(parent_folder_id, '${ROOT_PARENT_SENTINEL}') = '${ROOT_PARENT_SENTINEL}'
       AND deleted_at IS NULL
    UNION ALL
    SELECT f.folder_id, down.path || '/' || f.name_fold, down.display || '/' || f.name, down.depth + 1
      FROM folders f JOIN down ON f.parent_folder_id = down.folder_id
     WHERE f.deleted_at IS NULL AND down.depth < 1024
  ) SELECT path, display FROM down WHERE path IS NOT NULL`;

const DEAD_LINK_CANDIDATES_SQL = `SELECT ${pageFactSql('d')}, e.target, e.anchor, e.form
  FROM lg_edge e JOIN lg_doc d ON d.id = e.source_id
  WHERE NOT ${LIVE_TARGET_SQL} AND e.source_id IN (SELECT value FROM json_each(?))`;

interface PageFactRow {
  readonly name: string;
  readonly title: string | null;
  readonly meta: string | null;
  readonly doc_id: string;
  readonly path: string;
}

interface EdgeRow {
  readonly source: string;
  readonly target: string;
  readonly anchor: string | null;
  readonly form: string;
  readonly target_id: number | null;
  readonly live: number;
}

interface DeadLinkCandidate extends PageFactRow {
  readonly target: string;
  readonly anchor: string | null;
  readonly form: string;
}

const UNINDEXED_DOCS_SQL = `WITH unindexed(doc_id) AS (
  SELECT doc_id FROM lg_backfill_retry WHERE attempts >= ${LINK_TABLES_BACKFILL_MAX_ATTEMPTS}
  UNION SELECT l.doc_id FROM link_resolve_queue q JOIN lg_doc l ON l.id = q.source_id
   WHERE q.attempts >= ${LINK_RESOLVE_MAX_ATTEMPTS}
)`;

function byLocale(a: string, b: string): number {
  return a.localeCompare(b);
}

function prefixUpperBound(prefix: string): string {
  return `${prefix.slice(0, -1)}${String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)}`;
}

function pageFact(row: PageFactRow): PageFact {
  return { name: row.name, title: row.title, meta: row.meta, docId: row.doc_id, path: row.path };
}

function graphEdge(row: EdgeRow): StoredGraphEdge {
  return { source: row.source, target: row.target, anchor: row.anchor };
}

function nameRange(column: string, from: string | undefined, inclusive: boolean) {
  if (from === undefined) return { where: '', params: [] };
  return { where: ` AND ${column} ${inclusive ? '>=' : '>'} ?`, params: [from] };
}

interface OrphanCandidate {
  readonly name: string;
  readonly inbound: number;
  readonly outbound: number;
}

interface CountedOrphanCandidate extends OrphanCandidate {
  readonly id: number;
}

export function linkTablesReader(
  tx: BrainTransaction,
  brainId: string,
): Required<LinkTablesReader> {
  const catalog = new SqlLinkTargetCatalog(tx, brainId);
  const partnersByName = new Map<string, ReadonlySet<string>>();

  const batched = <R>(sql: string, values: Iterable<unknown>): R[] =>
    [...jsonArrayBatches(new Set(values))].flatMap((batch) => tx.query<R>(sql, [batch]).rows);

  const pagesNamed = (names: Iterable<string>, columns = pageFactSql('d')): PageFact[] =>
    batched<PageFactRow>(
      `SELECT ${columns} FROM lg_doc d WHERE d.name IN (SELECT value FROM json_each(?))`,
      names,
    ).map(pageFact);

  let liveFolderPaths: Map<string, string> | undefined;
  const liveFolderPath = (target: string): string | undefined => {
    let end = target.length;
    while (end > 0 && target.charCodeAt(end - 1) === SLASH) end--;
    const path = target.slice(0, end);
    if (path === '') return undefined;
    liveFolderPaths ??= new Map(
      tx
        .query<{ path: string; display: string }>(LIVE_FOLDER_PATHS_SQL, [brainId])
        .rows.map((row) => [row.path, row.display]),
    );
    return liveFolderPaths.get(
      path
        .split('/')
        .map((segment) => leafKey('folder', segment))
        .join('/'),
    );
  };

  const isAssetEmbed = (target: string, form: string): boolean =>
    form === 'jsx' && isExcalidrawDocFile(target) && catalog.hasFile(target);

  const isDeadTarget = (target: string, form: string): boolean =>
    liveFolderPath(target) === undefined && !isAssetEmbed(target, form);

  const linkedEdges = (rows: readonly EdgeRow[]): EdgeRow[] =>
    rows.filter((row) => row.live === 1 || !isAssetEmbed(row.target, row.form));

  const foldersReached = (rows: readonly EdgeRow[]): FolderFact[] => {
    const folders = new Map<string, string>();
    for (const row of rows) {
      if (row.live === 1 || folders.has(row.target)) continue;
      const path = liveFolderPath(row.target);
      if (path !== undefined) folders.set(row.target, path);
    }
    return [...folders].map(([target, path]) => ({ target, path }));
  };

  const canonical = (documentPath: string): string =>
    catalog.resolvePage(documentPath) ?? documentPath;

  const bundleCandidates = (documentPath: string): ReadonlySet<string> => {
    if (documentPath[0] !== '.' && !documentPath.startsWith(MANAGED_ARTIFACT_PREFIX_SKILL))
      return NO_PARTNERS;
    const parsed = parseSkillBundleDocAnyScope(documentPath);
    if (parsed === null) return NO_PARTNERS;
    const prefix = skillBundlePrefix(parsed.skillPath);
    const candidates = new Map(
      tx
        .query<{ name: string }>('SELECT name FROM lg_doc WHERE name >= ? AND name < ?', [
          prefix,
          prefixUpperBound(prefix),
        ])
        .rows.map((row) => [row.name, true]),
    );
    return skillBundleNeighbors(documentPath, candidates, NO_SKILL_REFS);
  };

  const bundlePartners = (documentPath: string): ReadonlySet<string> => {
    const known = partnersByName.get(documentPath);
    if (known !== undefined) return known;
    const partners = bundleCandidates(documentPath);
    partnersByName.set(documentPath, partners);
    return partners;
  };

  const hasBacklinks = (requested: string): boolean => {
    const target = canonical(requested);
    const linked = tx.query(`SELECT 1 ${BACKLINK_SOURCES_SQL} LIMIT 1`, [target]);
    return linked.rowCount > 0 || bundlePartners(target).size > 0;
  };

  const backlinkPaths = (requested: string): string[] => {
    const target = canonical(requested);
    const rows = tx.query<{ name: string }>(`SELECT d.name ${BACKLINK_SOURCES_SQL}`, [target]).rows;
    return [...rows.map((row) => row.name), ...bundlePartners(target)];
  };

  const backlinks = (requested: string): FactedAnswer<BacklinkEntry[]> => {
    const target = canonical(requested);
    const rows = tx.query<PageFactRow & { anchor: string | null }>(
      `SELECT ${LIST_PAGE_SQL}, e.anchor ${BACKLINK_SOURCES_SQL}`,
      [target],
    ).rows;
    const entries: BacklinkEntry[] = rows.map((row) => ({
      source: row.name,
      anchor: row.anchor,
      snippet: null,
    }));
    const pages = rows.map(pageFact);
    const structural = bundlePartners(target);
    if (structural.size === 0)
      return {
        pages,
        answer: entries.sort(
          (a, b) => byLocale(a.source, b.source) || compareSpellings(a.source, b.source),
        ),
      };
    return {
      pages: [...pages, ...pagesNamed(structural, LIST_PAGE_SQL)],
      answer: withBundlePartners(entries, structural),
    };
  };

  const backlinksPage = (requested: string, page: NamePage): FactedAnswer<BacklinkEntry[]> => {
    const target = canonical(requested);
    const partners = [...bundlePartners(target)];
    type Row = {
      readonly name: string;
      readonly anchor: string | null;
      readonly fact: PageFactRow | null;
    };
    const read: NameRows<Row> = (from, inclusive, count) => {
      const range = nameRange('d.name', from, inclusive);
      const linked: Row[] = tx
        .query<PageFactRow & { anchor: string | null }>(
          `SELECT ${LIST_PAGE_SQL}, e.anchor ${BACKLINK_SOURCES_SQL}${range.where} ORDER BY d.name LIMIT ?`,
          [target, ...range.params, count],
        )
        .rows.map((row) => ({
          name: row.name,
          anchor: row.anchor,
          fact: row,
        }));
      if (partners.length === 0) return linked;
      const named = new Set(linked.map((row) => row.name));
      const structural: Row[] = partners
        .map((name) => ({ name, anchor: null, fact: null }))
        .filter(({ name }) => {
          if (named.has(name)) return false;
          if (from === undefined) return true;
          const order = compareNameBytes(name, from);
          return inclusive ? order >= 0 : order > 0;
        });
      return [...linked, ...structural]
        .sort((a, b) => compareNameBytes(a.name, b.name))
        .slice(0, count);
    };
    const rows = keysetRows(
      read,
      (row) => row.name,
      () => true,
      page,
    );
    return {
      pages: [
        ...rows.flatMap((row) => (row.fact === null ? [] : [pageFact(row.fact)])),
        ...pagesNamed(
          rows.filter((row) => row.fact === null).map((row) => row.name),
          LIST_PAGE_SQL,
        ),
      ],
      answer: rows.map((row) => ({
        source: row.name,
        anchor: row.anchor,
        snippet: null,
      })),
    };
  };

  const implicitBacklinks = (target: string): number => {
    const partners = bundlePartners(target);
    let implicit = partners.size;
    for (const batch of jsonArrayBatches(partners))
      implicit -= tx.query<{ total: number }>(
        `SELECT count(*) AS total ${BACKLINK_SOURCES_SQL}
           AND d.name IN (SELECT value FROM json_each(?))`,
        [target, batch],
      ).rows[0].total;
    return implicit;
  };

  const backlinkCount = (requested: string): number => {
    const target = canonical(requested);
    const linked = tx.query<{ total: number }>(`SELECT count(*) AS total ${BACKLINK_SOURCES_SQL}`, [
      target,
    ]).rows[0].total;
    return linked + implicitBacklinks(target);
  };

  const backlinkCounts = (documentPaths: readonly string[]): Record<string, number> => {
    const linked = new Map(
      batched<{ target: string; sources: number }>(
        `SELECT target, count(*) AS sources FROM lg_edge
          WHERE target IN (SELECT value FROM json_each(?)) GROUP BY target`,
        new Set(documentPaths.map(canonical)),
      ).map((row) => [row.target, row.sources]),
    );
    const counts = new Map<string, number>();
    const count = (target: string): number => {
      const known = counts.get(target);
      if (known !== undefined) return known;
      const total = (linked.get(target) ?? 0) + implicitBacklinks(target);
      counts.set(target, total);
      return total;
    };
    return Object.fromEntries(
      documentPaths.map((documentPath) => [documentPath, count(canonical(documentPath))]),
    );
  };

  const forwardReferences = (source: string, id: number, links: string) => {
    const byTarget = new Map<string, { form: 'wiki' | 'markdown'; text: string }[]>();
    const seen = new Set<string>();
    for (const link of linksOfOccurrences(parseStoredOccurrences(id, links))) {
      if (link.form === 'jsx') continue;
      const form = link.form === 'markdown' ? 'markdown' : 'wiki';
      const text = link.form === 'markdown' ? link.href : link.target;
      if (!text) continue;
      const key = `${form}:${text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const [edge] = resolveRawLinks([link], source, catalog).edges;
      if (!edge?.resolved) continue;
      const references = byTarget.get(edge.target) ?? [];
      references.push({ form, text });
      byTarget.set(edge.target, references);
    }
    return byTarget;
  };

  const forwardLinks: LinkTablesReader['forwardLinks'] = (documentPath, options) => {
    const page = tx.query<{ id: number; links: string | null }>(
      'SELECT id, CASE WHEN ? THEN links END AS links FROM lg_doc WHERE name = ?',
      [options?.references ? 1 : 0, documentPath],
    ).rows[0];
    if (page === undefined) return { pages: [], folders: [], answer: [] };
    const references =
      page.links === null ? undefined : forwardReferences(documentPath, page.id, page.links);
    const rows = linkedEdges(
      tx.query<EdgeRow>(
        `SELECT '' AS source, ${EDGE_TARGET_SQL} FROM lg_edge e WHERE e.source_id = ?`,
        [page.id],
      ).rows,
    );
    const edges = new Map(rows.map((row) => [row.target, row]));
    const targets = new Set(edges.keys());
    for (const partner of bundlePartners(documentPath)) targets.add(partner);
    const docs: ForwardLinkEntry[] = [...targets].sort(byLocale).map((target) => {
      const edge = edges.get(target);
      return {
        kind: 'doc',
        target,
        resolved: edge === undefined || edge.live === 1,
        anchor: edge?.anchor ?? null,
        ...(references === undefined ? {} : { references: references.get(target) ?? [] }),
        snippet: null,
      };
    });
    const externals: ForwardLinkEntry[] = tx
      .query<{ url: string; label: string | null }>(
        'SELECT url, label FROM lg_ext WHERE source_id = ?',
        [page.id],
      )
      .rows.map((row) => ({ kind: 'external' as const, ...row, snippet: null }))
      .sort((a, b) => byLocale(a.url, b.url));
    return {
      pages: pagesNamed(targets),
      folders: foldersReached(rows),
      answer: [...docs, ...externals],
    };
  };

  const docNeighbors = (documentPaths: readonly string[]): NeighborChunk => {
    const bundles = new Map<string, ReadonlySet<string>>();
    for (const documentPath of documentPaths) {
      const partners = bundlePartners(documentPath);
      if (partners.size > 0) bundles.set(documentPath, partners);
    }
    const outbound = linkedEdges(batched<EdgeRow>(SOURCE_EDGES_SQL, documentPaths));
    return {
      pages: pagesNamed(documentPaths),
      targetPages: batched<PageFactRow>(SOURCE_TARGET_PAGES_SQL, documentPaths).map(pageFact),
      folders: foldersReached(outbound),
      edges: outbound.map(graphEdge),
      externals: batched<StoredExternalEdge>(SOURCE_EXTERNALS_SQL, documentPaths),
      inbound: linkedEdges(batched<EdgeRow>(TARGET_EDGES_SQL, documentPaths)).map(graphEdge),
      bundles,
    };
  };

  const urlSources = (urls: readonly string[]): StoredGraphExternal[] =>
    batched<StoredGraphExternal>(URL_EXTERNALS_SQL, urls);

  const graphChunk = (afterDocId: number, limit = LINK_TABLES_CHUNK_PAGES): GraphChunk => {
    const pages = tx.query<PageFactRow & { id: number }>(
      `SELECT d.id, ${pageFactSql('d')} FROM lg_doc d
        WHERE d.id > ? AND NOT ${textPageSql('d')} ORDER BY d.id LIMIT ?`,
      [afterDocId, limit],
    ).rows;
    const cursor = pages.at(-1)?.id ?? afterDocId;
    const edges = linkedEdges(
      tx.query<EdgeRow>(
        `SELECT d.name AS source, ${EDGE_TARGET_SQL} FROM lg_edge e
           JOIN lg_doc d ON d.id = e.source_id WHERE e.source_id > ? AND e.source_id <= ?`,
        [afterDocId, cursor],
      ).rows,
    );
    return {
      pages: pages.map(pageFact),
      targetPages: tx
        .query<PageFactRow>(
          `SELECT DISTINCT ${pageFactSql('t')} FROM lg_edge e JOIN lg_doc t ON t.id = e.target_id
            WHERE e.source_id > ? AND e.source_id <= ? AND ${textPageSql('t')}`,
          [afterDocId, cursor],
        )
        .rows.map(pageFact),
      folders: foldersReached(edges),
      edges: edges.map(graphEdge),
      externals: tx.query<{ source: string; url: string; label: string | null }>(
        `SELECT d.name AS source, x.url, x.label FROM lg_ext x
           JOIN lg_doc d ON d.id = x.source_id WHERE x.source_id > ? AND x.source_id <= ?
          ORDER BY x.source_id`,
        [afterDocId, cursor],
      ).rows,
      cursor,
      done: pages.length < limit,
    };
  };

  const deadLinkChunk = (
    afterDocId: number,
    sourceNames: readonly string[] | undefined,
    limit = LINK_TABLES_CHUNK_PAGES,
  ): DeadLinkChunk => {
    const sourceIds = (
      sourceNames?.length
        ? tx.query<{ id: number }>(
            `SELECT id FROM lg_doc WHERE id > ?
               AND name IN (SELECT value FROM json_each(?)) ORDER BY id LIMIT ?`,
            [afterDocId, JSON.stringify(sourceNames), limit],
          )
        : tx.query<{ id: number }>('SELECT id FROM lg_doc WHERE id > ? ORDER BY id LIMIT ?', [
            afterDocId,
            limit,
          ])
    ).rows.map((row) => row.id);
    const pages = new Map<string, PageFact>();
    const deadLinks: StoredDeadLink[] = [];
    for (const row of batched<DeadLinkCandidate>(DEAD_LINK_CANDIDATES_SQL, sourceIds)) {
      if (!isDeadTarget(row.target, row.form)) continue;
      pages.set(row.name, pageFact(row));
      deadLinks.push({ target: row.target, source: row.name, anchor: row.anchor });
    }
    return {
      pages: [...pages.values()],
      deadLinks,
      cursor: sourceIds.at(-1) ?? afterDocId,
      done: sourceIds.length < limit,
    };
  };

  const assetEmbedTargets = (): string =>
    JSON.stringify(
      tx
        .query<{ target: string }>(
          "SELECT DISTINCT target FROM lg_edge WHERE form = 'jsx' AND target_id IS NULL",
        )
        .rows.map((row) => row.target)
        .filter((target) => isAssetEmbed(target, 'jsx')),
    );

  const hubTargetNamed = (prefix: string, isLast: (documentPath: string) => boolean): string => {
    const named = tx
      .query<{ target: string }>(
        'SELECT DISTINCT target FROM lg_edge WHERE target >= ? AND target < ?',
        [prefix, prefixUpperBound(prefix)],
      )
      .rows.find((row) => isLast(row.target));
    if (named === undefined) throw new LinkListChangedError();
    return named.target;
  };

  const hubCount = (): number =>
    tx.query<{ total: number }>(`SELECT count(DISTINCT e.target) AS total ${HUB_EDGES_SQL}`, [
      assetEmbedTargets(),
    ]).rows[0].total;

  const hubs = (limit: number, after?: HubPosition): LinkedAnswer<HubEntry[]> => {
    const from =
      after === undefined
        ? undefined
        : {
            count: after.count,
            documentPath:
              'documentPath' in after
                ? after.documentPath
                : hubTargetNamed(after.prefix, after.isLast),
          };
    const rows = tx.query<HubEntry & { resolved: number }>(
      `SELECT e.target AS documentPath, count(*) AS count, max(${LIVE_TARGET_SQL}) AS resolved
         ${HUB_EDGES_SQL}
        GROUP BY e.target
        ${from === undefined ? '' : 'HAVING count(*) < ? OR (count(*) = ? AND e.target > ?)'}
        ORDER BY count DESC, e.target LIMIT ?`,
      [
        assetEmbedTargets(),
        ...(from === undefined ? [] : [from.count, from.count, from.documentPath]),
        limit,
      ],
    ).rows;
    const folders = rows.flatMap((row) => {
      if (row.resolved === 1) return [];
      const path = liveFolderPath(row.documentPath);
      return path === undefined ? [] : [{ target: row.documentPath, path }];
    });
    return {
      pages: pagesNamed(
        rows.map((hub) => hub.documentPath),
        LIST_PAGE_SQL,
      ),
      folders,
      answer: rows.map(({ documentPath, count }) => ({ documentPath, count })),
    };
  };

  const orphans = (mode: OrphanMode): FactedAnswer<string[]> => {
    const rows = tx.query<PageFactRow & OrphanCandidate>(
      `SELECT ${LIST_PAGE_SQL},
          EXISTS (SELECT 1 FROM lg_edge e WHERE e.target = d.name) AS inbound,
          EXISTS (SELECT 1 FROM lg_edge e WHERE e.source_id = d.id AND (e.target_id IS NOT NULL
            OR e.form <> 'jsx' OR e.target NOT IN (SELECT value FROM json_each(?)))) AS outbound
         FROM lg_doc d WHERE NOT ${textPageSql('d')}`,
      [assetEmbedTargets()],
    ).rows;
    const byName = new Map(rows.map((row) => [row.name, row]));
    const answer = orphanPaths(
      rows.map((row) => row.name).filter((name) => !isReservedBrainStatePath(name)),
      {
        indexed: byName,
        hasInbound: (name) => byName.get(name)?.inbound === 1,
        hasOutbound: (name) => byName.get(name)?.outbound === 1,
      },
      mode,
    );
    const orphaned = new Set(answer);
    return { pages: rows.filter((row) => orphaned.has(row.name)).map(pageFact), answer };
  };

  const bundlesByPrefix = new Map<string, ReadonlyMap<string, readonly string[]>>();
  const bundlesUnder = (prefix: string): ReadonlyMap<string, readonly string[]> => {
    const known = bundlesByPrefix.get(prefix);
    if (known !== undefined) return known;
    const bundles = new Map<string, string[]>();
    for (const row of tx.query<{ name: string }>(
      `SELECT d.name FROM lg_doc d WHERE d.name >= ? AND d.name < ? AND NOT ${textPageSql('d')}`,
      [prefix, prefixUpperBound(prefix)],
    ).rows) {
      const skillPath = parseSkillBundleDocAnyScope(row.name)?.skillPath;
      if (skillPath === undefined) continue;
      bundles.set(skillPath, [...(bundles.get(skillPath) ?? []), row.name]);
    }
    bundlesByPrefix.set(prefix, bundles);
    return bundles;
  };

  const bundleNames = (name: string): Map<string, true> => {
    const own = new Map<string, true>([[name, true]]);
    if (name[0] !== '.' && !name.startsWith(MANAGED_ARTIFACT_PREFIX_SKILL)) return own;
    const parsed = parseSkillBundleDocAnyScope(name);
    if (parsed === null) return own;
    const prefix = skillBundlePrefix(parsed.skillPath);
    for (const member of bundlesUnder(prefix).get(parsed.skillPath) ?? []) own.set(member, true);
    return own;
  };

  const orphanCandidates = (mode: OrphanMode) => {
    const embeds = assetEmbedTargets();
    const select = (where: string, order: string, params: readonly unknown[], count: number) =>
      tx.query<CountedOrphanCandidate>(
        `SELECT d.id, d.name,
            EXISTS (SELECT 1 FROM lg_edge e WHERE e.target = d.name) AS inbound,
            EXISTS (SELECT 1 FROM lg_edge e WHERE e.source_id = d.id AND (e.target_id IS NOT NULL
              OR e.form <> 'jsx' OR e.target NOT IN (SELECT value FROM json_each(?)))) AS outbound
           FROM lg_doc d WHERE NOT ${textPageSql('d')}${where} ORDER BY ${order} LIMIT ?`,
        [embeds, ...params, count],
      ).rows;
    const read: NameRows<OrphanCandidate> = (from, inclusive, count) => {
      const range = nameRange('d.name', from, inclusive);
      return select(range.where, 'd.name', range.params, count);
    };
    const readAfterId = (afterDocId: number, count: number) =>
      select(' AND d.id > ?', 'd.id', [afterDocId], count);
    const isOrphan = (row: OrphanCandidate): boolean =>
      !isReservedBrainStatePath(row.name) &&
      orphanPaths(
        [row.name],
        {
          indexed: bundleNames(row.name),
          hasInbound: () => row.inbound === 1,
          hasOutbound: () => row.outbound === 1,
        },
        mode,
      ).length === 1;
    return { read, readAfterId, isOrphan };
  };

  const orphansPage = (mode: OrphanMode, page: NamePage): FactedAnswer<string[]> => {
    const { read, isOrphan } = orphanCandidates(mode);
    const answer = keysetRows(read, (row) => row.name, isOrphan, page).map((row) => row.name);
    return { pages: pagesNamed(answer, LIST_PAGE_SQL), answer };
  };

  const orphanCountChunk = (
    mode: OrphanMode,
    afterDocId: number,
    limit = LINK_TABLES_CHUNK_PAGES,
  ): OrphanCountChunk => {
    const { readAfterId, isOrphan } = orphanCandidates(mode);
    const rows = readAfterId(afterDocId, limit);
    return {
      count: rows.filter(isOrphan).length,
      cursor: rows.at(-1)?.id ?? afterDocId,
      done: rows.length < limit,
    };
  };

  const tagsPage = (page: NamePage): TagSummaryEntry[] =>
    keysetRows(
      (from, inclusive, count) => {
        const range = nameRange('tag', from, inclusive);
        return tx
          .query<{ name: string; count: number; leaf: number }>(
            `SELECT name, count,
                NOT EXISTS (SELECT 1 FROM lg_tag c WHERE c.tag >= name || '/' AND c.tag < name || '0') AS leaf
               FROM (SELECT tag AS name, count(*) AS count FROM lg_tag
                      WHERE 1${range.where} GROUP BY tag ORDER BY tag LIMIT ?)
              ORDER BY name`,
            [...range.params, count],
          )
          .rows.map(({ name, count: documents, leaf }) => ({
            name,
            count: documents,
            isLeaf: leaf === 1,
          }));
      },
      (row) => row.name,
      () => true,
      page,
    );

  const taggedDocumentCount = (tag: string): number =>
    tx.query<{ total: number }>(`SELECT count(*) AS total ${TAGGED_DOCUMENTS_SQL}`, [tag]).rows[0]
      .total;

  const taggedDocuments = (tag: string, page?: NamePage): FactedAnswer<TagDocMatch[]> => {
    type TaggedRow = PageFactRow & { matching: string };
    const read: NameRows<TaggedRow> = (from, inclusive, count) => {
      const range = nameRange('d.name', from, inclusive);
      return tx.query<TaggedRow>(
        `SELECT ${LIST_PAGE_SQL},
            CASE WHEN EXISTS (SELECT 1 FROM lg_tag WHERE tag >= ? AND tag < ?)
              THEN (SELECT json_group_array(value) FROM json_each(d.tags_lit)
                     WHERE value = m.tag OR (value >= m.tag || '/' AND value < m.tag || '0'))
              ELSE json_array(m.tag)
            END AS matching
           FROM (SELECT d.id, t.tag ${TAGGED_DOCUMENTS_SQL}${range.where}
                  ORDER BY d.name LIMIT ?) m
           JOIN lg_doc d ON d.id = m.id ORDER BY d.name`,
        [`${tag}/`, `${tag}0`, tag, ...range.params, count],
      ).rows;
    };
    const rows =
      page === undefined
        ? read(undefined, false, -1)
        : keysetRows(
            read,
            (row) => row.name,
            () => true,
            page,
          );
    const answer = rows.map((row) => {
      const matchingTags: string[] = JSON.parse(row.matching);
      return { documentPath: row.name, matchingTags: matchingTags.sort(byLocale) };
    });
    if (page === undefined) answer.sort((a, b) => byLocale(a.documentPath, b.documentPath));
    return { pages: rows.map(pageFact), answer };
  };

  const tags = (): TagSummaryEntry[] => {
    const counts = tx.query<{ name: string; count: number }>(
      'SELECT tag AS name, count(*) AS count FROM lg_tag GROUP BY tag',
    ).rows;
    const parents = new Set<string>();
    for (const { name } of counts)
      for (let slash = name.indexOf('/'); slash > 0; slash = name.indexOf('/', slash + 1))
        parents.add(name.slice(0, slash));
    return counts
      .map(({ name, count }) => ({ name, count, isLeaf: !parents.has(name) }))
      .sort((a, b) => byLocale(a.name, b.name));
  };

  const unindexedDocuments = (limit: number): UnindexedDocuments => {
    const total =
      tx.query<{ total: number }>(
        `${UNINDEXED_DOCS_SQL} SELECT count(*) AS total FROM unindexed`,
        [],
      ).rows[0]?.total ?? 0;
    if (total === 0) return { pages: [], total: 0 };
    const cataloged = tx.query<{ doc_id: string; path: string }>(
      `${UNINDEXED_DOCS_SQL} SELECT l.doc_id, ${pathSql('l')} AS path
         FROM unindexed u JOIN lg_doc l ON l.doc_id = u.doc_id ORDER BY path LIMIT ?`,
      [limit],
    ).rows;
    const uncataloged = tx
      .query<{ doc_id: string }>(
        `${UNINDEXED_DOCS_SQL} SELECT u.doc_id FROM unindexed u
          WHERE NOT EXISTS (SELECT 1 FROM lg_doc l WHERE l.doc_id = u.doc_id) LIMIT ?`,
        [limit],
      )
      .rows.flatMap((row) => {
        const path = liveDocPath(tx, row.doc_id);
        return path === undefined ? [] : [{ doc_id: row.doc_id, path }];
      });
    return {
      pages: [...cataloged, ...uncataloged]
        .map((row) => ({ docId: row.doc_id, path: row.path }))
        .sort((a, b) => byLocale(a.path, b.path))
        .slice(0, limit),
      total,
    };
  };

  return {
    hasBacklinks,
    backlinkPaths,
    backlinks,
    backlinksPage,
    backlinkCount,
    backlinkCounts,
    unindexedDocuments,
    forwardLinks,
    docNeighbors,
    urlSources,
    graphChunk,
    deadLinkChunk,
    hubCount,
    hubs,
    orphans,
    orphanCountChunk,
    orphansPage,
    tags,
    tagCount: () =>
      tx.query<{ total: number }>('SELECT count(DISTINCT tag) AS total FROM lg_tag').rows[0].total,
    tagsPage,
    taggedDocuments,
    taggedDocumentCount,
    taggedDocumentsPage: taggedDocuments,
  };
}

export type LinkTablesTransaction = <T>(
  db: BrainDb,
  body: (tx: BrainTransaction) => Synchronous<T>,
) => Promise<T>;

export function yieldToTimers(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function storedLinkReads(
  db: BrainDb,
  brainId: string,
  transaction: LinkTablesTransaction = readWhenLinkTablesReady,
): StoredLinkReads {
  return {
    read: (read) => transaction(db, (tx) => read(linkTablesReader(tx, brainId))),
    pause: yieldToTimers,
  };
}
