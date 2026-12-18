import { MANAGED_ARTIFACT_PREFIX_SKILL, type OrphanMode } from '@inkeep/openknowledge-core';
import {
  LINK_GRAPH_MAX_NODES,
  LINK_UNINDEXED_DOCUMENTS_MAX,
} from '@inkeep/openknowledge-core/schemas/api';
import { LinkIndexUnavailableError } from './link-graph-errors.ts';
import {
  type BacklinkEntry,
  type DeadLinkEntry,
  externalNodeId,
  type ForwardLinkEntry,
  type GraphNode,
  type HubEntry,
  type HubPosition,
  parseSkillBundleDocAnyScope,
  skillBundleNeighbors,
} from './link-graph-index.ts';
import {
  createLinkGraphReads,
  type LinkGraph,
  type LinkGraphIndexPort,
  type LinkGraphReads,
} from './link-graph-reads.ts';
import type { NamePage } from './link-list-keyset.ts';
import { assessLocalTargets, type LocalTargetInventory } from './local-target-assessment.ts';
import { extractPageTitle, type FrontmatterMetadata } from './page-identity.ts';
import { getLogger } from './runtime-logger.ts';
import { isSafePath } from './safe-doc-name.ts';
import type { TagDocMatch, TagSummaryEntry } from './tag-catalog.ts';

export interface PageFact {
  readonly name: string;
  readonly title: string | null;
  readonly meta: string | null;
  readonly docId: string;
  readonly path: string;
}

export interface FolderFact {
  readonly target: string;
  readonly path: string;
}

export interface TargetFacts {
  readonly targetPages?: readonly PageFact[];
  readonly folders?: readonly FolderFact[];
}

export interface FactedAnswer<T> extends TargetFacts {
  readonly pages: readonly PageFact[];
  readonly answer: T;
}

export interface LinkedAnswer<T> extends FactedAnswer<T> {
  readonly folders: readonly FolderFact[];
}

export interface StoredGraphEdge {
  readonly source: string;
  readonly target: string;
  readonly anchor: string | null;
}

export interface StoredGraphExternal {
  readonly source: string;
  readonly url: string;
  readonly label: string | null;
}

export interface StoredExternalEdge {
  readonly source: string;
  readonly url: string;
}

export interface NeighborChunk extends TargetFacts {
  readonly pages: readonly PageFact[];
  readonly folders: readonly FolderFact[];
  readonly edges: readonly StoredGraphEdge[];
  readonly externals: readonly StoredExternalEdge[];
  readonly inbound: readonly StoredGraphEdge[];
  readonly bundles: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface StoredDeadLink {
  readonly target: string;
  readonly source: string;
  readonly anchor: string | null;
}

interface StoredChunk {
  readonly pages: readonly PageFact[];
  readonly cursor: number;
  readonly done: boolean;
}

export interface GraphChunk extends StoredChunk, TargetFacts {
  readonly targetPages: readonly PageFact[];
  readonly folders: readonly FolderFact[];
  readonly edges: readonly StoredGraphEdge[];
  readonly externals: readonly StoredGraphExternal[];
}

export interface DeadLinkChunk extends StoredChunk {
  readonly deadLinks: readonly StoredDeadLink[];
}

export interface OrphanCountChunk {
  readonly count: number;
  readonly cursor: number;
  readonly done: boolean;
}

export interface UnindexedDocument {
  readonly docId: string;
  readonly path: string;
}

export interface UnindexedDocuments {
  readonly pages: readonly UnindexedDocument[];
  readonly total: number;
}

export interface LinkTablesReader {
  hasBacklinks?(documentPath: string): boolean;
  backlinkPaths?(documentPath: string): string[];
  backlinks(documentPath: string): FactedAnswer<BacklinkEntry[]>;
  backlinksPage(documentPath: string, page: NamePage): FactedAnswer<BacklinkEntry[]>;
  backlinkCounts(documentPaths: readonly string[]): Record<string, number>;
  backlinkCount?(documentPath: string): number;
  unindexedDocuments(limit: number): UnindexedDocuments;
  forwardLinks(
    documentPath: string,
    options?: { readonly references?: boolean },
  ): LinkedAnswer<ForwardLinkEntry[]>;
  docNeighbors(documentPaths: readonly string[]): NeighborChunk;
  urlSources(urls: readonly string[]): readonly StoredGraphExternal[];
  graphChunk(afterDocId: number, limit?: number): GraphChunk;
  deadLinkChunk(
    afterDocId: number,
    sourceNames: readonly string[] | undefined,
    limit?: number,
  ): DeadLinkChunk;
  hubs(limit: number, after?: HubPosition): LinkedAnswer<HubEntry[]>;
  hubCount?(): number;
  orphans(mode: OrphanMode): FactedAnswer<string[]>;
  orphanCountChunk?(mode: OrphanMode, afterDocId: number, limit?: number): OrphanCountChunk;
  orphansPage(mode: OrphanMode, page: NamePage): FactedAnswer<string[]>;
  tags(): TagSummaryEntry[];
  tagCount?(): number;
  tagsPage(page: NamePage): TagSummaryEntry[];
  taggedDocuments(tag: string): FactedAnswer<TagDocMatch[]>;
  taggedDocumentCount?(tag: string): number;
  taggedDocumentsPage(tag: string, page: NamePage): FactedAnswer<TagDocMatch[]>;
}

export type SynchronousRead<T> = T extends PromiseLike<unknown> ? never : T;

export interface StoredLinkReads {
  readonly read: <T>(read: (reader: LinkTablesReader) => SynchronousRead<T>) => Promise<T>;
  readonly pause: () => Promise<void>;
}

export interface StoredLinkSource extends StoredLinkReads {
  readonly onChange: (listener: () => void) => () => void;
  readonly readForWriteAdvice?: StoredLinkReads['read'];
}

export interface StoredLocalTargets {
  readonly mirroredMarkdown: (documentPath: string) => Promise<string | undefined>;
  readonly inventory: () => LocalTargetInventory;
  readonly idOf: (path: string) => string | undefined;
}

interface RequestScope {
  readonly facts: Map<string, PageFact>;
  readonly folders: Map<string, string>;
}

const NO_SKILL_REFS: ReadonlyMap<string, ReadonlySet<string>> = new Map();

const NEIGHBORHOOD_CHUNK_NAMES = 500;

const collator = new Intl.Collator();

const log = getLogger('stored-link-graph');

const EMPTY_METADATA: FrontmatterMetadata = {
  cluster: undefined,
  category: undefined,
  tags: undefined,
};

function admitPages(scope: RequestScope, pages: readonly PageFact[]): void {
  for (const page of pages) if (!scope.facts.has(page.name)) scope.facts.set(page.name, page);
}

function admit(scope: RequestScope, pages: readonly PageFact[], targets: TargetFacts = {}): void {
  admitPages(scope, pages);
  admitPages(scope, targets.targetPages ?? []);
  for (const folder of targets.folders ?? [])
    if (!scope.folders.has(folder.target)) scope.folders.set(folder.target, folder.path);
}

function storedMetadata(meta: string | null): FrontmatterMetadata {
  if (meta === null) return EMPTY_METADATA;
  const parsed = JSON.parse(meta) as Partial<FrontmatterMetadata>;
  return { cluster: parsed.cluster, category: parsed.category, tags: parsed.tags };
}

function* chunked(names: readonly string[]): Generator<readonly string[]> {
  for (let start = 0; start < names.length; start += NEIGHBORHOOD_CHUNK_NAMES)
    yield names.slice(start, start + NEIGHBORHOOD_CHUNK_NAMES);
}

function representativeAnchors(edges: Iterable<StoredGraphEdge>): Map<string, string | null> {
  const anchors = new Map<string, string | null>();
  const anchoredSources = new Map<string, string>();
  for (const edge of edges) {
    if (!anchors.has(edge.target)) anchors.set(edge.target, null);
    if (!edge.anchor) continue;
    const source = anchoredSources.get(edge.target);
    if (source !== undefined && collator.compare(source, edge.source) <= 0) continue;
    anchoredSources.set(edge.target, edge.source);
    anchors.set(edge.target, edge.anchor);
  }
  return anchors;
}

function* forwardEdges(
  forward: ReadonlyMap<string, ReadonlyMap<string, string | null>>,
): Generator<StoredGraphEdge> {
  for (const [source, targets] of forward)
    for (const [target, anchor] of targets) yield { source, target, anchor };
}

function skillBundles(names: Iterable<string>): Map<string, Map<string, true>> {
  const bundles = new Map<string, Map<string, true>>();
  for (const name of names) {
    if (name[0] !== '.' && !name.startsWith(MANAGED_ARTIFACT_PREFIX_SKILL)) continue;
    const skillPath = parseSkillBundleDocAnyScope(name)?.skillPath;
    if (skillPath === undefined) continue;
    const bundle = bundles.get(skillPath) ?? new Map<string, true>();
    bundle.set(name, true);
    bundles.set(skillPath, bundle);
  }
  return bundles;
}

async function wholeGraph(source: StoredLinkReads, scope: RequestScope): Promise<LinkGraph> {
  const pageNames = new Set<string>();
  const forward = new Map<string, Map<string, string | null>>();
  const externals = new Map<string, { label: string | null; sources: Set<string> }>();
  for (let cursor = 0; ; ) {
    const after = cursor;
    const chunk = await source.read((reader) => reader.graphChunk(after));
    admit(scope, chunk.pages, chunk);
    for (const page of chunk.pages) pageNames.add(page.name);
    for (const edge of chunk.edges) {
      const targets = forward.get(edge.source) ?? new Map<string, string | null>();
      targets.set(edge.target, edge.anchor);
      forward.set(edge.source, targets);
    }
    for (const external of chunk.externals) {
      const entry = externals.get(external.url) ?? { label: null, sources: new Set<string>() };
      entry.label = external.label;
      entry.sources.add(external.source);
      externals.set(external.url, entry);
    }
    if (chunk.done) break;
    cursor = chunk.cursor;
    await source.pause();
  }
  await source.pause();
  const anchors = representativeAnchors(forwardEdges(forward));
  await source.pause();
  const nodes = new Map<string, GraphNode>();
  const addDoc = (name: string): void => {
    if (nodes.has(name)) return;
    nodes.set(name, {
      kind: 'doc',
      id: name,
      documentPath: name,
      anchor: anchors.get(name) ?? null,
    });
  };
  const links: { source: string; target: string }[] = [];
  for (const name of pageNames) addDoc(name);
  for (const [from, targets] of forward) {
    addDoc(from);
    for (const to of targets.keys()) {
      addDoc(to);
      links.push({ source: from, target: to });
    }
  }
  for (const [url, { label, sources }] of externals) {
    const id = externalNodeId(url);
    nodes.set(id, { kind: 'external', id, url, label });
    for (const from of sources) links.push({ source: from, target: id });
  }
  await source.pause();
  for (const [name, bundle] of skillBundles(pageNames)) {
    if (parseSkillBundleDocAnyScope(name)?.kind !== 'skill') continue;
    for (const partner of skillBundleNeighbors(name, bundle, NO_SKILL_REFS)) {
      if (forward.get(name)?.has(partner) || forward.get(partner)?.has(name)) continue;
      addDoc(partner);
      links.push({ source: name, target: partner });
    }
  }
  return {
    nodes: [...nodes.values()].sort((a, b) => collator.compare(a.id, b.id)),
    links,
  };
}

async function neighborhood(
  source: StoredLinkReads,
  scope: RequestScope,
  center: string,
  maxDegrees: number,
): Promise<LinkGraph> {
  type NeighborGroup = { kind: 'doc' | 'external'; values: string[] };
  const visited = new Set([center]);
  const visitedUrls = new Map<string, string>();
  const read = new Set<string>();
  const forward = new Map<string, Set<string>>();
  const externals: StoredExternalEdge[] = [];
  const inbound: StoredGraphEdge[] = [];
  const bundles = new Map<string, ReadonlySet<string>>();
  const labels = new Map<string, string | null>();
  const overCap = () => visited.size > LINK_GRAPH_MAX_NODES;
  const readDocs = async (docs: readonly string[]): Promise<NeighborGroup[]> => {
    const chunk = await source.read((reader) => reader.docNeighbors(docs));
    admit(scope, chunk.pages, chunk);
    for (const name of docs) read.add(name);
    const outboundNames: string[] = [];
    const urls: string[] = [];
    const sources: string[] = [];
    const bundlePartners: string[] = [];
    for (const edge of chunk.edges) {
      const targets = forward.get(edge.source) ?? new Set<string>();
      targets.add(edge.target);
      forward.set(edge.source, targets);
      outboundNames.push(edge.target);
    }
    for (const external of chunk.externals) {
      externals.push(external);
      urls.push(external.url);
    }
    for (const edge of chunk.inbound) {
      inbound.push(edge);
      sources.push(edge.source);
    }
    for (const [name, partners] of chunk.bundles) {
      bundles.set(name, partners);
      bundlePartners.push(...partners);
    }
    return [
      { kind: 'doc', values: outboundNames },
      { kind: 'external', values: urls },
      { kind: 'doc', values: sources },
      { kind: 'doc', values: bundlePartners },
    ];
  };
  const readUrls = async (urls: readonly string[]): Promise<NeighborGroup[]> => {
    const rows = await source.read((reader) => reader.urlSources(urls));
    for (const url of urls) read.add(externalNodeId(url));
    for (const row of rows) if (!labels.has(row.url)) labels.set(row.url, row.label);
    return [{ kind: 'doc', values: rows.map((row) => row.source) }];
  };
  const readUnread = async (
    ids: Iterable<string>,
    stop: () => boolean,
    found: (groups: NeighborGroup[]) => void = () => {},
  ): Promise<void> => {
    const docs: string[] = [];
    const urls: string[] = [];
    for (const id of ids) {
      if (read.has(id)) continue;
      const url = visitedUrls.get(id);
      if (url === undefined) docs.push(id);
      else urls.push(url);
    }
    const chunkReads = [
      ...[...chunked(docs)].map((chunk) => () => readDocs(chunk)),
      ...[...chunked(urls)].map((chunk) => () => readUrls(chunk)),
    ];
    for (const readChunk of chunkReads) {
      if (stop()) return;
      found(await readChunk());
      await source.pause();
    }
  };
  let frontier = [center];
  for (let degree = 0; degree < maxDegrees && frontier.length > 0 && !overCap(); degree++) {
    const next: string[] = [];
    await readUnread(frontier, overCap, (groups) => {
      for (const { kind, values } of groups) {
        for (const value of values.sort()) {
          const id = kind === 'external' ? externalNodeId(value) : value;
          if (visited.has(id)) continue;
          visited.add(id);
          if (kind === 'external') visitedUrls.set(id, value);
          next.push(id);
          if (overCap()) return;
        }
      }
    });
    frontier = next;
  }
  await readUnread(visited, () => false);
  const anchors = representativeAnchors(inbound);
  const links: { source: string; target: string }[] = [];
  for (const [from, targets] of forward)
    for (const target of targets) if (visited.has(target)) links.push({ source: from, target });
  for (const external of externals) {
    const id = externalNodeId(external.url);
    if (visited.has(id)) links.push({ source: external.source, target: id });
  }
  for (const [name, partners] of bundles) {
    if (parseSkillBundleDocAnyScope(name)?.kind !== 'skill') continue;
    for (const partner of partners) {
      if (!visited.has(partner)) continue;
      if (forward.get(name)?.has(partner) || forward.get(partner)?.has(name)) continue;
      links.push({ source: name, target: partner });
    }
  }
  const retainedIds = [...visited];
  const overflowIds = retainedIds.splice(LINK_GRAPH_MAX_NODES);
  const nodes = retainedIds
    .sort()
    .concat(overflowIds)
    .map((id): GraphNode => {
      const url = visitedUrls.get(id);
      if (url === undefined)
        return { kind: 'doc', id, documentPath: id, anchor: anchors.get(id) ?? null };
      return { kind: 'external', id, url, label: labels.get(url) ?? null };
    });
  return { nodes, links };
}

async function storedDeadLinks(
  source: StoredLinkReads,
  scope: RequestScope,
  sourceNames: readonly string[] | undefined,
): Promise<DeadLinkEntry[]> {
  const byTarget = new Map<string, Map<string, BacklinkEntry>>();
  for (let cursor = 0; ; ) {
    const after = cursor;
    const chunk = await source.read((reader) => reader.deadLinkChunk(after, sourceNames));
    admit(scope, chunk.pages);
    for (const row of chunk.deadLinks) {
      const sources = byTarget.get(row.target) ?? new Map<string, BacklinkEntry>();
      if (!sources.has(row.source))
        sources.set(row.source, { source: row.source, anchor: row.anchor, snippet: null });
      byTarget.set(row.target, sources);
    }
    if (chunk.done) break;
    cursor = chunk.cursor;
    await source.pause();
  }
  return [...byTarget]
    .map(([target, sources]) => ({
      target,
      sources: [...sources.values()].sort((a, b) => collator.compare(a.source, b.source)),
    }))
    .sort((a, b) =>
      b.sources.length === a.sources.length
        ? collator.compare(a.target, b.target)
        : b.sources.length - a.sources.length,
    );
}

async function storedOrphanCount(
  source: StoredLinkReads,
  mode: OrphanMode,
): Promise<number | undefined> {
  let total = 0;
  for (let cursor = 0; ; ) {
    const after = cursor;
    const chunk = await source.read((reader) => reader.orphanCountChunk?.(mode, after));
    if (chunk === undefined) return undefined;
    total += chunk.count;
    if (chunk.done) return total;
    cursor = chunk.cursor;
    await source.pause();
  }
}

async function mirroredMarkdownOrRefuse(
  storedTargets: StoredLocalTargets,
  documentPath: string,
): Promise<string | undefined> {
  try {
    return await storedTargets.mirroredMarkdown(documentPath);
  } catch (error) {
    log.warn(
      { err: error, documentPath },
      'Local targets could not read a mirrored page; refusing this read',
    );
    throw new LinkIndexUnavailableError('Link index could not read a document.', true, {
      cause: error,
    });
  }
}

function assessedLocalTargets(
  storedTargets: StoredLocalTargets,
): NonNullable<LinkGraphIndexPort['getLocalTargetAssessmentsForSources']> {
  return async (sourceNames = []) => {
    const assessed = [];
    for (const source of sourceNames) {
      const markdown = await mirroredMarkdownOrRefuse(storedTargets, source);
      if (markdown === undefined) continue;
      const assessments = assessLocalTargets(markdown, source, storedTargets.inventory());
      if (assessments.length > 0) assessed.push({ source, assessments });
    }
    return assessed;
  };
}

function storedPort(
  source: StoredLinkReads,
  scope: RequestScope,
  storedTargets: StoredLocalTargets | undefined,
): LinkGraphIndexPort {
  const faceted = async <T>(read: (reader: LinkTablesReader) => FactedAnswer<T>): Promise<T> => {
    const { pages, answer, ...targets } = await source.read(read);
    admit(scope, pages, targets);
    return answer;
  };
  return {
    getBacklinks: (documentPath) => faceted((reader) => reader.backlinks(documentPath)),
    hasBacklinks: (documentPath) => source.read((reader) => reader.hasBacklinks?.(documentPath)),
    getBacklinkPaths: (documentPath) =>
      source.read((reader) => reader.backlinkPaths?.(documentPath)),
    getBacklinksPage: (documentPath, page) =>
      faceted((reader) => reader.backlinksPage(documentPath, page)),
    getBacklinkCounts: (documentPaths) =>
      source.read((reader) => reader.backlinkCounts(documentPaths)),
    getUnindexedDocuments: () =>
      source.read((reader) => reader.unindexedDocuments(LINK_UNINDEXED_DOCUMENTS_MAX)),
    getForwardLinkEntries: (documentPath, options) =>
      faceted((reader) => reader.forwardLinks(documentPath, options)),
    getLinkGraphNeighborhood: (documentPath, degrees) =>
      neighborhood(source, scope, documentPath, degrees),
    getLinkGraph: () => wholeGraph(source, scope),
    getHubs: (limit = 20, after) => faceted((reader) => reader.hubs(limit, after)),
    getOrphans: (_listed, mode) => faceted((reader) => reader.orphans(mode)),
    getOrphansPage: (mode, page) => faceted((reader) => reader.orphansPage(mode, page)),
    getDeadLinks: (_admitted, sourceNames) => storedDeadLinks(source, scope, sourceNames),
    getAllTags: () => source.read((reader) => reader.tags()),
    getTagsPage: (page) => source.read((reader) => reader.tagsPage(page)),
    getDocsForTagWithMatches: (tag) => faceted((reader) => reader.taggedDocuments(tag)),
    getDocsForTagPage: (tag, page) => faceted((reader) => reader.taggedDocumentsPage(tag, page)),
    ...(storedTargets === undefined
      ? {}
      : {
          getLocalTargetAssessmentsForSources: assessedLocalTargets(storedTargets),
          localTargetIdOf: (path: string) => storedTargets.idOf(path),
        }),
  };
}

function scopedReads(
  source: StoredLinkReads,
  storedTargets: StoredLocalTargets | undefined,
): LinkGraphReads {
  const scope: RequestScope = { facts: new Map(), folders: new Map() };
  return createLinkGraphReads({
    linkIndex: storedPort(source, scope, storedTargets),
    listPaths: () => [],
    isSafePath,
    pageOf: (documentPath) => {
      const fact = scope.facts.get(documentPath);
      return fact === undefined
        ? undefined
        : {
            id: fact.docId,
            path: fact.path,
            title: fact.title ?? extractPageTitle('', documentPath),
            metadata: storedMetadata(fact.meta),
          };
    },
    folderOf: (target) => scope.folders.get(target),
    resolveAlias: (documentPath) => documentPath,
  });
}

export function createStoredLinkGraph(
  source: StoredLinkReads,
  storedTargets?: StoredLocalTargets,
): LinkGraphReads {
  type WholeGraphRead = ReturnType<LinkGraphReads['graph']>;
  let running: WholeGraphRead | undefined;
  let next: WholeGraphRead | undefined;
  const startWholeGraph = (): WholeGraphRead => {
    const read = scopedReads(source, storedTargets).graph({});
    const clear = () => {
      if (running === read) running = undefined;
    };
    read.then(clear, clear);
    running = read;
    return read;
  };
  const sharedWholeGraph = (): WholeGraphRead => {
    if (running === undefined) return startWholeGraph();
    const settled = () => {
      next = undefined;
      return startWholeGraph();
    };
    next ??= running.then(settled, settled);
    return next;
  };
  return {
    backlinks: (documentPath, options) =>
      scopedReads(source, storedTargets).backlinks(documentPath, options),
    hasBacklinks: (documentPath) => scopedReads(source, storedTargets).hasBacklinks(documentPath),
    backlinkPaths: (documentPath) => scopedReads(source, storedTargets).backlinkPaths(documentPath),
    backlinksPage: (documentPath, page) =>
      scopedReads(source, storedTargets).backlinksPage(documentPath, page),
    backlinkCounts: (documentPaths) =>
      scopedReads(source, storedTargets).backlinkCounts(documentPaths),
    backlinkCount: (path) => source.read((reader) => reader.backlinkCount?.(path)),
    forwardLinks: (documentPath, options) =>
      scopedReads(source, storedTargets).forwardLinks(documentPath, options),
    graph: (focus) =>
      focus.documentPath === undefined && focus.degrees === undefined
        ? sharedWholeGraph()
        : scopedReads(source, storedTargets).graph(focus),
    deadLinks: (sourceNames) => scopedReads(source, storedTargets).deadLinks(sourceNames),
    orphans: (mode) => scopedReads(source, storedTargets).orphans(mode),
    orphanCount: (mode) => storedOrphanCount(source, mode),
    orphansPage: (mode, page) => scopedReads(source, storedTargets).orphansPage(mode, page),
    hubs: (limit, after) => scopedReads(source, storedTargets).hubs(limit, after),
    hubCount: () => source.read((reader) => reader.hubCount?.()),
    tags: () => scopedReads(source, storedTargets).tags(),
    tagCount: () => source.read((reader) => reader.tagCount?.()),
    tagsPage: (page) => scopedReads(source, storedTargets).tagsPage(page),
    taggedDocuments: (name) => scopedReads(source, storedTargets).taggedDocuments(name),
    taggedDocumentCount: (name) => source.read((reader) => reader.taggedDocumentCount?.(name)),
    taggedDocumentsPage: (name, page) =>
      scopedReads(source, storedTargets).taggedDocumentsPage(name, page),
  };
}
