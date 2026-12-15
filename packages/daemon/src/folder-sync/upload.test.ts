import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FolderSyncAssetPublicationOperation } from '@inkeep/openknowledge-core/public-api';
import { type FolderSyncStagingRefusal, partsDigest } from '@inkeep/openknowledge-core/uploads';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { etagOf, sha256Bytes, wholeFileEtag } from '../asset-model.ts';
import { AssetAdmissionRefused } from '../failure-classes.ts';
import { createAuthenticatedTransport, type FolderSyncRefusalNotice } from '../transport.ts';
import { uploadCreateBodyRefusal } from '../upload-create-contract.test-helper.ts';
import type { FolderSyncFailure } from './api.ts';
import { identityHeaderValue } from './identity.ts';
import { stagingStop, type UploadAttempt, uploadAssetBytes } from './upload.ts';

const BRAIN_ID = '11111111-1111-4111-8111-111111111111';
const SERVER_URL = `https://cloud.test/projects/${BRAIN_ID}`;
const IDENTITY = {
  bindingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  incarnationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
};
const BYTES = new TextEncoder().encode('attachment bytes');
const OWNED_UPLOAD = '0190f5d2-3c4b-7a8d-9e0f-000000000001';
const SENT_UPLOAD = '0190f5d2-3c4b-7a8d-9e0f-000000000002';
const STAGED_UPLOAD = '0190f5d2-3c4b-7a8d-9e0f-000000000003';

const createdAnswer = (uploadId: string, size: number) => ({
  kind: 'upload',
  id: uploadId,
  brainId: BRAIN_ID,
  status: 'uploading',
  reason: null,
  path: 'img/a.png',
  name: 'a.png',
  size,
  mode: 'single',
  partSize: size,
  partCount: 1,
  partsReceived: [],
  expiresAt: '2026-10-22T00:00:00.000Z',
  requestId: null,
  createdBy: { userId: 'usr-1', name: '', image: null, email: '' },
  createdAt: '2026-10-21T00:00:00.000Z',
  result: null,
  maxConcurrentParts: 1,
  pageUrl: null,
});

function operation(): FolderSyncAssetPublicationOperation {
  return {
    kind: 'asset_update',
    operationId: 'op-1',
    dependsOn: [],
    guards: [],
    path: 'img/a.png',
    item: {
      resource: { kind: 'asset', itemId: randomUUID() },
      expected: { kind: 'snapshot', version: 'ofs1.v1' },
    },
    content: {
      digest: `sha256:${createHash('sha256').update(BYTES).digest('hex')}`,
      length: BYTES.byteLength,
      contentType: 'image/png',
    },
  };
}

const STAGING_REFUSALS: readonly FolderSyncStagingRefusal[] = [
  'binding_not_found',
  'batch_not_found',
  'operation_not_found',
  'binding_revoked',
  'stale_incarnation',
  'batch_staging',
  'batch_closed',
  'operation_terminal',
  'not_an_asset_publication',
  'content_mismatch',
  'name_mismatch',
  'not_supported',
];

describe('folder sync upload refusals', () => {
  let directory: string;
  let file: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'ok-folder-sync-upload-'));
    file = join(directory, 'a.png');
    writeFileSync(file, BYTES);
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  async function attempt(status: number, body: unknown): Promise<UploadAttempt> {
    return uploadAssetBytes({
      channel: 'desktop_daemon',
      serverUrl: SERVER_URL,
      fetch: async () => Response.json(body, { status }),
      boundFolder: directory,
      assertAdmitted: () => {},
      relPath: 'a.png',
      operation: operation(),
      association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
      idempotencyKey: 'ok-upload-test',
    });
  }

  test.each(['outside-leaf', 'inside-leaf', 'outside-parent', 'inside-parent'] as const)(
    'refuses %s substituted after review without sending bytes even when they match the reviewed digest',
    async (mode) => {
      const outside = mkdtempSync(join(tmpdir(), 'ok-upload-outside-'));
      try {
        writeFileSync(join(outside, 'a.png'), BYTES);
        mkdirSync(join(directory, 'real'));
        writeFileSync(join(directory, 'real', 'a.png'), BYTES);
        unlinkSync(file);
        const parent = mode.endsWith('parent');
        const target = mode.startsWith('outside') ? outside : join(directory, 'real');
        symlinkSync(
          parent ? target : join(target, 'a.png'),
          parent ? join(directory, 'alias') : file,
        );
        const fetch = vi.fn(async () => {
          throw new Error('unsafe upload request');
        });
        expect(
          await uploadAssetBytes({
            channel: 'desktop_daemon',
            serverUrl: SERVER_URL,
            fetch,
            boundFolder: directory,
            assertAdmitted: () => {},
            relPath: parent ? 'alias/a.png' : 'a.png',
            operation: operation(),
            association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
            idempotencyKey: 'swapped-after-review',
          }),
        ).toEqual({ kind: 'refused', refusal: 'path-refused' });
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  test.runIf(process.platform !== 'win32').each([
    { planned: true, fileMode: 0o644, staged: false },
    { planned: false, fileMode: 0o755, staged: false },
    { planned: true, fileMode: 0o755, staged: true },
    { planned: false, fileMode: 0o644, staged: true },
    { planned: undefined, fileMode: 0o755, staged: true },
  ] as const)(
    'stages a registered attachment only while the open file still has the executable bit it was registered with: registered $planned, file mode $fileMode',
    async ({ planned, fileMode, staged }) => {
      chmodSync(file, fileMode);
      const fetch = vi.fn(async () => Response.json({}, { status: 503 }));
      const result = await uploadAssetBytes({
        channel: 'desktop_daemon',
        serverUrl: SERVER_URL,
        fetch,
        boundFolder: directory,
        assertAdmitted: () => {},
        relPath: 'a.png',
        operation: { ...operation(), ...(planned === undefined ? {} : { executable: planned }) },
        association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
        idempotencyKey: 'mode-after-registration',
      });
      if (staged) {
        expect(result).toEqual({ kind: 'transient' });
        expect(fetch).toHaveBeenCalled();
      } else {
        expect(result).toEqual({ kind: 'changed' });
        expect(fetch).not.toHaveBeenCalled();
      }
    },
  );

  test('exclusion after staging stops the first descriptor read and discards only the owned upload', async () => {
    let admitted = true;
    const methods: string[] = [];
    const refusal = new Error('file excluded');
    await expect(
      uploadAssetBytes({
        channel: 'desktop_daemon',
        serverUrl: SERVER_URL,
        boundFolder: directory,
        relPath: 'a.png',
        operation: operation(),
        assertAdmitted: () => {
          if (!admitted) throw refusal;
        },
        association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
        idempotencyKey: 'live-excluded',
        fetch: async (_url, init) => {
          methods.push(init?.method ?? 'GET');
          if (init?.method === 'DELETE') return new Response(null, { status: 204 });
          admitted = false;
          return Response.json(createdAnswer(OWNED_UPLOAD, BYTES.byteLength));
        },
      }),
    ).rejects.toBe(refusal);
    expect(methods).toEqual(['POST', 'DELETE']);
  });

  test('an admission refusal during authenticated upload-part dispatch reaches the caller unchanged and sends no part', async () => {
    const refusal = new AssetAdmissionRefused();
    let admitted = true;
    let headersRead = 0;
    const methods: string[] = [];
    const transport = createAuthenticatedTransport(
      SERVER_URL,
      async () => {
        if (++headersRead === 2) admitted = false;
        return { Authorization: 'Bearer owner' };
      },
      async (_url, init) => {
        methods.push(init?.method ?? 'GET');
        if (init?.method === 'DELETE') return new Response(null, { status: 204 });
        return Response.json(createdAnswer(OWNED_UPLOAD, BYTES.byteLength));
      },
    );
    await expect(
      uploadAssetBytes({
        channel: 'desktop_daemon',
        serverUrl: SERVER_URL,
        fetch: transport.fetch,
        boundFolder: directory,
        relPath: 'a.png',
        assertAdmitted: () => {
          if (!admitted) throw refusal;
        },
        operation: operation(),
        association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
        idempotencyKey: 'part-admission',
      }),
    ).rejects.toBe(refusal);
    expect(methods).toEqual(['POST', 'DELETE']);
  });

  test('bounds create, part and discard requests, scales part deadlines and treats deadline aborts as transient', async () => {
    const signals: AbortSignal[] = [];
    const deadlines: number[] = [];
    let abortNext = false;
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      deadlines.push(ms);
      const controller = new AbortController();
      if (abortNext)
        queueMicrotask(() => controller.abort(new DOMException('deadline', 'TimeoutError')));
      return controller.signal;
    });
    const bytes = new Uint8Array(128 * 1024);
    writeFileSync(file, bytes);
    const op = {
      ...operation(),
      content: {
        ...operation().content,
        length: bytes.byteLength,
        digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}` as const,
      },
    };
    const run = (abortAt: 'create' | 'part' | null) => {
      let calls = 0;
      abortNext = abortAt === 'create';
      return uploadAssetBytes({
        channel: 'desktop_daemon',
        serverUrl: SERVER_URL,
        boundFolder: directory,
        assertAdmitted: () => {},
        relPath: 'a.png',
        operation: op,
        association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
        idempotencyKey: 'deadline',
        fetch: async (_url, init) => {
          const signal = init?.signal;
          if (signal == null) throw new Error('request has no deadline');
          signals.push(signal);
          calls++;
          if (calls === 1 && abortAt !== 'create') {
            abortNext = abortAt === 'part';
            return Response.json(createdAnswer(SENT_UPLOAD, bytes.byteLength));
          }
          if ((calls === 1 && abortAt === 'create') || (calls === 2 && abortAt === 'part')) {
            abortNext = false;
            return new Promise<Response>((_resolve, reject) => {
              if (signal.aborted) reject(signal.reason);
              else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
          }
          return init?.method === 'PUT'
            ? Response.json({ partNumber: 1, size: bytes.byteLength })
            : new Response(null, { status: 204 });
        },
      });
    };
    try {
      expect(await run(null)).toEqual({
        kind: 'uploaded',
        uploadId: SENT_UPLOAD,
        parts: 1,
        etag: wholeFileEtag(sha256Bytes(bytes)),
      });
      expect(deadlines.splice(0)).toEqual([30_000, 32_000]);
      expect(await run('create')).toEqual({ kind: 'transient' });
      expect(deadlines.splice(0)).toEqual([30_000]);
      expect(await run('part')).toEqual({ kind: 'transient' });
      expect(deadlines).toEqual([30_000, 32_000, 30_000]);
      expect(new Set(signals).size).toBe(signals.length);
    } finally {
      timeout.mockRestore();
    }
  });

  test('stages a file through a folder_sync create the create schema accepts', async () => {
    const association = { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' };
    const creates: unknown[] = [];
    const result = await uploadAssetBytes({
      channel: 'desktop_daemon',
      serverUrl: SERVER_URL,
      boundFolder: directory,
      assertAdmitted: () => {},
      relPath: 'a.png',
      operation: operation(),
      association,
      idempotencyKey: 'staged-shape',
      fetch: async (url, init) => {
        const refused = uploadCreateBodyRefusal(url, init);
        if (refused !== null) return refused;
        if (init?.method === 'POST') {
          creates.push(JSON.parse(String(init.body)));
          return Response.json(createdAnswer(STAGED_UPLOAD, BYTES.byteLength), { status: 201 });
        }
        return init?.method === 'PUT'
          ? Response.json({ partNumber: 1, size: BYTES.byteLength })
          : new Response(null, { status: 204 });
      },
    });

    expect(result).toEqual({
      kind: 'uploaded',
      uploadId: STAGED_UPLOAD,
      parts: 1,
      etag: wholeFileEtag(sha256Bytes(BYTES)),
    });
    expect(creates).toEqual([
      {
        target: { kind: 'folder_sync', name: 'a.png', operation: association },
        size: BYTES.byteLength,
        contentType: 'image/png',
        sha256: createHash('sha256').update(BYTES).digest('hex'),
        channel: 'desktop_daemon',
        idempotencyKey: 'staged-shape',
      },
    ]);
  });

  test('a parts-mode upload reports the etag the cloud publishes for its parts, not the whole-file one', async () => {
    const partSize = 8;
    const parts = [BYTES.subarray(0, partSize), BYTES.subarray(partSize)];
    const result = await uploadAssetBytes({
      channel: 'desktop_daemon',
      serverUrl: SERVER_URL,
      boundFolder: directory,
      assertAdmitted: () => {},
      relPath: 'a.png',
      operation: operation(),
      association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
      idempotencyKey: 'parts',
      fetch: async (_url, init) =>
        init?.method === 'PUT'
          ? Response.json({ partNumber: 1, size: partSize })
          : Response.json({
              ...createdAnswer(SENT_UPLOAD, BYTES.byteLength),
              mode: 'parts',
              partSize,
              partCount: parts.length,
            }),
    });

    const partShas = parts.map((part) => createHash('sha256').update(part).digest('hex'));
    expect(result).toEqual({
      kind: 'uploaded',
      uploadId: SENT_UPLOAD,
      parts: parts.length,
      etag: etagOf(await partsDigest(partShas, partSize)),
    });
    expect(etagOf(await partsDigest(partShas, partSize))).not.toBe(
      wholeFileEtag(sha256Bytes(BYTES)),
    );
  });

  test('records the staged upload before any part and discards it with a fresh deadline after cancellation', async () => {
    const controller = new AbortController();
    const created: { uploadId: string; parts: number }[] = [];
    const methods: string[] = [];
    let discardSignal: AbortSignal | null | undefined;
    const result = await uploadAssetBytes({
      channel: 'desktop_daemon',
      serverUrl: SERVER_URL,
      boundFolder: directory,
      assertAdmitted: () => {},
      relPath: 'a.png',
      operation: operation(),
      association: { ...IDENTITY, batchId: randomUUID(), operationId: 'op-1' },
      idempotencyKey: 'early-custody',
      signal: controller.signal,
      onCreated: (uploadId, parts) => {
        created.push({ uploadId, parts });
      },
      fetch: async (_url, init) => {
        const method = init?.method ?? 'GET';
        methods.push(method);
        if (method === 'PUT') {
          expect(created).toEqual([{ uploadId: STAGED_UPLOAD, parts: 1 }]);
          expect(init?.signal?.aborted).toBe(false);
          controller.abort(new DOMException('signed out', 'AbortError'));
          throw controller.signal.reason;
        }
        if (method === 'DELETE') {
          expect(controller.signal.aborted).toBe(true);
          discardSignal = init?.signal;
          if (discardSignal?.aborted) throw discardSignal.reason;
          return new Response(null, { status: 204 });
        }
        return Response.json(createdAnswer(STAGED_UPLOAD, BYTES.byteLength));
      },
    });
    expect(result).toEqual({ kind: 'transient' });
    expect(discardSignal).toBeDefined();
    expect(discardSignal?.aborted).toBe(false);
    expect(methods).toEqual(['POST', 'PUT', 'DELETE']);
    expect(created).toEqual([{ uploadId: STAGED_UPLOAD, parts: 1 }]);
  });

  test('a staging refusal on upload create is read exactly, and an invalid request without one stays transient', async () => {
    for (const refusal of STAGING_REFUSALS)
      expect(
        await attempt(400, {
          defined: true,
          code: 'BAD_REQUEST',
          message: 'refused',
          data: { field: 'target', folderSyncStagingRefusal: refusal },
        }),
      ).toEqual({ kind: 'staging-refused', refusal });
    expect(
      await attempt(400, {
        defined: true,
        code: 'BAD_REQUEST',
        message: 'refused',
        data: { field: 'size' },
      }),
    ).toEqual({ kind: 'transient' });
  });

  test('a reused upload key is a terminal conflict rather than a transient failure', async () => {
    expect(
      await attempt(409, {
        defined: true,
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: 'key reused',
      }),
    ).toEqual({ kind: 'refused', refusal: 'key-reused' });
  });

  test('an identity refusal or an outdated client on upload create is told apart from other conflicts', async () => {
    expect(
      await attempt(409, {
        defined: true,
        code: 'FOLDER_SYNC_BINDING_NOT_CURRENT',
        message: 'rebind',
        data: { folderSyncRefusal: 'binding_revoked', committed: false },
      }),
    ).toEqual({ kind: 'identity-refused', cause: 'binding-revoked' });
    expect(
      await attempt(409, {
        defined: true,
        code: 'CONFLICT',
        message: 'outdated',
        data: { reason: 'client-outdated', minAppVersion: '9.0.0', appVersion: '1.0.0' },
      }),
    ).toEqual({ kind: 'client-outdated' });
    expect(
      await attempt(409, { defined: true, code: 'CONFLICT', message: 'x', data: { reason: 'x' } }),
    ).toEqual({ kind: 'transient' });
  });

  test('each staging refusal reacts exactly once: an unsupported brain holds an update, a binding the cloud no longer accepts registers again, and the rest only stop the batch', () => {
    for (const refusal of STAGING_REFUSALS) {
      const refused: FolderSyncFailure[] = [];
      const notices: FolderSyncRefusalNotice[] = [];
      const stop = stagingStop({ kind: 'staging-refused', refusal }, operation(), IDENTITY, {
        cloudRefused: (failure) => refused.push(failure),
        folderSyncRefused: (notice) => notices.push(notice),
      });
      if (refusal === 'not_supported') {
        expect(refused).toEqual([{ kind: 'not-supported', operations: ['asset_update'] }]);
        expect(notices).toEqual([]);
        expect(stop.stop).toEqual({ kind: 'not-supported', operations: ['asset_update'] });
        continue;
      }
      expect(refused).toEqual([]);
      expect(stop.stop.kind).toBe('failed');
      expect(stop.message).toContain(refusal);
      const rebind = {
        binding_not_found: 'binding-not-found',
        binding_revoked: 'binding-revoked',
        stale_incarnation: 'stale-incarnation',
      }[refusal as string];
      expect(notices).toEqual(
        rebind === undefined
          ? []
          : [
              {
                kind: 'binding-not-current',
                cause: rebind,
                binding: identityHeaderValue(IDENTITY),
              },
            ],
      );
    }
  });

  test('an outdated client holds an update and an identity refusal leaves the reaction to the transport', () => {
    const refused: FolderSyncFailure[] = [];
    const notices: FolderSyncRefusalNotice[] = [];
    const reactions = {
      cloudRefused: (failure: FolderSyncFailure) => refused.push(failure),
      folderSyncRefused: (notice: FolderSyncRefusalNotice) => notices.push(notice),
    };
    expect(stagingStop({ kind: 'client-outdated' }, operation(), IDENTITY, reactions).stop).toEqual(
      {
        kind: 'client-outdated',
      },
    );
    expect(refused).toEqual([{ kind: 'client-outdated' }]);
    expect(
      stagingStop(
        { kind: 'identity-refused', cause: 'binding-revoked' },
        operation(),
        IDENTITY,
        reactions,
      ).stop.kind,
    ).toBe('failed');
    expect(refused).toHaveLength(1);
    expect(notices).toEqual([]);
  });
});
