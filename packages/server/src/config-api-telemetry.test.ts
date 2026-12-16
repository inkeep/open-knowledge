import { createServer } from 'node:http';
import { metrics, trace } from '@opentelemetry/api';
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
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createConfigApi } from './config-api.ts';
import { recordApiProblem } from './http/error-response.ts';
import { createHttpApp } from './http/http-app.ts';
import { listenOnLoopback } from './loopback-rig-test-helpers.ts';

let meterProvider: MeterProvider;
let metricReader: PeriodicExportingMetricReader;
let metricExporter: InMemoryMetricExporter;
let tracerProvider: BasicTracerProvider;
let spanExporter: InMemorySpanExporter;

beforeEach(() => {
  metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  metricReader = new PeriodicExportingMetricReader({
    exporter: metricExporter,
    exportIntervalMillis: 60_000,
  });
  meterProvider = new MeterProvider({ readers: [metricReader] });
  metrics.setGlobalMeterProvider(meterProvider);
  spanExporter = new InMemorySpanExporter();
  tracerProvider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(spanExporter)],
  });
  trace.setGlobalTracerProvider(tracerProvider);
});

afterEach(async () => {
  await meterProvider.shutdown();
  await tracerProvider.shutdown();
  metrics.disable();
  trace.disable();
});

test('direct Hono config failures retain API spans, duration metrics, and problem counters', async () => {
  const logEntries: unknown[] = [];
  const log = {
    error(fields: unknown) {
      logEntries.push(fields);
    },
    warn(fields: unknown) {
      logEntries.push(fields);
    },
    info() {},
    debug() {},
    child() {
      return this;
    },
  } as never;
  const { requestListener } = createHttpApp({
    configApi: createConfigApi({
      config: () => ({ port: 'invalid' }),
      onProblem: ({ cause, problem, request }) => {
        recordApiProblem(problem, {
          cause,
          handler: 'api-config',
          log,
          requestId: request.headers.get('x-request-id') ?? undefined,
        });
      },
    }),
    legacyDispatch: (_request, response) => {
      response.writeHead(404);
      response.end();
    },
    log,
  });
  const server = createServer(requestListener);
  const { baseUrl } = await listenOnLoopback(server);
  try {
    const response = await fetch(`${baseUrl}/api/config`);
    const problem: unknown = await response.json();
    await tracerProvider.forceFlush();
    await metricReader.forceFlush();

    expect(response.status).toBe(500);
    expect(problem).not.toHaveProperty('instance');
    expect(spanExporter.getFinishedSpans()).toEqual([
      expect.objectContaining({
        name: 'HTTP GET /api/config',
        attributes: expect.objectContaining({
          'http.request.method': 'GET',
          'http.response.status_code': 500,
          'http.route': '/api/config',
        }),
      }),
    ]);
    const metricNames = metricExporter
      .getMetrics()
      .flatMap((resource) => resource.scopeMetrics)
      .flatMap((scope) => scope.metrics.map((metric) => metric.descriptor.name));
    expect(metricNames).toEqual(
      expect.arrayContaining(['http.server.request.duration', 'ok.api.error.count']),
    );
    expect(logEntries).toContainEqual(
      expect.objectContaining({
        event: 'api.error',
        requestId: response.headers.get('x-request-id'),
      }),
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error === undefined ? resolve() : reject(error)));
    });
  }
});
