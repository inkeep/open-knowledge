import { type AnyOrama, count, create, insertMultiple, removeMultiple, search } from '@orama/orama';
import { tokenizer as oramaTokenizer } from '@orama/orama/components';
import { boundedLevenshtein } from '@orama/orama/internals';
import { stripFrontmatter } from '../extensions/frontmatter.ts';
import { isHiddenDocName } from '../util/doc-name.ts';

export type BrainSearchKind = 'page' | 'folder' | 'file';
export type BrainSearchIntent = 'omnibar' | 'autocomplete' | 'full_text';
export type BrainSearchScope = BrainSearchKind | 'content';

export type BrainSearchRanking = 'navigation' | 'relevance';

export interface BrainSearchDocument {
  id: string;
  kind: BrainSearchKind;
  path: string;
  title: string;
  name: string;
  pathSegments: string;
  content: string;
  modifiedTs: number;
}

export interface BrainSearchResult {
  document: BrainSearchDocument;
  score: number;
  signals: {
    lexical: number;
    fullText: number;
    recency: number;
  };
}

export interface BrainSearchOptions {
  intent?: BrainSearchIntent;
  ranking?: BrainSearchRanking;
  scopes?: readonly BrainSearchScope[];
  limit?: number;
}

export interface BrainSearchCorpus {
  documents: readonly BrainSearchDocument[];
}

export const DEFAULT_BRAIN_SEARCH_LIMIT = 20;
export const MAX_BRAIN_SEARCH_LIMIT = 100;

export const DEFAULT_FOLDER_RESULT_CAP = 3;
export const DEFAULT_FILE_RESULT_CAP = 3;

const DEFAULT_LEXICAL_RESULT_CAP = MAX_BRAIN_SEARCH_LIMIT;
export const DEFAULT_BODY_RESULT_CAP = 6;
export const DEFAULT_PATH_ONLY_RESULT_CAP = 4;

const LEXICAL_BRACKET_FLOOR = 500;
const PATH_SUBSTRING_BRACKET = 450;

const BRAIN_SEARCH_SCHEMA = {
  id: 'string',
  kind: 'enum',
  path: 'string',
  title: 'string',
  name: 'string',
  pathSegments: 'string',
  content: 'string',
  modifiedTs: 'number',
} as const;

type BrainSearchDocumentField = 'title' | 'name' | 'path' | 'pathSegments' | 'content';
type BrainSearchIndex = AnyOrama;

const brainSearchIndexes = new WeakMap<BrainSearchCorpus, BrainSearchIndex>();

export function clampBrainSearchLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_BRAIN_SEARCH_LIMIT;
  return Math.max(1, Math.min(MAX_BRAIN_SEARCH_LIMIT, Math.trunc(limit)));
}

function normalize(value: string): string {
  return value.trim().toLowerCase();
}

const DOC_EXTENSION_RE = /\.(?:md|mdx)$/;

function queryForKind(normalizedQuery: string, kind: BrainSearchKind): string {
  if (kind !== 'page') return normalizedQuery;
  const stripped = normalizedQuery.replace(DOC_EXTENSION_RE, '');
  return stripped.length > 0 ? stripped : normalizedQuery;
}

export function brainSearchBasename(path: string): string {
  const segments = path.split('/').filter(Boolean);
  return segments[segments.length - 1] ?? path;
}

export function brainSearchPathSegments(path: string): string {
  return path.split('/').filter(Boolean).join(' ');
}

export function createBrainSearchDocument(input: {
  kind: BrainSearchKind;
  path: string;
  title?: string | null;
  content?: string | null;
  modifiedTs?: number | null;
  aliases?: readonly string[] | null;
}): BrainSearchDocument {
  const name = brainSearchBasename(input.path);
  const title = input.title?.trim() || name;
  const modifiedTs = input.modifiedTs ?? 0;
  const baseSegments = input.path.split('/').filter(Boolean);
  const baseSet = new Set(baseSegments);
  const aliasSegments = [
    ...new Set(
      (input.aliases ?? [])
        .flatMap((alias) => alias.split('/').filter(Boolean))
        .filter((segment) => !baseSet.has(segment)),
    ),
  ];
  return {
    id: `${input.kind}:${input.path}`,
    kind: input.kind,
    path: input.path,
    title,
    name,
    pathSegments: [...baseSegments, ...aliasSegments].join(' '),
    content: input.content ?? '',
    modifiedTs: Number.isFinite(modifiedTs) ? modifiedTs : 0,
  };
}

const DROPPED_SCRIPT_CHAR = /[^\P{L}a-zàèéìòóù]|[^\P{Nd}0-9]|\p{Nl}/iu;

const WORD_SEGMENTER = (() => {
  const Ctor = (globalThis as { Intl: { Segmenter?: typeof Intl.Segmenter } }).Intl.Segmenter;
  return Ctor ? new Ctor('en', { granularity: 'word' }) : null;
})();

const MAX_INDEXED_WORD_LENGTH = 255;

const OVERLONG_ORAMA_WORD = new RegExp(
  `(?<![a-zàèéìòóù0-9_'-])[a-zàèéìòóù0-9_'-]{${MAX_INDEXED_WORD_LENGTH + 1},}`,
  'g',
);

function truncateOverlongWords(input: string): string {
  const lowered = input.toLowerCase();
  return lowered.replace(OVERLONG_ORAMA_WORD, (word) => word.slice(0, MAX_INDEXED_WORD_LENGTH));
}

function createBrainSearchTokenizer() {
  const base = oramaTokenizer.createTokenizer({ language: 'english' });
  const baseTokenize = base.tokenize.bind(base);
  base.tokenize = (input, language, prop, withCache) => {
    const tokens = baseTokenize(
      typeof input === 'string' ? truncateOverlongWords(input) : input,
      language,
      prop,
      withCache,
    );
    if (!WORD_SEGMENTER || typeof input !== 'string') return tokens;
    if (!DROPPED_SCRIPT_CHAR.test(input)) return tokens;
    const seen = new Set(tokens);
    for (const { segment, isWordLike } of WORD_SEGMENTER.segment(input)) {
      if (!isWordLike || !DROPPED_SCRIPT_CHAR.test(segment)) continue;
      const token = segment.toLowerCase().slice(0, MAX_INDEXED_WORD_LENGTH);
      if (!seen.has(token)) {
        seen.add(token);
        tokens.push(token);
      }
    }
    return tokens;
  };
  return base;
}

function createBrainSearchIndex(documents: readonly BrainSearchDocument[]): BrainSearchIndex {
  const db = create({
    schema: BRAIN_SEARCH_SCHEMA,
    components: { tokenizer: createBrainSearchTokenizer() },
  });
  if (documents.length > 0) {
    insertMultiple(db, documents as BrainSearchDocument[]);
  }
  return db;
}

const ASYNC_BUILD_CHUNK_CHARS = 256 * 1024;
const ASYNC_BUILD_CHUNK_DOCUMENTS = 64;

export async function createBrainSearchCorpusAsync(
  documents: readonly BrainSearchDocument[],
): Promise<BrainSearchCorpus> {
  const index = createBrainSearchIndex([]);
  let chunk: BrainSearchDocument[] = [];
  let chunkChars = 0;
  for (const document of documents) {
    chunk.push(document);
    chunkChars += document.content.length;
    if (chunkChars >= ASYNC_BUILD_CHUNK_CHARS || chunk.length >= ASYNC_BUILD_CHUNK_DOCUMENTS) {
      insertMultiple(index, chunk);
      chunk = [];
      chunkChars = 0;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  if (chunk.length > 0) insertMultiple(index, chunk);
  const corpus = { documents };
  brainSearchIndexes.set(corpus, index);
  return corpus;
}

export function createBrainSearchCorpus(
  documents: readonly BrainSearchDocument[],
): BrainSearchCorpus {
  const corpus = {
    documents,
  };
  brainSearchIndexes.set(corpus, createBrainSearchIndex(documents));
  return corpus;
}

function getBrainSearchIndex(corpus: BrainSearchCorpus): BrainSearchIndex {
  const existing = brainSearchIndexes.get(corpus);
  if (existing) return existing;
  const index = createBrainSearchIndex(corpus.documents);
  brainSearchIndexes.set(corpus, index);
  return index;
}

const consumedUpdateBases = new WeakSet<BrainSearchCorpus>();

export type BrainSearchRebuildReason =
  | 'no-index'
  | 'stale-base'
  | 'duplicate-id'
  | 'bulk-change'
  | 'mutation-failed';

export interface BrainSearchCorpusUpdate {
  corpus: BrainSearchCorpus;
  inserted: number;
  updated: number;
  removed: number;
  rebuilt: boolean;
  rebuildReason?: BrainSearchRebuildReason;
}

function sameSearchDocument(a: BrainSearchDocument, b: BrainSearchDocument): boolean {
  return (
    a === b ||
    (a.kind === b.kind &&
      a.path === b.path &&
      a.title === b.title &&
      a.name === b.name &&
      a.pathSegments === b.pathSegments &&
      a.modifiedTs === b.modifiedTs &&
      a.content === b.content)
  );
}

export function updateBrainSearchCorpus(
  previous: BrainSearchCorpus,
  documents: readonly BrainSearchDocument[],
): BrainSearchCorpusUpdate {
  const rebuild = (rebuildReason: BrainSearchRebuildReason): BrainSearchCorpusUpdate => ({
    corpus: createBrainSearchCorpus(documents),
    inserted: 0,
    updated: 0,
    removed: 0,
    rebuilt: true,
    rebuildReason,
  });

  const index = brainSearchIndexes.get(previous);
  if (!index) return rebuild('no-index');
  if (consumedUpdateBases.has(previous)) return rebuild('stale-base');

  const nextById = new Map(documents.map((document) => [document.id, document] as const));
  if (nextById.size !== documents.length) return rebuild('duplicate-id');

  const removedIds: string[] = [];
  const insertedDocuments: BrainSearchDocument[] = [];
  let updated = 0;
  for (const previousDocument of previous.documents) {
    const nextDocument = nextById.get(previousDocument.id);
    if (!nextDocument) {
      removedIds.push(previousDocument.id);
    } else if (!sameSearchDocument(previousDocument, nextDocument)) {
      removedIds.push(previousDocument.id);
      insertedDocuments.push(nextDocument);
      updated += 1;
    }
  }
  const previousIds = new Set(previous.documents.map((document) => document.id));
  for (const document of documents) {
    if (!previousIds.has(document.id)) insertedDocuments.push(document);
  }

  if (removedIds.length + insertedDocuments.length > documents.length) {
    return rebuild('bulk-change');
  }

  consumedUpdateBases.add(previous);
  try {
    if (removedIds.length > 0) removeMultiple(index, removedIds);
    if (insertedDocuments.length > 0) {
      insertMultiple(index, insertedDocuments as BrainSearchDocument[]);
    }
    if (count(index) !== documents.length) {
      throw new Error(
        `Search index count ${count(index)} diverged from document count ${documents.length} after incremental update`,
      );
    }
  } catch {
    return rebuild('mutation-failed');
  }

  const corpus: BrainSearchCorpus = { documents };
  brainSearchIndexes.set(corpus, index);
  return {
    corpus,
    inserted: insertedDocuments.length - updated,
    updated,
    removed: removedIds.length - updated,
    rebuilt: false,
  };
}

export function defaultBrainSearchScopes(intent: BrainSearchIntent): readonly BrainSearchScope[] {
  if (intent === 'autocomplete') return ['page'];
  if (intent === 'full_text') return ['page', 'content', 'file'];
  return ['page', 'folder', 'file'];
}

function scopeAllows(document: BrainSearchDocument, scopes: ReadonlySet<BrainSearchScope>) {
  if (scopes.has(document.kind)) return true;
  return document.kind === 'page' && scopes.has('content');
}

function lexicalBracket(document: BrainSearchDocument, query: string): number {
  const normalizedQuery = normalize(query);
  if (!normalizedQuery) return 0;
  const q = queryForKind(normalizedQuery, document.kind);

  const title = normalize(document.title);
  const name = normalize(document.name);
  const path = normalize(document.path);
  const pathSegments = path.split('/');

  if (title === q || name === q) return 700;
  if (path === q) return 650;
  if (title.startsWith(q) || name.startsWith(q)) return 600;
  if (pathSegments.some((segment) => segment.startsWith(q))) return 550;
  if (title.includes(q) || name.includes(q)) return 500;
  if (path.includes(q)) return 450;
  return -1;
}

const HIDDEN_DOC_LEXICAL_PENALTY = 0.5;

function lexicalScore(document: BrainSearchDocument, query: string): number {
  const bracket = lexicalBracket(document, query);
  if (bracket <= 0) return bracket;
  return isHiddenDocName(document.path) ? bracket * HIDDEN_DOC_LEXICAL_PENALTY : bracket;
}

const FILE_KIND_SCORE_DEMOTION = 60;

function canonicalKindAdjustment(kind: BrainSearchKind): number {
  return kind === 'file' ? -FILE_KIND_SCORE_DEMOTION : 0;
}

const TIER_DOMINANT_GAP = 1000;

const NAV_RECENCY_CAP = 50;

const NAV_BODY_WEIGHT = 1;
const NAV_RECENCY_WEIGHT = 1;

const NAV_KIND_NUDGE = 0.001;

function navigationScore(
  lexical: number,
  fullText: number,
  recency: number,
  kind: BrainSearchKind,
  maxFullText: number,
): number {
  const bodyNorm = maxFullText > 0 ? fullText / maxFullText : 0;
  const recencyNorm = NAV_RECENCY_CAP > 0 ? recency / NAV_RECENCY_CAP : 0;
  const kindNudge = kind === 'file' ? -NAV_KIND_NUDGE : 0;
  const secondary = NAV_BODY_WEIGHT * bodyNorm + NAV_RECENCY_WEIGHT * recencyNorm + kindNudge;
  return lexical * TIER_DOMINANT_GAP + secondary;
}

function fullTextScore(
  lexical: number,
  fullText: number,
  recency: number,
  kind: BrainSearchKind,
): number {
  return lexical + fullText * 20 + recency + canonicalKindAdjustment(kind);
}

function combinedScore(
  ranking: BrainSearchRanking,
  lexical: number,
  fullText: number,
  recency: number,
  kind: BrainSearchKind,
  maxFullText: number,
): number {
  return ranking === 'relevance'
    ? fullTextScore(lexical, fullText, recency, kind)
    : navigationScore(lexical, fullText, recency, kind, maxFullText);
}

function resolveRanking(
  intent: BrainSearchIntent,
  ranking: BrainSearchRanking | undefined,
): BrainSearchRanking {
  if (ranking) return ranking;
  return intent === 'full_text' ? 'relevance' : 'navigation';
}

function maxFullTextScore(
  candidates: Iterable<BrainSearchDocument>,
  fullTextScores: ReadonlyMap<string, number>,
): number {
  let max = 0;
  for (const document of candidates) {
    const value = fullTextScores.get(document.id) ?? 0;
    if (value > max) max = value;
  }
  return max;
}

function recencyScores(documents: readonly BrainSearchDocument[]): Map<string, number> {
  const modifiedValues = documents
    .map((document) => document.modifiedTs)
    .filter((value) => Number.isFinite(value) && value > 0);
  if (modifiedValues.length === 0) return new Map();

  let min = Infinity;
  let max = -Infinity;
  for (const v of modifiedValues) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const range = Math.max(1, max - min);
  return new Map(
    documents.map((document) => [
      document.id,
      document.modifiedTs > 0 ? ((document.modifiedTs - min) / range) * 50 : 0,
    ]),
  );
}

function searchProperties(intent: BrainSearchIntent): BrainSearchDocumentField[] {
  if (intent === 'full_text') return ['title', 'name', 'path', 'pathSegments', 'content'];
  return ['title', 'name', 'path', 'pathSegments'];
}

function searchBoost(intent: BrainSearchIntent): Partial<Record<BrainSearchDocumentField, number>> {
  if (intent === 'full_text') {
    return { title: 8, name: 7, path: 5, pathSegments: 4, content: 1 };
  }
  if (intent === 'autocomplete') {
    return { title: 10, name: 9, path: 5, pathSegments: 4 };
  }
  return { title: 8, name: 7, path: 5, pathSegments: 4 };
}

const DENSE_SCRIPT_CHAR =
  /[฀-๿ក-៿　-〿぀-ゟ゠-ヿ㐀-䶿一-鿿\uf900-﫿＀-￯\u1100-\u11ff\u3130-\u318f\ua960-\ua97f\uac00-\ud7ff]/;

function toleranceFor(intent: BrainSearchIntent, query: string): number {
  const normalizedQuery = normalize(query);
  if (normalizedQuery.length < 4) return 0;
  if (DENSE_SCRIPT_CHAR.test(normalizedQuery)) return 0;
  return intent === 'full_text' ? 1 : 0;
}

type TopicMatch = 'complete-body' | 'partial-title';

function topicMatch(
  document: BrainSearchDocument,
  query: string,
  terms: readonly string[],
  index: BrainSearchIndex,
  tolerance: number,
): TopicMatch | undefined {
  if (document.kind !== 'page') return undefined;
  const { frontmatter, body } = stripFrontmatter(document.content);
  const prose =
    frontmatter.replace(/^title:[^\r\n]*/m, '') +
    body.replace(/^# (.+)$/m, (heading, title: string) =>
      title.trim() === document.title ? '' : heading,
    );
  const words = new Set(index.tokenizer.tokenize(prose));
  if (terms.every((term) => words.has(term))) return 'complete-body';
  if (lexicalBracket(document, query) > 0) return undefined;

  const matches = (term: string, word: string) =>
    word.startsWith(term) ||
    (tolerance > 0 &&
      Math.abs(word.length - term.length) <= tolerance &&
      boundedLevenshtein(term, word, tolerance).isBounded);
  const title = index.tokenizer.tokenize(document.title);
  const titleTerms = terms.filter((term) => title.some((word) => matches(term, word)));
  if (titleTerms.length !== 1) return undefined;
  const paths = index.tokenizer.tokenize(
    `${document.pathSegments} ${document.path} ${document.name}`,
  );
  if (terms.some((term) => term !== titleTerms[0] && paths.some((word) => matches(term, word))))
    return undefined;
  for (const word of words) {
    if (terms.some((term) => matches(term, word))) return undefined;
  }
  return 'partial-title';
}

function preferCompleteBodies<T extends { document: BrainSearchDocument }>(
  rows: T[],
  matches: ReadonlyMap<string, TopicMatch>,
): T[] {
  if (matches.size === 0) return rows;
  let end = rows.length;
  while (end > 0 && matches.get(rows[end - 1].document.id) !== 'complete-body') end--;
  const prefix = rows.slice(0, end);
  const isTitle = (row: T) => matches.get(row.document.id) === 'partial-title';
  if (!prefix.some(isTitle)) return rows;
  return [...prefix.filter((row) => !isTitle(row)), ...prefix.filter(isTitle), ...rows.slice(end)];
}

type SearchCategory = 'lexical' | 'body' | 'pathOnly';

function categorize(result: BrainSearchResult): SearchCategory {
  const { lexical, fullText } = result.signals;
  if (lexical >= LEXICAL_BRACKET_FLOOR) return 'lexical';
  if (lexical === PATH_SUBSTRING_BRACKET && fullText <= 0) return 'pathOnly';
  return 'body';
}

function applyCategoryCaps(ranked: readonly BrainSearchResult[]): BrainSearchResult[] {
  const lexical: BrainSearchResult[] = [];
  const body: BrainSearchResult[] = [];
  const pathOnly: BrainSearchResult[] = [];
  for (const result of ranked) {
    const category = categorize(result);
    if (category === 'lexical') {
      if (lexical.length < DEFAULT_LEXICAL_RESULT_CAP) lexical.push(result);
    } else if (category === 'body') {
      if (body.length < DEFAULT_BODY_RESULT_CAP) body.push(result);
    } else if (pathOnly.length < DEFAULT_PATH_ONLY_RESULT_CAP) {
      pathOnly.push(result);
    }
  }
  return [...lexical, ...body, ...pathOnly];
}

function finalizeResults(
  ranked: readonly BrainSearchResult[],
  ranking: BrainSearchRanking,
  limit: number,
): BrainSearchResult[] {
  if (ranking === 'relevance') return ranked.slice(0, limit);
  const categorized = applyCategoryCaps(ranked);
  const selected: BrainSearchResult[] = [];
  let folders = 0;
  let files = 0;
  for (const result of categorized) {
    if (result.document.kind === 'folder') {
      if (folders >= DEFAULT_FOLDER_RESULT_CAP) continue;
      folders += 1;
    } else if (result.document.kind === 'file') {
      if (files >= DEFAULT_FILE_RESULT_CAP) continue;
      files += 1;
    }
    selected.push(result);
    if (selected.length >= limit) break;
  }
  return selected;
}

export function searchBrainDocuments(
  documents: readonly BrainSearchDocument[],
  query: string,
  options: BrainSearchOptions = {},
): BrainSearchResult[] {
  return searchBrainCorpus(createBrainSearchCorpus(documents), query, options);
}

export function searchBrainCorpus(
  corpus: BrainSearchCorpus,
  query: string,
  options: BrainSearchOptions = {},
): BrainSearchResult[] {
  const intent = options.intent ?? 'omnibar';
  const ranking = resolveRanking(intent, options.ranking);
  const limit = clampBrainSearchLimit(options.limit);
  const scopes = new Set(options.scopes ?? defaultBrainSearchScopes(intent));
  const scopedDocuments = corpus.documents.filter((document) => scopeAllows(document, scopes));
  const normalizedQuery = normalize(query);

  if (!normalizedQuery) {
    return scopedDocuments
      .slice()
      .sort((a, b) => a.path.localeCompare(b.path))
      .slice(0, limit)
      .map((document) => ({
        document,
        score: 0,
        signals: { lexical: 0, fullText: 0, recency: 0 },
      }));
  }

  const index = getBrainSearchIndex(corpus);
  const request = {
    term: normalizedQuery,
    properties: searchProperties(intent),
    boost: searchBoost(intent),
    tolerance: toleranceFor(intent, normalizedQuery),
    limit: Math.max(limit * 4, 40),
  };
  type SearchHits = {
    count: number;
    hits: Array<{ score: number; document: BrainSearchDocument }>;
  };
  const fullTextResults = search(index, request) as SearchHits;
  const fullTextScores = new Map(
    fullTextResults.hits
      .filter((hit) => scopeAllows(hit.document, scopes))
      .map((hit) => [hit.document.id, hit.score] as const),
  );
  const recency = recencyScores(scopedDocuments);
  const candidates = new Map<string, BrainSearchDocument>();

  for (const document of scopedDocuments) {
    if (lexicalScore(document, normalizedQuery) >= 0) {
      candidates.set(document.id, document);
    }
  }
  for (const hit of fullTextResults.hits) {
    if (!scopeAllows(hit.document, scopes)) continue;
    candidates.set(hit.document.id, hit.document);
  }

  const matches = new Map<string, TopicMatch>();
  if (
    intent === 'full_text' &&
    ranking === 'relevance' &&
    (scopes.has('page') || scopes.has('content'))
  ) {
    const terms = index.tokenizer.tokenize(normalizedQuery);
    if (terms.length > 1) {
      const classify = (doc: BrainSearchDocument) =>
        topicMatch(doc, normalizedQuery, terms, index, request.tolerance);
      let hasPartialTitle = false;
      for (const doc of candidates.values()) {
        const match = classify(doc);
        if (match) matches.set(doc.id, match);
        if (match === 'partial-title') hasPartialTitle = true;
      }
      if (hasPartialTitle && fullTextResults.count > fullTextResults.hits.length) {
        const complete = search(index, {
          ...request,
          where: { and: [{ kind: { eq: 'page' } }, ...terms.map((content) => ({ content }))] },
        }) as SearchHits;
        for (const { document, score } of complete.hits) {
          if (candidates.has(document.id) || classify(document) !== 'complete-body') continue;
          matches.set(document.id, 'complete-body');
          candidates.set(document.id, document);
          fullTextScores.set(document.id, score);
        }
      }
    }
  }

  const maxFullText = maxFullTextScore(candidates.values(), fullTextScores);
  const ranked = [...candidates.values()]
    .map((document) => {
      const lexical = Math.max(0, lexicalScore(document, normalizedQuery));
      const fullText = fullTextScores.get(document.id) ?? 0;
      const recencyScore = recency.get(document.id) ?? 0;
      return {
        document,
        score: combinedScore(ranking, lexical, fullText, recencyScore, document.kind, maxFullText),
        signals: { lexical, fullText, recency: recencyScore },
      };
    })
    .sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      return a.document.path.localeCompare(b.document.path);
    });
  return finalizeResults(preferCompleteBodies(ranked, matches), ranking, limit);
}
