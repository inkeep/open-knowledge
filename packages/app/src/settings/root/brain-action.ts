import type { QueryClient, QueryKey, UseMutationOptions } from '@tanstack/react-query';
import { type ActionFailure, classifyActionFailure } from '@/lib/data/action-failure';
import {
  type KeptFailures,
  type PendingActionSource,
  requireReadAfterEveryOutcome,
} from '@/lib/data/pending-action-inputs';
import { type BrainConnection, type BrainSettingsPlace, settingsPlaceKey } from './settings-root';

type BrainActionFailure =
  | ActionFailure
  | { readonly kind: 'misaddressed' }
  | { readonly kind: 'unconfirmed' };

type BrainActionFailureKind = BrainActionFailure['kind'];

const SUPERSEDED = { kind: 'superseded' } as const;
const HIDDEN = { kind: 'hidden' } as const;
const MISADDRESSED = { kind: 'misaddressed' } as const;
const UNANSWERED = { kind: 'unanswered' } as const;
const UNCONFIRMED = { kind: 'unconfirmed' } as const;
const FAILED = { kind: 'failed' } as const;

export class BrainActionError extends Error {
  override name = 'BrainActionError';
  readonly action: string;
  readonly failure: BrainActionFailure;
  readonly refusal: string | undefined;

  constructor(action: string, failure: BrainActionFailure, cause?: unknown) {
    super(`The brain action ${action} ended ${failure.kind}.`, { cause });
    this.action = action;
    this.failure = failure;
    this.refusal = failure.kind === 'declined' ? failure.refusal.reason : undefined;
  }
}

export interface BrainActionDefinition<TInput, TResult, TRead> {
  readonly action: string;
  readonly send: (connection: BrainConnection, input: TInput) => Promise<TResult>;
  readonly read: (connection: BrainConnection) => Promise<TRead>;
  readonly landed: (read: TRead, input: TInput) => boolean | 'unknown';
  readonly notFoundMayNameInput: boolean;
  readonly staleReads: (place: BrainSettingsPlace) => readonly QueryKey[];
  readonly storeLanded?: (
    client: QueryClient,
    place: BrainSettingsPlace,
    input: TInput,
    answer: TResult | undefined,
  ) => Promise<void>;
}

async function settleMissing<TInput, TResult, TRead>(
  definition: BrainActionDefinition<TInput, TResult, TRead>,
  connection: BrainConnection,
  cause: unknown,
): Promise<never> {
  try {
    await definition.read(connection);
  } catch (error) {
    const failure = classifyActionFailure(error, 'read');
    if (failure.kind === 'superseded')
      throw new BrainActionError(definition.action, SUPERSEDED, error);
    throw new BrainActionError(
      definition.action,
      failure.kind === 'hidden' ? HIDDEN : UNCONFIRMED,
      cause,
    );
  }
  throw new BrainActionError(definition.action, MISADDRESSED, cause);
}

async function settleUnanswered<TInput, TResult, TRead>(
  definition: BrainActionDefinition<TInput, TResult, TRead>,
  connection: BrainConnection,
  input: TInput,
  cause: unknown,
): Promise<undefined> {
  let read: TRead;
  try {
    read = await definition.read(connection);
  } catch (error) {
    if (classifyActionFailure(error, 'read').kind === 'superseded')
      throw new BrainActionError(definition.action, SUPERSEDED, error);
    throw new BrainActionError(definition.action, UNANSWERED, cause);
  }
  const landed = definition.landed(read, input);
  if (landed === 'unknown') throw new BrainActionError(definition.action, UNANSWERED, cause);
  if (!landed) throw new BrainActionError(definition.action, FAILED, cause);
  return undefined;
}

async function sendBrainAction<TInput, TResult, TRead>(
  place: BrainSettingsPlace,
  definition: BrainActionDefinition<TInput, TResult, TRead>,
  input: TInput,
): Promise<TResult | undefined> {
  let connection: BrainConnection;
  try {
    connection = await place.connect(place.brain);
  } catch (error) {
    throw new BrainActionError(definition.action, FAILED, error);
  }
  try {
    return await definition.send(connection, input);
  } catch (error) {
    if (error instanceof BrainActionError) throw error;
    const failure = classifyActionFailure(error, 'write');
    if (failure.kind === 'unanswered')
      return settleUnanswered(definition, connection, input, error);
    if (definition.notFoundMayNameInput && failure.kind === 'hidden')
      return settleMissing(definition, connection, error);
    throw new BrainActionError(definition.action, failure, error);
  }
}

async function runBrainAction<TInput, TResult, TRead>(
  place: BrainSettingsPlace,
  definition: BrainActionDefinition<TInput, TResult, TRead>,
  input: TInput,
  client: QueryClient,
): Promise<TResult | undefined> {
  const answer = await sendBrainAction(place, definition, input);
  await definition.storeLanded?.(client, place, input, answer);
  return answer;
}

const READ_AGAIN_AFTER: { readonly [Kind in BrainActionFailureKind]: boolean } = {
  superseded: false,
  refused: true,
  hidden: true,
  misaddressed: true,
  busy: true,
  declined: true,
  unanswered: true,
  unconfirmed: true,
  failed: false,
};

const OUTCOME_UNKNOWN: { readonly [Kind in BrainActionFailureKind]: boolean } = {
  unanswered: true,
  unconfirmed: true,
  superseded: false,
  refused: false,
  hidden: false,
  misaddressed: false,
  busy: false,
  declined: false,
  failed: false,
};

export function brainActionOutcomeUnknown(error: unknown): boolean {
  return error instanceof BrainActionError && OUTCOME_UNKNOWN[error.failure.kind];
}

function brainActionKey<TInput, TResult, TRead>(
  place: BrainSettingsPlace,
  definition: BrainActionDefinition<TInput, TResult, TRead>,
): QueryKey {
  return ['ok-brain-action', definition.action, ...settingsPlaceKey(place)];
}

function readsAfterFailure(
  staleReads: readonly QueryKey[],
  kind: BrainActionFailureKind,
): readonly QueryKey[] {
  return READ_AGAIN_AFTER[kind] ? staleReads : [];
}

export function pendingBrainAction<TInput, TResult, TRead>(
  place: BrainSettingsPlace,
  definition: BrainActionDefinition<TInput, TResult, TRead>,
  readKey: QueryKey,
  keptAfter: KeptFailures<BrainActionFailureKind> = OUTCOME_UNKNOWN,
): PendingActionSource<TInput> {
  const staleReads = definition.staleReads(place);
  requireReadAfterEveryOutcome(definition.action, readKey, {
    afterSuccess: staleReads,
    keptAfter,
    afterFailure: (kind) => readsAfterFailure(staleReads, kind),
  });
  return {
    mutationKey: brainActionKey(place, definition),
    readKey,
    inputOf: (variables) => variables as TInput,
    keptAfterFailure: (error) =>
      error instanceof BrainActionError && keptAfter[error.failure.kind] === true,
  };
}

export function brainActionOptions<TInput, TResult, TRead>(
  place: BrainSettingsPlace,
  definition: BrainActionDefinition<TInput, TResult, TRead>,
): UseMutationOptions<TResult | undefined, Error, TInput> {
  const staleReads = definition.staleReads(place);
  return {
    mutationKey: brainActionKey(place, definition),
    networkMode: 'offlineFirst',
    retry: false,
    meta: {
      staleReads,
      failureReads: (error) =>
        error instanceof BrainActionError ? readsAfterFailure(staleReads, error.failure.kind) : [],
    },
    mutationFn: (input, { client }) => runBrainAction(place, definition, input, client),
  };
}
