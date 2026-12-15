import { ERROR_STATUSES } from '@inkeep/openknowledge-core/public-api';
import { fileTransferOperation } from '@inkeep/openknowledge-core/public-api/file-transfer-routes';
import { Hono } from 'hono';
import { brainOpenRefusalProblem, brainShuttingDownProblem } from './brain-open-answer.ts';
import { BRAIN_OPENING_RETRY_AFTER_SECONDS, BrainOpenRefusal } from './brain-open-refusal.ts';
import { retiringRouteDeprecation } from './brain-retiring-routes.ts';
import {
  answerUndispatchedPublicApi,
  brainHttpBoundary,
  registeredRouteLabel,
} from './http/brain-http-boundary.ts';
import { problem } from './http/problem.ts';
import type { OriginAdmission } from './ingress-policy.ts';
import { PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS } from './public-api/boundary.ts';
import { ServerMutationShuttingDownError } from './server-content-policy.ts';

type AnswerOptions = {
  readonly admitOrigin?: (
    origin: string,
    method: string,
    host: string | undefined,
  ) => OriginAdmission;
};

function publicApiEnvelope(
  status: number,
  body: Record<string, unknown>,
  retryAfterSeconds: number | string | undefined,
): Response {
  const headers = new Headers({
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  if (retryAfterSeconds !== undefined) headers.set('retry-after', String(retryAfterSeconds));
  return new Response(JSON.stringify(body), { status, headers });
}

function stillOpeningEnvelope(): Response {
  return publicApiEnvelope(
    ERROR_STATUSES.BRAIN_BUSY,
    { defined: true, code: 'BRAIN_BUSY', message: BrainOpenRefusal.opening().message },
    BRAIN_OPENING_RETRY_AFTER_SECONDS,
  );
}

function stillOpeningTransferProblem(): Response {
  return problem(
    ERROR_STATUSES.BRAIN_BUSY,
    'urn:openknowledge:error:brain-busy',
    BrainOpenRefusal.opening().message,
    { extraHeaders: { 'Retry-After': String(BRAIN_OPENING_RETRY_AFTER_SECONDS) } },
  );
}

function answerBrainRequest(
  request: Request,
  options: AnswerOptions,
  envelope: () => Response,
  apiProblem: () => Response,
  transferProblem: () => Response,
): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname.startsWith('/v1/'))
    return answerUndispatchedPublicApi(
      request,
      fileTransferOperation(request.method, pathname) === undefined ? envelope : transferProblem,
    );
  const app = new Hono();
  app.use('/api/*', retiringRouteDeprecation());
  app.use(
    '*',
    brainHttpBoundary({
      routeLabel: registeredRouteLabel([]),
      ...(options.admitOrigin === undefined ? {} : { admitOrigin: options.admitOrigin }),
    }),
  );
  app.all('*', apiProblem);
  return Promise.resolve(app.fetch(request));
}

export function brainStillOpeningResponse(
  request: Request,
  effect: 'read' | 'write',
  options: AnswerOptions = {},
): Promise<Response> {
  const refusal =
    effect === 'read' ? BrainOpenRefusal.opening().forRead() : BrainOpenRefusal.opening();
  return answerBrainRequest(
    request,
    options,
    stillOpeningEnvelope,
    () => brainOpenRefusalProblem(refusal),
    stillOpeningTransferProblem,
  );
}

export function brainShuttingDownResponse(
  request: Request,
  effect: 'read' | 'write',
  options: AnswerOptions = {},
): Promise<Response> {
  const shuttingDown = new ServerMutationShuttingDownError();
  return answerBrainRequest(
    request,
    options,
    () =>
      publicApiEnvelope(
        503,
        {
          defined: true,
          code: 'SERVICE_UNAVAILABLE',
          message: shuttingDown.message,
          data: { type: 'urn:openknowledge:error:api-unavailable' },
        },
        effect === 'read' ? PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS : undefined,
      ),
    () => brainShuttingDownProblem(shuttingDown),
    () =>
      problem(503, 'urn:openknowledge:error:api-unavailable', shuttingDown.message, {
        extraHeaders: {
          connection: 'close',
          ...(effect === 'read' ? { 'Retry-After': PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS } : {}),
        },
      }),
  );
}
