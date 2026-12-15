import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  CONNECTION_TYPE_HEADER,
  type ConnectionTypeReading,
  type ProblemType,
  readConnectionType,
} from '@inkeep/openknowledge-core';
import {
  GUARD_REFUSALS,
  type LocalGuardCause,
  listsLocalGuardRefusal,
} from '@inkeep/openknowledge-core/public-api';
import { problemType } from '@inkeep/openknowledge-core/schemas/api';
import {
  admitRequestOrigin,
  HOST_NOT_ADMITTED_REMEDIATION,
  isHostAdmitted,
  isPeerAdmitted,
  type OriginAdmission,
  stampIngressContext,
} from '../ingress-policy.ts';
import type { PinoLogger } from '../logger.ts';
import { isPublicApiPath, publicApiErrorEnvelope } from '../public-api/handler.ts';
import { getLogger, type RuntimeLogger } from '../runtime-logger.ts';
import {
  API_CORS_ALLOW_HEADERS,
  API_CORS_ALLOW_METHODS,
  API_CORS_EXPOSE_HEADERS,
  PUBLIC_API_CORS_EXPOSE_HEADERS,
} from './api-cors.ts';
import { answeredStatus, recordClientClose } from './client-disconnect.ts';
import { errorResponse, recordApiProblem } from './error-response.ts';
import {
  getRequestId,
  REQUEST_ID_HEADER,
  rememberRequestId,
  resolveRequestId,
} from './request-id.ts';

type LocalForbiddenCause = {
  [Cause in LocalGuardCause]: (typeof GUARD_REFUSALS)[Cause]['code'] extends
    | 'LOOPBACK_REQUIRED'
    | 'HOST_NOT_ALLOWED'
    | 'INVALID_ORIGIN'
    ? Cause
    : never;
}[LocalGuardCause];

interface ForbiddenOptions {
  readonly handler: string;
  readonly detail?: string;
}

function answerForbidden(
  request: IncomingMessage,
  response: ServerResponse,
  type: ProblemType,
  cause: LocalForbiddenCause | undefined,
  title: string,
  options: ForbiddenOptions,
): void {
  const path = request.url?.split('?')[0];
  if (path === undefined || !isPublicApiPath(path)) {
    errorResponse(response, 403, type, title, options);
    return;
  }
  const requestId = getRequestId(request) ?? resolveRequestId(request);
  rememberRequestId(request, requestId);
  recordApiProblem(
    { type, title, status: 403, instance: `urn:uuid:${randomUUID()}`, detail: options.detail },
    { handler: options.handler, requestId },
  );
  const envelope = publicApiErrorEnvelope(
    cause === undefined ? 'FORBIDDEN' : GUARD_REFUSALS[cause].code,
    options.detail === undefined ? title : `${title} ${options.detail}`,
    {
      headers: { [REQUEST_ID_HEADER]: requestId },
      defined: cause !== undefined && listsLocalGuardRefusal(cause, request.method ?? 'GET', path),
    },
    cause === undefined ? { type } : undefined,
  );
  response.writeHead(envelope.status, envelope.headers);
  response.end(envelope.body);
}

export function respondForbidden(
  request: IncomingMessage,
  response: ServerResponse,
  cause: LocalForbiddenCause,
  title: string,
  options: ForbiddenOptions,
): void {
  answerForbidden(
    request,
    response,
    problemType(GUARD_REFUSALS[cause].problem),
    cause,
    title,
    options,
  );
}

export function respondInstanceSecretRefused(
  request: IncomingMessage,
  response: ServerResponse,
  title: string,
  options: ForbiddenOptions,
): void {
  answerForbidden(
    request,
    response,
    'urn:openknowledge:error:forbidden',
    undefined,
    title,
    options,
  );
}

export interface ApiRequestBoundaryOptions {
  log: PinoLogger;
  ephemeral?: boolean;
  routeTemplate: string;
  isApiRequest: boolean;
  isMutating: boolean;
  allowedMethods?: string;
}

export type ApiRequestBoundaryResult =
  | { handled: true }
  | {
      handled: false;
      method: string;
      requestId: string | undefined;
      connectionType: ConnectionTypeReading;
    };

interface IngressGateOptions {
  handler: string;
}

function evaluateRequestOrigin(
  request: IncomingMessage,
  response: ServerResponse,
  { handler }: IngressGateOptions,
): OriginAdmission {
  const admission = admitRequestOrigin(
    request.headers.origin,
    request.method,
    request.headers.host,
  );
  if (!admission.admitted) {
    respondForbidden(request, response, 'origin-not-allowed', 'Origin not allowed.', {
      handler,
      detail: admission.detail,
    });
  }
  return admission;
}

function admitRequestPeerAndHost(
  request: IncomingMessage,
  response: ServerResponse,
  { handler }: IngressGateOptions,
): boolean {
  const peerAddress = request.socket?.remoteAddress;
  if (peerAddress !== undefined && !isPeerAdmitted(peerAddress)) {
    respondForbidden(request, response, 'loopback-required', 'Loopback required.', {
      handler,
    });
    return false;
  }
  if (!isHostAdmitted(request.headers.host)) {
    respondForbidden(request, response, 'host-not-allowed', 'Host header not allowed.', {
      handler,
      detail: HOST_NOT_ADMITTED_REMEDIATION,
    });
    return false;
  }
  return true;
}

function stampApiRequest(
  request: IncomingMessage,
  response: ServerResponse,
  opts: {
    log: Pick<RuntimeLogger, 'info'>;
    routeTemplate: string;
    connectionType: ConnectionTypeReading;
  },
): string {
  const stamped = getRequestId(request);
  if (stamped !== undefined) return stamped;
  const requestId = resolveRequestId(request);
  const method = request.method ?? 'GET';
  rememberRequestId(request, requestId);
  if (typeof response.setHeader === 'function') response.setHeader(REQUEST_ID_HEADER, requestId);
  if (typeof response.once === 'function') {
    const accessStarted = Date.now();
    let accessLogged = false;
    recordClientClose(response);
    const emitAccessLog = () => {
      if (accessLogged) return;
      accessLogged = true;
      const status = answeredStatus(response);
      opts.log.info(
        {
          event: 'api.access',
          requestId,
          method,
          route: opts.routeTemplate,
          status,
          durationMs: Date.now() - accessStarted,
          ...(opts.connectionType === undefined ? {} : { connectionType: opts.connectionType }),
          ...(response.writableFinished ? {} : { aborted: true }),
        },
        `${method} ${opts.routeTemplate} ${status}`,
      );
    };
    response.once('finish', emitAccessLog);
    response.once('close', emitAccessLog);
  }
  return requestId;
}

function connectionTypeOf(request: IncomingMessage): ConnectionTypeReading {
  const value = request.headers[CONNECTION_TYPE_HEADER];
  return readConnectionType(Array.isArray(value) ? value.join(', ') : value);
}

export function stampApiRoute(
  request: IncomingMessage,
  response: ServerResponse,
  routeTemplate: string,
): string {
  return stampApiRequest(request, response, {
    log: getLogger('http'),
    routeTemplate,
    connectionType: connectionTypeOf(request),
  });
}

export function applyApiRequestBoundary(
  request: IncomingMessage,
  response: ServerResponse,
  opts: ApiRequestBoundaryOptions,
): ApiRequestBoundaryResult {
  const url = request.url?.split('?')[0] ?? opts.routeTemplate;

  const method = request.method ?? 'GET';
  const connectionType = connectionTypeOf(request);
  const requestId = opts.isApiRequest
    ? stampApiRequest(request, response, {
        log: opts.log,
        routeTemplate: opts.routeTemplate,
        connectionType,
      })
    : undefined;
  stampIngressContext(request, { requestId, connectionType });

  if (!opts.isApiRequest) return { handled: false, method, requestId, connectionType };
  if (url.startsWith('/api/') && typeof response.setHeader === 'function') {
    response.setHeader('Cache-Control', 'no-store');
  }

  const origin = request.headers.origin;
  const admission = evaluateRequestOrigin(request, response, { handler: 'api-origin-gate' });
  if (!admission.admitted) return { handled: true };
  const publicApiPath = isPublicApiPath(url);
  if (typeof response.setHeader === 'function') {
    if (origin !== undefined) response.setHeader('Vary', 'Origin');
    if (admission.corsGrant) {
      if (origin !== undefined) response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader(
        'Access-Control-Allow-Methods',
        opts.allowedMethods ?? API_CORS_ALLOW_METHODS,
      );
      response.setHeader('Access-Control-Allow-Headers', API_CORS_ALLOW_HEADERS);
      response.setHeader(
        'Access-Control-Expose-Headers',
        publicApiPath ? PUBLIC_API_CORS_EXPOSE_HEADERS : API_CORS_EXPOSE_HEADERS,
      );
    }
  }
  if (request.method === 'OPTIONS') {
    response.writeHead(204);
    response.end();
    return { handled: true };
  }

  const gateHandler = opts.isMutating
    ? 'api-mutating-gate'
    : opts.ephemeral
      ? 'api-ephemeral-gate'
      : 'api-read-gate';
  if (!admitRequestPeerAndHost(request, response, { handler: gateHandler }))
    return { handled: true };

  return { handled: false, method, requestId, connectionType };
}
