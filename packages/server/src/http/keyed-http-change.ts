import { IdempotencyKeySchema } from '@inkeep/openknowledge-core/resource-ids';
import { z } from 'zod';
import { BrainOperationError } from '../brain-operation-error.ts';
import { classifyOperationError } from '../operation-error-kind.ts';
import {
  KEYED_CHANGE_KEY_REUSED,
  type KeyedChangeMemory,
  type KeyedChangeSettled,
  type KeyedChanges,
  keyedChangeOutcome,
} from '../public-api/keyed-changes.ts';
import { KEYED_CHANGE_INTERRUPTED, KEYED_CHANGE_KEYS_FULL } from '../public-api/keyed-operation.ts';
import { getLogger } from '../runtime-logger.ts';
import { setActiveSpanAttributes } from '../telemetry-api.ts';
import { problem } from './problem.ts';

const REFUSED_BEFORE_CHANGING: ReadonlySet<number> = new Set([400, 403, 404, 409, 412, 422]);

interface StoredResponse {
  readonly status: number;
  readonly contentType: string | null;
  readonly body: string;
}

interface Answered {
  readonly response: Response;
  readonly body: string;
}

function committedClaim(body: string): boolean | undefined {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== 'object' || parsed === null || !('committed' in parsed)) return undefined;
    return typeof parsed.committed === 'boolean' ? parsed.committed : undefined;
  } catch {
    return undefined;
  }
}

function changedNothing(status: number, committed: unknown): boolean {
  if (committed === false) return true;
  return committed === undefined && REFUSED_BEFORE_CHANGING.has(status);
}

const failedAfterChanging = new WeakSet<object>();

export function failedAfterChange<Failure>(error: Failure): Failure {
  if (typeof error === 'object' && error !== null) failedAfterChanging.add(error);
  return error;
}

function thrownChangedNothing(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && failedAfterChanging.has(error)) return false;
  if (error instanceof z.ZodError || error instanceof URIError) return true;
  if (!(error instanceof BrainOperationError)) return false;
  return changedNothing(error.problem.status, error.problem.options?.extensions?.committed);
}

function remembered(settled: KeyedChangeSettled<Answered>): KeyedChangeMemory {
  if (!settled.ok)
    return thrownChangedNothing(settled.error) ? { kind: 'forget' } : { kind: 'unknown' };
  const { response, body } = settled.value;
  if (response.status >= 400 && changedNothing(response.status, committedClaim(body)))
    return { kind: 'forget' };
  return {
    kind: 'answer',
    answer: JSON.stringify({
      status: response.status,
      contentType: response.headers.get('Content-Type'),
      body,
    } satisfies StoredResponse),
  };
}

function interrupted(): Response {
  return problem(504, 'urn:openknowledge:error:api-timeout', KEYED_CHANGE_INTERRUPTED, {
    extensions: { reason: 'write_outcome_unknown' },
  });
}

function replayedResponse(answer: string): Response {
  const stored = JSON.parse(answer) as StoredResponse;
  return new Response(stored.body, {
    status: stored.status,
    headers: stored.contentType === null ? {} : { 'Content-Type': stored.contentType },
  });
}

export async function keyedHttpChange(
  changes: KeyedChanges,
  change: {
    readonly caller: string;
    readonly operation: string;
    readonly body: Readonly<Record<string, unknown>>;
  },
  respond: () => Promise<Response>,
): Promise<Response> {
  const { idempotencyKey, ...request } = change.body;
  if (idempotencyKey === undefined) return respond();
  const key = IdempotencyKeySchema.safeParse(idempotencyKey);
  if (!key.success)
    return problem(
      400,
      'urn:openknowledge:error:invalid-request',
      'idempotencyKey must be a UUID.',
    );
  const run = await changes.run(
    { caller: change.caller, operation: change.operation, key: key.data, request },
    {
      apply: async (): Promise<Answered> => {
        const response = await respond();
        return { response, body: await response.clone().text() };
      },
      remember: remembered,
    },
  );
  setActiveSpanAttributes({ 'api.keyed_change.outcome': keyedChangeOutcome(run) });
  switch (run.kind) {
    case 'unkeyed':
    case 'applied':
      if (run.settled.ok) return run.settled.value.response;
      throw run.settled.error;
    case 'replayed':
      return replayedResponse(run.answer);
    case 'reused':
      return problem(
        409,
        'urn:openknowledge:error:idempotency-key-reused',
        KEYED_CHANGE_KEY_REUSED,
        {
          extensions: { committed: false },
        },
      );
    case 'interrupted':
      if (run.cause !== undefined)
        getLogger('http').error(
          {
            event: 'keyed-change.receipt-failed',
            operation: change.operation,
            error_kind: classifyOperationError(run.cause),
          },
          'Could not store the result of a keyed change',
        );
      return interrupted();
    case 'full':
      return problem(503, 'urn:openknowledge:error:concurrent-operation', KEYED_CHANGE_KEYS_FULL, {
        extensions: { committed: false },
        extraHeaders: { 'Retry-After': String(run.retryAfterSeconds) },
      });
  }
}
