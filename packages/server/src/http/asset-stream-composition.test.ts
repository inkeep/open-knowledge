import {
  createReadStream,
  mkdirSync,
  mkdtempSync,
  type ReadStream,
  renameSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { type FileHandle, rm } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { AssetByteSource } from '../asset-serve-layer.ts';
import { isPathWithheldFromReads } from '../content-filter.ts';
import { loggerFactory } from '../logger.ts';
import { listenOnLoopback } from '../loopback-rig-test-helpers.ts';
import { createAssetService } from '../services/assets.ts';
import { LocalAssetStore } from '../storage/local-asset-store.ts';
import { createAssetDownloadHandler, localAssetDownloadOf } from './asset-download-route.ts';

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, createReadStream: vi.fn(fs.createReadStream) };
});

const LARGE_DOWNLOAD = '/v1/brains/local/assets/download?path=docs/large.png';

let root: string;
let outside: string | undefined;
let server: Server | undefined;

async function start(options: { readonly beforeRead?: () => void } = {}) {
  root = mkdtempSync(resolve(tmpdir(), 'ok-asset-stream-'));
  mkdirSync(resolve(root, 'docs'));
  const file = resolve(root, 'docs', 'large.png');
  writeFileSync(file, Buffer.alloc(8_000_000, 97));
  const log = loggerFactory.getLogger('asset-stream-test');
  const logError = vi.spyOn(log, 'error');
  const uploadStagingDir = resolve(root, 'staging');
  const store = new LocalAssetStore({ contentDir: root, uploadStagingDir });
  const source: AssetByteSource = {
    head: (...args) => store.head(...args),
    get: (...args) => {
      options.beforeRead?.();
      return store.get(...args);
    },
  };
  const handleDownload = createAssetDownloadHandler({
    assetService: createAssetService({
      contentDir: root,
      documentAt: () => true,
      uploadStagingDir,
      getAttachmentFolderPath: async () => './',
      getAssetStore: () => store,
      isPathWithheldFromReads,
    }),
    getSource: () => source,
    log,
    ownsBrain: (brainId) => brainId === 'local',
    assetPathFor: () => undefined,
  });
  const fallback = vi.fn(
    (_req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
      res.end('fallback sentinel');
    },
  );
  server = createServer((req, res) => {
    const download = localAssetDownloadOf(req.url?.split('?')[0] ?? '');
    if (download !== undefined) void handleDownload(req, res, download);
    else fallback(req, res);
  });
  const { port } = await listenOnLoopback(server);
  return { port, file, fallback, logError };
}

interface StoreRead {
  readonly stream: ReadStream;
  readonly handle: FileHandle;
}

async function interceptStoreRead(prepare: (read: StoreRead) => void = () => {}) {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
  const intercepted = Promise.withResolvers<StoreRead>();
  vi.mocked(createReadStream).mockImplementationOnce((path, options) => {
    if (typeof options !== 'object' || typeof options.fd !== 'object') {
      const unowned = new Error('the store read did not pass the file handle it opened');
      intercepted.reject(unowned);
      throw unowned;
    }
    const stream = fs.createReadStream(path, { ...options, highWaterMark: 4096 });
    const read = { stream, handle: options.fd };
    prepare(read);
    intercepted.resolve(read);
    return stream;
  });
  return { storeRead: intercepted.promise };
}

afterEach(async () => {
  vi.mocked(createReadStream).mockReset();
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
  vi.mocked(createReadStream).mockImplementation(fs.createReadStream);
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolveClosed, reject) =>
      server?.close((error) => (error ? reject(error) : resolveClosed())),
    );
    server = undefined;
  }
  if (root) await rm(root, { recursive: true, force: true });
  if (outside) await rm(outside, { recursive: true, force: true });
  outside = undefined;
  vi.restoreAllMocks();
});

describe('folder host asset raw stream lifetime over HTTP', () => {
  test('a complete transfer serves every byte of the file', async () => {
    const { port, fallback } = await start();
    const response = await fetch(`http://127.0.0.1:${port}${LARGE_DOWNLOAD}`);
    expect(response.status).toBe(200);
    expect((await response.arrayBuffer()).byteLength).toBe(8_000_000);
    expect(fallback).not.toHaveBeenCalled();
  });

  test('a folder swapped for a link out of the brain after the path resolved answers 404 NOT_FOUND for the asset, not its bytes', async () => {
    const outsideDir = mkdtempSync(resolve(tmpdir(), 'ok-asset-outside-'));
    outside = outsideDir;
    writeFileSync(resolve(outsideDir, 'large.png'), Buffer.alloc(64, 98));
    const swapFolder = vi.fn(() => {
      renameSync(resolve(root, 'docs'), resolve(root, 'docs-moved'));
      symlinkSync(outsideDir, resolve(root, 'docs'), 'junction');
    });
    const { port, fallback } = await start({ beforeRead: swapFolder });
    const response = await fetch(`http://127.0.0.1:${port}${LARGE_DOWNLOAD}`);
    expect(swapFolder).toHaveBeenCalledOnce();
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toMatchObject({
      code: 'NOT_FOUND',
      data: { resource: 'asset', type: 'urn:openknowledge:error:asset-not-found' },
    });
    expect(fallback).not.toHaveBeenCalled();
  });

  test('a file shortened mid-download aborts the transfer after its binary prefix without a JSON or SPA fallback', async () => {
    const { port, file, fallback, logError } = await start();
    const fileShortened = Promise.withResolvers<void>();
    await interceptStoreRead(({ stream }) => {
      const readChunk = stream._read.bind(stream);
      let reads = 0;
      stream._read = (size) => {
        reads += 1;
        if (reads === 1) readChunk(size);
        else void fileShortened.promise.then(() => readChunk(size));
      };
    });
    const response = await new Promise<{
      bytes: Buffer;
      aborted: boolean;
      contentType: string | undefined;
    }>((resolveResponse, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path: LARGE_DOWNLOAD }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          if (chunks.length === 1) {
            truncateSync(file, 4_000_000);
            fileShortened.resolve();
          }
        });
        res.on('error', reject);
        res.on('aborted', () =>
          resolveResponse({
            bytes: Buffer.concat(chunks),
            aborted: true,
            contentType: res.headers['content-type'],
          }),
        );
        res.on('end', () =>
          resolveResponse({
            bytes: Buffer.concat(chunks),
            aborted: false,
            contentType: res.headers['content-type'],
          }),
        );
      });
      req.on('error', reject);
      req.end();
    });
    expect(response.aborted).toBe(true);
    expect(response.contentType).toBe('image/png');
    expect(response.bytes.length).toBeGreaterThan(0);
    expect(response.bytes.length).toBeLessThanOrEqual(4_000_000);
    expect(response.bytes.equals(Buffer.alloc(response.bytes.length, 97))).toBe(true);
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'api.asset.pipeline-failed',
        err: expect.objectContaining({
          message: 'The download ended before reaching its announced size',
        }),
      }),
      '[asset] pipeline failed mid-stream',
    );
    expect(fallback).not.toHaveBeenCalled();
  });

  test('a source failure after bytes arrive leaves only the original binary prefix', async () => {
    const { port, fallback } = await start();
    const { storeRead } = await interceptStoreRead(({ stream }) => {
      stream.pause();
      stream.once('data', () => stream.pause());
    });
    const response = await new Promise<{
      bytes: Buffer;
      aborted: boolean;
      contentType: string | undefined;
    }>((resolveResponse, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path: LARGE_DOWNLOAD }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          void storeRead.then(({ stream }) =>
            stream.destroy(new Error('injected disk read failure')),
          );
        });
        res.on('error', reject);
        res.on('aborted', () =>
          resolveResponse({
            bytes: Buffer.concat(chunks),
            aborted: true,
            contentType: res.headers['content-type'],
          }),
        );
        res.on('end', () =>
          resolveResponse({
            bytes: Buffer.concat(chunks),
            aborted: false,
            contentType: res.headers['content-type'],
          }),
        );
      });
      req.on('error', reject);
      req.end();
    });
    expect(response.aborted).toBe(true);
    expect(response.contentType).toBe('image/png');
    expect(response.bytes.length).toBeGreaterThan(0);
    expect(response.bytes.length).toBeLessThan(8_000_000);
    expect(response.bytes.equals(Buffer.alloc(response.bytes.length, 97))).toBe(true);
    expect(fallback).not.toHaveBeenCalled();
  });

  test.each(['destroy', 'resetAndDestroy'] as const)(
    'client %s destroys the file stream and does not reach the fallback',
    async (disconnect) => {
      const { port, fallback, logError } = await start();
      const streamClosed = Promise.withResolvers<void>();
      const { storeRead } = await interceptStoreRead(({ stream }) =>
        stream.once('close', () => streamClosed.resolve()),
      );
      await new Promise<void>((resolveAborted, reject) => {
        const req = request({ hostname: '127.0.0.1', port, path: LARGE_DOWNLOAD }, (res) => {
          res.once('data', () => {
            if (disconnect === 'resetAndDestroy') res.socket.resetAndDestroy();
            else res.destroy();
            resolveAborted();
          });
        });
        req.on('error', reject);
        req.end();
      });
      const { handle } = await storeRead;
      await streamClosed.promise;
      expect(handle.fd).toBe(-1);
      expect(fallback).not.toHaveBeenCalled();
      expect(logError).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'api.asset.pipeline-failed',
          err: expect.objectContaining({ code: 'ERR_STREAM_PREMATURE_CLOSE' }),
        }),
        '[asset] pipeline failed mid-stream',
      );
    },
  );

  test.each(['EPIPE', 'ECONNRESET'])(
    'a destination %s retains the binary prefix and records connection closure',
    async (code) => {
      const { port, fallback, logError } = await start();
      await interceptStoreRead(({ stream }) => stream.once('data', () => stream.pause()));
      let response: import('node:http').ServerResponse | undefined;
      server?.once('request', (_req, res) => {
        response = res;
      });
      const bytes = await new Promise<Buffer>((resolveAborted, reject) => {
        const req = request({ hostname: '127.0.0.1', port, path: LARGE_DOWNLOAD }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => {
            chunks.push(chunk);
            response?.emit(
              'error',
              Object.assign(new Error('injected destination failure'), { code }),
            );
          });
          res.on('aborted', () => resolveAborted(Buffer.concat(chunks)));
          res.on('error', reject);
          res.on('end', () => reject(new Error('transfer unexpectedly completed')));
        });
        req.on('error', reject);
        req.end();
      });
      expect(bytes.length).toBeGreaterThan(0);
      expect(bytes.length).toBeLessThan(8_000_000);
      expect(bytes.equals(Buffer.alloc(bytes.length, 97))).toBe(true);
      expect(logError).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'api.asset.pipeline-failed',
          err: expect.objectContaining({ code }),
        }),
        '[asset] pipeline failed mid-stream',
      );
      expect(fallback).not.toHaveBeenCalled();
    },
  );
});
