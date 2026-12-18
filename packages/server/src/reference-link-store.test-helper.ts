import {
  addDocumentFolders,
  createTargetNamespace,
  docExtensionOf,
  expandTagToHierarchy,
  extractSkillRefs,
  identityKey,
  isExcalidrawDocFile,
  type OrphanMode,
  parseGlobalSkillBundleDoc,
  resolveWikiLinkTargetIn,
  stripFrontmatter,
  tagsMatchingPrefix,
} from '@inkeep/openknowledge-core';
import { compareSpellings } from '@inkeep/openknowledge-core/utils/target-identity';
import { isLinkIndexExcludedDoc } from './cc1-broadcast.ts';
import { wikiLinkStem } from './doc-extensions.ts';
import { type CorpusMutation, expandMoves, parentFolders } from './link-corpus.test-helper.ts';
import { LinkListChangedError } from './link-graph-errors.ts';
import {
  type BacklinkEntry,
  type DeadLinkEntry,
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
import { compareNameBytes, keysetRowsOf } from './link-list-keyset.ts';
import {
  type DependencyKey,
  extractRawLinks,
  fileDependencyKeys,
  type LinkEdge,
  type LinkTargetCatalog,
  pageCatalogKeys,
  pageDependencyKeys,
  type RawLink,
  resolveRawLinks,
} from './link-resolution.ts';
import type { ExtractedExternalLink } from './markdown-link-analysis.ts';
import { extractPageTitle, parseFrontmatterMetadata } from './page-identity.ts';
import { isSafePath } from './safe-doc-name.ts';
import { TagCatalog, type TagDocMatch, type TagSummaryEntry } from './tag-catalog.ts';

export function referenceDocumentId(name: string): string {
  return `ref:${name}`;
}

export interface ReferenceStoreFaults {
  readonly catalog?: (catalog: LinkTargetCatalog) => LinkTargetCatalog;
  readonly storedDependencies?: (keys: readonly DependencyKey[]) => readonly DependencyKey[];
}

interface StoredPage {
  readonly seq: number;
  readonly raw: readonly RawLink[];
  readonly title: string | null;
  readonly frontmatter: string;
  readonly skillRefs: ReadonlySet<string>;
  readonly tags: ReadonlySet<string>;
  deps: readonly DependencyKey[];
}

function addToBucket<K, V>(buckets: Map<K, Set<V>>, key: K, value: V): void {
  const bucket = buckets.get(key) ?? new Set<V>();
  bucket.add(value);
  buckets.set(key, bucket);
}

function removeFromBucket<K, V>(buckets: Map<K, Set<V>>, key: K, value: V): void {
  const bucket = buckets.get(key);
  bucket?.delete(value);
  if (bucket?.size === 0) buckets.delete(key);
}

function lowestSpelling(bucket: Iterable<string> | undefined): string | undefined {
  return bucket === undefined ? undefined : [...bucket].sort(compareSpellings)[0];
}

function literalTags(name: string, markdown: string): ReadonlySet<string> {
  const scratch = new TagCatalog();
  scratch.updateDocumentFromMarkdown(name, markdown);
  return new Set(scratch.getDocumentTags(name));
}

export class ReferenceLinkStore {
  private readonly pages = new Map<string, StoredPage>();
  private readonly byIdentity = new Map<string, Set<string>>();
  private readonly byPathSlug = new Map<string, Set<string>>();
  private readonly byBasenameSlug = new Map<string, Set<string>>();
  private readonly files = new Map<string, Set<string>>();
  private readonly edges = new Map<string, readonly LinkEdge[]>();
  private readonly backward = new Map<string, Map<string, LinkEdge>>();
  private readonly externals = new Map<string, readonly ExtractedExternalLink[]>();
  private readonly dependents = new Map<DependencyKey, Set<string>>();
  private readonly queue = new Set<string>();
  private readonly unindexed = new Map<string, string | null>();
  private nextSeq = 0;
  private resolvedSources = 0;
  private readonly faults: ReferenceStoreFaults;
  readonly catalog: LinkTargetCatalog;
  readonly reads: LinkGraphReads;

  constructor(faults: ReferenceStoreFaults = {}) {
    this.faults = faults;
    const catalog: LinkTargetCatalog = {
      resolvePage: (spelling) => {
        if (this.pages.has(spelling)) return spelling;
        const ext = docExtensionOf(spelling);
        const bucket = this.byIdentity.get(identityKey('document', wikiLinkStem(spelling)));
        if (bucket === undefined) return undefined;
        return lowestSpelling(
          ext === '' ? bucket : [...bucket].filter((page) => docExtensionOf(page) === ext),
        );
      },
      pageWithSlug: (slug) => lowestSpelling(this.byPathSlug.get(slug)),
      pagesWithSlug: (slug) => [...(this.byPathSlug.get(slug) ?? [])].sort(compareSpellings),
      pageWithBasenameSlug: (slug) => lowestSpelling(this.byBasenameSlug.get(slug)),
      pagesWithBasenameSlug: (slug) =>
        [...(this.byBasenameSlug.get(slug) ?? [])].sort(compareSpellings),
      hasFile: (path) => this.files.has(identityKey('file', path)),
      isTextDocument: () => false,
    };
    this.catalog = faults.catalog?.(catalog) ?? catalog;
    this.reads = createLinkGraphReads({
      linkIndex: this.port(),
      listPaths: () => this.listedNames(),
      isSafePath,
      pageOf: (name) => {
        if (!this.pages.has(name) && !this.unindexed.has(name)) return undefined;
        const frontmatter = this.pages.get(name)?.frontmatter;
        return {
          id: referenceDocumentId(name),
          path: name,
          title: this.title(name),
          metadata: frontmatter
            ? parseFrontmatterMetadata(frontmatter)
            : { cluster: undefined, category: undefined, tags: undefined },
        };
      },
      folderOf: (target) =>
        this.pages.has(target) ? undefined : this.folders().resolve(target.replace(/\/+$/, '')),
      resolveAlias: (name) => name,
    });
  }

  private title(name: string): string {
    return this.pages.get(name)?.title ?? this.unindexed.get(name) ?? extractPageTitle('', name);
  }

  private listedNames(): string[] {
    return [...this.pages.keys(), ...this.unindexed.keys()];
  }

  get resolvedSourceCount(): number {
    return this.resolvedSources;
  }

  apply(mutations: readonly CorpusMutation[]): void {
    for (const mutation of mutations.flatMap((m) =>
      expandMoves(
        m,
        this.pages.keys(),
        [...this.files.values()].flatMap((paths) => [...paths]),
      ),
    )) {
      switch (mutation.kind) {
        case 'write-page':
          this.writePage(mutation.name, mutation.markdown);
          break;
        case 'delete-page':
          this.deletePage(mutation.name);
          break;
        case 'rename-page':
          this.renamePage(mutation.from, mutation.to);
          break;
        case 'upload-file':
          addToBucket(this.files, identityKey('file', mutation.path), mutation.path);
          this.enqueue(fileDependencyKeys(mutation.path));
          break;
        case 'delete-file':
          removeFromBucket(this.files, identityKey('file', mutation.path), mutation.path);
          this.enqueue(fileDependencyKeys(mutation.path));
          break;
      }
    }
    this.drain();
  }

  private writePage(name: string, markdown: string): void {
    if (isLinkIndexExcludedDoc(name)) {
      this.unindexed.set(name, extractPageTitle(markdown, '') || null);
      return;
    }
    const existing = this.pages.get(name);
    const { frontmatter, body } = stripFrontmatter(markdown);
    this.pages.set(name, {
      seq: existing?.seq ?? this.nextSeq++,
      raw: extractRawLinks(markdown),
      title: extractPageTitle(markdown, '') || null,
      frontmatter,
      skillRefs: new Set(extractSkillRefs(body)),
      tags: literalTags(name, markdown),
      deps: existing?.deps ?? [],
    });
    if (existing === undefined) this.catalogAdded(name);
    this.queue.add(name);
  }

  private deletePage(name: string): void {
    this.unindexed.delete(name);
    if (!this.pages.has(name)) return;
    this.clearResolved(name);
    this.pages.delete(name);
    this.catalogRemoved(name);
  }

  private renamePage(from: string, to: string): void {
    const page = this.pages.get(from);
    if (page === undefined) throw new Error(`no page ${from}`);
    this.clearResolved(from);
    this.pages.delete(from);
    this.catalogRemoved(from);
    this.pages.set(to, { ...page, deps: [] });
    this.catalogAdded(to);
    this.queue.add(to);
  }

  private catalogAdded(name: string): void {
    const keys = pageCatalogKeys(name);
    addToBucket(this.byIdentity, keys.identity, name);
    if (keys.pathSlug) addToBucket(this.byPathSlug, keys.pathSlug, name);
    if (keys.basenameSlug) addToBucket(this.byBasenameSlug, keys.basenameSlug, name);
    this.enqueue(pageDependencyKeys(name));
  }

  private catalogRemoved(name: string): void {
    const keys = pageCatalogKeys(name);
    removeFromBucket(this.byIdentity, keys.identity, name);
    if (keys.pathSlug) removeFromBucket(this.byPathSlug, keys.pathSlug, name);
    if (keys.basenameSlug) removeFromBucket(this.byBasenameSlug, keys.basenameSlug, name);
    this.enqueue(pageDependencyKeys(name));
  }

  private enqueue(keys: readonly DependencyKey[]): void {
    for (const key of keys)
      for (const source of this.dependents.get(key) ?? []) this.queue.add(source);
  }

  private drain(): void {
    for (const source of this.queue) {
      this.queue.delete(source);
      const page = this.pages.get(source);
      if (page === undefined) continue;
      this.resolve(source, page);
    }
  }

  private clearResolved(source: string): void {
    for (const edge of this.edges.get(source) ?? []) {
      const sources = this.backward.get(edge.target);
      sources?.delete(source);
      if (sources?.size === 0) this.backward.delete(edge.target);
    }
    this.edges.delete(source);
    this.externals.delete(source);
    const page = this.pages.get(source);
    for (const key of page?.deps ?? []) removeFromBucket(this.dependents, key, source);
  }

  private resolve(source: string, page: StoredPage): void {
    this.resolvedSources++;
    this.clearResolved(source);
    const resolved = resolveRawLinks(
      parseGlobalSkillBundleDoc(source) ? [] : page.raw,
      source,
      this.catalog,
    );
    this.edges.set(source, resolved.edges);
    for (const edge of resolved.edges) {
      const sources = this.backward.get(edge.target) ?? new Map<string, LinkEdge>();
      sources.set(source, edge);
      this.backward.set(edge.target, sources);
    }
    this.externals.set(source, resolved.externals);
    page.deps = this.faults.storedDependencies?.(resolved.dependencies) ?? resolved.dependencies;
    for (const key of page.deps) addToBucket(this.dependents, key, source);
  }

  private indexedSources(): Map<string, StoredPage> {
    return new Map([...this.pages].sort(([, a], [, b]) => a.seq - b.seq));
  }

  private skillRefsByPage(): Map<string, ReadonlySet<string>> {
    const refs = new Map<string, ReadonlySet<string>>();
    for (const [name, page] of this.pages)
      if (parseSkillBundleDocAnyScope(name) && page.skillRefs.size > 0)
        refs.set(name, page.skillRefs);
    return refs;
  }

  private bundleNeighbors(name: string): ReadonlySet<string> {
    return skillBundleNeighbors(name, this.pages, this.skillRefsByPage());
  }

  private canonical(name: string): string {
    return this.catalog.resolvePage(name) ?? name;
  }

  private backlinks(requested: string): BacklinkEntry[] {
    const target = this.canonical(requested);
    const sources = this.backward.get(target) ?? new Map<string, LinkEdge>();
    const structural = this.bundleNeighbors(target);
    const entries = [...sources].map(([source, edge]) => ({
      source,
      anchor: edge.anchor,
      snippet: edge.snippet,
    }));
    if (structural.size === 0)
      return entries.sort(
        (a, b) => a.source.localeCompare(b.source) || compareSpellings(a.source, b.source),
      );
    for (const partner of structural)
      if (!sources.has(partner)) entries.push({ source: partner, anchor: null, snippet: null });
    return entries.sort((a, b) => a.source.localeCompare(b.source));
  }

  private backlinkCount(requested: string): number {
    const target = this.canonical(requested);
    const sources = new Set(this.backward.get(target)?.keys() ?? []);
    for (const partner of this.bundleNeighbors(target)) sources.add(partner);
    return sources.size;
  }

  private isAssetEmbed(edge: LinkEdge): boolean {
    return (
      edge.sourceForm === 'jsx' &&
      !this.pages.has(edge.target) &&
      isExcalidrawDocFile(edge.target) &&
      this.catalog.hasFile(edge.target)
    );
  }

  private forwardTargets(source: string): Set<string> {
    return new Set(
      (this.edges.get(source) ?? [])
        .filter((edge) => !this.isAssetEmbed(edge))
        .map((edge) => edge.target),
    );
  }

  private folders() {
    const documents = createTargetNamespace('document', this.pages.keys());
    const filePaths = [...this.files.values()].flatMap((paths) => [...paths]);
    return addDocumentFolders(
      createTargetNamespace('folder', [...this.pages.keys(), ...filePaths].flatMap(parentFolders)),
      documents,
    );
  }

  private forwardEntries(source: string): ForwardLinkEntry[] {
    const targets = this.forwardTargets(source);
    for (const partner of this.bundleNeighbors(source)) targets.add(partner);
    const docs: ForwardLinkEntry[] = [...targets]
      .sort((a, b) => a.localeCompare(b))
      .map((target) => {
        const edge = this.backward.get(target)?.get(source);
        return {
          kind: 'doc',
          target,
          resolved: edge === undefined || edge.resolved,
          anchor: edge?.anchor ?? null,
          snippet: edge?.snippet ?? null,
        };
      });
    const externals: ForwardLinkEntry[] = (this.externals.get(source) ?? [])
      .map((link) => ({
        kind: 'external' as const,
        url: link.url,
        label: link.label,
        snippet: link.snippet,
      }))
      .sort((a, b) => a.url.localeCompare(b.url));
    return [...docs, ...externals];
  }

  private representativeAnchor(name: string): string | null {
    const sources = [...(this.backward.get(name) ?? new Map<string, LinkEdge>())].sort(([a], [b]) =>
      a.localeCompare(b),
    );
    return sources.find(([, edge]) => edge.anchor)?.[1].anchor ?? null;
  }

  private docNode(name: string): GraphNode {
    return { kind: 'doc', id: name, documentPath: name, anchor: this.representativeAnchor(name) };
  }

  private bundleLinks(sources: Iterable<string>, keep: (name: string) => boolean) {
    const links: Array<{ source: string; target: string }> = [];
    for (const source of sources) {
      if (parseSkillBundleDocAnyScope(source)?.kind !== 'skill') continue;
      for (const target of this.bundleNeighbors(source)) {
        if (!keep(target)) continue;
        if (this.forwardTargets(source).has(target) || this.forwardTargets(target).has(source))
          continue;
        links.push({ source, target });
      }
    }
    return links;
  }

  private graph(): LinkGraph {
    const nodes = new Map<string, GraphNode>();
    const links: Array<{ source: string; target: string }> = [];
    const sources = this.indexedSources();
    for (const source of sources.keys()) {
      if (!nodes.has(source)) nodes.set(source, this.docNode(source));
      for (const target of this.forwardTargets(source)) {
        if (!nodes.has(target)) nodes.set(target, this.docNode(target));
        links.push({ source, target });
      }
    }
    for (const source of sources.keys()) {
      for (const link of this.externals.get(source) ?? []) {
        const id = `external:${link.url}`;
        nodes.set(id, { kind: 'external', id, url: link.url, label: link.label });
        links.push({ source, target: id });
      }
    }
    for (const link of this.bundleLinks(sources.keys(), () => true)) {
      nodes.set(link.source, this.docNode(link.source));
      nodes.set(link.target, this.docNode(link.target));
      links.push(link);
    }
    return {
      nodes: [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
      links,
      truncated: false,
    };
  }

  private neighborhood(center: string, maxDegrees: number): LinkGraph {
    const sources = this.indexedSources();
    const firstLabel = new Map<string, string | null>();
    const externalSources = new Map<string, Set<string>>();
    for (const source of sources.keys()) {
      for (const link of this.externals.get(source) ?? []) {
        if (!firstLabel.has(link.url)) firstLabel.set(link.url, link.label);
        addToBucket(externalSources, link.url, source);
      }
    }
    const visited = new Set([center]);
    const queue = [{ id: center, degree: 0 }];
    for (let index = 0; index < queue.length; index++) {
      const current = queue[index] as { id: string; degree: number };
      if (current.degree >= maxDegrees) continue;
      const neighbors = current.id.startsWith('external:')
        ? [...(externalSources.get(current.id.slice('external:'.length)) ?? [])]
        : [
            ...this.forwardTargets(current.id),
            ...(this.externals.get(current.id) ?? []).map((link) => `external:${link.url}`),
            ...(this.backward.get(current.id)?.keys() ?? []),
            ...this.bundleNeighbors(current.id),
          ];
      for (const neighbor of neighbors) {
        if (visited.has(neighbor)) continue;
        visited.add(neighbor);
        queue.push({ id: neighbor, degree: current.degree + 1 });
      }
    }
    const links: Array<{ source: string; target: string }> = [];
    for (const source of sources.keys()) {
      if (!visited.has(source)) continue;
      for (const target of this.forwardTargets(source))
        if (visited.has(target)) links.push({ source, target });
      for (const link of this.externals.get(source) ?? [])
        if (visited.has(`external:${link.url}`))
          links.push({ source, target: `external:${link.url}` });
    }
    links.push(...this.bundleLinks(visited, (target) => visited.has(target)));
    const nodes = [...visited].sort().map((id): GraphNode => {
      if (!id.startsWith('external:')) return this.docNode(id);
      const url = id.slice('external:'.length);
      return { kind: 'external', id, url, label: firstLabel.get(url) ?? null };
    });
    return { nodes, links, truncated: false };
  }

  private hubs(limit = 20, after?: HubPosition): HubEntry[] {
    const rank = (a: HubEntry, b: HubEntry) =>
      b.count - a.count || compareNameBytes(a.documentPath, b.documentPath);
    const all = [...this.backward]
      .map(([documentPath, sources]) => ({
        documentPath,
        count: [...sources.values()].filter((edge) => !this.isAssetEmbed(edge)).length,
      }))
      .filter((hub) => hub.count > 0);
    const from =
      after === undefined || 'documentPath' in after
        ? after
        : {
            count: after.count,
            documentPath: all.find((hub) => after.isLast(hub.documentPath))?.documentPath,
          };
    if (from !== undefined && from.documentPath === undefined) throw new LinkListChangedError();
    return all
      .filter(
        (hub) =>
          from?.documentPath === undefined ||
          rank({ count: from.count, documentPath: from.documentPath }, hub) < 0,
      )
      .sort(rank)
      .slice(0, limit);
  }

  private orphans(names: readonly string[], mode: OrphanMode): string[] {
    const skillsWithReference = new Set<string>();
    for (const name of this.pages.keys()) {
      const parsed = parseSkillBundleDocAnyScope(name);
      if (parsed?.kind === 'reference') skillsWithReference.add(parsed.skillPath);
    }
    const structural = (name: string): boolean => {
      const parsed = parseSkillBundleDocAnyScope(name);
      if (!parsed || !this.pages.has(name)) return false;
      return parsed.kind === 'skill'
        ? skillsWithReference.has(name)
        : this.pages.has(parsed.skillPath);
    };
    return names
      .filter((name) => {
        const inbound = structural(name) || (this.backward.get(name)?.size ?? 0) > 0;
        const outbound = structural(name) || this.forwardTargets(name).size > 0;
        if (mode === 'incoming') return !inbound;
        if (mode === 'outgoing') return !outbound;
        return !inbound && !outbound;
      })
      .sort((a, b) => a.localeCompare(b));
  }

  private deadLinks(admitted: Iterable<string>, filter?: readonly string[]): DeadLinkEntry[] {
    const documents = createTargetNamespace('document', admitted);
    for (const name of this.pages.keys()) documents.add(name);
    const filePaths = [...this.files.values()].flatMap((paths) => [...paths]);
    const folders = addDocumentFolders(
      createTargetNamespace('folder', [...this.pages.keys(), ...filePaths].flatMap(parentFolders)),
      documents,
    );
    const sourceFilter = filter?.length ? new Set(filter) : null;
    return [...this.backward]
      .filter(([target, sources]) => {
        if (documents.resolve(target) !== undefined) return false;
        if (folders.resolve(target.replace(/\/+$/, '')) !== undefined) return false;
        return sourceFilter === null
          ? sources.size > 0
          : [...sources.keys()].some((s) => sourceFilter.has(s));
      })
      .map(([target, sources]) => ({
        target,
        sources: [...sources]
          .filter(([, edge]) => edge.rawWikiTarget !== true)
          .filter(
            ([, edge]) =>
              edge.sourceForm !== 'jsx' ||
              !isExcalidrawDocFile(target) ||
              !this.catalog.hasFile(target),
          )
          .filter(
            ([, edge]) =>
              edge.sourceForm !== 'wiki' ||
              resolveWikiLinkTargetIn(target, this.catalog) === undefined,
          )
          .filter(([source]) => sourceFilter === null || sourceFilter.has(source))
          .map(([source, edge]) => ({
            source,
            anchor: edge.anchor,
            snippet: edge.snippet,
            sourceForm: edge.sourceForm,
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

  private allTags(): TagSummaryEntry[] {
    const docsByTag = this.docsByTag();
    const names = [...docsByTag.keys()];
    const parents = new Set<string>();
    for (const name of names)
      for (let slash = name.indexOf('/'); slash > 0; slash = name.indexOf('/', slash + 1))
        parents.add(name.slice(0, slash));
    return [...docsByTag]
      .map(([name, docs]) => ({ name, count: docs.size, isLeaf: !parents.has(name) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private docsByTag(): Map<string, Set<string>> {
    const byTag = new Map<string, Set<string>>();
    for (const [name, page] of this.indexedSources())
      for (const tag of page.tags)
        for (const prefix of expandTagToHierarchy(tag)) addToBucket(byTag, prefix, name);
    return byTag;
  }

  private taggedDocuments(tag: string): TagDocMatch[] {
    return [...(this.docsByTag().get(tag) ?? [])]
      .map((documentPath) => ({
        documentPath,
        matchingTags: [
          ...tagsMatchingPrefix(new Set(this.pages.get(documentPath)?.tags ?? []), tag),
        ].sort((a, b) => a.localeCompare(b)),
      }))
      .sort((a, b) => a.documentPath.localeCompare(b.documentPath));
  }

  private port(): LinkGraphIndexPort {
    return {
      getBacklinks: async (name) => this.backlinks(name),
      getBacklinksPage: async (name, page) =>
        keysetRowsOf(this.backlinks(name), (row) => row.source, page),
      getUnindexedDocuments: async () => ({ pages: [], total: 0 }),
      getBacklinkCounts: async (names) =>
        Object.fromEntries(names.map((name) => [name, this.backlinkCount(name)])),
      getForwardLinkEntries: async (name) => this.forwardEntries(name),
      getLinkGraphNeighborhood: async (name, degrees) => this.neighborhood(name, degrees),
      getLinkGraph: async () => this.graph(),
      getHubs: async (limit, after) => this.hubs(limit, after),
      getOrphans: async (names, mode) => this.orphans(names, mode),
      getOrphansPage: async (mode, page) =>
        keysetRowsOf(this.orphans(this.listedNames(), mode), (path) => path, page),
      getDeadLinks: async (admitted, filter) => this.deadLinks(admitted, filter),
      getAllTags: async () => this.allTags(),
      getTagsPage: async (page) => keysetRowsOf(this.allTags(), (tag) => tag.name, page),
      getDocsForTagWithMatches: async (tag) => this.taggedDocuments(tag),
      getDocsForTagPage: async (tag, page) =>
        keysetRowsOf(this.taggedDocuments(tag), (row) => row.documentPath, page),
    };
  }
}
