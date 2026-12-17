import { randomUUID } from 'node:crypto';
import {
  createPublicApiClient,
  earlierSpelledFolderSyncOperation,
  FOLDER_SYNC_LIMITS,
  type FolderSyncOperation,
} from '@inkeep/openknowledge-core/public-api';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { BrainActionAuthority } from '../brain-action-authority.ts';
import { canonicalJson } from '../folder-sync/digest.ts';
import {
  createFolderSyncFinalizeVerification,
  FOLDER_SYNC_CHECK_LEASE_MS,
  type FolderSyncFinalizeVerification,
} from '../folder-sync/finalize-verification.ts';
import { prepareFolderSyncManifest } from '../folder-sync/manifest.ts';
import type { FolderSyncService } from '../folder-sync/service.ts';
import type {
  FolderSyncBatchRecord,
  FolderSyncRegisteredOperation,
  FolderSyncStore,
} from '../storage/folder-sync-store.ts';
import { brainAuthorization } from './brain-authorization.test-helper.ts';
import { createBrainFolderSyncPublicApi } from './folder-sync.ts';

const BRAIN = 'local';
const OWNER = 'owner';
const BINDING = '11111111-1111-4111-8111-111111111111';
const OTHER_BINDINGS = [
  '44444444-4444-4444-8444-444444444441',
  '44444444-4444-4444-8444-444444444442',
  '44444444-4444-4444-8444-444444444443',
] as const;
const INCARNATION = '22222222-2222-4222-8222-222222222222';
const WRONG_HASH = `sha256:${'0'.repeat(64)}`;

function rootCreate(
  operationId: string,
  path: string,
  destinationPath: string = path,
): FolderSyncOperation {
  return {
    operationId,
    kind: 'document_create',
    dependsOn: [],
    guards: [],
    path,
    destination: {
      resource: { kind: 'path', path: destinationPath, parent: { kind: 'root' } },
      predicate: 'absent',
      expected: { kind: 'snapshot', version: 'v0' },
    },
    effects: { createsFolders: [] },
    content: { digest: WRONG_HASH, length: 1 },
  };
}

function creates(prefix: string, count: number): FolderSyncOperation[] {
  return Array.from({ length: count }, (_, index) =>
    rootCreate(`${prefix}-${index}`, `${prefix}-${index}.md`),
  );
}

function computedHash(operations: readonly FolderSyncOperation[]): string {
  const prepared = prepareFolderSyncManifest(operations);
  if (!prepared.ok) throw new Error('The fixture manifest is invalid');
  return prepared.manifest.manifestHash;
}

interface StagedBatch {
  readonly batchId: string;
  readonly bindingId: string;
  readonly principalId: string;
  readonly manifestHash: string;
  readonly incarnationId: string;
  readonly operationCount: number;
  pages: string[];
  state: 'staging' | 'open' | 'sealed' | 'compacted';
  committed?: readonly FolderSyncRegisteredOperation[];
}

function stagedBatch(
  operations: readonly FolderSyncOperation[],
  options: {
    readonly manifestHash?: string;
    readonly pageSize?: number;
    readonly principalId?: string;
    readonly bindingId?: string;
  } = {},
): StagedBatch {
  const pageSize = options.pageSize ?? operations.length;
  const pages: string[] = [];
  for (let start = 0; start < operations.length; start += pageSize)
    pages.push(
      canonicalJson(
        operations.slice(start, start + pageSize).map(earlierSpelledFolderSyncOperation),
      ),
    );
  return {
    batchId: randomUUID(),
    bindingId: options.bindingId ?? BINDING,
    principalId: options.principalId ?? OWNER,
    incarnationId: INCARNATION,
    manifestHash: options.manifestHash ?? computedHash(operations),
    operationCount: operations.length,
    pages,
    state: 'staging',
  };
}

function batchRecord(batch: StagedBatch): FolderSyncBatchRecord {
  const identity = {
    batchId: batch.batchId,
    bindingId: batch.bindingId,
    incarnationId: INCARNATION,
    sequence: 1,
    manifestHash: batch.manifestHash,
  };
  if (batch.state === 'compacted')
    return { ...identity, compacted: true, summaryDigest: WRONG_HASH, closedSequence: 1 };
  if (batch.state === 'staging')
    return {
      ...identity,
      compacted: false,
      reviewId: 'review',
      status: 'staging',
      operationCount: batch.operationCount,
      pagesReceived: batch.pages.length,
      operationsReceived: batch.operationCount,
    };
  return {
    ...identity,
    compacted: false,
    reviewId: 'review',
    status: batch.state,
    executionGeneration: 1,
    operations: [],
  };
}

function stagedStore(batches: readonly StagedBatch[]) {
  const pageReads: string[] = [];
  let gate: PromiseWithResolvers<void> | undefined;
  let commitGate: PromiseWithResolvers<void> | undefined;
  let stall: PromiseWithResolvers<void> | undefined;
  let failures: { read: number; commit: number } = { read: 0, commit: 0 };
  const owned = (lookup: {
    readonly principalId: string;
    readonly bindingId: string;
    readonly batchId: string;
  }) =>
    batches.find(
      (batch) =>
        batch.batchId === lookup.batchId &&
        batch.bindingId === lookup.bindingId &&
        batch.principalId === lookup.principalId,
    );
  const finalizeBatch = vi.fn<FolderSyncStore['finalizeBatch']>(async (finalization) => {
    const held = commitGate;
    commitGate = undefined;
    await held?.promise;
    if (failures.commit > 0) {
      failures = { ...failures, commit: failures.commit - 1 };
      throw Object.assign(new Error('busy'), { name: 'ProjectDbBusyError' });
    }
    const batch = owned(finalization);
    if (batch === undefined) return { ok: false, reason: 'batch-not-found' };
    if (batch.incarnationId !== finalization.incarnationId)
      return { ok: false, reason: 'stale-incarnation', incarnationId: batch.incarnationId };
    if (batch.state === 'compacted' || batch.manifestHash !== finalization.manifestHash)
      return { ok: false, reason: 'manifest-mismatch' };
    if (batch.state === 'sealed') return { ok: false, reason: 'batch-closed' };
    if (batch.state !== 'staging') return { ok: true, batch: batchRecord(batch) };
    if (
      finalization.pages !== batch.pages.length ||
      finalization.operations.length !== batch.operationCount
    )
      return { ok: false, reason: 'manifest-incomplete' };
    batch.state = 'open';
    batch.committed = finalization.operations;
    return { ok: true, batch: batchRecord(batch) };
  });
  const store: Partial<FolderSyncStore> = {
    readFinalizeHead: async (lookup) => {
      const batch = owned(lookup);
      if (batch === undefined) return { ok: false, reason: 'batch-not-found' };
      if (batch.incarnationId !== lookup.incarnationId)
        return { ok: false, reason: 'stale-incarnation', incarnationId: batch.incarnationId };
      return {
        ok: true,
        manifestHash: batch.manifestHash,
        compacted: batch.state === 'compacted',
        staging: batch.state === 'staging',
        operationCount: batch.operationCount,
        pagesReceived: batch.state === 'staging' ? batch.pages.length : 0,
      };
    },
    readStagedPages: async (lookup) => {
      pageReads.push(lookup.batchId);
      const stalled = stall;
      stall = undefined;
      await stalled?.promise;
      await gate?.promise;
      if (failures.read > 0) {
        failures = { ...failures, read: failures.read - 1 };
        throw Object.assign(new Error('busy'), { name: 'ProjectDbBusyError' });
      }
      const batch = owned(lookup);
      if (
        batch === undefined ||
        batch.incarnationId !== lookup.incarnationId ||
        batch.state !== 'staging'
      )
        return { state: 'changed' };
      if (batch.pages.length !== lookup.pagesReceived) return { state: 'incomplete' };
      return { state: 'complete', pages: [...batch.pages] };
    },
    finalizeBatch,
  };
  return {
    store: store as FolderSyncStore,
    pageReads,
    finalizeBatch,
    hold() {
      const held = Promise.withResolvers<void>();
      gate = held;
      onTestFinished(() => held.resolve());
      return () => {
        gate = undefined;
        held.resolve();
      };
    },
    stallNextRead() {
      const held = Promise.withResolvers<void>();
      stall = held;
      onTestFinished(() => held.resolve());
      return () => held.resolve();
    },
    holdFirstCommit() {
      const held = Promise.withResolvers<void>();
      commitGate = held;
      onTestFinished(() => held.resolve());
      return () => held.resolve();
    },
    failNext(step: 'read' | 'commit') {
      failures = { ...failures, [step]: failures[step] + 1 };
    },
  };
}

interface Answer {
  readonly status: number;
  readonly retryAfter: string | null;
  readonly text: string;
}

function finalizeRoute(
  store: FolderSyncStore,
  verification: FolderSyncFinalizeVerification = createFolderSyncFinalizeVerification(),
) {
  const authorities = new Map<string, BrainActionAuthority>();
  const authorityOf = (name: string) => {
    const known = authorities.get(name);
    if (known !== undefined) return known;
    const authority: BrainActionAuthority = { assertCurrent() {} };
    authorities.set(name, authority);
    return authority;
  };
  const handler = createBrainFolderSyncPublicApi({
    projectId: BRAIN,
    authorize: async (request) => ({
      outcome: 'resolved',
      context: {
        workspaceId: 'local',
        actor: { kind: 'principal', id: request.headers.get('x-test-principal') ?? OWNER },
        actionAccess: {
          require: async () => authorityOf(request.headers.get('x-test-authority') ?? OWNER),
        },
      },
      getAuthorization: brainAuthorization('owner'),
    }),
    store,
    verification,
    execution: { executable: new Set(['document_create']) },
    service: {
      operations: {
        execute: async () => ({ kind: 'not-supported', operation: 'document_create' }),
      },
    } as unknown as FolderSyncService,
  });
  const finalize = async (
    batch: Pick<StagedBatch, 'batchId' | 'bindingId'>,
    manifestHash: string,
    options: {
      readonly principalId?: string;
      readonly incarnationId?: string;
      readonly authority?: string;
    } = {},
  ): Promise<Answer> => {
    let answer: Answer | undefined;
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://project.example',
      validation: 'full',
      fetch: async (url, init) => {
        const request = new Request(url, init);
        request.headers.set('x-test-principal', options.principalId ?? OWNER);
        request.headers.set('x-test-authority', options.authority ?? OWNER);
        const response = await handler(request);
        answer = {
          status: response.status,
          retryAfter: response.headers.get('retry-after'),
          text: await response.clone().text(),
        };
        return response;
      },
    });
    await api.brains.folderSync.batches
      .finalize({
        brainId: BRAIN,
        bindingId: batch.bindingId,
        incarnationId: options.incarnationId ?? INCARNATION,
        batchId: batch.batchId,
        manifestHash,
      })
      .catch(() => undefined);
    if (answer === undefined) throw new Error('The finalize request was never answered');
    return answer;
  };
  return Object.assign(finalize, { authorityOf });
}

function codeOf(answer: Answer): unknown {
  const body = JSON.parse(answer.text) as { readonly code?: unknown; readonly data?: unknown };
  return body.data === undefined ? body.code : { code: body.code, data: body.data };
}

test('a replayed staged finalize refused for its hash answers the same bytes without reading the pages again', async () => {
  const batch = stagedBatch(creates('replay', 3), { manifestHash: WRONG_HASH });
  const { store, pageReads } = stagedStore([batch]);
  const finalize = finalizeRoute(store);
  const first = await finalize(batch, WRONG_HASH);
  expect(first.status).toBe(409);
  expect(codeOf(first)).toBe('FOLDER_SYNC_MANIFEST_MISMATCH');
  const replay = await finalize(batch, WRONG_HASH);
  expect(replay).toEqual(first);
  expect(pageReads).toEqual([batch.batchId]);
});

test('while one staged manifest is checked, finalizes of other staged batches answer busy without reading their pages', async () => {
  const batches = [BINDING, ...OTHER_BINDINGS].map((bindingId, index) =>
    stagedBatch(creates(`distinct-${index}`, 2), { manifestHash: WRONG_HASH, bindingId }),
  );
  const { store, pageReads, hold } = stagedStore(batches);
  const finalize = finalizeRoute(store);
  const release = hold();
  const settled: Answer[] = [];
  const answers = batches.map((batch) =>
    finalize(batch, WRONG_HASH).then((answer) => {
      settled.push(answer);
      return answer;
    }),
  );
  await vi.waitFor(() => {
    expect(pageReads).toHaveLength(1);
    expect(settled).toHaveLength(batches.length - 1);
  });
  for (const busy of settled) {
    expect(busy.status).toBe(503);
    expect(codeOf(busy)).toEqual({ code: 'FOLDER_SYNC_UNAVAILABLE', data: { cause: 'busy' } });
    expect(busy.retryAfter).not.toBeNull();
  }
  release();
  const all = await Promise.all(answers);
  expect(pageReads).toHaveLength(1);
  expect(all.filter((answer) => answer.status === 409).map(codeOf)).toEqual([
    'FOLDER_SYNC_MANIFEST_MISMATCH',
  ]);
});

test('concurrent finalizes of one staged batch share a single read of its pages and each commit on their own', async () => {
  const operations = creates('shared', 3);
  const batch = stagedBatch(operations, { pageSize: 2 });
  const { store, pageReads, finalizeBatch, hold } = stagedStore([batch]);
  const finalize = finalizeRoute(store);
  const release = hold();
  const answers = Array.from({ length: 4 }, () => finalize(batch, batch.manifestHash));
  await vi.waitFor(() => expect(pageReads).toHaveLength(1));
  release();
  const all = await Promise.all(answers);
  expect(all.map(({ status }) => status)).toEqual([200, 200, 200, 200]);
  expect(pageReads).toHaveLength(1);
  expect(finalizeBatch).toHaveBeenCalledTimes(4);
  expect(batch.committed?.map(({ operationId }) => operationId)).toEqual(
    operations.map(({ operationId }) => operationId),
  );
});

function worstCaseOperations(): FolderSyncOperation[] {
  const path = `${'\u6587'.repeat(FOLDER_SYNC_LIMITS.pathLength - 3)}.md`;
  return Array.from({ length: FOLDER_SYNC_LIMITS.manifestProblems / 2 + 1 }, (_, index) =>
    rootCreate(
      `${'o'.repeat(FOLDER_SYNC_LIMITS.clientIdLength - 4)}${String(index).padStart(4, '0')}`,
      path,
    ),
  );
}

test('a refusal listing the most problems with the longest paths is remembered and replayed without reading pages', async () => {
  const operations = worstCaseOperations();
  const prepared = prepareFolderSyncManifest(operations);
  expect(prepared.ok).toBe(false);
  if (prepared.ok) return;
  expect(prepared.problems).toHaveLength(FOLDER_SYNC_LIMITS.manifestProblems);
  const path = operations[0]?.path ?? '';
  expect(prepared.problems.every(({ detail }) => detail.includes(path))).toBe(true);
  const batch = stagedBatch(operations, { manifestHash: WRONG_HASH, pageSize: 10 });
  const { store, pageReads } = stagedStore([batch]);
  const finalize = finalizeRoute(store);
  const first = await finalize(batch, WRONG_HASH);
  expect(first.status).toBe(400);
  expect(JSON.parse(first.text)).toMatchObject({
    code: 'FOLDER_SYNC_MANIFEST_INVALID',
    data: { problems: prepared.problems },
  });
  const replay = await finalize(batch, WRONG_HASH);
  expect(replay).toEqual(first);
  expect(pageReads).toEqual([batch.batchId]);
});

test.for([
  {
    change: 'a different request hash',
    request: { manifestHash: WRONG_HASH },
    expected: { status: 409, code: 'FOLDER_SYNC_MANIFEST_MISMATCH' },
  },
  {
    change: 'an earlier binding incarnation',
    request: { incarnationId: '33333333-3333-4333-8333-333333333333' },
    expected: { status: 409, code: 'FOLDER_SYNC_STALE_INCARNATION' },
  },
  {
    change: 'another account',
    request: { principalId: 'someone-else' },
    expected: { status: 404, code: 'NOT_FOUND' },
  },
  {
    change: 'a seal of the batch',
    transition: 'sealed',
    expected: { status: 409, code: 'FOLDER_SYNC_BATCH_CLOSED' },
  },
  {
    change: 'an acknowledgment that compacted the batch',
    transition: 'compacted',
    expected: { status: 409, code: 'FOLDER_SYNC_MANIFEST_MISMATCH' },
  },
] as const)('a remembered refusal never answers after $change', async (scenario) => {
  const operations = creates('dup', 2);
  const duplicated = [...operations, { ...rootCreate('dup-0', 'other.md') }];
  const batch = stagedBatch(duplicated, { manifestHash: computedHash(operations) });
  const { store, pageReads } = stagedStore([batch]);
  const finalize = finalizeRoute(store);
  const refused = await finalize(batch, batch.manifestHash);
  expect(refused.status).toBe(400);
  if ('transition' in scenario) batch.state = scenario.transition;
  const request = 'request' in scenario ? scenario.request : {};
  const answer = await finalize(
    batch,
    'manifestHash' in request ? request.manifestHash : batch.manifestHash,
    request,
  );
  expect({ status: answer.status, code: JSON.parse(answer.text).code }).toEqual(scenario.expected);
  expect(pageReads).toEqual([batch.batchId]);
});

test('a finalize refused for a wrong request hash does not stop the committed hash from finalizing', async () => {
  const batch = stagedBatch(creates('request-hash', 2));
  const { store, pageReads } = stagedStore([batch]);
  const finalize = finalizeRoute(store);
  expect(codeOf(await finalize(batch, WRONG_HASH))).toBe('FOLDER_SYNC_MANIFEST_MISMATCH');
  const opened = await finalize(batch, batch.manifestHash);
  expect(opened.status).toBe(200);
  expect(JSON.parse(opened.text)).toMatchObject({
    status: 'open',
    manifestHash: batch.manifestHash,
  });
  expect(pageReads).toEqual([batch.batchId]);
});

test('a storage failure while checking pages is not remembered', async () => {
  const batch = stagedBatch(creates('storage', 2));
  const { store, pageReads, failNext } = stagedStore([batch]);
  const finalize = finalizeRoute(store);
  failNext('read');
  const unavailable = await finalize(batch, batch.manifestHash);
  expect(unavailable.status).toBe(503);
  expect(codeOf(unavailable)).toEqual({
    code: 'FOLDER_SYNC_UNAVAILABLE',
    data: { cause: 'storage' },
  });
  expect((await finalize(batch, batch.manifestHash)).status).toBe(200);
  expect(pageReads).toEqual([batch.batchId, batch.batchId]);
});

test('a page that arrives while the pages are checked makes that finalize incomplete', async () => {
  const operations = creates('late', 2);
  const batch = stagedBatch(operations, { pageSize: 1 });
  const lastPage = batch.pages.pop() ?? '';
  const { store, pageReads, hold } = stagedStore([batch]);
  const finalize = finalizeRoute(store);
  const release = hold();
  const pending = finalize(batch, batch.manifestHash);
  await vi.waitFor(() => expect(pageReads).toHaveLength(1));
  batch.pages.push(lastPage);
  release();
  expect(codeOf(await pending)).toBe('FOLDER_SYNC_MANIFEST_INCOMPLETE');
  expect((await finalize(batch, batch.manifestHash)).status).toBe(200);
});

test('a failed commit answers only its own finalize, and the others sharing the check still open the batch', async () => {
  const batch = stagedBatch(creates('commit', 2));
  const { store, pageReads, hold, failNext } = stagedStore([batch]);
  const finalize = finalizeRoute(store);
  const release = hold();
  failNext('commit');
  const answers = Array.from({ length: 3 }, () => finalize(batch, batch.manifestHash));
  await vi.waitFor(() => expect(pageReads).toHaveLength(1));
  release();
  const all = await Promise.all(answers);
  expect(all.filter(({ status }) => status !== 200).map(codeOf)).toEqual([
    { code: 'FOLDER_SYNC_UNAVAILABLE', data: { cause: 'storage' } },
  ]);
  expect(all.filter(({ status }) => status === 200)).toHaveLength(2);
  expect(pageReads).toHaveLength(1);
});

test('a finalize that arrives while the first commit is still running joins its check instead of reading the pages again', async () => {
  const batch = stagedBatch(creates('late-join', 2));
  const { store, pageReads, finalizeBatch, holdFirstCommit } = stagedStore([batch]);
  const finalize = finalizeRoute(store);
  const release = holdFirstCommit();
  const first = finalize(batch, batch.manifestHash);
  await vi.waitFor(() => expect(finalizeBatch).toHaveBeenCalledOnce());
  const late = await finalize(batch, batch.manifestHash);
  expect(late.status).toBe(200);
  release();
  expect((await first).status).toBe(200);
  expect(pageReads).toEqual([batch.batchId]);
});

test('a remembered refusal and a batch past staging answer while another staged manifest is being checked', async () => {
  const checking = stagedBatch(creates('checking', 2), { manifestHash: WRONG_HASH });
  const remembered = stagedBatch(creates('remembered', 2), { manifestHash: WRONG_HASH });
  const sealed = stagedBatch(creates('sealed', 2));
  sealed.state = 'sealed';
  const { store, pageReads, hold } = stagedStore([checking, remembered, sealed]);
  const finalize = finalizeRoute(store);
  expect(codeOf(await finalize(remembered, WRONG_HASH))).toBe('FOLDER_SYNC_MANIFEST_MISMATCH');
  const release = hold();
  const pending = finalize(checking, WRONG_HASH);
  await vi.waitFor(() => expect(pageReads).toHaveLength(2));
  expect(codeOf(await finalize(remembered, WRONG_HASH))).toBe('FOLDER_SYNC_MANIFEST_MISMATCH');
  expect(codeOf(await finalize(sealed, sealed.manifestHash))).toBe('FOLDER_SYNC_BATCH_CLOSED');
  release();
  expect(codeOf(await pending)).toBe('FOLDER_SYNC_MANIFEST_MISMATCH');
  expect(pageReads).toEqual([remembered.batchId, checking.batchId]);
});

test('a finalize of another staged batch gets its own check while the first batch is still committing', async () => {
  const committing = stagedBatch(creates('committing', 2));
  const other = stagedBatch(creates('other', 2), { manifestHash: WRONG_HASH });
  const { store, pageReads, finalizeBatch, holdFirstCommit } = stagedStore([committing, other]);
  const finalize = finalizeRoute(store);
  const release = holdFirstCommit();
  const first = finalize(committing, committing.manifestHash);
  await vi.waitFor(() => expect(finalizeBatch).toHaveBeenCalledOnce());
  expect(codeOf(await finalize(other, WRONG_HASH))).toBe('FOLDER_SYNC_MANIFEST_MISMATCH');
  release();
  expect((await first).status).toBe(200);
  expect(pageReads).toEqual([committing.batchId, other.batchId]);
});

test('a check that never settles stops holding the check slot and its batch once its lease runs out', async () => {
  let now = 0;
  const stalled = stagedBatch(creates('stalled', 2), { manifestHash: WRONG_HASH });
  const next = stagedBatch(creates('next', 2), { manifestHash: WRONG_HASH });
  const { store, pageReads, stallNextRead } = stagedStore([stalled, next]);
  const finalize = finalizeRoute(
    store,
    createFolderSyncFinalizeVerification({ monotonicNow: () => now }),
  );
  const resume = stallNextRead();
  const abandoned = finalize(stalled, WRONG_HASH);
  await vi.waitFor(() => expect(pageReads).toEqual([stalled.batchId]));
  expect(codeOf(await finalize(next, WRONG_HASH))).toEqual({
    code: 'FOLDER_SYNC_UNAVAILABLE',
    data: { cause: 'busy' },
  });
  now += FOLDER_SYNC_CHECK_LEASE_MS;
  expect(codeOf(await finalize(next, WRONG_HASH))).toBe('FOLDER_SYNC_MANIFEST_MISMATCH');
  expect(codeOf(await finalize(stalled, WRONG_HASH))).toBe('FOLDER_SYNC_MANIFEST_MISMATCH');
  expect(pageReads).toEqual([stalled.batchId, next.batchId, stalled.batchId]);
  resume();
  expect(codeOf(await abandoned)).toBe('FOLDER_SYNC_MANIFEST_MISMATCH');
});

function twoPathOperations(prefix: string): FolderSyncOperation[] {
  const longPath = (character: string, index: number) => {
    const tail = `${prefix}-${String(index).padStart(4, '0')}.md`;
    return `${character.repeat(FOLDER_SYNC_LIMITS.pathLength - tail.length)}${tail}`;
  };
  return Array.from({ length: FOLDER_SYNC_LIMITS.manifestProblems }, (_, index) => {
    const id = `${prefix}${String(index).padStart(4, '0')}`;
    return rootCreate(
      `${'o'.repeat(FOLDER_SYNC_LIMITS.clientIdLength - id.length)}${id}`,
      longPath('文', index),
      longPath('斈', index),
    );
  });
}

test('four refusals whose problems each name two of the longest paths are all remembered, and the least recently used one is evicted first', async () => {
  const batches = ['b0', 'b1', 'b2', 'b3', 'b4'].map((prefix) =>
    stagedBatch(twoPathOperations(prefix), { manifestHash: WRONG_HASH, pageSize: 10 }),
  );
  const probe = prepareFolderSyncManifest(twoPathOperations('b0'));
  expect(probe.ok).toBe(false);
  if (probe.ok) return;
  expect(probe.problems).toHaveLength(FOLDER_SYNC_LIMITS.manifestProblems);
  expect(
    probe.problems.every(({ detail }) => detail.length > 2 * FOLDER_SYNC_LIMITS.pathLength),
  ).toBe(true);
  const [b0, b1, b2, b3, b4] = batches;
  if (
    b0 === undefined ||
    b1 === undefined ||
    b2 === undefined ||
    b3 === undefined ||
    b4 === undefined
  )
    throw new Error('The fixture needs five batches');
  const { store, pageReads } = stagedStore(batches);
  const finalize = finalizeRoute(store);
  for (const batch of [b0, b1, b2, b3])
    expect(codeOf(await finalize(batch, WRONG_HASH))).toMatchObject({
      code: 'FOLDER_SYNC_MANIFEST_INVALID',
    });
  for (const batch of [b1, b2, b3, b0])
    expect((await finalize(batch, WRONG_HASH)).status).toBe(400);
  expect(pageReads).toEqual([b0, b1, b2, b3].map(({ batchId }) => batchId));
  expect((await finalize(b4, WRONG_HASH)).status).toBe(400);
  for (const batch of [b0, b2, b3, b4])
    expect((await finalize(batch, WRONG_HASH)).status).toBe(400);
  expect(pageReads).toHaveLength(5);
  expect((await finalize(b1, WRONG_HASH)).status).toBe(400);
  expect(pageReads).toEqual([b0, b1, b2, b3, b4, b1].map(({ batchId }) => batchId));
});

test('finalizes that share one check each commit under their own authority', async () => {
  const batch = stagedBatch(creates('authority', 2));
  const { store, pageReads, finalizeBatch, hold } = stagedStore([batch]);
  const finalize = finalizeRoute(store);
  const release = hold();
  const names = ['first', 'second', 'third'];
  const answers = names.map((authority) => finalize(batch, batch.manifestHash, { authority }));
  await vi.waitFor(() => expect(pageReads).toHaveLength(1));
  release();
  expect((await Promise.all(answers)).map(({ status }) => status)).toEqual([200, 200, 200]);
  const committedUnder = finalizeBatch.mock.calls.map(([finalization]) => finalization.authority);
  expect(new Set(committedUnder)).toEqual(new Set(names.map(finalize.authorityOf)));
});
