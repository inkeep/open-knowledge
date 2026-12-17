import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  FolderSyncAssetPublicationOperation,
  FolderSyncBatch,
  FolderSyncReceipt,
} from '@inkeep/openknowledge-core/public-api';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { afterEach, expect, test, vi } from 'vitest';
import { CustodyStore } from '../custody-store.ts';
import { createDaemonLogger } from '../logger.ts';
import { createAuthenticatedTransport } from '../transport.ts';
import { createFolderSyncApi, type FolderSyncApi } from './api.ts';
import { FolderSyncExecutor } from './executor.ts';

const identity = {
  bindingId: '11111111-1111-4111-8111-111111111111',
  incarnationId: '22222222-2222-4222-8222-222222222222',
};
const batchId = '33333333-3333-4333-8333-333333333333';
const digest = `sha256:${'a'.repeat(64)}`;
const operation: FolderSyncAssetPublicationOperation = {
  kind: 'asset_create',
  operationId: 'upload-1',
  dependsOn: [],
  guards: [],
  path: 'one.png',
  effects: { createsFolders: [] },
  destination: {
    resource: { kind: 'path', path: 'one.png', parent: { kind: 'root' } },
    predicate: 'absent',
    expected: { kind: 'snapshot', version: 'ofs1.absent' },
  },
  content: { digest, length: 1, contentType: 'image/png' },
};
const logger = createDaemonLogger('upload-cleanup-test', { level: 'silent' });
const roots: string[] = [];
const stores: CustodyStore[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ok-upload-cleanup-'));
  roots.push(root);
  const path = join(root, 'custody.db');
  const reopen = () => {
    const custody = CustodyStore.open(path);
    stores.push(custody);
    return custody;
  };
  const custody = reopen();
  const journal = custody.folderSyncJournalFor('workspace');
  const batch = journal.createBatch({
    origin: 'automatic',
    reviewId: 'automatic',
    reviewRevision: 0,
    safetyGeneration: 1,
    policyVersion: 1,
    identity,
    manifestHash: digest,
    operations: [{ operation, operationHash: digest, sourcePath: 'one.png' }],
  });
  journal.markRegistered(batch.batchKey, batchId, 1);
  journal.attachUpload(batch.batchKey, 0, 'staged-upload', 1);
  const compacted: FolderSyncBatch = {
    ...identity,
    id: batchId,
    sequence: 1,
    manifestHash: digest,
    summaryDigest: digest,
    kind: 'compacted',
    status: 'terminal_details_compacted',
  };
  const discard = vi.fn(async (_id: string) => true);
  const ack = vi.fn(async () => compacted);
  const api: FolderSyncApi = {
    ...createFolderSyncApi('https://cloud.test/projects/project'),
    discardUpload: discard,
    acknowledgeBatch: ack,
  };
  return { custody, journal, batch, api, discard, ack, reopen, compacted };
}

test('a failed staged-upload discard stays durable until recovery retries after restart', async () => {
  const f = fixture();
  f.journal.recordOutcome(f.batch.batchKey, 0, { state: 'refused', reason: 'batch_sealed' });
  f.journal.markTerminal(f.batch.batchKey, digest);
  f.discard.mockResolvedValueOnce(false);
  const executor = new FolderSyncExecutor({ api: f.api, journal: f.journal, logger });
  expect(await executor.recover(f.batch.batchKey)).toBe('unresolved');
  expect(f.ack).not.toHaveBeenCalled();
  expect(f.journal.status()).toMatchObject({ pendingOutcomeCount: 0 });
  expect(f.journal.readBatch(f.batch.batchKey)?.state).toBe('terminal');
  f.custody.close();
  stores.splice(stores.indexOf(f.custody), 1);
  const journal = f.reopen().folderSyncJournalFor('workspace');
  expect(journal.readBatch(f.batch.batchKey)?.operations[0]?.uploadId).toBe('staged-upload');
  expect(
    await new FolderSyncExecutor({ api: f.api, journal, logger }).recover(f.batch.batchKey),
  ).toBe('resolved');
  expect(f.discard).toHaveBeenCalledTimes(2);
  expect(f.ack).toHaveBeenCalledOnce();
  expect(journal.readBatch(f.batch.batchKey)?.state).toBe('acknowledged');
});

test('cleanup never discards applied content or acknowledges a sent operation with an unknown outcome', async () => {
  const f = fixture();
  f.journal.markSent(f.batch.batchKey, 0);
  f.journal.markTerminal(f.batch.batchKey, digest);
  const executor = new FolderSyncExecutor({ api: f.api, journal: f.journal, logger });
  expect(await executor.acknowledge(f.batch.batchKey)).toBe(false);
  expect(f.discard).not.toHaveBeenCalled();
  expect(f.ack).not.toHaveBeenCalled();
  const receipt: FolderSyncReceipt = {
    item: { kind: 'asset', itemId: '44444444-4444-4444-8444-444444444444' },
    result: { state: 'present', path: 'one.png', version: 'ofs1.present' },
    produced: [],
    commitId: 'commit',
  };
  f.journal.recordOutcome(f.batch.batchKey, 0, { state: 'applied', receipt });
  f.journal.markLocalPhase(f.batch.batchKey, 0, 'not-required');
  expect(await executor.acknowledge(f.batch.batchKey)).toBe(true);
  expect(f.discard).not.toHaveBeenCalled();
  expect(f.ack).toHaveBeenCalledOnce();
  const refused = fixture();
  refused.journal.recordOutcome(refused.batch.batchKey, 0, {
    state: 'refused',
    reason: 'batch_sealed',
  });
  refused.journal.markTerminal(refused.batch.batchKey, digest);
  expect(
    await new FolderSyncExecutor({
      api: refused.api,
      journal: refused.journal,
      logger,
    }).acknowledge(refused.batch.batchKey),
  ).toBe(true);
  expect(refused.discard).toHaveBeenCalledWith('staged-upload');
});

test('a sealed batch with an unfamiliar outcome keeps the staged upload for recovery', async () => {
  const f = fixture();
  f.journal.markSent(f.batch.batchKey, 0);
  const api: FolderSyncApi = {
    ...f.api,
    sealBatch: async () => ({
      ...f.compacted,
      kind: 'detailed',
      status: 'sealed',
      reviewId: 'automatic',
      operations: [{ kind: 'unknown', raw: { kind: 'deferred' } }],
    }),
  };
  const executor = new FolderSyncExecutor({ api, journal: f.journal, logger });
  expect(await executor.recover(f.batch.batchKey)).toBe('unresolved');
  expect(f.journal.readBatch(f.batch.batchKey)).toMatchObject({
    state: 'open',
    operations: [{ remote: 'sent', uploadId: 'staged-upload' }],
  });
  expect(f.discard).not.toHaveBeenCalled();
  expect(f.ack).not.toHaveBeenCalled();
});

test('an externally compacted batch cannot erase an unknown local outcome or its staged-upload pointer', async () => {
  const f = fixture();
  f.journal.markSent(f.batch.batchKey, 0);
  const executor = new FolderSyncExecutor({ api: f.api, journal: f.journal, logger });
  expect(await executor.adoptServerBatch(f.batch.batchKey, f.compacted)).toBe(false);
  expect(f.journal.readBatch(f.batch.batchKey)).toMatchObject({
    state: 'open',
    operations: [{ remote: 'sent', uploadId: 'staged-upload' }],
  });
  expect(f.discard).not.toHaveBeenCalled();
  f.journal.recordOutcome(f.batch.batchKey, 0, { state: 'refused', reason: 'batch_sealed' });
  expect(await executor.adoptServerBatch(f.batch.batchKey, f.compacted)).toBe(true);
  expect(f.discard).toHaveBeenCalledWith('staged-upload');
  expect(f.journal.readBatch(f.batch.batchKey)?.state).toBe('acknowledged');
});

test('staged cleanup uses the owned upload endpoint with a deadline and retains forbidden or unavailable work', async () => {
  const server = 'https://cloud.test/projects/11111111-1111-4111-8111-111111111111';
  const uploadId = resourceIdFromUuid('upload', '22222222-2222-4222-8222-222222222222');
  let status = 200;
  const seen: {
    url: string;
    method: string | undefined;
    body: unknown;
    signal: AbortSignal | null | undefined;
    authorization: string | null;
  }[] = [];
  const transport = createAuthenticatedTransport(
    server,
    async () => ({ Authorization: 'Bearer owner' }),
    async (url, init) => {
      seen.push({
        url,
        method: init?.method,
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
        signal: init?.signal,
        authorization: new Headers(init?.headers).get('authorization'),
      });
      return status === 200
        ? Response.json({
            id: uploadId,
            brainId: '11111111-1111-4111-8111-111111111111',
            status: 'uploading',
            reason: null,
            path: 'staged.png',
            name: 'staged.png',
            size: 4,
            mode: 'single',
            partSize: 4,
            partCount: 1,
            partsReceived: [],
            expiresAt: '2026-10-02T00:00:00.000Z',
            requestId: null,
            createdBy: { id: 'owner', name: '', image: null, email: '' },
            createdAt: '2026-10-01T00:00:00.000Z',
            result: null,
          })
        : Response.json(
            {
              code:
                status === 404
                  ? 'UPLOAD_NOT_FOUND'
                  : status === 403
                    ? 'FORBIDDEN'
                    : 'STORAGE_ERROR',
              message: 'refused',
            },
            { status },
          );
    },
  );
  const deadlines: number[] = [];
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    deadlines.push(ms);
    return new AbortController().signal;
  });
  const api = createFolderSyncApi(server, transport);
  expect(await api.discardUpload(uploadId)).toBe(true);
  status = 403;
  expect(await api.discardUpload(uploadId)).toBe(false);
  status = 503;
  expect(await api.discardUpload(uploadId)).toBe(false);
  status = 404;
  expect(await api.discardUpload(uploadId)).toBe(true);
  expect(seen).toHaveLength(4);
  expect(deadlines).toEqual([30_000, 30_000, 30_000, 30_000]);
  expect(new Set(seen.map((request) => request.signal)).size).toBe(4);
  timeout.mockRestore();
  for (const request of seen) {
    expect(request.url).toBe(
      `${server}/v1/brains/11111111-1111-4111-8111-111111111111/uploads/${uploadId}`,
    );
    expect(request.method).toBe('DELETE');
    expect(request.body).toBeNull();
    expect(request.signal?.aborted).toBe(false);
    expect(request.authorization).toBe('Bearer owner');
  }
});
