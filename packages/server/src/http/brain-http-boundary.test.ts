import { context, metrics, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { Hono } from 'hono';
import { afterEach, expect, test, vi } from 'vitest';
import { BrainOperationError, CommittedChangeError } from '../brain-operation-error.ts';
import { agentAppendFailure } from '../brain-responses.ts';
import { admitRequestOrigin, OPAQUE_ORIGIN_REFUSAL_DETAIL } from '../ingress-policy.ts';
import { type PublicApiOperations, UNMATCHED_PUBLIC_API_ROUTE } from '../public-api/host.ts';
import * as runtimeLogger from '../runtime-logger.ts';
import { parseDocId } from '../storage/doc-id.ts';
import { CommittedWriteBookkeepingError, CommittedWriteReplayError } from '../storage/providers.ts';
import { shutdownHooks } from '../telemetry-api.ts';
import { API_CORS_ALLOW_HEADERS, API_CORS_ALLOW_METHODS } from './api-cors.ts';
import { _resetApiErrorCounterForTest } from './api-problem.ts';
import {
  brainHttpBoundary,
  brainPublicApiBoundary,
  registeredRouteLabel,
} from './brain-http-boundary.ts';
import { problemResponse } from './fetch-response.ts';

const origin = 'https://cloud.example.com';

const fixtureRouteLabel = registeredRouteLabel(['/api/documents', '/api/document', '/api/pages']);

function fixture() {
  const app = new Hono();
  const dispatch = vi.fn(() =>
    Response.json({ ok: true }, { headers: { Vary: 'Accept-Encoding' } }),
  );
  app.use('/api/*', brainHttpBoundary({ origin, routeLabel: fixtureRouteLabel }));
  app.get('/api/documents', dispatch);
  return { app, dispatch };
}

afterEach(() => vi.restoreAllMocks());

test('labels a request with the registered path it reaches, and anything else as /api/*', () => {
  const label = registeredRouteLabel([
    '/api/*',
    '/api/search',
    '/api/history',
    '/api/history/:version',
  ]);
  expect(
    [
      '/api/search',
      '/api/history',
      '/api/history/abc123',
      '/api/history/',
      '/api/history/abc123/extra',
      '/api/x',
    ].map(label),
  ).toEqual(['/api/search', '/api/history', '/api/history/:version', '/api/*', '/api/*', '/api/*']);
});

test.each(['GET', 'OPTIONS'])('rejects foreign origins before %s dispatch', async (method) => {
  const { app, dispatch } = fixture();
  const response = await app.request(`${origin}/api/documents`, {
    method,
    headers: { Origin: 'https://foreign.example' },
  });
  expect(response.status).toBe(403);
  expect(response.headers.get('access-control-allow-origin')).toBeNull();
  expect(await response.json()).toMatchObject({ type: 'urn:openknowledge:error:invalid-origin' });
  expect(dispatch).not.toHaveBeenCalled();
});

test.each(['GET', 'OPTIONS'])('sets shared headers on admitted %s requests', async (method) => {
  const { app } = fixture();
  const response = await app.request(`${origin}/api/documents`, {
    method,
    headers: { Origin: origin, 'x-request-id': 'request-123' },
  });
  expect(response.status).toBe(method === 'OPTIONS' ? 204 : 200);
  expect(response.headers.get('access-control-allow-origin')).toBe(origin);
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('x-request-id')).toBe('request-123');
  expect(response.headers.get('vary')).toContain('Origin');
  if (method === 'GET') expect(response.headers.get('vary')).toContain('Accept-Encoding');
  const names = (list: string | null) =>
    new Set((list ?? '').split(',').map((name) => name.trim().toLowerCase()));
  expect({
    methods: response.headers.get('access-control-allow-methods'),
    allowed: names(response.headers.get('access-control-allow-headers')),
    exposed: response.headers.get('access-control-expose-headers'),
  }).toEqual({
    methods: API_CORS_ALLOW_METHODS,
    allowed: new Set([
      ...names(API_CORS_ALLOW_HEADERS),
      'mcp-method',
      'mcp-name',
      'mcp-protocol-version',
    ]),
    exposed: 'x-request-id',
  });
});

test('a file: origin is refused on every method, with no CORS grant', async () => {
  const call = (app: Hono, method: string) =>
    app.request('http://127.0.0.1:4317/api/documents', {
      method,
      headers: {
        origin: 'file://',
        'content-type': 'application/json',
        'access-control-request-method': 'POST',
      },
    });
  const { app: cloud } = fixture();
  for (const method of ['GET', 'OPTIONS', 'POST']) {
    const refused = await call(cloud, method);
    expect(refused.status, method).toBe(403);
    expect(refused.headers.get('access-control-allow-origin')).toBeNull();
  }
  const local = new Hono();
  local.use(
    '/api/*',
    brainHttpBoundary({
      routeLabel: fixtureRouteLabel,
      admitOrigin: admitRequestOrigin,
    }),
  );
  local.on(['GET', 'POST'], '/api/documents', () => Response.json({ ok: true }));
  for (const method of ['GET', 'OPTIONS', 'POST']) {
    const response = await call(local, method);
    expect(response.status, method).toBe(403);
    expect(response.headers.get('access-control-allow-origin'), method).toBeNull();
    expect(response.headers.get('access-control-allow-methods'), method).toBeNull();
  }
  const write = await call(local, 'POST');
  expect(((await write.json()) as { detail?: string }).detail).toBe(OPAQUE_ORIGIN_REFUSAL_DETAIL);
  const loopback = await local.request('http://127.0.0.1:4317/api/documents', {
    headers: { origin: 'http://127.0.0.1:4317' },
  });
  expect(loopback.headers.get('access-control-allow-origin')).toBe('http://127.0.0.1:4317');
});

test('retains trace parents, error events, duration metrics, and access logs', async () => {
  const exporter = new InMemorySpanExporter();
  const tracer = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({
    exporter: metricExporter,
    exportIntervalMillis: 60_000,
  });
  const meter = new MeterProvider({ readers: [reader] });
  trace.setGlobalTracerProvider(tracer);
  metrics.setGlobalMeterProvider(meter);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  _resetApiErrorCounterForTest();
  for (const hook of shutdownHooks) hook();
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  vi.spyOn(runtimeLogger, 'getLogger').mockReturnValue(log);
  try {
    const { app } = fixture();
    app.get('/api/document', () =>
      problemResponse(404, 'urn:openknowledge:error:doc-not-found', 'Document not found: x.'),
    );
    const cause = new Error('read failed');
    app.get('/api/pages', () => {
      throw cause;
    });
    app.onError(() =>
      problemResponse(500, 'urn:openknowledge:error:internal', 'Internal server error.'),
    );
    const traceId = '12345678901234567890123456789012';
    for (const path of ['/api/document', '/api/pages']) {
      const response = await app.request(origin + path, {
        headers: {
          'x-request-id': 'request-123',
          traceparent: `00-${traceId}-1234567890123456-01`,
        },
      });
      const problem = await response.json();
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      const span = exporter.getFinishedSpans().at(-1);
      expect(span?.kind).toBe(SpanKind.SERVER);
      expect(span?.spanContext().traceId).toBe(traceId);
      expect(span?.parentSpanContext?.spanId).toBe('1234567890123456');
      expect(span?.attributes).toMatchObject({
        'ok.request.id': 'request-123',
        'ok.error.instance': problem.instance,
        'http.response.status_code': response.status,
      });
      const logger = response.status === 500 ? log.error : log.warn;
      expect(logger).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'api.error',
          instance: problem.instance,
          requestId: 'request-123',
        }),
        expect.any(String),
      );
      expect(log.info).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'api.access', route: path, status: response.status }),
        expect.any(String),
      );
      if (response.status === 500) {
        expect(span?.status.code).toBe(SpanStatusCode.ERROR);
        expect(span?.events).toEqual(
          expect.arrayContaining([expect.objectContaining({ name: 'exception' })]),
        );
      }
    }
    await reader.forceFlush();
    const names = metricExporter
      .getMetrics()
      .flatMap((resource) => resource.scopeMetrics)
      .flatMap((scope) => scope.metrics.map((metric) => metric.descriptor.name));
    expect(names).toEqual(
      expect.arrayContaining(['http.server.request.duration', 'ok.api.error.count']),
    );
  } finally {
    await tracer.shutdown();
    await meter.shutdown();
    trace.disable();
    metrics.disable();
    context.disable();
    propagation.disable();
    _resetApiErrorCounterForTest();
    for (const hook of shutdownHooks) hook();
  }
});

test('a failure after a committed change is classified and traced as its cause', async () => {
  const exporter = new InMemorySpanExporter();
  const tracer = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  trace.setGlobalTracerProvider(tracer);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  for (const hook of shutdownHooks) hook();
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  vi.spyOn(runtimeLogger, 'getLogger').mockReturnValue(log);
  try {
    const { app } = fixture();
    const busy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    app.get('/api/pages', () => {
      throw new CommittedChangeError(busy, 'copy-placement', {});
    });
    app.onError(() =>
      problemResponse(500, 'urn:openknowledge:error:internal', 'Internal server error.'),
    );

    const response = await app.request(`${origin}/api/pages`);

    expect(response.status).toBe(500);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'api.error', error_kind: 'sqlite-busy' }),
      expect.any(String),
    );
    expect(
      exporter
        .getFinishedSpans()
        .at(-1)
        ?.events.filter((event) => event.name === 'exception')
        .map((event) => event.attributes?.['exception.message']),
    ).toEqual(['database is locked']);
  } finally {
    await tracer.shutdown();
    trace.disable();
    context.disable();
    for (const hook of shutdownHooks) hook();
  }
});

test('a /v1 request is measured, traced and logged under its operation route, with the log inside the span', async () => {
  const exporter = new InMemorySpanExporter();
  const tracer = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({
    exporter: metricExporter,
    exportIntervalMillis: 60_000,
  });
  const meter = new MeterProvider({ readers: [reader] });
  trace.setGlobalTracerProvider(tracer);
  metrics.setGlobalMeterProvider(meter);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  for (const hook of shutdownHooks) hook();
  const accessLogs: Array<{
    readonly record: Record<string, unknown>;
    readonly span: { readonly traceId: string; readonly spanId: string } | undefined;
  }> = [];
  const info = vi.fn((record: Record<string, unknown>) => {
    const active = trace.getActiveSpan()?.spanContext();
    accessLogs.push({
      record,
      span: active === undefined ? undefined : { traceId: active.traceId, spanId: active.spanId },
    });
  });
  vi.spyOn(runtimeLogger, 'getLogger').mockReturnValue({
    info,
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  });
  const failure = new Error('serve failed');
  const serve: PublicApiOperations = Object.assign(
    async (request: Request) => {
      if (new URL(request.url).pathname.endsWith('/broken')) throw failure;
      return Response.json({ ok: true });
    },
    {
      routeLabel: async (method: string, pathname: string) =>
        method === 'GET' && pathname.endsWith('/documents/lookup')
          ? '/v1/brains/{brainId}/documents/lookup'
          : method === 'GET' && pathname.endsWith('/broken')
            ? '/v1/brains/{brainId}/documents/broken'
            : undefined,
    },
  );
  try {
    const base = `${origin}/v1/brains/local/documents`;
    expect((await brainPublicApiBoundary(new Request(`${base}/lookup`), serve)).status).toBe(200);
    expect(
      (await brainPublicApiBoundary(new Request(`${base}/lookup`, { method: 'OPTIONS' }), serve))
        .status,
    ).toBe(200);
    expect((await brainPublicApiBoundary(new Request(`${base}/unknown`), serve)).status).toBe(200);
    await expect(brainPublicApiBoundary(new Request(`${base}/broken`), serve)).rejects.toBe(
      failure,
    );

    const spans = exporter.getFinishedSpans();
    const routes = [
      '/v1/brains/{brainId}/documents/lookup',
      '/v1/brains/{brainId}/documents/lookup',
      UNMATCHED_PUBLIC_API_ROUTE,
      '/v1/brains/{brainId}/documents/broken',
    ];
    expect(spans.map((span) => span.name)).toEqual([
      'HTTP GET /v1/brains/{brainId}/documents/lookup',
      'HTTP OPTIONS /v1/brains/{brainId}/documents/lookup',
      'HTTP GET /v1/*',
      'HTTP GET /v1/brains/{brainId}/documents/broken',
    ]);
    expect(spans.map((span) => span.attributes['http.route'])).toEqual(routes);
    expect(spans.map((span) => span.attributes['http.response.status_code'])).toEqual([
      200, 200, 200, 500,
    ]);
    expect(spans.at(-1)?.status.code).toBe(SpanStatusCode.ERROR);
    expect(accessLogs.map(({ record }) => [record.route, record.status])).toEqual(
      routes.map((route, index) => [route, index === 3 ? 500 : 200]),
    );
    expect(accessLogs.map(({ span }) => span)).toEqual(
      spans.map((span) => ({
        traceId: span.spanContext().traceId,
        spanId: span.spanContext().spanId,
      })),
    );

    await reader.forceFlush();
    const durations = metricExporter
      .getMetrics()
      .flatMap((resource) => resource.scopeMetrics)
      .flatMap((scope) => scope.metrics)
      .filter((metric) => metric.descriptor.name === 'http.server.request.duration')
      .flatMap((metric) => metric.dataPoints.map((point) => point.attributes));
    expect(durations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          'http.route': '/v1/brains/{brainId}/documents/lookup',
          'http.response.status_code': 200,
        }),
        expect.objectContaining({
          'http.route': UNMATCHED_PUBLIC_API_ROUTE,
          'http.response.status_code': 200,
        }),
        expect.objectContaining({
          'http.route': '/v1/brains/{brainId}/documents/broken',
          'http.response.status_code': 500,
        }),
      ]),
    );
  } finally {
    await tracer.shutdown();
    await meter.shutdown();
    trace.disable();
    metrics.disable();
    context.disable();
    for (const hook of shutdownHooks) hook();
  }
});

test.each([
  { name: 'bookkeeping failure', Failure: CommittedWriteBookkeepingError },
  { name: 'replay failure', Failure: CommittedWriteReplayError },
])(
  '$name retains the original exception and committed document in the boundary log',
  async ({ Failure }) => {
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    vi.spyOn(runtimeLogger, 'getLogger').mockReturnValue(log);
    const { app } = fixture();
    const original = new Error('committed operation failed');
    const doc = parseDocId('1b17f350-cbab-437b-8896-d5bcb0ddc669');
    const failure = new Failure(original, doc, 'epoch', { rows: 1, bytes: 1 });
    const problem = agentAppendFailure(failure, true);
    app.get('/api/pages', () => {
      throw new BrainOperationError(problem, { cause: failure });
    });
    app.onError(() => problemResponse(problem.status, problem.type, problem.title));
    expect((await app.request(`${origin}/api/pages`)).status).toBe(500);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'api.error',
        err: original,
        extensions: { doc, epoch: 'epoch', committed: true },
      }),
      expect.any(String),
    );
  },
);
