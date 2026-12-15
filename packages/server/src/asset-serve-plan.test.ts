import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { type AssetByteSource, serveAssetBytes } from './asset-serve-layer.ts';
import { decideRangeRequest, planAssetServe } from './asset-serve-plan.ts';
import { serveAssetResponse } from './asset-serve-web.ts';
import { listenOnLoopback } from './loopback-rig-test-helpers.ts';
import type { AssetByteRange } from './storage/providers.ts';

const PATH = 'photo.png';
const EPOCH = 'Thu, 01 Jan 1970 00:00:00 GMT';
const NODE_FRAMING_HEADERS = new Set(['connection', 'keep-alive', 'date', 'transfer-encoding']);

function slice(byteLength: number, range: AssetByteRange | undefined): ReadableStream<Uint8Array> {
  const start = range?.start ?? 0;
  const end = range?.end ?? byteLength - 1;
  const bytes = new Uint8Array(Math.max(0, end - start + 1));
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

function sourceOf(byteLength: number): AssetByteSource {
  return {
    head: async () => ({ byteLength }),
    get: async (_path, options) => ({
      ok: true,
      stream: slice(byteLength, options?.range),
      byteLength,
      path: PATH,
      mtimeMs: 0,
    }),
  };
}

interface Case {
  readonly name: string;
  readonly method?: 'GET' | 'HEAD';
  readonly range?: string;
  readonly ifRange?: string;
  readonly byteLength: number;
  readonly callerHeaders?: Record<string, string>;
  readonly expected: { readonly status: number; readonly headers: Record<string, string> };
}

const FULL_10K = {
  'accept-ranges': 'bytes',
  'cache-control': 'no-store',
  'content-length': '10000',
  'content-type': 'image/png',
  'last-modified': EPOCH,
};

const CASES: readonly Case[] = [
  { name: 'no Range', byteLength: 10_000, expected: { status: 200, headers: FULL_10K } },
  {
    name: 'single Range',
    range: 'bytes=0-99',
    byteLength: 10_000,
    expected: {
      status: 206,
      headers: { ...FULL_10K, 'content-length': '100', 'content-range': 'bytes 0-99/10000' },
    },
  },
  {
    name: 'suffix Range',
    range: 'bytes=-100',
    byteLength: 10_000,
    expected: {
      status: 206,
      headers: { ...FULL_10K, 'content-length': '100', 'content-range': 'bytes 9900-9999/10000' },
    },
  },
  {
    name: 'multi-range',
    range: 'bytes=0-9,20-29',
    byteLength: 10_000,
    expected: { status: 200, headers: FULL_10K },
  },
  {
    name: 'malformed Range',
    range: 'bananas',
    byteLength: 10_000,
    expected: { status: 200, headers: FULL_10K },
  },
  {
    name: 'If-Range present',
    range: 'bytes=0-99',
    ifRange: 'W/"whatever"',
    byteLength: 10_000,
    expected: { status: 200, headers: FULL_10K },
  },
  {
    name: 'zero-byte object plus Range',
    range: 'bytes=0-',
    byteLength: 0,
    expected: { status: 416, headers: { 'content-range': 'bytes */0' } },
  },
  {
    name: 'zero-byte object plus suffix Range',
    range: 'bytes=-5',
    byteLength: 0,
    expected: { status: 416, headers: { 'content-range': 'bytes */0' } },
  },
  {
    name: 'HEAD',
    method: 'HEAD',
    byteLength: 10_000,
    expected: { status: 200, headers: FULL_10K },
  },
  {
    name: 'HEAD with a Range',
    method: 'HEAD',
    range: 'bytes=0-99',
    byteLength: 10_000,
    expected: {
      status: 206,
      headers: { ...FULL_10K, 'content-length': '100', 'content-range': 'bytes 0-99/10000' },
    },
  },
  {
    name: 'caller headers present',
    byteLength: 10_000,
    callerHeaders: {
      'Content-Type': 'application/x-preset',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=31536000, immutable',
    },
    expected: {
      status: 200,
      headers: {
        ...FULL_10K,
        'cache-control': 'private, max-age=31536000, immutable',
        'content-type': 'application/x-preset',
        'x-content-type-options': 'nosniff',
      },
    },
  },
  {
    name: 'caller headers on a 416',
    range: 'bytes=0-',
    byteLength: 0,
    callerHeaders: { 'X-Content-Type-Options': 'nosniff' },
    expected: {
      status: 416,
      headers: { 'content-range': 'bytes */0', 'x-content-type-options': 'nosniff' },
    },
  },
];

function requestHeaders(c: Case): Record<string, string> {
  return {
    ...(c.range === undefined ? {} : { Range: c.range }),
    ...(c.ifRange === undefined ? {} : { 'If-Range': c.ifRange }),
  };
}

function observed(response: Response): { status: number; headers: Record<string, string> } {
  const headers: Record<string, string> = {};
  for (const [name, value] of response.headers) {
    if (!NODE_FRAMING_HEADERS.has(name)) headers[name] = value;
  }
  return { status: response.status, headers };
}

describe('the Node writer and the web writer answer one plan identically', () => {
  let server: Server;
  let baseUrl: string;
  let current: Case = CASES[0] as Case;

  beforeAll(async () => {
    server = createServer((req, res) => {
      void serveAssetBytes({
        req,
        res,
        source: sourceOf(current.byteLength),
        path: PATH,
        headers: current.callerHeaders,
      });
    });
    ({ baseUrl } = await listenOnLoopback(server));
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });

  async function throughNode(c: Case): Promise<Response> {
    current = c;
    const response = await fetch(`${baseUrl}/${PATH}`, {
      method: c.method ?? 'GET',
      headers: requestHeaders(c),
    });
    await response.arrayBuffer();
    return response;
  }

  async function throughWeb(c: Case): Promise<Response> {
    const requested = decideRangeRequest({
      rangeHeader: c.range,
      ifRangeHeader: c.ifRange,
      byteLength: c.byteLength,
    });
    const plan = planAssetServe({
      method: c.method ?? 'GET',
      requested,
      byteLength: c.byteLength,
      mtimeMs: 0,
      path: PATH,
      callerHeaders: c.callerHeaders,
    });
    return serveAssetResponse(plan, async (range) => slice(c.byteLength, range));
  }

  test.each(CASES)('$name', async (c) => {
    const node = observed(await throughNode(c));
    const web = observed(await throughWeb(c));
    expect(node).toEqual(c.expected);
    expect(web).toEqual(c.expected);
  });
});
