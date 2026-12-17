import {
  BrainRequestRefusalSchema,
  OperationRefusalSchema,
} from '@inkeep/openknowledge-core/public-api';
import { expect, test, vi } from 'vitest';
import type { z } from 'zod';
import { BrainOperationRefusal } from './brain-request-refusal.ts';
import { agentAppendFailure } from './brain-responses.ts';
import { DocumentInConflictError } from './conflict-errors.ts';
import { setRuntimeLoggerFactory } from './runtime-logger.ts';
import { parseDocId } from './storage/doc-id.ts';
import {
  CommittedWriteBookkeepingError,
  CommittedWriteReplayError,
  SEGMENT_REFUSED_ERROR_NAME,
} from './storage/providers.ts';
import {
  afterCommit,
  COMMITTED_REASON_INVITES_RETRY,
  storeContentWrite,
} from './store-operation-refusal.ts';

function reasonNames(schema: {
  readonly shape: { readonly reason: z.ZodEnum };
}): ReadonlySet<string> {
  return new Set(schema.shape.reason.options.map(String));
}

test('the committed-answer reasons are the ones both refusal vocabularies share', () => {
  const operationReasons = reasonNames(OperationRefusalSchema);
  const shared = [...reasonNames(BrainRequestRefusalSchema)].filter((reason) =>
    operationReasons.has(reason),
  );
  expect(Object.keys(COMMITTED_REASON_INVITES_RETRY).sort()).toEqual(shared.sort());
});

test('a document refused at intake after the commit keeps its 409 and in_conflict reason, marked committed', async () => {
  const refusal = await afterCommit('Template moved to a.md, then failed', async () => {
    throw new DocumentInConflictError({ file: 'a.md', intakeRefusal: 'invalid-utf8' });
  }).catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(BrainOperationRefusal);
  const answer = refusal as BrainOperationRefusal;
  expect(answer.failureClass()).toEqual({
    status: 409,
    type: 'urn:openknowledge:error:document-in-conflict',
  });
  expect(answer.data).toEqual({
    reason: 'in_conflict',
    detail: 'document-in-conflict',
    committed: true,
  });
  expect(answer.lasting).toBe(true);
});

test('an unclassified error after the commit is logged with its class, message and stack, and answered as a committed storage error', async () => {
  const failure = new TypeError('cannot read properties of undefined');
  const logged = vi.fn();
  const previous = setRuntimeLoggerFactory(() => ({
    error: logged,
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  }));
  let refusal: unknown;
  try {
    refusal = await afterCommit('Template moved to a.md, then failed', async () => {
      throw failure;
    }).catch((error: unknown) => error);
  } finally {
    setRuntimeLoggerFactory(previous);
  }
  expect(logged).toHaveBeenCalledTimes(1);
  const [data] = logged.mock.calls[0] as [{ err: Error }];
  expect(data.err).toBe(failure);
  expect(data.err.name).toBe('TypeError');
  expect(data.err.message).toBe('cannot read properties of undefined');
  expect(data.err.stack).toContain('store-operation-refusal.test.ts');
  const answer = refusal as BrainOperationRefusal;
  expect(answer.failureClass()).toEqual({
    status: 503,
    type: 'urn:openknowledge:error:storage-error',
  });
  expect(answer.data).toEqual({ reason: 'storage_error', detail: 'TypeError', committed: true });
  expect(answer.cause).toBe(failure);
});

function driverFull(): Error {
  return Object.assign(new Error('Failed query'), {
    cause: Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' }),
  });
}

function captureLog() {
  const logged = vi.fn();
  const previous = setRuntimeLoggerFactory(() => ({
    error: logged,
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  }));
  return { logged, restore: () => setRuntimeLoggerFactory(previous) };
}

test.each([
  ['replay', CommittedWriteReplayError],
  ['bookkeeping', CommittedWriteBookkeepingError],
] as const)(
  'a committed %s failure answers a committed storage error whatever its cause and logs the inner cause with doc and epoch',
  async (_kind, Failure) => {
    const inner = driverFull();
    const failure = new Failure(inner, parseDocId('id-a'), 'epoch-1', { rows: 1, bytes: 1 });
    const { logged, restore } = captureLog();
    let refusal: unknown;
    try {
      refusal = await storeContentWrite('Failed to write a.md.', async () => {
        throw failure;
      }).catch((error: unknown) => error);
    } finally {
      restore();
    }
    expect(refusal).toBeInstanceOf(BrainOperationRefusal);
    const answer = refusal as BrainOperationRefusal;
    expect(answer.failureClass().status).toBe(503);
    expect(answer.data).toEqual({
      reason: 'storage_error',
      detail: 'durable-storage-error',
      committed: true,
    });
    expect(answer.message).toMatch(/saved to durable storage.*Do not repeat the write/);
    expect(answer.cause).toBe(failure);
    expect(logged).toHaveBeenCalledTimes(1);
    const [data, message] = logged.mock.calls[0] as [Record<string, unknown>, string];
    expect(data).toEqual({
      err: inner,
      extensions: { doc: 'id-a', epoch: 'epoch-1', committed: true },
    });
    expect(message).not.toContain('unclassified');
    expect(message).toBe(answer.message);
  },
);

test('a refused durable segment answers an uncommitted storage error that says not to retry until storage recovers', async () => {
  const refused = Object.assign(new Error('segment refused'), {
    name: SEGMENT_REFUSED_ERROR_NAME,
  });
  const refusal = await storeContentWrite('Failed to write a.md.', async () => {
    throw refused;
  }).catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(BrainOperationRefusal);
  const answer = refusal as BrainOperationRefusal;
  expect(answer.failureClass()).toEqual({
    status: 503,
    type: 'urn:openknowledge:error:storage-error',
  });
  expect(answer.data).toEqual({
    reason: 'storage_error',
    detail: SEGMENT_REFUSED_ERROR_NAME,
    committed: false,
  });
  expect(answer.message).toBe(agentAppendFailure(refused).title);
  expect(answer.message).toContain('Do not retry until storage recovers');
  expect(answer.lasting).toBe(true);
  expect(answer.cause).toBe(refused);
});
