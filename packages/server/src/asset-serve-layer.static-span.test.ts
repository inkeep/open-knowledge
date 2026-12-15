import { createServer, type Server } from 'node:http';
import { context, metrics, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { type AssetByteSource, createStoreServeMiddleware } from './asset-serve-layer.ts';
import { sourceReturning, withTimeout } from './asset-serve-rig.test-helper.ts';
import { listenOnLoopback } from './loopback-rig-test-helpers.ts';

describe('the static mount classifies transfer failures without a caller-supplied span', () => {
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;
  let server: Server;
  let baseUrl: string;
  let source: AssetByteSource;
  let logContext: { traceId: string; spanId: string } | null;

  beforeEach(async () => {
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    trace.setGlobalTracerProvider(provider);
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    source = sourceReturning(0, new ReadableStream<Uint8Array>({ start: (c) => c.close() }));
    logContext = null;

    const middleware = createStoreServeMiddleware(
      { head: (path) => source.head(path), get: (path, options) => source.get(path, options) },
      {
        contentFilter: { isPathIgnored: () => false },
        log: {
          warn: () => {},
          error: () => {
            const spanContext = trace.getSpan(context.active())?.spanContext();
            logContext =
              spanContext === undefined
                ? null
                : { traceId: spanContext.traceId, spanId: spanContext.spanId };
          },
        } as never,
      },
    );
    server = createServer((req, res) => {
      middleware(req, res, () => {
        if (res.headersSent) return;
        res.statusCode = 404;
        res.end();
      });
    });
    ({ baseUrl } = await listenOnLoopback(server));
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await provider.shutdown();
    trace.disable();
    metrics.disable();
    context.disable();
  });

  test('a source that dies mid-stream still records the D17 classification', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    let chunks = 0;
    source = sourceReturning(
      32 * 1024,
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          chunks += 1;
          if (chunks === 1) {
            controller.enqueue(new Uint8Array(16 * 1024).fill(3));
            return;
          }
          await gate;
          controller.error(new Error('source exploded'));
        },
      }),
    );

    const response = await fetch(`${baseUrl}/movie.bin`);
    expect(response.status).toBe(200);
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    await withTimeout(
      reader?.read() ?? Promise.resolve(),
      5_000,
      'no bytes arrived before the source error',
    );
    release();

    const classified = await vi.waitFor(() => {
      const span = exporter
        .getFinishedSpans()
        .find((candidate) => candidate.attributes['error.type'] !== undefined);
      if (span === undefined) {
        throw new Error('no transfer-failure span was recorded on the static mount');
      }
      return span;
    }, 5_000);
    expect(classified.name).toBe('asset.transfer');
    expect(classified.attributes['error.type']).toBe('stream_failure');
    expect(logContext).toEqual({
      traceId: classified.spanContext().traceId,
      spanId: classified.spanContext().spanId,
    });
    await expect(reader?.read() ?? Promise.resolve()).rejects.toThrow();
  });
});
