import { causeError, earlierAnswerOf } from '@inkeep/openknowledge-core/public-api';
import { ORPCError } from '@orpc/server';
import { setActiveSpanAttributes } from '../telemetry-api.ts';
import { changedNothing } from './document-edits.ts';
import { lostWriteAnswer, withoutRetryAfter, withRetryAfter } from './handler.ts';
import {
  KEYED_CHANGE_INTERRUPTED,
  KEYED_CHANGE_KEY_REUSED,
  type KeyedChangeMemory,
  type KeyedChangeSettled,
  type KeyedChanges,
  keyedChangeOutcome,
} from './keyed-changes.ts';
import type { OperationContext } from './operations.ts';

export const KEYED_CHANGE_KEYS_FULL =
  'Too many keyed changes are still running right now. Retry with the same key after `Retry-After`.';

export { KEYED_CHANGE_INTERRUPTED };

type StoredAnswer =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly code: string;
      readonly defined: boolean;
      readonly message: string;
      readonly data?: unknown;
    };

function storedAnswer<T>(settled: KeyedChangeSettled<T>): KeyedChangeMemory {
  if (settled.ok)
    return {
      kind: 'answer',
      answer: JSON.stringify({ ok: true, value: settled.value } satisfies StoredAnswer),
    };
  const { error } = settled;
  if (changedNothing(error)) return { kind: 'forget' };
  if (!(error instanceof ORPCError)) return { kind: 'unknown' };
  const failure: StoredAnswer = {
    ok: false,
    code: error.code,
    defined: error.defined,
    message: error.message,
    ...(error.data === undefined ? {} : { data: error.data }),
  };
  try {
    return { kind: 'answer', answer: JSON.stringify(failure) };
  } catch {
    return { kind: 'unknown' };
  }
}

function replayed(answer: string): unknown {
  const stored = JSON.parse(answer) as StoredAnswer;
  if (stored.ok) return stored.value;
  const error = new ORPCError(stored.code, {
    message: stored.message,
    data: stored.data,
  });
  Object.defineProperty(error, 'defined', { value: stored.defined });
  throw withoutRetryAfter(error as Parameters<typeof withoutRetryAfter>[0]);
}

export interface KeyedOperationErrors {
  readonly IDEMPOTENCY_KEY_REUSED: unknown;
  readonly BRAIN_BUSY: unknown;
}

export function runKeyedOperation<T>(
  changes: KeyedChanges,
  change: {
    readonly operation: string;
    readonly input: { readonly idempotencyKey?: string | undefined };
    readonly context: OperationContext;
  },
  declared: KeyedOperationErrors,
  apply: () => Promise<T>,
): Promise<T> {
  const { operation, input, context } = change;
  return runKeyedChange(
    changes,
    { operation, input, caller: context.actor.actor.id },
    declared,
    apply,
  );
}

export async function runKeyedChange<T>(
  changes: KeyedChanges,
  change: {
    readonly operation: string;
    readonly input: { readonly idempotencyKey?: string | undefined };
    readonly caller: string;
  },
  _declared: KeyedOperationErrors,
  apply: () => Promise<T>,
): Promise<T> {
  const { idempotencyKey, ...request } = change.input;
  const run = await changes.run(
    {
      caller: change.caller,
      operation: change.operation,
      key: idempotencyKey,
      request,
    },
    { apply, remember: storedAnswer },
  );
  setActiveSpanAttributes({ 'api.keyed_change.outcome': keyedChangeOutcome(run) });
  switch (run.kind) {
    case 'unkeyed':
    case 'applied':
      if (run.settled.ok) return run.settled.value;
      throw run.settled.error;
    case 'replayed': {
      const answer = replayed(run.answer);
      return (earlierAnswerOf(change.operation)?.(answer) ?? answer) as T;
    }
    case 'reused':
      throw causeError('IDEMPOTENCY_KEY_REUSED', { message: KEYED_CHANGE_KEY_REUSED });
    case 'interrupted':
      throw lostWriteAnswer(KEYED_CHANGE_INTERRUPTED, run.cause);
    case 'full':
      throw withRetryAfter(
        causeError('BRAIN_BUSY', { message: KEYED_CHANGE_KEYS_FULL }),
        String(run.retryAfterSeconds),
      );
  }
}
