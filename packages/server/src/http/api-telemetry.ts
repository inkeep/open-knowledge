import type { ServerResponse } from 'node:http';
import { CONNECTION_TYPE_ATTRIBUTE, type ConnectionTypeReading } from '@inkeep/openknowledge-core';
import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode } from '@opentelemetry/api';
import {
  ATTR_HTTP_REQUEST_METHOD,
  ATTR_HTTP_RESPONSE_STATUS_CODE,
  ATTR_HTTP_ROUTE,
  ATTR_URL_PATH,
  ATTR_URL_SCHEME,
  ATTR_USER_AGENT_ORIGINAL,
} from '@opentelemetry/semantic-conventions';
import { getMeter, getTracer, onTelemetryShutdown } from '../telemetry-api.ts';
import { answeredStatus } from './client-disconnect.ts';

let _httpDurationHist: ReturnType<ReturnType<typeof getMeter>['createHistogram']> | null = null;
onTelemetryShutdown(() => {
  _httpDurationHist = null;
});
function httpDurationHist(): ReturnType<ReturnType<typeof getMeter>['createHistogram']> {
  _httpDurationHist ||= getMeter().createHistogram('http.server.request.duration', {
    description: 'HTTP server request duration in seconds',
    unit: 's',
  });
  return _httpDurationHist;
}

const ROUTE_STATUS_ATTRIBUTE = 'ok.route.status_code';

export interface ApiRequestTelemetryOptions {
  getStatus: () => number;
  response?: ServerResponse;
  getError?: () => Error | undefined;
  method: string;
  requestId: string | undefined;
  routeTemplate: string;
  url: string;
  scheme?: string;
  connectionType?: ConnectionTypeReading;
}

const observedRequests = new WeakSet<object>();

export async function withApiRequestTelemetry<T>(
  request: { headers: Record<string, string | string[] | undefined> },
  opts: ApiRequestTelemetryOptions,
  run: () => Promise<T>,
): Promise<T> {
  if (observedRequests.has(request)) return run();
  observedRequests.add(request);
  const extractedCtx = propagation.extract(ROOT_CONTEXT, request.headers);
  const tracer = getTracer();
  const started = Date.now();
  return context.with(extractedCtx, () =>
    tracer.startActiveSpan(
      `HTTP ${opts.method} ${opts.routeTemplate}`,
      {
        kind: SpanKind.SERVER,
        attributes: {
          [ATTR_HTTP_REQUEST_METHOD]: opts.method,
          [ATTR_HTTP_ROUTE]: opts.routeTemplate,
          [ATTR_URL_PATH]: opts.url,
          [ATTR_URL_SCHEME]: opts.scheme ?? 'http',
          [ATTR_USER_AGENT_ORIGINAL]: request.headers['user-agent'] ?? '',
          'ok.request.id': opts.requestId,
          [CONNECTION_TYPE_ATTRIBUTE]: opts.connectionType,
        },
      },
      async (span) => {
        const outcome = () => {
          const routeStatus = opts.getStatus();
          const status =
            opts.response === undefined ? routeStatus : answeredStatus(opts.response, routeStatus);
          return {
            routeStatus,
            attributes: {
              [ATTR_HTTP_RESPONSE_STATUS_CODE]: status,
              ...(routeStatus === status ? {} : { [ROUTE_STATUS_ATTRIBUTE]: routeStatus }),
            },
          };
        };
        try {
          const result = await run();
          const { routeStatus, attributes } = outcome();
          const error = opts.getError?.();
          if (error) span.recordException(error);
          span.setAttributes(attributes);
          if (routeStatus >= 500) {
            span.setStatus({ code: SpanStatusCode.ERROR, message: `status ${routeStatus}` });
          }
          return result;
        } catch (error) {
          span.recordException(error as Error);
          span.setStatus({
            code: SpanStatusCode.ERROR,
            message: error instanceof Error ? error.message : String(error),
          });
          span.setAttributes(outcome().attributes);
          throw error;
        } finally {
          span.end();
          httpDurationHist().record((Date.now() - started) / 1000, {
            [ATTR_HTTP_REQUEST_METHOD]: opts.method,
            [ATTR_HTTP_ROUTE]: opts.routeTemplate,
            ...outcome().attributes,
          });
        }
      },
    ),
  );
}
