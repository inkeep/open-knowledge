import { clearSignedOutAccount } from '@inkeep/openknowledge-core/cloud-constants';
import { brainKey, identityOf } from '@inkeep/openknowledge-core/names';
import type { DerivedViewChannel } from '@inkeep/openknowledge-core/schemas/cc1';
import {
  type Query,
  type QueryKey,
  queryOptions,
  type UseQueryResult,
  useQuery,
} from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import type { z } from 'zod';
import {
  forgetCachedCommentThreadLists,
  forgetEveryCachedCommentThreadList,
} from '@/comments/comment-thread-list-cache';
import { currentAccountSession } from '../account-session';
import { brainDirectoryScope, subscribeBrainDirectoryScope } from '../brain-directory-scope';
import { endLocalDiagnosticRecordingForPage } from '../local-diagnostics/recorder';
import { refetchOnReturn } from '../return-refresh';
import { accountWhoseSessionEnds, pageAccountForStorage, pageBrain } from '../storage-scope';
import {
  bindPersistedWrite,
  type PersistableScope,
  type PersistedEntry,
  type PersistedParam,
  persistedEntry,
  purgePersistedAccountData,
  readPersisted,
} from './persisted-resources';
import { type QueryAnswer, queryClient, refreshReads } from './query-client';
import {
  accountRoot,
  DEVICE_ROOT,
  endAccountRoots,
  type SessionAnswerAtSignOut,
} from './query-roots';
import { readAgain } from './read-again';
import { ResourceError } from './resource-error';
import type { V1Source } from './sources';

type ResourceScope = 'app' | PersistableScope;
export type ResourceParam = PersistedParam;

export const seconds = (count: number): number => count * 1_000;
export const days = (count: number): number => count * 86_400_000;

const DEFAULT_FRESH_MS = seconds(10);
const DEFAULT_KEEP_IN_MEMORY_MS = seconds(300);
const RETRY_DEFAULT_WAIT_MS = seconds(1);
const RETRY_WAIT_LIMIT_MS = seconds(5);
const UNAVAILABLE_KEY_PART = 'unavailable';

interface ResourcePersistence<T> {
  readonly maxAge: number;
  readonly schema: z.ZodType<T>;
}

export interface ResourceFetchContext {
  readonly signal: AbortSignal;
}

interface ResourceBase {
  readonly name: string;
  readonly version: number;
  readonly available?: () => boolean;
  readonly fresh?: number;
  readonly keepInMemory?: number;
  readonly channels?: readonly DerivedViewChannel[];
}

type ResourceLoader<T, P extends readonly ResourceParam[]> =
  | {
      readonly fetch: (context: ResourceFetchContext, ...params: P) => Promise<T>;
      readonly source?: never;
    }
  | { readonly source: V1Source<T, P>; readonly fetch?: never };

type ResourceDefinition<T, P extends readonly ResourceParam[]> = ResourceBase &
  ResourceLoader<T, P> & {
    readonly initial?: (...params: P) => QueryAnswer<T> | undefined;
  } & (
    | { readonly scope: 'app'; readonly persist?: never }
    | { readonly scope: PersistableScope; readonly persist?: ResourcePersistence<T> }
  );

export type Resource<T, P extends readonly ResourceParam[] = []> = ResourceDefinition<T, P>;

interface ResourceMeta extends Record<string, unknown> {
  readonly resource: string;
  readonly scope: ResourceScope;
}

interface Persistence<T> extends ResourcePersistence<T> {
  readonly entry: PersistedEntry;
}

const DEFINED_RESOURCES = new Map<string, Resource<unknown, never>>();

function definitionProblem<T, P extends readonly ResourceParam[]>(
  definition: ResourceDefinition<T, P>,
): string | null {
  if (DEFINED_RESOURCES.has(definition.name) && import.meta.hot === undefined)
    return 'the name is taken';
  const source = definition.source;
  if (source === undefined) return null;
  if (source.effect !== 'read') return `${source.procedure} is not a read`;
  if (source.api === 'account' && definition.scope !== 'account')
    return `account procedure ${source.procedure} in ${definition.scope} scope`;
  if (source.api === 'project' && (definition.scope === 'account' || definition.scope === 'app'))
    return `project procedure ${source.procedure} in ${definition.scope} scope`;
  return null;
}

export function defineResource<T, P extends readonly ResourceParam[] = []>(
  definition: ResourceDefinition<T, P>,
): Resource<T, P> {
  const problem = definitionProblem(definition);
  if (problem !== null) throw new Error(`${definition.name}: ${problem}`);
  DEFINED_RESOURCES.set(definition.name, definition as unknown as Resource<unknown, never>);
  return definition;
}

export function invalidateChannelResources(channels: readonly DerivedViewChannel[]): void {
  refreshReads(
    queryClient,
    queryClient
      .getQueryCache()
      .findAll({
        predicate: (query) =>
          query.meta?.channels?.some((channel) => channels.includes(channel)) === true,
      })
      .map((query) => query.queryKey),
  );
  for (const resource of DEFINED_RESOURCES.values()) {
    if (resource.channels?.some((channel) => channels.includes(channel)))
      void invalidateResource(resource);
  }
}

const NO_ACCOUNT_ROOT: readonly ResourceParam[] = [DEVICE_ROOT, 'no-account'];
const NO_BRAIN_ROOT: readonly ResourceParam[] = [DEVICE_ROOT, 'no-brain'];

function accountScopeRoot(): readonly ResourceParam[] {
  const account = pageAccountForStorage();
  return account?.signedIn === true ? [accountRoot(account.account)] : NO_ACCOUNT_ROOT;
}

function brainScopeRoot(): readonly ResourceParam[] {
  const brain = pageBrain();
  switch (brain?.kind) {
    case undefined:
      return NO_BRAIN_ROOT;
    case 'cloud':
      return [accountRoot(brain.brain.account), brainKey(identityOf(brain.brain))];
    case 'local':
      return [DEVICE_ROOT, brainKey(brain.brain)];
    case 'lone-file':
      return [DEVICE_ROOT, 'lone-file', brain.digest];
  }
}

function resourceRoot(scope: ResourceScope): readonly ResourceParam[] {
  switch (scope) {
    case 'app':
      return [];
    case 'account':
      return accountScopeRoot();
    case 'project':
      return brainScopeRoot();
    default:
      return scope satisfies never;
  }
}

function resourceKey<T, P extends readonly ResourceParam[]>(
  resource: Resource<T, P>,
  params: readonly ResourceParam[],
): QueryKey {
  return [...resourceRoot(resource.scope), 'ok', resource.name, resource.version, ...params];
}

export function resourceFamilyKey<T, P extends readonly ResourceParam[]>(
  resource: Resource<T, P>,
): QueryKey {
  return [...resourceRoot(resource.scope), 'ok', resource.name];
}

function isQueryOf(resourceName: string) {
  return (query: Query): boolean =>
    isResourceMeta(query.meta) && query.meta.resource === resourceName;
}

function persistenceFor<T, P extends readonly ResourceParam[]>(
  resource: Resource<T, P>,
  params: P,
): Persistence<T> | null {
  if (resource.scope === 'app' || resource.persist === undefined) return null;
  const entry = persistedEntry(resource.scope, resource.name, resource.version, params);
  return entry === undefined ? null : { ...resource.persist, entry };
}

function readPersistedResource<T, P extends readonly ResourceParam[]>(
  resource: Resource<T, P>,
  params: P,
): T | undefined {
  const persistence = persistenceFor(resource, params);
  if (persistence === null) return undefined;
  return readPersisted(persistence.entry, persistence.schema) ?? undefined;
}

function initialAnswerOf<T, P extends readonly ResourceParam[]>(
  resource: Resource<T, P>,
  params: P,
): QueryAnswer<T> | undefined {
  const persisted = readPersistedResource(resource, params);
  if (persisted !== undefined) return { data: persisted, answeredAt: 0 };
  return resource.initial?.(...params);
}

function load<T, P extends readonly ResourceParam[]>(
  resource: Resource<T, P>,
  context: ResourceFetchContext,
  params: P,
): Promise<T> {
  return resource.source === undefined
    ? resource.fetch(context, ...params)
    : resource.source.load(context, ...params);
}

function retryWait(error: unknown): number | null {
  if (!(error instanceof ResourceError) || !error.transient) return null;
  const wait = error.retryAfterMs ?? RETRY_DEFAULT_WAIT_MS;
  return wait <= RETRY_WAIT_LIMIT_MS ? wait : null;
}

async function fetchResource<T, P extends readonly ResourceParam[]>(
  resource: Resource<T, P>,
  params: P,
  context: ResourceFetchContext,
): Promise<T> {
  const scope = JSON.stringify(resourceKey(resource, params));
  const session = currentAccountSession();
  const persistence = persistenceFor(resource, params);
  const persist =
    persistence === null
      ? null
      : bindPersistedWrite(
          persistence.entry,
          persistence.maxAge,
          () => persistenceFor(resource, params)?.entry.name,
        );
  const value = await load(resource, context, params).catch(async (error: unknown) => {
    const wait = retryWait(error);
    if (wait === null) throw error;
    await new Promise((resolve) => setTimeout(resolve, wait));
    if (
      currentAccountSession() !== session ||
      JSON.stringify(resourceKey(resource, params)) !== scope
    )
      throw error;
    return load(resource, context, params);
  });
  persist?.(value);
  return value;
}

function freshFor<T, P extends readonly ResourceParam[]>(resource: Resource<T, P>): number {
  return resource.fresh ?? DEFAULT_FRESH_MS;
}

function resourceOptions<T, P extends readonly ResourceParam[]>(
  resource: Resource<T, P>,
  ...params: P
) {
  const meta: ResourceMeta = { resource: resource.name, scope: resource.scope };
  let initial: { readonly answer: QueryAnswer<T> | undefined } | undefined;
  const initialAnswer = () => {
    initial ??= { answer: initialAnswerOf(resource, params) };
    return initial.answer;
  };
  return queryOptions({
    queryKey: resourceKey(resource, params),
    queryFn: (context): Promise<T> => fetchResource(resource, params, context),
    staleTime: freshFor(resource),
    gcTime: resource.keepInMemory ?? DEFAULT_KEEP_IN_MEMORY_MS,
    retry: false,
    networkMode: 'always',
    refetchOnReconnect: true,
    refetchOnWindowFocus: resource.channels === undefined ? true : refetchOnReturn,
    meta,
    initialData: () => initialAnswer()?.data,
    initialDataUpdatedAt: () => initialAnswer()?.answeredAt ?? 0,
  });
}

function useResourceParamsQuery<T, P extends readonly ResourceParam[]>(
  resource: Resource<T, P>,
  enabled: boolean,
  params: P,
): UseQueryResult<T> {
  useSyncExternalStore(subscribeBrainDirectoryScope, brainDirectoryScope);
  const options = resourceOptions(resource, ...params);
  return useQuery(
    (resource.available?.() ?? true)
      ? { ...options, enabled }
      : {
          ...options,
          queryKey: [...options.queryKey, UNAVAILABLE_KEY_PART],
          initialData: undefined,
          enabled: false,
        },
    queryClient,
  );
}

export function useResourceQuery<T, P extends readonly ResourceParam[]>(
  resource: Resource<T, P>,
  { enabled = true }: { readonly enabled?: boolean },
  ...params: P
): UseQueryResult<T> {
  return useResourceParamsQuery(resource, enabled, params);
}

export function useResource<T, P extends readonly ResourceParam[]>(
  resource: Resource<T, P>,
  { enabled = true }: { readonly enabled?: boolean },
  ...params: P
): T | undefined {
  return useResourceParamsQuery(resource, enabled, params).data;
}

export function readResource<T, P extends readonly ResourceParam[]>(
  resource: Resource<T, P>,
  ...params: P
): T | undefined {
  if (resource.available?.() === false) return undefined;
  return (
    queryClient.getQueryData<T>(resourceKey(resource, params)) ??
    readPersistedResource(resource, params)
  );
}

export function isResourceFresh<T, P extends readonly ResourceParam[]>(
  resource: Resource<T, P>,
  ...params: P
): boolean {
  const query = queryClient
    .getQueryCache()
    .find({ queryKey: resourceKey(resource, params), exact: true });
  return query?.state.data !== undefined && !query.isStaleByTime(freshFor(resource));
}

export async function loadResource<T, P extends readonly ResourceParam[]>(
  resource: Resource<T, P>,
  { revalidate = false }: { readonly revalidate?: boolean },
  ...params: P
): Promise<T | undefined> {
  if (resource.available?.() === false) return undefined;
  const options = resourceOptions(resource, ...params);
  const scope = JSON.stringify(options.queryKey);
  const scopeUnchanged = () => JSON.stringify(resourceKey(resource, params)) === scope;
  try {
    const value = await queryClient.query({
      ...options,
      staleTime: revalidate ? 0 : options.staleTime,
    });
    return scopeUnchanged() ? value : undefined;
  } catch (error) {
    if (scopeUnchanged()) throw error;
    return undefined;
  }
}

export function invalidateResource<T, P extends readonly ResourceParam[]>(
  resource: Resource<T, P>,
  ...params: P | []
): Promise<void> {
  return params.length === 0
    ? queryClient.invalidateQueries({ predicate: isQueryOf(resource.name) })
    : queryClient.invalidateQueries({ queryKey: resourceKey(resource, params), exact: true });
}

export function readResourceAgain<T, P extends readonly ResourceParam[]>(
  resource: Resource<T, P>,
): Promise<void> {
  return readAgain(queryClient, { predicate: isQueryOf(resource.name) });
}

export function resetObservedResource<T, P extends readonly ResourceParam[]>(
  resource: Resource<T, P>,
  ...params: P
): Promise<void> {
  return queryClient.resetQueries({
    queryKey: resourceKey(resource, params),
    exact: true,
    predicate: (query) => query.getObserversCount() > 0,
  });
}

export function removeResource<T, P extends readonly ResourceParam[]>(
  resource: Resource<T, P>,
): void {
  queryClient.removeQueries({ predicate: isQueryOf(resource.name) });
}

function isResourceMeta(meta: Record<string, unknown> | undefined): meta is ResourceMeta {
  return typeof meta?.resource === 'string' && typeof meta.scope === 'string';
}

export async function endAccountSession(
  sessionAnswer: SessionAnswerAtSignOut = 'take-away',
): Promise<void> {
  const account = accountWhoseSessionEnds();
  purgePersistedAccountData();
  const cleared = Promise.all([
    clearSignedOutAccount(account),
    endLocalDiagnosticRecordingForPage().catch((error: unknown) => {
      console.warn('[sign-out] the on-device diagnostic recording could not be cleared', error);
    }),
    (account === undefined
      ? forgetEveryCachedCommentThreadList()
      : forgetCachedCommentThreadLists(account)
    ).catch((error: unknown) => {
      console.warn('[sign-out] cached comments could not be cleared', error);
    }),
  ]);
  endAccountRoots(queryClient, sessionAnswer);
  await cleared;
}
