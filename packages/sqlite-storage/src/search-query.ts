import {
  DEFAULT_BODY_RESULT_CAP,
  DEFAULT_BRAIN_SEARCH_LIMIT,
  DEFAULT_FILE_RESULT_CAP,
  DEFAULT_FOLDER_RESULT_CAP,
  DEFAULT_PATH_ONLY_RESULT_CAP,
  HIDDEN_CONFIG_BASENAMES,
  MAX_BRAIN_SEARCH_LIMIT,
  RETIRED_CONFIG_DIR,
  SEARCH_EXCERPT_BEFORE,
  SEARCH_EXCERPT_LENGTH,
  type SearchResultEntry,
  type SearchSuccess,
  SYSTEM_DOC_NAME,
  searchSnippetFromExcerpt,
  searchSnippetTerm,
} from '@inkeep/openknowledge-core';
import {
  type SearchBudgetReason,
  SearchRefusedError,
} from '@inkeep/openknowledge-core/public-api/search-refused';
import type { SearchService } from '@inkeep/openknowledge-server/brain-runtime';
import type { BrainTransaction } from './db/contract.ts';
import { docLeafSql, docSuffixSql, textDocSql } from './registry/catalog/names.ts';

export const SEARCH_QUERY_CHAR_LIMIT = 256;
const SEARCH_TERM_LIMIT = 16;
const FUZZY_CANDIDATE_LIMIT = 256;
const FUZZY_EXPANSION_LIMIT = 64;
const DENSE_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

export const SEARCH_TRIGRAM_VERIFY_CAP = 512;
const SEARCH_TRIGRAM_VERIFY_BATCH = 32;
export const SEARCH_RANK_WINDOW = 256;

export const SEARCH_QUERY_CHUNK_CHECK_CAP = 8192;

export interface SearchQueryShape {
  readonly terms: number;
  readonly negatedTerms: number;
  readonly orGroups: number;
}

export type SearchCost =
  | (SearchQueryShape & { readonly bodies: 'none' })
  | (SearchQueryShape & {
      readonly bodies: 'planned';
      readonly broadTerms: number;
      readonly chunkChecks: number;
    });

export class SearchQueryBudgetError extends SearchRefusedError {
  declare readonly reason: SearchBudgetReason;
  readonly cost: SearchCost | undefined;

  constructor(reason: SearchBudgetReason, cost?: SearchCost) {
    super(reason);
    this.name = 'SearchQueryBudgetError';
    this.cost = cost;
  }
}

interface SearchWork {
  chunkChecks: number;
}

export function deletionKeys(term: string): string[] {
  const chars = Array.from(term);
  return [
    ...new Set([
      term,
      ...chars.map((_, i) => [...chars.slice(0, i), ...chars.slice(i + 1)].join('')),
    ]),
  ];
}

function editDistanceOne(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (a.length <= b.length) j++;
    if (a.length >= b.length) i++;
  }
  return edits + Number(i < a.length || j < b.length) <= 1;
}

export interface TermTrigrams {
  readonly match: string;
  readonly exact: boolean;
}

export function termTrigrams(term: string): TermTrigrams | undefined {
  const chars = Array.from(term);
  if (chars.length < 3) return undefined;
  const trigrams = new Set<string>();
  for (let start = 0; start + 3 <= chars.length; start++)
    trigrams.add(chars.slice(start, start + 3).join(''));
  return {
    match: [...trigrams].map((trigram) => `"${trigram.replaceAll('"', '""')}"`).join(' AND '),
    exact: chars.length === 3 && /^[a-z0-9_]+$/.test(term),
  };
}

function mdSuffixSql(alias: string): string {
  return `CASE WHEN ${docSuffixSql(alias)}='.md' THEN '.md' ELSE '' END`;
}

function searchPathSql(alias: string): string {
  return `substr(${alias}.path,1,length(${alias}.path)-length(${mdSuffixSql(alias)}))`;
}

export const catalogPaths = `WITH RECURSIVE paths(folder_id,brain_id,path) AS (
  SELECT folder_id,brain_id,name FROM folders WHERE parent_folder_id IS NULL AND deleted_at IS NULL
  UNION ALL SELECT f.folder_id,f.brain_id,p.path||'/'||f.name FROM folders f
  JOIN paths p ON p.folder_id=f.parent_folder_id AND p.brain_id=f.brain_id WHERE f.deleted_at IS NULL
), document_paths AS (
  SELECT d.*,coalesce(p.path||'/','')||d.name AS path
  FROM docs d LEFT JOIN paths p ON p.folder_id=d.parent_folder_id AND p.brain_id=d.brain_id
  WHERE d.deleted_at IS NULL
  AND (d.parent_folder_id IS NULL OR p.folder_id IS NOT NULL)
), asset_paths AS (
  SELECT a.*,coalesce(p.path||'/','')||a.name AS path
  FROM assets a LEFT JOIN paths p ON p.folder_id=a.parent_folder_id AND p.brain_id=a.brain_id
  WHERE a.deleted_at IS NULL AND (a.parent_folder_id IS NULL OR p.folder_id IS NOT NULL)
)`;

function literal(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

const hiddenNames = [...HIDDEN_CONFIG_BASENAMES].map(literal).join(',');
const skillRoot = "substr(path,2,instr(path,'/')-2)";
const skillTail = "substr(path,instr(path,'/')+8)";
const skillBundlePathSql = `(substr(path,1,1)='.' AND instr(path,'/')>2
  AND ${skillRoot} NOT GLOB '*[^A-Za-z0-9_-]*'
  AND substr(path,instr(path,'/')+1,7)='skills/'
  AND instr(${skillTail},'/')>1 AND length(${skillTail})>instr(${skillTail},'/'))`;

const skillEntry = `substr(${skillTail},instr(${skillTail},'/')+1)`;

const linkRewritePathSql = `path <> ${literal(SYSTEM_DOC_NAME)}
  AND ('/' || path) NOT LIKE ${literal(`%/${RETIRED_CONFIG_DIR}/%`)}
  AND instr(path,'..')=0 AND instr(path,char(92))=0 AND substr(path,1,1)<>'/'
  AND instr(path,'//')=0 AND path<>''`;

export const admittedPathSql = `${linkRewritePathSql}
  AND NOT (${skillBundlePathSql} AND ${skillEntry} GLOB 'SKILL.*' AND lower(substr(${skillEntry},7)) IN ('md','mdx'))`;

function documentPathOf(pagesOnly: boolean, admitted = admittedPathSql): string {
  return `WITH RECURSIVE ancestors(folder_id,brain_id,path,visited) AS (
  SELECT d.parent_folder_id,d.brain_id,d.name,json_array() FROM docs d
  WHERE d.doc_id=$1 AND d.current_epoch=$2 AND d.deleted_at IS NULL
  ${pagesOnly ? `AND NOT (${textDocSql('d')})` : ''}
  UNION ALL SELECT f.parent_folder_id,f.brain_id,f.name||'/'||a.path,json_insert(a.visited,'$[#]',f.folder_id)
  FROM folders f JOIN ancestors a ON f.folder_id=a.folder_id AND f.brain_id=a.brain_id
  WHERE f.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM json_each(a.visited) WHERE value=f.folder_id)
) SELECT path FROM ancestors WHERE folder_id IS NULL AND ${admitted}`;
}

export const documentPathSql = documentPathOf(false);

export const headDocumentPathSql = documentPathOf(false, linkRewritePathSql);

export const documentPathsSql = `${catalogPaths} SELECT doc_id,path FROM document_paths
  WHERE (doc_id,current_epoch) IN (SELECT value->>0,value->>1 FROM json_each(?))
  AND ${admittedPathSql}`;

export const linkRewritePagePathSql = documentPathOf(true, linkRewritePathSql);

export type SearchParameters = Parameters<SearchService['buildSearchResponse']>[0];

export interface SearchQueryOptions {
  readonly fuzzy?: boolean;
}

const categorySql =
  "CASE WHEN lexical>=500 THEN 'lexical' WHEN lexical=450 AND chunk_id IS NULL THEN 'path' ELSE 'body' END";
const rankWindowOrderSql = 'lexical DESC,chunk_id IS NULL,path,id';

const resultOrderSql = 'score DESC,path||path_suffix,id';

function lexicalScoreSql(row: string): string {
  return `(CASE
      WHEN lower(${row}.title)=q OR lower(${row}.name)=q OR lower(${row}.name)=q||'.md' OR lower(${row}.name)=q||'.mdx' THEN 700
      WHEN lower(${row}.path)=q OR lower(${row}.path)=q||'.md' OR lower(${row}.path)=q||'.mdx' THEN 650
      WHEN substr(lower(${row}.title),1,length(q))=q OR substr(lower(${row}.name),1,length(q))=q THEN 600
      WHEN instr('/'||lower(${row}.path),'/'||q)>0 THEN 550
      WHEN instr(lower(${row}.title),q)>0 OR instr(lower(${row}.name),q)>0 THEN 500
      WHEN instr(lower(${row}.path),q)>0 THEN 450 ELSE 0 END) * CASE WHEN ${row}.hidden=1 THEN 0.5 ELSE 1 END`;
}

type SearchOperator = 'AND' | 'OR' | 'NOT';

interface PlannedTerm {
  readonly term: string;
  readonly alternatives: readonly string[];
  readonly index: number;
}

interface PlannedGroup {
  readonly position: number;
  readonly operator: SearchOperator | undefined;
  readonly terms: readonly PlannedTerm[];
}

interface VerifiedTerm {
  readonly planned: PlannedTerm;
  readonly group: PlannedGroup;
  readonly trigrams: string;
  readonly narrowing: Narrowing | undefined;
}

interface Narrowing {
  readonly holds: string;
  readonly terms: readonly PlannedTerm[];
}

const termBit = (planned: PlannedTerm) => 2 ** (planned.index - 1);

function groupHolds(group: PlannedGroup, mask: string): string {
  const bits = group.terms.reduce((sum, planned) => sum + termBit(planned), 0);
  return group.terms.length === 0 ? '0' : `(${mask}&${bits})=${bits}`;
}

function groupsHold(groups: readonly PlannedGroup[], mask: string, skipNegated: boolean): string {
  const [first, ...rest] = groups;
  let holds = first === undefined ? '0' : groupHolds(first, mask);
  for (const group of rest) {
    if (group.operator === 'NOT' && skipNegated) continue;
    const next = groupHolds(group, mask);
    holds =
      group.operator === 'OR'
        ? `(${holds} OR ${next})`
        : `(${holds} AND ${group.operator === 'NOT' ? 'NOT ' : ''}${next})`;
  }
  return holds;
}

const groupsBefore = (groups: readonly PlannedGroup[], group: PlannedGroup) =>
  groups.slice(0, groups.indexOf(group));

const otherTerms = (group: PlannedGroup, planned: PlannedTerm) =>
  group.terms.filter((other) => other.index !== planned.index);

const termHolds = (planned: PlannedTerm, mask: string) => `(${mask}&${termBit(planned)})<>0`;

function narrowingOf(
  groups: readonly PlannedGroup[],
  group: PlannedGroup,
  planned: PlannedTerm,
  mask: string,
): Narrowing | undefined {
  const others = otherTerms(group, planned);
  const later = groups.filter((next) => next.position > group.position && next.operator === 'AND');
  const before =
    group.operator === 'AND' || group.operator === 'NOT' ? groupsBefore(groups, group) : [];
  const conditions = [
    ...others.map((other) => termHolds(other, mask)),
    ...later.map((next) => groupHolds(next, mask)),
    ...(before.length === 0 ? [] : [groupsHold(before, mask, true)]),
  ];
  return conditions.length === 0
    ? undefined
    : {
        holds: conditions.join(' AND '),
        terms: [
          ...others,
          ...later.flatMap((next) => next.terms),
          ...before
            .filter((earlier) => earlier.operator !== 'NOT')
            .flatMap((earlier) => earlier.terms),
        ],
      };
}

function exactConstraintOf(
  groups: readonly PlannedGroup[],
  group: PlannedGroup,
  planned: PlannedTerm,
  mask: string,
): string | undefined {
  const later = groups.filter((next) => next.position > group.position);
  const conditions = [
    ...otherTerms(group, planned).map((other) => termHolds(other, mask)),
    ...later.filter((next) => next.operator === 'AND').map((next) => groupHolds(next, mask)),
    ...later
      .filter((next) => next.operator === 'NOT')
      .map((next) => `NOT ${groupHolds(next, mask)}`),
    ...(group.operator === 'AND' ? [groupsHold(groupsBefore(groups, group), mask, false)] : []),
  ];
  return conditions.length === 0 ? undefined : conditions.join(' AND ');
}

export function buildSearchQuery(
  tx: BrainTransaction,
  params: SearchParameters,
  brainId: string,
  options: SearchQueryOptions = {},
  work: SearchWork = { chunkChecks: 0 },
): {
  sql: string;
  bindings: unknown[];
  cost: SearchCost;
  snippetTerm: string | undefined;
} {
  // oxlint-disable-next-line ok/no-document-name-guess -- search ranks a query against the path without its extension; results carry the full path
  const input = params.query.trim().replace(/\.(?:md|mdx)$/i, '');
  const query = input.toLowerCase();
  if (Array.from(query).length > SEARCH_QUERY_CHAR_LIMIT)
    throw new SearchQueryBudgetError('length');
  const bindings: unknown[] = [];
  const bind = (value: unknown) => `json_extract($1,'$[${bindings.push(value) - 1}]')`;
  const rows = (value: unknown) => `json_each($1,'$[${bindings.push(value) - 1}]')`;
  const staged: string[] = [];
  const stage = (value: unknown) => `$${staged.push(JSON.stringify(value)) + 2}`;
  const parameters = () => [JSON.stringify(bindings), brainId, ...staged];
  const run = <Row>(sql: string) => tx.query<Row>(sql, parameters()).rows;
  const scopes = new Set(
    params.scopes ??
      (params.intent === 'full_text'
        ? ['document', 'content', 'asset']
        : params.intent === 'autocomplete'
          ? ['document']
          : ['document', 'folder', 'asset']),
  );
  const navigation =
    params.ranking === 'navigation' ||
    (params.ranking !== 'relevance' && params.intent !== 'full_text');
  const catalog = `${catalogPaths}, catalog AS (
    SELECT 'page:'||d.doc_id AS id,'document' AS kind,${searchPathSql('d')} AS path,${docLeafSql('d')} AS name,CASE WHEN ${textDocSql('d')} THEN d.name ELSE coalesce(nullif(m.title,''),${docLeafSql('d')}) END AS title,
    d.updated_at AS modified_at,${mdSuffixSql('d')} AS path_suffix,
    CASE WHEN ${skillBundlePathSql} THEN 0 WHEN d.path LIKE '.%' OR instr(d.path,'/.')>0 OR ${docLeafSql('d')} IN (${hiddenNames}) THEN 1 ELSE 0 END AS hidden
    FROM document_paths d LEFT JOIN search_documents m ON m.doc_id=d.doc_id
    WHERE d.brain_id=$2
    AND (m.doc_id IS NULL OR m.epoch=d.current_epoch)
    AND ${admittedPathSql}
    UNION ALL SELECT 'folder:'||p.folder_id,'folder',p.path,f.name,f.name,f.updated_at,'',
    CASE WHEN ${skillBundlePathSql} THEN 0 WHEN p.path LIKE '.%' OR instr(p.path,'/.')>0 THEN 1 ELSE 0 END
    FROM paths p JOIN folders f ON f.folder_id=p.folder_id
    WHERE p.brain_id=$2 AND ${admittedPathSql}
    ${
      scopes.has('asset')
        ? `UNION ALL SELECT 'file:'||a.asset_id,'asset',a.path,a.name,a.name,a.updated_at,'',
    CASE WHEN ${skillBundlePathSql} THEN 0 WHEN a.path LIKE '.%' OR instr(a.path,'/.')>0 OR a.name IN (${hiddenNames}) THEN 1 ELSE 0 END
    FROM asset_paths a
    WHERE a.brain_id=$2 AND ${admittedPathSql}`
        : ''
    }
  )`;
  const ctes: string[] = [];
  const parts = input.split(/\s+(AND|OR|NOT)\s+/);
  let termCount = 0;
  let expansionCount = 0;
  const body = params.intent === 'full_text' && (scopes.has('document') || scopes.has('content'));
  const ftsMatch = (alternatives: readonly string[]) =>
    alternatives.map((alternative) => `"${alternative.replaceAll('"', '""')}"*`).join(' OR ');
  const plannedGroups: PlannedGroup[] = [];
  for (let group = 0; group < parts.length; group += 2) {
    const terms = parts[group]?.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
    const planned: PlannedTerm[] = [];
    for (const term of terms) {
      if (++termCount > SEARCH_TERM_LIMIT) throw new SearchQueryBudgetError('terms');
      const alternatives = [term];
      if (
        options.fuzzy !== false &&
        params.intent === 'full_text' &&
        term.length >= 4 &&
        term.length <= 64 &&
        !DENSE_SCRIPT.test(term)
      ) {
        const keys = deletionKeys(term);
        const candidates = tx.query<{ term: string }>(
          `${catalogPaths} SELECT DISTINCT v.term FROM (
          SELECT term,doc_id FROM search_name_deletions WHERE deletion IN (SELECT value FROM json_each(?))
          ) v JOIN document_paths d ON d.doc_id=v.doc_id
          JOIN search_documents m ON m.doc_id=d.doc_id AND m.epoch=d.current_epoch
          WHERE d.brain_id=? AND ${admittedPathSql} ORDER BY v.term LIMIT ?`,
          [JSON.stringify(keys), brainId, FUZZY_CANDIDATE_LIMIT + 1],
        ).rows;
        if (candidates.length > FUZZY_CANDIDATE_LIMIT) throw new SearchQueryBudgetError('fuzzy');
        alternatives.push(
          ...candidates
            .map((row) => row.term)
            .filter((candidate) => candidate !== term && editDistanceOne(term, candidate)),
        );
        expansionCount += alternatives.length - 1;
        if (expansionCount > FUZZY_EXPANSION_LIMIT) throw new SearchQueryBudgetError('fuzzy');
      }
      planned.push({ term, alternatives, index: termCount });
    }
    plannedGroups.push({
      position: group,
      operator: group > 0 ? (parts[group - 1] as SearchOperator) : undefined,
      terms: planned,
    });
  }
  // oxlint-disable-next-line ok/no-document-name-guess -- search ranks a query against the path without its extension; results carry the full path
  const q = bind(query.replace(/\.(?:md|mdx)$/, ''));
  const queryCte = `query(q) AS (VALUES(${q}))`;
  const shape: SearchQueryShape = {
    terms: termCount,
    negatedTerms: plannedGroups
      .filter((group) => group.operator === 'NOT')
      .reduce((sum, group) => sum + group.terms.length, 0),
    orGroups: plannedGroups.filter((group) => group.operator === 'OR').length,
  };
  const plannedTerms = plannedGroups.flatMap((group) => group.terms);
  const lexicalMatch = (row: string) =>
    `EXISTS (SELECT 1 FROM json_each(t.value,'$[1]') a WHERE instr(lower(${row}.title),a.value)>0 OR instr(lower(${row}.path),a.value)>0)`;
  const lexicalTerms = rows(
    plannedTerms.map((planned) => [termBit(planned), planned.alternatives]),
  );
  const lexicalMask = (row: string) =>
    `coalesce((SELECT sum(json_extract(t.value,'$[0]')) FROM ${lexicalTerms} t WHERE ${lexicalMatch(row)}),0)`;
  let cost: SearchCost = { ...shape, bodies: 'none' };
  if (body) {
    const verified: VerifiedTerm[] = plannedGroups.flatMap((group) =>
      group.terms.flatMap((planned) => {
        const trigrams = termTrigrams(planned.term);
        return trigrams === undefined || trigrams.exact
          ? []
          : [
              {
                planned,
                group,
                trigrams: trigrams.match,
                narrowing: narrowingOf(plannedGroups, group, planned, 'r.mask'),
              },
            ];
      }),
    );
    const narrowed = verified.flatMap(({ planned, narrowing }) =>
      narrowing === undefined ? [] : [{ planned, narrowing }],
    );
    const reached = [
      ...new Map(
        narrowed
          .flatMap((entry) => entry.narrowing.terms)
          .map((planned) => [planned.index, planned]),
      ).values(),
    ];
    const narrowing =
      narrowed.length === 0
        ? []
        : [
            `reach(doc_id,bit) AS (SELECT substr(c.id,6),json_extract(t.value,'$[0]') FROM catalog c JOIN ${rows(reached.map((planned) => [termBit(planned), planned.alternatives]))} t ON ${lexicalMatch('c')} WHERE c.kind='document'
          UNION ALL SELECT k.doc_id,json_extract(t.value,'$[0]') FROM ${rows(reached.map((planned) => [termBit(planned), ftsMatch(planned.alternatives)]))} t CROSS JOIN search_fts JOIN doc_md_chunks k ON k.chunk_id=search_fts.rowid WHERE search_fts MATCH json_extract(t.value,'$[1]')
          UNION ALL SELECT k.doc_id,json_extract(t.value,'$[0]') FROM ${rows(
            reached.flatMap((planned) => {
              const trigrams = termTrigrams(planned.term);
              return trigrams === undefined ? [] : [[termBit(planned), trigrams.match]];
            }),
          )} t CROSS JOIN search_trigram JOIN doc_md_chunks k ON k.chunk_id=search_trigram.rowid WHERE search_trigram MATCH json_extract(t.value,'$[1]'))`,
            `narrow(doc_id,bit) AS (SELECT r.doc_id,json_extract(v.value,'$[0]') FROM (SELECT doc_id,sum(DISTINCT bit) AS mask FROM reach GROUP BY doc_id) r
          JOIN ${rows(narrowed.map((entry) => [termBit(entry.planned)]))} v ON CASE json_extract(v.value,'$[0]') ${narrowed
            .map((entry) => `WHEN ${termBit(entry.planned)} THEN ${entry.narrowing.holds}`)
            .join(' ')} END)`,
          ];
    const support = [
      ...narrowing,
      ...(verified.length === 0
        ? []
        : [
            `fts_hit(chunk_id,bit) AS (SELECT search_fts.rowid,json_extract(v.value,'$[0]') FROM ${rows(verified.map((entry) => [termBit(entry.planned), ftsMatch(entry.planned.alternatives)]))} v CROSS JOIN search_fts WHERE search_fts MATCH json_extract(v.value,'$[1]'))`,
          ]),
    ];
    const verifiedTerms = (entries: readonly VerifiedTerm[]) =>
      rows(
        entries.map((entry) => [
          termBit(entry.planned),
          entry.trigrams,
          entry.planned.term,
          entry.narrowing === undefined ? 0 : 1,
        ]),
      );
    const candidateFilter = (
      entries: readonly VerifiedTerm[],
    ) => `search_trigram MATCH json_extract(t.value,'$[1]')
            AND (k.chunk_id,json_extract(t.value,'$[0]')) NOT IN (SELECT chunk_id,bit FROM fts_hit)${
              entries.some((entry) => entry.narrowing !== undefined)
                ? `
            AND (json_extract(t.value,'$[3]')=0 OR (k.doc_id,json_extract(t.value,'$[0]')) IN (SELECT doc_id,bit FROM narrow))`
                : ''
            }`;
    const counts = new Map(
      verified.length === 0
        ? []
        : run<{ bit: number; n: number }>(
            `${catalog},${support.join(',')} SELECT json_extract(t.value,'$[0]') AS bit,(SELECT count(*) FROM (
              SELECT 1 FROM search_trigram JOIN doc_md_chunks k ON k.chunk_id=search_trigram.rowid
              WHERE ${candidateFilter(verified)}
              AND k.doc_id IN (SELECT substr(id,6) FROM catalog WHERE kind='document') LIMIT ${SEARCH_QUERY_CHUNK_CHECK_CAP + 1})) AS n FROM ${verifiedTerms(verified)} t`,
          ).map((row) => [Number(row.bit), Number(row.n)]),
    );
    const count = (entry: VerifiedTerm) => counts.get(termBit(entry.planned)) ?? 0;
    const broad = verified.filter((entry) => count(entry) > SEARCH_TRIGRAM_VERIFY_CAP);
    const [single] = broad;
    const wide = broad.length === 1 && single?.group.operator !== 'NOT' ? single : undefined;
    const charge = (checks: number) => {
      const chunkChecks = work.chunkChecks + checks;
      if (chunkChecks > SEARCH_QUERY_CHUNK_CHECK_CAP)
        throw new SearchQueryBudgetError('work_cap', {
          ...shape,
          bodies: 'planned',
          broadTerms: broad.length,
          chunkChecks,
        });
      work.chunkChecks = chunkChecks;
    };
    charge(
      verified.filter((entry) => entry !== wide).reduce((sum, entry) => sum + count(entry), 0),
    );
    const exactTerms = plannedTerms.flatMap((planned) => {
      const trigrams = termTrigrams(planned.term);
      return trigrams?.exact ? [[termBit(planned), trigrams.match]] : [];
    });
    const checked = verified.filter((entry) => entry !== wide);
    const bodyMembers = [
      `SELECT 'page:'||c.doc_id AS id,c.chunk_id,json_extract(t.value,'$[0]') AS bit FROM ${rows(plannedTerms.map((planned) => [termBit(planned), ftsMatch(planned.alternatives)]))} t CROSS JOIN search_fts
          JOIN doc_md_chunks c ON c.chunk_id=search_fts.rowid
          JOIN doc_md_heads h ON h.doc_id=c.doc_id
          JOIN docs d ON d.doc_id=h.doc_id AND d.current_epoch=h.epoch
          WHERE search_fts MATCH json_extract(t.value,'$[1]') AND d.brain_id=$2`,
      ...(exactTerms.length === 0
        ? []
        : [
            `SELECT 'page:'||c.doc_id,c.chunk_id,json_extract(t.value,'$[0]') FROM ${rows(exactTerms)} t CROSS JOIN search_trigram
          JOIN doc_md_chunks c ON c.chunk_id=search_trigram.rowid
          JOIN doc_md_heads h ON h.doc_id=c.doc_id
          JOIN docs d ON d.doc_id=h.doc_id AND d.current_epoch=h.epoch
          WHERE search_trigram MATCH json_extract(t.value,'$[1]') AND d.brain_id=$2`,
          ]),
      ...(checked.length === 0
        ? []
        : [
            `SELECT 'page:'||c.doc_id,c.chunk_id,g.bit FROM (
            SELECT k.chunk_id,json_extract(t.value,'$[0]') AS bit,json_extract(t.value,'$[2]') AS needle
            FROM ${verifiedTerms(checked)} t CROSS JOIN search_trigram JOIN doc_md_chunks k ON k.chunk_id=search_trigram.rowid
            WHERE ${candidateFilter(checked)}) g
          JOIN doc_md_chunks c ON c.chunk_id=g.chunk_id
          JOIN doc_md_heads h ON h.doc_id=c.doc_id
          JOIN docs d ON d.doc_id=h.doc_id AND d.current_epoch=h.epoch
          WHERE (instr(lower(c.md_text),g.needle)>0 OR instr(lower(c.overlap),g.needle)>0) AND d.brain_id=$2`,
          ]),
    ];
    const bodyCte = (members: readonly string[]) =>
      `body(id,chunk_id,bit) AS (${members.join('\n          UNION ALL ')})`;
    if (wide !== undefined) {
      const { planned } = wide;
      const exact = exactConstraintOf(plannedGroups, wide.group, planned, 'p.mask');
      const widePrefix =
        exact === undefined
          ? catalog
          : `${catalog},${[...support, bodyCte(bodyMembers)].join(',')},held AS (
                SELECT c.*,${lexicalMask('c')}|coalesce(b.mask,0) AS mask FROM catalog c
                LEFT JOIN (SELECT id,sum(DISTINCT bit) AS mask FROM body GROUP BY id) b ON b.id=c.id)`;
      const trigramMatch = bind(wide.trigrams);
      const ftsHit = bind(ftsMatch(planned.alternatives));
      const candidates = (ranked: boolean) => {
        const pages = exact !== undefined ? 'held' : ranked ? 'catalog' : undefined;
        return `SELECT k.chunk_id${ranked ? `,p.path,p.id,${lexicalScoreSql('p')} AS lexical` : ''}
            FROM search_trigram JOIN doc_md_chunks k ON k.chunk_id=search_trigram.rowid${
              pages === undefined ? '' : `\n            JOIN ${pages} p ON p.id='page:'||k.doc_id`
            }${ranked ? ' CROSS JOIN query' : ''}
            WHERE search_trigram MATCH ${trigramMatch}
            AND k.chunk_id NOT IN (SELECT rowid FROM search_fts WHERE search_fts MATCH ${ftsHit})${
              exact === undefined ? '' : `\n            AND ${exact}`
            }`;
      };
      const verify = (chunks: readonly number[]) => {
        charge(chunks.length);
        return tx.query<{ doc_id: string; chunk_id: number }>(
          `SELECT c.doc_id,c.chunk_id FROM doc_md_chunks c
          JOIN doc_md_heads h ON h.doc_id=c.doc_id
          JOIN docs d ON d.doc_id=h.doc_id AND d.current_epoch=h.epoch
          WHERE c.chunk_id IN (SELECT value FROM json_each(?)) AND d.brain_id=?
          AND (instr(lower(c.md_text),?)>0 OR instr(lower(c.overlap),?)>0)`,
          [JSON.stringify(chunks), brainId, planned.term, planned.term],
        ).rows;
      };
      const chunks = run<{ chunk_id: number }>(
        `${widePrefix} SELECT chunk_id FROM (${candidates(false)} LIMIT ${SEARCH_TRIGRAM_VERIFY_CAP + 1})`,
      ).map((row) => Number(row.chunk_id));
      let hits: (readonly [docId: string, chunkId: number])[];
      if (chunks.length <= SEARCH_TRIGRAM_VERIFY_CAP)
        hits = verify(chunks).map((row) => [row.doc_id, Number(row.chunk_id)]);
      else {
        const kept = new Map<string, number>();
        const partitions = new Map<string, number[]>();
        for (const row of run<{ chunk_id: number; category: string }>(
          `${widePrefix},${queryCte} SELECT chunk_id,${categorySql} AS category FROM (${candidates(true)})
          ORDER BY ${rankWindowOrderSql},chunk_id`,
        )) {
          const partition = partitions.get(row.category);
          if (partition === undefined) partitions.set(row.category, [Number(row.chunk_id)]);
          else partition.push(Number(row.chunk_id));
        }
        for (const partition of partitions.values()) {
          let found = 0;
          for (let start = 0; start < partition.length && found < SEARCH_RANK_WINDOW; ) {
            const batch = partition.slice(
              start,
              start + Math.max(SEARCH_RANK_WINDOW - found, SEARCH_TRIGRAM_VERIFY_BATCH),
            );
            start += batch.length;
            const verifiedHits = new Map(
              verify(batch).map((row) => [Number(row.chunk_id), row.doc_id]),
            );
            for (const chunk of batch) {
              const docId = verifiedHits.get(chunk);
              if (docId === undefined || kept.has(docId)) continue;
              if (found >= SEARCH_RANK_WINDOW) break;
              kept.set(docId, chunk);
              found++;
            }
          }
        }
        hits = [...kept];
      }
      bodyMembers.push(
        `SELECT 'page:'||json_extract(value,'$[0]'),json_extract(value,'$[1]'),${termBit(planned)} FROM json_each(${stage(hits)})`,
      );
    }
    ctes.push(
      queryCte,
      ...support,
      bodyCte(bodyMembers),
      'body_agg AS (SELECT id,min(chunk_id) AS chunk_id,sum(DISTINCT bit) AS mask FROM body GROUP BY id)',
      `masked AS MATERIALIZED (SELECT c.*,b.chunk_id,${lexicalMask('c')}|coalesce(b.mask,0) AS mask FROM catalog c LEFT JOIN body_agg b ON b.id=c.id)`,
    );
    cost = {
      ...shape,
      bodies: 'planned',
      broadTerms: broad.length,
      chunkChecks: work.chunkChecks,
    };
  } else
    ctes.push(
      queryCte,
      `masked AS MATERIALIZED (SELECT c.*,NULL AS chunk_id,${lexicalMask('c')} AS mask FROM catalog c)`,
    );
  ctes.push(`ranked AS (
    SELECT m.*,${lexicalScoreSql('m')} AS lexical FROM masked m CROSS JOIN query
    WHERE q<>'' AND ((kind='document' AND ${bind(scopes.has('document') || scopes.has('content') ? 1 : 0)}) OR (kind='folder' AND ${bind(scopes.has('folder') ? 1 : 0)}) OR (kind='asset' AND ${bind(scopes.has('asset') ? 1 : 0)}))
    AND ${groupsHold(plannedGroups, 'm.mask', false)}
  )`);
  ctes.push(
    `bounded AS (SELECT * FROM (SELECT *,row_number() OVER (PARTITION BY kind,${categorySql} ORDER BY ${rankWindowOrderSql}) AS bound_rank FROM ranked) WHERE bound_rank<=${SEARCH_RANK_WINDOW})`,
  );
  const contiguous = bind(params.query.trim());
  ctes.push(`scored AS (SELECT *, lexical*1000+CASE WHEN chunk_id IS NULL THEN 0 WHEN EXISTS(SELECT 1 FROM doc_md_chunks b WHERE b.chunk_id=ranked.chunk_id AND (instr(b.md_text,${contiguous})>0 OR instr(b.overlap,${contiguous})>0)) THEN 2 ELSE 1 END AS score,
    ${categorySql} AS category FROM bounded AS ranked)`);
  ctes.push(`numbered AS (SELECT *,row_number() OVER (PARTITION BY kind ORDER BY ${resultOrderSql}) AS kind_rank,
    row_number() OVER (PARTITION BY category ORDER BY ${resultOrderSql}) AS category_rank FROM scored)`);
  const limit = Number.isFinite(params.limit)
    ? Math.max(
        1,
        Math.min(MAX_BRAIN_SEARCH_LIMIT, Math.trunc(params.limit ?? DEFAULT_BRAIN_SEARCH_LIMIT)),
      )
    : DEFAULT_BRAIN_SEARCH_LIMIT;
  const caps = navigation
    ? `AND (kind<>'folder' OR kind_rank<=${DEFAULT_FOLDER_RESULT_CAP})
    AND (kind<>'asset' OR kind_rank<=${DEFAULT_FILE_RESULT_CAP})
    AND ((category='lexical' AND category_rank<=${MAX_BRAIN_SEARCH_LIMIT}) OR (category='body' AND category_rank<=${DEFAULT_BODY_RESULT_CAP}) OR (category='path' AND category_rank<=${DEFAULT_PATH_ONLY_RESULT_CAP}))`
    : '';
  const term = searchSnippetTerm(params.query);
  const snippetTerm = bind(term ?? query);
  const sql = `${catalog},${ctes.join(',')} SELECT id,kind,
      path||path_suffix AS result_path,title,
      (SELECT CASE
        WHEN body_at>0 THEN substr(md_text,max(body_from,body_from+body_at-1-${SEARCH_EXCERPT_BEFORE}),${SEARCH_EXCERPT_LENGTH})
        WHEN overlap_at>0 THEN substr(overlap,max(1,overlap_at-${SEARCH_EXCERPT_BEFORE}),${SEARCH_EXCERPT_LENGTH})
        ELSE substr(md_text,body_from,${SEARCH_EXCERPT_LENGTH}) END
      FROM (SELECT md_text,overlap,body_from,instr(lower(substr(md_text,body_from)),${snippetTerm}) AS body_at,
          instr(lower(overlap),${snippetTerm}) AS overlap_at
        FROM (SELECT md_text,overlap,CASE WHEN fence_nl=0 THEN 1
            ELSE fence_nl+4+coalesce(nullif(instr(substr(md_text,fence_nl+4),char(10)),0),length(md_text)-fence_nl-3) END AS body_from
          FROM (SELECT md_text,overlap,CASE WHEN chunk_index=0
              AND rtrim(substr(md_text,1,instr(md_text,char(10))-1),' '||char(9)||char(13))='---'
              THEN coalesce(nullif(instr(substr(md_text,instr(md_text,char(10))+1),char(10)||'---'),0)+instr(md_text,char(10)),0) ELSE 0 END AS fence_nl
            FROM (SELECT md_text,overlap,chunk_index FROM doc_md_chunks WHERE chunk_id=numbered.chunk_id LIMIT 1)
            LIMIT 1)
          LIMIT 1)
        LIMIT 1)
      LIMIT 1) AS snippet
      FROM numbered WHERE 1 ${caps} ORDER BY ${resultOrderSql} LIMIT ${bind(limit)}`;
  if (sql.length > 90_000) throw new SearchQueryBudgetError('sql_size');
  return {
    sql,
    bindings: parameters(),
    snippetTerm: term,
    cost,
  };
}

export interface SearchRun {
  readonly items: readonly SearchResultEntry[];
  readonly cost: SearchCost;
}

interface SearchRow {
  id: string;
  kind: 'document' | 'folder' | 'asset';
  result_path: string;
  title: string;
  snippet: string | null;
}

export function runSearchQuery(
  tx: BrainTransaction,
  params: SearchParameters,
  brainId: string,
): SearchRun {
  const work: SearchWork = { chunkChecks: 0 };
  const multiTerm = (params.query.match(/[\p{L}\p{N}_]+/gu)?.length ?? 0) > 1;
  let query = buildSearchQuery(tx, params, brainId, { fuzzy: !multiTerm }, work);
  let page = tx.query<SearchRow>(query.sql, query.bindings).rows;
  if (page.length === 0 && multiTerm && params.intent === 'full_text' && params.query.trim()) {
    query = buildSearchQuery(tx, params, brainId, {}, work);
    page = tx.query<SearchRow>(query.sql, query.bindings).rows;
  }
  return {
    items: page.map((row) => {
      const snippet = row.snippet
        ? searchSnippetFromExcerpt(row.snippet, query.snippetTerm)
        : undefined;
      return {
        id: row.id.slice(row.id.indexOf(':') + 1),
        kind: row.kind,
        path: row.result_path,
        title: row.title,
        snippet: snippet || null,
      };
    }),
    cost: query.cost,
  };
}

export function searchSuccess(run: SearchRun): SearchSuccess {
  return { items: [...run.items] };
}
