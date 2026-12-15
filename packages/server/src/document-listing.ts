import {
  DOCUMENT_TITLE_MAX_LENGTH,
  epochMillisToIso,
  formatDocumentVersion,
} from '@inkeep/openknowledge-core';
import { fileNameTitle } from '@inkeep/openknowledge-core/constants/doc-extensions';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DocumentItem, DocumentType } from '@inkeep/openknowledge-core/schemas/api';
import { isSupportedDocFile } from './doc-extensions.ts';
import { type DocId, parseDocId } from './storage/doc-id.ts';
import type { DocumentCorpusReadService } from './storage/document-corpus-read-service.ts';
import type {
  DocRegistry,
  DocumentFacts,
  StoredHeadStat,
  StoredHeadVersion,
} from './storage/providers.ts';

export interface ListedPageIdentity {
  readonly title: string;
  readonly icon?: string;
  readonly size?: number;
  readonly isCurrent?: () => boolean;
}

interface ResolvedPageIdentity extends ListedPageIdentity {
  readonly markListed?: () => void;
}

function pageIdentity(
  path: DocumentPath,
  stat: StoredHeadStat | undefined,
  fallback: ListedPageIdentity | undefined,
): ListedPageIdentity {
  const declared = fallback ?? stat;
  const title = (declared?.title ?? fileNameTitle(path)).slice(0, DOCUMENT_TITLE_MAX_LENGTH);
  return declared?.icon === undefined ? { title } : { title, icon: declared.icon };
}

export interface DocumentItemReaderOptions {
  readonly registry: Pick<DocRegistry, 'catalogSnapshot' | 'idForPath' | 'recordedTimes'> &
    Partial<Pick<DocRegistry, 'pathForId' | 'documentFacts'>>;
  readonly stats?: Pick<DocumentCorpusReadService, 'statStoredHeads'>;
  readonly pageIdentityFallback?: (
    paths: readonly DocumentPath[],
  ) => Promise<ReadonlyMap<DocumentPath, ListedPageIdentity>>;
  readonly resolveLaggingPageIdentity?: (
    facts: DocumentItemFacts,
    version: StoredHeadVersion,
    identity: ListedPageIdentity,
  ) => ResolvedPageIdentity | 'refresh' | undefined;
}

export type KnownDocumentItem = Omit<DocumentItem, 'documentType' | 'brainId'> & {
  readonly documentType: DocumentType;
};

export type DocumentItemReader = (path: DocumentPath) => Promise<KnownDocumentItem | undefined>;

export type BrainDocumentItem = KnownDocumentItem & { readonly brainId: string };

export type BrainDocumentItemReader = (
  path: DocumentPath,
) => Promise<BrainDocumentItem | undefined>;

export function brainDocumentItemReader(
  read: DocumentItemReader,
  brainId: string,
): BrainDocumentItemReader {
  return async (path) => {
    const item = await read(path);
    return item === undefined ? undefined : { ...item, brainId };
  };
}

export type BrainDocumentByIdReader = (id: DocId) => Promise<BrainDocumentItem | undefined>;

export function brainDocumentByIdReader(
  read: DocumentItemReader,
  registry: Pick<DocRegistry, 'pathForId'>,
  brainId: string,
): BrainDocumentByIdReader {
  const documentItem = brainDocumentItemReader(read, brainId);
  return async (id) => {
    const path = registry.pathForId(id);
    return path === undefined ? undefined : documentItem(path);
  };
}

function documentFactsOf(
  registry: DocumentItemReaderOptions['registry'],
  id: DocId,
): DocumentFacts | undefined {
  const recorded = registry.documentFacts?.(id);
  if (recorded !== undefined) return recorded;
  const entry = registry.catalogSnapshot?.().find((listed) => listed.id === id);
  const path = registry.pathForId?.(id) ?? entry?.path;
  if (path === undefined) return undefined;
  const createdAt = registry.recordedTimes().documents.get(path);
  return {
    path,
    executable: entry?.executable === true,
    ...(createdAt === undefined ? {} : { createdAt }),
  };
}

export interface DocumentItemFacts {
  readonly id: DocId;
  readonly path: DocumentPath;
  readonly executable: boolean;
  readonly createdAt: number;
}

export function documentItemOf(
  facts: DocumentItemFacts,
  stat: StoredHeadStat | undefined,
  fallback: ListedPageIdentity | undefined,
): KnownDocumentItem {
  const created = epochMillisToIso(facts.createdAt);
  return {
    kind: 'document',
    id: facts.id,
    path: facts.path,
    title: pageIdentity(facts.path, stat, fallback).title,
    documentType: isSupportedDocFile(facts.path) ? 'markdown' : 'text',
    size: fallback?.size ?? stat?.size ?? 0,
    version: formatDocumentVersion(stat?.version?.epoch ?? '0', stat?.version?.seq ?? 0),
    executable: facts.executable,
    createdAt: created,
    updatedAt:
      stat === undefined || stat.modifiedAt === 0 ? created : epochMillisToIso(stat.modifiedAt),
  };
}

export async function documentItemsOf(
  options: Pick<
    DocumentItemReaderOptions,
    'stats' | 'pageIdentityFallback' | 'resolveLaggingPageIdentity'
  >,
  facts: readonly DocumentItemFacts[],
): Promise<KnownDocumentItem[]> {
  if (facts.length === 0) return [];
  const paths = facts.map((fact) => fact.path);
  const stats = await options.stats?.statStoredHeads(paths);
  const lagging = paths.filter((path) => stats?.get(path)?.lagging === true);
  const fallbacks =
    lagging.length === 0 ? undefined : await options.pageIdentityFallback?.(lagging);
  const resolve = (
    fact: DocumentItemFacts,
    stat: StoredHeadStat | undefined,
    fallback: ListedPageIdentity | undefined,
  ): ResolvedPageIdentity | 'refresh' | undefined =>
    fallback !== undefined && stat?.version !== undefined && options.resolveLaggingPageIdentity
      ? options.resolveLaggingPageIdentity(fact, stat.version, fallback)
      : fallback;
  const resolved = facts.map((fact) => {
    const stat = stats?.get(fact.path);
    const fallback = fallbacks?.get(fact.path);
    return { fact, stat, fallback, identity: resolve(fact, stat, fallback) };
  });
  const refreshPaths = resolved.flatMap(({ fact, identity }) =>
    identity === 'refresh' ? [fact.path] : [],
  );
  const item = (
    fact: DocumentItemFacts,
    stat: StoredHeadStat | undefined,
    identity: ResolvedPageIdentity | 'refresh' | undefined,
  ) => {
    const selected = identity === 'refresh' ? undefined : identity;
    selected?.markListed?.();
    return documentItemOf(fact, stat, selected);
  };
  if (refreshPaths.length === 0) {
    return resolved.map(({ fact, stat, identity }) => item(fact, stat, identity));
  }
  const freshFallbacks = await options.pageIdentityFallback?.(refreshPaths);
  const freshStats = await options.stats?.statStoredHeads(paths);
  return resolved.map(({ fact, stat, fallback, identity }) => {
    const currentStat = freshStats?.get(fact.path) ?? stat;
    const sample = identity === 'refresh' ? freshFallbacks?.get(fact.path) : fallback;
    return item(fact, currentStat, resolve(fact, currentStat, sample));
  });
}

function itemFactsOf(
  registry: DocumentItemReaderOptions['registry'],
  id: DocId,
): DocumentItemFacts | undefined {
  const facts = documentFactsOf(registry, id);
  return facts?.createdAt === undefined
    ? undefined
    : {
        id,
        path: facts.path,
        executable: facts.executable,
        createdAt: facts.createdAt,
      };
}

export function createDocumentItemReader(options: DocumentItemReaderOptions): DocumentItemReader {
  return async (path) => {
    const id = options.registry.idForPath(path);
    const facts = id === undefined ? undefined : itemFactsOf(options.registry, id);
    if (facts === undefined) return undefined;
    const [item] = await documentItemsOf(options, [facts]);
    return item;
  };
}

export type DocumentItemsByIdReader = (
  ids: readonly DocId[],
) => Promise<ReadonlyMap<string, KnownDocumentItem>>;

export type BrainDocumentItemsByIdReader = (
  ids: readonly string[],
) => Promise<ReadonlyMap<string, BrainDocumentItem>>;

export function createDocumentItemsByIdReader(
  options: DocumentItemReaderOptions & {
    readonly registry: DocumentItemReaderOptions['registry'] & Pick<DocRegistry, 'pathForId'>;
  },
): DocumentItemsByIdReader {
  return async (ids) => {
    const facts = ids.flatMap((id) => {
      const item = itemFactsOf(options.registry, id);
      return item === undefined ? [] : [item];
    });
    const items = await documentItemsOf(options, facts);
    return new Map(items.map((item) => [item.id, item]));
  };
}

export function brainDocumentItemsByIdReader(
  read: DocumentItemsByIdReader,
  brainId: string,
): BrainDocumentItemsByIdReader {
  return async (ids) => {
    const items = await read(ids.map(parseDocId));
    return new Map([...items].map(([id, item]) => [id, { ...item, brainId }]));
  };
}

export function pageExistsIn(
  registry: Pick<DocRegistry, 'idForPath'> & Partial<Pick<DocRegistry, 'resolveDocSpelling'>>,
): (pagePath: string) => boolean {
  return (pagePath) => {
    const path = storedDocumentPath(pagePath);
    return registry.idForPath(registry.resolveDocSpelling?.(path) ?? path) !== undefined;
  };
}
