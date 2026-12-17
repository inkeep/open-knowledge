import { createHash } from 'node:crypto';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { resourceIdFromUuid } from '../resource-ids.ts';
import type { UploadCreateRequest } from '../schemas/api/uploads.ts';
import {
  brainUploadsUrl,
  createUploadClient,
  parseRetryAfterMs,
  type UploadCallResult,
  type UploadClient,
  type UploadFetch,
} from './client.ts';
import {
  isCapacityWaitExhausted,
  isRetryableUploadFailure,
  isRetryableUploadProblem,
  runUpload,
  type UploadPartSource,
} from './driver.ts';
import { formatUploadEtag } from './etag.ts';

const BASE = 'https://app.example/projects/p';
const U1 = resourceIdFromUuid('upload', '0190f5d2-3c4b-7a8d-9e0f-1a2b3c4d5e6f');
const A9 = resourceIdFromUuid('asset', '0190f5d2-3c4b-7a8d-9e0f-1a2b3c4d5e70');

const clipAsset = {
  kind: 'asset',
  id: A9,
  brainId: resourceIdFromUuid('brain', '0190f5d2-3c4b-7a8d-9e0f-1a2b3c4d5e71'),
  path: 'clip.mp4',
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
  size: 10,
  contentType: 'video/mp4',
  assetClass: 'mp4',
  mediaKind: 'video',
  sha256: 'a'.repeat(64),
  etag: `"sha256-${'a'.repeat(64)}"`,
  executable: false,
  status: 'complete',
  assetReason: null,
};
const clipDocument = {
  kind: 'document',
  id: resourceIdFromUuid('document', '0190f5d2-3c4b-7a8d-9e0f-1a2b3c4d5e74'),
  brainId: resourceIdFromUuid('brain', '0190f5d2-3c4b-7a8d-9e0f-1a2b3c4d5e71'),
  path: 'clip.mp4',
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
  title: 'clip.mp4',
  documentType: 'text',
  size: 10,
  version: 'e1.2',
  executable: false,
};
const notesDocument = {
  kind: 'document',
  id: resourceIdFromUuid('document', '0190f5d2-3c4b-7a8d-9e0f-1a2b3c4d5e72'),
  brainId: resourceIdFromUuid('brain', '0190f5d2-3c4b-7a8d-9e0f-1a2b3c4d5e71'),
  path: 'notes.md',
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
  title: 'Notes',
  documentType: 'markdown',
  size: 10,
  version: 'e1.2',
  executable: false,
};
const UPLOADS = '/v1/brains/p/uploads';
const PART_SIZE = 4;

type UploadsClient = ReturnType<typeof createUploadClient>;
const isPositiveInteger = (value: unknown) => Number.isInteger(value) && Number(value) > 0;

const clientOf = (fetch: UploadFetch) =>
  createUploadClient({
    connection: { connectionType: 'cli' },
    fetch,
    uploadsUrl: () => brainUploadsUrl(BASE, 'p'),
  });

interface FakeServerOptions {
  readonly partSize?: number;
  readonly maxConcurrentParts?: number;
  readonly failPart?: Map<number, (Response | Error)[]>;
  readonly digestOverride?: string;
  readonly missingOnFirstComplete?: number[];
  readonly createAnswer?: Response;
  readonly failCreate?: Response[];
  readonly failComplete?: Response[];
  readonly completesAsDocument?: boolean;
  readonly partsRead?: () => number;
}

interface FakeServer {
  readonly fetch: UploadFetch;
  readonly requests: string[];
  readonly received: Map<number, Uint8Array>;
  maxInFlight: number;
  readonly createBodies: Record<string, unknown>[];
}

const refusal = (
  status: number,
  code: string,
  data?: Record<string, unknown>,
  headers: Record<string, string> = {},
) =>
  Response.json(
    { code, message: 'Refused', ...(data === undefined ? {} : { data }) },
    { status, headers },
  );

const lostReply = () => new TypeError('Lost part reply');

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function fakeServer(size: number, options: FakeServerOptions = {}): FakeServer {
  const partSize = options.partSize ?? PART_SIZE;
  const partCount = Math.ceil(size / partSize);
  const received = new Map<number, Uint8Array>();
  const requests: string[] = [];
  const createBodies: Record<string, unknown>[] = [];
  let inFlight = 0;
  const heldParts: (() => void)[] = [];
  let partsArrived = 0;
  let completes = 0;
  const uploadFields = (status: 'uploading' | 'complete', partsReceived: readonly number[]) => ({
    id: U1,
    brainId: 'p',
    status,
    reason: null,
    path: 'clip.mp4',
    name: 'clip.mp4',
    size,
    mode: partCount === 1 ? 'single' : 'parts',
    partSize,
    partCount,
    partsReceived,
    expiresAt: '2026-10-02T00:00:00.000Z',
    requestId: null,
    createdBy: { id: 'usr_1', name: 'Ada', image: null, email: 'ada@example.com' },
    createdAt: '2026-10-01T00:00:00.000Z',
  });
  const server: FakeServer = {
    requests,
    received,
    createBodies,
    maxInFlight: 0,
    fetch: async (input, init) => {
      const url = new URL(input);
      const path = url.pathname.replace('/projects/p', '');
      requests.push(`${init.method} ${path}${url.search}`);
      if (init.method === 'POST' && path === UPLOADS) {
        createBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        const scripted = options.failCreate?.shift();
        if (scripted) return scripted;
        if (options.createAnswer) return options.createAnswer;
        return Response.json(
          {
            kind: 'upload',
            ...uploadFields('uploading', []),
            result: null,
            maxConcurrentParts: options.maxConcurrentParts ?? 2,
            pageUrl: null,
          },
          { status: 201 },
        );
      }
      const part = new RegExp(`^/v1/brains/p/uploads/${U1}/parts/(\\d+)$`).exec(path);
      if (init.method === 'PUT' && part) {
        const n = Number(part[1]);
        inFlight++;
        server.maxInFlight = Math.max(server.maxInFlight, inFlight);
        if (options.partsRead !== undefined) {
          const everyReadPartArrived = Promise.withResolvers<void>();
          heldParts.push(everyReadPartArrived.resolve);
          partsArrived++;
          if (partsArrived === options.partsRead())
            for (const release of heldParts.splice(0)) release();
          await everyReadPartArrived.promise;
        }
        inFlight--;
        const scripted = options.failPart?.get(n)?.shift();
        if (scripted instanceof Error) throw scripted;
        if (scripted) return scripted;
        const bytes = new Uint8Array(init.body as Uint8Array);
        const declared = new Headers(init.headers).get('openknowledge-sha256');
        if (declared !== sha(bytes)) return refusal(400, 'CONTENT_MISMATCH');
        received.set(n, bytes);
        return Response.json({ partNumber: n, size: bytes.byteLength });
      }
      if (init.method === 'POST' && path === `${UPLOADS}/${U1}/complete`) {
        const scripted = options.failComplete?.shift();
        if (scripted) return scripted;
        completes++;
        if (completes === 1 && options.missingOnFirstComplete) {
          for (const n of options.missingOnFirstComplete) received.delete(n);
          return refusal(409, 'UPLOAD_STATE_CONFLICT', {
            missingParts: options.missingOnFirstComplete,
          });
        }
        const hashes = Array.from({ length: partCount }, (_, i) => {
          const bytes = received.get(i + 1);
          if (!bytes) throw new Error(`part ${i + 1} missing at complete`);
          return createHash('sha256').update(bytes).digest();
        });
        const digest =
          partCount === 1
            ? { kind: 'sha256', value: hashes[0]?.toString('hex') }
            : {
                kind: 'sha256_parts',
                value:
                  options.digestOverride ??
                  createHash('sha256').update(Buffer.concat(hashes)).digest('hex'),
                partSize,
              };
        return Response.json({
          ...uploadFields(
            'complete',
            hashes.map((_, index) => index + 1),
          ),
          result: options.completesAsDocument
            ? { kind: 'document', document: clipDocument, deduped: false }
            : {
                kind: 'asset',
                asset: clipAsset,
                digest,
                storedEtag: formatUploadEtag(digest),
                deduped: false,
                storedAssetReason: null,
              },
        });
      }
      return new Response('unexpected', { status: 500 });
    },
  };
  return server;
}

function bytesOf(size: number): Uint8Array<ArrayBuffer> {
  return Uint8Array.from({ length: size }, (_, index) => (index * 7) % 251);
}

function sourceOf(bytes: Uint8Array<ArrayBuffer>): UploadPartSource {
  return {
    size: bytes.byteLength,
    readPart: async ({ start, end }) => bytes.slice(start, end),
  };
}

const request = (size: number): UploadCreateRequest => ({
  target: { kind: 'new', name: 'clip.mp4' },
  size,
  contentType: 'video/mp4',
});

describe('runUpload', () => {
  test('creates, sends every part with its hash, completes and matches the parts digest', async () => {
    const bytes = bytesOf(10);
    const server = fakeServer(10);
    const progress: number[] = [];
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytes),
      request: request(10),
      idempotencyKey: 'key-1',
      onProgress: (update) => {
        progress.push(update.bytesSent);
        expect(update.partsSent).toBe(progress.length);
      },
    });
    expect(outcome).toMatchObject({
      kind: 'completed',
      completed: { result: { asset: { id: A9 }, digest: { kind: 'sha256_parts', partSize: 4 } } },
    });
    expect([...server.received.keys()].sort()).toEqual([1, 2, 3]);
    expect(Buffer.concat([1, 2, 3].map((n) => server.received.get(n) ?? new Uint8Array()))).toEqual(
      Buffer.from(bytes),
    );
    expect(server.createBodies[0]).toMatchObject({
      target: { kind: 'new', name: 'clip.mp4' },
      idempotencyKey: 'key-1',
    });
    expect(progress.at(-1)).toBe(10);
  });

  test.each([4, 10])('recovers a completed %i-byte upload after losing the reply', async (size) => {
    const bytes = bytesOf(size);
    const server = fakeServer(size, { maxConcurrentParts: 1 });
    const options = { request: request(size), source: sourceOf(bytes), idempotencyKey: 'retry' };
    const interrupted = await runUpload({
      ...options,
      retry: { maxAttempts: 1 },
      client: clientOf(async (input, init) => {
        const response = await server.fetch(input, init);
        if (input.endsWith('/complete')) throw new TypeError('Lost reply');
        return response;
      }),
    });
    expect(interrupted).toMatchObject({
      kind: 'refused',
      phase: 'complete',
      failure: { kind: 'network' },
    });

    const client = clientOf(async (input, init) =>
      init.method === 'PUT'
        ? refusal(409, 'UPLOAD_STATE_CONFLICT', { state: 'complete' })
        : server.fetch(input, init),
    );
    expect(await runUpload({ ...options, client })).toMatchObject({
      kind: 'completed',
      completed: { id: U1, result: { asset: { id: A9 } } },
    });
    bytes[size - 1] = 255;
    expect(await runUpload({ ...options, client })).toMatchObject({
      kind: 'digest-mismatch',
      uploadId: U1,
    });
  });

  test('a concurrent part failure cannot hide a completed upload or skip checking the remaining bytes', async () => {
    const bytes = bytesOf(14);
    const server = fakeServer(bytes.length, { maxConcurrentParts: 2 });
    const options = {
      request: request(bytes.length),
      source: sourceOf(bytes),
      idempotencyKey: 'resume',
      retry: { maxAttempts: 1 },
    };
    expect(await runUpload({ ...options, client: clientOf(server.fetch) })).toMatchObject({
      kind: 'completed',
    });
    const resume = () => {
      const concurrent = Promise.withResolvers<void>();
      let putCount = 0;
      const client = clientOf(async (input, init) => {
        if (init.method !== 'PUT') return server.fetch(input, init);
        if (++putCount === 1) {
          await concurrent.promise;
          return refusal(409, 'UPLOAD_STATE_CONFLICT', { state: 'complete' });
        }
        concurrent.resolve();
        throw new TypeError('Lost part reply');
      });
      return runUpload({ ...options, client });
    };
    expect(await resume()).toMatchObject({ kind: 'completed', completed: { id: U1 } });
    bytes[bytes.length - 1] = 255;
    expect(await resume()).toMatchObject({ kind: 'digest-mismatch', uploadId: U1 });
  });

  test('a part conflict without a completed upload remains a refusal', async () => {
    const server = fakeServer(4, {
      failPart: new Map([[1, [refusal(409, 'UPLOAD_STATE_CONFLICT', { state: 'incomplete' })]]]),
    });
    expect(
      await runUpload({
        client: clientOf(server.fetch),
        source: sourceOf(bytesOf(4)),
        request: request(4),
      }),
    ).toMatchObject({
      kind: 'refused',
      phase: 'part',
      failure: { kind: 'problem', problem: { state: 'incomplete' } },
    });
    expect(server.requests.some((path) => path.endsWith('/complete'))).toBe(false);
  });

  test('retries only completion when the response stream breaks after HTTP 200', async () => {
    const interrupted = new ReadableStream({
      pull(controller) {
        controller.error(new TypeError('Connection lost'));
      },
    });
    const server = fakeServer(4, { failComplete: [new Response(interrupted)] });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(4)),
      request: request(4),
      sleep: async () => {},
    });
    expect(outcome).toMatchObject({ kind: 'completed', completed: { id: U1 } });
    expect(server.requests).toEqual([
      `POST ${UPLOADS}`,
      `PUT ${UPLOADS}/${U1}/parts/1`,
      `POST ${UPLOADS}/${U1}/complete`,
      `POST ${UPLOADS}/${U1}/complete`,
    ]);
  });

  test('does not retry a fully received HTTP 200 with malformed JSON', async () => {
    const server = fakeServer(4, { failComplete: [new Response('{')] });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(4)),
      request: request(4),
      sleep: async () => {},
    });
    expect(outcome).toMatchObject({
      kind: 'refused',
      phase: 'complete',
      failure: { kind: 'unexpected', status: 200, body: '{' },
    });
    expect(server.requests.filter((path) => path.endsWith('/complete'))).toHaveLength(1);
  });

  test('never has more parts in flight than the server allows', async () => {
    let partsRead = 0;
    const source = sourceOf(bytesOf(40));
    const server = fakeServer(40, { maxConcurrentParts: 2, partsRead: () => partsRead });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: {
        size: source.size,
        readPart: (range) => {
          partsRead++;
          return source.readPart(range);
        },
      },
      request: request(40),
    });
    expect(outcome.kind).toBe('completed');
    expect(server.maxInFlight).toBe(2);
  });

  async function retriedWaits(): Promise<number[]> {
    const waits: number[] = [];
    const server = fakeServer(10, {
      failPart: new Map([
        [
          2,
          [
            refusal(
              429,
              'TOO_MANY_REQUESTS',
              { type: 'urn:openknowledge:error:rate-limited' },
              { 'retry-after': '3' },
            ),
            lostReply(),
          ],
        ],
      ]),
    });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(outcome.kind).toBe('completed');
    expect(server.requests.filter((line) => line === `PUT ${UPLOADS}/${U1}/parts/2`)).toHaveLength(
      3,
    );
    return waits;
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('retries a part after a retryable refusal, waiting up to twice its Retry-After', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    expect(await retriedWaits()).toEqual([6000, 500]);
  });

  test('spreads an unhinted retry delay down to half its backoff, but never waits less than Retry-After', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    expect(await retriedWaits()).toEqual([3000, 250]);
  });

  test.each([
    ['the request limit', 429, 'BRAIN_BUSY', undefined],
    [
      'an overloaded project',
      503,
      'SERVICE_UNAVAILABLE',
      { type: 'urn:openknowledge:error:api-unavailable' },
    ],
  ] as const)(
    'retries a part a busy project refused for %s, waiting for Retry-After',
    async (_, status, code, data) => {
      const waits: number[] = [];
      const busy = refusal(status, code, data, { 'retry-after': '2' });
      const server = fakeServer(10, { failPart: new Map([[1, [busy]]]) });
      const outcome = await runUpload({
        client: clientOf(server.fetch),
        source: sourceOf(bytesOf(10)),
        request: request(10),
        sleep: async (ms) => {
          waits.push(ms);
        },
      });
      expect(outcome.kind).toBe('completed');
      expect(
        server.requests.filter((line) => line === `PUT ${UPLOADS}/${U1}/parts/1`),
      ).toHaveLength(2);
      expect(waits).toEqual([2000]);
    },
  );

  test('a part answered that the brain is still importing waits for its Retry-After before it is sent again', async () => {
    const waits: number[] = [];
    const importing = refusal(503, 'BRAIN_IMPORTING', undefined, { 'retry-after': '5' });
    const server = fakeServer(10, { failPart: new Map([[1, [importing]]]) });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(outcome.kind).toBe('completed');
    expect(waits).toEqual([5000]);
  });

  test('an answer outside the upload family is retried only when it carries Retry-After', () => {
    const unexpected = { kind: 'unexpected', status: 409, body: '' } as const;
    expect(isRetryableUploadFailure(unexpected)).toBe(false);
    expect(isRetryableUploadFailure({ ...unexpected, retryAfterMs: 2000 })).toBe(true);
    expect(isRetryableUploadFailure({ ...unexpected, status: 502 })).toBe(false);
  });

  test('a part answered that an earlier complete is still importing the upload is not sent again, and complete is repeated after the delay', async () => {
    const bytes = bytesOf(4);
    const waits: number[] = [];
    const server = fakeServer(4, { completesAsDocument: true });
    server.received.set(1, bytes);
    const importing = () =>
      refusal(404, 'UPLOAD_NOT_FOUND', { uploadEnd: 'discarded' }, { 'retry-after': '3' });
    let puts = 0;
    let completes = 0;
    const outcome = await runUpload({
      client: clientOf(async (input, init) => {
        if (init.method === 'PUT') {
          puts++;
          return importing();
        }
        if (input.endsWith('/complete') && ++completes === 1)
          return refusal(
            404,
            'UPLOAD_NOT_FOUND',
            { uploadEnd: 'discarded' },
            { 'retry-after': '3' },
          );
        return server.fetch(input, init);
      }),
      source: sourceOf(bytes),
      request: request(4),
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(outcome).toMatchObject({
      kind: 'completed',
      completed: { result: { kind: 'document' } },
    });
    expect(puts).toBe(1);
    expect(completes).toBe(2);
    expect(waits).toEqual([3000]);
  });

  test('retries timeouts and unavailable page links, not internal failures under either name', () => {
    expect(isRetryableUploadProblem('urn:openknowledge:error:request-timeout')).toBe(true);
    expect(isRetryableUploadProblem('urn:openknowledge:error:internal-server-error')).toBe(false);
    expect(isRetryableUploadProblem('urn:openknowledge:error:internal')).toBe(false);
    expect(isRetryableUploadProblem('urn:openknowledge:error:upload-page-link-unavailable')).toBe(
      true,
    );
  });

  test('stops on a refusal that a retry cannot fix and names the phase, which does not read as a wait for capacity that ran out', async () => {
    const server = fakeServer(10, {
      failPart: new Map([[1, [refusal(415, 'UNSUPPORTED_ASSET_TYPE')]]]),
    });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
    });
    expect(outcome).toMatchObject({
      kind: 'refused',
      phase: 'part',
      uploadId: U1,
      failure: {
        kind: 'problem',
        status: 415,
        problem: { type: 'urn:openknowledge:error:unsupported-asset-type' },
      },
    });
    expect(isCapacityWaitExhausted(outcome)).toBe(false);
  });

  test('stops at create on a storage quota refusal without retrying, keeping the figures', async () => {
    const quota = refusal(507, 'STORAGE_QUOTA_EXCEEDED', {
      limitBytes: 100,
      usedBytes: 95,
      requestedBytes: 10,
    });
    const server = fakeServer(10, { createAnswer: quota });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
    });
    expect(outcome).toMatchObject({
      kind: 'refused',
      phase: 'create',
      failure: {
        kind: 'problem',
        status: 507,
        problem: {
          type: 'urn:openknowledge:error:storage-quota-exceeded',
          limitBytes: 100,
          usedBytes: 95,
          requestedBytes: 10,
        },
      },
    });
    expect(server.requests).toEqual([`POST ${UPLOADS}`]);
  });

  test('a member cap held by agent uploads reaches the caller with their count and no retry hint', async () => {
    const capped = refusal(429, 'TOO_MANY_REQUESTS', {
      capScope: 'member',
      agentHolds: 2,
    });
    const server = fakeServer(10, { createAnswer: capped });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
      retry: { maxAttempts: 1 },
    });
    expect(outcome).toMatchObject({
      kind: 'refused',
      phase: 'create',
      failure: {
        kind: 'problem',
        status: 429,
        problem: {
          type: 'urn:openknowledge:error:rate-limited',
          capScope: 'member',
          agentHolds: 2,
        },
      },
    });
    expect(outcome.kind === 'refused' && outcome.failure).not.toHaveProperty('retryAfterMs');
  });

  test.each([
    ['a refusal sent with Retry-After', 'brain-action-permission', 2_000, true],
    ['a retryable cause without Retry-After', 'asset-uploading', undefined, false],
    ['a cause whose retry varies, without Retry-After', 'storage-error', undefined, false],
    ['a cause whose retry varies, with Retry-After', 'storage-error', 2_000, true],
    ['a lasting cause', 'file-too-large', undefined, false],
  ] as const)(
    '%s is retried exactly when it carries Retry-After',
    (_label, name, retryAfterMs, retried) => {
      const type = `urn:openknowledge:error:${name}` as const;
      expect(
        isRetryableUploadFailure({
          kind: 'problem',
          status: 409,
          problem: { type, title: name, status: 409 },
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        }),
      ).toBe(retried);
    },
  );

  test('a quota refusal and a bare 507 are never retryable', () => {
    expect(isRetryableUploadProblem('urn:openknowledge:error:storage-quota-exceeded')).toBe(false);
    expect(isRetryableUploadFailure({ kind: 'unexpected', status: 507 })).toBe(false);
  });

  test('resends the parts complete reports missing, then completes', async () => {
    const server = fakeServer(10, { missingOnFirstComplete: [2] });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
    });
    expect(outcome.kind).toBe('completed');
    expect(server.requests.filter((line) => line === `PUT ${UPLOADS}/${U1}/parts/2`)).toHaveLength(
      2,
    );
    expect(server.requests.filter((line) => line.endsWith('/complete'))).toHaveLength(2);
  });

  test('reports a digest the server computed from other bytes than the client sent', async () => {
    const server = fakeServer(10, { digestOverride: 'f'.repeat(64) });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
    });
    expect(outcome).toMatchObject({
      kind: 'digest-mismatch',
      uploadId: U1,
      received: { kind: 'sha256_parts', value: 'f'.repeat(64), partSize: 4 },
      completed: { result: { kind: 'asset', asset: clipAsset } },
    });
  });

  test('a completion that became a document completes without a digest to compare', async () => {
    const server = fakeServer(10, { digestOverride: 'f'.repeat(64), completesAsDocument: true });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
    });
    expect(outcome).toMatchObject({
      kind: 'completed',
      completed: {
        id: U1,
        brainId: 'p',
        status: 'complete',
        result: { kind: 'document', document: clipDocument, deduped: false },
      },
    });
  });

  test('an unfamiliar reservation is not a saved file and sends no bytes', async () => {
    const server = fakeServer(10, {
      createAnswer: Response.json({ kind: 'future_reservation' }, { status: 201 }),
    });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
    });
    expect(outcome).toMatchObject({
      kind: 'refused',
      phase: 'create',
      failure: { kind: 'unexpected', status: 201 },
    });
    expect(server.requests).toEqual([`POST ${UPLOADS}`]);
  });

  test('an unfamiliar upload match ends the request before sending bytes', async () => {
    const raw = { kind: 'existing_archive', archive: { id: 'one' } };
    const server = fakeServer(10, { createAnswer: Response.json(raw) });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
    });
    expect(outcome).toEqual({ kind: 'unknown', raw });
    expect(server.requests).toEqual([`POST ${UPLOADS}`]);
  });

  test('a completed upload with an unfamiliar result is preserved without repeating it', async () => {
    const server = fakeServer(10);
    const raw = { kind: 'archive', archive: { id: 'one' } };
    const outcome = await runUpload({
      client: clientOf(async (url, init) => {
        const reply = await server.fetch(url, init);
        if (!url.endsWith('/complete')) return reply;
        return Response.json({ ...(await reply.json()), result: raw });
      }),
      source: sourceOf(bytesOf(10)),
      request: request(10),
    });
    expect(outcome).toMatchObject({
      kind: 'completed',
      completed: { result: { kind: 'unknown', raw } },
    });
    expect(server.requests.filter((line) => line.endsWith('/complete'))).toHaveLength(1);
  });

  test('returns the existing file when create answers that the destination already holds it', async () => {
    const existing = {
      kind: 'existing_asset',
      asset: clipAsset,
      uploadId: null,
      requestId: null,
      pageUrl: null,
    };
    const server = fakeServer(10, { createAnswer: Response.json(existing, { status: 201 }) });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: { ...request(10), sha256: 'a'.repeat(64) },
    });
    expect(outcome).toEqual({ kind: 'deduped', deduped: existing });
    expect(server.requests).toEqual([`POST ${UPLOADS}`]);
  });

  test('returns the existing document when create answers that the document already holds the bytes', async () => {
    const existing = {
      kind: 'existing_document',
      document: notesDocument,
      requestId: null,
      pageUrl: null,
    };
    const server = fakeServer(10, { createAnswer: Response.json(existing, { status: 201 }) });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: {
        ...request(10),
        target: { kind: 'new', name: 'notes.md' },
        sha256: 'a'.repeat(64),
      },
      partSha256: ['a'.repeat(64)],
    });
    expect(outcome).toEqual({ kind: 'existing-document', existing });
    expect(server.requests).toEqual([`POST ${UPLOADS}`]);
  });

  test('stops sending when aborted and reports the upload id', async () => {
    const controller = new AbortController();
    const server = fakeServer(40, { maxConcurrentParts: 1 });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(40)),
      request: request(40),
      signal: controller.signal,
      onProgress: (update) => {
        if (update.partsSent === 2) controller.abort();
      },
    });
    expect(outcome).toEqual({ kind: 'aborted', uploadId: U1 });
    expect(server.requests.filter((line) => line.startsWith('PUT'))).toHaveLength(2);
  });
});

test('an interrupt that lands while the create is answering reports the reserved upload id and sends no part', async () => {
  const controller = new AbortController();
  const server = fakeServer(40, { maxConcurrentParts: 1 });
  const outcome = await runUpload({
    client: clientOf(async (input, init) => {
      const answered = await server.fetch(input, init);
      if (init.method === 'POST' && new URL(input).pathname.endsWith(UPLOADS)) controller.abort();
      return answered;
    }),
    source: sourceOf(bytesOf(40)),
    request: request(40),
    signal: controller.signal,
  });
  expect(outcome).toEqual({ kind: 'aborted', uploadId: U1 });
  expect(server.requests).toEqual([`POST ${UPLOADS}`]);
});

describe('runUpload while the cloud has no free part slot', () => {
  const RATE_LIMITED = 'urn:openknowledge:error:rate-limited';
  const PART_1 = `PUT ${UPLOADS}/${U1}/parts/1`;
  const noFreeSlot = () =>
    refusal(429, 'TOO_MANY_REQUESTS', { type: RATE_LIMITED }, { 'retry-after': '1' });
  const answers = (count: number, answer: () => Response | Error) =>
    Array.from({ length: count }, answer);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test.each([
    { budget: 'the default fault budget', retry: undefined },
    { budget: 'a reduced fault budget of two attempts', retry: { maxAttempts: 2 } },
  ])(
    'a part refused for want of a slot twenty times waits out each refusal, longer each time, and completes, under $budget',
    async ({ retry }) => {
      vi.spyOn(Math, 'random').mockReturnValue(1);
      const bytes = bytesOf(10);
      const waits: number[] = [];
      const server = fakeServer(10, { failPart: new Map([[1, answers(20, noFreeSlot)]]) });
      const outcome = await runUpload({
        client: clientOf(server.fetch),
        source: sourceOf(bytes),
        request: request(10),
        ...(retry === undefined ? {} : { retry }),
        sleep: async (ms) => {
          waits.push(ms);
        },
      });
      expect(outcome).toMatchObject({
        kind: 'completed',
        completed: { result: { asset: { id: A9 } } },
      });
      expect(server.requests.filter((line) => line === PART_1)).toHaveLength(21);
      expect(waits).toEqual([1000, 2000, 4000, 8000, ...Array.from({ length: 16 }, () => 15_000)]);
      expect(server.received.get(1)).toEqual(bytes.slice(0, PART_SIZE));
    },
  );

  test.each([
    { spread: 'the low end', random: 1, waits: [1000, 2000, 4000, 8000, 15_000, 15_000] },
    { spread: 'the high end', random: 0, waits: [2000, 4000, 8000, 16_000, 30_000, 30_000] },
  ])(
    'a part refused for want of a slot spreads each wait above its Retry-After and doubles its range up to the longest delay, at $spread',
    async ({ random, waits: expected }) => {
      vi.spyOn(Math, 'random').mockReturnValue(random);
      const waits: number[] = [];
      const server = fakeServer(10, { failPart: new Map([[1, answers(6, noFreeSlot)]]) });
      const outcome = await runUpload({
        client: clientOf(server.fetch),
        source: sourceOf(bytesOf(10)),
        request: request(10),
        sleep: async (ms) => {
          waits.push(ms);
        },
      });
      expect(outcome).toMatchObject({ kind: 'completed' });
      expect(waits).toEqual(expected);
    },
  );

  test.each([
    { spread: 'the low end', random: 1, waits: [1000, 2000, 4000, 8000, 15_000, 15_000, 250] },
    { spread: 'the high end', random: 0, waits: [2000, 4000, 8000, 16_000, 30_000, 30_000, 500] },
  ])(
    'a part under a two-attempt fault budget still spreads and grows its waits for a slot above a one-second Retry-After, while its one fault keeps the short delay, at $spread',
    async ({ random, waits: expected }) => {
      vi.spyOn(Math, 'random').mockReturnValue(random);
      const waits: number[] = [];
      const server = fakeServer(10, {
        failPart: new Map([[1, [...answers(6, noFreeSlot), lostReply()]]]),
      });
      const outcome = await runUpload({
        client: clientOf(server.fetch),
        source: sourceOf(bytesOf(10)),
        request: request(10),
        retry: { maxAttempts: 2, baseDelayMs: 500 },
        sleep: async (ms) => {
          waits.push(ms);
        },
      });
      expect(outcome).toMatchObject({ kind: 'completed' });
      expect(waits).toEqual(expected);
    },
  );

  test('a part told to retry a full slot after more than half the longest delay never waits less than its Retry-After', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const waits: number[] = [];
    const server = fakeServer(10, {
      failPart: new Map([
        [
          1,
          answers(3, () =>
            refusal(429, 'TOO_MANY_REQUESTS', { type: RATE_LIMITED }, { 'retry-after': '20' }),
          ),
        ],
      ]),
    });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(outcome).toMatchObject({ kind: 'completed' });
    expect(waits).toEqual([20_000, 20_000, 20_000]);
  });

  test('a part told to retry a full slot after longer than the caller’s wait budget ends the upload as refused without waiting', async () => {
    const waits: number[] = [];
    const server = fakeServer(10, {
      failPart: new Map([
        [
          1,
          answers(3, () =>
            refusal(429, 'TOO_MANY_REQUESTS', { type: RATE_LIMITED }, { 'retry-after': '20' }),
          ),
        ],
      ]),
    });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
      retry: { maxCapacityWaitMs: 10_000 },
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(outcome).toMatchObject({
      kind: 'refused',
      phase: 'part',
      uploadId: U1,
      failure: { kind: 'problem', status: 429, problem: { type: RATE_LIMITED } },
    });
    expect(waits).toEqual([]);
    expect(server.requests.filter((line) => line === PART_1)).toHaveLength(1);
  });

  test('a part refused for want of a slot for longer than the caller’s wait budget ends the upload as refused at that part, read as a wait for capacity that ran out', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const waits: number[] = [];
    const server = fakeServer(10, { failPart: new Map([[1, answers(50, noFreeSlot)]]) });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
      retry: { maxCapacityWaitMs: 10_000 },
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(outcome).toMatchObject({
      kind: 'refused',
      phase: 'part',
      uploadId: U1,
      failure: { kind: 'problem', status: 429, problem: { type: RATE_LIMITED } },
    });
    expect(waits).toEqual([1000, 2000, 4000]);
    expect(server.requests.filter((line) => line === PART_1)).toHaveLength(4);
    expect(server.requests).not.toContain(`POST ${UPLOADS}/${U1}/complete`);
    expect(isCapacityWaitExhausted(outcome)).toBe(true);
  });

  test('a part the cloud never finds a slot for ends the upload as refused within fifteen minutes of waiting by default', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const waits: number[] = [];
    const server = fakeServer(10, { failPart: new Map([[1, answers(1000, noFreeSlot)]]) });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(outcome).toMatchObject({ kind: 'refused', phase: 'part', uploadId: U1 });
    const waitedMs = waits.reduce((total, ms) => total + ms, 0);
    expect(waitedMs).toBeLessThanOrEqual(15 * 60_000);
    expect(waitedMs).toBeGreaterThan(15 * 60_000 - 30_000);
  });

  test('a part that meets faults after many refusals for want of a slot still gets the whole fault budget', async () => {
    const server = fakeServer(10, {
      failPart: new Map([[1, [...answers(20, noFreeSlot), ...answers(4, lostReply)]]]),
    });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
      sleep: async () => undefined,
    });
    expect(outcome).toMatchObject({ kind: 'completed' });
    expect(server.requests.filter((line) => line === PART_1)).toHaveLength(25);
  });

  test('waiting for a slot before a fault leaves the fault’s backoff as if the wait had not happened', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const waitsWith = async (before: Response[]): Promise<number[]> => {
      const waits: number[] = [];
      const server = fakeServer(10, {
        failPart: new Map([[2, [...before, lostReply()]]]),
      });
      const outcome = await runUpload({
        client: clientOf(server.fetch),
        source: sourceOf(bytesOf(10)),
        request: request(10),
        sleep: async (ms) => {
          waits.push(ms);
        },
      });
      expect(outcome.kind).toBe('completed');
      return waits;
    };
    const faultAlone = await waitsWith([]);
    const afterSlotWaits = await waitsWith(answers(2, noFreeSlot));
    expect(faultAlone).toHaveLength(1);
    expect(afterSlotWaits).toEqual([2000, 4000, ...faultAlone]);
  });

  test('cancelling while a part waits for a slot ends the run as aborted and sends nothing more', async () => {
    const controller = new AbortController();
    const server = fakeServer(10, { failPart: new Map([[1, answers(50, noFreeSlot)]]) });
    const cancelOnceRefused: UploadFetch = async (input, init) => {
      const response = await server.fetch(input, init);
      if (response.status === 429) setTimeout(() => controller.abort(), 0);
      return response;
    };
    const outcome = await runUpload({
      client: clientOf(cancelOnceRefused),
      source: sourceOf(bytesOf(10)),
      request: request(10),
      signal: controller.signal,
    });
    expect(outcome).toEqual({ kind: 'aborted', uploadId: U1 });
    expect(server.requests.filter((line) => line === PART_1)).toHaveLength(1);
    expect(server.requests).not.toContain(`POST ${UPLOADS}/${U1}/complete`);
  });

  test('waiting for a slot stops once the cloud reports the upload gone', async () => {
    const server = fakeServer(10, {
      failPart: new Map([
        [
          1,
          [...answers(3, noFreeSlot), refusal(404, 'UPLOAD_NOT_FOUND', { uploadEnd: 'expired' })],
        ],
      ]),
    });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
      sleep: async () => undefined,
    });
    expect(outcome).toMatchObject({
      kind: 'refused',
      phase: 'part',
      uploadId: U1,
      failure: {
        kind: 'problem',
        status: 404,
        problem: { type: 'urn:openknowledge:error:upload-not-found', reason: 'expired' },
      },
    });
    expect(server.requests.filter((line) => line === PART_1)).toHaveLength(4);
    expect(server.requests).not.toContain(`POST ${UPLOADS}/${U1}/complete`);
  });

  test('a part refused for want of a slot with no Retry-After is not sent again', async () => {
    const waits: number[] = [];
    const server = fakeServer(10, {
      failPart: new Map([
        [1, answers(2, () => refusal(429, 'TOO_MANY_REQUESTS', { type: RATE_LIMITED }))],
      ]),
    });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(outcome).toMatchObject({ kind: 'refused', phase: 'part', uploadId: U1 });
    expect(server.requests.filter((line) => line === PART_1)).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  test.each([
    {
      policy: 'the default policy',
      retry: undefined,
      waits: [500, 1000, 2000, 4000, 8000, 15_000],
    },
    {
      policy: 'a caller’s shortest delay of 50 ms',
      retry: { baseDelayMs: 50 },
      waits: [50, 100, 200, 400, 800, 1600],
    },
  ])(
    'a part told to retry a full slot after zero seconds waits at least the shortest delay, longer each time, instead of resending at once, and completes, under $policy',
    async ({ retry, waits: expected }) => {
      vi.spyOn(Math, 'random').mockReturnValue(1);
      const waits: number[] = [];
      const server = fakeServer(10, {
        failPart: new Map([
          [
            1,
            answers(6, () =>
              refusal(429, 'TOO_MANY_REQUESTS', { type: RATE_LIMITED }, { 'retry-after': '0' }),
            ),
          ],
        ]),
      });
      const outcome = await runUpload({
        client: clientOf(server.fetch),
        source: sourceOf(bytesOf(10)),
        request: request(10),
        ...(retry === undefined ? {} : { retry }),
        sleep: async (ms) => {
          waits.push(ms);
        },
      });
      expect(outcome).toMatchObject({
        kind: 'completed',
        completed: { result: { asset: { id: A9 } } },
      });
      expect(server.requests.filter((line) => line === PART_1)).toHaveLength(7);
      expect(waits).toEqual(expected);
    },
  );

  test('a part whose faults alternate with refusals for want of a slot ends the upload after the fault budget', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const faultThenNoSlot = () => [lostReply(), noFreeSlot()];
    const waits: number[] = [];
    const server = fakeServer(10, {
      failPart: new Map([[1, Array.from({ length: 20 }, faultThenNoSlot).flat()]]),
    });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(outcome).toMatchObject({
      kind: 'refused',
      phase: 'part',
      uploadId: U1,
      failure: { kind: 'network' },
    });
    expect(server.requests.filter((line) => line === PART_1)).toHaveLength(9);
    expect(waits).toEqual([500, 2000, 1000, 4000, 2000, 8000, 4000, 16_000]);
  });

  test('a part waiting for a slot stops once another part of the upload is refused for good', async () => {
    const PART_2 = `PUT ${UPLOADS}/${U1}/parts/2`;
    const events: string[] = [];
    const nextTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    const part1Refused = Promise.withResolvers<void>();
    const part2Refused = Promise.withResolvers<void>();
    const server = fakeServer(8, {
      maxConcurrentParts: 2,
      failPart: new Map([
        [1, [refusal(415, 'UNSUPPORTED_ASSET_TYPE')]],
        [2, answers(8, noFreeSlot)],
      ]),
    });
    const holdPart1: UploadFetch = async (input, init) => {
      const response = await server.fetch(input, init);
      if (new URL(input).pathname.endsWith('/parts/1')) {
        await part2Refused.promise;
        await nextTurn();
      }
      return response;
    };
    const client = clientOf(holdPart1);
    const watched: UploadClient = {
      ...client,
      putPart: async (uploadId, partNumber, bytes, options) => {
        const result = await client.putPart(uploadId, partNumber, bytes, options);
        if (!result.ok) {
          events.push(`part ${partNumber} refused`);
          (partNumber === 1 ? part1Refused : part2Refused).resolve();
        }
        return result;
      },
    };
    let held = false;
    const outcome = await runUpload({
      client: watched,
      source: sourceOf(bytesOf(8)),
      request: request(8),
      sleep: async () => {
        events.push('waiting');
        if (!held) {
          held = true;
          await part1Refused.promise;
          await nextTurn();
        }
        events.push('woken');
      },
    });
    expect(events.slice(0, 4)).toEqual(['part 2 refused', 'waiting', 'part 1 refused', 'woken']);
    expect(outcome).toMatchObject({
      kind: 'refused',
      phase: 'part',
      uploadId: U1,
      failure: {
        kind: 'problem',
        status: 415,
        problem: { type: 'urn:openknowledge:error:unsupported-asset-type' },
      },
    });
    expect(server.requests.filter((line) => line === PART_2)).toHaveLength(1);
  });

  test('a part told the same request is already in progress stays a fault even with a Retry-After, and ends the upload after the fault budget', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const CONCURRENT_OPERATION = 'urn:openknowledge:error:concurrent-operation';
    const inProgress = () =>
      refusal(409, 'CONCURRENT_OPERATION', { retryAfterSeconds: 1 }, { 'retry-after': '1' });
    const waits: number[] = [];
    const server = fakeServer(10, { failPart: new Map([[1, answers(5, inProgress)]]) });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(outcome).toMatchObject({
      kind: 'refused',
      phase: 'part',
      uploadId: U1,
      failure: { kind: 'problem', status: 409, problem: { type: CONCURRENT_OPERATION } },
    });
    expect(server.requests.filter((line) => line === PART_1)).toHaveLength(5);
    expect(waits).toEqual([1000, 1000, 1000, 1000]);
  });
});

describe('runUpload while the cloud is too busy to finish or open an upload', () => {
  const RATE_LIMITED = 'urn:openknowledge:error:rate-limited';
  const tooBusy = (seconds: string) => () =>
    refusal(429, 'TOO_MANY_REQUESTS', {}, { 'retry-after': seconds });
  const answers = (count: number, answer: () => Response | Error) =>
    Array.from({ length: count }, answer);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('a completion refused as too busy more often than any fault budget waits out each refusal, longer each time, and completes', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const waits: number[] = [];
    const server = fakeServer(10, { failComplete: answers(12, tooBusy('1')) });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(outcome).toMatchObject({
      kind: 'completed',
      completed: { result: { asset: { id: A9 } } },
    });
    expect(
      server.requests.filter((line) => line === `POST ${UPLOADS}/${U1}/complete`),
    ).toHaveLength(13);
    expect(waits).toEqual([1000, 2000, 4000, 8000, ...Array.from({ length: 8 }, () => 15_000)]);
  });

  test('a completion refused as too busy for longer than the caller’s wait budget ends as refused at complete, read as a wait for capacity that ran out', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const waits: number[] = [];
    const server = fakeServer(10, { failComplete: answers(50, tooBusy('1')) });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
      retry: { maxCapacityWaitMs: 10_000 },
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(outcome).toMatchObject({
      kind: 'refused',
      phase: 'complete',
      uploadId: U1,
      failure: { kind: 'problem', status: 429, problem: { type: RATE_LIMITED } },
    });
    expect(waits).toEqual([1000, 2000, 4000]);
    expect(
      server.requests.filter((line) => line === `POST ${UPLOADS}/${U1}/complete`),
    ).toHaveLength(4);
    expect(isCapacityWaitExhausted(outcome)).toBe(true);
  });

  test('a part told to retry after an hour waits no longer than the longest delay', async () => {
    const waits: number[] = [];
    const busy = refusal(
      503,
      'SERVICE_UNAVAILABLE',
      { type: 'urn:openknowledge:error:api-unavailable' },
      { 'retry-after': '3600' },
    );
    const server = fakeServer(10, { failPart: new Map([[1, [busy]]]) });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
      sleep: async (ms) => {
        waits.push(ms);
      },
    });

    expect(outcome.kind).toBe('completed');
    expect(waits).toEqual([30_000]);
  });

  test('opening an upload told to retry after an hour waits no longer than the longest delay', async () => {
    const waits: number[] = [];
    const server = fakeServer(10, { failCreate: answers(1, tooBusy('3600')) });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
      sleep: async (ms) => {
        waits.push(ms);
      },
    });

    expect(outcome.kind).toBe('completed');
    expect(waits).toEqual([30_000]);
  });

  test('every attempt to open an upload declares the same part digests, a retried one included', async () => {
    const bytes = bytesOf(10);
    const partSha256 = [bytes.slice(0, 4), bytes.slice(4, 8), bytes.slice(8)].map(sha);
    const server = fakeServer(10, { failCreate: answers(2, tooBusy('1')) });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytes),
      request: request(10),
      partSha256,
      sleep: async () => {},
    });

    expect(outcome.kind).toBe('completed');
    expect(server.createBodies).toHaveLength(3);
    for (const body of server.createBodies) expect(body.descriptors).toEqual({ partSha256 });
  });

  test('opening an upload refused as too busy still ends at create after the fault budget, waiting out each Retry-After, and does not read as a wait for capacity that ran out', async () => {
    const waits: number[] = [];
    const server = fakeServer(10, { failCreate: answers(5, tooBusy('30')) });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(10)),
      request: request(10),
      sleep: async (ms) => {
        waits.push(ms);
      },
    });
    expect(outcome).toMatchObject({
      kind: 'refused',
      phase: 'create',
      failure: { kind: 'problem', status: 429, problem: { type: RATE_LIMITED } },
    });
    expect(server.requests).toEqual(Array.from({ length: 5 }, () => `POST ${UPLOADS}`));
    expect(waits).toEqual([30_000, 30_000, 30_000, 30_000]);
    expect(isCapacityWaitExhausted(outcome)).toBe(false);
  });
});

const PNG_REQUEST: UploadCreateRequest = {
  target: { kind: 'new', name: 'a.png' },
  size: 1,
  contentType: 'image/png',
};

describe('upload client', () => {
  const seenBy = (answer: () => Response) => {
    const seen: string[] = [];
    const client = createUploadClient({
      connection: { connectionType: 'cli' },
      uploadsUrl: () => brainUploadsUrl(`${BASE}/`, 'p'),
      fetch: async (input, init) => {
        seen.push(
          `${init.method} ${input}${typeof init.body === 'string' ? ` ${init.body}` : ''}${init.keepalive === true ? ' keepalive' : ''}`,
        );
        return answer();
      },
    });
    return { client, seen };
  };

  test('runs create, get, list, complete, end, delete and refresh on the project /v1 uploads procedures and keeps parts on file transfer', async () => {
    const { client, seen } = seenBy(() => Response.json({}));
    await client.create(
      {
        target: { kind: 'replace', assetId: 'a1', ifMatch: '"v1"' },
        size: 3,
        contentType: 'video/mp4',
      },
      {
        idempotencyKey: 'key-1',
        channel: 'web',
        requestId: '3f1d2c4b-5a6e-4f70-8a9b-0c1d2e3f4a5b',
        agentHold: true,
      },
    );
    await client.putPart('u1', 1, new Uint8Array([1, 2, 3]), { sha256: 'a'.repeat(64) });
    await client.get('u1');
    await client.list({ requestId: '3f1d2c4b-5a6e-4f70-8a9b-0c1d2e3f4a5b' });
    await client.complete('u1');
    await client.refresh('u1');
    await client.end('u1');
    await client.end('u1', { keepalive: true });
    await client.delete('u1');
    await client.delete('u1', { keepalive: true });
    expect(seen).toEqual([
      `POST ${BASE}${UPLOADS} {"target":{"kind":"replace","assetId":"a1","ifMatch":"\\"v1\\""},"size":3,"contentType":"video/mp4","channel":"web","requestId":"3f1d2c4b-5a6e-4f70-8a9b-0c1d2e3f4a5b","idempotencyKey":"key-1","agentHold":true}`,
      `PUT ${BASE}${UPLOADS}/u1/parts/1`,
      `GET ${BASE}${UPLOADS}/u1`,
      `GET ${BASE}${UPLOADS}?requestId=3f1d2c4b-5a6e-4f70-8a9b-0c1d2e3f4a5b`,
      `POST ${BASE}${UPLOADS}/u1/complete`,
      `POST ${BASE}${UPLOADS}/u1/refresh`,
      `POST ${BASE}${UPLOADS}/u1/end`,
      `POST ${BASE}${UPLOADS}/u1/end keepalive`,
      `DELETE ${BASE}${UPLOADS}/u1`,
      `DELETE ${BASE}${UPLOADS}/u1 keepalive`,
    ]);
  });

  test('a delete stops when its signal aborts', async () => {
    const reason = new Error('page hidden');
    const controller = new AbortController();
    const client = createUploadClient({
      connection: { connectionType: 'cli' },
      uploadsUrl: () => brainUploadsUrl(`${BASE}/`, 'p'),
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init.signal;
          if (signal === undefined || signal === null) return;
          if (signal.aborted) reject(signal.reason);
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
    });

    const deleting = client.delete('u1', { signal: controller.signal });
    controller.abort(reason);

    expect(await deleting).toEqual({ ok: false, kind: 'network', error: reason });
  });

  test('sends a folder sync staging target in the /v1 create body as the target', async () => {
    const { client, seen } = seenBy(() => Response.json({}));
    const operation = {
      bindingId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a01',
      incarnationId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a02',
      batchId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a03',
      operationId: 'create-1',
    };
    const request = {
      target: { kind: 'folder_sync', name: 'photo.png', operation },
      size: 3,
      contentType: 'image/png',
      sha256: 'a'.repeat(64),
    } as const;
    await client.create(request, { idempotencyKey: 'key-2' });
    expect(seen.map((entry) => JSON.parse(entry.slice(entry.indexOf('{'))))).toEqual([
      { ...request, idempotencyKey: 'key-2' },
    ]);
  });

  test('reads a /v1 upload refusal as its upload problem, with its fields and retry hint', async () => {
    const { client } = seenBy(() => refusal(429, 'TOO_MANY_REQUESTS', {}, { 'retry-after': '4' }));
    expect(await client.create(PNG_REQUEST)).toEqual({
      ok: false,
      kind: 'problem',
      status: 429,
      problem: { type: 'urn:openknowledge:error:rate-limited', title: 'Refused', status: 429 },
      retryAfterMs: 4000,
    });
    const named = seenBy(() => refusal(409, 'ASSET_NAME_REFUSED', { nameReason: 'reserved' }));
    expect(await named.client.complete('u1')).toMatchObject({
      kind: 'problem',
      problem: { type: 'urn:openknowledge:error:asset-name-refused', nameReason: 'reserved' },
    });
    const changed = seenBy(() => refusal(412, 'PRECONDITION_FAILED', { etag: '"sha256-x"' }));
    expect(await changed.client.complete('u1')).toMatchObject({
      kind: 'problem',
      problem: { type: 'urn:openknowledge:error:asset-precondition-failed' },
      etag: '"sha256-x"',
    });
    const missing = seenBy(() => refusal(404, 'NOT_FOUND', { resource: 'asset' }));
    expect(await missing.client.complete('u1')).toMatchObject({
      kind: 'problem',
      status: 404,
      problem: { type: 'urn:openknowledge:error:asset-not-found' },
    });
  });

  test('reads a create and its upload from an earlier server that omitted nullable fields', async () => {
    const principal = { id: 'usr_1', name: 'Ada', image: null, email: 'ada@example.com' };
    const earlier = {
      kind: 'upload',
      id: U1,
      brainId: 'p',
      uploadId: U1,
      status: 'uploading',
      reason: null,
      path: 'clip.mp4',
      name: 'clip.mp4',
      size: 3,
      mode: 'single',
      partSize: 3,
      partCount: 1,
      partsReceived: [],
      expiresAt: '2026-10-02T00:00:00.000Z',
      requestId: null,
      createdBy: principal,
      createdAt: '2026-10-01T00:00:00.000Z',
      result: null,
      maxConcurrentParts: 2,
    };
    const { client } = seenBy(() => Response.json(earlier, { status: 201 }));
    const filled = { ...earlier, pageUrl: null };
    expect(await client.create({ name: 'clip.mp4', size: 3, contentType: 'video/mp4' })).toEqual({
      ok: true,
      status: 201,
      value: filled,
    });
    const { kind: _kind, result: _result, maxConcurrentParts: _parts, ...upload } = earlier;
    const read = seenBy(() => Response.json({ ...upload, result: null }));
    const got = await read.client.get(U1);
    expect(got).toMatchObject({ ok: true, value: { createdBy: principal } });
    expect(got.ok && got.value.maxConcurrentParts).toSatisfy(isPositiveInteger);
  });

  const earlierUpload = {
    id: U1,
    brainId: 'p',
    status: 'uploading',
    reason: null,
    path: 'clip.mp4',
    name: 'clip.mp4',
    size: 3,
    mode: 'single',
    partSize: 3,
    partCount: 1,
    partsReceived: [],
    expiresAt: '2026-10-02T00:00:00.000Z',
    requestId: null,
    createdBy: { id: 'usr_1', name: 'Ada', image: null, email: 'ada@example.com' },
    createdAt: '2026-10-01T00:00:00.000Z',
    result: null,
  };
  const earlierCompleted = {
    ...earlierUpload,
    status: 'complete',
    result: { kind: 'document', document: clipDocument, deduped: false },
  };
  const earlierRefreshed = {
    ...earlierUpload,
    descriptors: [
      {
        method: 'PUT',
        url: `${BASE}${UPLOADS}/${U1}/parts/1`,
        headers: {},
        expiresAt: '2026-10-01T00:15:00.000Z',
      },
    ],
    curl: ['curl -T FILE'],
    powershell: ['Invoke-WebRequest'],
  };
  const uploadsOf = (result: UploadCallResult<unknown>): readonly unknown[] => {
    if (!result.ok) return [];
    const value = result.value as { readonly items?: readonly unknown[] };
    return value.items ?? [value];
  };

  test.each([
    { call: 'get', answer: earlierUpload, read: (client: UploadsClient) => client.get(U1) },
    { call: 'end', answer: earlierUpload, read: (client: UploadsClient) => client.end(U1) },
    {
      call: 'delete',
      answer: earlierUpload,
      read: (client: UploadsClient) => client.delete(U1),
    },
    {
      call: 'complete',
      answer: earlierCompleted,
      read: (client: UploadsClient) => client.complete(U1),
    },
    {
      call: 'refresh',
      answer: earlierRefreshed,
      read: (client: UploadsClient) => client.refresh(U1),
    },
    {
      call: 'list',
      answer: { items: [earlierUpload, earlierCompleted], nextCursor: null },
      read: (client: UploadsClient) => client.list(),
    },
  ])(
    'reads $call from an earlier server that sent no maxConcurrentParts, giving each upload one',
    async ({ answer, read }) => {
      const { client } = seenBy(() => Response.json(answer));
      const result = await read(client);
      expect(result.ok).toBe(true);
      const uploads = uploadsOf(result);
      expect(uploads.length).toBeGreaterThan(0);
      for (const upload of uploads)
        expect((upload as { maxConcurrentParts?: unknown }).maxConcurrentParts).toSatisfy(
          isPositiveInteger,
        );
    },
  );

  test('reads the maxConcurrentParts a server sends unchanged', async () => {
    const sent = { ...earlierUpload, maxConcurrentParts: 5 };
    const { client } = seenBy(() => Response.json(sent));
    expect(await client.get(U1)).toMatchObject({ ok: true, value: { maxConcurrentParts: 5 } });
    const page = seenBy(() => Response.json({ items: [sent], nextCursor: null }));
    expect(await page.client.list()).toMatchObject({
      ok: true,
      value: { items: [{ maxConcurrentParts: 5 }] },
    });
  });

  test('reads a completion from an earlier server as the completed upload with what it published', async () => {
    const { client } = seenBy(() => Response.json(earlierCompleted));
    expect(await client.complete(U1)).toMatchObject({
      ok: true,
      status: 200,
      value: { id: U1, status: 'complete', reason: null, result: earlierCompleted.result },
    });
  });

  test.each([
    { reply: 'an upload still uploading', status: 'uploading', result: earlierCompleted.result },
    { reply: 'a completion that names nothing published', status: 'complete', result: null },
  ])('does not report $reply as a completed upload', async ({ status, result }) => {
    const { client } = seenBy(() =>
      Response.json({ ...earlierUpload, maxConcurrentParts: 2, status, result }),
    );
    expect(await client.complete(U1)).toMatchObject({
      ok: false,
      kind: 'unexpected',
      status: 200,
    });
  });

  test.each([
    {
      answer: 'an existing document',
      earlier: { kind: 'existing_document', document: notesDocument },
      filledIn: { requestId: null, pageUrl: null },
    },
    {
      answer: 'an existing document for a request',
      earlier: {
        kind: 'existing_document',
        document: notesDocument,
        requestId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a08',
      },
      filledIn: { pageUrl: null },
    },
  ])(
    'reads $answer from an earlier server that left out the request link',
    async ({ earlier, filledIn }) => {
      const { client } = seenBy(() => Response.json(earlier, { status: 201 }));
      expect(await client.create({ name: 'clip.mp4', size: 3, contentType: 'video/mp4' })).toEqual({
        ok: true,
        status: 201,
        value: { ...earlier, ...filledIn },
      });
    },
  );

  test('reads a /v1 refusal that is not an upload problem as unexpected, keeping its status', async () => {
    const { client } = seenBy(() => refusal(422, 'A_LATER_CODE', {}));
    expect(await client.complete('u1')).toMatchObject({
      ok: false,
      kind: 'unexpected',
      status: 422,
    });
    const missingImport = seenBy(() => refusal(404, 'NOT_FOUND', { resource: 'import' }));
    expect(await missingImport.client.complete('u1')).toMatchObject({
      ok: false,
      kind: 'unexpected',
      status: 404,
    });
  });

  test('reads an unavailable server as api-unavailable, retried only after Retry-After', async () => {
    const unavailable = (headers: Record<string, string>) =>
      seenBy(() =>
        Response.json(
          { code: 'SERVICE_UNAVAILABLE', message: 'Project identity unavailable' },
          { status: 503, headers },
        ),
      ).client.get('u1');
    const bare = await unavailable({});
    expect(bare).toMatchObject({
      ok: false,
      kind: 'problem',
      status: 503,
      problem: { type: 'urn:openknowledge:error:api-unavailable' },
    });
    expect(!bare.ok && isRetryableUploadFailure(bare)).toBe(false);
    const hinted = await unavailable({ 'retry-after': '4' });
    expect(!hinted.ok && isRetryableUploadFailure(hinted)).toBe(true);
  });

  test('reads a typed outdated-client refusal as a terminal classified failure', async () => {
    const { client } = seenBy(() =>
      Response.json(
        {
          code: 'CONFLICT',
          message: 'Update OpenKnowledge to restore Cloud actions.',
          data: { reason: 'client-outdated', minAppVersion: '1.2.0', appVersion: '1.1.0' },
        },
        { status: 409 },
      ),
    );
    const failure = await client.create(PNG_REQUEST);
    expect(failure).toMatchObject({
      ok: false,
      kind: 'unexpected',
      status: 409,
      clientOutdated: { minAppVersion: '1.2.0', appVersion: '1.1.0' },
    });
    expect(!failure.ok && isRetryableUploadFailure(failure)).toBe(false);
  });

  test.each([
    [
      'a conflict missing appVersion',
      {
        code: 'CONFLICT',
        message: 'Conflict',
        data: { reason: 'client-outdated', minAppVersion: '1.2.0' },
      },
    ],
    [
      'a conflict missing minAppVersion',
      {
        code: 'CONFLICT',
        message: 'Conflict',
        data: { reason: 'client-outdated', appVersion: '1.1.0' },
      },
    ],
  ])('does not classify %s as an outdated-client refusal', async (_name, body) => {
    const { client } = seenBy(() => Response.json(body, { status: 409 }));
    const failure = await client.create(PNG_REQUEST);
    expect(failure).toMatchObject({ ok: false, kind: 'unexpected', status: 409 });
    expect(failure).not.toHaveProperty('clientOutdated');
  });

  test('reads a busy /v1 answer as a retryable project-busy problem with its Retry-After', async () => {
    const { client } = seenBy(() =>
      Response.json(
        { code: 'BRAIN_BUSY', message: 'The brain is busy' },
        { status: 429, headers: { 'retry-after': '2' } },
      ),
    );
    const busy = await client.create(PNG_REQUEST);
    expect(busy).toMatchObject({
      ok: false,
      kind: 'problem',
      status: 429,
      problem: { type: 'urn:openknowledge:error:brain-busy', status: 429 },
      retryAfterMs: 2000,
    });
    expect(!busy.ok && isRetryableUploadFailure(busy)).toBe(true);
  });

  test('reads a /v1 refusal after a failed brain open as a brain-open-failed problem that is not retried', async () => {
    const failedOpen = seenBy(() =>
      Response.json(
        {
          code: 'SERVICE_UNAVAILABLE',
          message: 'The brain did not finish opening.',
          data: {
            reason: 'unavailable',
            type: 'urn:openknowledge:error:brain-open-failed',
            committed: false,
          },
        },
        { status: 503 },
      ),
    );
    const refused = await failedOpen.client.complete('u1');
    expect(refused).toMatchObject({
      ok: false,
      kind: 'problem',
      status: 503,
      problem: {
        type: 'urn:openknowledge:error:brain-open-failed',
        title: 'The brain did not finish opening.',
      },
    });
    expect(!refused.ok && isRetryableUploadFailure(refused)).toBe(false);
  });

  test.each([
    { delay: 'the response body', data: { retryAfterSeconds: 2 }, retryAfterMs: 2000 },
    { delay: 'Retry-After alone', data: {}, retryAfterMs: 9000 },
  ])('retries a brain-busy refusal after the delay from $delay', async ({ data, retryAfterMs }) => {
    const opening = seenBy(() =>
      Response.json(
        {
          code: 'SERVICE_UNAVAILABLE',
          message: 'The brain is still opening.',
          data: {
            reason: 'unavailable',
            type: 'urn:openknowledge:error:brain-busy',
            committed: false,
            ...data,
          },
        },
        { status: 503, headers: { 'retry-after': '9' } },
      ),
    );
    const refused = await opening.client.complete('u1');
    expect(refused).toMatchObject({
      ok: false,
      kind: 'problem',
      status: 503,
      problem: {
        type: 'urn:openknowledge:error:brain-busy',
        title: 'The brain is still opening.',
      },
      retryAfterMs,
    });
    expect(!refused.ok && isRetryableUploadFailure(refused)).toBe(true);
  });

  const REQUEST_ID = '3f1d2c4b-5a6e-4f70-8a9b-0c1d2e3f4a5b';

  const everyControlCall = (client: ReturnType<typeof clientOf>) =>
    Promise.all([
      client.create(PNG_REQUEST),
      client.get('u1'),
      client.list({ requestId: REQUEST_ID }),
      client.complete('u1'),
      client.end('u1'),
      client.delete('u1'),
      client.refresh('u1'),
    ]);

  const readingOf = (result: UploadCallResult<unknown>) =>
    result.ok ? 'ok' : result.kind === 'problem' ? `problem ${result.problem.type}` : result.kind;

  const routeAbsent = () => new Response('Not found', { status: 404 });

  test('reads the 404 of a Worker that does not serve the /v1 uploads family as one failure of its own on every control call', async () => {
    const { client } = seenBy(routeAbsent);
    const readings = (await everyControlCall(client)).map(readingOf);
    expect(readings.filter((reading) => reading !== readings[0])).toEqual([]);
    expect(['ok', 'unexpected', 'network']).not.toContain(readings[0]);
  });

  test.each([
    {
      answer: 'an unknown project',
      respond: () =>
        Response.json(
          {
            code: 'NOT_FOUND',
            message: 'Project not found',
            data: { resource: 'brain' },
          },
          { status: 404 },
        ),
    },
    {
      answer: 'a procedure the uploads family does not have',
      respond: () =>
        Response.json({ code: 'NOT_FOUND', message: 'Route not found' }, { status: 404 }),
    },
    {
      answer: 'an unknown upload',
      respond: () => refusal(404, 'UPLOAD_NOT_FOUND', {}),
    },
  ])(
    'tells the deliberate 404 for $answer apart from a Worker without the uploads family',
    async ({ respond }) => {
      const absent = (await everyControlCall(seenBy(routeAbsent).client)).map(readingOf);
      const deliberate = (await everyControlCall(seenBy(respond).client)).map(readingOf);
      expect(deliberate.filter((reading, call) => reading === absent[call])).toEqual([]);
    },
  );

  test('never retries the 404 of a Worker that does not serve the /v1 uploads family', async () => {
    const readings = await everyControlCall(seenBy(routeAbsent).client);
    expect(
      readings.map((reading) => (reading.ok ? 'ok' : isRetryableUploadFailure(reading))),
    ).toEqual([false, false, false, false, false, false, false]);

    const { client, seen } = seenBy(routeAbsent);
    const outcome = await runUpload({
      client,
      source: sourceOf(bytesOf(4)),
      request: request(4),
      sleep: async () => {},
    });
    expect(outcome).toMatchObject({ kind: 'refused', phase: 'create' });
    expect(seen).toHaveLength(1);
  });

  test('never treats a 404 whose body stream breaks as unserved, and preserves its Retry-After header', async () => {
    const broken = new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error('connection reset'));
        },
      }),
      { status: 404, headers: { 'retry-after': '3' } },
    );
    const { client } = seenBy(() => broken);
    expect(await client.putPart(U1, 1, new Uint8Array([1]), { sha256: 'a'.repeat(64) })).toEqual({
      ok: false,
      kind: 'unexpected',
      status: 404,
      body: '',
      retryAfterMs: 3000,
    });
  });

  test('reads the upload and its renewed part requests from refresh', async () => {
    const descriptor = {
      method: 'PUT',
      url: `https://app.example${UPLOADS}/${U1}/parts/1`,
      headers: { authorization: 'Bearer okpt_x', 'openknowledge-sha256': 'a'.repeat(64) },
      expiresAt: '2026-10-13T00:15:00.000Z',
    };
    const refreshed = {
      id: U1,
      brainId: 'p',
      status: 'uploading',
      reason: null,
      path: 'clip.png',
      name: 'clip.png',
      size: 3,
      mode: 'single',
      partSize: 3,
      partCount: 1,
      partsReceived: [],
      maxConcurrentParts: 2,
      expiresAt: '2026-10-13T00:15:00.000Z',
      requestId: null,
      createdBy: { id: 'usr_1', name: 'Ada', image: null, email: 'ada@example.com' },
      createdAt: '2026-10-13T00:00:00.000Z',
      result: null,
      descriptors: [descriptor],
      curl: ['curl -T FILE'],
      powershell: ['Invoke-WebRequest -InFile FILE'],
    };
    const { client } = seenBy(() => Response.json(refreshed));
    expect(await client.refresh(U1)).toEqual({ ok: true, status: 200, value: refreshed });
    const { client: stale } = seenBy(() => Response.json({ id: U1, descriptors: [descriptor] }));
    expect(await stale.refresh(U1)).toMatchObject({ ok: false, kind: 'unexpected' });
  });

  test('reads an upload whose state or reason a newer server added, and refuses a mode it does not know', async () => {
    const later = {
      id: U1,
      brainId: 'p',
      status: 'paused',
      reason: 'quota_reached',
      path: 'clip.png',
      name: 'clip.png',
      size: 3,
      mode: 'single',
      partSize: 3,
      partCount: 1,
      partsReceived: [],
      maxConcurrentParts: 2,
      expiresAt: '2026-10-13T00:15:00.000Z',
      requestId: null,
      createdBy: { id: 'usr_1', name: 'Ada', image: null, email: 'ada@example.com' },
      createdAt: '2026-10-13T00:00:00.000Z',
      result: null,
    };
    const { client } = seenBy(() => Response.json(later));
    expect(await client.get(U1)).toEqual({ ok: true, status: 200, value: later });
    const { client: streamed } = seenBy(() => Response.json({ ...later, mode: 'stream' }));
    expect(await streamed.get(U1)).toMatchObject({ ok: false, kind: 'unexpected' });
  });

  test('reads Retry-After as seconds or an HTTP date', () => {
    expect(parseRetryAfterMs('12', 0)).toBe(12_000);
    expect(parseRetryAfterMs('Thu, 01 Jan 1970 00:00:05 GMT', 2000)).toBe(3000);
    expect(parseRetryAfterMs('soon', 0)).toBeUndefined();
    expect(parseRetryAfterMs(null, 0)).toBeUndefined();
  });
});

describe('a discarded upload named by its cause', () => {
  const discarded = (data: Record<string, unknown>) =>
    clientOf(async () => refusal(404, 'UPLOAD_NOT_FOUND', { uploadEnd: 'discarded', ...data }));

  test.each(['upload_refused', 'a-cause-added-later'])(
    'reads the discardCause %s that names what discarded the upload',
    async (discardCause) => {
      expect(await discarded({ discardCause }).get('u1')).toMatchObject({
        ok: false,
        kind: 'problem',
        status: 404,
        problem: { reason: 'discarded', discardCause },
      });
    },
  );
});

describe('upload part and usage requests', () => {
  test('parses a part refusal with its data and Retry-After', async () => {
    const client = clientOf(async () =>
      refusal(
        404,
        'UPLOAD_NOT_FOUND',
        { uploadEnd: 'expired' },
        { 'retry-after': '7', etag: '"sha256-x"' },
      ),
    );
    expect(await client.putPart('u1', 1, new Uint8Array([1]), { sha256: 'a'.repeat(64) })).toEqual({
      ok: false,
      kind: 'problem',
      status: 404,
      problem: {
        type: 'urn:openknowledge:error:upload-not-found',
        title: 'Refused',
        status: 404,
        reason: 'expired',
      },
      retryAfterMs: 7000,
    });
  });

  test("reads a busy brain's part answer as a retryable brain-busy problem", async () => {
    const client = clientOf(async () =>
      refusal(429, 'BRAIN_BUSY', undefined, { 'retry-after': '1' }),
    );
    const busy = await client.putPart('u1', 1, new Uint8Array([1]), { sha256: 'a'.repeat(64) });
    expect(busy).toMatchObject({
      ok: false,
      kind: 'problem',
      status: 429,
      problem: { type: 'urn:openknowledge:error:brain-busy' },
      retryAfterMs: 1000,
    });
    expect(!busy.ok && isRetryableUploadFailure(busy)).toBe(true);
  });

  test('reads an error code outside the upload family as unexpected', async () => {
    const client = clientOf(async () => refusal(429, 'A_LATER_CODE'));
    expect(await client.get('u1')).toMatchObject({
      ok: false,
      kind: 'unexpected',
      status: 429,
    });
  });

  test('reports a non-problem error body and a thrown fetch distinctly', async () => {
    const plain = clientOf(async () => new Response('Cloud is busy', { status: 429 }));
    expect(await plain.putPart('u1', 1, new Uint8Array([1]), { sha256: 'a'.repeat(64) })).toEqual({
      ok: false,
      kind: 'unexpected',
      status: 429,
      body: 'Cloud is busy',
    });
    const offline = clientOf(async () => {
      throw new TypeError('fetch failed');
    });
    expect(await offline.get('u1')).toMatchObject({ ok: false, kind: 'network' });
  });
});

test.each([
  { code: 'BRAIN_ACTION_SUPERSEDED', status: 403, headers: {}, completed: false },
  { code: 'BRAIN_ACTION_STALE', status: 503, headers: { 'retry-after': '5' }, completed: true },
] as const)(
  'upload authority $code has consistent retry behavior',
  async ({ code, status, headers, completed }) => {
    const server = fakeServer(4, {
      failPart: new Map([[1, [refusal(status, code, undefined, headers)]]]),
    });
    const outcome = await runUpload({
      client: clientOf(server.fetch),
      source: sourceOf(bytesOf(4)),
      request: request(4),
      sleep: async () => {},
    });
    expect(outcome.kind).toBe(completed ? 'completed' : 'refused');
    expect(server.requests.filter((request) => request.startsWith('PUT '))).toHaveLength(
      completed ? 2 : 1,
    );
  },
);
