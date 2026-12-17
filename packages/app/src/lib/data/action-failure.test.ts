import {
  CLOUD_AUTH_ERROR,
  CLOUD_RESPONSE_HEADER,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import { createPublicApiClient, type PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { expect, test, vi } from 'vitest';
import { type ActionFailure, classifyActionFailure } from './action-failure';

type Answer = () => Promise<Response>;

const BRAIN_ID = 'brain-one';

function errorAnswer(status: number, code: string, data?: unknown): Answer {
  return async () =>
    Response.json(
      {
        code,
        message: 'Refused by the test server.',
        ...(data === undefined ? {} : { data }),
      },
      { status },
    );
}

function apiAnswering(answer: Answer, token?: () => string): PublicApiClient {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://brain.test',
    fetch: answer,
    ...(token === undefined ? {} : { token }),
  });
}

function restore(api: PublicApiClient): Promise<unknown> {
  return api.brains.trash.restore({ brainId: BRAIN_ID, entryId: 'entry-one' });
}

function leave(api: PublicApiClient): Promise<unknown> {
  return api.brains.leave({ brainId: BRAIN_ID });
}

async function failureOf(
  call: Promise<unknown>,
  effect: 'read' | 'write' = 'write',
): Promise<ActionFailure> {
  try {
    await call;
  } catch (error) {
    return classifyActionFailure(error, effect);
  }
  throw new Error('The call was answered, so nothing failed.');
}

test.each([
  {
    answer: 'an unauthorized answer',
    respond: errorAnswer(401, 'UNAUTHORIZED'),
    kind: 'superseded',
  },
  { answer: 'a forbidden answer', respond: errorAnswer(403, 'FORBIDDEN'), kind: 'refused' },
  { answer: 'a not-found answer', respond: errorAnswer(404, 'NOT_FOUND'), kind: 'hidden' },
  { answer: 'a conflict with no reason', respond: errorAnswer(409, 'CONFLICT'), kind: 'busy' },
  {
    answer: 'a precondition-failed answer',
    respond: errorAnswer(412, 'PRECONDITION_FAILED'),
    kind: 'busy',
  },
  {
    answer: 'a service-unavailable answer',
    respond: errorAnswer(503, 'SERVICE_UNAVAILABLE'),
    kind: 'busy',
  },
  {
    answer: 'a refusal for want of storage',
    respond: errorAnswer(507, 'INSUFFICIENT_STORAGE', { reason: 'storage_full' }),
    kind: 'failed',
  },
  {
    answer: 'an internal server error, which may have applied',
    respond: errorAnswer(500, 'INTERNAL_SERVER_ERROR'),
    kind: 'unanswered',
  },
])('$answer ends $kind', async ({ respond, kind }) => {
  expect(await failureOf(restore(apiAnswering(respond)))).toEqual({ kind });
});

test('a bad request ends declined with the refusal its cause names, listed by the operation or added by a later release, and failed when it names none', async () => {
  const listed = errorAnswer(400, 'RESERVED_DOCUMENT_NAME');
  const unlisted = errorAnswer(400, 'SELF');

  expect(await failureOf(restore(apiAnswering(listed)))).toEqual({
    kind: 'declined',
    refusal: expect.objectContaining({ reason: 'reserved_name', retryable: false }),
  });
  expect(await failureOf(restore(apiAnswering(unlisted)))).toEqual({
    kind: 'declined',
    refusal: expect.objectContaining({ reason: 'self', retryable: false }),
  });
  expect(await failureOf(restore(apiAnswering(errorAnswer(400, 'BAD_REQUEST'))))).toEqual({
    kind: 'failed',
  });
});

test('a conflict ends declined with the refusal its cause names, listed by the operation or added by a later release, and busy when it names none', async () => {
  const stale = errorAnswer(409, 'TRASH_ENTRY_STALE');
  const lastOwner = errorAnswer(409, 'LAST_OWNER');

  expect(await failureOf(restore(apiAnswering(stale)))).toEqual({
    kind: 'declined',
    refusal: expect.objectContaining({ reason: 'trash_entry_stale', retryable: false }),
  });
  for (const call of [restore, leave])
    expect(await failureOf(call(apiAnswering(lastOwner)))).toEqual({
      kind: 'declined',
      refusal: expect.objectContaining({ reason: 'last_owner', retryable: false }),
    });
});

test('a principal_mismatch refusal ends superseded, though it arrives as a conflict', async () => {
  const mismatch: Answer = async () =>
    Response.json(
      {
        code: 'CONFLICT',
        message: 'This request was made for a different account.',
        data: { reason: 'principal_mismatch' },
      },
      {
        status: 409,
        headers: { [CLOUD_RESPONSE_HEADER.authError]: CLOUD_AUTH_ERROR.principalMismatch },
      },
    );

  expect(await failureOf(restore(apiAnswering(mismatch)))).toEqual({ kind: 'superseded' });
});

test('a call whose answer never arrived ends unanswered, and one that was never sent ends failed', async () => {
  const offline: Answer = async () => {
    throw new TypeError('fetch failed');
  };
  const server = vi.fn(errorAnswer(409, 'CONFLICT'));
  const withoutCredential = apiAnswering(server, () => {
    throw new Error('No credential to send.');
  });

  expect(await failureOf(restore(apiAnswering(offline)))).toEqual({ kind: 'unanswered' });
  expect(await failureOf(restore(withoutCredential))).toEqual({ kind: 'failed' });
  expect(server).not.toHaveBeenCalled();
});

test('a lookup answered with a 503 under a code this build does not know ends busy', async () => {
  const api = apiAnswering(errorAnswer(503, 'A_CODE_THIS_BUILD_DOES_NOT_KNOW'));
  expect(
    await failureOf(
      api.brains.documents.lookup({ brainId: BRAIN_ID, path: 'notes/plan.md' }),
      'read',
    ),
  ).toMatchObject({ kind: 'busy' });
});

test('a write answered with a 503 under a code this build does not know ends unanswered', async () => {
  const api = apiAnswering(errorAnswer(503, 'A_CODE_THIS_BUILD_DOES_NOT_KNOW'));
  expect(await failureOf(restore(api))).toEqual({ kind: 'unanswered' });
});
