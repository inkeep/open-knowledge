import {
  Agent,
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { connect } from 'node:net';
import { metrics, SpanStatusCode, trace } from '@opentelemetry/api';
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
import { describe, expect, test } from 'vitest';
import {
  HOST_NOT_ADMITTED_REMEDIATION,
  OPAQUE_ORIGIN_REFUSAL_DETAIL,
  PAGE_NOT_ADMITTED_REMEDIATION,
  SCHEME_NOT_ADMITTED_REMEDIATION,
} from '../ingress-policy.ts';
import type { PinoLogger } from '../logger.ts';
import { listenOnLoopback } from '../loopback-rig-test-helpers.ts';
import { makeCaptureRes, makeSyntheticReq, parseProblem } from '../synthetic-http.test-helper.ts';
import { shutdownHooks } from '../telemetry-api.ts';
import { applyApiRequestBoundary } from './api-boundary.ts';
import { fetchRequestId } from './fetch-request-id.ts';
import { createHttpApp } from './http-app.ts';
import { createBrainMcpDispatch } from './mcp-route.ts';
import { createPublicApiNodeHandler } from './public-api-node.ts';
import { MAX_BODY_BYTES } from './request-body-policy.ts';

const fakeLog = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  child: () => fakeLog,
} as never;

const GUARD_CODES: Readonly<Record<string, string>> = {
  'urn:openknowledge:error:invalid-origin': 'INVALID_ORIGIN',
  'urn:openknowledge:error:host-not-allowed': 'HOST_NOT_ALLOWED',
  'urn:openknowledge:error:loopback-required': 'LOOPBACK_REQUIRED',
};

function refusalBody(message: string, type: string) {
  const code = GUARD_CODES[type];
  return code === undefined ? { code: 'FORBIDDEN', message, data: { type } } : { code, message };
}

describe('a client that leaves before a route answers', () => {
  type Listener = (request: IncomingMessage, response: ServerResponse) => Promise<unknown>;

  type LateAnswer = 201 | 500;

  function lateAnswerApp(
    path: string,
    answered: PromiseWithResolvers<void>,
    arrived: PromiseWithResolvers<void>,
    answer: LateAnswer,
  ) {
    return new Hono().get(path, async (c) => {
      const signal = c.req.raw.signal;
      const left = new Promise((resolve) =>
        signal.addEventListener('abort', resolve, { once: true }),
      );
      arrived.resolve();
      await left;
      queueMicrotask(() => answered.resolve());
      return c.json({}, answer);
    });
  }

  const surfaces: Array<{
    surface: string;
    path: string;
    route: string;
    listener: (
      log: PinoLogger,
      arrived: PromiseWithResolvers<void>,
      answered: PromiseWithResolvers<void>,
      answer: LateAnswer,
    ) => Listener;
  }> = [
    {
      surface: 'the /v1 handler',
      path: '/v1/late-answer',
      route: '/v1/*',
      listener: (log, arrived, answered, answer) =>
        createPublicApiNodeHandler(
          {
            app: lateAnswerApp('/v1/late-answer', answered, arrived, answer),
            routeLabel: async () => undefined,
          },
          { log },
        ),
    },
    {
      surface: 'the app mounted /v1 route',
      path: '/v1/mounted-test',
      route: '/v1/*',
      listener: (log, arrived, answered, answer) => {
        const { requestListener } = createHttpApp({
          nativeApi: nativeFetchApp(
            lateAnswerApp('/v1/mounted-test', answered, arrived, answer),
            log,
          ),
          legacyDispatch: (_req, res) => {
            res.writeHead(404);
            res.end();
          },
          contentDispatch: (_req, res) => {
            res.writeHead(404);
            res.end();
          },
          log,
        });
        return async (request, response) => requestListener(request, response);
      },
    },
  ];

  test.each(
    surfaces.flatMap((surface) => ([201, 500] as const).map((answer) => ({ ...surface, answer }))),
  )(
    '$surface records 499 on the access line, span and duration sample, and the $answer it answers afterwards on the span and sample',
    async ({ path, route, listener, answer }) => {
      const spans = new InMemorySpanExporter();
      const tracerProvider = new BasicTracerProvider({
        spanProcessors: [new SimpleSpanProcessor(spans)],
      });
      trace.setGlobalTracerProvider(tracerProvider);
      const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
      const metricReader = new PeriodicExportingMetricReader({
        exporter: metricExporter,
        exportIntervalMillis: 60_000,
      });
      const meterProvider = new MeterProvider({ readers: [metricReader] });
      metrics.disable();
      metrics.setGlobalMeterProvider(meterProvider);
      for (const hook of shutdownHooks) hook();
      const access: Record<string, unknown>[] = [];
      const log = {
        error: () => {},
        warn: () => {},
        info: (fields: Record<string, unknown>) => {
          if (fields?.event === 'api.access') access.push(fields);
        },
        debug: () => {},
        child: () => log,
      };
      const arrived = Promise.withResolvers<void>();
      const answered = Promise.withResolvers<void>();
      const handle = listener(log as never, arrived, answered, answer);
      const server = createServer((request, response) => {
        void handle(request, response);
      });
      const { baseUrl } = await listenOnLoopback(server);
      try {
        const client = new AbortController();
        const pending = fetch(`${baseUrl}${path}`, { signal: client.signal }).catch(
          () => 'abandoned',
        );
        await arrived.promise;
        client.abort();
        expect(await pending).toBe('abandoned');
        await answered.promise;
        await expect
          .poll(() => access)
          .toEqual([expect.objectContaining({ route, status: 499, aborted: true })]);
        expect(access[0]).not.toHaveProperty('routeStatus');
        await expect
          .poll(() =>
            spans.getFinishedSpans().map((span) => ({
              status: span.attributes['http.response.status_code'],
              routeStatus: span.attributes['ok.route.status_code'],
              error: span.status.code === SpanStatusCode.ERROR,
            })),
          )
          .toEqual([{ status: 499, routeStatus: answer, error: answer >= 500 }]);
        await metricReader.forceFlush();
        expect(
          metricExporter
            .getMetrics()
            .flatMap((resource) => resource.scopeMetrics)
            .flatMap((scope) => scope.metrics)
            .filter((metric) => metric.descriptor.name === 'http.server.request.duration')
            .flatMap((metric) => metric.dataPoints)
            .map((point) => ({
              status: point.attributes['http.response.status_code'],
              routeStatus: point.attributes['ok.route.status_code'],
            })),
        ).toEqual([{ status: 499, routeStatus: answer }]);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await meterProvider.shutdown();
        await tracerProvider.shutdown();
        metrics.disable();
        trace.disable();
      }
    },
  );
});

describe('a route that has not settled when its client leaves', () => {
  test('gets its access line when the connection closes', async () => {
    const access: Record<string, unknown>[] = [];
    const log = {
      error: () => {},
      warn: () => {},
      info: (fields: Record<string, unknown>) => {
        if (fields?.event === 'api.access') access.push(fields);
      },
      debug: () => {},
      child: () => log,
    };
    const arrived = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const handle = createPublicApiNodeHandler(
      {
        app: new Hono().get('/v1/never-settles', () => {
          arrived.resolve();
          return new Promise<Response>(() => {});
        }),
        routeLabel: async () => undefined,
      },
      { log: log as never },
    );
    const server = createServer((request, response) => {
      response.once('close', () => closed.resolve());
      void handle(request, response);
    });
    const { baseUrl } = await listenOnLoopback(server);
    try {
      const client = new AbortController();
      const pending = fetch(`${baseUrl}/v1/never-settles`, { signal: client.signal }).catch(
        () => 'abandoned',
      );
      await arrived.promise;
      client.abort();
      expect(await pending).toBe('abandoned');
      await closed.promise;
      await expect
        .poll(() => access)
        .toEqual([expect.objectContaining({ route: '/v1/*', status: 499, aborted: true })]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("a request that the server's requestTimeout ends", () => {
  test('is recorded as 408 on the access line, span and duration sample, and the client receives the 408', async () => {
    const spans = new InMemorySpanExporter();
    const tracerProvider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(spans)],
    });
    trace.setGlobalTracerProvider(tracerProvider);
    const metricExporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const metricReader = new PeriodicExportingMetricReader({
      exporter: metricExporter,
      exportIntervalMillis: 60_000,
    });
    const meterProvider = new MeterProvider({ readers: [metricReader] });
    metrics.disable();
    metrics.setGlobalMeterProvider(meterProvider);
    for (const hook of shutdownHooks) hook();
    const access: Record<string, unknown>[] = [];
    const log = {
      error: () => {},
      warn: () => {},
      info: (fields: Record<string, unknown>) => {
        if (fields?.event === 'api.access') access.push(fields);
      },
      debug: () => {},
      child: () => log,
    };
    const handle = createPublicApiNodeHandler(
      {
        app: new Hono().post(
          '/v1/slow-body',
          (c) =>
            new Promise<Response>((resolve) =>
              c.req.raw.signal.addEventListener('abort', () => resolve(c.body(null, 204)), {
                once: true,
              }),
            ),
        ),
        routeLabel: async () => undefined,
      },
      { log: log as never },
    );
    const server = createServer(
      { requestTimeout: 300, headersTimeout: 200, connectionsCheckingInterval: 50 },
      (request, response) => {
        void handle(request, response);
      },
    );
    const { port } = await listenOnLoopback(server);
    try {
      const received = await new Promise<string>((resolve, reject) => {
        const socket = connect(port, '127.0.0.1', () => {
          socket.write(
            'POST /v1/slow-body HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"a":',
          );
        });
        let bytes = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk) => {
          bytes += chunk;
        });
        socket.on('close', () => resolve(bytes));
        socket.on('error', reject);
      });
      expect(received.startsWith('HTTP/1.1 408 ')).toBe(true);
      await expect
        .poll(() => access)
        .toEqual([expect.objectContaining({ route: '/v1/*', status: 408 })]);
      await expect
        .poll(() =>
          spans.getFinishedSpans().map((span) => ({
            status: span.attributes['http.response.status_code'],
            routeStatus: span.attributes['ok.route.status_code'],
          })),
        )
        .toEqual([{ status: 408, routeStatus: 204 }]);
      await metricReader.forceFlush();
      expect(
        metricExporter
          .getMetrics()
          .flatMap((resource) => resource.scopeMetrics)
          .flatMap((scope) => scope.metrics)
          .filter((metric) => metric.descriptor.name === 'http.server.request.duration')
          .flatMap((metric) => metric.dataPoints)
          .map((point) => point.attributes['http.response.status_code']),
      ).toEqual([408]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await meterProvider.shutdown();
      await tracerProvider.shutdown();
      metrics.disable();
      trace.disable();
    }
  });
});

describe('boundary refusals answer in the shape of the surface they guard', () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const HOST_REFUSAL = `Host header not allowed. ${HOST_NOT_ADMITTED_REMEDIATION}`;

  function refuse(
    url: string,
    request: { method?: string; host?: string; origin?: string; remoteAddress?: string },
  ) {
    const { res, captured } = makeCaptureRes();
    const result = applyApiRequestBoundary(makeSyntheticReq({ url, ...request }), res, {
      log: fakeLog,
      routeTemplate: url,
      isApiRequest: true,
      isMutating: request.method === 'POST',
    });
    return { result, captured };
  }

  test.each([
    {
      label: 'a cross-site Origin',
      request: { origin: 'https://evil.example' },
      type: 'urn:openknowledge:error:invalid-origin',
      message: `Origin not allowed. ${PAGE_NOT_ADMITTED_REMEDIATION}`,
    },
    {
      label: 'an Origin on the host the request was sent to, at another port',
      request: { host: 'notes.example.com', origin: 'https://notes.example.com:8443' },
      type: 'urn:openknowledge:error:invalid-origin',
      message: `Origin not allowed. ${PAGE_NOT_ADMITTED_REMEDIATION}`,
    },
    {
      label: 'an Origin on the host the request was sent to, over another scheme',
      request: { host: 'notes.example.com:80', origin: 'https://notes.example.com' },
      type: 'urn:openknowledge:error:invalid-origin',
      message: `Origin not allowed. ${PAGE_NOT_ADMITTED_REMEDIATION}`,
    },
    {
      label: 'an Origin on the IPv6 host the request was sent to, over another scheme',
      request: { host: '[fd00::7]:4000', origin: 'https://[FD00::7]:4000' },
      type: 'urn:openknowledge:error:invalid-origin',
      message: `Origin not allowed. ${PAGE_NOT_ADMITTED_REMEDIATION}`,
    },
    {
      label: 'a rebinding page whose Origin and Host name the same attacker host',
      request: { host: 'attacker.example:4000', origin: 'http://attacker.example:4000' },
      type: 'urn:openknowledge:error:invalid-origin',
      message: `Origin not allowed. ${PAGE_NOT_ADMITTED_REMEDIATION}`,
    },
    {
      label: 'a proxied page whose Host the proxy rewrote to loopback',
      request: { host: '127.0.0.1:4000', origin: 'https://kb.example.com' },
      type: 'urn:openknowledge:error:invalid-origin',
      message: `Origin not allowed. ${PAGE_NOT_ADMITTED_REMEDIATION}`,
    },
    {
      label: 'a cross-site Origin on a request sent to a named host',
      request: { host: 'notes.example.com', origin: 'https://docs.example.com' },
      type: 'urn:openknowledge:error:invalid-origin',
      message: `Origin not allowed. ${PAGE_NOT_ADMITTED_REMEDIATION}`,
    },
    {
      label: 'a browser extension Origin',
      request: { origin: 'chrome-extension://abcdefghijklmnop' },
      type: 'urn:openknowledge:error:invalid-origin',
      message: `Origin not allowed. ${SCHEME_NOT_ADMITTED_REMEDIATION}`,
    },
    {
      label: 'an Origin that is not a URL',
      request: { origin: 'not an origin' },
      type: 'urn:openknowledge:error:invalid-origin',
      message: `Origin not allowed. ${SCHEME_NOT_ADMITTED_REMEDIATION}`,
    },
    {
      label: 'a null Origin on a read',
      request: { origin: 'null' },
      type: 'urn:openknowledge:error:invalid-origin',
      message: `Origin not allowed. ${OPAQUE_ORIGIN_REFUSAL_DETAIL}`,
    },
    {
      label: 'a null Origin on a write',
      request: { method: 'POST', origin: 'null' },
      type: 'urn:openknowledge:error:invalid-origin',
      message: `Origin not allowed. ${OPAQUE_ORIGIN_REFUSAL_DETAIL}`,
    },
    {
      label: 'a file: Origin on a write',
      request: { method: 'POST', origin: 'file://' },
      type: 'urn:openknowledge:error:invalid-origin',
      message: `Origin not allowed. ${OPAQUE_ORIGIN_REFUSAL_DETAIL}`,
    },
    {
      label: 'a non-loopback peer on a read',
      request: { remoteAddress: '203.0.113.7' },
      type: 'urn:openknowledge:error:loopback-required',
      message: 'Loopback required.',
    },
    {
      label: 'a non-loopback peer on a write',
      request: { method: 'POST', remoteAddress: '203.0.113.7' },
      type: 'urn:openknowledge:error:loopback-required',
      message: 'Loopback required.',
    },
    {
      label: 'a rebound Host on a read',
      request: { host: 'attacker.example' },
      type: 'urn:openknowledge:error:host-not-allowed',
      message: HOST_REFUSAL,
    },
    {
      label: 'a rebound Host on a write',
      request: { method: 'POST', host: 'attacker.example' },
      type: 'urn:openknowledge:error:host-not-allowed',
      message: HOST_REFUSAL,
    },
  ])(
    '$label gets the public envelope on /v1 and problem details on /api',
    ({ request, type, message }) => {
      const publicApi = refuse('/v1/brains/local/search', request);
      expect(publicApi.result).toEqual({ handled: true });
      expect({
        status: publicApi.captured.status,
        contentType: publicApi.captured.headers['content-type'],
        cacheControl: publicApi.captured.headers['cache-control'],
        contentTypeOptions: publicApi.captured.headers['x-content-type-options'],
        requestId: publicApi.captured.headers['x-request-id'],
        body: JSON.parse(publicApi.captured.body),
      }).toEqual({
        status: 403,
        contentType: 'application/json',
        cacheControl: 'no-store',
        contentTypeOptions: 'nosniff',
        requestId: expect.stringMatching(UUID),
        body: refusalBody(message, type),
      });

      const api = refuse('/api/native-ping', request);
      expect(api.result).toEqual({ handled: true });
      expect(api.captured.status).toBe(403);
      expect(api.captured.headers['content-type']).toBe('application/problem+json');
      expect(api.captured.headers['cache-control']).toBe('no-store');
      expect(parseProblem(api.captured.body)).toMatchObject({ type, status: 403 });
    },
  );
});

describe('a body refused before it is read whole', () => {
  const REFUSED_AFTER = 64 * 1024;
  const SETTLE_MS = 10_000;
  const SERVER_OBSERVATION_MS = 5_000;

  function observeRefusedBody(request: IncomingMessage, response: ServerResponse) {
    const seen = Promise.withResolvers<string>();
    const socket = request.socket;
    response.once('finish', () => {
      if (request.readableEnded) return seen.resolve('drained');
      if (socket.destroyed) return seen.resolve('closed');
      const timer = setTimeout(() => seen.resolve('left unread'), SERVER_OBSERVATION_MS);
      const settle = (how: string) => {
        clearTimeout(timer);
        seen.resolve(how);
      };
      request.once('end', () => settle('drained'));
      socket.once('close', () => settle('closed'));
    });
    response.once('close', () => {
      if (!response.writableFinished) seen.resolve('closed');
    });
    return seen.promise;
  }

  function readsUntilRefused(path: string) {
    return new Hono().all(path, async (c) => {
      const reader = c.req.raw.body?.getReader();
      let read = 0;
      while (reader !== undefined) {
        const next = await reader.read();
        if (next.done) break;
        read += next.value.byteLength;
        if (read > REFUSED_AFTER) {
          reader.releaseLock();
          return c.json({ refused: true }, 413);
        }
      }
      return c.json({ read });
    });
  }

  const notFound = (_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(404);
    res.end();
  };

  const adapters: Array<{
    adapter: string;
    path: string;
    unread: number;
    listener: () => (request: IncomingMessage, response: ServerResponse) => unknown;
  }> = [
    {
      adapter: 'the /v1 handler',
      path: '/v1/refused',
      unread: 2 * 1024 * 1024,
      listener: () =>
        createPublicApiNodeHandler(
          { app: readsUntilRefused('/v1/refused'), routeLabel: async () => undefined },
          { log: fakeLog },
        ),
    },
    {
      adapter: 'the bootstrap handler',
      path: '/v1/mounted-test',
      unread: 2 * 1024 * 1024,
      listener: () =>
        createPublicApiNodeHandler(
          { app: readsUntilRefused('/v1/mounted-test'), routeLabel: async () => undefined },
          { log: fakeLog },
        ),
    },
    {
      adapter: 'the folder project MCP',
      path: '/brain-mcp',
      unread: 2 * 1024 * 1024,
      listener: () =>
        createBrainMcpDispatch(
          async (request) => readsUntilRefused('/brain-mcp').fetch(request),
          fakeLog,
        ),
    },
    {
      adapter: 'the app bootstrap route',
      path: '/v1/mounted-test',
      unread: 2 * 1024 * 1024,
      listener: () =>
        createHttpApp({
          nativeApi: nativeFetchApp(readsUntilRefused('/v1/mounted-test'), fakeLog),
          legacyDispatch: notFound,
          contentDispatch: notFound,
          log: fakeLog,
        }).requestListener,
    },
  ];

  function send(agent: Agent, port: number, path: string, body?: number): Promise<string> {
    return new Promise((resolve) => {
      const request = httpRequest(
        {
          hostname: '127.0.0.1',
          port,
          path,
          method: body === undefined ? 'GET' : 'POST',
          agent,
          headers: body === undefined ? {} : { 'content-type': 'application/json' },
        },
        (response) => {
          response.resume();
          response.on('end', () => resolve(`answered ${response.statusCode}`));
        },
      );
      const timer = setTimeout(() => {
        request.destroy();
        resolve('left waiting');
      }, SETTLE_MS);
      request.on('close', () => clearTimeout(timer));
      request.on('error', (error: NodeJS.ErrnoException) => resolve(`closed ${error.code}`));
      if (body === undefined) {
        request.end();
        return;
      }
      const chunk = Buffer.alloc(16 * 1024, 'x');
      let sent = 0;
      const pump = (): void => {
        while (sent < body) {
          sent += chunk.byteLength;
          if (!request.write(chunk)) {
            request.once('drain', pump);
            return;
          }
        }
        request.end();
      };
      pump();
    });
  }

  test.each(adapters)(
    'on $adapter, the server drains the rest of the body or closes the connection, and the next request is answered or closed',
    async ({ path, unread, listener }) => {
      const handle = listener();
      const observed: Promise<string>[] = [];
      const server = createServer((request, response) => {
        if (request.method === 'POST') observed.push(observeRefusedBody(request, response));
        void handle(request, response);
      });
      const { port } = await listenOnLoopback(server);
      const agent = new Agent({ keepAlive: true, maxSockets: 1 });
      try {
        const refused = send(agent, port, path, MAX_BODY_BYTES + unread);
        await expect.poll(() => observed.length).toBe(1);
        const atServer = await observed[0];
        const next = await send(agent, port, path);
        expect({ atServer, refused: await refused, next }).toEqual({
          atServer: expect.stringMatching(/^(drained|closed)$/),
          refused: expect.stringMatching(/^(answered 413|closed EPIPE|closed ECONNRESET)$/),
          next: expect.stringMatching(/^(answered \d{3}|closed ECONNRESET)$/),
        });
      } finally {
        agent.destroy();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );
});

describe('the request id a mounted Fetch app sees', () => {
  function echoesItsRequestId(path: string) {
    return new Hono().get(path, (c) => {
      const seen = fetchRequestId(c.req.raw);
      return c.json({ seen }, 200, { 'x-request-id': seen });
    });
  }

  test.each([
    {
      adapter: 'the bootstrap handler',
      path: '/v1/mounted-test',
      listener: (log: PinoLogger) =>
        createPublicApiNodeHandler(
          { app: echoesItsRequestId('/v1/mounted-test'), routeLabel: async () => undefined },
          { log },
        ),
    },
    {
      adapter: 'the /v1 handler',
      path: '/v1/echo',
      listener: (log: PinoLogger) =>
        createPublicApiNodeHandler(
          { app: echoesItsRequestId('/v1/echo'), routeLabel: async () => undefined },
          { log },
        ),
    },
  ])(
    'on $adapter, is the id of its access line and its response, with or without one sent',
    async ({ path, listener }) => {
      const access: Record<string, unknown>[] = [];
      const log = {
        error: () => {},
        warn: () => {},
        info: (fields: Record<string, unknown>) => {
          if (fields?.event === 'api.access') access.push(fields);
        },
        debug: () => {},
        child: () => log,
      };
      const handle = listener(log as never);
      const server = createServer((request, response) => {
        void handle(request, response);
      });
      const { baseUrl } = await listenOnLoopback(server);
      try {
        const minted = await fetch(`${baseUrl}${path}`);
        const sent = await fetch(`${baseUrl}${path}`, {
          headers: { 'x-request-id': 'client-chosen.7' },
        });
        const answers = [
          { header: minted.headers.get('x-request-id'), body: await minted.json() },
          { header: sent.headers.get('x-request-id'), body: await sent.json() },
        ];
        await expect.poll(() => access.length).toBe(2);
        expect(answers).toEqual(
          access.map(({ requestId }) => ({ header: requestId, body: { seen: requestId } })),
        );
        expect(access[1]?.requestId).toBe('client-chosen.7');
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );
});

function nativeFetchApp(app: Hono, log: PinoLogger) {
  return {
    paths: ['/v1/*'],
    endpoints: [],
    dispatch: createPublicApiNodeHandler({ app, routeLabel: async () => undefined }, { log }),
  };
}
