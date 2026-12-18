import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type CauseData,
  listPublicApiProcedures,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import {
  type KnownForwardLinkEntry,
  type KnownLinkGraphSuccess,
  LINK_GRAPH_MAX_NODES,
} from '@inkeep/openknowledge-core/schemas/api';
import { type Context, implement, ORPCError, type ORPCErrorConstructorMapItem } from '@orpc/server';
import {
  BRAIN_OPENING_RETRY_AFTER_SECONDS,
  BrainOpenRefusal,
  type BrainOpenStage,
} from '../brain-open-refusal.ts';
import { requireEffectiveDocumentAuthority } from '../document-action-authority.ts';
import {
  InvalidLinkQueryError,
  LinkIndexBuildingError,
  LinkIndexUnavailableError,
  LinkListChangedError,
} from '../link-graph-errors.ts';
import type { LinkGraphApiReads, LinkGraphFocus, NamedRow } from '../link-graph-reads.ts';
import type { NamePage } from '../link-list-keyset.ts';
import type { DocRegistry } from '../storage/providers.ts';
import {
  type BrainAbandonedWorkOptions,
  type BrainAuthorizationOptions,
  type BrainRequestContext,
  brainAuthorization,
  brainHandlerOptions,
  brainOwnership,
  createBrainPublicApiHandler,
} from './brain-authorization.ts';
import type { BrainIdOptions } from './brain-id.ts';
import {
  logExpectedRefusalAtInfo,
  type PublicApiErrorFactories,
  type PublicApiFailure,
  withoutRetryAfter,
  withRetryAfter,
} from './handler.ts';
import { publicApiOperations } from './host.ts';
import {
  type LinkListRequest,
  linkListPager,
  type NameListRequest,
  nameListPager,
} from './link-list-pages.ts';
import { localV1Routes } from './local-v1-routes.ts';
import type { OperationContext } from './operations.ts';

export interface BrainLinkGraphPublicApiOptions
  extends BrainIdOptions,
    BrainAuthorizationOptions,
    BrainAbandonedWorkOptions {
  readonly links: LinkGraphApiReads | undefined;
  readonly registry: Pick<
    DocRegistry,
    'resolvePath' | 'resolveLinkedPath' | 'pathForId' | 'idForPath'
  >;
}

type LinkGraphErrors = PublicApiErrorFactories<
  'BAD_REQUEST' | 'NOT_FOUND' | 'SERVICE_UNAVAILABLE'
> & {
  readonly PRECONDITION_FAILED?: PublicApiErrorFactories<'PRECONDITION_FAILED'>['PRECONDITION_FAILED'];
  readonly DERIVED_INDEX_BUILDING: ORPCErrorConstructorMapItem<
    'DERIVED_INDEX_BUILDING',
    CauseData<'DERIVED_INDEX_BUILDING'>
  >;
};

const OPEN_REFUSAL_MESSAGE: Record<BrainOpenStage, string> = {
  checking:
    "OpenKnowledge is still checking this brain's files and has not read their links yet. Send the same request again in a few seconds.",
  applying:
    "OpenKnowledge is still saving changes sent while it checked this brain's files and has not read their links yet. Send the same request again in a few seconds.",
  failed:
    "OpenKnowledge's copy of this brain's files doesn't match them, so it cannot read this brain's links. The files on disk are unchanged.",
};

function refusalBehind(failure: PublicApiFailure<Context>): unknown {
  return failure.cause instanceof ORPCError ? failure.cause.cause : undefined;
}

const reportBuildingRefusal = logExpectedRefusalAtInfo(
  (failure) => refusalBehind(failure) instanceof LinkIndexBuildingError,
  'Public API link read refused while the link index builds',
);

const reportOpenRefusal = logExpectedRefusalAtInfo(
  (failure) => refusalBehind(failure) instanceof BrainOpenRefusal,
  'Public API link read refused while the project is not open',
);

function reportLinkFailure(failure: PublicApiFailure<Context>): void {
  if (refusalBehind(failure) instanceof BrainOpenRefusal) reportOpenRefusal(failure);
  else reportBuildingRefusal(failure);
}

function cappedGraph(graph: KnownLinkGraphSuccess): KnownLinkGraphSuccess {
  if (graph.nodes.length <= LINK_GRAPH_MAX_NODES) return graph;
  const nodes = graph.nodes.slice(0, LINK_GRAPH_MAX_NODES);
  const kept = new Set(nodes.map((node) => node.key));
  return {
    ...graph,
    nodes,
    links: graph.links.filter((link) => kept.has(link.from) && kept.has(link.to)),
    truncated: true,
  };
}

const COUNT_WALK_LIMIT = 500;

async function walkedCount<Row>(
  readAfter: (last: Row | undefined) => Promise<readonly Row[]>,
  listed: (row: Row) => boolean,
): Promise<number> {
  let count = 0;
  let after: Row | undefined;
  for (;;) {
    const rows = await readAfter(after);
    const kept = rows.slice(0, COUNT_WALK_LIMIT);
    count += kept.filter(listed).length;
    after = kept.at(-1);
    if (rows.length <= COUNT_WALK_LIMIT || after === undefined) return count;
  }
}

function nameWalkPage(last: { readonly name: string } | undefined): NamePage {
  return last === undefined
    ? { limit: COUNT_WALK_LIMIT }
    : { limit: COUNT_WALK_LIMIT, position: { after: last.name } };
}

function namedCount<Item>(
  read: (page: NamePage) => Promise<{ readonly items: readonly NamedRow<Item>[] }>,
): Promise<number> {
  return walkedCount<NamedRow<Item>>(
    async (last) => (await read(nameWalkPage(last))).items,
    (row) => row.item !== undefined,
  );
}

type HubRow = Awaited<ReturnType<LinkGraphApiReads['hubs']>>['items'][number];
type TagRow = Awaited<ReturnType<LinkGraphApiReads['tagsPage']>>['items'][number];

async function hubCount(links: LinkGraphApiReads): Promise<number> {
  const total = await links.hubCount?.();
  if (total !== undefined) return total;
  return walkedCount<HubRow>(
    async (last) =>
      (
        await links.hubs(
          COUNT_WALK_LIMIT + 1,
          last === undefined ? undefined : { count: last.count, documentPath: last.target },
        )
      ).items,
    () => true,
  );
}

async function withTotalCount<Answer extends object>(
  answer: Answer,
  includeTotalCount: boolean,
  totalCount: () => Promise<number>,
): Promise<Answer & { totalCount?: number }> {
  return includeTotalCount ? { ...answer, totalCount: await totalCount() } : answer;
}

function namedAnswer<Item>(
  pager: ReturnType<typeof nameListPager>,
  rows: readonly NamedRow<Item>[],
): { items: Item[]; nextCursor: string | null } {
  const page = pager.answer(rows, (row) => row.name);
  return {
    items: page.items.flatMap((row) => (row.item === undefined ? [] : [row.item])),
    nextCursor: page.nextCursor,
  };
}

export const DOCUMENT_LINK_OPERATION_IDS: readonly string[] = listPublicApiProcedures({
  forward: publicApiContract.brains.links.forward.list,
}).map((entry) => entry.route.operationId);

type LinkReadContext = Pick<OperationContext, 'resourceAccess' | 'actor'>;

export function createBrainLinkGraphPublicApi(options: BrainLinkGraphPublicApiOptions) {
  const os = implement(localV1Routes.links.contract).$context<BrainRequestContext>();
  const authorized = brainAuthorization(options, DOCUMENT_LINK_OPERATION_IDS);
  const api = os.use(authorized).use(brainOwnership(options));
  const read = async <T>(
    errors: LinkGraphErrors,
    run: (links: LinkGraphApiReads) => Promise<T>,
  ): Promise<T> => {
    const source = options.links;
    if (source === undefined)
      throw withoutRetryAfter(
        errors.SERVICE_UNAVAILABLE({ message: 'Link index is not configured.' }),
      );
    try {
      return await run(source);
    } catch (error) {
      if (error instanceof InvalidLinkQueryError)
        throw errors.BAD_REQUEST({ message: error.message, cause: error });
      if (error instanceof LinkListChangedError && errors.PRECONDITION_FAILED !== undefined)
        throw errors.PRECONDITION_FAILED({ message: error.message, cause: error });
      if (error instanceof LinkIndexBuildingError)
        throw withRetryAfter(
          errors.DERIVED_INDEX_BUILDING({
            message: error.message,
            cause: error,
            data: { retryAfterSeconds: error.building.retryAfterSeconds },
          }),
          String(error.building.retryAfterSeconds),
        );
      if (error instanceof LinkIndexUnavailableError) {
        const unavailable = errors.SERVICE_UNAVAILABLE({ message: error.message, cause: error });
        throw error.retryable ? unavailable : withoutRetryAfter(unavailable);
      }
      if (error instanceof BrainOpenRefusal) {
        const refused = errors.SERVICE_UNAVAILABLE({
          message: OPEN_REFUSAL_MESSAGE[error.stage],
          cause: error,
        });
        if (error.lasting) throw withoutRetryAfter(refused);
        throw withRetryAfter(refused, String(BRAIN_OPENING_RETRY_AFTER_SECONDS));
      }
      throw error;
    }
  };

  const documentNamed = (path: string): DocumentPath | undefined => {
    const real = options.registry.resolveLinkedPath?.(path) ?? path;
    const resolved = options.registry.resolvePath(path);
    return resolved.ok && options.registry.pathForId(resolved.id) === real
      ? resolved.path
      : undefined;
  };

  const documentAt = (errors: LinkGraphErrors, path: string): DocumentPath => {
    const name = documentNamed(path);
    if (name === undefined)
      throw errors.NOT_FOUND({
        message: `No document at ${path}. A folder, an asset or a deleted document is not a document.`,
      });
    return name;
  };

  const linkingDocumentAuthority = async (context: LinkReadContext, path: string) => {
    const access = context.resourceAccess;
    if (!access?.documentAccess) return undefined;
    return requireEffectiveDocumentAuthority(
      { ...access, documentAccess: access.documentAccess },
      context.actor.actionAccess,
      () => {
        const name = documentNamed(path);
        return {
          documentId:
            name === undefined || options.registry.resolveLinkedPath?.(path) !== undefined
              ? undefined
              : options.registry.idForPath(name),
          exists: name !== undefined,
        };
      },
      'can_view',
    );
  };

  const sharedWith = (
    context: LinkReadContext,
    authority: Awaited<ReturnType<typeof linkingDocumentAuthority>>,
  ) => {
    if (authority === undefined || authority.brainWide) return undefined;
    const access = context.resourceAccess;
    const granted = access?.scope === 'documents' ? access.grantedDocumentIds : undefined;
    return (entry: KnownForwardLinkEntry): boolean => {
      if (entry.kind === 'external') return true;
      if (entry.kind !== 'document') return false;
      const target = documentNamed(entry.path);
      const id = target === undefined ? undefined : options.registry.idForPath(target);
      return id !== undefined && granted?.has(id) === true;
    };
  };

  const liveDocuments = (paths: readonly string[]): ReadonlyMap<string, string> => {
    const named = new Map<string, string>();
    for (const path of paths) {
      const name = documentNamed(path);
      if (name !== undefined) named.set(path, name);
    }
    return named;
  };

  const countsByPath = async (links: LinkGraphApiReads, paths: readonly string[]) => {
    const named = liveDocuments(paths);
    const { counts } = await links.backlinkCounts([...new Set(named.values())]);
    return {
      counts: Object.fromEntries(
        [...named].flatMap(([path, name]) => {
          const count = counts[name];
          return count === undefined ? [] : [[path, count]];
        }),
      ),
    };
  };

  const graphFocus = (
    errors: LinkGraphErrors,
    input: { readonly path?: string; readonly degrees?: number },
  ): LinkGraphFocus => {
    if (input.path === undefined && input.degrees === undefined) return {};
    if (input.path === undefined || input.degrees === undefined)
      throw errors.BAD_REQUEST({ message: 'Pass path and degrees together, or neither.' });
    return { documentPath: documentAt(errors, input.path), degrees: input.degrees };
  };

  const page = (
    input: { readonly cursor?: string; readonly limit: number },
    list: LinkListRequest['list'],
    scope?: unknown,
  ) =>
    linkListPager({
      list,
      scope: [options.projectId, scope],
      cursor: input.cursor,
      limit: input.limit,
    });

  const named = (
    input: { readonly cursor?: string; readonly limit: number },
    list: NameListRequest['list'],
    scope?: unknown,
  ) =>
    nameListPager({
      list,
      scope: [options.projectId, scope],
      cursor: input.cursor,
      limit: input.limit,
    });

  const router = os.router({
    brains: {
      links: {
        backlinks: {
          list: api.brains.links.backlinks.list.handler(({ input, errors }) =>
            read(errors, async (links) => {
              const documentPath = documentAt(errors, input.path);
              const pager = named(input, 'backlinks', documentPath);
              const { items, ...answer } = await links.backlinksPage(documentPath, pager.page);
              return withTotalCount(
                { ...answer, ...namedAnswer(pager, items) },
                input.includeTotalCount,
                async () =>
                  (await links.backlinkCount?.(documentPath)) ??
                  namedCount((page) => links.backlinksPage(documentPath, page)),
              );
            }),
          ),
        },
        backlinkCounts: {
          get: api.brains.links.backlinkCounts.get.handler(({ input, errors }) =>
            read(errors, (links) => countsByPath(links, input.paths)),
          ),
        },
        forward: {
          list: api.brains.links.forward.list.handler(({ input, errors, context }) =>
            read(errors, async (links) => {
              const authority = await linkingDocumentAuthority(context, input.path);
              const documentPath = documentAt(errors, input.path);
              const shared = sharedWith(context, authority);
              const pager = page(input, 'forward', documentPath);
              const first = pager.position === undefined && shared === undefined;
              const {
                items: linked,
                assets,
                ...answer
              } = await links.forwardLinks(documentPath, {
                assets: first,
                ...(input.includeSourceLinks ? { references: true } : {}),
              });
              const items = shared === undefined ? linked : linked.filter(shared);
              authority?.assertCurrent();
              return {
                ...answer,
                ...pager.page(items, (entry) =>
                  entry.kind === 'external'
                    ? { rank: 1, name: entry.url }
                    : { rank: 0, name: entry.target },
                ),
                ...(input.includeTotalCount ? { totalCount: items.length } : {}),
                ...(first && assets !== undefined ? { assets } : {}),
              };
            }),
          ),
        },
        graph: {
          get: api.brains.links.graph.get.handler(({ input, errors }) =>
            read(errors, async (links) =>
              cappedGraph(await links.graph(graphFocus(errors, input))),
            ),
          ),
        },
        dead: {
          list: api.brains.links.dead.list.handler(({ input, errors }) =>
            read(errors, async (links) => {
              const sources = input.body?.sourcePaths?.map((path) => documentAt(errors, path));
              const pager = page(
                input.query,
                'dead',
                sources === undefined ? undefined : [...new Set(sources)].sort(),
              );
              const { items } = await links.deadLinks(sources);
              return {
                ...pager.page(items, (entry) => ({
                  rank: entry.sources.length,
                  name: entry.target,
                })),
                ...(input.query.includeTotalCount ? { totalCount: items.length } : {}),
              };
            }),
          ),
        },
        orphans: {
          list: api.brains.links.orphans.list.handler(({ input, errors }) =>
            read(errors, async (links) => {
              const pager = named(input, 'orphans', input.mode);
              const { items } = await links.orphansPage(input.mode, pager.page);
              return withTotalCount(
                namedAnswer(pager, items),
                input.includeTotalCount,
                async () =>
                  (await links.orphanCount?.(input.mode)) ??
                  namedCount((page) => links.orphansPage(input.mode, page)),
              );
            }),
          ),
        },
        hubs: {
          list: api.brains.links.hubs.list.handler(({ input, errors }) =>
            read(errors, async (links) => {
              const pager = page(input, 'hubs');
              const after = pager.position;
              const { items } = await links.hubs(
                input.limit + 1,
                after === undefined
                  ? undefined
                  : after.digest === undefined
                    ? { count: after.rank, documentPath: after.name }
                    : { count: after.rank, prefix: after.name, isLast: pager.isLast },
              );
              return withTotalCount(
                pager.answer(items, (entry) => ({ rank: entry.count, name: entry.target })),
                input.includeTotalCount,
                () => hubCount(links),
              );
            }),
          ),
        },
      },
      tags: {
        list: api.brains.tags.list.handler(({ input, errors }) =>
          read(errors, async (links) => {
            const pager = named(input, 'tags');
            const { items } = await links.tagsPage(pager.page);
            return withTotalCount(
              pager.answer(items, (entry) => entry.name),
              input.includeTotalCount,
              async () =>
                (await links.tagCount?.()) ??
                walkedCount<TagRow>(
                  async (last) => (await links.tagsPage(nameWalkPage(last))).items,
                  () => true,
                ),
            );
          }),
        ),
        documents: {
          list: api.brains.tags.documents.list.handler(({ input, errors }) =>
            read(errors, async (links) => {
              const pager = named(input, 'tagged', input.name);
              const { items, ...answer } = await links.taggedDocumentsPage(input.name, pager.page);
              return withTotalCount(
                { ...answer, ...namedAnswer(pager, items) },
                input.includeTotalCount,
                async () =>
                  (await links.taggedDocumentCount?.(input.name)) ??
                  namedCount((page) => links.taggedDocumentsPage(input.name, page)),
              );
            }),
          ),
        },
      },
    },
  });
  const handler = createBrainPublicApiHandler(router, authorized, {
    ...brainHandlerOptions(options),
    onFailure: reportLinkFailure,
  });
  return publicApiOperations(handler);
}
