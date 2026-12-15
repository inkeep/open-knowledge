import {
  hashKey,
  partialMatchKey,
  type QueryKey,
  useMutationState,
  useQueryClient,
} from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import {
  mutationSettledOrder,
  readLandedSince,
  type ServerReadOrder,
  serverReadLandedOrder,
} from './query-client';

export interface PendingActionSource<TInput> {
  readonly mutationKey: QueryKey;
  readonly readKey: QueryKey;
  readonly inputOf: (variables: unknown) => TInput;
  readonly keptAfterFailure: (error: unknown) => boolean;
}

export class PendingActionReadError extends Error {
  override name = 'PendingActionReadError';
}

export type KeptFailures<TKind extends string> = { readonly [Kind in TKind]?: boolean };

export const NO_FAILURE_KEPT: KeptFailures<never> = {};

export interface ActionReadsAfterOutcomes<TKind extends string> {
  readonly afterSuccess: readonly QueryKey[];
  readonly keptAfter: KeptFailures<TKind>;
  readonly afterFailure: (kind: TKind) => readonly QueryKey[];
}

export function requireReadAfterEveryOutcome<TKind extends string>(
  action: string,
  readKey: QueryKey,
  { afterSuccess, keptAfter, afterFailure }: ActionReadsAfterOutcomes<TKind>,
): void {
  const reads = (keys: readonly QueryKey[]) => keys.some((key) => partialMatchKey(readKey, key));
  const missed: string[] = reads(afterSuccess) ? [] : ['success'];
  for (const kind in keptAfter)
    if (keptAfter[kind] === true && !reads(afterFailure(kind))) missed.push(kind);
  if (missed.length === 0) return;
  throw new PendingActionReadError(
    `The ${action} action does not read ${hashKey(readKey)} again after ${missed.join(', ')}, so a pending input of it could not end on that read.`,
  );
}

const NO_ACTION = { predicate: () => false } as const;

export function useLandedReadOrder(readKey: QueryKey | null): ServerReadOrder | undefined {
  const client = useQueryClient();
  const readHash = readKey === null ? null : hashKey(readKey);
  const landedOrder = () => {
    const query =
      readHash === null ? undefined : client.getQueryCache().get<unknown, unknown>(readHash);
    return query === undefined ? undefined : serverReadLandedOrder(query);
  };
  return useSyncExternalStore(
    (notify) =>
      client.getQueryCache().subscribe((event) => {
        if (event.query.queryHash === readHash) notify();
      }),
    landedOrder,
  );
}

export function usePendingActionInputs<TInput>(
  source: PendingActionSource<TInput> | null,
): readonly TInput[] {
  const landed = useLandedReadOrder(source === null ? null : source.readKey);
  const actions = useMutationState({
    filters: source === null ? NO_ACTION : { mutationKey: source.mutationKey, exact: true },
    select: (mutation) => {
      const { status, error, variables } = mutation.state;
      const settled =
        status === 'success' || (status === 'error' && source?.keptAfterFailure(error) === true);
      return {
        variables,
        pending: status === 'pending',
        settledOrder: settled ? mutationSettledOrder(mutation) : undefined,
      };
    },
  });
  if (source === null) return [];
  return actions.flatMap(({ variables, pending, settledOrder }) =>
    pending || (settledOrder !== undefined && !readLandedSince(landed, settledOrder))
      ? [source.inputOf(variables)]
      : [],
  );
}
