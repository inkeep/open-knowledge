import type { OrphanMode } from '@inkeep/openknowledge-core';
import type {
  BacklinkCountsSuccess,
  BacklinksSuccess,
  DeadLinksSuccess,
  KnownForwardLinkEntry,
  KnownForwardLinksSuccess,
  KnownHubEntry,
  KnownHubsSuccess,
  KnownLinkGraphNode,
  KnownLinkGraphSuccess,
  OrphansSuccess,
  TagsForNameSuccess,
  TagsListSuccess,
} from '@inkeep/openknowledge-core/schemas/api';
import {
  isDerivedDocumentIndexClosedError,
  isLocalTargetIndexNotReadyError,
} from './derived-index-errors.ts';
import { InvalidLinkQueryError, LinkIndexUnavailableError } from './link-graph-errors.ts';
import {
  type BacklinkEntry,
  type DeadLinkEntry,
  type ForwardLinkEntry,
  type GraphNode,
  type HubEntry,
  type HubPosition,
  parseSkillBundleDocAnyScope,
} from './link-graph-index.ts';
import type { NamePage } from './link-list-keyset.ts';
import { toForwardLinkAssets } from './local-target-assessment.ts';
import type { LocalTargetSourceAssessments } from './local-target-index.ts';
import type { FrontmatterMetadata } from './page-identity.ts';
import { isInternalBundleSkillName } from './skill-bundles.ts';
import type { UnindexedDocuments } from './stored-link-graph.ts';
import type { TagDocMatch, TagSummaryEntry } from './tag-catalog.ts';

export const LINK_VIEW_CHANNELS = ['backlinks', 'graph', 'tags'] as const;

const NO_UNINDEXED_DOCUMENTS: UnindexedDocuments = { pages: [], total: 0 };

export type LinkGraphFocus =
  | { readonly documentPath: string; readonly degrees: number }
  | { readonly documentPath?: never; readonly degrees?: never };

type WholeList<Page> = { [Key in keyof Page as Key extends 'nextCursor' ? never : Key]: Page[Key] };

export interface NamedRow<Item> {
  readonly name: string;
  readonly item: Item | undefined;
}

type NamedPage<Page extends { readonly items: readonly unknown[] }> = {
  [Key in keyof Page as Key extends 'nextCursor' | 'items' ? never : Key]: Page[Key];
} & { readonly items: readonly NamedRow<Page['items'][number]>[] };

export interface LinkGraphReads extends LinkGraphApiReads {
  hasBacklinks(documentPath: string): Promise<boolean>;
  backlinkPaths(documentPath: string): Promise<string[]>;
}

export interface LinkGraphApiReads {
  backlinks(
    documentPath: string,
    options?: { readonly unindexed?: boolean },
  ): Promise<WholeList<BacklinksSuccess>>;
  backlinksPage(documentPath: string, page: NamePage): Promise<NamedPage<BacklinksSuccess>>;
  backlinkCounts(documentPaths: readonly string[]): Promise<BacklinkCountsSuccess>;
  backlinkCount?(documentPath: string): Promise<number | undefined>;
  forwardLinks(
    documentPath: string,
    options?: { readonly assets?: boolean; readonly references?: boolean },
  ): Promise<WholeList<KnownForwardLinksSuccess>>;
  graph(focus: LinkGraphFocus): Promise<KnownLinkGraphSuccess>;
  deadLinks(sourceNames: readonly string[] | undefined): Promise<WholeList<DeadLinksSuccess>>;
  orphans(mode: OrphanMode): Promise<WholeList<OrphansSuccess>>;
  orphanCount?(mode: OrphanMode): Promise<number | undefined>;
  orphansPage(mode: OrphanMode, page: NamePage): Promise<NamedPage<OrphansSuccess>>;
  hubs(limit: number, after?: HubPosition): Promise<WholeList<KnownHubsSuccess>>;
  hubCount?(): Promise<number | undefined>;
  tags(): Promise<WholeList<TagsListSuccess>>;
  tagCount?(): Promise<number | undefined>;
  tagsPage(page: NamePage): Promise<WholeList<TagsListSuccess>>;
  taggedDocuments(name: string): Promise<WholeList<TagsForNameSuccess>>;
  taggedDocumentCount?(name: string): Promise<number | undefined>;
  taggedDocumentsPage(name: string, page: NamePage): Promise<NamedPage<TagsForNameSuccess>>;
}

export interface LinkGraph {
  readonly nodes: GraphNode[];
  readonly links: { source: string; target: string }[];
  readonly truncated: boolean;
}

export interface LinkGraphIndexPort {
  readonly hasBacklinks?: (documentName: string) => Promise<boolean | undefined>;
  readonly getBacklinkPaths?: (documentName: string) => Promise<string[] | undefined>;
  readonly getBacklinks: (documentName: string) => Promise<BacklinkEntry[]>;
  readonly getBacklinksPage: (documentName: string, page: NamePage) => Promise<BacklinkEntry[]>;
  readonly getBacklinkCounts: (documentNames: readonly string[]) => Promise<Record<string, number>>;
  readonly getUnindexedDocuments: () => Promise<UnindexedDocuments>;
  readonly getForwardLinkEntries: (
    documentName: string,
    options?: { readonly references?: boolean },
  ) => Promise<ForwardLinkEntry[]>;
  readonly getLinkGraphNeighborhood: (documentName: string, degrees: number) => Promise<LinkGraph>;
  readonly getLinkGraph: () => Promise<LinkGraph>;
  readonly getHubs: (limit?: number, after?: HubPosition) => Promise<HubEntry[]>;
  readonly getOrphans: (documentNames: string[], mode: OrphanMode) => Promise<string[]>;
  readonly getOrphansPage: (mode: OrphanMode, page: NamePage) => Promise<string[]>;
  readonly getDeadLinks: (
    admittedDocuments: Iterable<string>,
    sourceDocumentNames?: readonly string[],
  ) => Promise<DeadLinkEntry[]>;
  readonly getAllTags: () => Promise<TagSummaryEntry[]>;
  readonly getTagsPage: (page: NamePage) => Promise<TagSummaryEntry[]>;
  readonly getDocsForTagWithMatches: (tag: string) => Promise<TagDocMatch[]>;
  readonly getDocsForTagPage: (tag: string, page: NamePage) => Promise<TagDocMatch[]>;
  readonly getLocalTargetAssessmentsForSources?: (
    sourceDocumentNames?: readonly string[],
  ) => Promise<readonly LocalTargetSourceAssessments[]>;
  readonly localTargetIdOf?: (path: string) => string | undefined;
}

export interface LinkedPage {
  readonly id: string;
  readonly path: string;
  readonly title: string;
  readonly metadata: FrontmatterMetadata;
}

export interface LinkGraphReadDeps {
  linkIndex: LinkGraphIndexPort | undefined;
  published?: (documentPath: string) => boolean;
  listPaths: () => Iterable<string> | Promise<Iterable<string>>;
  isSafePath: (documentPath: string) => boolean;
  pageOf: (documentPath: string) => LinkedPage | undefined;
  folderOf: (target: string) => string | undefined;
  resolveAlias: (documentPath: string) => string;
}

type LinkTarget =
  | { readonly kind: 'resolved'; readonly target: string; readonly page: LinkedPage }
  | { readonly kind: 'folder'; readonly target: string; readonly path: string }
  | { readonly kind: 'missing'; readonly target: string };

function byPath(a: { readonly path: string }, b: { readonly path: string }): number {
  return a.path.localeCompare(b.path);
}

function managedSkill(documentPath: string): boolean {
  const bundle = parseSkillBundleDocAnyScope(documentPath);
  return bundle !== null && isInternalBundleSkillName(bundle.name);
}

export function createLinkGraphReads(deps: LinkGraphReadDeps): LinkGraphReads {
  const { linkIndex, published, listPaths, isSafePath, pageOf, folderOf, resolveAlias } = deps;

  const publishedPath = (documentPath: string): string => {
    if (published?.(documentPath) === false)
      throw new LinkIndexUnavailableError(
        'Link index is waiting for a document change to settle.',
        true,
      );
    return documentPath;
  };

  const validPath = (documentPath: string, field = 'documentPath'): string => {
    if (!isSafePath(documentPath)) throw new InvalidLinkQueryError(`Invalid ${field}.`);
    return documentPath;
  };

  const safePath = (documentPath: string, field = 'documentPath'): string =>
    publishedPath(validPath(documentPath, field));

  const fromIndex = async <T>(read: (index: LinkGraphIndexPort) => Promise<T>): Promise<T> => {
    if (!linkIndex) throw new LinkIndexUnavailableError('Link index is not configured.', false);
    try {
      return await read(linkIndex);
    } catch (error) {
      if (isDerivedDocumentIndexClosedError(error))
        throw new LinkIndexUnavailableError('Link index is shutting down.', true, {
          cause: error,
        });
      throw error;
    }
  };

  const documentRows = (names: Iterable<string>) =>
    [...names]
      .flatMap((name) => {
        const page = pageOf(name);
        return page === undefined ? [] : [{ id: page.id, path: page.path, title: page.title }];
      })
      .sort(byPath);

  const linkTarget = (target: string, resolved = true): LinkTarget => {
    const page = resolved ? pageOf(target) : undefined;
    if (page !== undefined) return { kind: 'resolved', target, page };
    const folder = folderOf(target);
    if (folder !== undefined) return { kind: 'folder', target, path: folder };
    return { kind: 'missing', target };
  };

  const forwardRow = (entry: ForwardLinkEntry): KnownForwardLinkEntry => {
    if (entry.kind === 'external')
      return { kind: 'external', url: entry.url, title: entry.label ?? entry.url };
    const target = linkTarget(entry.target, entry.resolved);
    switch (target.kind) {
      case 'resolved':
        return {
          kind: 'document',
          target: target.target,
          id: target.page.id,
          path: target.page.path,
          title: target.page.title,
          anchor: entry.anchor,
          ...(entry.references === undefined ? {} : { sourceLinks: entry.references }),
        };
      case 'folder':
        return { kind: 'folder', target: target.target, path: target.path };
      case 'missing':
        return { kind: 'missing_document', target: target.target, anchor: entry.anchor };
    }
  };

  const graphNode = (node: GraphNode): KnownLinkGraphNode => {
    if (node.kind === 'external')
      return { key: node.id, kind: 'external', url: node.url, title: node.label ?? node.url };
    const target = linkTarget(node.documentPath);
    switch (target.kind) {
      case 'resolved':
        return {
          key: node.id,
          kind: 'document',
          target: target.target,
          id: target.page.id,
          path: target.page.path,
          title: target.page.title,
          anchor: node.anchor ?? null,
          cluster: target.page.metadata.cluster ?? null,
          category: target.page.metadata.category ?? null,
          tags: target.page.metadata.tags ?? [],
          managed: managedSkill(node.documentPath),
        };
      case 'folder':
        return { key: node.id, kind: 'folder', target: target.target, path: target.path };
      case 'missing':
        return { key: node.id, kind: 'missing_document', target: target.target };
    }
  };

  const hubRow = (hub: HubEntry): KnownHubEntry => {
    const target = linkTarget(hub.documentPath);
    switch (target.kind) {
      case 'resolved':
        return {
          kind: 'document',
          target: target.target,
          id: target.page.id,
          path: target.page.path,
          title: target.page.title,
          count: hub.count,
        };
      case 'folder':
        return { kind: 'folder', target: target.target, path: target.path, count: hub.count };
      case 'missing':
        return { kind: 'missing_document', target: target.target, count: hub.count };
    }
  };

  const forwardAssets = async (index: LinkGraphIndexPort, documentPath: string) => {
    try {
      const sources = await index.getLocalTargetAssessmentsForSources?.([documentPath]);
      if (sources === undefined) return undefined;
      return toForwardLinkAssets(
        sources.flatMap((entry) => entry.assessments),
        (path) => index.localTargetIdOf?.(path),
      );
    } catch (error) {
      if (isLocalTargetIndexNotReadyError(error)) return undefined;
      throw error;
    }
  };

  const documentRow = (name: string) => {
    const page = pageOf(name);
    return page === undefined ? undefined : { id: page.id, path: page.path, title: page.title };
  };

  const backlinksOf = <Entry, Row>(
    raw: string,
    unindexedRead: boolean,
    read: (index: LinkGraphIndexPort, documentPath: string) => Promise<Entry[]>,
    rows: (entries: readonly Entry[]) => Row[],
  ) =>
    fromIndex(async (index) => {
      const documentPath = safePath(raw);
      const unindexed = unindexedRead
        ? await index.getUnindexedDocuments()
        : NO_UNINDEXED_DOCUMENTS;
      return {
        items: rows(await read(index, documentPath)),
        unindexedDocuments: unindexed.pages.map((page) => ({ id: page.docId, path: page.path })),
        unindexedDocumentCount: unindexed.total,
      };
    });

  const backlinkItem = (entry: BacklinkEntry) => {
    const row = documentRow(entry.source);
    return row === undefined ? undefined : { ...row, anchor: entry.anchor };
  };

  const taggedItem = ({ documentPath, matchingTags }: TagDocMatch) => {
    const row = documentRow(documentPath);
    return row === undefined ? undefined : { ...row, matchingTags };
  };

  return {
    hasBacklinks: (raw) =>
      fromIndex(async (index) => {
        const path = safePath(raw);
        return (
          (await index.hasBacklinks?.(path)) ??
          (await index.getBacklinks(path)).some((entry) => pageOf(entry.source) !== undefined)
        );
      }),

    backlinkPaths: (raw) =>
      fromIndex(async (index) => {
        const path = safePath(raw);
        const paths = await index.getBacklinkPaths?.(path);
        if (paths !== undefined) return paths;
        return (await index.getBacklinks(path)).flatMap(({ source }) => {
          const page = pageOf(source);
          return page === undefined ? [] : [page.path];
        });
      }),

    backlinks: (raw, options) =>
      backlinksOf(
        raw,
        options?.unindexed !== false,
        (index, documentPath) => index.getBacklinks(documentPath),
        (entries) =>
          entries.flatMap((entry) => {
            const item = backlinkItem(entry);
            return item === undefined ? [] : [item];
          }),
      ),

    backlinksPage: (raw, page) =>
      backlinksOf(
        raw,
        true,
        (index, documentPath) => index.getBacklinksPage(documentPath, page),
        (entries) => entries.map((entry) => ({ name: entry.source, item: backlinkItem(entry) })),
      ),

    backlinkCounts: (raw) =>
      fromIndex(async (index) => {
        const documentPaths = raw
          .map((documentPath) => documentPath.trim())
          .filter(
            (documentPath) =>
              documentPath && isSafePath(documentPath) && published?.(documentPath) !== false,
          );
        return { counts: await index.getBacklinkCounts(documentPaths) };
      }),

    forwardLinks: (raw, options) =>
      fromIndex(async (index) => {
        const documentPath = safePath(raw);
        const items = (await index.getForwardLinkEntries(documentPath, options)).map(forwardRow);
        if (options?.assets === false) return { items };
        const assets = await forwardAssets(index, documentPath);
        return { items, ...(assets === undefined ? {} : { assets }) };
      }),

    graph: (focus) =>
      fromIndex(async (index) => {
        const { nodes, links, truncated } =
          focus.documentPath === undefined
            ? await index.getLinkGraph()
            : await index.getLinkGraphNeighborhood(safePath(focus.documentPath), focus.degrees);
        return {
          nodes: nodes.map(graphNode),
          links: links.map((link) => ({ from: link.source, to: link.target })),
          truncated,
        };
      }),

    deadLinks: (sourceNames) =>
      fromIndex(async (index) => {
        const filter =
          sourceNames === undefined
            ? undefined
            : [
                ...new Set(
                  sourceNames.flatMap((documentPath) => {
                    if (!isSafePath(documentPath))
                      throw new InvalidLinkQueryError('Invalid sourcePaths.');
                    return published?.(documentPath) === false ? [] : [resolveAlias(documentPath)];
                  }),
                ),
              ];
        if (filter !== undefined && filter.length === 0) return { items: [] };
        const deadLinks = await index.getDeadLinks(await listPaths(), filter);
        return {
          items: deadLinks.map((entry) => ({
            target: entry.target,
            sources: documentRows(entry.sources.map((source) => source.source)),
          })),
        };
      }),

    orphans: (mode) =>
      fromIndex(async (index) => ({
        items: documentRows(await index.getOrphans([...(await listPaths())], mode)),
      })),

    orphansPage: (mode, page) =>
      fromIndex(async (index) => ({
        items: (await index.getOrphansPage(mode, page)).map((path) => ({
          name: path,
          item: documentRow(path),
        })),
      })),

    hubs: (limit, after) =>
      fromIndex(async (index) => ({ items: (await index.getHubs(limit, after)).map(hubRow) })),

    tags: () => fromIndex(async (index) => ({ items: await index.getAllTags() })),

    tagsPage: (page) => fromIndex(async (index) => ({ items: await index.getTagsPage(page) })),

    taggedDocuments: (name) =>
      fromIndex(async (index) => ({
        items: (await index.getDocsForTagWithMatches(name))
          .flatMap((match) => {
            const item = taggedItem(match);
            return item === undefined ? [] : [item];
          })
          .sort(byPath),
      })),

    taggedDocumentsPage: (name, page) =>
      fromIndex(async (index) => ({
        items: (await index.getDocsForTagPage(name, page)).map((entry) => ({
          name: entry.documentPath,
          item: taggedItem(entry),
        })),
      })),
  };
}
