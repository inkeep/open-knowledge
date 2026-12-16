import {
  createPublicApiClient,
  earlierSpelledFolderSyncOperation,
  FOLDER_SYNC_LIMITS,
} from '@inkeep/openknowledge-core/public-api';
import { ORPCError } from '@orpc/server';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { canonicalJson } from '../folder-sync/digest.ts';
import type { FolderSyncOperations } from '../folder-sync/operations.ts';
import type { FolderSyncService } from '../folder-sync/service.ts';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { BrainStorageFullError } from '../storage/brain-capacity.ts';
import type { FolderSyncStore } from '../storage/folder-sync-store.ts';
import { createBrainFolderSyncPublicApi } from './folder-sync.ts';

const logged: { level: string; data: unknown }[] = [];

beforeEach(() => {
  logged.length = 0;
  const previous = setRuntimeLoggerFactory((name) => {
    const record = (level: string) => (data: unknown) => {
      if (name === 'public-api') logged.push({ level, data });
    };
    return {
      error: record('error'),
      warn: record('warn'),
      info: record('info'),
      debug: record('debug'),
    };
  });
  onTestFinished(() => setRuntimeLoggerFactory(previous));
});

const BOUND = {
  brainId: 'local',
  bindingId: '11111111-1111-4111-8111-111111111111',
  incarnationId: '22222222-2222-4222-8222-222222222222',
};
const BATCH = { ...BOUND, batchId: '33333333-3333-4333-8333-333333333333' };

function folderSyncClient(options: {
  readonly store: FolderSyncStore;
  readonly executable: Parameters<
    typeof createBrainFolderSyncPublicApi
  >[0]['execution']['executable'];
  readonly execute: FolderSyncOperations['execute'];
}) {
  const handler = createBrainFolderSyncPublicApi({
    projectId: 'local',
    authorize: async () => ({
      outcome: 'resolved',
      context: { workspaceId: 'local', actor: { kind: 'principal', id: 'local' } },
    }),
    store: options.store,
    execution: { executable: options.executable },
    service: { operations: { execute: options.execute } } as FolderSyncService,
  });
  let response: Response | undefined;
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://project.example',
    validation: 'full',
    fetch: async (url, init) => {
      response = await handler(new Request(url, init));
      return response;
    },
  });
  return { batches: api.brains.folderSync.batches, response: () => response };
}

function fixture(execute: FolderSyncOperations['execute']) {
  const { batches, response } = folderSyncClient({
    store: {} as FolderSyncStore,
    executable: new Set(['document_update']),
    execute,
  });
  return {
    execute: () =>
      batches.execute({
        ...BATCH,
        operationId: 'operation',
        operationHash: `sha256:${'a'.repeat(64)}`,
      }),
    response,
  };
}

test.each([
  ['busy', 'info'],
  ['dirty', 'info'],
  ['references', 'info'],
  ['resident_changed', 'info'],
  ['storage', 'warn'],
  ['recovery_required', 'warn'],
] as const)('logs retry-guided %s refusals at %s', async (cause, level) => {
  const execute = vi.fn<FolderSyncOperations['execute']>(async () => ({
    kind: 'unavailable',
    cause,
  }));
  const api = fixture(execute);
  const refusal = await api.execute().then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(refusal).toMatchObject({ defined: true, code: 'FOLDER_SYNC_UNAVAILABLE' });
  expect((refusal as ORPCError<string, unknown>).data).toEqual({ cause });
  expect(api.response()?.status).toBe(503);
  expect(execute).toHaveBeenCalledOnce();
  expect(api.response()?.headers.get('retry-after')).toBe('1');
  expect(logged).toEqual([
    { level, data: expect.objectContaining({ status: 503, folderSyncCause: cause }) },
  ]);
});

test.each(['ProjectDbBusyError', 'FenceTokenChangedError'])(
  'logs transient storage %s at warn',
  async (name) => {
    const api = fixture(async () => {
      throw Object.assign(new Error('storage'), { name });
    });
    await expect(api.execute()).rejects.toMatchObject({
      defined: true,
      code: 'FOLDER_SYNC_UNAVAILABLE',
      data: { cause: 'storage' },
    });
    expect(api.response()?.status).toBe(503);
    expect(api.response()?.headers.get('retry-after')).toBe('2');
    expect(logged).toEqual([
      {
        level: 'warn',
        data: expect.objectContaining({
          status: 503,
          folderSyncCause: 'storage',
          cause: expect.objectContaining({ name }),
        }),
      },
    ]);
  },
);

test('keeps permanent unsupported execution and unexpected failures at error', async () => {
  const unsupported = fixture(async () => ({
    kind: 'not-supported',
    operation: 'document_update',
  }));
  await expect(unsupported.execute()).rejects.toMatchObject({
    defined: true,
    code: 'NOT_IMPLEMENTED',
    data: { operations: ['document_update'] },
  });
  expect(unsupported.response()?.status).toBe(501);
  expect(unsupported.response()?.headers.get('retry-after')).toBeNull();
  expect(logged).toEqual([{ level: 'error', data: expect.objectContaining({ status: 501 }) }]);
  logged.length = 0;
  await expect(
    fixture(async () => {
      throw new TypeError('unexpected');
    }).execute(),
  ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
  expect(logged).toEqual([{ level: 'error', data: expect.objectContaining({ status: 500 }) }]);
});

test('keeps an unexpected service unavailable error at error', async () => {
  const api = fixture(async () => {
    throw new ORPCError('SERVICE_UNAVAILABLE', { message: 'unexpected storage outage' });
  });
  await expect(api.execute()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  expect(logged).toEqual([{ level: 'error', data: expect.objectContaining({ status: 503 }) }]);
});

const DIGEST = `sha256:${'0'.repeat(64)}`;
const REVIEW = { reviewId: 'review-1', reviewRevision: 0, safetyGeneration: 0, policyVersion: 1 };
const DELETION = {
  operationId: 'delete-a',
  kind: 'document_delete' as const,
  dependsOn: [],
  guards: [],
  path: 'a.md',
  item: {
    resource: { kind: 'document' as const, itemId: '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a01' },
    expected: { kind: 'snapshot' as const, version: 'v0' },
  },
};

function fullBrainApi() {
  const full = async (): Promise<never> => {
    throw new BrainStorageFullError('sync-batch', {
      bytes: 9_600_000_000,
      limitBytes: 10_000_000_000,
      ratio: 0.96,
      state: 'exhausted',
      sampledAt: 0,
    });
  };
  const store: Partial<FolderSyncStore> = {
    registerBatch: full,
    stageBatch: full,
    putBatchPage: full,
  };
  return folderSyncClient({
    store: store as FolderSyncStore,
    executable: new Set(['document_delete']),
    execute: full,
  });
}

test.for([
  {
    operation: 'register',
    call: ({ batches }: ReturnType<typeof fullBrainApi>) =>
      batches.register({
        ...BOUND,
        ...REVIEW,
        idempotencyKey: 'register-1',
        operations: [DELETION],
      }),
  },
  {
    operation: 'stage',
    call: ({ batches }: ReturnType<typeof fullBrainApi>) =>
      batches.stage({
        ...BOUND,
        ...REVIEW,
        idempotencyKey: 'stage-1',
        manifestHash: DIGEST,
        operationCount: 1,
      }),
  },
  {
    operation: 'pages.add',
    call: ({ batches }: ReturnType<typeof fullBrainApi>) =>
      batches.pages.add({ ...BATCH, page: 0, operations: [DELETION] }),
  },
  {
    operation: 'execute',
    call: ({ batches }: ReturnType<typeof fullBrainApi>) =>
      batches.execute({ ...BATCH, operationId: 'delete-a', operationHash: DIGEST }),
  },
])('a batch $operation on a full brain answers the declared 507 STORAGE_FULL', async ({ call }) => {
  const api = fullBrainApi();
  const refusal = await call(api).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(refusal).toMatchObject({ code: 'STORAGE_FULL' });
  expect((refusal as ORPCError<string, unknown>).data).toEqual({});
  expect(api.response()?.status).toBe(507);
});

function withUnknownDependencies(index: number) {
  return {
    ...DELETION,
    operationId: `delete-${index}`,
    path: `${index}.md`,
    dependsOn: Array.from(
      { length: FOLDER_SYNC_LIMITS.dependenciesPerOperation },
      (_, slot) => `missing-${index}-${slot}`,
    ),
  };
}

const OVER_LIMIT = Array.from(
  {
    length:
      Math.ceil(FOLDER_SYNC_LIMITS.manifestProblems / FOLDER_SYNC_LIMITS.dependenciesPerOperation) +
      1,
  },
  (_, index) => withUnknownDependencies(index),
);

test('a batch register over the problem limit answers 400 with at most the limit', async () => {
  const api = folderSyncClient({
    store: {} as FolderSyncStore,
    executable: new Set(['document_delete']),
    execute: async () => {
      throw new Error('not executed');
    },
  });
  const refusal = await api.batches
    .register({ ...BOUND, ...REVIEW, idempotencyKey: 'register-1', operations: OVER_LIMIT })
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  expect(refusal).toMatchObject({ defined: true, code: 'FOLDER_SYNC_MANIFEST_INVALID' });
  expect(api.response()?.status).toBe(400);
  const { problems } = (refusal as ORPCError<string, { problems: unknown[] }>).data;
  expect(problems).toHaveLength(FOLDER_SYNC_LIMITS.manifestProblems);
});

test('a staged batch over the problem limit answers 400 with at most the limit and stays staged', async () => {
  const finalizeBatch = vi.fn<FolderSyncStore['finalizeBatch']>();
  const store: Partial<FolderSyncStore> = {
    readStagedPages: async () => ({
      ok: true,
      batch: {
        batchId: BATCH.batchId,
        bindingId: BATCH.bindingId,
        incarnationId: BATCH.incarnationId,
        sequence: 1,
        manifestHash: DIGEST,
        compacted: false,
        reviewId: REVIEW.reviewId,
        status: 'staging',
        operationCount: OVER_LIMIT.length,
        pagesReceived: 1,
        operationsReceived: OVER_LIMIT.length,
      },
      pages: [canonicalJson(OVER_LIMIT.map(earlierSpelledFolderSyncOperation))],
    }),
    finalizeBatch,
  };
  const api = folderSyncClient({
    store: store as FolderSyncStore,
    executable: new Set(['document_delete']),
    execute: async () => {
      throw new Error('not executed');
    },
  });
  const refusal = await api.batches.finalize({ ...BATCH, manifestHash: DIGEST }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(refusal).toMatchObject({ defined: true, code: 'FOLDER_SYNC_MANIFEST_INVALID' });
  expect(api.response()?.status).toBe(400);
  const { problems } = (refusal as ORPCError<string, { problems: unknown[] }>).data;
  expect(problems).toHaveLength(FOLDER_SYNC_LIMITS.manifestProblems);
  expect(finalizeBatch).not.toHaveBeenCalled();
});
