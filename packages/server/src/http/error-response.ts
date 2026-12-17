import type { ServerResponse } from 'node:http';
import {
  type ProblemDetails,
  ProblemDetailsSchema,
  type ProblemType,
  stripPathspecMagic,
  WebsiteSkillPolicyError,
} from '@inkeep/openknowledge-core';
import type { NestedBrainScopeError } from '../brain-content-scope.ts';
import { SYMLINK_ESCAPE_REFUSAL } from '../content-scope-refusal.ts';
import { getLogger } from '../runtime-logger.ts';
import type {
  ContentScopeAdmissionError,
  ServerMutationShuttingDownError,
} from '../server-content-policy.ts';
import { apiErrorCounter, recordApiProblem } from './api-problem.ts';
import { recordAnswerAfterClose } from './client-disconnect.ts';
import { REQUEST_ID_HEADER, stampedRequestId } from './request-id.ts';

export {
  _resetApiErrorCounterForTest,
  type ApiProblemRecordOptions,
  recordApiProblem,
} from './api-problem.ts';

const log = (): ReturnType<typeof getLogger> => getLogger('http');

export type HttpErrorStatus =
  | 400
  | 401
  | 403
  | 404
  | 405
  | 408
  | 409
  | 410
  | 412
  | 413
  | 415
  | 422
  | 428
  | 429
  | 500
  | 501
  | 502
  | 503
  | 504
  | 507;

type ErrorExtensions = Record<string, unknown> & {
  [K in 'type' | 'title' | 'status' | 'detail']?: never;
};

interface ErrorResponseOptions {
  handler?: string;
  detail?: string;
  extensions?: ErrorExtensions;
  extraHeaders?: Record<string, string>;
  cause?: unknown;
  logLevel?: 'debug' | 'warn' | 'error';
}

function causeNamed<T extends Error>(cause: unknown, name: string): cause is T {
  return cause instanceof Error && cause.name === name;
}

export function errorResponse(
  res: ServerResponse,
  status: HttpErrorStatus,
  type: ProblemType,
  title: string,
  options: ErrorResponseOptions = {},
): void {
  if (options.cause instanceof WebsiteSkillPolicyError) {
    status = 400;
    type = 'urn:openknowledge:error:url-not-allowed';
    title = options.cause.message;
    options = { ...options, detail: undefined };
  }
  if (status === 500 && causeNamed<Error>(options.cause, 'SymlinkLoopError')) {
    status = 400;
    type = 'urn:openknowledge:error:symlink-loop';
    title = SYMLINK_ESCAPE_REFUSAL;
    options = { ...options, detail: undefined };
  }
  if (status === 500 && causeNamed<Error>(options.cause, 'SymlinkEscapeError')) {
    status = 400;
    type = 'urn:openknowledge:error:path-escape';
    title = 'Path resolves outside the content directory or contains a symlink cycle.';
    options = { ...options, detail: undefined };
  }
  if (
    causeNamed<ServerMutationShuttingDownError>(options.cause, 'ServerMutationShuttingDownError')
  ) {
    status = 503;
    type = options.cause.problemType;
    title = options.cause.message;
  }
  if (
    causeNamed<NestedBrainScopeError>(options.cause, 'NestedProjectScopeError') ||
    causeNamed<ContentScopeAdmissionError>(options.cause, 'ContentScopeAdmissionError')
  ) {
    status = 403;
    type = 'urn:openknowledge:error:path-escape';
    title = 'Path is outside this server’s content scope.';
    options = { ...options, detail: options.cause.message };
  }
  const requestId = stampedRequestId(res.req);
  if (recordAnswerAfterClose(res, status)) {
    if (status >= 500) {
      recordApiProblem(
        {
          type,
          title: stripPathspecMagic(title),
          status,
          detail: options.detail === undefined ? undefined : stripPathspecMagic(options.detail),
        },
        {
          cause: options.cause,
          ...(options.extensions ? { extensions: options.extensions } : {}),
          handler: options.handler,
          logLevel: options.logLevel,
          requestId,
        },
      );
    }
    return;
  }
  if (res.headersSent || res.writableEnded || res.destroyed) {
    log().error(
      {
        event: 'api.error.double-write',
        requestId,
        type,
        status,
        handler: options.handler,
      },
      'errorResponse called after headers already sent — suppressed',
    );
    apiErrorCounter().add(1, {
      type: 'urn:openknowledge:error:internal',
      ...(options.handler ? { handler: options.handler } : {}),
    });
    return;
  }

  const body: ProblemDetails = {
    type,
    title: stripPathspecMagic(title),
    status,
    detail: options.detail === undefined ? undefined : stripPathspecMagic(options.detail),
  };
  const validated = ProblemDetailsSchema.safeParse(body);
  if (!validated.success) {
    log().error(
      {
        event: 'api.error.malformed-envelope',
        requestId,
        issues: validated.error.issues,
        body,
        handler: options.handler,
        originalStatus: status,
      },
      'errorResponse produced an invalid ProblemDetails body — emitting fallback',
    );
    const fallbackStatus = 500 as const;
    apiErrorCounter().add(1, {
      type: 'urn:openknowledge:error:internal',
      ...(options.handler ? { handler: options.handler } : {}),
    });
    res.writeHead(fallbackStatus, {
      'Content-Type': 'application/problem+json',
      'X-Content-Type-Options': 'nosniff',
      [REQUEST_ID_HEADER]: requestId,
    });
    res.end(
      JSON.stringify({
        type: 'urn:openknowledge:error:internal' satisfies ProblemType,
        title: 'Internal server error.',
        status: fallbackStatus,
      }),
    );
    return;
  }

  const wireBody: Record<string, unknown> = options.extensions
    ? { ...options.extensions, ...body }
    : body;

  recordApiProblem(body, {
    cause: options.cause,
    ...(options.extensions ? { extensions: options.extensions } : {}),
    handler: options.handler,
    logLevel: options.logLevel,
    requestId,
  });

  let serialized: string;
  try {
    serialized = JSON.stringify(wireBody);
  } catch (stringifyErr) {
    log().error(
      {
        event: 'api.error.unserializable-body',
        requestId,
        bodyKeys: Object.keys(wireBody),
        handler: options.handler,
        originalStatus: status,
        err: stringifyErr,
      },
      'errorResponse wireBody is not JSON-serializable — emitting hardcoded fallback',
    );
    apiErrorCounter().add(1, {
      type: 'urn:openknowledge:error:internal',
      ...(options.handler ? { handler: options.handler } : {}),
    });
    res.writeHead(500, {
      'Content-Type': 'application/problem+json',
      'X-Content-Type-Options': 'nosniff',
      [REQUEST_ID_HEADER]: requestId,
    });
    res.end(
      JSON.stringify({
        type: 'urn:openknowledge:error:internal' satisfies ProblemType,
        title: 'Internal server error.',
        status: 500,
      }),
    );
    return;
  }
  res.writeHead(status, {
    ...options.extraHeaders,
    'Content-Type': 'application/problem+json',
    'X-Content-Type-Options': 'nosniff',
    [REQUEST_ID_HEADER]: requestId,
  });
  res.end(serialized);
}
