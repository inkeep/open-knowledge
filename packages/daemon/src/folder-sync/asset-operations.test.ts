import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FolderSyncOperation } from '@inkeep/openknowledge-core/public-api';
import { partsDigest } from '@inkeep/openknowledge-core/uploads';
import { expect, test, vi } from 'vitest';
import type { UploadCreateInput, UploadCreateOutcome } from '../asset-http.ts';
import { type AssetId, etagOf, sha256Bytes } from '../asset-model.ts';
import { AssetAdmissionRefused } from '../failure-classes.ts';
import { createDaemonLogger } from '../logger.ts';
import { createFolderSyncApi, failureOf } from './api.ts';
import { FolderSyncAssets } from './asset-operations.ts';
import type { FolderSyncSession } from './session.ts';

function publishAlone(
  assets: FolderSyncAssets,
  input: UploadCreateInput,
): Promise<UploadCreateOutcome> {
  const outcome = Promise.withResolvers<UploadCreateOutcome>();
  void assets
    .publishGroup([
      {
        input,
        options: {},
        readmit: async () => 'admitted',
        resolve: outcome.resolve,
        reject: outcome.reject,
      },
    ])
    .catch(outcome.reject);
  return outcome.promise;
}

test.each(['open', 'symlink', 'excluded', 'policy-unavailable'] as const)(
  'multipart deduplication rejects a post-admission symlink mode=%s while ordinary files deduplicate',
  async (mode) => {
    const swap = mode === 'symlink';
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const refusal =
      mode === 'excluded'
        ? new AssetAdmissionRefused()
        : Object.assign(new Error('policy read failed'), { code: 'EIO' });
    const folder = mkdtempSync(join(tmpdir(), 'ok-asset-dedup-'));
    const outside = mkdtempSync(join(tmpdir(), 'ok-asset-dedup-outside-'));
    try {
      const bytes = Buffer.from('matching reviewed attachment');
      const hash = createHash('sha256').update(bytes).digest('hex');
      const path = join(folder, 'a.png');
      writeFileSync(path, bytes);
      writeFileSync(join(outside, 'a.png'), bytes);
      const named = await partsDigest([hash], bytes.length);
      const runAutomatic = vi.fn(async () => {
        throw new Error('unexpected new publication');
      });
      const identity = { bindingId: 'binding', incarnationId: 'incarnation' };
      const session = {
        gate: { rootPath: folder },
        exclusive: async (body: (value: typeof identity) => unknown) => body(identity),
        api: {
          snapshot: async () => {
            if (swap) {
              unlinkSync(path);
              symlinkSync(join(outside, 'a.png'), path);
            }
            return {
              entries: [
                {
                  index: 0,
                  subject: { kind: 'path', path: 'a.png' },
                  kind: 'asset',
                  item: { kind: 'asset', itemId: '11111111-1111-4111-8111-111111111111' },
                  version: 'v1',
                  path: 'a.png',
                  parent: { kind: 'root' },
                  pathVersion: 'p1',
                  content: { digest: named, length: bytes.length, contentType: 'image/png' },
                },
              ],
            };
          },
        },
        runAutomatic,
      } as unknown as FolderSyncSession;
      const assets = new FolderSyncAssets({
        channel: 'desktop_daemon',
        session,
        assertAdmitted: () => {
          if (mode === 'excluded' || mode === 'policy-unavailable') throw refusal;
        },
        serverUrl: 'https://cloud.test',
        fetch: vi.fn(),
        logger,
      });
      const result = publishAlone(assets, {
        name: 'a.png',
        size: bytes.length,
        contentType: 'image/png',
        naming: 'exact',
        sha256: sha256Bytes(bytes),
        idempotencyKey: 'test',
        target: { kind: 'mint', folder: '' },
        localPath: path,
      });
      if (mode === 'excluded' || mode === 'policy-unavailable')
        await expect(result).rejects.toBe(refusal);
      else expect((await result).kind).toBe(swap ? 'name-refused' : 'deduped');
      expect(runAutomatic).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      rmSync(folder, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  },
);

test('automatic attachment plans persist a folder-relative source path', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ok-asset-source-'));
  const stopped = new Error('plan captured before upload');
  let sourcePaths: readonly (string | null)[] = [];
  const runAutomatic = vi.fn(
    async (_identity: unknown, operations: readonly { sourcePath: string | null }[]) => {
      sourcePaths = operations.map((operation) => operation.sourcePath);
      throw stopped;
    },
  );
  try {
    const session = {
      gate: { rootPath: root },
      exclusive: async (body: (identity: unknown) => unknown) => body({}),
      api: {
        snapshot: async () => ({
          entries: [
            {
              index: 0,
              subject: { kind: 'path', path: 'a.png' },
              kind: 'absent',
              path: 'a.png',
              pathVersion: 'ofs1.absent',
              parent: { kind: 'root' },
            },
          ],
        }),
      },
      runAutomatic,
    } as unknown as FolderSyncSession;
    const assets = new FolderSyncAssets({
      channel: 'desktop_daemon',
      session,
      assertAdmitted: () => {},
      serverUrl: 'https://cloud.test',
      fetch: vi.fn(),
      logger: createDaemonLogger('source-test', { level: 'silent' }),
    });
    const bytes = Buffer.from('attachment');
    await expect(
      publishAlone(assets, {
        name: 'a.png',
        size: bytes.length,
        contentType: 'image/png',
        sha256: sha256Bytes(bytes),
        idempotencyKey: 'source',
        target: { kind: 'mint', folder: '' },
        localPath: join(root, 'a.png'),
      }),
    ).resolves.toEqual({ kind: 'transient' });
    expect(sourcePaths).toEqual(['a.png']);
    expect(runAutomatic).toHaveBeenCalledOnce();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  { name: 'CON.png', published: false },
  { name: 'c\\d.png', published: false },
  { name: 'photo.png ', published: false },
  { name: 'photo.png', published: true },
])(
  'a new attachment named $name registers a batch and uploads its bytes only when every platform can hold the name',
  async ({ name, published }) => {
    const root = mkdtempSync(join(tmpdir(), 'ok-asset-portable-'));
    const stopped = new Error('publication reached the batch');
    const runAutomatic = vi.fn(async () => {
      throw stopped;
    });
    try {
      const session = {
        gate: { rootPath: root },
        exclusive: async (body: (identity: unknown) => unknown) => body({}),
        api: {
          snapshot: async () => ({
            entries: [
              {
                index: 0,
                subject: { kind: 'path', path: name },
                kind: 'absent',
                path: name,
                pathVersion: 'ofs1.absent',
                parent: { kind: 'root' },
              },
            ],
          }),
        },
        runAutomatic,
      } as unknown as FolderSyncSession;
      const assets = new FolderSyncAssets({
        channel: 'desktop_daemon',
        session,
        assertAdmitted: () => {},
        serverUrl: 'https://cloud.test',
        fetch: vi.fn(),
        logger: createDaemonLogger('portable-test', { level: 'silent' }),
      });
      const bytes = Buffer.from('attachment');
      const outcome = await publishAlone(assets, {
        name,
        size: bytes.length,
        contentType: 'image/png',
        naming: 'exact',
        sha256: sha256Bytes(bytes),
        idempotencyKey: 'portable',
        target: { kind: 'mint', folder: '' },
        localPath: join(root, name),
      });
      expect(outcome).toEqual(published ? { kind: 'transient' } : { kind: 'name-refused' });
      expect(runAutomatic).toHaveBeenCalledTimes(published ? 1 : 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.each([
  { target: 'mint', executable: true },
  { target: 'mint', executable: false },
  { target: 'mint', executable: undefined },
  { target: 'replace', executable: true },
  { target: 'replace', executable: false },
  { target: 'replace', executable: undefined },
] as const)(
  'an automatic attachment publication registers its operation with the executable bit it was planned with: $target executable=$executable',
  async ({ target, executable }) => {
    const root = mkdtempSync(join(tmpdir(), 'ok-asset-bit-'));
    const stopped = new Error('plan captured before upload');
    let registered: readonly FolderSyncOperation[] = [];
    const runAutomatic = vi.fn(
      async (_identity: unknown, operations: readonly { operation: FolderSyncOperation }[]) => {
        registered = operations.map(({ operation }) => operation);
        throw stopped;
      },
    );
    const itemId = '11111111-1111-4111-8111-111111111111';
    const bytes = Buffer.from('attachment');
    const stored = Buffer.from('stored attachment');
    const storedDigest = {
      kind: 'sha256',
      value: createHash('sha256').update(stored).digest('hex'),
    } as const;
    try {
      const session = {
        gate: { rootPath: root },
        exclusive: async (body: (identity: unknown) => unknown) => body({}),
        api: {
          snapshot: async () => ({
            entries: [
              target === 'mint'
                ? {
                    index: 0,
                    subject: { kind: 'path', path: 'tool.bin' },
                    kind: 'absent',
                    path: 'tool.bin',
                    pathVersion: 'ofs1.absent',
                    parent: { kind: 'root' },
                  }
                : {
                    index: 0,
                    subject: { kind: 'item', item: { kind: 'asset', itemId } },
                    kind: 'asset',
                    item: { kind: 'asset', itemId },
                    version: 'ofs1.v1',
                    path: 'tool.bin',
                    parent: { kind: 'root' },
                    pathVersion: 'ofs1.p1',
                    content: {
                      digest: storedDigest,
                      length: stored.length,
                      contentType: 'application/octet-stream',
                    },
                  },
            ],
          }),
        },
        runAutomatic,
      } as unknown as FolderSyncSession;
      const assets = new FolderSyncAssets({
        channel: 'desktop_daemon',
        session,
        assertAdmitted: () => {},
        serverUrl: 'https://cloud.test',
        fetch: vi.fn(),
        logger: createDaemonLogger('executable-bit-test', { level: 'silent' }),
      });
      await expect(
        publishAlone(assets, {
          name: 'tool.bin',
          size: bytes.length,
          contentType: 'application/octet-stream',
          ...(executable === undefined ? {} : { executable }),
          sha256: sha256Bytes(bytes),
          idempotencyKey: 'executable',
          target:
            target === 'mint'
              ? { kind: 'mint', folder: '' }
              : {
                  kind: 'replace',
                  assetId: itemId as AssetId,
                  ifMatch: etagOf(storedDigest),
                },
          localPath: join(root, 'tool.bin'),
        }),
      ).resolves.toEqual({ kind: 'transient' });
      expect(registered).toHaveLength(1);
      const [operation] = registered;
      expect(operation?.kind).toBe(target === 'mint' ? 'asset_create' : 'asset_update');
      if (executable === undefined) expect(operation).not.toHaveProperty('executable');
      else expect(operation).toHaveProperty('executable', executable);
      expect(operation && 'content' in operation ? operation.content : undefined).toEqual({
        digest: `sha256:${sha256Bytes(bytes)}`,
        length: bytes.length,
        contentType: 'application/octet-stream',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test.each([
  Object.assign(new Error('journal busy'), { code: 'SQLITE_BUSY' }),
  Object.assign(new Error('journal I/O failed'), { code: 'EIO' }),
  new Error('unexpected publication failure'),
])(
  'an ordinary attachment failure explicitly retries instead of disappearing: $message',
  async (failure) => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const session = {
      exclusive: async () => {
        throw failure;
      },
    } as unknown as FolderSyncSession;
    const assets = new FolderSyncAssets({
      channel: 'desktop_daemon',
      session,
      assertAdmitted: () => {},
      serverUrl: 'https://cloud.test',
      fetch: vi.fn(),
      logger,
    });
    await expect(
      assets.delete('a.png' as import('../asset-model.ts').RelPath, undefined),
    ).resolves.toEqual({ kind: 'transient' });
    expect(logger.warn).toHaveBeenCalledWith({ err: failure }, expect.stringContaining('retried'));
  },
);

test.each([
  ['forbidden', 403],
  ['malformed', 200],
] as const)(
  'an actual %s cloud call keeps an explicit attachment retry disposition',
  async (kind, status) => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const api = createFolderSyncApi(
      'https://cloud.test/projects/11111111-1111-4111-8111-111111111111',
      {
        fetch: async () =>
          Response.json(status === 403 ? { code: 'FORBIDDEN', message: 'refused', data: {} } : {}, {
            status,
          }),
      },
    );
    const session = {
      api,
      exclusive: async (body: (identity: unknown) => unknown) =>
        body({
          bindingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          incarnationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        }),
    } as unknown as FolderSyncSession;
    const assets = new FolderSyncAssets({
      channel: 'desktop_daemon',
      session,
      assertAdmitted: () => {},
      serverUrl: 'https://cloud.test',
      fetch: vi.fn(),
      logger,
    });
    await expect(
      assets.delete('a.png' as import('../asset-model.ts').RelPath, undefined),
    ).resolves.toEqual({ kind: 'transient' });
    expect(failureOf(logger.warn.mock.calls[0]?.[0].err)).toMatchObject({ kind });
    expect(logger.warn.mock.calls[0]?.[1]).toContain('retried');
  },
);
