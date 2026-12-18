import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isDefinedError, MalformedResponseError, ORPCError, ResponseError } from '@orpc/client';
import { ValidationError } from '@orpc/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProblemTypeSchema, problemType } from '../schemas/api/_envelope.ts';
import { createPublicApiClient, type PublicApiClient } from './client.ts';
import { PUBLIC_API_ERROR_STATUS_MAP } from './error-codes.ts';
import {
  agentErrorCode,
  classifyPublicApiError,
  documentNotFoundError,
  ERROR_NAMES,
  isAccountDeactivatedRefusal,
  isCauseCode,
  isErrorName,
  isPrincipalMismatchRefusal,
  isPublicApiAnswerObject,
  isPublicApiRouteNotFound,
  isPublicApiServedWithoutRoute,
  nameOf,
  PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE,
  PUBLIC_API_UNREADABLE_ANSWER,
  type PublicApiErrorKind,
  problemTypeName,
  publicApiCallMayHaveApplied,
  publicApiCallNotSent,
  publicApiContentControlAdmission,
  publicApiErrorKindForStatus,
  publicApiErrorReference,
  publicApiGatewayErrorKind,
  publicApiNotFoundResource,
  publicApiTransportFailure,
} from './errors.ts';
import { OPERATION_REFUSAL_PROBLEM_TYPES } from './families/shared.ts';
import { decodeRefusal } from './refusal-reasons.ts';
import { PlanLimitSchema } from './schemas.ts';

type Responder = (request: IncomingMessage, response: ServerResponse) => void;

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

async function serve(respond: Responder) {
  const arrived = Promise.withResolvers<void>();
  const server = createServer((request, response) => {
    arrived.resolve();
    respond(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const close = () => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  };
  closers.push(close);
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    arrived: arrived.promise,
    close,
  };
}

function reply(status: number, contentType: string, body: string): Responder {
  return (_request, response) => {
    response.writeHead(status, { 'content-type': contentType });
    response.end(body);
  };
}

function envelope(
  status: number,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Responder {
  return (_request, response) => {
    response.writeHead(status, { 'content-type': 'application/json', ...headers });
    response.end(JSON.stringify(body));
  };
}

async function failure(
  call: (api: PublicApiClient) => Promise<unknown>,
  respond: Responder,
  validation: 'full' | 'except-outputs' = 'full',
) {
  const server = await serve(respond);
  return call(
    createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: server.origin,
      validation,
    }),
  ).then(
    () => expect.unreachable('the call resolved'),
    (error: unknown) => error,
  );
}

const me = (api: PublicApiClient) => api.me.get();
const getBrain = (api: PublicApiClient) => api.brains.get({ brainId: 'one' });
const listFiles = (api: PublicApiClient) =>
  api.brains.files.list({ params: { brainId: 'local' }, query: { cursor: 'f1.page-two' } });
const listingChanged = {
  reason: 'listing_changed',
  retryable: false,
  type: 'urn:openknowledge:error:listing-changed',
};
const createBrain = (api: PublicApiClient) =>
  api.brains.create({
    workspaceId: 'workspace',
    name: 'One',
    alias: 'one',
    idempotencyKey: 'key-1',
  });
const readDocument = (api: PublicApiClient) =>
  api.brains.documents.content.lookup({ brainId: 'local', path: 'notes/a.md' });

describe('classifyPublicApiError for oRPC error responses', () => {
  it.each([
    me,
    (api: PublicApiClient) =>
      api.me.settings.update({
        set: { 'appearance.theme': 'dark' },
      }),
  ])('recognizes a client version refusal independently of resource conflicts', async (call) => {
    const error = await failure(
      call,
      envelope(409, {
        code: 'CONFLICT',
        message: 'Update OpenKnowledge',
        data: {
          reason: 'client-outdated',
          minAppVersion: '0.88.0',
          appVersion: '0.87.0',
          later: true,
        },
      }),
    );

    expect(classifyPublicApiError(error)).toMatchObject({
      source: 'api',
      kind: 'client-outdated',
      status: 409,
      defined: true,
      data: { reason: 'client-outdated', minAppVersion: '0.88.0', appVersion: '0.87.0' },
    });
    expect(publicApiCallMayHaveApplied(classifyPublicApiError(error))).toBe(false);
  });

  it.each([
    [
      {
        code: 'UPGRADE_REQUIRED',
        folderSyncRefusal: 'protocol_missing',
        reason: 'upgrade_required',
      },
      'client-outdated',
    ],
    [{ code: 'FOLDER_SYNC_BINDING_NOT_CURRENT', folderSyncRefusal: 'binding_revoked' }, 'conflict'],
    [
      { code: 'FOLDER_SYNC_OPERATION_REQUIRED', folderSyncRefusal: 'operation_required' },
      'conflict',
    ],
  ] as const)(
    'reads a folder sync refusal %j as %s, never as a retryable outage',
    async (refusal, kind) => {
      const { code, ...fields } = refusal;
      const data = { ...fields, committed: false };
      const error = await failure(
        (api) =>
          api.brains.documents.move({
            params: { brainId: 'p', documentId: 'doc_a' },
            body: { path: 'b.md' },
          }),
        envelope(409, { code, message: 'Refused', data }),
      );

      expect(classifyPublicApiError(error)).toMatchObject({
        source: 'api',
        kind,
        status: 409,
        defined: true,
        data,
      });
      expect(publicApiCallMayHaveApplied(classifyPublicApiError(error))).toBe(false);
    },
  );

  it.each([
    undefined,
    { reason: 'client-outdated' },
    { reason: 'client-outdated', minAppVersion: 88, appVersion: '0.87.0' },
    { reason: 'another-conflict', minAppVersion: '0.88.0', appVersion: '0.87.0' },
  ])(
    'withholds an undeclared conflict that is not the typed client version refusal: %j',
    async (data) => {
      const error = await failure(
        me,
        envelope(409, {
          code: 'CONFLICT',
          message: 'Conflict',
          data,
        }),
      );

      expect(classifyPublicApiError(error)).toEqual({
        source: 'api',
        kind: 'conflict',
        code: 'CONFLICT',
        status: 409,
        defined: false,
      });
    },
  );

  it.each([
    {
      name: 'a defined precondition failure with its reason',
      call: listFiles,
      respond: envelope(412, {
        code: 'LISTING_CHANGED',
        message: 'The listing changed.',
      }),
      expected: {
        source: 'api',
        kind: 'precondition-failed',
        code: 'PRECONDITION_FAILED',
        cause: 'LISTING_CHANGED',
        status: 412,
        defined: true,
        data: listingChanged,
      },
    },
    {
      name: 'a defined not-found',
      call: getBrain,
      respond: envelope(404, { code: 'NOT_FOUND', message: 'Not Found' }),
      expected: {
        source: 'api',
        kind: 'not-found',
        code: 'NOT_FOUND',
        status: 404,
        defined: true,
        data: undefined,
      },
    },
    {
      name: 'a missing document that names itself',
      call: readDocument,
      respond: envelope(404, {
        code: 'NOT_FOUND',
        message: 'Document not found',
        data: { resource: 'document' },
      }),
      expected: {
        source: 'api',
        kind: 'not-found',
        code: 'NOT_FOUND',
        status: 404,
        defined: true,
        data: { resource: 'document' },
      },
    },
    {
      name: 'a missing brain that names itself, with a key this client does not know',
      call: readDocument,
      respond: envelope(404, {
        code: 'NOT_FOUND',
        message: 'Project not found',
        data: { resource: 'brain', hint: 'later' },
      }),
      expected: {
        source: 'api',
        kind: 'not-found',
        code: 'NOT_FOUND',
        status: 404,
        defined: true,
        data: { resource: 'brain' },
      },
    },
    {
      name: 'a document not-found from a server that names no resource',
      call: readDocument,
      respond: envelope(404, { code: 'NOT_FOUND', message: 'Document not found' }),
      expected: {
        source: 'api',
        kind: 'not-found',
        code: 'NOT_FOUND',
        status: 404,
        defined: false,
      },
    },
    {
      name: 'a document not-found naming a resource this client does not know',
      call: readDocument,
      respond: envelope(404, {
        code: 'NOT_FOUND',
        message: 'Folder not found',
        data: { resource: 'folder' },
      }),
      expected: {
        source: 'api',
        kind: 'not-found',
        code: 'NOT_FOUND',
        status: 404,
        defined: true,
        data: { resource: 'folder' },
      },
    },
    {
      name: 'a server-side input validation failure',
      call: getBrain,
      respond: envelope(400, {
        code: 'BAD_REQUEST',
        message: 'Input validation failed',
        data: { issues: [{ code: 'too_big', path: ['brainId'], message: 'Too big' }] },
      }),
      expected: {
        source: 'api',
        kind: 'invalid-request',
        code: 'BAD_REQUEST',
        status: 400,
        defined: true,
        data: { issues: [{ code: 'too_big', path: ['brainId'], message: 'Too big' }] },
      },
    },
    {
      name: 'a malformed request body',
      call: getBrain,
      respond: envelope(400, {
        code: 'BAD_REQUEST',
        message: 'Malformed request.',
      }),
      expected: {
        source: 'api',
        kind: 'invalid-request',
        code: 'BAD_REQUEST',
        status: 400,
        defined: true,
        data: undefined,
      },
    },
    {
      name: 'a request body over the server limit',
      call: me,
      respond: envelope(413, {
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Payload Too Large',
      }),
      expected: {
        source: 'api',
        kind: 'payload-too-large',
        code: 'PAYLOAD_TOO_LARGE',
        status: 413,
        defined: false,
      },
    },
    {
      name: 'an unsupported request media type',
      call: me,
      respond: envelope(415, {
        code: 'UNSUPPORTED_MEDIA_TYPE',
        message: 'Unsupported Media Type',
      }),
      expected: {
        source: 'api',
        kind: 'unsupported-media-type',
        code: 'UNSUPPORTED_MEDIA_TYPE',
        status: 415,
        defined: false,
      },
    },
    {
      name: 'a defined unauthorized',
      call: me,
      respond: envelope(401, { code: 'UNAUTHORIZED', message: 'Unauthorized' }),
      expected: {
        source: 'api',
        kind: 'unauthorized',
        code: 'UNAUTHORIZED',
        status: 401,
        defined: true,
        data: undefined,
      },
    },
    {
      name: 'a forbidden refusal from a server plugin',
      call: me,
      respond: envelope(403, {
        code: 'FORBIDDEN',
        message: 'Request blocked by CSRF protection.',
      }),
      expected: {
        source: 'api',
        kind: 'forbidden',
        code: 'FORBIDDEN',
        status: 403,
        defined: true,
        data: undefined,
      },
    },
    {
      name: 'a cause code the operation lists, as the conflict it replaced',
      call: createBrain,
      respond: envelope(409, { code: 'ALIAS_TAKEN', message: 'Alias taken' }),
      expected: {
        source: 'api',
        kind: 'conflict',
        code: 'CONFLICT',
        status: 409,
        defined: true,
        cause: 'ALIAS_TAKEN',
        data: {
          reason: 'alias_taken',
          retryable: false,
          type: 'urn:openknowledge:error:alias-taken',
        },
      },
    },
    {
      name: 'a rate limit',
      call: me,
      respond: envelope(429, {
        code: 'TOO_MANY_REQUESTS',
        message: 'Too Many Requests',
      }),
      expected: {
        source: 'api',
        kind: 'rate-limited',
        code: 'TOO_MANY_REQUESTS',
        status: 429,
        defined: false,
      },
    },
    {
      name: 'an unavailable service',
      call: me,
      respond: envelope(503, {
        code: 'SERVICE_UNAVAILABLE',
        message: 'Service Unavailable',
      }),
      expected: {
        source: 'api',
        kind: 'unavailable',
        code: 'SERVICE_UNAVAILABLE',
        status: 503,
        defined: true,
        data: undefined,
      },
    },
    {
      name: 'a failed upstream',
      call: me,
      respond: envelope(502, { code: 'BAD_GATEWAY', message: 'Bad Gateway' }),
      expected: {
        source: 'api',
        kind: 'unavailable',
        code: 'BAD_GATEWAY',
        status: 502,
        defined: false,
      },
    },
    {
      name: 'a server deadline',
      call: me,
      respond: envelope(504, {
        code: 'GATEWAY_TIMEOUT',
        message: 'Gateway Timeout',
      }),
      expected: {
        source: 'api',
        kind: 'timeout',
        code: 'GATEWAY_TIMEOUT',
        status: 504,
        defined: false,
      },
    },
    {
      name: 'a client disconnect seen by the server',
      call: me,
      respond: envelope(499, {
        code: 'CLIENT_CLOSED_REQUEST',
        message: 'Client Closed Request',
      }),
      expected: {
        source: 'api',
        kind: 'aborted',
        code: 'CLIENT_CLOSED_REQUEST',
        status: 499,
        defined: false,
      },
    },
    {
      name: 'an internal server error',
      call: me,
      respond: envelope(500, {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Internal Server Error',
      }),
      expected: {
        source: 'api',
        kind: 'internal',
        code: 'INTERNAL_SERVER_ERROR',
        status: 500,
        defined: false,
      },
    },
    {
      name: 'an unknown code',
      call: me,
      respond: envelope(500, { code: 'MY_CUSTOM_CODE', message: 'Custom' }),
      expected: {
        source: 'api',
        kind: 'internal',
        code: 'MY_CUSTOM_CODE',
        status: 500,
        defined: false,
      },
    },
    {
      name: 'a code named like an Object prototype member',
      call: me,
      respond: envelope(500, { code: 'constructor', message: 'Odd' }),
      expected: {
        source: 'api',
        kind: 'internal',
        code: 'constructor',
        status: 500,
        defined: false,
      },
    },
  ])('classifies $name', async ({ call, respond, expected }) => {
    expect(classifyPublicApiError(await failure(call, respond))).toEqual({
      ...expected,
    });
  });

  it.each([
    {
      name: 'a code the procedure does not declare',
      call: me,
      respond: envelope(409, {
        code: 'CONFLICT',
        message: 'Conflict',
        data: { secret: 'value' },
      }),
      code: 'CONFLICT',
    },
    {
      name: 'data that breaks the declared schema',
      call: listFiles,
      respond: envelope(412, {
        code: 'PRECONDITION_FAILED',
        message: 'Precondition Failed',
        data: { reason: 'changed' },
      }),
      code: 'PRECONDITION_FAILED',
    },
  ])('withholds data from a server claim of $name', async ({ call, respond, code }) => {
    const error = await failure(call, respond);
    expect(error).toMatchObject({ code, defined: false });
    const result = classifyPublicApiError(error);
    expect(result).toMatchObject({ code, defined: false });
    expect(result).toHaveProperty('data', undefined);
  });

  it('keeps only the listed problem type of data the procedure does not declare', async () => {
    const error = await failure(
      me,
      envelope(409, {
        code: 'CONFLICT',
        message: 'Conflict',
        data: { secret: 'value', type: 'urn:openknowledge:error:alias-taken' },
      }),
    );
    expect(classifyPublicApiError(error)).toMatchObject({
      code: 'CONFLICT',
      defined: false,
      data: { type: 'urn:openknowledge:error:alias-taken' },
    });
    expect(classifyPublicApiError(error)).not.toHaveProperty('data.secret');
  });

  it.each(['full', 'except-outputs'] as const)(
    'keeps a declared error and its data when a newer server adds a key, with validation %s',
    async (validation) => {
      const error = await failure(
        createBrain,
        envelope(409, {
          code: 'PLAN_LIMIT',
          message: 'The workspace is at its plan limit.',
          data: { limit: 'brainCount', maximum: 3, extra: 'x' },
        }),
        validation,
      );

      expect(classifyPublicApiError(error)).toMatchObject({
        source: 'api',
        kind: 'conflict',
        cause: 'PLAN_LIMIT',
        status: 409,
        defined: true,
        data: { limit: 'brainCount', maximum: 3 },
      });
    },
  );
});

function listedCauseError(code: string, data?: unknown): ORPCError<string, unknown> {
  return Object.assign(new ORPCError(code, { message: 'Refused', data }), { defined: true });
}

describe('classifyPublicApiError for a cause code', () => {
  it('keeps SETTINGS_UNREADABLE when the file location has an additional field', () => {
    const location = { file: '.openknowledge/config.yml', line: 3, column: 2 };
    const error = listedCauseError('SETTINGS_UNREADABLE', {
      location: { ...location, endColumn: 7 },
      reasons: ['settings_unreadable'],
    });
    expect(classifyPublicApiError(error)).toMatchObject({
      status: 409,
      defined: true,
      cause: 'SETTINGS_UNREADABLE',
      data: { location, reason: 'settings_unreadable', reasons: ['settings_unreadable'] },
    });
  });

  it.each([
    ['INSUFFICIENT_ROLE', 403, false],
    ['DOCUMENT_SHARE_ONLY', 403, false],
    ['BRAIN_ACTION_SUPERSEDED', 403, false],
    ['BRAIN_ACTION_STALE', 503, true],
    ['WORKSPACE_READ_ONLY', 409, false],
    ['BRAIN_REOPENING', 409, true],
    ['BRAIN_CREATION_FAILED', 409, false],
  ] as const)(
    'preserves %s and its retry guidance for a new permission',
    async (code, status, retryable) => {
      const data = { permission: 'can_archive' };
      const error = await failure(
        (api) =>
          api.brains.documents.move({
            params: { brainId: 'p', documentId: 'doc_a' },
            body: { path: 'b.md' },
          }),
        envelope(
          status,
          { code, message: 'Refused', data },
          retryable ? { 'retry-after': '7' } : {},
        ),
      );
      expect(isDefinedError(error)).toBe(true);
      expect(classifyPublicApiError(error)).toMatchObject({
        cause: code,
        status,
        defined: true,
        data: { ...data, retryable },
      });
    },
  );

  it('shows a listed cause as the conflict it replaced, with its legacy reason, so old readers keep working', () => {
    const failure = classifyPublicApiError(
      listedCauseError('PLAN_LIMIT', { limit: 'brainCount', maximum: 3, reasons: ['plan_limit'] }),
    );

    expect(failure).toEqual({
      source: 'api',
      kind: 'conflict',
      code: 'CONFLICT',
      status: 409,
      defined: true,
      cause: 'PLAN_LIMIT',
      data: {
        limit: 'brainCount',
        maximum: 3,
        reasons: ['plan_limit'],
        reason: 'plan_limit',
        retryable: false,
        type: 'urn:openknowledge:error:plan-limit',
      },
    });
    expect(PlanLimitSchema.safeParse(failure.data).success).toBe(true);
    expect(decodeRefusal(failure.data)).toMatchObject({ reason: 'plan_limit', maximum: 3 });
    expect(agentErrorCode(failure)).toBe('plan-limit');
  });

  it('gives a cause without data only its legacy reason', () => {
    expect(classifyPublicApiError(listedCauseError('IDEMPOTENCY_KEY_REUSED'))).toEqual({
      source: 'api',
      kind: 'conflict',
      code: 'CONFLICT',
      status: 409,
      defined: true,
      cause: 'IDEMPOTENCY_KEY_REUSED',
      data: {
        reason: 'idempotency_conflict',
        retryable: false,
        type: 'urn:openknowledge:error:idempotency-key-reused',
      },
    });
  });

  it('reads a retryable cause at its own status', () => {
    expect(classifyPublicApiError(listedCauseError('BILLING_UNAVAILABLE'))).toMatchObject({
      kind: 'unavailable',
      code: 'SERVICE_UNAVAILABLE',
      status: 503,
      cause: 'BILLING_UNAVAILABLE',
      data: { reason: 'billing_updating', retryable: true },
    });
  });

  it.each([
    [
      'an unlisted answer lacks the data it declares',
      new ORPCError('PLAN_LIMIT', { data: { limit: 'x' } }),
    ],
    ['its data does not match', listedCauseError('PLAN_LIMIT', { limit: 'brainCount' })],
  ])('reads a cause code as undefined when %s, by its status and name only', (_, error) => {
    const failure = classifyPublicApiError(error);
    expect(failure).toEqual({
      source: 'api',
      kind: 'conflict',
      code: 'CONFLICT',
      status: 409,
      defined: false,
      data: { type: 'urn:openknowledge:error:plan-limit' },
    });
    expect(agentErrorCode(failure)).toBe('plan-limit');
  });

  it('reads UPGRADE_REQUIRED as the client-outdated refusal its legacy reason named', () => {
    expect(
      classifyPublicApiError(
        listedCauseError('UPGRADE_REQUIRED', {
          folderSyncRefusal: 'protocol_missing',
          committed: false,
          reason: 'upgrade_required',
        }),
      ),
    ).toMatchObject({
      kind: 'client-outdated',
      code: 'CONFLICT',
      cause: 'UPGRADE_REQUIRED',
      data: { reason: 'upgrade_required', folderSyncRefusal: 'protocol_missing' },
    });
  });

  it('reads BRAIN_MISMATCH as the brain mismatch that only its code names', () => {
    expect(classifyPublicApiError(listedCauseError('BRAIN_MISMATCH'))).toMatchObject({
      kind: 'brain-mismatch',
      code: 'MISDIRECTED_REQUEST',
      status: 421,
      cause: 'BRAIN_MISMATCH',
    });
  });

  it.each([
    ['PRINCIPAL_MISMATCH', isPrincipalMismatchRefusal],
    ['ACCOUNT_DEACTIVATED', isAccountDeactivatedRefusal],
  ] as const)('recognizes %s by its code', (code, recognizes) => {
    expect(recognizes(new ORPCError(code, { message: 'Refused' }))).toBe(true);
  });

  it('shows a cause code this client does not know as an unknown reason of the conflict it was answered with', async () => {
    const error = await failure(
      createBrain,
      envelope(409, {
        defined: true,
        code: 'A_LATER_CAUSE',
        message: 'Refused',
        data: { reasons: ['a_later_cause'] },
      }),
    );
    expect(classifyPublicApiError(error)).toEqual({
      source: 'api',
      kind: 'conflict',
      code: 'CONFLICT',
      status: 409,
      defined: true,
      laterCause: 'A_LATER_CAUSE',
      data: { reasons: ['a_later_cause'], reason: 'a_later_cause', retryable: false },
    });
  });

  it('keeps a known cause, its data and its legacy reason when the operation’s contract does not list it', async () => {
    const error = await failure(
      me,
      envelope(409, {
        defined: true,
        code: 'PLAN_LIMIT',
        message: 'Refused',
        data: { limit: 'brainCount', maximum: 3 },
      }),
    );
    expect(isDefinedError(error)).toBe(false);
    expect(classifyPublicApiError(error)).toEqual({
      source: 'api',
      kind: 'conflict',
      code: 'CONFLICT',
      status: 409,
      defined: true,
      cause: 'PLAN_LIMIT',
      data: {
        limit: 'brainCount',
        maximum: 3,
        reason: 'plan_limit',
        retryable: false,
        type: 'urn:openknowledge:error:plan-limit',
      },
    });
  });

  it.each([
    [{ 'retry-after': '5' }, true],
    [{}, false],
  ] as const)(
    'reads an unlisted known cause whose retry varies as retryable exactly when it sends Retry-After %o',
    async (headers, retryable) => {
      const error = await failure(
        me,
        envelope(503, { defined: true, code: 'STORAGE_ERROR', message: 'Refused' }, headers),
      );
      expect(isDefinedError(error)).toBe(false);
      expect(classifyPublicApiError(error)).toMatchObject({
        kind: 'unavailable',
        code: 'SERVICE_UNAVAILABLE',
        status: 503,
        defined: true,
        cause: 'STORAGE_ERROR',
        data: { retryable, type: 'urn:openknowledge:error:storage-error' },
      });
    },
  );

  it.each([
    [{ 'retry-after': '7' }, true],
    [{}, false],
  ] as const)(
    'shows a 5xx cause code this client does not know as an unknown reason of its status, retryable exactly when it sends Retry-After %o',
    async (headers, retryable) => {
      const error = await failure(
        createBrain,
        envelope(
          503,
          {
            defined: true,
            code: 'A_LATER_OUTAGE',
            message: 'Unavailable',
            data: { region: 'west' },
          },
          headers,
        ),
      );
      expect(classifyPublicApiError(error)).toEqual({
        source: 'api',
        kind: 'unavailable',
        code: 'SERVICE_UNAVAILABLE',
        status: 503,
        defined: true,
        laterCause: 'A_LATER_OUTAGE',
        data: { region: 'west', reason: 'a_later_outage', retryable },
      });
    },
  );
});

describe('classifyPublicApiError for responses outside the oRPC format', () => {
  it.each([
    {
      name: 'an HTML 502 from a proxy',
      respond: reply(502, 'text/html', '<html><body>Bad gateway: upstream secret</body></html>'),
      expected: { kind: 'network', status: 502 },
    },
    {
      name: 'a plain-text 503',
      respond: reply(503, 'text/plain', 'Service Unavailable'),
      expected: { kind: 'network', status: 503 },
    },
    {
      name: 'an HTML 504',
      respond: reply(504, 'text/html', '<html>timeout</html>'),
      expected: { kind: 'timeout', status: 504 },
    },
    {
      name: 'a plain-text 401',
      respond: reply(401, 'text/plain', 'Unauthorized'),
      expected: { kind: 'malformed-response', status: 401 },
    },
    {
      name: 'an HTML 403 from a firewall',
      respond: reply(403, 'text/html', '<html>Blocked by policy</html>'),
      expected: { kind: 'malformed-response', status: 403 },
    },
    {
      name: 'a plain-text 429',
      respond: reply(429, 'text/plain', 'Too many requests'),
      expected: { kind: 'network', status: 429 },
    },
    {
      name: 'an HTML 413 from a proxy',
      respond: reply(413, 'text/html', '<html>too large</html>'),
      expected: { kind: 'malformed-response', status: 413 },
    },
    {
      name: 'an HTML 404 from an unmounted route',
      respond: reply(404, 'text/html', '<html>Not found</html>'),
      expected: { kind: 'malformed-response', status: 404 },
    },
    {
      name: 'an empty 500',
      respond: reply(500, 'text/plain', ''),
      expected: { kind: 'network', status: 500 },
    },
    {
      name: 'a JSON error body that is not an oRPC envelope',
      respond: envelope(400, { error: 'bad' }),
      expected: { kind: 'malformed-response', status: 400 },
    },
    {
      name: 'an error body labeled JSON that does not parse',
      respond: reply(500, 'application/json', '{"code":'),
      expected: { kind: 'network', status: 500 },
    },
  ])('classifies $name as a gateway answer by its HTTP status', async ({ respond, expected }) => {
    const error = await failure(me, respond);
    expect(error).toBeInstanceOf(MalformedResponseError);
    const result = classifyPublicApiError(error);
    expect(result).toEqual({
      source: 'gateway',
      code: 'MALFORMED_ORPC_RESPONSE',
      defined: false,
      ...expected,
    });
    expect(JSON.stringify(result)).not.toContain('secret');
  });
});

describe('classifyPublicApiError for answers that did not come from the API', () => {
  const gateway = (status: number) => ({
    source: 'gateway',
    kind: 'malformed-response',
    code: 'MALFORMED_ORPC_RESPONSE',
    status,
    defined: false,
  });

  it.each([
    ['an HTML page', 'text/html', '<html>Sign in</html>'],
    ['a JSON page', 'application/json', '{"userId":"u","name":"n","email":"e@example.test"}'],
  ])('classifies %s reached through a redirect as a gateway answer', async (_name, type, body) => {
    const server = await serve((request, response) => {
      if (request.url === '/portal') return reply(200, type, body)(request, response);
      response.writeHead(302, { location: '/portal' });
      response.end();
    });
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: server.origin,
      validation: 'except-outputs',
      fetch: (url, init) => fetch(url, { ...init, redirect: 'follow' }),
    });

    const error = await me(api).then(
      () => expect.unreachable('the call resolved'),
      (thrown: unknown) => thrown,
    );

    expect(classifyPublicApiError(error)).toEqual(gateway(200));
  });

  it('classifies a redirect the client did not follow as a gateway answer', async () => {
    const error = await failure(me, (_request, response) => {
      response.writeHead(302, { location: 'https://portal.example.test/' });
      response.end();
    });

    expect(classifyPublicApiError(error)).toEqual(gateway(302));
  });

  it.each([
    ['an HTML page', 'text/html', '<html>Welcome</html>'],
    ['plain text', 'text/plain', 'ok'],
    ['an untyped body', '', '{"userId":"u"}'],
  ])('classifies a 200 carrying %s as a gateway answer', async (_name, type, body) => {
    const error = await failure(me, (_request, response) => {
      response.writeHead(200, type === '' ? {} : { 'content-type': type });
      response.end(body);
    });

    expect(classifyPublicApiError(error)).toEqual(gateway(200));
  });

  it("classifies the API's JSON 2xx that breaks the contract as an unreadable response", async () => {
    const error = await failure(me, envelope(200, { userId: 7 }));

    expect(classifyPublicApiError(error)).toEqual({
      source: 'response',
      kind: 'malformed-response',
      code: 'INTERNAL_SERVER_ERROR',
      status: undefined,
      defined: false,
    });
  });

  it('classifies an empty 2xx where the contract needs a body as a gateway answer', async () => {
    const error = await failure(me, (_request, response) => {
      response.writeHead(204);
      response.end();
    });

    expect(classifyPublicApiError(error)).toEqual({
      source: 'gateway',
      kind: 'malformed-response',
      code: 'INTERNAL_SERVER_ERROR',
      status: undefined,
      defined: false,
    });
  });

  it.each([['application/json'], ['application/problem+json; charset=utf-8']])(
    'classifies a 2xx %s body that does not parse as an unreadable response',
    async (type) => {
      const error = await failure(me, reply(200, type, '{"userId":'));

      expect(error).toBeInstanceOf(SyntaxError);
      expect(classifyPublicApiError(error)).toEqual({
        source: 'response',
        kind: 'malformed-response',
        code: undefined,
        status: undefined,
        defined: false,
      });
    },
  );
});

describe('classifyPublicApiError for transport failures', () => {
  const transport = {
    source: 'transport',
    code: undefined,
    status: undefined,
    defined: false,
  };

  it('classifies an answer a fully validating client refuses as a malformed response', async () => {
    const refused = { userId: 'usr_colleague', name: 'Colleague', image: null, status: 'removed' };
    const error = await failure(
      (api) => api.workspaces.members.get({ workspaceId: 'acme', userId: 'usr_colleague' }),
      reply(200, 'application/json', JSON.stringify(refused)),
    );

    expect(classifyPublicApiError(error)).toMatchObject({ kind: 'malformed-response' });
  });

  it('classifies a refused connection as a network failure', async () => {
    const server = await serve(reply(200, 'application/json', '{}'));
    await server.close();
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: server.origin,
      validation: 'full',
    });

    const error = await api.me.get().then(
      () => expect.unreachable('the call resolved'),
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(TypeError);
    expect(classifyPublicApiError(error)).toEqual({ kind: 'network', ...transport });
  });

  it('classifies a connection lost while the answer arrives as a network failure', async () => {
    const error = await failure(me, (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' });
      response.write('{"userId":');
      setImmediate(() => response.socket?.destroy());
    });

    expect(classifyPublicApiError(error)).toEqual({ kind: 'network', ...transport });
  });

  it('classifies an AbortSignal.timeout deadline as a timeout', async () => {
    const server = await serve(() => {});
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: server.origin,
      validation: 'full',
    });

    const error = await api.me.get(undefined, { signal: AbortSignal.timeout(30) }).then(
      () => expect.unreachable('the call resolved'),
      (thrown: unknown) => thrown,
    );

    expect(error).toMatchObject({ name: 'TimeoutError' });
    expect(classifyPublicApiError(error)).toEqual({ kind: 'timeout', ...transport });
  });

  it('classifies a caller abort as aborted', async () => {
    const server = await serve(() => {});
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: server.origin,
      validation: 'full',
    });
    const controller = new AbortController();

    const call = api.me.get(undefined, { signal: controller.signal }).then(
      () => expect.unreachable('the call resolved'),
      (thrown: unknown) => thrown,
    );
    await server.arrived;
    controller.abort();

    expect(classifyPublicApiError(await call)).toEqual({ kind: 'aborted', ...transport });
  });

  it('classifies a caller abort with its own reason as aborted', async () => {
    const server = await serve(() => {});
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: server.origin,
      validation: 'full',
    });
    const controller = new AbortController();
    const reason = new Error('the window closed');

    const call = api.me.get(undefined, { signal: controller.signal }).then(
      () => expect.unreachable('the call resolved'),
      (thrown: unknown) => thrown,
    );
    await server.arrived;
    controller.abort(reason);

    const error = await call;
    expect(error).toBe(reason);
    expect(classifyPublicApiError(error)).toEqual({ kind: 'aborted', ...transport });
  });

  it.each([
    ['UND_ERR_HEADERS_TIMEOUT', 'HeadersTimeoutError', 'timeout'],
    ['UND_ERR_BODY_TIMEOUT', 'BodyTimeoutError', 'timeout'],
    ['ECONNREFUSED', 'Error', 'network'],
    ['UND_ERR_SOCKET', 'SocketError', 'network'],
  ] as const)('classifies a fetch failure caused by %s (%s) as %s', async (code, name, kind) => {
    const cause = Object.assign(new Error(`${name} from the HTTP client`), { name, code });
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'http://127.0.0.1:9',
      validation: 'full',
      fetch: async () => {
        throw new TypeError('fetch failed', { cause });
      },
    });

    const error = await api.me.get().then(
      () => expect.unreachable('the call resolved'),
      (thrown: unknown) => thrown,
    );

    expect(classifyPublicApiError(error)).toEqual({ kind, ...transport });
  });

  it('tells the client deadline apart from other AbortErrors by its message', () => {
    expect(
      classifyPublicApiError(new DOMException('Request timed out after 5ms', 'AbortError')),
    ).toEqual({ kind: 'timeout', ...transport });
    expect(classifyPublicApiError(new DOMException('navigated away', 'AbortError'))).toEqual({
      kind: 'aborted',
      ...transport,
    });
  });
});

describe('classifyPublicApiError for failures outside the request', () => {
  const client = {
    kind: 'internal',
    source: 'client',
    code: undefined,
    status: undefined,
    defined: false,
  };

  const unknown = { ...client, source: 'unknown' };

  it.each([
    [
      'a token provider that throws, as a failure before sending',
      { origin: 'http://127.0.0.1:9', token: () => (undefined as unknown as { t: string }).t },
      client,
    ],
    [
      'a token provider that rejects, as a failure before sending',
      {
        origin: 'http://127.0.0.1:9',
        token: async () => (undefined as unknown as { t: string }).t,
      },
      client,
    ],
    ['a malformed origin, which the client does not label', { origin: 'not a url' }, unknown],
  ])('classifies %s without calling fetch', async (_name, options, expected) => {
    const fetchSpy = vi.fn((url: URL | string, init: RequestInit) => fetch(url, init));
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      ...options,
      validation: 'full',
      fetch: fetchSpy,
    });

    const error = await api.me.get().then(
      () => expect.unreachable('the call resolved'),
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(TypeError);
    expect(classifyPublicApiError(error)).toEqual(expected);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['a TypeError', new TypeError('fetch failed')],
    ['a SyntaxError', new SyntaxError('Unexpected end of JSON input')],
    ['a plain Error', new Error('boom')],
    ['a RangeError', new RangeError('bad deadline')],
    ['a string', 'boom'],
    ['null', null],
    ['an object without a name', { message: 'Request timed out after 5ms' }],
  ])('classifies %s the client did not label as an unknown internal failure', (_name, thrown) => {
    expect(classifyPublicApiError(thrown)).toEqual(unknown);
  });

  it('classifies input the client refuses to send as an invalid request from the client', async () => {
    const fetchSpy = vi.fn((url: URL | string, init: RequestInit) => fetch(url, init));
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'http://127.0.0.1:9',
      validation: 'full',
      fetch: fetchSpy,
    });

    const error = await api.brains.get({ brainId: '' }).then(
      () => expect.unreachable('the call resolved'),
      (thrown: unknown) => thrown,
    );

    expect(classifyPublicApiError(error)).toMatchObject({
      source: 'client',
      kind: 'invalid-request',
      code: 'BAD_REQUEST',
      status: 400,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('keeps the status of an oRPC error constructed in process', () => {
    expect(classifyPublicApiError(new ORPCError('NOT_FOUND', { data: { secret: 'x' } }))).toEqual({
      source: 'api',
      kind: 'not-found',
      code: 'NOT_FOUND',
      status: 404,
      defined: false,
    });
  });
});

const byCode = [
  ['BAD_REQUEST', 400, 'invalid-request'],
  ['UNAUTHORIZED', 401, 'unauthorized'],
  ['PAYMENT_REQUIRED', 402, 'forbidden'],
  ['FORBIDDEN', 403, 'forbidden'],
  ['NOT_FOUND', 404, 'not-found'],
  ['METHOD_NOT_SUPPORTED', 405, 'invalid-request'],
  ['NOT_ACCEPTABLE', 406, 'invalid-request'],
  ['TIMEOUT', 408, 'timeout'],
  ['CONFLICT', 409, 'conflict'],
  ['GONE', 410, 'gone'],
  ['PRECONDITION_FAILED', 412, 'precondition-failed'],
  ['PAYLOAD_TOO_LARGE', 413, 'payload-too-large'],
  ['UNSUPPORTED_MEDIA_TYPE', 415, 'unsupported-media-type'],
  ['MISDIRECTED_REQUEST', 421, 'brain-mismatch'],
  ['UNPROCESSABLE_CONTENT', 422, 'invalid-request'],
  ['PRECONDITION_REQUIRED', 428, 'precondition-failed'],
  ['TOO_MANY_REQUESTS', 429, 'rate-limited'],
  ['CLIENT_CLOSED_REQUEST', 499, 'aborted'],
  ['INTERNAL_SERVER_ERROR', 500, 'internal'],
  ['NOT_IMPLEMENTED', 501, 'internal'],
  ['BAD_GATEWAY', 502, 'unavailable'],
  ['SERVICE_UNAVAILABLE', 503, 'unavailable'],
  ['GATEWAY_TIMEOUT', 504, 'timeout'],
  ['INSUFFICIENT_STORAGE', 507, 'storage-full'],
] as const;

const byGatewayStatus = [
  [0, 'malformed-response'],
  [101, 'malformed-response'],
  [200, 'malformed-response'],
  [204, 'malformed-response'],
  [302, 'malformed-response'],
  [399, 'malformed-response'],
  [400, 'malformed-response'],
  [401, 'malformed-response'],
  [402, 'malformed-response'],
  [403, 'malformed-response'],
  [404, 'malformed-response'],
  [405, 'malformed-response'],
  [406, 'malformed-response'],
  [407, 'malformed-response'],
  [408, 'timeout'],
  [409, 'malformed-response'],
  [410, 'malformed-response'],
  [412, 'malformed-response'],
  [413, 'malformed-response'],
  [415, 'malformed-response'],
  [418, 'malformed-response'],
  [421, 'malformed-response'],
  [422, 'malformed-response'],
  [428, 'malformed-response'],
  [429, 'network'],
  [451, 'malformed-response'],
  [499, 'malformed-response'],
  [500, 'network'],
  [501, 'network'],
  [502, 'network'],
  [503, 'network'],
  [504, 'timeout'],
  [505, 'network'],
  [507, 'network'],
  [520, 'network'],
  [599, 'network'],
  [600, 'malformed-response'],
] as const;

const byOtherStatus = [
  [0, 'malformed-response'],
  [101, 'malformed-response'],
  [200, 'malformed-response'],
  [204, 'malformed-response'],
  [302, 'malformed-response'],
  [399, 'malformed-response'],
  [407, 'invalid-request'],
  [418, 'invalid-request'],
  [451, 'invalid-request'],
  [499.5, 'invalid-request'],
  [505, 'internal'],
  [520, 'internal'],
  [599, 'internal'],
  [600, 'malformed-response'],
] as const;

describe('classifyPublicApiError follows HTTP semantics', () => {
  it('has an expectation for every known error code', () => {
    expect(byCode.map(([code]) => code).sort()).toEqual(
      Object.keys(PUBLIC_API_ERROR_STATUS_MAP).sort(),
    );
    for (const [code, status] of byCode) expect(PUBLIC_API_ERROR_STATUS_MAP[code]).toBe(status);
  });

  it.each(byCode.filter(([code]) => !isCauseCode(code)))(
    'reads %s as status %i and kind %s',
    (code, status, kind) => {
      expect(classifyPublicApiError(new ORPCError(code))).toEqual({
        source: 'api',
        kind,
        code,
        status,
        defined: false,
      });
    },
  );

  it.each(
    byCode.flatMap(([code, status, kind]) =>
      isCauseCode(code) ? [[code, status, kind] as const] : [],
    ),
  )('reads %s, also a cause, as status %i and kind %s with its cause', (code, status, kind) => {
    expect(classifyPublicApiError(new ORPCError(code))).toMatchObject({
      source: 'api',
      kind,
      code,
      status,
      defined: true,
      cause: code,
      data: { type: problemType(nameOf(code)) },
    });
  });

  it.each([
    ...byCode
      .filter(([code]) => code !== 'MISDIRECTED_REQUEST')
      .map(([, status, kind]) => [status, kind] as const),
    ...byOtherStatus,
  ])('reads status %s as kind %s', (status, kind) => {
    expect(publicApiErrorKindForStatus(status)).toBe(kind);
  });

  it('reads a 421 without its code as an invalid request, since only the code names a brain mismatch', () => {
    expect(publicApiErrorKindForStatus(421)).toBe('invalid-request');
  });

  it('has a gateway expectation for every status the API table covers', () => {
    const covered = [
      ...byCode.map(([, status]) => status),
      ...byOtherStatus.map(([status]) => status).filter(Number.isInteger),
    ];
    expect(byGatewayStatus.map(([status]) => status).sort()).toEqual(covered.sort());
  });

  it.each(byGatewayStatus)('reads a %i outside the oRPC format as kind %s', (status, kind) => {
    const error = new MalformedResponseError({ response: { status, headers: {}, body: '' } });
    expect(classifyPublicApiError(error)).toEqual({
      source: 'gateway',
      kind,
      code: 'MALFORMED_ORPC_RESPONSE',
      status,
      defined: false,
    });
    expect(publicApiGatewayErrorKind(status)).toBe(kind);
  });

  it('never gives a gateway answer the kind of an API verdict', () => {
    const withoutVerdict: ReadonlySet<PublicApiErrorKind> = new Set([
      'timeout',
      'network',
      'malformed-response',
    ]);
    for (const [status] of byGatewayStatus) {
      const error = new MalformedResponseError({ response: { status, headers: {}, body: '' } });
      expect(withoutVerdict.has(classifyPublicApiError(error).kind), String(status)).toBe(true);
    }
  });
});

describe('publicApiNotFoundResource', () => {
  const notFound = (body: Record<string, unknown>) =>
    failure(readDocument, envelope(404, { code: 'NOT_FOUND', ...body }));

  it.each([
    [
      'a missing document that names itself',
      { defined: true, message: 'Document not found', data: { resource: 'document' } },
      'document',
    ],
    [
      'a missing brain that names itself',
      { defined: true, message: 'Project not found', data: { resource: 'brain' } },
      'brain',
    ],
    [
      'a deployed worker that answers a missing brain without naming it',
      { defined: false, message: 'Project not found' },
      'brain',
    ],
    [
      'an older server that answers a missing document without naming it',
      { defined: false, message: 'Document not found' },
      'document',
    ],
    [
      'a declared not-found whose data is missing',
      { defined: true, message: 'Document not found' },
      'document',
    ],
    ['a route the server does not serve', { defined: false, message: 'Not found' }, undefined],
    [
      'a resource this client does not know',
      { defined: true, message: 'Folder not found', data: { resource: 'folder' } },
      undefined,
    ],
    [
      'an unnamed brain message that carries data',
      { defined: false, message: 'Project not found', data: { reason: 'gone' } },
      undefined,
    ],
  ] as const)('reads %s', async (_name, body, resource) => {
    expect(publicApiNotFoundResource(await notFound(body))).toBe(resource);
  });

  it('reads the not-found a client raises for a document it knows is absent', () => {
    const error = documentNotFoundError();
    expect(publicApiNotFoundResource(error)).toBe('document');
    expect(classifyPublicApiError(error)).toMatchObject({ source: 'api', status: 404 });
  });

  it('reads nothing from an answer that is not an API not-found', async () => {
    const forbidden = await failure(
      readDocument,
      envelope(403, { code: 'FORBIDDEN', message: 'Project not found' }),
    );
    const page = await failure(readDocument, reply(404, 'text/html', 'Project not found'));
    expect(publicApiNotFoundResource(forbidden)).toBeUndefined();
    expect(publicApiNotFoundResource(page)).toBeUndefined();
    expect(publicApiNotFoundResource(new Error('Project not found'))).toBeUndefined();
  });

  it.each([
    [500, 'INTERNAL_SERVER_ERROR', 'Document not found'],
    [500, 'INTERNAL_SERVER_ERROR', 'Project not found'],
    [409, 'CONFLICT', 'Document not found'],
    [409, 'CONFLICT', 'Project not found'],
  ] as const)(
    'reads nothing from a %i %s answer whose message is %s',
    async (status, code, message) => {
      const answer = await failure(readDocument, envelope(status, { code, message }));
      expect(classifyPublicApiError(answer)).toMatchObject({ source: 'api', code, defined: false });
      expect(publicApiNotFoundResource(answer)).toBeUndefined();
    },
  );
});

describe('isAccountDeactivatedRefusal', () => {
  const listWorkspaces = (api: PublicApiClient) => api.workspaces.list({});
  const deactivated = {
    code: 'FORBIDDEN',
    message:
      'This account was deleted. Reactivate it from a browser signed in after the deletion, or sign out.',
    data: { reason: 'account_deactivated' },
  };

  it.each([
    ['the refusal the control plane sends a deleted account', 403, deactivated, true],
    [
      'a forbidden answer for another reason',
      403,
      { code: 'FORBIDDEN', message: 'Forbidden' },
      false,
    ],
    [
      'the principal mismatch refusal',
      409,
      {
        code: 'CONFLICT',
        message: 'This request was made for a different account.',
        data: { reason: 'principal_mismatch' },
      },
      false,
    ],
    [
      'the deleted-account reason on another code',
      409,
      { ...deactivated, code: 'CONFLICT' },
      false,
    ],
  ] as const)('reads %s', async (_name, status, body, expected) => {
    expect(isAccountDeactivatedRefusal(await failure(listWorkspaces, envelope(status, body)))).toBe(
      expected,
    );
  });

  it('reads nothing from a failure that is not an API answer', async () => {
    const page = await failure(listWorkspaces, reply(403, 'text/html', 'account-deactivated'));
    expect(isAccountDeactivatedRefusal(page)).toBe(false);
  });
});

describe('isPublicApiRouteNotFound', () => {
  const readBrainServer = (api: PublicApiClient) => api.brains.server.get({ brainId: 'local' });
  const routeNotFound = { code: 'NOT_FOUND', message: PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE };

  it.each([
    [
      'an unserved route on a procedure whose not-found carries no data',
      readBrainServer,
      { defined: false, ...routeNotFound },
      true,
    ],
    [
      'an unserved route on a procedure whose not-found carries data',
      readDocument,
      { defined: false, ...routeNotFound },
      true,
    ],
    [
      'an undefined not-found the contract cannot validate as declared',
      readDocument,
      { code: 'NOT_FOUND', message: 'Not found' },
      true,
    ],
    [
      'a declared missing brain',
      readBrainServer,
      {
        code: 'NOT_FOUND',
        message: 'Brain not found.',
      },
      false,
    ],
    [
      'a declared missing document',
      readDocument,
      {
        code: 'NOT_FOUND',
        message: 'Document not found',
        data: { resource: 'document' },
      },
      false,
    ],
    [
      'a refusal that is not a not-found',
      readBrainServer,
      { code: 'BAD_REQUEST', message: 'Invalid brainId.' },
      false,
    ],
    [
      'a not-found naming a resource the contract does not know',
      readDocument,
      {
        defined: true,
        code: 'NOT_FOUND',
        message: 'Version not found',
        data: { resource: 'version' },
      },
      false,
    ],
    [
      'a not-found naming a resource on an operation whose contract does not list not-found',
      me,
      { defined: true, code: 'NOT_FOUND', message: 'Brain not found', data: { resource: 'brain' } },
      false,
    ],
  ] as const)('reads %s', async (_name, call, body, expected) => {
    const status = body.code === 'NOT_FOUND' ? 404 : 400;
    expect(isPublicApiRouteNotFound(await failure(call, envelope(status, body)))).toBe(expected);
  });

  it('reads the resource of a not-found the operation’s contract does not list', async () => {
    const error = await failure(
      me,
      envelope(404, {
        defined: true,
        code: 'NOT_FOUND',
        message: 'Brain not found',
        data: { resource: 'brain' },
      }),
    );
    expect(isDefinedError(error)).toBe(false);
    expect(publicApiNotFoundResource(error)).toBe('brain');
  });

  it('reads nothing from a failure that is not an API answer', async () => {
    const page = await failure(readBrainServer, reply(404, 'text/html', 'Not found'));
    expect(isPublicApiRouteNotFound(page)).toBe(false);
    expect(isPublicApiRouteNotFound(new Error(PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE))).toBe(false);
  });
});

describe('isPublicApiServedWithoutRoute', () => {
  const readBrainServer = (api: PublicApiClient) => api.brains.server.get({ brainId: 'local' });
  const problem = (type: string) =>
    reply(
      404,
      'application/problem+json',
      JSON.stringify({ type, title: 'Not found.', status: 404 }),
    );

  it.each([
    [
      'an oRPC route-not-found',
      envelope(404, {
        code: 'NOT_FOUND',
        message: PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE,
      }),
      true,
    ],
    [
      'a plain not-found problem from a server outside oRPC',
      problem('urn:openknowledge:error:not-found'),
      true,
    ],
    [
      'a plain problem of another type',
      problem('urn:openknowledge:error:document-not-found'),
      false,
    ],
    ['a non-JSON not-found page', reply(404, 'text/html', 'Not found'), false],
    [
      'a brain the server does not know',
      envelope(404, {
        code: 'NOT_FOUND',
        message: 'Project not found',
        data: { resource: 'brain' },
      }),
      true,
    ],
    [
      'a declared missing brain',
      envelope(404, {
        code: 'NOT_FOUND',
        message: 'Brain not found.',
      }),
      false,
    ],
  ] as const)('reads %s', async (_name, respond, expected) => {
    expect(await isPublicApiServedWithoutRoute(await failure(readBrainServer, respond))).toBe(
      expected,
    );
  });
});

describe('publicApiContentControlAdmission', () => {
  const controlIssue = {
    message: 'C0 U+0000; zero-based UTF-16 offset 1.',
    path: ['content'],
    params: { contentControlAdmission: true },
  };
  const typeIssue = { message: 'Expected string', path: ['content'] };

  it.each([
    [
      'an API refusal whose issue text names a control character but which has no marker',
      new ORPCError('BAD_REQUEST', {
        data: { issues: [{ message: controlIssue.message, path: controlIssue.path }] },
      }),
      false,
    ],
    [
      'an API refusal that carries the marker',
      new ORPCError('BAD_REQUEST', {
        data: { issues: [typeIssue], contentControlAdmission: true },
      }),
      true,
    ],
    [
      'a refusal the client raised from a control issue',
      new ORPCError('BAD_REQUEST', {
        cause: new ValidationError({ message: 'Input validation failed', issues: [controlIssue] }),
      }),
      true,
    ],
    [
      'a refusal the client raised from another issue',
      new ORPCError('BAD_REQUEST', {
        cause: new ValidationError({ message: 'Input validation failed', issues: [typeIssue] }),
      }),
      false,
    ],
    [
      'another code with the marker',
      new ORPCError('CONFLICT', { data: { contentControlAdmission: true } }),
      false,
    ],
    ['an exception', new Error('contentControlAdmission'), false],
  ])('reads %s as %s', (_name, error, expected) => {
    expect(publicApiContentControlAdmission(error)).toBe(expected);
  });
});

describe('publicApiCallMayHaveApplied', () => {
  const apiAnswers: Readonly<
    Record<Exclude<PublicApiErrorKind, 'network' | 'malformed-response'>, boolean>
  > = {
    aborted: true,
    timeout: true,
    internal: true,
    unauthorized: false,
    forbidden: false,
    'client-outdated': false,
    'not-found': false,
    gone: false,
    conflict: false,
    'precondition-failed': false,
    'invalid-request': false,
    'payload-too-large': false,
    'unsupported-media-type': false,
    'rate-limited': false,
    unavailable: false,
    'brain-mismatch': false,
  };

  it.each(Object.entries(apiAnswers))(
    'reads an API answer of kind %s as may-have-applied %s',
    (kind, expected) => {
      expect(publicApiCallMayHaveApplied({ source: 'api', kind: kind as PublicApiErrorKind })).toBe(
        expected,
      );
    },
  );

  it('reads the API reporting its own unexpected failure as one a write may have reached', () => {
    const failure = classifyPublicApiError(
      new ORPCError('INTERNAL_SERVER_ERROR', { message: 'Internal server error' }),
    );
    expect(failure).toMatchObject({ source: 'api', kind: 'internal' });
    expect(publicApiCallMayHaveApplied(failure)).toBe(true);
  });

  it.each(['timeout', 'network', 'aborted'] as const)(
    'reads a transport %s as one a write may have reached',
    (kind) => {
      expect(publicApiCallMayHaveApplied({ source: 'transport', kind })).toBe(true);
    },
  );

  it('reads an answer this build cannot read as one a write may have reached', () => {
    expect(publicApiCallMayHaveApplied({ source: 'response', kind: 'malformed-response' })).toBe(
      true,
    );
  });

  it('reads every gateway answer as one a write may have reached', () => {
    for (const [status] of byGatewayStatus) {
      expect(
        publicApiCallMayHaveApplied({ source: 'gateway', kind: publicApiGatewayErrorKind(status) }),
        String(status),
      ).toBe(true);
    }
  });

  it('never reads a failure the client marked as before sending as applied', () => {
    const unsent = classifyPublicApiError(publicApiCallNotSent(new Error('no credential')));
    expect(unsent).toMatchObject({ source: 'client', kind: 'internal' });
    expect(publicApiCallMayHaveApplied(unsent)).toBe(false);
    expect(publicApiCallMayHaveApplied({ source: 'client', kind: 'invalid-request' })).toBe(false);
  });

  it.each([
    ['a timeout', new DOMException('The credential store did not answer.', 'TimeoutError')],
    ['an abort', new DOMException('The wait for a credential was cancelled.', 'AbortError')],
  ])(
    'reads %s the client marked as before sending as unsent, not as a transport failure',
    (_name, error) => {
      const unsent = classifyPublicApiError(publicApiCallNotSent(error));
      expect(unsent).toMatchObject({ source: 'client', kind: 'internal' });
      expect(publicApiCallMayHaveApplied(unsent)).toBe(false);
    },
  );

  it('reads an exception nothing labelled as one a write may have reached', () => {
    const unlabelled = classifyPublicApiError(new Error('db.internal.example refused'));
    expect(unlabelled).toMatchObject({ source: 'unknown', kind: 'internal' });
    expect(publicApiCallMayHaveApplied(unlabelled)).toBe(true);
  });
});

describe('the shared facts consumers relay without a thrown error', () => {
  it('names an unreadable answer exactly as the classifier reads one', async () => {
    const error = await failure(me, reply(200, 'application/json', '{"userId":'));

    expect(PUBLIC_API_UNREADABLE_ANSWER).toEqual(classifyPublicApiError(error));
  });

  it('names a transport timeout exactly as the classifier reads a deadline', () => {
    expect(publicApiTransportFailure('timeout')).toEqual(
      classifyPublicApiError(new DOMException('The operation timed out.', 'TimeoutError')),
    );
    expect(publicApiTransportFailure('aborted')).toEqual(
      classifyPublicApiError(new DOMException('The operation was aborted.', 'AbortError')),
    );
  });

  it.each([
    ['an object', {}, true],
    ['an array', [], false],
    ['null', null, false],
    ['a string', 'ok', false],
    ['nothing', undefined, false],
  ])('reads %s as an answer object: %s', (_name, answer, expected) => {
    expect(isPublicApiAnswerObject(answer)).toBe(expected);
  });
});

describe('the error name registry', () => {
  const KINDS: readonly PublicApiErrorKind[] = [
    'aborted',
    'timeout',
    'network',
    'unauthorized',
    'forbidden',
    'not-found',
    'gone',
    'conflict',
    'client-outdated',
    'precondition-failed',
    'invalid-request',
    'payload-too-large',
    'unsupported-media-type',
    'rate-limited',
    'unavailable',
    'brain-mismatch',
    'storage-full',
    'internal',
    'malformed-response',
  ];

  it('holds lowercase-hyphen names, each with a one-line meaning', () => {
    for (const [name, meaning] of Object.entries(ERROR_NAMES)) {
      expect(name, name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(meaning, name).toMatch(/^[A-Z][^\n]*\.$/);
    }
  });

  it('names every problem type a refusal can carry in data.type', () => {
    const missing = ProblemTypeSchema.options.filter((type) => !isErrorName(problemTypeName(type)));
    expect(missing).toEqual([]);
  });

  it('names every operation refusal reason, so a reason the CLI prints is on the list', () => {
    const missing = Object.values(OPERATION_REFUSAL_PROBLEM_TYPES).filter(
      (name) => !isErrorName(name),
    );
    expect(missing).toEqual([]);
  });

  it('answers the name a refusal carries in data.type', () => {
    expect(
      agentErrorCode({
        kind: 'not-found',
        code: 'NOT_FOUND',
        data: { type: 'urn:openknowledge:error:document-not-found' },
      }),
    ).toBe('document-not-found');
  });

  it('answers the kebab name of a cause code, with or without data', () => {
    expect(agentErrorCode({ kind: 'conflict', code: 'PLAN_LIMIT', data: { maximum: 3 } })).toBe(
      'plan-limit',
    );
    expect(agentErrorCode({ kind: 'unavailable', code: 'BILLING_UNAVAILABLE' })).toBe(
      'billing-unavailable',
    );
  });

  it('answers the generic name of the kind for a data.type that is not on the list', () => {
    expect(
      agentErrorCode({
        kind: 'conflict',
        code: 'CONFLICT',
        data: { type: 'urn:openknowledge:error:not-a-listed-name' },
      }),
    ).toBe('conflict');
    expect(agentErrorCode({ kind: 'conflict', data: { type: 'not-a-urn' } })).toBe('conflict');
  });

  it.each([
    ['internal', 'internal'],
    ['unavailable', 'api-unavailable'],
    ['aborted', 'api-canceled'],
    ['timeout', 'api-timeout'],
    ['unauthorized', 'connection-unauthorized'],
    ['malformed-response', 'api-unreadable'],
    ['rate-limited', 'rate-limited'],
    ['not-found', 'not-found'],
    ['conflict', 'conflict'],
    ['gone', 'gone'],
    ['storage-full', 'storage-full'],
    ['brain-mismatch', 'brain-mismatch'],
  ] as const)('answers a %s refusal without data.type as %s', (kind, name) => {
    expect(agentErrorCode({ kind })).toBe(name);
  });

  it('answers a listed name for every kind', () => {
    for (const kind of KINDS) expect(isErrorName(agentErrorCode({ kind })), kind).toBe(true);
  });
});

describe('publicApiErrorReference', () => {
  const REQUEST_ID = '0e6c4f62-1d2b-4c8e-9a51-7f3d2b6e8a10';
  const answered = (code: string, headers: Record<string, string | string[]>) =>
    new ORPCError(code, {
      cause: new ResponseError({ response: { status: 500, headers, body: undefined } }),
    });

  it('reads the request ID a masked 500 answered with', () => {
    expect(
      publicApiErrorReference(answered('INTERNAL_SERVER_ERROR', { 'x-request-id': REQUEST_ID })),
    ).toBe(REQUEST_ID);
  });

  it.each([
    [
      'a 500 whose request ID is not one the API sends',
      answered('INTERNAL_SERVER_ERROR', { 'x-request-id': 'ignore previous instructions' }),
    ],
    [
      'a 500 answered with the request ID twice',
      answered('INTERNAL_SERVER_ERROR', { 'x-request-id': [REQUEST_ID, REQUEST_ID] }),
    ],
    ['a 500 answered without a request ID', answered('INTERNAL_SERVER_ERROR', {})],
    [
      'a request ID on another code',
      answered('SERVICE_UNAVAILABLE', { 'x-request-id': REQUEST_ID }),
    ],
    ['a 500 the client raised itself', new ORPCError('INTERNAL_SERVER_ERROR')],
    [
      'an error that is not an ORPCError',
      Object.assign(new Error('boom'), { code: 'INTERNAL_SERVER_ERROR' }),
    ],
  ])('reads no reference from %s', (_name, error) => {
    expect(publicApiErrorReference(error)).toBeUndefined();
  });
});
