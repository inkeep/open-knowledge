import type { AccountKey } from '@inkeep/openknowledge-core/names';
import type { DerivedViewChannel } from '@inkeep/openknowledge-core/schemas/cc1';
import {
  type DefaultError,
  type Mutation,
  MutationCache,
  type MutationFunctionContext,
  type NetworkMode,
  partialMatchKey,
  type Query,
  QueryCache,
  QueryClient,
  type QueryKey,
} from '@tanstack/react-query';
import { linkIndexBuildingWaitMs } from '@/lib/link-index-building';
import { refetchOnReturn } from '@/lib/return-refresh';
import { thisPageCloudServer } from '@/lib/storage-scope';
import type { DeviceBrainSettingsPlace } from './clients/device-brain-settings-client';
import type { DeviceSettingsPlace } from './clients/device-settings-client';
import type { PersonalSettingsPlace } from './clients/personal-settings-client';
import { accountRoot } from './query-roots';
import { retryTransientOnceWhileOnline } from './resource-error';

type OkMutationMeta = {
  readonly staleReads?: readonly QueryKey[];
  readonly failureReads?: (error: unknown) => readonly QueryKey[];
  readonly reportFailure?: (error: unknown) => void;
};

interface OkQueryMeta extends Record<string, unknown> {
  readonly deviceBrainSettingsPlace?: DeviceBrainSettingsPlace | null;
  readonly deviceSettingsPlace?: DeviceSettingsPlace | null;
  readonly personalSettingsPlace?: PersonalSettingsPlace | null;
  readonly diagnostic?: string;
  readonly channels?: readonly DerivedViewChannel[];
}

declare module '@tanstack/react-query' {
  interface Register {
    mutationMeta: OkMutationMeta;
    queryMeta: OkQueryMeta;
  }
}

function retryChannelRead(failureCount: number, error: DefaultError): boolean {
  return (
    linkIndexBuildingWaitMs(error) === undefined &&
    retryTransientOnceWhileOnline(failureCount, error)
  );
}

export function channelReadPolicy(
  channels: readonly DerivedViewChannel[],
  meta: Pick<OkQueryMeta, 'diagnostic'> = {},
) {
  const networkMode: NetworkMode = 'offlineFirst';
  return {
    meta: { ...meta, channels },
    networkMode,
    refetchOnWindowFocus: refetchOnReturn,
    retry: retryChannelRead,
  };
}

function coveredByAnother(
  queryKeys: readonly QueryKey[],
  queryKey: QueryKey,
  index: number,
): boolean {
  return queryKeys.some(
    (other, otherIndex) =>
      otherIndex !== index &&
      partialMatchKey(queryKey, other) &&
      (otherIndex < index || !partialMatchKey(other, queryKey)),
  );
}

export function refreshReads(client: QueryClient, queryKeys: readonly QueryKey[]): void {
  for (const [index, queryKey] of queryKeys.entries()) {
    if (coveredByAnother(queryKeys, queryKey, index)) continue;
    void client.cancelQueries({ queryKey }).then(() => client.invalidateQueries({ queryKey }));
  }
}

function settleFailedWrite(error: unknown, { client, meta }: MutationFunctionContext): void {
  refreshReads(client, meta?.failureReads?.(error) ?? []);
  meta?.reportFailure?.(error);
}

interface RecordedQueryFailure {
  readonly errorUpdatedAt: number;
  readonly error: unknown;
}

// precedent #project-scope-as-one-unit app-wide: keyed by the failed Query, whose key carries its own scope, so an entry leaves with its query.
const recordedQueryFailures = new WeakMap<Query<unknown, unknown>, RecordedQueryFailure>();

export function queryFailureAt(
  client: QueryClient,
  queryKey: QueryKey,
  errorUpdatedAt: number,
): unknown {
  const query = client.getQueryCache().find<unknown, unknown>({ queryKey, exact: true });
  const recorded = query === undefined ? undefined : recordedQueryFailures.get(query);
  return recorded?.errorUpdatedAt === errorUpdatedAt ? recorded.error : undefined;
}

export type ServerReadOrder = number & { readonly __brand: 'ServerReadOrder' };

// precedent #project-scope-as-one-unit app-wide: a running count of server reads landed in any query, compared only with itself and never read as data.
let landedServerReads = 0;
// precedent #project-scope-as-one-unit app-wide: keyed by the Query, whose key carries its own scope, so an entry leaves with its query.
const serverReadLandings = new WeakMap<Query<unknown, unknown>, ServerReadOrder>();
// precedent #project-scope-as-one-unit app-wide: keyed by the settled Mutation, whose key carries its own scope, so an entry leaves with its mutation.
const mutationSettlements = new WeakMap<object, ServerReadOrder>();

export function serverReadsLanded(): ServerReadOrder {
  return landedServerReads as ServerReadOrder;
}

export function serverReadLandedOrder(query: Query<unknown, unknown>): ServerReadOrder | undefined {
  return serverReadLandings.get(query);
}

export function mutationSettledOrder<TError>(
  mutation: Mutation<unknown, TError, unknown, unknown>,
): ServerReadOrder | undefined {
  return mutationSettlements.get(mutation);
}

export function readLandedSince(
  landed: ServerReadOrder | undefined,
  settled: ServerReadOrder,
): boolean {
  return landed !== undefined && landed > settled;
}

function followServerReads(cache: QueryCache): QueryCache {
  cache.subscribe((event) => {
    if (event.type !== 'updated' || event.action.type !== 'success' || event.action.manual) return;
    landedServerReads += 1;
    serverReadLandings.set(event.query, serverReadsLanded());
  });
  return cache;
}

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 10_000 },
    },
    queryCache: followServerReads(
      new QueryCache({
        onError: (error, query) => {
          recordedQueryFailures.set(query, { errorUpdatedAt: query.state.errorUpdatedAt, error });
          const diagnostic = query.meta?.diagnostic;
          if (typeof diagnostic === 'string' && linkIndexBuildingWaitMs(error) === undefined)
            console.warn(`[${diagnostic}] read failed`, error);
        },
      }),
    ),
    mutationCache: new MutationCache({
      onSuccess: (_data, _variables, _onMutateResult, mutation, { client, meta }) => {
        mutationSettlements.set(mutation, serverReadsLanded());
        refreshReads(client, meta?.staleReads ?? []);
      },
      onError: (error, _variables, _onMutateResult, mutation, context) => {
        mutationSettlements.set(mutation, serverReadsLanded());
        settleFailedWrite(error, context);
      },
    }),
  });
}

export const queryClient = createQueryClient();

queryClient.mount();

export interface QueryAnswer<T> {
  readonly data: T;
  readonly answeredAt: number;
}

export function recentQueryAnswer<T>(
  queryKey: QueryKey,
  maxAgeMs: number,
): QueryAnswer<T> | undefined {
  const state = queryClient.getQueryState<T>(queryKey);
  if (state?.data === undefined || state.isInvalidated) return undefined;
  if (Date.now() - state.dataUpdatedAt >= maxAgeMs) return undefined;
  return { data: state.data, answeredAt: state.dataUpdatedAt };
}

export function queryReadInFlight<T>(queryKey: QueryKey): Promise<T> | undefined {
  const query = queryClient.getQueryCache().find<T>({ queryKey, exact: true });
  return query?.state.fetchStatus === 'fetching' ? query.promise : undefined;
}

export function accountQueryPrefix(accountId: string): AccountKey {
  return accountRoot({ server: thisPageCloudServer(), accountId });
}
