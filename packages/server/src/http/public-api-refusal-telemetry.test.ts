import { createServer } from 'node:http';
import { metrics } from '@opentelemetry/api';
import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import { Hono } from 'hono';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { listenOnLoopback } from '../loopback-rig-test-helpers.ts';
import * as runtimeLogger from '../runtime-logger.ts';
import { rawRequest } from '../synthetic-http.test-helper.ts';
import { _resetApiErrorCounterForTest } from './api-problem.ts';
import { createPublicApiNodeHandler } from './public-api-node.ts';

class CollectingReader extends MetricReader {
  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {}
}

interface LogRecord {
  readonly level: string;
  readonly fields: Record<string, unknown>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function capturingLogger(records: LogRecord[]) {
  const write = (level: string) => (fields: unknown) => {
    records.push({ level, fields: fields as Record<string, unknown> });
  };
  const log = {
    error: write('error'),
    warn: write('warn'),
    info: write('info'),
    debug: write('debug'),
    child: () => log,
  };
  return log;
}

const REFUSALS = [
  {
    cause: 'another website',
    method: 'GET',
    headers: { origin: 'http://evil.example' },
    type: 'urn:openknowledge:error:invalid-origin',
    handler: 'api-origin-gate',
    accessLogged: true,
  },
  {
    cause: 'a Host the server does not admit',
    method: 'GET',
    headers: { host: 'attacker.example' },
    type: 'urn:openknowledge:error:host-not-allowed',
    handler: 'api-read-gate',
    accessLogged: true,
  },
  {
    cause: 'a forwarded request',
    method: 'GET',
    headers: { 'x-forwarded-for': '203.0.113.7' },
    type: 'urn:openknowledge:error:host-not-allowed',
    handler: 'native-api-surface',
    accessLogged: false,
  },
  {
    cause: 'a read from the null origin',
    method: 'GET',
    headers: { origin: 'null' },
    type: 'urn:openknowledge:error:invalid-origin',
    handler: 'api-origin-gate',
    accessLogged: true,
  },
  {
    cause: 'a write from a file: origin',
    method: 'POST',
    headers: { origin: 'file://', 'content-length': '0' },
    type: 'urn:openknowledge:error:invalid-origin',
    handler: 'api-origin-gate',
    accessLogged: true,
  },
] as const;

const REQUEST_IDS = [
  { sent: 'no', header: {} },
  { sent: 'an invalid', header: { 'x-request-id': 'not a valid id' } },
  { sent: 'a valid', header: { 'x-request-id': 'refusal-req.1' } },
] as const;

const CASES = REFUSALS.flatMap((refusal) => REQUEST_IDS.map((id) => ({ ...refusal, id })));

describe('/v1 refusal telemetry over a real listener', () => {
  const runtimeRecords: LogRecord[] = [];
  const accessRecords: LogRecord[] = [];
  const reader = new CollectingReader();
  const provider = new MeterProvider({ readers: [reader] });
  let port = 0;
  let close: () => Promise<void> = async () => {};

  beforeAll(async () => {
    metrics.disable();
    metrics.setGlobalMeterProvider(provider);
    _resetApiErrorCounterForTest();
    vi.spyOn(runtimeLogger, 'getLogger').mockReturnValue(capturingLogger(runtimeRecords));
    const settings = new Hono();
    settings.all('/v1/*', (context) => context.json({ servedBy: 'settings' }));
    const handler = createPublicApiNodeHandler(
      { app: settings, routeLabel: async () => undefined },
      { log: capturingLogger(accessRecords) as never },
    );
    const server = createServer((request, response) => {
      void handler(request, response).then((handled) => {
        if (handled) return;
        response.writeHead(418);
        response.end();
      });
    });
    ({ port } = await listenOnLoopback(server));
    close = () =>
      new Promise<void>((resolvePromise, reject) => {
        server.close((err) => (err ? reject(err) : resolvePromise()));
      });
  });

  afterAll(async () => {
    await close();
    vi.restoreAllMocks();
    await provider.shutdown();
    metrics.disable();
    _resetApiErrorCounterForTest();
  });

  async function refusalCounts(): Promise<Record<string, number>> {
    const { resourceMetrics } = await reader.collect();
    const counts: Record<string, number> = {};
    for (const scope of resourceMetrics.scopeMetrics) {
      for (const metric of scope.metrics) {
        if (metric.descriptor.name !== 'ok.api.error.count') continue;
        for (const point of metric.dataPoints) {
          const key = `${String(point.attributes.type)} ${String(point.attributes.handler)}`;
          counts[key] = (counts[key] ?? 0) + Number(point.value);
        }
      }
    }
    return counts;
  }

  test.each(CASES)(
    'a refusal of $cause with $id.sent request ID is recorded under the ID it answers with',
    async ({ method, headers, type, handler, accessLogged, id }) => {
      const countsBefore = await refusalCounts();
      const errorsBefore = runtimeRecords.length;
      const accessBefore = accessRecords.length;
      const refused = await rawRequest(port, '/v1/brains/p/documents', {
        method,
        headers: { ...headers, ...id.header },
      });
      const requestId = refused.headers['x-request-id'];
      expect(refused.status).toBe(403);
      expect(requestId).toEqual(
        id.sent === 'a valid' ? 'refusal-req.1' : expect.stringMatching(UUID),
      );

      const errors = runtimeRecords
        .slice(errorsBefore)
        .filter((record) => record.fields.event === 'api.error');
      expect(errors).toEqual([
        {
          level: 'warn',
          fields: expect.objectContaining({ requestId, type, handler, status: 403 }),
        },
      ]);

      if (accessLogged) {
        await vi.waitFor(() => {
          const access = accessRecords
            .slice(accessBefore)
            .filter((record) => record.fields.event === 'api.access');
          expect(access.map((record) => record.fields)).toEqual([
            expect.objectContaining({ requestId, status: 403 }),
          ]);
        });
      }

      const countsAfter = await refusalCounts();
      const key = `${type} ${handler}`;
      expect((countsAfter[key] ?? 0) - (countsBefore[key] ?? 0)).toBe(1);
    },
  );
});
