import { ProblemTypeSchema } from '@inkeep/openknowledge-core';
import {
  classifyPublicApiError,
  isErrorName,
  OPERATION_REFUSAL_REASONS,
  PUBLIC_API_ERROR_STATUS_MAP,
  publicApiTransportFailure,
} from '@inkeep/openknowledge-core/public-api';
import { MalformedResponseError } from '@orpc/client';
import { ORPCError } from '@orpc/server';
import { expect, test } from 'vitest';
import { federatedFailure } from './failure.ts';
import {
  apiCallFailed,
  brainsUnavailable,
  brainUnreachable,
  RELAYED_ERROR_CODES,
} from './relay.ts';

const DATA: readonly (Record<string, unknown> | undefined)[] = [
  undefined,
  ...ProblemTypeSchema.options.map((type) => ({ type })),
  ...OPERATION_REFUSAL_REASONS.map((reason) => ({ reason, retryable: false })),
  { reason: 'unavailable', retryable: true },
  { reason: 'client-outdated', minAppVersion: '1.0.0', appVersion: '0.9.0' },
];

function refused(code: string, data?: Record<string, unknown>): ORPCError<string, unknown> {
  return Object.assign(new ORPCError(code, { message: 'Refused.', data }), { defined: true });
}

function apiFailures(): unknown[] {
  const answered = Object.keys(PUBLIC_API_ERROR_STATUS_MAP).flatMap((code) => [
    new ORPCError(code, { message: `${code} refused.` }),
    ...DATA.map((data) => refused(code, data)),
  ]);
  return [
    ...answered,
    new MalformedResponseError({ response: { status: 502, headers: {}, body: undefined } }),
    new Error('Thrown without a classification.'),
    ...(['network', 'timeout', 'aborted'] as const).map((kind) =>
      federatedFailure({ api: publicApiTransportFailure(kind) }),
    ),
    ...answered.map((error) => federatedFailure({ api: classifyPublicApiError(error) }, error)),
  ];
}

function codesAnswered(error: unknown): string[] {
  return [
    apiCallFailed(error, true).structuredContent.error.code,
    apiCallFailed(error, false).structuredContent.error.code,
    brainsUnavailable(error).structuredContent.error.code,
    brainUnreachable({ api: classifyPublicApiError(error) }).structuredContent.error.code,
  ];
}

test('every error code an agent receives for a failed API call is on the error name list', () => {
  const answered = new Set([...RELAYED_ERROR_CODES, ...apiFailures().flatMap(codesAnswered)]);
  expect([...answered].filter((code) => !isErrorName(code))).toEqual([]);
});

test('a refused API call answers the name of its problem type, else its kind', () => {
  const missing = refused('NOT_FOUND', { type: 'urn:openknowledge:error:document-not-found' });
  const conflict = refused('CONFLICT');
  const failed = new ORPCError('INTERNAL_SERVER_ERROR', { message: 'Boom.' });
  expect(apiCallFailed(missing, true).structuredContent.error).toMatchObject({
    code: 'document-not-found',
    status: 404,
  });
  expect(apiCallFailed(conflict, false).structuredContent.error).toMatchObject({
    code: 'conflict',
    status: 409,
  });
  expect(apiCallFailed(failed, true).structuredContent.error).toMatchObject({
    code: 'internal',
    status: 500,
  });
});

test.each([
  ['UNAUTHORIZED', 'brain-action-credential', 'connection-unauthorized'],
  ['TOO_MANY_REQUESTS', 'brain-busy', 'rate-limited'],
  ['SERVICE_UNAVAILABLE', 'history-unavailable', 'api-unavailable'],
  ['GATEWAY_TIMEOUT', 'brain-overloaded', 'api-timeout'],
  ['CLIENT_CLOSED_REQUEST', 'search-too-broad', 'api-canceled'],
])('a %s answer that names %s keeps that name and the advice of %s', (code, named, outcome) => {
  const typed = apiCallFailed(refused(code, { type: `urn:openknowledge:error:${named}` }), true)
    .structuredContent.error;
  const plain = apiCallFailed(refused(code), true).structuredContent.error;
  const { data, ...answered } = typed;
  expect(plain.code).toBe(outcome);
  expect(answered).toEqual({ ...plain, code: named });
  expect(data).toEqual({ type: `urn:openknowledge:error:${named}` });
});
