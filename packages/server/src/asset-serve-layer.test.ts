import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { context, metrics, type Span, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  type AssetByteSource,
  createStoreServeMiddleware,
  serveAssetBytes,
} from './asset-serve-layer.ts';
import { sourceReturning, withTimeout } from './asset-serve-rig.test-helper.ts';
import { listenOnLoopback } from './loopback-rig-test-helpers.ts';
import { LocalAssetStore } from './storage/local-asset-store.ts';

const TEN_K = 10_000;

function httpDateOf(mtimeMs: number): string {
  return new Date(Math.floor(mtimeMs / 1000) * 1000).toUTCString();
}

function bodyBytes(size: number): Buffer {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = i % 251;
  return bytes;
}

describe('asset serve layer over store.get', () => {
  let contentDir: string;
  let server: Server;
  let baseUrl: string;
  let payload: Buffer;

  beforeEach(async () => {
    contentDir = mkdtempSync(join(tmpdir(), 'ok-asset-serve-'));
    payload = bodyBytes(TEN_K);
    writeFileSync(resolve(contentDir, 'photo.png'), payload);
    writeFileSync(resolve(contentDir, 'empty.png'), Buffer.alloc(0));
    writeFileSync(resolve(contentDir, 'bundle.gz'), Buffer.from([0x1f, 0x8b, 0x08, 0x00]));
    writeFileSync(resolve(contentDir, 'page.html'), '<p>hi</p>');

    const store = new LocalAssetStore({
      contentDir,
      uploadStagingDir: join(contentDir, '.staging'),
    });
    const middleware = createStoreServeMiddleware(store, {
      contentFilter: { isPathIgnored: () => false },
    });
    server = createServer((req, res) => {
      if (req.headers['x-preset-content-type'] !== undefined) {
        res.setHeader('Content-Type', 'application/x-preset');
        res.setHeader('Content-Disposition', 'attachment');
      }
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
    rmSync(contentDir, { recursive: true, force: true });
  });

  test('serves the whole file with content headers and Accept-Ranges', async () => {
    const response = await fetch(`${baseUrl}/photo.png`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('content-length')).toBe(String(TEN_K));
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('last-modified')).toBe(
      httpDateOf(statSync(resolve(contentDir, 'photo.png')).mtimeMs),
    );
    const received = Buffer.from(await response.arrayBuffer());
    expect(received.equals(payload)).toBe(true);
  });

  test('a missing file falls through to the caller-supplied fallback', async () => {
    const response = await fetch(`${baseUrl}/absent.png`);
    expect(response.status).toBe(404);
  });

  async function ranged(range: string, path = '/photo.png'): Promise<Response> {
    return fetch(`${baseUrl}${path}`, { headers: { Range: range } });
  }

  test('a single range answers 206 with exactly that slice', async () => {
    const response = await ranged('bytes=0-99');
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(`bytes 0-99/${TEN_K}`);
    expect(response.headers.get('content-length')).toBe('100');
    const received = Buffer.from(await response.arrayBuffer());
    expect(received.equals(payload.subarray(0, 100))).toBe(true);
  });

  test('an open-ended range runs to the last byte', async () => {
    const response = await ranged('bytes=500-');
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(`bytes 500-${TEN_K - 1}/${TEN_K}`);
    const received = Buffer.from(await response.arrayBuffer());
    expect(received.equals(payload.subarray(500))).toBe(true);
  });

  test('a suffix range returns the LAST N bytes', async () => {
    const response = await ranged('bytes=-100');
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(
      `bytes ${TEN_K - 100}-${TEN_K - 1}/${TEN_K}`,
    );
    const received = Buffer.from(await response.arrayBuffer());
    expect(received.equals(payload.subarray(TEN_K - 100))).toBe(true);
  });

  test('a suffix range longer than the asset serves the whole representation', async () => {
    const response = await ranged(`bytes=-${TEN_K * 2}`);
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(`bytes 0-${TEN_K - 1}/${TEN_K}`);
    expect(response.headers.get('content-length')).toBe(String(TEN_K));
    const received = Buffer.from(await response.arrayBuffer());
    expect(received.equals(payload)).toBe(true);
  });

  test('a zero-length suffix range stays unsatisfiable', async () => {
    const response = await ranged('bytes=-0');
    expect(response.status).toBe(416);
    expect(response.headers.get('content-range')).toBe(`bytes */${TEN_K}`);
  });

  test('bytes=0-0 returns exactly one byte', async () => {
    const response = await ranged('bytes=0-0');
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(`bytes 0-0/${TEN_K}`);
    expect(response.headers.get('content-length')).toBe('1');
    const received = Buffer.from(await response.arrayBuffer());
    expect(received).toHaveLength(1);
    expect(received[0]).toBe(payload[0]);
  });

  test('a start beyond the file answers 416 with an unsatisfied Content-Range', async () => {
    const response = await ranged('bytes=20000-');
    expect(response.status).toBe(416);
    expect(response.headers.get('content-range')).toBe(`bytes */${TEN_K}`);
    expect((await response.arrayBuffer()).byteLength).toBe(0);
  });

  test('a multi-range request is answered with the full 200', async () => {
    const response = await ranged('bytes=0-9,20-29');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-range')).toBeNull();
    expect(response.headers.get('content-length')).toBe(String(TEN_K));
  });

  test('a malformed Range is answered with the full 200', async () => {
    const response = await ranged('bananas');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(TEN_K));
  });

  test('a non-bytes range unit is answered with the full 200', async () => {
    const response = await ranged('items=0-5');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(TEN_K));
  });

  test('the bytes unit is matched case-insensitively', async () => {
    for (const header of ['Bytes=0-99', 'BYTES=0-99']) {
      const response = await ranged(header);
      expect(response.status, header).toBe(206);
      expect(response.headers.get('content-range'), header).toBe(`bytes 0-99/${TEN_K}`);
    }
    const suffix = await ranged(`Bytes=-${TEN_K * 2}`);
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get('content-range')).toBe(`bytes 0-${TEN_K - 1}/${TEN_K}`);
  });

  test('an out-of-bounds span in an unknown range unit is ignored, not refused', async () => {
    for (const header of ['items=200000-300000', 'items=-20000']) {
      const response = await ranged(header);
      expect(response.status, header).toBe(200);
      expect(response.headers.get('content-range'), header).toBeNull();
      expect(response.headers.get('content-length'), header).toBe(String(TEN_K));
    }
  });

  test('If-Range is ignored and the full 200 is served', async () => {
    const response = await fetch(`${baseUrl}/photo.png`, {
      headers: { Range: 'bytes=0-99', 'If-Range': 'W/"whatever"' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(TEN_K));
    expect(response.headers.get('content-range')).toBeNull();
  });

  test('any range on a zero-byte file answers 416, suffix-ranges included', async () => {
    for (const header of ['bytes=0-', 'bytes=-5']) {
      const response = await ranged(header, '/empty.png');
      expect(response.status, header).toBe(416);
      expect(response.headers.get('content-range'), header).toBe('bytes */0');
    }
  });

  test('a zero-byte file without a Range is served as an empty 200', async () => {
    const response = await fetch(`${baseUrl}/empty.png`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe('0');
  });

  test('a .gz asset is served raw with no Content-Encoding', async () => {
    const response = await fetch(`${baseUrl}/bundle.gz`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/gzip');
    expect(response.headers.get('content-encoding')).toBeNull();
    const received = Buffer.from(await response.arrayBuffer());
    expect(received.equals(Buffer.from([0x1f, 0x8b, 0x08, 0x00]))).toBe(true);
  });

  test('html carries the charset sirv emitted', async () => {
    const response = await fetch(`${baseUrl}/page.html`);
    expect(response.headers.get('content-type')).toBe('text/html;charset=utf-8');
  });

  test('HEAD answers the same headers with no body', async () => {
    const full = await fetch(`${baseUrl}/photo.png`);
    await full.arrayBuffer();
    const head = await fetch(`${baseUrl}/photo.png`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe(full.headers.get('content-type'));
    expect(head.headers.get('content-length')).toBe(String(TEN_K));
    expect(head.headers.get('accept-ranges')).toBe('bytes');
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });

  test('HEAD with a range answers 206 headers with no body', async () => {
    const head = await fetch(`${baseUrl}/photo.png`, {
      method: 'HEAD',
      headers: { Range: 'bytes=0-99' },
    });
    expect(head.status).toBe(206);
    expect(head.headers.get('content-range')).toBe(`bytes 0-99/${TEN_K}`);
    expect(head.headers.get('content-length')).toBe('100');
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });

  test('headers the caller already set survive the layer', async () => {
    const response = await fetch(`${baseUrl}/photo.png`, {
      headers: { 'x-preset-content-type': '1' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/x-preset');
    expect(response.headers.get('content-disposition')).toBe('attachment');
    expect(response.headers.get('content-length')).toBe(String(TEN_K));
  });
});

// WARN: this suite registers and tears down a global tracer provider per test, so a span it starts can be exported into a following describe's exporter; a suite in this file must therefore select spans by an exact name no other suite here emits, and one that cannot gets its own file as asset-serve-layer.static-span.test.ts does
describe('asset serve layer transfer failures', () => {
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;
  let server: Server;
  let baseUrl: string;
  let source: AssetByteSource;
  let handled: Promise<void>;

  beforeEach(async () => {
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    trace.setGlobalTracerProvider(provider);
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    source = sourceReturning(0, new ReadableStream<Uint8Array>({ start: (c) => c.close() }));

    const { promise, resolve: markHandled } = Promise.withResolvers<void>();
    handled = promise;
    const tracer = trace.getTracer('asset-serve-layer-test');
    server = createServer((req, res) => {
      void tracer.startActiveSpan('asset.serve', async (span) => {
        try {
          await serveAssetBytes({ req, res, source, path: 'movie.bin' });
        } finally {
          span.end();
          markHandled();
        }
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

  const serveSpanAttribute = (key: string): unknown =>
    exporter.getFinishedSpans().find((span) => span.name === 'asset.serve')?.attributes[key];

  test('a source that errors after the headers are sent classifies as stream_failure', async () => {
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
    await withTimeout(handled, 5_000, 'the serve layer never settled');

    expect(serveSpanAttribute('error.type')).toBe('stream_failure');
    await expect(reader?.read() ?? Promise.resolve()).rejects.toThrow();
  });

  test('a client that aborts mid-stream classifies as connection_closed', async () => {
    const chunk = new Uint8Array(64 * 1024);
    let sent = 0;
    source = sourceReturning(
      chunk.byteLength * 256,
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 256) {
            controller.close();
            return;
          }
          sent += 1;
          controller.enqueue(chunk.slice());
        },
      }),
    );

    const aborter = new AbortController();
    const response = await fetch(`${baseUrl}/movie.bin`, { signal: aborter.signal });
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    await withTimeout(
      reader?.read() ?? Promise.resolve(),
      5_000,
      'no bytes arrived before the abort',
    );
    aborter.abort();
    await withTimeout(handled, 5_000, 'the serve layer never settled after the client abort');

    expect(serveSpanAttribute('error.type')).toBe('connection_closed');
    expect(exporter.getFinishedSpans().map((span) => span.name)).not.toContain('asset.transfer');
  });

  test('HEAD does not pull any bytes out of the source', async () => {
    let pulls = 0;
    source = sourceReturning(
      8,
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls += 1;
            controller.enqueue(new Uint8Array(8));
            controller.close();
          },
        },
        new CountQueuingStrategy({ highWaterMark: 0 }),
      ),
    );

    const response = await fetch(`${baseUrl}/movie.bin`, { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe('8');
    await withTimeout(handled, 5_000, 'the serve layer never settled');
    expect(pulls).toBe(0);
  });

  test('bytes reach the client before the source stream has finished producing', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    let chunks = 0;
    source = sourceReturning(
      32 * 1024,
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          chunks += 1;
          if (chunks === 1) {
            controller.enqueue(new Uint8Array(16 * 1024).fill(7));
            return;
          }
          await gate;
          controller.enqueue(new Uint8Array(16 * 1024).fill(9));
          controller.close();
        },
      }),
    );

    const response = await fetch(`${baseUrl}/movie.bin`);
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    const first = await withTimeout(
      reader?.read() ?? Promise.resolve({ done: true, value: undefined }),
      5_000,
      'the layer buffered: no bytes arrived while the source was still open',
    );
    expect(first.done).toBe(false);

    release();
    await withTimeout(handled, 5_000, 'the serve layer never settled');
  });
});

describe('asset serve layer transfer failures under an ended active span', () => {
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;
  let server: Server;
  let baseUrl: string;
  let source: AssetByteSource;
  let handled: Promise<void>;
  let staleBootSpan: Span;

  beforeEach(async () => {
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    trace.setGlobalTracerProvider(provider);
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    source = sourceReturning(0, new ReadableStream<Uint8Array>({ start: (c) => c.close() }));

    const { promise, resolve: markHandled } = Promise.withResolvers<void>();
    handled = promise;
    staleBootSpan = trace.getTracer('asset-serve-layer-test').startSpan('ok.boot');
    staleBootSpan.end();
    server = createServer((req, res) => {
      void context.with(trace.setSpan(context.active(), staleBootSpan), async () => {
        try {
          await serveAssetBytes({ req, res, source, path: 'movie.bin' });
        } finally {
          markHandled();
        }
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

  test('a client abort under a stale ok.boot span is exported on a fresh root asset.transfer span', async () => {
    const chunk = new Uint8Array(64 * 1024);
    let sent = 0;
    source = sourceReturning(
      chunk.byteLength * 256,
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 256) {
            controller.close();
            return;
          }
          sent += 1;
          controller.enqueue(chunk.slice());
        },
      }),
    );

    const aborter = new AbortController();
    const response = await fetch(`${baseUrl}/movie.bin`, { signal: aborter.signal });
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    await withTimeout(
      reader?.read() ?? Promise.resolve(),
      5_000,
      'no bytes arrived before the abort',
    );
    aborter.abort();
    await withTimeout(handled, 5_000, 'the serve layer never settled after the client abort');

    const transfer = exporter.getFinishedSpans().find((span) => span.name === 'asset.transfer');
    expect(transfer).toBeDefined();
    expect(transfer?.attributes['error.type']).toBe('connection_closed');
    expect(transfer?.status.code).toBe(SpanStatusCode.ERROR);
    expect(transfer?.parentSpanContext).toBeUndefined();
    expect(transfer?.spanContext().traceId).not.toBe(staleBootSpan.spanContext().traceId);
  });
});

describe('asset serve middleware over a throwing byte source', () => {
  let server: Server;
  let baseUrl: string;

  beforeEach(async () => {
    const exploding: AssetByteSource = {
      head: async () => {
        throw new Error('backend unreachable');
      },
      get: async () => {
        throw new Error('backend unreachable');
      },
    };
    const middleware = createStoreServeMiddleware(exploding, {
      contentFilter: { isPathIgnored: () => false },
    });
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
  });

  test('an unexpected store failure falls back instead of hanging the request', async () => {
    const response = await fetch(`${baseUrl}/photo.png`);
    expect(response.status).toBe(404);
  });
});

describe('a storage fault is not an absent asset', () => {
  let server: Server;
  let baseUrl: string;
  let fallbacks: number;

  beforeEach(async () => {
    fallbacks = 0;
    const faulting: AssetByteSource = {
      head: async () => null,
      get: async () => ({ ok: false, reason: 'storage-error' }),
    };
    const middleware = createStoreServeMiddleware(faulting, {
      contentFilter: { isPathIgnored: () => false },
    });
    server = createServer((req, res) => {
      middleware(req, res, () => {
        fallbacks += 1;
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
  });

  test('a storage-error refusal answers 500 instead of falling through to the miss path', async () => {
    const response = await fetch(`${baseUrl}/photo.png`);
    expect(response.status).toBe(500);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    expect(await response.json()).toMatchObject({
      type: 'urn:openknowledge:error:internal',
    });
    expect(fallbacks).toBe(0);
  });
});

describe('a response is described by one observation of the asset', () => {
  let server: Server;
  let baseUrl: string;
  let deliveredBytes: number;

  function shrinkingSource(headBytes: number, actualBytes: number): AssetByteSource {
    deliveredBytes = actualBytes;
    return {
      head: async () => ({ byteLength: headBytes }),
      get: async (_path, options) => {
        const start = options?.range?.start ?? 0;
        const end = Math.min(options?.range?.end ?? actualBytes - 1, actualBytes - 1);
        const slice = new Uint8Array(Math.max(0, end - start + 1)).fill(1);
        return {
          ok: true,
          stream: new ReadableStream<Uint8Array>({
            start(controller) {
              if (slice.byteLength > 0) controller.enqueue(slice);
              controller.close();
            },
          }),
          byteLength: actualBytes,
          path: 'shrunk.bin',
          mtimeMs: 0,
        };
      },
    };
  }

  async function mount(source: AssetByteSource): Promise<void> {
    const middleware = createStoreServeMiddleware(source, {
      contentFilter: { isPathIgnored: () => false },
    });
    server = createServer((req, res) => {
      middleware(req, res, () => {
        if (res.headersSent) return;
        res.statusCode = 404;
        res.end();
      });
    });
    ({ baseUrl } = await listenOnLoopback(server));
  }

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });

  test('a range clamped against a stale size still declares the bytes it delivers', async () => {
    await mount(shrinkingSource(10_000, 4_000));

    const response = await fetch(`${baseUrl}/shrunk.bin`, { headers: { Range: 'bytes=0-9999' } });

    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(`bytes 0-${deliveredBytes - 1}/4000`);
    expect(response.headers.get('content-length')).toBe(String(deliveredBytes));
    expect((await response.arrayBuffer()).byteLength).toBe(deliveredBytes);
  });

  test('a range that the delivered asset cannot satisfy answers 416, not a short 206', async () => {
    await mount(shrinkingSource(10_000, 100));

    const response = await fetch(`${baseUrl}/shrunk.bin`, {
      headers: { Range: 'bytes=5000-5999' },
    });

    expect(response.status).toBe(416);
    expect(response.headers.get('content-range')).toBe('bytes */100');
  });
});

describe('canonical-path admission', () => {
  let contentDir: string;
  let server: Server;
  let baseUrl: string;

  beforeEach(async () => {
    contentDir = mkdtempSync(join(tmpdir(), 'ok-asset-serve-admit-'));
    mkdirSync(resolve(contentDir, 'secret'), { recursive: true });
    writeFileSync(resolve(contentDir, 'secret', 'token.png'), 'sensitive-bytes');
    symlinkSync(resolve(contentDir, 'secret', 'token.png'), resolve(contentDir, 'alias.png'));
    writeFileSync(resolve(contentDir, 'public.png'), 'public-bytes');

    const middleware = createStoreServeMiddleware(
      new LocalAssetStore({ contentDir, uploadStagingDir: join(contentDir, '.staging') }),
      {
        contentFilter: { isPathIgnored: (rel) => rel.startsWith('secret/') },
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
    rmSync(contentDir, { recursive: true, force: true });
  });

  test('a request whose canonical path is ignored falls through without streaming bytes', async () => {
    const response = await fetch(`${baseUrl}/alias.png`);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain('sensitive-bytes');
  });

  test('an unsatisfiable range on an ignored canonical path leaks no size through 416', async () => {
    const response = await fetch(`${baseUrl}/alias.png`, { headers: { Range: 'bytes=9999-' } });
    expect(response.status).toBe(404);
    expect(response.headers.get('content-range')).toBeNull();
  });

  test('an admitted canonical path still serves', async () => {
    const response = await fetch(`${baseUrl}/public.png`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('public-bytes');
  });
});
