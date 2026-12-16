import { BRAIN_ID_HEADER } from '@inkeep/openknowledge-core/public-api';
import { Hono } from 'hono';
import { configGetOperation, configHeadOperation } from './config-api-contract.ts';
import { fetchRequestId } from './http/fetch-request-id.ts';
import { API_PROBLEMS, problemResponse } from './http/fetch-response.ts';
import {
  type ApiProblemEvent,
  createValidatedOperation,
  reportApiProblem,
} from './http/validated-operation.ts';

const CONFIG_HEADERS = {
  'Cache-Control': 'no-store',
  'Access-Control-Allow-Headers': `Content-Type, Authorization, traceparent, tracestate, baggage, X-Request-Id, ${BRAIN_ID_HEADER}`,
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
} as const;

type MaybePromise<T> = T | Promise<T>;

export interface ConfigApiProviders {
  config: (request: Request) => MaybePromise<unknown>;
  onProblem?: (event: ConfigApiProblemEvent) => void;
}

export type ConfigApiProblemEvent = ApiProblemEvent<'config'>;
export type ConfigApi = ReturnType<typeof createConfigApi>;

export function createConfigApi(providers: ConfigApiProviders): Hono {
  const app = new Hono();
  const methodNotAllowed = API_PROBLEMS.MethodNotAllowed;
  const read = createValidatedOperation({
    operation: 'config',
    contract: configGetOperation,
    successStatus: 200,
    provide: (_input, request) => providers.config(request),
    headers: CONFIG_HEADERS,
    onProblem: providers.onProblem,
  });
  app.options(
    configGetOperation.path,
    () => new Response(null, { status: 204, headers: CONFIG_HEADERS }),
  );
  app.on(configGetOperation.method, configGetOperation.path, (c) => read(c.req.raw));
  app.on(configHeadOperation.method, configHeadOperation.path, (c) => read(c.req.raw));
  app.all(configGetOperation.path, (c) =>
    problemResponse(methodNotAllowed.status, methodNotAllowed.type, methodNotAllowed.title, {
      headers: { ...CONFIG_HEADERS, Allow: 'GET, HEAD' },
      requestId: fetchRequestId(c.req.raw),
      onProblem: (problem, requestId) =>
        reportApiProblem(providers.onProblem, {
          operation: 'config',
          problem,
          request: c.req.raw,
          requestId,
        }),
    }),
  );

  return app;
}

export type { AccountLinks } from './config-api-contract.ts';
export { ConfigApiResponseSchema, configApiPaths } from './config-api-contract.ts';
