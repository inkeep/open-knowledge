import {
  addDocumentFolders,
  createTargetNamespace,
  extractSkillRefs,
  isExcalidrawDocFile,
  isOrphanMode,
  MANAGED_ARTIFACT_PREFIX_SKILL,
  type MutableTargetNamespace,
  ORPHAN_MODES,
  type OrphanMode,
  parseBrainSkillBundleDoc,
  parseGlobalSkillBundleDoc,
  resolveName,
  resolveWikiLinkTargetPath,
  skillLivePath,
  type WikiLinkLookupIndex,
  wikiLinkTargetLookup,
} from '@inkeep/openknowledge-core';
import { isLinkIndexExcludedDoc } from './cc1-broadcast.ts';
import {
  classifyPageLinks,
  type DependencyKey,
  type LinkMeta,
  mergeLinkMeta,
  pageCatalogKeys,
  pageDependencyKeys,
  resolveClassifiedLinks,
} from './link-resolution.ts';
import type {
  ExtractedExternalLink,
  ExtractedWikiLink,
  GraphFileOracle,
} from './markdown-link-analysis.ts';
import { getLogger } from './runtime-logger.ts';

const log = getLogger('backlinks');

export interface BacklinkEntry {
  source: string;
  anchor: string | null;
  snippet: string | null;
  sourceForm?: 'wiki' | 'markdown' | 'jsx';
  line?: number;
  column?: number;
}

interface DocumentForwardLinkEntry {
  kind: 'doc';
  target: string;
  references?: { form: 'wiki' | 'markdown'; text: string }[];
  resolved: boolean;
  anchor: string | null;
  snippet: string | null;
}

interface ExternalForwardLinkEntry {
  kind: 'external';
  url: string;
  label: string | null;
  snippet: string | null;
}

export type ForwardLinkEntry = DocumentForwardLinkEntry | ExternalForwardLinkEntry;

export interface HubEntry {
  documentPath: string;
  count: number;
}

export type HubPosition =
  | { readonly count: number; readonly documentPath: string }
  | {
      readonly count: number;
      readonly prefix: string;
      readonly isLast: (documentPath: string) => boolean;
    };

export interface DeadLinkEntry {
  target: string;
  sources: BacklinkEntry[];
}

interface DocGraphNode {
  kind: 'doc';
  id: string;
  documentPath: string;
  anchor: string | null;
}

interface ExternalGraphNode {
  kind: 'external';
  id: string;
  url: string;
  label: string | null;
}

export type GraphNode = DocGraphNode | ExternalGraphNode;

export { isOrphanMode, mergeLinkMeta, ORPHAN_MODES, type OrphanMode };

interface BranchGraphState {
  backward: Map<string, Map<string, LinkMeta>>;
  forward: Map<string, Set<string>>;
  externalForward: Map<string, Map<string, { label: string | null; snippet: string | null }>>;
  externalBackward: Map<string, Map<string, { label: string | null; snippet: string | null }>>;
  skillRefs: Map<string, Set<string>>;
  sourceLinks: Map<string, readonly ExtractedWikiLink[]>;
  inventoryEpoch: number;
}

export const SNAPSHOT_VERSION = 6;
const EMPTY_BUNDLE_NEIGHBORS: ReadonlySet<string> = new Set();

export interface SerializedBranchGraphState {
  version?: number;
  backward: Record<
    string,
    Array<BacklinkEntry & { rawWikiTarget?: boolean; textDocumentTarget?: boolean }>
  >;
  forward: Record<string, string[]>;
  externalForward: Record<
    string,
    Array<{ url: string; label: string | null; snippet: string | null }>
  >;
  skillRefs?: Record<string, string[]>;
  sourceLinks?: Record<string, ExtractedWikiLink[]>;
  mtimes?: Record<string, number>;
}

export interface LinkGraphIndexOptions {
  getFileOracle?: () => GraphFileOracle | undefined;
  documentNames?: Iterable<string>;
  followLinks?: (path: string) => string | undefined;
}

export function createEmptyState(): BranchGraphState {
  return {
    backward: new Map(),
    forward: new Map(),
    externalForward: new Map(),
    externalBackward: new Map(),
    skillRefs: new Map(),
    sourceLinks: new Map(),
    inventoryEpoch: 0,
  };
}

function requireSourceLinks(state: BranchGraphState, source: string): readonly ExtractedWikiLink[] {
  const links = state.sourceLinks.get(source);
  if (!links) throw new Error(`Missing source links for indexed document ${source}`);
  return links;
}

interface ResolvedGraphState {
  inventoryEpoch: number;
  forward: Map<string, Set<string>>;
  backward: Map<string, Map<string, LinkMeta>>;
  sortedBacklinks: Map<string, BacklinkEntry[]>;
  sourcesByKey: Map<DependencyKey, Set<string>>;
  keysBySource: Map<string, readonly DependencyKey[]>;
}

function registerSourceKeys<K extends string>(
  index: Map<K, Set<string>>,
  keys: Iterable<K>,
  source: string,
): void {
  for (const key of keys) {
    const sources = index.get(key) ?? new Set<string>();
    sources.add(source);
    index.set(key, sources);
  }
}

function unregisterSourceKeys<K extends string>(
  index: Map<K, Set<string>>,
  keys: Iterable<K>,
  source: string,
): void {
  for (const key of keys) {
    const sources = index.get(key);
    sources?.delete(source);
    if (sources?.size === 0) index.delete(key);
  }
}

interface CachedDocumentLookup {
  epoch: number;
  lookup: WikiLinkLookupIndex;
  pages: MutableTargetNamespace<'document'>;
  slugBuckets: Map<string, Set<string>>;
  basenameBuckets: Map<string, Set<string>>;
}

export function parseSkillBundleDocAnyScope(
  documentPath: string,
): { name: string; kind: 'skill' | 'reference'; skillPath: string } | null {
  const brain = parseBrainSkillBundleDoc(documentPath);
  if (brain) {
    const skillPath =
      brain.kind === 'skill' ? documentPath : `${documentPath.split('/references/')[0]}/SKILL.md`;
    return {
      name: brain.name,
      kind: brain.kind,
      skillPath,
    };
  }
  const global = parseGlobalSkillBundleDoc(documentPath);
  if (global) {
    return {
      name: global.name,
      kind: global.kind,
      skillPath: skillLivePath('global', global.name),
    };
  }
  return null;
}

function compareBacklinkSources(a: string, b: string): number {
  return a.localeCompare(b) || (a < b ? -1 : a > b ? 1 : 0);
}

function getRepresentativeAnchor(sources: Map<string, LinkMeta> | undefined): string | null {
  if (!sources) return null;
  for (const [, meta] of [...sources.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (meta.anchor) return meta.anchor;
  }
  return null;
}

export function externalNodeId(url: string): string {
  return `external:${url}`;
}

export function externalUrlFromNodeId(id: string): string | null {
  return id.startsWith('external:') ? id.slice('external:'.length) : null;
}

export function serializeState(state: BranchGraphState): SerializedBranchGraphState {
  return {
    backward: Object.fromEntries(
      [...state.backward.entries()].map(([target, sources]) => [
        target,
        [...sources.entries()].map(([source, meta]) => ({
          source,
          anchor: meta.anchor,
          snippet: meta.snippet,
          sourceForm: meta.sourceForm,
          line: meta.line,
          column: meta.column,
          ...(meta.rawWikiTarget === true ? { rawWikiTarget: true as const } : {}),
          ...(meta.textDocumentTarget === true ? { textDocumentTarget: true as const } : {}),
        })),
      ]),
    ),
    forward: Object.fromEntries(
      [...state.forward.entries()].map(([source, targets]) => [source, [...targets].sort()]),
    ),
    externalForward: Object.fromEntries(
      [...state.externalForward.entries()].map(([source, targets]) => [
        source,
        [...targets.entries()]
          .map(([url, meta]) => ({
            url,
            label: meta.label,
            snippet: meta.snippet,
          }))
          .sort((a, b) => a.url.localeCompare(b.url)),
      ]),
    ),
    skillRefs: Object.fromEntries(
      [...state.skillRefs.entries()].map(([source, names]) => [source, [...names].sort()]),
    ),
    sourceLinks: Object.fromEntries(
      [...state.sourceLinks.entries()].map(([source, links]) => [
        source,
        links.map((link) => ({ ...link })),
      ]),
    ),
  };
}

function buildExternalBackward(
  externalForward: BranchGraphState['externalForward'],
): BranchGraphState['externalBackward'] {
  const externalBackward = new Map<
    string,
    Map<string, { label: string | null; snippet: string | null }>
  >();

  for (const [source, targets] of externalForward) {
    for (const [url, meta] of targets) {
      let sources = externalBackward.get(url);
      if (!sources) {
        sources = new Map();
        externalBackward.set(url, sources);
      }
      sources.set(source, meta);
    }
  }

  return externalBackward;
}

function cachePosition(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

export function deserializeState(data: SerializedBranchGraphState): BranchGraphState {
  const externalForward = new Map(
    Object.entries(data.externalForward ?? {}).map(([source, targets]) => [
      source,
      new Map(
        targets.map((target) => [
          target.url,
          {
            label: target.label ?? null,
            snippet: target.snippet ?? null,
          },
        ]),
      ),
    ]),
  );

  return {
    backward: new Map(
      Object.entries(data.backward ?? {}).map(([target, entries]) => [
        target,
        new Map(
          entries.map((entry) => [
            entry.source,
            {
              anchor: entry.anchor ?? null,
              snippet: entry.snippet ?? null,
              sourceForm:
                entry.sourceForm === 'wiki' ||
                entry.sourceForm === 'markdown' ||
                entry.sourceForm === 'jsx'
                  ? entry.sourceForm
                  : undefined,
              line: cachePosition(entry.line),
              column: cachePosition(entry.column),
              rawWikiTarget: entry.rawWikiTarget === true,
              textDocumentTarget: entry.textDocumentTarget === true,
            },
          ]),
        ),
      ]),
    ),
    forward: new Map(
      Object.entries(data.forward ?? {}).map(([source, targets]) => [source, new Set(targets)]),
    ),
    externalForward,
    externalBackward: buildExternalBackward(externalForward),
    skillRefs: new Map(
      Object.entries(data.skillRefs ?? {}).map(([source, names]) => [source, new Set(names)]),
    ),
    sourceLinks: new Map(
      Object.entries(data.sourceLinks ?? {}).map(([source, links]) => [
        source,
        links.map((link) => ({
          target: link.target,
          anchor: link.anchor ?? null,
          snippet: link.snippet ?? null,
          sourceForm:
            link.sourceForm === 'wiki' ||
            link.sourceForm === 'markdown' ||
            link.sourceForm === 'jsx'
              ? link.sourceForm
              : undefined,
          line: cachePosition(link.line),
          column: cachePosition(link.column),
          rawWikiTarget: link.rawWikiTarget === true,
          textDocumentTarget: link.textDocumentTarget === true,
        })),
      ]),
    ),
    inventoryEpoch: 0,
  };
}

export function skillBundleNeighbors(
  documentPath: string,
  indexed: ReadonlyMap<string, unknown>,
  skillRefs: ReadonlyMap<string, ReadonlySet<string>>,
): ReadonlySet<string> {
  if (documentPath[0] !== '.' && !documentPath.startsWith(MANAGED_ARTIFACT_PREFIX_SKILL))
    return EMPTY_BUNDLE_NEIGHBORS;
  const parsed = parseSkillBundleDocAnyScope(documentPath);
  if (!parsed || !indexed.has(documentPath)) return EMPTY_BUNDLE_NEIGHBORS;
  const neighbors = new Set<string>();
  if (parsed.kind === 'skill') {
    for (const candidate of indexed.keys()) {
      const other = parseSkillBundleDocAnyScope(candidate);
      if (other?.kind === 'reference' && other.skillPath === documentPath) neighbors.add(candidate);
    }
  } else if (indexed.has(parsed.skillPath)) {
    neighbors.add(parsed.skillPath);
  }
  const globalScope = documentPath.startsWith(MANAGED_ARTIFACT_PREFIX_SKILL);
  for (const ref of skillRefs.get(documentPath) ?? []) {
    if (ref === parsed.name) continue;
    if (globalScope) {
      const target = skillLivePath('global', ref);
      if (indexed.has(target)) neighbors.add(target);
      continue;
    }
    for (const candidate of indexed.keys()) {
      const other = parseSkillBundleDocAnyScope(candidate);
      if (
        other?.kind === 'skill' &&
        other.name === ref &&
        !candidate.startsWith(MANAGED_ARTIFACT_PREFIX_SKILL)
      ) {
        neighbors.add(candidate);
      }
    }
  }
  if (parsed.kind === 'skill') {
    for (const [source, names] of skillRefs) {
      if (source === documentPath || !names.has(parsed.name)) continue;
      if (source.startsWith(MANAGED_ARTIFACT_PREFIX_SKILL) !== globalScope) continue;
      if (indexed.has(source)) neighbors.add(source);
    }
  }
  return neighbors;
}

interface IndexedPaths {
  has(documentPath: string): boolean;
  keys(): Iterable<string>;
}

interface OrphanLinkFacts {
  readonly indexed: IndexedPaths;
  hasInbound(documentPath: string): boolean;
  hasOutbound(documentPath: string): boolean;
}

export function orphanPaths(
  documentPaths: Iterable<string>,
  facts: OrphanLinkFacts,
  mode: OrphanMode,
): string[] {
  const skillDocsWithReference = new Set<string>();
  for (const candidate of facts.indexed.keys()) {
    const parsed = parseSkillBundleDocAnyScope(candidate);
    if (parsed?.kind === 'reference') skillDocsWithReference.add(parsed.skillPath);
  }
  const hasStructuralEdge = (documentPath: string): boolean => {
    const parsed = parseSkillBundleDocAnyScope(documentPath);
    if (!parsed || !facts.indexed.has(documentPath)) return false;
    return parsed.kind === 'skill'
      ? skillDocsWithReference.has(documentPath)
      : facts.indexed.has(parsed.skillPath);
  };
  return [...documentPaths]
    .filter((documentPath) => {
      const structural = hasStructuralEdge(documentPath);
      const hasInboundEdges = structural || facts.hasInbound(documentPath);
      const hasOutboundEdges = structural || facts.hasOutbound(documentPath);
      if (mode === 'incoming') return !hasInboundEdges;
      if (mode === 'outgoing') return !hasOutboundEdges;
      return !hasInboundEdges && !hasOutboundEdges;
    })
    .sort((a, b) => a.localeCompare(b));
}

export function withBundlePartners(
  authored: Iterable<BacklinkEntry>,
  partners: ReadonlySet<string>,
): BacklinkEntry[] {
  const entries = new Map<string, BacklinkEntry>();
  for (const entry of authored) entries.set(entry.source, entry);
  for (const partner of partners)
    if (!entries.has(partner))
      entries.set(partner, { source: partner, anchor: null, snippet: null });
  return [...entries.values()].sort((a, b) => a.source.localeCompare(b.source));
}

function addToBucket(buckets: Map<string, Set<string>>, key: string, page: string): void {
  const bucket = buckets.get(key) ?? new Set<string>();
  bucket.add(page);
  buckets.set(key, bucket);
}

function bucketWinners(buckets: ReadonlyMap<string, ReadonlySet<string>>): Map<string, string> {
  const winners = new Map<string, string>();
  for (const [key, bucket] of buckets) {
    const best = [...bucket].sort()[0];
    if (best !== undefined) winners.set(key, best);
  }
  return winners;
}

export class LinkGraphIndex {
  protected readonly getFileOracle: () => GraphFileOracle | undefined;
  private readonly documentNames: readonly string[];
  protected readonly states = new Map<string, BranchGraphState>();
  protected readonly mtimesByBranch = new Map<string, Map<string, number>>();
  private readonly documentLookups = new WeakMap<BranchGraphState, CachedDocumentLookup>();
  private readonly resolvedGraphs = new WeakMap<BranchGraphState, ResolvedGraphState>();
  private readonly fixedDocumentNames: ReadonlySet<string>;
  private textDocuments: ReadonlySet<string> = new Set();
  private readonly followLinks: ((path: string) => string | undefined) | undefined;
  protected activeBranch = 'main';

  constructor(options: LinkGraphIndexOptions) {
    this.getFileOracle = options.getFileOracle ?? (() => undefined);
    this.followLinks = options.followLinks;
    this.documentNames = [...(options.documentNames ?? [])];
    this.fixedDocumentNames = new Set(this.documentNames);
    this.states.set(this.activeBranch, createEmptyState());
  }

  protected getState(branch = this.activeBranch): BranchGraphState {
    let state = this.states.get(branch);
    if (!state) {
      state = createEmptyState();
      this.states.set(branch, state);
    }
    return state;
  }

  private bundleNeighbors(documentPath: string, branch = this.activeBranch): ReadonlySet<string> {
    const state = this.getState(branch);
    return skillBundleNeighbors(documentPath, state.forward, state.skillRefs);
  }

  protected recordSkillRefs(documentPath: string, body: string, branch = this.activeBranch): void {
    this.recordSkillRefsInto(this.getState(branch), documentPath, body);
  }

  protected recordSkillRefsInto(state: BranchGraphState, documentPath: string, body: string): void {
    if (!parseSkillBundleDocAnyScope(documentPath)) return;
    const refs = extractSkillRefs(body);
    if (refs.length === 0) state.skillRefs.delete(documentPath);
    else state.skillRefs.set(documentPath, new Set(refs));
  }

  getActiveBranch(): string {
    return this.activeBranch;
  }

  switchBranch(branch: string): void {
    this.activeBranch = branch;
    this.getState(branch);
  }

  protected registerNodeOnly(documentPath: string, branch = this.activeBranch): void {
    const state = this.getState(branch);
    const added = !state.forward.has(documentPath);
    const priorTargets = state.forward.get(documentPath) ?? new Set<string>();
    const priorExternalTargets = state.externalForward.get(documentPath) ?? new Map();
    for (const target of priorTargets) {
      const sources = state.backward.get(target);
      if (!sources) continue;
      sources.delete(documentPath);
      if (sources.size === 0) state.backward.delete(target);
    }
    for (const url of priorExternalTargets.keys()) {
      const sources = state.externalBackward.get(url);
      if (!sources) continue;
      sources.delete(documentPath);
      if (sources.size === 0) state.externalBackward.delete(url);
    }
    state.forward.set(documentPath, new Set());
    state.sourceLinks.set(documentPath, []);
    state.externalForward.set(documentPath, new Map());
    if (added) this.inventoryChanged(state, documentPath, true);
    this.refreshResolvedSource(state, documentPath, branch);
  }

  registerGlobalSkillBundleNode(documentPath: string, branch = this.activeBranch): void {
    if (!parseGlobalSkillBundleDoc(documentPath)) return;
    this.registerNodeOnly(documentPath, branch);
  }

  setTextDocuments(documentPaths: Iterable<string>): void {
    const previous = this.textDocuments;
    const next = new Set(documentPaths);
    this.textDocuments = next;
    for (const state of this.states.values()) {
      for (const documentPath of previous) {
        if (!next.has(documentPath) && !state.forward.has(documentPath))
          this.inventoryChanged(state, documentPath, false);
      }
      for (const documentPath of next) {
        if (!previous.has(documentPath) && !state.forward.has(documentPath))
          this.inventoryChanged(state, documentPath, true);
      }
    }
  }

  linksChanged(): void {
    for (const state of this.states.values()) state.inventoryEpoch++;
  }

  updateDocument(
    documentPath: string,
    links: ExtractedWikiLink[],
    externalLinks: readonly ExtractedExternalLink[] = [],
    branch = this.activeBranch,
    sourceLinks: readonly ExtractedWikiLink[] = links,
  ): void {
    if (isLinkIndexExcludedDoc(documentPath)) return;
    if (parseGlobalSkillBundleDoc(documentPath)) {
      this.registerNodeOnly(documentPath, branch);
      return;
    }
    const state = this.getState(branch);
    const added = !state.forward.has(documentPath);
    const priorTargets = state.forward.get(documentPath) ?? new Set<string>();
    const priorExternalTargets = state.externalForward.get(documentPath) ?? new Map();

    for (const target of priorTargets) {
      const sources = state.backward.get(target);
      if (!sources) continue;
      sources.delete(documentPath);
      if (sources.size === 0) state.backward.delete(target);
    }

    for (const url of priorExternalTargets.keys()) {
      const sources = state.externalBackward.get(url);
      if (!sources) continue;
      sources.delete(documentPath);
      if (sources.size === 0) state.externalBackward.delete(url);
    }

    const nextTargets = new Set<string>();
    const nextExternalTargets = new Map<string, { label: string | null; snippet: string | null }>();
    state.forward.set(documentPath, nextTargets);
    state.sourceLinks.set(
      documentPath,
      sourceLinks.map((link) => ({ ...link })),
    );
    state.externalForward.set(documentPath, nextExternalTargets);

    for (const link of links) {
      if (!link.target) continue;
      nextTargets.add(link.target);
      let sources = state.backward.get(link.target);
      if (!sources) {
        sources = new Map();
        state.backward.set(link.target, sources);
      }
      sources.set(
        documentPath,
        mergeLinkMeta(sources.get(documentPath), {
          anchor: link.anchor,
          snippet: link.snippet,
          sourceForm: link.sourceForm,
          line: link.line,
          column: link.column,
          rawWikiTarget: link.rawWikiTarget === true,
          textDocumentTarget: link.textDocumentTarget === true,
        }),
      );
    }

    for (const link of externalLinks) {
      if (!link.url) continue;
      nextExternalTargets.set(link.url, {
        label: link.label,
        snippet: link.snippet,
      });
      let sources = state.externalBackward.get(link.url);
      if (!sources) {
        sources = new Map();
        state.externalBackward.set(link.url, sources);
      }
      if (!sources.has(documentPath) || (!sources.get(documentPath)?.snippet && link.snippet)) {
        sources.set(documentPath, {
          label: link.label,
          snippet: link.snippet,
        });
      }
    }
    if (added) this.inventoryChanged(state, documentPath, true);
    this.refreshResolvedSource(state, documentPath, branch);
  }

  updateDocumentFromMarkdown(
    documentPath: string,
    markdown: string,
    branch = this.activeBranch,
  ): void {
    try {
      const { body, links, linksByTarget, externals } = classifyPageLinks(
        markdown,
        documentPath,
        this.getFileOracle(),
      );
      this.recordSkillRefs(documentPath, body, branch);
      this.updateDocument(documentPath, linksByTarget, externals, branch, links);
    } catch (err) {
      log.warn({ documentPath, err }, `Failed to scan ${documentPath} for link extraction`);
      this.deleteDocument(documentPath, branch);
    }
  }

  deleteDocument(documentPath: string, branch = this.activeBranch): void {
    if (isLinkIndexExcludedDoc(documentPath)) return;
    const state = this.getState(branch);
    const targets = state.forward.get(documentPath) ?? new Set<string>();
    const externalTargets = state.externalForward.get(documentPath) ?? new Map();
    for (const target of targets) {
      const sources = state.backward.get(target);
      if (!sources) continue;
      sources.delete(documentPath);
      if (sources.size === 0) state.backward.delete(target);
    }
    for (const url of externalTargets.keys()) {
      const sources = state.externalBackward.get(url);
      if (!sources) continue;
      sources.delete(documentPath);
      if (sources.size === 0) state.externalBackward.delete(url);
    }
    const deleted = state.forward.delete(documentPath);
    state.externalForward.delete(documentPath);
    state.skillRefs.delete(documentPath);
    state.sourceLinks.delete(documentPath);
    if (deleted) this.inventoryChanged(state, documentPath, false);
  }

  renameDocument(
    oldDocumentPath: string,
    newDocumentPath: string,
    markdown: string,
    branch = this.activeBranch,
  ): void {
    this.deleteDocument(oldDocumentPath, branch);
    this.updateDocumentFromMarkdown(newDocumentPath, markdown, branch);
  }

  getBacklinks(requested: string, branch = this.activeBranch): BacklinkEntry[] {
    const target = this.indexedSpelling(requested, branch);
    const resolved = this.resolvedState(branch);
    const sources = resolved.backward.get(target);
    const structural = this.bundleNeighbors(target, branch);
    if (structural.size === 0) {
      return resolved.sortedBacklinks.get(target)?.map((entry) => ({ ...entry })) ?? [];
    }
    const authored = [...(sources ?? [])].map(([source, meta]) => ({
      source,
      anchor: meta.anchor,
      snippet: meta.snippet,
    }));
    return withBundlePartners(authored, structural);
  }

  getBacklinkCount(requested: string, branch = this.activeBranch): number {
    const target = this.indexedSpelling(requested, branch);
    const authored = this.resolvedBackward(branch).get(target);
    const structural = this.bundleNeighbors(target, branch);
    if (structural.size === 0) return authored?.size ?? 0;
    const union = new Set(authored?.keys() ?? []);
    for (const partner of structural) union.add(partner);
    return union.size;
  }

  getForwardLinks(source: string, branch = this.activeBranch): string[] {
    const state = this.resolvedGraph(branch);
    const targets = new Set(state.forward.get(source) ?? new Set<string>());
    for (const partner of this.bundleNeighbors(source, branch)) targets.add(partner);
    return [...targets].sort((a, b) => a.localeCompare(b));
  }

  getForwardLinkEntries(source: string, branch = this.activeBranch): ForwardLinkEntry[] {
    const state = this.resolvedGraph(branch);
    const internalEntries: ForwardLinkEntry[] = this.getForwardLinks(source, branch).map(
      (target) => ({
        kind: 'doc',
        target,
        resolved: true,
        anchor: state.backward.get(target)?.get(source)?.anchor ?? null,
        snippet: state.backward.get(target)?.get(source)?.snippet ?? null,
      }),
    );
    const externalEntries: ForwardLinkEntry[] = [
      ...(state.externalForward.get(source) ?? new Map()).entries(),
    ]
      .map(([url, meta]) => ({
        kind: 'external' as const,
        url,
        label: meta.label,
        snippet: meta.snippet,
      }))
      .sort((a, b) => a.url.localeCompare(b.url));
    return [...internalEntries, ...externalEntries];
  }

  getOrphans(allDocs: string[], mode: OrphanMode = 'both', branch = this.activeBranch): string[] {
    const state = this.resolvedGraph(branch);
    return orphanPaths(
      allDocs,
      {
        indexed: state.forward,
        hasInbound: (documentPath) => (state.backward.get(documentPath)?.size ?? 0) > 0,
        hasOutbound: (documentPath) => (state.forward.get(documentPath)?.size ?? 0) > 0,
      },
      mode,
    );
  }

  getHubs(limit = 20, branch = this.activeBranch): HubEntry[] {
    const state = this.resolvedGraph(branch);
    return [...state.backward.entries()]
      .map(([documentPath, sources]) => ({ documentPath, count: sources.size }))
      .sort((a, b) =>
        b.count === a.count ? a.documentPath.localeCompare(b.documentPath) : b.count - a.count,
      )
      .slice(0, limit);
  }

  getIndexedPaths(branch = this.activeBranch): string[] {
    return [...this.getState(branch).forward.keys()];
  }

  getRenameSourceInventory(
    branch = this.activeBranch,
  ): Array<{ documentPath: string; wikiTargets: string[]; indexedMtimeMs: number | undefined }> {
    const state = this.getState(branch);
    const mtimes = this.mtimesByBranch.get(branch);
    return [...state.forward].map(([documentPath]) => {
      const wikiTargets = requireSourceLinks(state, documentPath)
        .filter((link) => link.sourceForm === 'wiki')
        .map((link) => link.target);
      return { documentPath, wikiTargets, indexedMtimeMs: mtimes?.get(documentPath) };
    });
  }

  getDeadLinks(
    admittedDocs: Iterable<string>,
    sourceNames?: readonly string[],
    branch = this.activeBranch,
    knownFolderPaths?: Iterable<string>,
  ): DeadLinkEntry[] {
    const state = this.resolvedGraph(branch);
    const documents = createTargetNamespace('document', admittedDocs);
    for (const indexed of state.forward.keys()) documents.add(indexed);
    const sourceDocSet = sourceNames?.length ? new Set(sourceNames) : null;
    const folders = addDocumentFolders(
      createTargetNamespace('folder', knownFolderPaths ?? []),
      documents,
    );

    return [...state.backward.entries()]
      .filter(([target, sources]) => {
        if (documents.resolve(target) !== undefined) return false;
        if (folders.resolve(target.replace(/\/+$/, '')) !== undefined) return false;
        if (!sourceDocSet) return sources.size > 0;
        for (const source of sources.keys()) {
          if (sourceDocSet.has(source)) return true;
        }
        return false;
      })
      .map(([target, sources]) => ({
        target,
        sources: [...sources.entries()]
          .filter(([, meta]) => meta.rawWikiTarget !== true && meta.textDocumentTarget !== true)
          .filter(([, meta]) => {
            if (meta.sourceForm !== 'jsx' || !isExcalidrawDocFile(target)) return true;
            const oracle = this.getFileOracle();
            return oracle !== undefined && !oracle.hasFile(target);
          })
          .filter(
            ([, meta]) =>
              meta.sourceForm !== 'wiki' ||
              resolveWikiLinkTargetPath(target, this.documentLookup(branch)) === undefined,
          )
          .filter(([source]) => !sourceDocSet || sourceDocSet.has(source))
          .map(([source, meta]) => ({
            source,
            anchor: meta.anchor,
            snippet: meta.snippet,
            sourceForm: meta.sourceForm,
            line: meta.line,
            column: meta.column,
          }))
          .sort((a, b) => a.source.localeCompare(b.source)),
      }))
      .filter((entry) => entry.sources.length > 0)
      .sort((a, b) =>
        b.sources.length === a.sources.length
          ? a.target.localeCompare(b.target)
          : b.sources.length - a.sources.length,
      );
  }

  private indexedSpelling(requested: string, branch: string): string {
    return resolveName(this.documentLookup(branch).pages, requested) ?? requested;
  }

  private documentLookup(branch = this.activeBranch): WikiLinkLookupIndex {
    const state = this.getState(branch);
    const cached = this.documentLookups.get(state);
    if (cached?.epoch === state.inventoryEpoch) return cached.lookup;
    const pages = createTargetNamespace('document', [
      ...state.forward.keys(),
      ...this.documentNames,
      ...this.textDocuments,
    ]);
    const slugBuckets = new Map<string, Set<string>>();
    const basenameBuckets = new Map<string, Set<string>>();
    for (const page of pages) {
      const { pathSlug, basenameSlug } = pageCatalogKeys(page);
      if (pathSlug) addToBucket(slugBuckets, pathSlug, page);
      if (basenameSlug) addToBucket(basenameBuckets, basenameSlug, page);
    }
    const mutableLookup: WikiLinkLookupIndex = {
      pages,
      pagesBySlug: bucketWinners(slugBuckets),
      pagesByBasename: bucketWinners(basenameBuckets),
    };
    this.documentLookups.set(state, {
      epoch: state.inventoryEpoch,
      lookup: mutableLookup,
      pages,
      slugBuckets,
      basenameBuckets,
    });
    return mutableLookup;
  }

  private updateDocumentLookup(
    state: BranchGraphState,
    documentPath: string,
    added: boolean,
  ): void {
    const cached = this.documentLookups.get(state);
    if (!cached || cached.epoch !== state.inventoryEpoch - 1) return;
    cached.epoch = state.inventoryEpoch;
    if (
      !added &&
      (this.fixedDocumentNames.has(documentPath) || this.textDocuments.has(documentPath))
    )
      return;
    const pages = cached.pages;
    if (added ? pages.has(documentPath) : !pages.has(documentPath)) return;
    if (added) pages.add(documentPath);
    else pages.delete(documentPath);
    const { pathSlug, basenameSlug } = pageCatalogKeys(documentPath);
    const refresh = (
      key: string | null,
      buckets: Map<string, Set<string>>,
      winners: ReadonlyMap<string, string>,
    ) => {
      if (!key) return;
      const bucket = buckets.get(key) ?? new Set<string>();
      if (added) bucket.add(documentPath);
      else bucket.delete(documentPath);
      if (bucket.size) buckets.set(key, bucket);
      else buckets.delete(key);
      const mutableWinners = winners as Map<string, string>;
      const best = [...bucket].sort()[0];
      if (best) mutableWinners.set(key, best);
      else mutableWinners.delete(key);
    };
    refresh(pathSlug, cached.slugBuckets, cached.lookup.pagesBySlug);
    refresh(basenameSlug, cached.basenameBuckets, cached.lookup.pagesByBasename ?? new Map());
  }

  private inventoryChanged(state: BranchGraphState, documentPath: string, added: boolean): void {
    state.inventoryEpoch++;
    this.updateDocumentLookup(state, documentPath, added);
    const resolved = this.resolvedGraphs.get(state);
    if (!resolved || resolved.inventoryEpoch !== state.inventoryEpoch - 1) return;
    resolved.inventoryEpoch = state.inventoryEpoch;
    const affected = new Set<string>();
    for (const key of pageDependencyKeys(documentPath))
      for (const source of resolved.sourcesByKey.get(key) ?? []) affected.add(source);
    affected.add(documentPath);
    const lookup = this.documentLookupForResolved(state);
    const changedTargets = new Set<string>();
    for (const source of affected) {
      for (const target of this.resolveSource(state, resolved, source, lookup))
        changedTargets.add(target);
    }
    for (const target of changedTargets) this.refreshSortedBacklinks(resolved, target);
  }

  private documentLookupForResolved(state: BranchGraphState): WikiLinkLookupIndex {
    const cached = this.documentLookups.get(state);
    if (!cached || cached.epoch !== state.inventoryEpoch) {
      throw new Error('Resolved link graph has no matching document lookup');
    }
    return cached.lookup;
  }

  private resolveSource(
    state: BranchGraphState,
    resolved: ResolvedGraphState,
    source: string,
    lookup: WikiLinkLookupIndex,
  ): Set<string> {
    const priorKeys = resolved.keysBySource.get(source);
    if (priorKeys) unregisterSourceKeys(resolved.sourcesByKey, priorKeys, source);
    const changedTargets = new Set(resolved.forward.get(source) ?? []);
    for (const target of changedTargets) {
      const sources = resolved.backward.get(target);
      sources?.delete(source);
      if (sources?.size === 0) resolved.backward.delete(target);
    }
    const indexed = state.forward.has(source);
    const { edges, dependencies } = resolveClassifiedLinks(
      indexed ? requireSourceLinks(state, source) : [],
      {
        ...wikiLinkTargetLookup(lookup),
        isTextDocument: (documentPath) => this.textDocuments.has(documentPath),
        ...(this.followLinks === undefined ? {} : { followLinks: this.followLinks }),
      },
    );
    const targets = new Set<string>();
    for (const edge of edges) {
      targets.add(edge.target);
      changedTargets.add(edge.target);
      let sources = resolved.backward.get(edge.target);
      if (!sources) {
        sources = new Map();
        resolved.backward.set(edge.target, sources);
      }
      sources.set(source, edge);
    }
    if (indexed) {
      resolved.forward.set(source, targets);
      resolved.keysBySource.set(source, dependencies);
      registerSourceKeys(resolved.sourcesByKey, dependencies, source);
    } else {
      resolved.forward.delete(source);
      resolved.keysBySource.delete(source);
    }
    return changedTargets;
  }

  private refreshSortedBacklinks(resolved: ResolvedGraphState, target: string): void {
    const sources = resolved.backward.get(target);
    if (!sources) {
      resolved.sortedBacklinks.delete(target);
      return;
    }
    resolved.sortedBacklinks.set(
      target,
      Array.from(sources, ([source, meta]) => ({
        source,
        anchor: meta.anchor,
        snippet: meta.snippet,
      })).sort((a, b) => compareBacklinkSources(a.source, b.source)),
    );
  }

  private updateSortedBacklink(resolved: ResolvedGraphState, target: string, source: string): void {
    const meta = resolved.backward.get(target)?.get(source);
    const list = resolved.sortedBacklinks.get(target) ?? [];
    let low = 0;
    let high = list.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (compareBacklinkSources((list[mid] as BacklinkEntry).source, source) < 0) low = mid + 1;
      else high = mid;
    }
    const present = list[low]?.source === source;
    if (meta)
      list.splice(low, present ? 1 : 0, { source, anchor: meta.anchor, snippet: meta.snippet });
    else if (present) list.splice(low, 1);
    if (list.length > 0) resolved.sortedBacklinks.set(target, list);
    else resolved.sortedBacklinks.delete(target);
  }

  private refreshResolvedSource(state: BranchGraphState, source: string, branch: string): void {
    const resolved = this.resolvedGraphs.get(state);
    if (resolved?.inventoryEpoch !== state.inventoryEpoch) return;
    for (const target of this.resolveSource(state, resolved, source, this.documentLookup(branch)))
      this.updateSortedBacklink(resolved, target, source);
  }

  private resolvedState(branch: string): ResolvedGraphState {
    const state = this.getState(branch);
    const resolved = this.resolvedGraphs.get(state);
    if (resolved?.inventoryEpoch === state.inventoryEpoch) return resolved;
    this.resolvedGraph(branch);
    const rebuilt = this.resolvedGraphs.get(state);
    if (!rebuilt) throw new Error('Resolved link graph was not created');
    return rebuilt;
  }

  private resolvedBackward(branch: string): ResolvedGraphState['backward'] {
    return this.resolvedState(branch).backward;
  }

  private resolvedGraph(branch = this.activeBranch): ResolvedGraphState & BranchGraphState {
    const state = this.getState(branch);
    let resolved = this.resolvedGraphs.get(state);
    if (resolved?.inventoryEpoch !== state.inventoryEpoch) {
      resolved = {
        inventoryEpoch: state.inventoryEpoch,
        forward: new Map(),
        backward: new Map(),
        sortedBacklinks: new Map(),
        sourcesByKey: new Map(),
        keysBySource: new Map(),
      };
      const lookup = this.documentLookup(branch);
      for (const source of state.forward.keys())
        this.resolveSource(state, resolved, source, lookup);
      for (const target of resolved.backward.keys()) this.refreshSortedBacklinks(resolved, target);
      this.resolvedGraphs.set(state, resolved);
    }
    return { ...state, ...resolved };
  }

  getLinkGraph(branch = this.activeBranch): {
    nodes: GraphNode[];
    links: Array<{ source: string; target: string }>;
  } {
    const state = this.resolvedGraph(branch);
    const nodes = new Map<string, GraphNode>();
    const links: Array<{ source: string; target: string }> = [];
    const addDocumentNode = (documentPath: string) => {
      if (nodes.has(documentPath)) return;
      nodes.set(documentPath, {
        kind: 'doc',
        id: documentPath,
        documentPath,
        anchor: getRepresentativeAnchor(state.backward.get(documentPath)),
      });
    };

    for (const [source, targets] of state.forward) {
      addDocumentNode(source);
      for (const target of targets) {
        addDocumentNode(target);
        links.push({ source, target });
      }
    }

    for (const [source, targets] of state.externalForward) {
      nodes.set(source, {
        kind: 'doc',
        id: source,
        documentPath: source,
        anchor: getRepresentativeAnchor(state.backward.get(source)),
      });
      for (const [url, meta] of targets) {
        const id = externalNodeId(url);
        nodes.set(id, { kind: 'external', id, url, label: meta.label });
        links.push({ source, target: id });
      }
    }

    for (const source of state.forward.keys()) {
      const parsed = parseSkillBundleDocAnyScope(source);
      if (parsed?.kind !== 'skill') continue;
      for (const target of this.bundleNeighbors(source, branch)) {
        if (state.forward.get(source)?.has(target) || state.forward.get(target)?.has(source)) {
          continue;
        }
        nodes.set(source, {
          kind: 'doc',
          id: source,
          documentPath: source,
          anchor: getRepresentativeAnchor(state.backward.get(source)),
        });
        nodes.set(target, {
          kind: 'doc',
          id: target,
          documentPath: target,
          anchor: getRepresentativeAnchor(state.backward.get(target)),
        });
        links.push({ source, target });
      }
    }

    return {
      nodes: [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
      links,
    };
  }

  getLinkGraphNeighborhood(
    centerPath: string,
    maxDegrees: number,
    branch = this.activeBranch,
  ): {
    nodes: GraphNode[];
    links: Array<{ source: string; target: string }>;
  } {
    const state = this.resolvedGraph(branch);
    const externalLabelsByUrl = new Map<string, string | null>();
    for (const targets of state.externalForward.values()) {
      for (const [url, meta] of targets) {
        if (!externalLabelsByUrl.has(url)) {
          externalLabelsByUrl.set(url, meta.label);
        }
      }
    }
    const visited = new Set<string>([centerPath]);
    const queue: Array<{ nodeId: string; degree: number }> = [{ nodeId: centerPath, degree: 0 }];
    let queueIndex = 0;

    while (queueIndex < queue.length) {
      const current = queue[queueIndex++];
      if (current.degree >= maxDegrees) continue;

      const currentExternalUrl = externalUrlFromNodeId(current.nodeId);
      const neighbors = new Set<string>();

      if (currentExternalUrl) {
        for (const source of state.externalBackward.get(currentExternalUrl)?.keys() ?? []) {
          neighbors.add(source);
        }
      } else {
        for (const target of state.forward.get(current.nodeId) ?? new Set<string>()) {
          neighbors.add(target);
        }
        for (const url of state.externalForward.get(current.nodeId)?.keys() ?? []) {
          neighbors.add(externalNodeId(url));
        }
        for (const source of state.backward.get(current.nodeId)?.keys() ?? []) {
          neighbors.add(source);
        }
        for (const partner of this.bundleNeighbors(current.nodeId, branch)) {
          neighbors.add(partner);
        }
      }

      for (const neighbor of neighbors) {
        if (visited.has(neighbor)) continue;
        visited.add(neighbor);
        queue.push({ nodeId: neighbor, degree: current.degree + 1 });
      }
    }

    const links: Array<{ source: string; target: string }> = [];
    for (const [source, targets] of state.forward) {
      if (!visited.has(source)) continue;
      for (const target of targets) {
        if (!visited.has(target)) continue;
        links.push({ source, target });
      }
    }

    for (const [source, targets] of state.externalForward) {
      if (!visited.has(source)) continue;
      for (const url of targets.keys()) {
        const id = externalNodeId(url);
        if (!visited.has(id)) continue;
        links.push({ source, target: id });
      }
    }

    for (const source of visited) {
      const parsed = parseSkillBundleDocAnyScope(source);
      if (parsed?.kind !== 'skill') continue;
      for (const target of this.bundleNeighbors(source, branch)) {
        if (!visited.has(target)) continue;
        if (state.forward.get(source)?.has(target) || state.forward.get(target)?.has(source)) {
          continue;
        }
        links.push({ source, target });
      }
    }

    const nodes = [...visited].sort().map<GraphNode>((nodeId) => {
      const url = externalUrlFromNodeId(nodeId);
      if (!url) {
        return {
          kind: 'doc',
          id: nodeId,
          documentPath: nodeId,
          anchor: getRepresentativeAnchor(state.backward.get(nodeId)),
        };
      }
      return {
        kind: 'external',
        id: nodeId,
        url,
        label: externalLabelsByUrl.get(url) ?? null,
      };
    });

    return { nodes, links };
  }
}
