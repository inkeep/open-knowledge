import { createHash, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import * as filesystem from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { orderCloudFolderHolds } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  FOLDER_SYNC_LIMITS,
  FOLDER_SYNC_LISTED_OPERATION_KINDS,
  type FolderSyncOperation,
  FolderSyncOperationSchema,
  folderSyncManifestHash,
  folderSyncOperationHash,
} from '@inkeep/openknowledge-core/public-api';
import { IgnorePolicyUnavailableError } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { createAssetHttp, type UploadGroupMember } from '../asset-http.ts';
import { pathFold, type RelPath, sha256Bytes, wholeFileEtag } from '../asset-model.ts';
import { BindingSafetyGate } from '../binding-safety/binding-safety-gate.ts';
import { SafetyRefusedError } from '../binding-safety/safety-model.ts';
import { contentHash } from '../content-hash.ts';
import { CustodyStore } from '../custody-store.ts';
import { DeleteSync } from '../delete-sync.ts';
import {
  classifyFailure,
  creationNotCommitted,
  DocumentAdmissionRefused,
  FolderSyncCreateRefusedError,
  FolderSyncNotReadyError,
  FolderSyncOperationFailedError,
  FolderSyncOutcomeUnknownError,
  FolderSyncSnapshotBusyError,
} from '../failure-classes.ts';
import { createFolderScope, mayReadFile } from '../folder-scope.ts';
import { createDaemonLogger, type DaemonLogger } from '../logger.ts';
import { NoticeRecorder } from '../notices.ts';
import { buildReviewSnapshot } from '../review-snapshot.ts';
import {
  createAuthenticatedTransport,
  DaemonAuthenticationError,
  type DaemonTransport,
} from '../transport.ts';
import { Trash } from '../trash.ts';
import { uploadCreateBodyRefusal } from '../upload-create-contract.test-helper.ts';
import { createFolderSyncApi } from './api.ts';
import { FolderSyncBatchRunner } from './approved-runner.ts';
import { FolderSyncAssets } from './asset-operations.ts';
import { FolderSyncDocuments } from './document-operations.ts';
import {
  assertManifestFits,
  FolderSyncContentStop,
  FolderSyncManifestTooLargeError,
  type PlannedOperation,
  storedSpellingManifestBytes,
} from './executor.ts';
import { HeldConflicts } from './held-conflicts.ts';
import { FolderSyncIdentitySlot, identityHeaderValue } from './identity.ts';
import { countOutcomes } from './journal.ts';
import { createRetiredBindingRecovery } from './retired-recovery.ts';
import { serverItemKey } from './review-cloud.ts';
import { reviewCheckFailureCode } from './review-failure.ts';
import { FolderSyncSession } from './session.ts';
import * as upload from './upload.ts';

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, open: vi.fn(original.open) };
});

const silent = createDaemonLogger('folder-sync-session-test', { level: 'silent' });
const BRAIN_ID = '11111111-1111-4111-8111-111111111111';
const BRAIN_URL = `https://cloud.test/projects/${BRAIN_ID}`;
const WORKSPACE = 'w1';

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly body: Record<string, unknown> | null;
  readonly binding: string | null;
}

function isRegistration(seen: Pick<Seen, 'method' | 'path'>): boolean {
  return seen.method === 'POST' && seen.path === '/folder-sync/bindings';
}

interface ServerBatch {
  readonly batchId: string;
  readonly identity: { readonly bindingId: string; readonly incarnationId: string };
  readonly reviewId: string;
  readonly operations: FolderSyncOperation[];
  readonly hashes: Map<string, string>;
  readonly manifestHash: string;
  status: string;
  pagesReceived: number;
  readonly operationCount: number;
  readonly applied: Set<string>;
  readonly refused: Map<string, string>;
}

type Answer = (seen: Seen) => Promise<Response | undefined> | Response | undefined;

function refusal(
  status: number,
  code: string,
  data: Record<string, unknown>,
  headers: Record<string, string> = {},
): Response {
  return Response.json({ code, message: 'refused', data }, { status, headers });
}

function brainNotFound(): Response {
  return refusal(404, 'NOT_FOUND', { resource: 'brain' });
}

function deleteOperation(
  index: number,
  path = `notes/${index}.md`,
): Extract<FolderSyncOperation, { kind: 'document_delete' }> {
  return {
    kind: 'document_delete',
    operationId: `op-${index}`,
    dependsOn: [],
    guards: [],
    path,
    item: {
      resource: { kind: 'document', itemId: randomUUID() },
      expected: { kind: 'snapshot', version: `ofs1.v${index}` },
    },
  };
}

class FakeCloud {
  readonly seen: Seen[] = [];
  readonly batches = new Map<string, ServerBatch>();
  readonly bindings: { bindingId: string; incarnationId: string }[] = [];
  readonly overrides: Answer[] = [];
  offered: readonly string[] = FOLDER_SYNC_LISTED_OPERATION_KINDS;
  registeredStatus = 'open';
  refusalReason: string | null = null;

  bindingAnswer(): { bindingId: string; incarnationId: string } {
    const next = this.bindings.length > 1 ? this.bindings.shift() : this.bindings[0];
    if (next === undefined) throw new Error('no binding queued');
    return next;
  }

  requests(filter: (seen: Seen) => boolean = () => true): readonly Seen[] {
    return this.seen.filter(filter);
  }

  readonly fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    const body =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
    const seen: Seen = {
      method: init?.method ?? 'GET',
      path: url.pathname.replace(`/brains/${BRAIN_ID}/v1/brains/${BRAIN_ID}`, ''),
      body,
      binding: headers.get('openknowledge-folder-sync-binding'),
    };
    this.seen.push(seen);
    const refused = uploadCreateBodyRefusal(input, init);
    if (refused !== null) return refused;
    for (const override of this.overrides) {
      const answered = await override(seen);
      if (answered !== undefined) return answered;
    }
    return this.#serve(seen);
  };

  async #serve(seen: Seen): Promise<Response> {
    const { method, path, body } = seen;
    if (method === 'GET' && path === '/folder-sync/capabilities')
      return Response.json({ protocol: 1, operations: this.offered });
    if (isRegistration(seen) && body !== null) {
      const binding = this.bindingAnswer();
      return Response.json(
        {
          ...wireBinding(binding),
          clientBindingId: String(body.clientBindingId),
          status: 'active',
        },
        { status: 201 },
      );
    }
    const batches = /^\/folder-sync\/bindings\/([^/]+)\/batches(\/stage)?$/.exec(path);
    if (method === 'POST' && batches !== null && body !== null) {
      const identity = {
        bindingId: batches[1] ?? '',
        incarnationId: String(body.incarnationId),
      };
      const staged = batches[2] !== undefined;
      const existing = [...this.batches.values()].find((batch) => batch.reviewId === body.reviewId);
      if (existing !== undefined) return Response.json(this.output(existing));
      const operations = staged ? [] : FolderSyncOperationSchema.array().parse(body.operations);
      const batch: ServerBatch = {
        batchId: randomUUID(),
        identity,
        reviewId: String(body.reviewId),
        operations,
        hashes: new Map(),
        manifestHash: staged ? String(body.manifestHash) : await folderSyncManifestHash(operations),
        status: staged ? 'staging' : this.registeredStatus,
        pagesReceived: 0,
        operationCount: staged ? Number(body.operationCount) : operations.length,
        applied: new Set(),
        refused: new Map(),
      };
      for (const operation of operations)
        batch.hashes.set(operation.operationId, await folderSyncOperationHash(operation));
      this.batches.set(batch.batchId, batch);
      return Response.json(this.output(batch), { status: 201 });
    }
    const batchRoute = /^\/folder-sync\/bindings\/[^/]+\/batches\/([^/]+)(\/.*)?$/.exec(path);
    const batch = batchRoute === null ? undefined : this.batches.get(batchRoute[1] ?? '');
    const action = batchRoute?.[2] ?? '';
    if (batch === undefined) return refusal(404, 'NOT_FOUND', { resource: 'batch' });
    if (method === 'POST' && action === '/pages' && body !== null) {
      const page = FolderSyncOperationSchema.array().parse(body.operations);
      if (Number(body.page) === batch.pagesReceived) {
        batch.operations.push(...page);
        batch.pagesReceived += 1;
      }
      return Response.json(this.output(batch));
    }
    if (method === 'POST' && action === '/finalize') {
      for (const operation of batch.operations)
        batch.hashes.set(operation.operationId, await folderSyncOperationHash(operation));
      batch.status = 'open';
      return Response.json(this.output(batch));
    }
    const execute = /^\/operations\/([^/]+)\/execute$/.exec(action);
    if (method === 'POST' && execute !== null) {
      const operationId = decodeURIComponent(execute[1] ?? '');
      const operation = batch.operations.find((candidate) => candidate.operationId === operationId);
      if (operation === undefined) return refusal(404, 'NOT_FOUND', { resource: 'operation' });
      if (this.refusalReason !== null) {
        batch.refused.set(operationId, this.refusalReason);
        return Response.json(this.outcome(batch, operation));
      }
      batch.applied.add(operationId);
      if (batch.applied.size === batch.operations.length) batch.status = 'completed';
      return Response.json(this.outcome(batch, operation));
    }
    if (method === 'GET' && action === '') return Response.json(this.output(batch));
    if (method === 'POST' && action === '/seal') {
      batch.status = batch.applied.size === batch.operations.length ? 'completed' : 'sealed';
      return Response.json(this.output(batch));
    }
    if (method === 'POST' && action === '/acknowledge')
      return Response.json({
        kind: 'compacted',
        id: batch.batchId,
        bindingId: batch.identity.bindingId,
        incarnationId: batch.identity.incarnationId,
        sequence: 1,
        manifestHash: batch.manifestHash,
        status: 'terminal_details_compacted',
        summaryDigest: String(body?.summaryDigest),
      });
    throw new Error(`the fake cloud does not serve ${method} ${path}`);
  }

  outcome(batch: ServerBatch, operation: FolderSyncOperation) {
    const base = {
      operationId: operation.operationId,
      operationKind: operation.kind,
      operationHash: batch.hashes.get(operation.operationId) ?? '',
    };
    if (batch.applied.has(operation.operationId))
      return {
        ...base,
        kind: 'applied' as const,
        cleanup: 'complete' as const,
        receipt: {
          item: { kind: 'document' as const, itemId: randomUUID() },
          result: {
            state: 'tombstone' as const,
            path: 'toPath' in operation ? operation.toPath : operation.path,
            version: 'ofs1.t1',
          },
          produced: [],
          commitId: `commit-${operation.operationId}`,
        },
      };
    const refusedFor = batch.refused.get(operation.operationId);
    if (refusedFor !== undefined)
      return { ...base, kind: 'refused' as const, reason: refusedFor, cleanup: 'none' as const };
    if (batch.status === 'sealed')
      return {
        ...base,
        kind: 'refused' as const,
        reason: 'batch_sealed',
        cleanup: 'none' as const,
      };
    return { ...base, kind: 'pending' as const, cleanup: 'none' as const };
  }

  output(batch: ServerBatch) {
    const identity = {
      id: batch.batchId,
      bindingId: batch.identity.bindingId,
      incarnationId: batch.identity.incarnationId,
      sequence: 1,
      manifestHash: batch.manifestHash,
    };
    if (batch.status === 'staging')
      return {
        kind: 'staging',
        ...identity,
        status: 'staging',
        reviewId: batch.reviewId,
        operationCount: batch.operationCount,
        pagesReceived: batch.pagesReceived,
      };
    return {
      kind: 'detailed',
      ...identity,
      status: batch.status,
      reviewId: batch.reviewId,
      operations: batch.operations.map((operation) => this.outcome(batch, operation)),
    };
  }
}

function wireBinding({ bindingId, incarnationId }: { bindingId: string; incarnationId: string }) {
  return { id: bindingId, incarnationId };
}

const FIRST = {
  bindingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  incarnationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
};
const SECOND = {
  bindingId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  incarnationId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
};

describe('the folder sync session on the final wire contract', () => {
  let base: string;
  let custody: CustodyStore;
  let gate: BindingSafetyGate;
  let cloud: FakeCloud;
  let identity: FolderSyncIdentitySlot;
  let transport: DaemonTransport;
  let session: FolderSyncSession;
  let identityRefusals: number;
  let unsubscribe: () => void;
  let admitPath: (path: string) => void;
  let readCredentials: () => Promise<Record<string, string>>;
  let sleeps: number[];
  let pause: (ms: number) => Promise<void>;

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'ok-folder-sync-session-')));
    mkdirSync(join(base, 'folder'));
    custody = CustodyStore.open(join(base, 'custody.db'));
    gate = BindingSafetyGate.load({
      store: custody.safetyFor(WORKSPACE),
      folder: join(base, 'folder'),
      identity: { serverUrl: BRAIN_URL, workspaceId: WORKSPACE, principalId: 'u1' },
      logger: silent,
    });
    gate.finishChecking();
    cloud = new FakeCloud();
    cloud.bindings.push(FIRST);
    identity = new FolderSyncIdentitySlot();
    readCredentials = async () => ({ Cookie: 'session=one' });
    transport = createAuthenticatedTransport(
      BRAIN_URL,
      () => readCredentials(),
      cloud.fetch,
      undefined,
      undefined,
      identity,
    );
    identityRefusals = 0;
    admitPath = () => {};
    sleeps = [];
    pause = async () => {};
    session = new FolderSyncSession({
      serverUrl: BRAIN_URL,
      transport,
      identity,
      journal: custody.folderSyncJournalFor(WORKSPACE),
      gate,
      logger: silent,
      retryDelaysMs: [60_000],
      assertAdmitted: (path) => admitPath(path),
      sleep: async (ms) => {
        sleeps.push(ms);
        await pause(ms);
      },
      onIdentityRefused: () => {
        identityRefusals += 1;
      },
    });
    const unsubscribeRefused =
      transport.onFolderSyncRefused?.((notice) => session.folderSyncRefused(notice)) ?? (() => {});
    const unsubscribeOutdated =
      transport.onClientOutdated?.(() => session.cloudRefused({ kind: 'client-outdated' })) ??
      (() => {});
    unsubscribe = () => {
      unsubscribeRefused();
      unsubscribeOutdated();
    };
  });

  afterEach(async () => {
    unsubscribe();
    await session.stop();
    gate.dispose();
    custody.close();
    rmSync(base, { recursive: true, force: true });
  });

  const capabilityReads = () =>
    cloud.requests((seen) => seen.path === '/folder-sync/capabilities').length;
  const holdDetail = (kind: string) =>
    gate.status.holds.find((hold) => hold.kind === kind)?.detail ?? null;

  async function deleteOne(index = 1) {
    const current = await session.ready();
    const operation = deleteOperation(index);
    return session.runAutomatic(current, [{ operation, sourcePath: null }], {
      admit: () => gate.require('remote-document-delete', { relPath: operation.path }),
      content: async () => ({ kind: 'none' }),
    });
  }

  test('publications queued behind one that waits out the folder settling are turned away with its refusal, while behind a running one they wait their turn', async () => {
    await session.ready();
    const running = Promise.withResolvers<void>();
    const runningHolder = session.exclusive(() => running.promise);
    const behindRunning = session.exclusive(async () => 'ran');
    gate.enterSettling();
    running.resolve();
    await runningHolder;
    await expect(behindRunning).resolves.toBe('ran');
    gate.finishSettling();

    const publication = gate.require('asset-publication', { relPath: 'a.png' });
    const park = Promise.withResolvers<void>();
    const waiting = session.exclusive(async () => {
      await park.promise;
      return session.parked(publication, () => publication.readmit(new AbortController().signal));
    });
    const behindWaiting = session.exclusive(async () => 'ran');
    gate.enterSettling();
    park.resolve();

    await expect(behindWaiting).rejects.toMatchObject({
      refusal: { reason: 'phase', phase: 'settling', holds: [] },
    });
    await expect(session.exclusive(async () => 'ran')).rejects.toBeInstanceOf(SafetyRefusedError);
    gate.finishSettling();
    await expect(waiting).resolves.toBe(true);
    await expect(session.exclusive(async () => 'ran')).resolves.toBe('ran');
  });

  test('a publication arriving after one of two overlapping waits has ended is still turned away while the other waits', async () => {
    await session.ready();
    const running = Promise.withResolvers<void>();
    const holder = Promise.withResolvers<void>();
    const holding = session.exclusive(() => {
      holder.resolve();
      return running.promise;
    });
    await holder.promise;
    const first = gate.require('asset-publication', { relPath: 'a.png' });
    const second = gate.require('asset-publication', { relPath: 'b.png' });
    gate.enterSettling();
    const earlier = Promise.withResolvers<boolean>();
    const firstWait = session.parked(first, () => earlier.promise);
    const secondWait = session.parked(second, () => second.readmit(new AbortController().signal));
    earlier.resolve(false);
    await firstWait;

    await expect(session.exclusive(async () => 'ran')).rejects.toBeInstanceOf(SafetyRefusedError);
    gate.finishSettling();
    await expect(secondWait).resolves.toBe(true);
    running.resolve();
    await holding;
    await expect(session.exclusive(async () => 'ran')).resolves.toBe('ran');
  });

  test('a caller that needs the binding while the session registers again is not held behind a batch waiting out the folder settling', async () => {
    cloud.bindings.push(SECOND);
    await session.ready();
    const operation = deleteOperation(1);
    const waitingOut = Promise.withResolvers<void>();
    const batch = session.exclusive((current) =>
      session.runAutomatic(current, [{ operation, sourcePath: null }], {
        admit: () => gate.require('remote-document-delete', { relPath: operation.path }),
        content: async () => {
          gate.enterSettling();
          return { kind: 'none' };
        },
        readmit: (_op, permit, signal) =>
          session.parked(permit, async () => {
            waitingOut.resolve();
            await permit.readmit(signal);
            return { kind: 'admitted' };
          }),
      }),
    );
    await waitingOut.promise;
    session.folderSyncRefused({
      kind: 'binding-not-current',
      cause: 'binding-not-found',
      binding: identityHeaderValue(FIRST),
    });

    await expect(session.ready()).resolves.toEqual(SECOND);
    gate.finishSettling();
    await Promise.allSettled([batch]);
  });

  test.each([
    ['a hold is raised', () => gate.raise('bulk-review-required', { cause: 'test' })],
    ['the safety generation moves', () => gate.revoke('test')],
  ])(
    'a caller queued behind a waiting publication waits its turn when %s, since the publication then stops instead of waiting',
    async (_title, interrupt) => {
      await session.ready();
      const publication = gate.require('asset-publication', { relPath: 'a.png' });
      const park = Promise.withResolvers<void>();
      const waiting = session.exclusive(async () => {
        await park.promise;
        return session.parked(publication, () => publication.readmit(new AbortController().signal));
      });
      const behind = session.exclusive(async () => 'ran');
      gate.enterSettling();
      interrupt();
      park.resolve();

      await expect(waiting).rejects.toBeInstanceOf(SafetyRefusedError);
      await expect(behind).resolves.toBe('ran');
    },
  );

  test.each(['blocked', 'unknown', 'refused'] as const)(
    'an automatic operation whose registration comes back %s fails before anything is sent',
    async (reply) => {
      cloud.overrides.push((seen) => {
        if (seen.method !== 'POST' || !seen.path.endsWith('/batches')) return undefined;
        if (reply === 'unknown') throw new TypeError('synthetic cloud unavailable');
        return reply === 'blocked'
          ? Response.json({})
          : refusal(400, 'FOLDER_SYNC_MANIFEST_INVALID', { problems: [] });
      });
      const failure = await deleteOne().then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).not.toBeNull();
      expect(creationNotCommitted(failure)).toBe(true);
      expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
    },
  );

  test('a registration is sent in the published operation kinds', async () => {
    await deleteOne();

    const [registration] = cloud.requests(
      (seen) => seen.method === 'POST' && seen.path.endsWith('/batches'),
    );
    expect(registration?.body?.operations).toEqual([
      expect.objectContaining({
        operationId: deleteOperation(1).operationId,
        kind: 'document_delete',
      }),
    ]);
  });

  test('an unfamiliar execution result pauses the batch with its operation still sent', async () => {
    cloud.overrides.push((seen) =>
      seen.path.endsWith('/execute') ? Response.json({ kind: 'deferred' }) : undefined,
    );
    await expect(deleteOne()).rejects.toBeInstanceOf(FolderSyncOutcomeUnknownError);
    expect(session.journal.unacknowledged()).toMatchObject([
      { state: 'open', operations: [{ remote: 'sent' }] },
    ]);
    expect(cloud.requests((seen) => seen.path.endsWith('/execute'))).toHaveLength(1);
    expect(cloud.requests((seen) => /\/(seal|acknowledge)$/.test(seen.path))).toEqual([]);
    expect(gate.causes('protocol-upgrade-required')).toHaveLength(1);
  });

  test.each(['batch', 'operation'])(
    'an unfamiliar %s on registration holds the journal before execution',
    async (kind) => {
      const original = cloud.output.bind(cloud);
      vi.spyOn(cloud, 'output').mockImplementation((batch) => {
        const reply = original(batch);
        return Object.assign(
          reply,
          kind === 'batch' ? { kind: 'future' } : { operations: [{ kind: 'future' }] },
        );
      });
      await expect(deleteOne()).rejects.toBeInstanceOf(FolderSyncNotReadyError);
      expect(session.journal.unacknowledged()).toMatchObject([
        { operations: [{ remote: 'unsent' }] },
      ]);
      expect(cloud.requests((seen) => /\/(execute|seal|acknowledge)$/.test(seen.path))).toEqual([]);
      expect(gate.causes('protocol-upgrade-required')).toHaveLength(1);
    },
  );

  test('a registration reply with a batch status the daemon does not know holds an update and keeps the batch without sending its operations', async () => {
    cloud.registeredStatus = 'archived';
    await expect(deleteOne()).rejects.toBeInstanceOf(FolderSyncNotReadyError);
    expect(
      cloud.requests(
        (seen) => seen.path.includes('/operations/') || seen.path.includes('/uploads'),
      ),
    ).toEqual([]);
    const [registration] = cloud.requests(
      (seen) => seen.method === 'POST' && seen.path.endsWith('/batches'),
    );
    expect(session.journal.unacknowledged()).toMatchObject([
      {
        state: 'open',
        batchId: [...cloud.batches.keys()][0],
        idempotencyKey: registration?.body?.idempotencyKey,
      },
    ]);
    expect(gate.causes('protocol-upgrade-required').map((hold) => hold.detail)).toEqual([
      { source: 'folder-sync', cause: 'batch-status' },
    ]);
  });

  test('a batch registered in a status the daemon does not know stays unsealed and held through a retry, a renegotiation and a restart, until the cloud reports it sealed', async () => {
    cloud.registeredStatus = 'archived';
    gate.raise('protocol-upgrade-required', { source: 'other-feature', cause: 'other-protocol' });
    const upgradeHolds = () => gate.causes('protocol-upgrade-required').map((hold) => hold.detail);
    const sealRequests = () => cloud.requests((seen) => seen.path.endsWith('/seal'));
    const registrations = () =>
      cloud.requests((seen) => seen.method === 'POST' && seen.path.endsWith('/batches'));
    const parked = [
      { source: 'other-feature', cause: 'other-protocol' },
      { source: 'folder-sync', cause: 'batch-status' },
    ];

    await expect(deleteOne()).rejects.toBeInstanceOf(FolderSyncNotReadyError);
    const parkedRefusal = await session
      .exclusive(async () => {})
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(parkedRefusal).toBeInstanceOf(FolderSyncNotReadyError);
    expect(creationNotCommitted(parkedRefusal)).toBe(true);
    expect(sealRequests()).toEqual([]);
    expect(session.journal.unacknowledged()).toMatchObject([{ state: 'open' }]);
    expect(upgradeHolds()).toEqual(parked);

    session.cloudRefused({ kind: 'not-supported', operations: [] });
    cloud.overrides.push((seen) => {
      if (seen.method === 'GET' && /\/batches\/[^/]+$/.test(seen.path))
        throw new TypeError('synthetic cloud unavailable');
      return undefined;
    });
    await expect(session.exclusive(async () => {})).rejects.toBeInstanceOf(FolderSyncNotReadyError);
    expect(sealRequests()).toEqual([]);
    expect(upgradeHolds()).toEqual(parked);

    await session.stop();
    gate.dispose();
    gate = BindingSafetyGate.load({
      store: custody.safetyFor(WORKSPACE),
      folder: join(base, 'folder'),
      identity: { serverUrl: BRAIN_URL, workspaceId: WORKSPACE, principalId: 'u1' },
      logger: silent,
    });
    gate.finishChecking();
    session = new FolderSyncSession({
      serverUrl: BRAIN_URL,
      transport,
      identity,
      journal: custody.folderSyncJournalFor(WORKSPACE),
      gate,
      logger: silent,
      retryDelaysMs: [60_000],
      assertAdmitted: (path) => admitPath(path),
      sleep: async () => {},
    });
    cloud.overrides.push(() => {
      throw new TypeError('synthetic cloud unavailable');
    });
    await session.start();
    expect(upgradeHolds()).toEqual(parked);
    expect(session.journal.unacknowledged()).toMatchObject([{ state: 'open' }]);

    cloud.overrides.length = 0;
    for (const batch of cloud.batches.values()) batch.status = 'sealed';
    await expect(session.exclusive(async () => 'ran')).resolves.toBe('ran');

    expect(upgradeHolds()).toEqual([{ source: 'other-feature', cause: 'other-protocol' }]);
    expect(session.journal.unacknowledged()).toEqual([]);
    expect(cloud.requests((seen) => seen.path.endsWith('/acknowledge'))).toHaveLength(1);
    expect(sealRequests()).toEqual([]);
    expect(registrations()).toHaveLength(1);
  });

  test('a batch held for a status the daemon does not know is sealed as interrupted once the cloud reports it open, and the update hold clears', async () => {
    cloud.registeredStatus = 'archived';
    await expect(deleteOne()).rejects.toBeInstanceOf(FolderSyncNotReadyError);
    expect(gate.has('protocol-upgrade-required')).toBe(true);

    for (const batch of cloud.batches.values()) batch.status = 'open';
    await expect(session.exclusive(async () => 'ran')).resolves.toBe('ran');

    expect(cloud.requests((seen) => seen.path.endsWith('/seal'))).toHaveLength(1);
    expect(session.journal.unacknowledged()).toEqual([]);
    expect(gate.has('protocol-upgrade-required')).toBe(false);
  });

  test('recovery after the folder is turned off leaves a batch held for a status the daemon does not know unsealed and pending, and seals it once the cloud reports it open', async () => {
    cloud.registeredStatus = 'archived';
    await expect(deleteOne()).rejects.toBeInstanceOf(FolderSyncNotReadyError);
    await session.stop();
    const sealRequests = () => cloud.requests((seen) => seen.path.endsWith('/seal'));
    const recovery = createRetiredBindingRecovery({
      logger: silent,
      api: (record) => createFolderSyncApi(record.projectUrl, transport),
    });
    const retired = {
      projectUrl: BRAIN_URL,
      folder: join(base, 'folder'),
      principalId: null,
      stateDir: base,
      workspaceId: WORKSPACE,
      retiredAt: Date.now(),
      cause: 'turned-off' as const,
    };

    await expect(recovery.recover(retired, {})).resolves.toEqual({ kind: 'pending' });
    expect(sealRequests()).toEqual([]);
    expect(session.journal.unacknowledged()).toMatchObject([{ state: 'open' }]);

    for (const batch of cloud.batches.values()) batch.status = 'open';
    await expect(recovery.recover(retired, {})).resolves.toEqual({ kind: 'settled' });
    expect(sealRequests()).toHaveLength(1);
    expect(session.journal.unacknowledged()).toEqual([]);
  });

  test('turning off sync after an unfamiliar acknowledgment waits for a terminal status before retrying', async () => {
    const acknowledgments = () => cloud.requests((seen) => seen.path.endsWith('/acknowledge'));
    cloud.overrides.push((seen) =>
      seen.path.endsWith('/acknowledge') ? Response.json({ kind: 'future' }) : undefined,
    );
    expect(await deleteOne()).toMatchObject({ kind: 'applied' });
    await session.stop();
    const recovery = createRetiredBindingRecovery({ logger: silent, fetch: cloud.fetch });
    const retired = {
      projectUrl: BRAIN_URL,
      folder: join(base, 'folder'),
      principalId: null,
      stateDir: base,
      workspaceId: WORKSPACE,
      retiredAt: Date.now(),
      cause: 'turned-off' as const,
    };
    cloud.overrides.length = 0;
    for (const status of ['archived', 'open']) {
      for (const batch of cloud.batches.values()) batch.status = status;
      await expect(recovery.recover(retired, {})).resolves.toEqual({ kind: 'pending' });
      expect(acknowledgments()).toHaveLength(1);
      expect(session.journal.unacknowledged()).toMatchObject([{ state: 'terminal' }]);
    }
    for (const batch of cloud.batches.values()) batch.status = 'completed';
    await expect(recovery.recover(retired, {})).resolves.toEqual({ kind: 'settled' });
    expect(acknowledgments()).toHaveLength(2);
    expect(session.journal.unacknowledged()).toEqual([]);
  });

  test('recovery after the folder is turned off reports an open batch whose status read fails as pending and leaves it unsealed', async () => {
    cloud.registeredStatus = 'archived';
    await expect(deleteOne()).rejects.toBeInstanceOf(FolderSyncNotReadyError);
    await session.stop();
    cloud.overrides.push((seen) => {
      if (seen.method === 'GET' && /\/batches\/[^/]+$/.test(seen.path)) {
        throw new TypeError('synthetic cloud unavailable');
      }
      return undefined;
    });
    const recovery = createRetiredBindingRecovery({
      logger: silent,
      api: (record) => createFolderSyncApi(record.projectUrl, transport),
    });

    await expect(
      recovery.recover(
        {
          projectUrl: BRAIN_URL,
          folder: join(base, 'folder'),
          principalId: null,
          stateDir: base,
          workspaceId: WORKSPACE,
          retiredAt: Date.now(),
          cause: 'turned-off',
        },
        {},
      ),
    ).resolves.toEqual({ kind: 'pending' });
    expect(cloud.requests((seen) => seen.path.endsWith('/seal'))).toEqual([]);
    expect(session.journal.unacknowledged()).toMatchObject([{ state: 'open' }]);
  });

  test('recovery after the folder is turned off fails with an authentication error when the cloud refuses the credential on a status read, and leaves the batch unsealed', async () => {
    cloud.registeredStatus = 'archived';
    await expect(deleteOne()).rejects.toBeInstanceOf(FolderSyncNotReadyError);
    await session.stop();
    cloud.overrides.push((seen) =>
      seen.method === 'GET' && /\/batches\/[^/]+$/.test(seen.path)
        ? new Response(null, { status: 401 })
        : undefined,
    );
    const recovery = createRetiredBindingRecovery({
      logger: silent,
      api: (record) => createFolderSyncApi(record.projectUrl, transport),
    });

    await expect(
      recovery.recover(
        {
          projectUrl: BRAIN_URL,
          folder: join(base, 'folder'),
          principalId: null,
          stateDir: base,
          workspaceId: WORKSPACE,
          retiredAt: Date.now(),
          cause: 'turned-off',
        },
        {},
      ),
    ).rejects.toBeInstanceOf(DaemonAuthenticationError);
    expect(cloud.requests((seen) => seen.path.endsWith('/seal'))).toEqual([]);
    expect(session.journal.unacknowledged()).toMatchObject([{ state: 'open' }]);
  });

  test('a batch whose seal is forbidden after its execute reply was lost records the outcomes the cloud reports in a status the daemon does not know and holds an update', async () => {
    cloud.overrides.push((seen) => {
      const route = /^\/folder-sync\/bindings\/[^/]+\/batches\/([^/]+)(\/.*)?$/.exec(seen.path);
      const batch = route === null ? undefined : cloud.batches.get(route[1] ?? '');
      if (batch === undefined) return undefined;
      const action = route?.[2] ?? '';
      const execute = /^\/operations\/([^/]+)\/execute$/.exec(action);
      if (seen.method === 'POST' && execute !== null) {
        batch.applied.add(decodeURIComponent(execute[1] ?? ''));
        throw new TypeError('synthetic reply lost');
      }
      if (seen.method === 'POST' && action === '/seal') return refusal(403, 'FORBIDDEN', {});
      if (seen.method === 'GET' && action === '')
        return Response.json({ ...cloud.output(batch), status: 'archived' });
      return undefined;
    });

    await expect(deleteOne()).rejects.toThrow();
    await session.exclusive(async () => 'ran').catch(() => undefined);

    expect(session.journal.unacknowledged()).toMatchObject([
      { state: 'open', operations: [{ remote: 'applied' }] },
    ]);
    expect(gate.causes('protocol-upgrade-required').map((hold) => hold.detail)).toContainEqual({
      source: 'folder-sync',
      cause: 'batch-status',
    });
  });

  test('a batch whose seal is refused for missing edit access after its execute reply was lost and that the cloud reports open keeps its outcomes unresolved behind the edit-access hold', async () => {
    cloud.overrides.push((seen) => {
      const route = /^\/folder-sync\/bindings\/[^/]+\/batches\/([^/]+)(\/.*)?$/.exec(seen.path);
      const batch = route === null ? undefined : cloud.batches.get(route[1] ?? '');
      if (batch === undefined) return undefined;
      const action = route?.[2] ?? '';
      const execute = /^\/operations\/([^/]+)\/execute$/.exec(action);
      if (seen.method === 'POST' && execute !== null) {
        batch.applied.add(decodeURIComponent(execute[1] ?? ''));
        throw new TypeError('synthetic reply lost');
      }
      if (seen.method === 'POST' && action === '/seal')
        return refusal(403, 'FORBIDDEN', {
          reason: 'permission',
          permission: 'can_edit',
          retryable: false,
          reasons: ['insufficient_role'],
        });
      return undefined;
    });

    await expect(deleteOne()).rejects.toThrow();
    await session.exclusive(async () => 'ran').catch(() => undefined);

    expect(
      cloud.requests((seen) => seen.method === 'GET' && /\/batches\/[^/]+$/.test(seen.path)),
    ).not.toEqual([]);
    expect(holdDetail('outcome-checking')).toMatchObject({ requiresEditAccess: true });
    expect(session.journal.unacknowledged()).toMatchObject([{ state: 'open' }]);
  });

  test('a batch whose operations ran and that the cloud then reports in a status the daemon does not know stays unsealed and held', async () => {
    cloud.overrides.push((seen) => {
      const read = /^\/folder-sync\/bindings\/[^/]+\/batches\/([^/]+)$/.exec(seen.path);
      const batch =
        seen.method === 'GET' && read !== null ? cloud.batches.get(read[1] ?? '') : undefined;
      return batch === undefined
        ? undefined
        : Response.json({ ...cloud.output(batch), status: 'archived' });
    });

    await expect(deleteOne()).resolves.toMatchObject({ kind: 'applied' });

    expect(cloud.requests((seen) => seen.path.endsWith('/seal'))).toEqual([]);
    expect(session.journal.unacknowledged()).toMatchObject([
      { state: 'open', operations: [{ remote: 'applied' }] },
    ]);
    expect(gate.causes('protocol-upgrade-required').map((hold) => hold.detail)).toEqual([
      { source: 'folder-sync', cause: 'batch-status' },
    ]);
  });

  test.each([
    { ending: 'sealed', operation: { remote: 'refused', refusalReason: 'batch_sealed' } },
    { ending: 'unsealed', operation: { remote: 'sent' } },
  ] as const)(
    'an automatic operation whose answer is lost after it was sent was not committed only once its sealed batch reports it refused: batch ends $ending',
    async ({ ending, operation }) => {
      cloud.overrides.push((seen) => {
        if (seen.method !== 'POST') return undefined;
        if (ending === 'unsealed' && seen.path.endsWith('/seal'))
          throw new TypeError('synthetic seal unanswered');
        if (seen.path.includes('/operations/')) throw new TypeError('synthetic answer lost');
        return undefined;
      });
      const lost = await deleteOne().then(
        () => null,
        (error: unknown) => error,
      );
      expect(cloud.requests((seen) => seen.path.endsWith('/seal')).length).toBeGreaterThan(0);
      const [batch] = session.journal.batches();
      expect(batch?.operations).toMatchObject([{ ...operation, attempted: true }]);
      expect(lost).not.toBeNull();
      expect(creationNotCommitted(lost)).toBe(ending === 'sealed');
    },
  );

  test.each(['sealed', 'unsealed'] as const)(
    'an automatic operation the safety gate refuses before it is sent was not committed when its batch ends %s',
    async (ending) => {
      if (ending === 'unsealed')
        cloud.overrides.push((seen) => {
          if (seen.method === 'POST' && seen.path.endsWith('/seal'))
            throw new TypeError('synthetic seal unanswered');
          return undefined;
        });
      const current = await session.ready();
      const operation = deleteOperation(1);
      gate.enterSettling();
      const refused = await session
        .runAutomatic(current, [{ operation, sourcePath: null }], {
          admit: () => gate.require('remote-document-delete', { relPath: operation.path }),
          content: async () => ({ kind: 'none' }),
        })
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(cloud.requests((seen) => seen.path.endsWith('/seal')).length).toBeGreaterThan(0);
      expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
      expect(refused).not.toBeNull();
      expect(creationNotCommitted(refused)).toBe(true);
    },
  );

  test.each(['sealed', 'unsealed'] as const)(
    'an automatic operation whose request never left the daemon was not committed when its batch ends %s',
    async (ending) => {
      cloud.overrides.push((seen) => {
        if (seen.method !== 'POST') return undefined;
        if (ending === 'unsealed' && seen.path.endsWith('/seal'))
          throw new TypeError('synthetic seal unanswered');
        if (seen.path.includes('/operations/'))
          throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
        return undefined;
      });
      const failure = await deleteOne().then(
        () => null,
        (error: unknown) => error,
      );
      const [batch] = session.journal.batches();
      expect(countOutcomes(batch?.operations ?? [])).toMatchObject({ notAttempted: 1 });
      expect(batch?.operations).toMatchObject([
        ending === 'sealed'
          ? { remote: 'refused', refusalReason: 'batch_sealed', attempted: false }
          : { remote: 'unsent' },
      ]);
      expect(failure).not.toBeNull();
      expect(creationNotCommitted(failure)).toBe(true);
    },
  );

  test('an automatic operation the cloud refused was not committed when its batch then stays unsealed', async () => {
    cloud.refusalReason = 'storage_limit_reached';
    cloud.overrides.push((seen) =>
      seen.method === 'POST' && seen.path.endsWith('/seal')
        ? refusal(503, 'SERVICE_UNAVAILABLE', {})
        : undefined,
    );
    const failure = await deleteOne().then(
      () => null,
      (error: unknown) => error,
    );
    expect(cloud.requests((seen) => seen.path.endsWith('/seal')).length).toBeGreaterThan(0);
    expect(session.journal.unacknowledged()).toMatchObject([
      {
        state: 'open',
        operations: [{ remote: 'refused', refusalReason: 'storage_limit_reached' }],
      },
    ]);
    expect(failure).not.toBeNull();
    expect(creationNotCommitted(failure)).toBe(true);
  });

  test.each(['sealed', 'unsealed'] as const)(
    'an automatic operation the safety gate refuses at its last check before sending was not committed when its batch ends %s',
    async (ending) => {
      if (ending === 'unsealed')
        cloud.overrides.push((seen) => {
          if (seen.method === 'POST' && seen.path.endsWith('/seal'))
            throw new TypeError('synthetic seal unanswered');
          return undefined;
        });
      const current = await session.ready();
      const operation = deleteOperation(1);
      const journal = custody.folderSyncJournalFor(WORKSPACE);
      readCredentials = async () => {
        if (journal.batches().some((batch) => batch.operations.some((op) => op.remote === 'sent')))
          gate.enterSettling();
        return { Cookie: 'session=one' };
      };
      const refused = await session
        .runAutomatic(current, [{ operation, sourcePath: null }], {
          admit: () => gate.require('remote-document-delete', { relPath: operation.path }),
          content: async () => ({ kind: 'none' }),
        })
        .then(
          () => null,
          (error: unknown) => error,
        );
      expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
      expect(refused).not.toBeNull();
      expect(creationNotCommitted(refused)).toBe(true);
    },
  );

  test('an automatic operation the safety gate refuses after a sent attempt was answered unavailable may have been applied', async () => {
    cloud.overrides.push((seen) => {
      if (seen.method === 'POST' && seen.path.endsWith('/seal'))
        throw new TypeError('synthetic seal unanswered');
      if (seen.method !== 'POST' || !seen.path.includes('/operations/')) return undefined;
      gate.enterSettling();
      return refusal(503, 'FOLDER_SYNC_UNAVAILABLE', { cause: 'busy' }, { 'retry-after': '1' });
    });
    const current = await session.ready();
    const operation = deleteOperation(1);
    const refused = await session
      .runAutomatic(current, [{ operation, sourcePath: null }], {
        admit: () => gate.require('remote-document-delete', { relPath: operation.path }),
        content: async () => ({ kind: 'none' }),
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(cloud.requests((seen) => seen.path.includes('/operations/')).length).toBe(1);
    expect(refused).toBeInstanceOf(FolderSyncNotReadyError);
    expect(creationNotCommitted(refused)).toBe(false);
  });

  test.each(['relative', 'absolute', 'outside-absolute', 'outside-relative'] as const)(
    'durable operation source admission preserves containment for %s paths',
    async (mode) => {
      const current = await session.ready();
      const root = gate.rootPath;
      const scope = createFolderScope(root);
      const admitted: string[] = [];
      admitPath = (path) => {
        admitted.push(path);
        if (!mayReadFile(scope, path)) throw new DocumentAdmissionRefused();
      };
      const sourcePath =
        mode === 'relative'
          ? 'source.png'
          : mode === 'absolute'
            ? join(root, 'source.png')
            : mode === 'outside-absolute'
              ? join(base, 'private.png')
              : '../private.png';
      const journal = custody.folderSyncJournalFor(WORKSPACE);
      const operation = deleteOperation();
      const registered = await session.executor.register(
        {
          origin: 'automatic',
          reviewId: 'old-journal',
          reviewRevision: 0,
          safetyGeneration: gate.generation,
          policyVersion: 1,
          operations: [{ operation, sourcePath }],
        },
        current,
      );
      expect(registered.kind).toBe('registered');
      if (registered.kind !== 'registered') throw new Error('fixture registration failed');
      const batch = registered.batch;
      const mark = cloud.seen.length;
      const run = session.executor.run(batch.batchKey, {
        admit: () => gate.require('remote-document-delete'),
        content: async () => ({ kind: 'none' }),
      });
      if (mode.startsWith('outside')) {
        await expect(run).rejects.toBeInstanceOf(DocumentAdmissionRefused);
        expect(cloud.seen.slice(mark)).toEqual([]);
        expect(journal.readBatch(batch.batchKey)?.operations[0]?.remote).toBe('unsent');
      } else {
        await expect(run).resolves.toMatchObject({ kind: 'completed' });
        expect(admitted).toContain('source.png');
        expect(admitted.every((path) => !path.startsWith('/'))).toBe(true);
      }
    },
  );

  test('a sealed reply with a batch status the daemon does not know records every outcome, leaves the batch open and unacknowledged, and holds an update', async () => {
    await session.ready();
    const journal = custody.folderSyncJournalFor(WORKSPACE);
    const manifestHash = `sha256:${'a'.repeat(64)}`;
    const batchId = randomUUID();
    const operations = [deleteOperation(1), deleteOperation(2)];
    const batch = journal.createBatch({
      origin: 'automatic',
      reviewId: 'unknown-status',
      reviewRevision: 0,
      safetyGeneration: gate.generation,
      policyVersion: 1,
      identity: FIRST,
      manifestHash,
      operations: operations.map((operation, index) => ({
        operation,
        operationHash: `sha256:${String(index + 1).repeat(64)}`,
        sourcePath: null,
      })),
    });
    journal.markRegistered(batch.batchKey, batchId, 1);
    journal.markSent(batch.batchKey, 0);
    journal.markSent(batch.batchKey, 1);
    const receipt = {
      item: { kind: 'document' as const, itemId: randomUUID() },
      result: { state: 'tombstone' as const, path: 'notes/1.md', version: 'ofs1.t1' },
      produced: [],
      commitId: 'commit-op-1',
    };
    cloud.overrides.push((seen) => {
      if (seen.method !== 'POST' || !seen.path.endsWith('/seal')) return undefined;
      return Response.json({
        kind: 'detailed',
        id: batchId,
        bindingId: FIRST.bindingId,
        incarnationId: FIRST.incarnationId,
        sequence: 1,
        manifestHash,
        status: 'archived',
        reviewId: 'unknown-status',
        operations: [
          {
            operationId: 'op-1',
            operationKind: 'document_delete',
            operationHash: `sha256:${'1'.repeat(64)}`,
            kind: 'applied',
            receipt,
            cleanup: 'complete',
          },
          {
            operationId: 'op-2',
            operationKind: 'document_delete',
            operationHash: `sha256:${'2'.repeat(64)}`,
            kind: 'refused',
            reason: 'quota_exhausted',
            cleanup: 'none',
          },
        ],
      });
    });

    await expect(session.executor.recover(batch.batchKey)).resolves.toBe('unresolved');

    const read = journal.readBatch(batch.batchKey);
    expect(read).toMatchObject({ state: 'open', summaryDigest: null });
    expect(read?.operations.map((op) => [op.remote, op.refusalReason])).toEqual([
      ['applied', null],
      ['refused', 'quota_exhausted'],
    ]);
    expect(read?.operations[0]?.receipt).toEqual(receipt);
    expect(
      cloud
        .requests((seen) => seen.method === 'POST' && !isRegistration(seen))
        .map((seen) => seen.path.split('/').pop()),
    ).toEqual(['seal']);

    session.holdOutcomeChecking();
    expect(gate.causes('protocol-upgrade-required').map((hold) => hold.detail)).toEqual([
      { source: 'folder-sync', cause: 'batch-status' },
    ]);
    await expect(session.exclusive(async () => {})).rejects.toBeInstanceOf(FolderSyncNotReadyError);
    expect(journal.readBatch(batch.batchKey)?.state).toBe('open');
    expect(cloud.requests((seen) => seen.path.endsWith('/acknowledge'))).toEqual([]);
  });

  test('retries retained terminal cleanup without presenting a known refusal as an unknown operation', async () => {
    await session.ready();
    const journal = custody.folderSyncJournalFor(WORKSPACE);
    const batch = journal.createBatch({
      origin: 'automatic',
      reviewId: 'cleanup-retry',
      reviewRevision: 0,
      safetyGeneration: 1,
      policyVersion: 1,
      identity: FIRST,
      manifestHash: `sha256:${'a'.repeat(64)}`,
      operations: [
        {
          operation: deleteOperation(1),
          operationHash: `sha256:${'b'.repeat(64)}`,
          sourcePath: null,
        },
      ],
    });
    journal.markRegistered(batch.batchKey, randomUUID(), 1);
    journal.recordOutcome(batch.batchKey, 0, { state: 'refused', reason: 'batch_sealed' });
    journal.markTerminal(batch.batchKey, `sha256:${'c'.repeat(64)}`);
    const recover = vi.spyOn(session.executor, 'recover').mockResolvedValue('resolved');
    vi.useFakeTimers();
    try {
      session.holdOutcomeChecking();
      expect(session.status().pendingOutcomeCount).toBe(0);
      expect(gate.has('outcome-checking')).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(recover).toHaveBeenCalledWith(batch.batchKey, expect.any(Function));
      expect(gate.has('outcome-checking')).toBe(false);
    } finally {
      vi.useRealTimers();
      recover.mockRestore();
    }
  });

  test('a refusal that names the current identity as outdated holds an update and stops negotiating, while one that names an earlier identity only reconnects', async () => {
    expect(await session.ready()).toEqual(FIRST);
    expect(capabilityReads()).toBe(1);

    session.folderSyncRefused({
      kind: 'upgrade-required',
      cause: 'binding-missing',
      binding: null,
    });
    expect(gate.has('protocol-upgrade-required')).toBe(false);
    expect(identityRefusals).toBe(1);
    expect(await session.ready()).toEqual(FIRST);

    session.folderSyncRefused({
      kind: 'upgrade-required',
      cause: 'protocol-unsupported',
      binding: identityHeaderValue(FIRST),
    });
    expect(holdDetail('protocol-upgrade-required')).toEqual({
      source: 'folder-sync',
      cause: 'client-outdated',
      refusal: 'protocol-unsupported',
    });
    expect(identityRefusals).toBe(2);
    const before = cloud.seen.length;
    session.reconnected();
    await expect(session.ready()).rejects.toThrow(FolderSyncNotReadyError);
    await expect(session.ready()).rejects.toMatchObject({ beforeSend: true });
    expect(cloud.seen.length).toBe(before);
  });

  const atCapabilities = (path: string, method: string) =>
    method === 'GET' && path === '/folder-sync/capabilities';
  const atRegistration = (path: string, method: string) => isRegistration({ method, path });
  const negotiationRefusals = [
    ['a 403', () => refusal(403, 'FORBIDDEN', {})],
    [
      'an incompatible protocol',
      () => Response.json({ protocol: 2, operations: FOLDER_SYNC_LISTED_OPERATION_KINDS }),
    ],
  ] as const;

  async function refuseNegotiationThreeTimes(refuse: () => Response): Promise<void> {
    vi.useFakeTimers();
    onTestFinished(() => vi.useRealTimers());
    cloud.overrides.push((seen) => (atCapabilities(seen.path, seen.method) ? refuse() : undefined));
    for (let i = 0; i < 3; i++)
      await expect(session.ready()).rejects.toThrow(FolderSyncNotReadyError);
    expect(capabilityReads()).toBe(3);
  }

  test.each(negotiationRefusals)(
    'ordinary attempts stop repeating negotiation after %s until the pause ends',
    async (_, refuse) => {
      await refuseNegotiationThreeTimes(refuse);
      for (let i = 0; i < 5; i++)
        await expect(session.ready()).rejects.toThrow(FolderSyncNotReadyError);
      expect(capabilityReads()).toBe(3);
      expect(identity.current).toBeNull();
      expect(gate.admit('remote-document-send').kind).toBe('refused');
      cloud.overrides.length = 0;
      await vi.advanceTimersByTimeAsync(7 * 60_000);
      expect(capabilityReads()).toBe(3);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(capabilityReads()).toBe(4);
      expect(await session.ready()).toEqual(FIRST);
    },
  );

  test.each(negotiationRefusals)(
    'after %s three times, a reconnect negotiates once per pause',
    async (_, refuse) => {
      await refuseNegotiationThreeTimes(refuse);
      for (let i = 0; i < 4; i++) {
        session.reconnected();
        await expect(session.ready()).rejects.toThrow(FolderSyncNotReadyError);
      }
      expect(capabilityReads()).toBe(4);
      cloud.overrides.length = 0;
      session.reconnected();
      await expect(session.ready()).rejects.toThrow(FolderSyncNotReadyError);
      expect(capabilityReads()).toBe(4);
      await vi.advanceTimersByTimeAsync(25 * 60_000);
      expect(capabilityReads()).toBe(5);
      expect(await session.ready()).toEqual(FIRST);
    },
  );

  test.each(negotiationRefusals)(
    'after %s three times, a reconnect once Cloud answers negotiates at once',
    async (_, refuse) => {
      await refuseNegotiationThreeTimes(refuse);
      cloud.overrides.length = 0;
      await expect(session.ready()).rejects.toThrow(FolderSyncNotReadyError);
      expect(capabilityReads()).toBe(3);
      session.reconnected();
      expect(await session.ready()).toEqual(FIRST);
      expect(capabilityReads()).toBe(4);
    },
  );

  test('an unfamiliar acknowledgment keeps its hold and reads the batch before any retry', async () => {
    const acknowledgments = () => cloud.requests((seen) => seen.path.endsWith('/acknowledge'));
    cloud.overrides.push((seen) =>
      seen.path.endsWith('/acknowledge') ? Response.json({ kind: 'future' }) : undefined,
    );
    expect(await deleteOne()).toMatchObject({ kind: 'applied' });
    expect(gate.has('protocol-upgrade-required')).toBe(true);
    expect(session.journal.unacknowledged()).toMatchObject([{ state: 'terminal' }]);

    cloud.overrides.push((seen) =>
      seen.method === 'GET' && /\/batches\/[^/]+$/.test(seen.path)
        ? Response.json({ kind: 'future' })
        : undefined,
    );
    await expect(session.exclusive(async () => 'ran')).rejects.toBeInstanceOf(
      FolderSyncNotReadyError,
    );
    expect(gate.has('protocol-upgrade-required')).toBe(true);
    expect(acknowledgments()).toHaveLength(1);

    cloud.overrides.length = 0;
    await expect(session.exclusive(async () => 'ran')).resolves.toBe('ran');
    expect(acknowledgments()).toHaveLength(2);
    expect(session.journal.unacknowledged()).toEqual([]);
    expect(gate.has('protocol-upgrade-required')).toBe(false);
  });

  test('folder work stops resending a failing acknowledgement after three recovery attempts until the pause ends, then the batch acknowledges', async () => {
    vi.useFakeTimers();
    onTestFinished(() => vi.useRealTimers());
    const acknowledgements = () =>
      cloud.requests((seen) => seen.method === 'POST' && seen.path.endsWith('/acknowledge')).length;
    cloud.overrides.push((seen) => {
      if (seen.method === 'POST' && seen.path.endsWith('/acknowledge'))
        throw new TypeError('synthetic acknowledgement unavailable');
      return undefined;
    });
    expect(await deleteOne()).toMatchObject({ kind: 'applied' });
    expect(acknowledgements()).toBe(1);

    for (let i = 0; i < 8; i++)
      await expect(session.exclusive(async () => 'ran')).resolves.toBe('ran');
    expect(acknowledgements()).toBe(4);
    expect(session.journal.unacknowledged()).toMatchObject([{ state: 'terminal' }]);
    await vi.advanceTimersByTimeAsync(7 * 60_000);
    expect(acknowledgements()).toBe(4);

    cloud.overrides.length = 0;
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    await expect(session.exclusive(async () => 'ran')).resolves.toBe('ran');
    expect(session.journal.unacknowledged()).toEqual([]);
    expect(acknowledgements()).toBe(5);
  });

  test('repeated local settlement errors during recovery keep the fast retry and never start the Cloud pause', async () => {
    vi.useFakeTimers();
    onTestFinished(() => vi.useRealTimers());
    const operation = deleteOperation(1);
    const registered = await session.executor.register(
      {
        origin: 'automatic',
        reviewId: randomUUID(),
        reviewRevision: 0,
        safetyGeneration: gate.generation,
        policyVersion: 1,
        operations: [{ operation, sourcePath: null }],
      },
      FIRST,
    );
    if (registered.kind !== 'registered') throw new Error('the batch must register');
    const { batchKey } = registered.batch;
    session.journal.recordOutcome(batchKey, 0, {
      state: 'applied',
      receipt: {
        item: { kind: 'document', itemId: randomUUID() },
        result: { state: 'tombstone', path: operation.path, version: 'ofs1.t1' },
        produced: [],
        commitId: randomUUID(),
      },
    });
    session.journal.markTerminal(batchKey, `sha256:${'c'.repeat(64)}`);
    let settlements = 0;
    let settles = false;
    session.automaticLocalPhases = async () => {
      settlements += 1;
      if (!settles) throw new Error('synthetic custody write failure');
      return 'done';
    };

    expect(await session.ready()).toEqual(FIRST);
    for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(60_000);
    expect(settlements).toBe(4);
    expect(cloud.requests((seen) => seen.path.endsWith('/acknowledge'))).toEqual([]);

    settles = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settlements).toBe(5);
    expect(session.journal.unacknowledged()).toEqual([]);
  });

  test('a reconnect inside the Retry-After of the third refused negotiation keeps its early check until the Retry-After ends', async () => {
    vi.useFakeTimers();
    onTestFinished(() => vi.useRealTimers());
    let refusals = 0;
    cloud.overrides.push((seen) => {
      if (!atCapabilities(seen.path, seen.method)) return undefined;
      refusals += 1;
      return refusals < 3
        ? refusal(403, 'FORBIDDEN', {})
        : refusal(429, 'BRAIN_BUSY', {}, { 'retry-after': '30' });
    });
    for (let i = 0; i < 3; i++)
      await expect(session.ready()).rejects.toThrow(FolderSyncNotReadyError);
    expect(capabilityReads()).toBe(3);
    cloud.overrides.length = 0;

    session.reconnected();
    await expect(session.ready()).rejects.toThrow(FolderSyncNotReadyError);
    expect(capabilityReads()).toBe(3);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(capabilityReads()).toBe(4);
    expect(await session.ready()).toEqual(FIRST);
  });

  test('a reconnect whose recovery Cloud answers ends the pause even when local settlement still fails', async () => {
    vi.useFakeTimers();
    onTestFinished(() => vi.useRealTimers());
    const acknowledgements = () =>
      cloud.requests((seen) => seen.method === 'POST' && seen.path.endsWith('/acknowledge')).length;
    let acknowledgementsFail = true;
    cloud.overrides.push((seen) => {
      if (acknowledgementsFail && seen.method === 'POST' && seen.path.endsWith('/acknowledge'))
        throw new TypeError('synthetic acknowledgement unavailable');
      return undefined;
    });
    expect(await deleteOne()).toMatchObject({ kind: 'applied' });
    const operation = deleteOperation(2);
    const registered = await session.executor.register(
      {
        origin: 'automatic',
        reviewId: randomUUID(),
        reviewRevision: 0,
        safetyGeneration: gate.generation,
        policyVersion: 1,
        operations: [{ operation, sourcePath: null }],
      },
      FIRST,
    );
    if (registered.kind !== 'registered') throw new Error('the batch must register');
    session.journal.recordOutcome(registered.batch.batchKey, 0, {
      state: 'applied',
      receipt: {
        item: { kind: 'document', itemId: randomUUID() },
        result: { state: 'tombstone', path: operation.path, version: 'ofs1.t2' },
        produced: [],
        commitId: randomUUID(),
      },
    });
    session.journal.markTerminal(registered.batch.batchKey, `sha256:${'c'.repeat(64)}`);
    let settles = false;
    let settlements = 0;
    session.automaticLocalPhases = async () => {
      settlements += 1;
      if (!settles) throw new Error('synthetic custody write failure');
      return 'done';
    };
    for (let i = 0; i < 3; i++)
      await expect(session.exclusive(async () => 'ran')).resolves.toBe('ran');
    expect(acknowledgements()).toBe(4);

    acknowledgementsFail = false;
    const settlementsBefore = settlements;
    session.reconnected();
    await vi.waitFor(() => {
      expect(session.journal.unacknowledged()).toHaveLength(1);
      expect(settlements).toBeGreaterThan(settlementsBefore);
    });
    expect(acknowledgements()).toBe(5);

    settles = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(session.journal.unacknowledged()).toEqual([]);
  });

  test('folder work stops resending a failing staged-upload discard after three recovery attempts until the pause ends', async () => {
    vi.useFakeTimers();
    onTestFinished(() => vi.useRealTimers());
    expect(await session.ready()).toEqual(FIRST);
    const batch = session.journal.createBatch({
      origin: 'automatic',
      reviewId: 'discard-pause',
      reviewRevision: 0,
      safetyGeneration: 1,
      policyVersion: 1,
      identity: FIRST,
      manifestHash: `sha256:${'a'.repeat(64)}`,
      operations: [
        {
          operation: deleteOperation(1),
          operationHash: `sha256:${'b'.repeat(64)}`,
          sourcePath: null,
        },
      ],
    });
    session.journal.markRegistered(batch.batchKey, randomUUID(), 1);
    session.journal.attachUpload(batch.batchKey, 0, 'staged-upload', 1);
    session.journal.recordOutcome(batch.batchKey, 0, { state: 'refused', reason: 'batch_sealed' });
    session.journal.markTerminal(batch.batchKey, `sha256:${'c'.repeat(64)}`);
    const discards = () =>
      cloud.requests((seen) => seen.method === 'DELETE' && seen.path.endsWith('/staged-upload'))
        .length;
    cloud.overrides.push((seen) => {
      if (seen.method === 'DELETE' && seen.path.endsWith('/staged-upload'))
        throw new TypeError('synthetic upload discard unavailable');
      return undefined;
    });

    for (let i = 0; i < 8; i++)
      await expect(session.exclusive(async () => 'ran')).resolves.toBe('ran');
    expect(discards()).toBe(3);
    await vi.advanceTimersByTimeAsync(7 * 60_000);
    expect(discards()).toBe(3);
    expect(session.journal.readBatch(batch.batchKey)?.state).toBe('terminal');
  });

  test('a retry waiting behind folder work whose recovery starts the pause sends nothing once it runs', async () => {
    vi.useFakeTimers();
    onTestFinished(() => vi.useRealTimers());
    const acknowledgements = () =>
      cloud.requests((seen) => seen.method === 'POST' && seen.path.endsWith('/acknowledge')).length;
    let held: PromiseWithResolvers<void> | null = null;
    cloud.overrides.push(async (seen) => {
      if (seen.method !== 'POST' || !seen.path.endsWith('/acknowledge')) return undefined;
      if (held !== null) await held.promise;
      throw new TypeError('synthetic acknowledgement unavailable');
    });
    expect(await deleteOne()).toMatchObject({ kind: 'applied' });
    for (let i = 0; i < 2; i++)
      await expect(session.exclusive(async () => 'ran')).resolves.toBe('ran');
    expect(acknowledgements()).toBe(3);

    const ackHeld = Promise.withResolvers<void>();
    held = ackHeld;
    const work = Promise.withResolvers<void>();
    const holder = session.exclusive(() => work.promise);
    try {
      await vi.waitFor(() => expect(acknowledgements()).toBe(4));
      session.reconnected();
    } finally {
      held = null;
      ackHeld.resolve();
      work.resolve();
    }
    await holder;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(acknowledgements()).toBe(4);
  });

  async function pauseBehindBusyRegistration() {
    const acknowledgements = () =>
      cloud.requests((seen) => seen.method === 'POST' && seen.path.endsWith('/acknowledge')).length;
    cloud.overrides.push((seen) => {
      if (seen.method === 'POST' && seen.path.endsWith('/acknowledge'))
        throw new TypeError('synthetic acknowledgement unavailable');
      return undefined;
    });
    expect(await deleteOne()).toMatchObject({ kind: 'applied' });
    for (let i = 0; i < 3; i++)
      await expect(session.exclusive(async () => 'ran')).resolves.toBe('ran');
    expect(acknowledgements()).toBe(4);
    const busy = (seen: Pick<Seen, 'method' | 'path'>) =>
      seen.method === 'POST' && seen.path.endsWith('/batches')
        ? refusal(429, 'BRAIN_BUSY', {}, { 'retry-after': '120' })
        : undefined;
    cloud.overrides.unshift(busy);
    await expect(deleteOne(2)).rejects.toThrow(FolderSyncNotReadyError);
    cloud.overrides.splice(cloud.overrides.indexOf(busy), 1);
    return acknowledgements;
  }

  test('a reconnect inside a batch Retry-After during the pause runs its early check when the Retry-After ends', async () => {
    vi.useFakeTimers();
    onTestFinished(() => vi.useRealTimers());
    const acknowledgements = await pauseBehindBusyRegistration();

    session.reconnected();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(acknowledgements()).toBe(4);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(acknowledgements()).toBeGreaterThan(4);
  });

  test('a reconnect whose negotiation Cloud answers ends the pause even when a batch Retry-After holds recovery back', async () => {
    vi.useFakeTimers();
    onTestFinished(() => vi.useRealTimers());
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const digests: Promise<ArrayBuffer>[] = [];
    const digesting = vi.spyOn(crypto.subtle, 'digest').mockImplementation((algorithm, data) => {
      const pending = digest(algorithm, data);
      digests.push(pending);
      return pending;
    });
    onTestFinished(() => digesting.mockRestore());
    const acknowledgements = await pauseBehindBusyRegistration();
    session.cloudRefused({ kind: 'not-supported', operations: [] });
    const reads = capabilityReads();

    session.reconnected();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(capabilityReads()).toBe(reads + 1);
    expect(acknowledgements()).toBe(4);
    const budgetEnds = Date.now() + 300_000;
    while (acknowledgements() < 8 && Date.now() < budgetEnds) {
      await Promise.allSettled(digests);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(acknowledgements()).toBeGreaterThanOrEqual(8);
  });

  test.each([
    ['forbids', 'capabilities', atCapabilities, () => refusal(403, 'FORBIDDEN', {})],
    ['forbids', 'registration', atRegistration, () => refusal(403, 'FORBIDDEN', {})],
    ['hides the brain', 'capabilities', atCapabilities, brainNotFound],
    ['hides the brain', 'registration', atRegistration, brainNotFound],
  ] as const)(
    'a first start the cloud %s at %s reports the refusal on the same hold as the missing registration',
    async (_answer, _stage, matches, answer) => {
      cloud.overrides.push((seen) => (matches(seen.path, seen.method) ? answer() : undefined));

      await session.start();

      expect(identity.current).toBeNull();
      expect(gate.status.holds.map((hold) => hold.kind)).toEqual(['access-unavailable']);
      expect(
        gate.status.holds.flatMap((hold) => hold.causes.map((cause) => cause.detail.cause)).sort(),
      ).toEqual(['folder-sync-forbidden', 'folder-sync-unregistered']);
    },
  );

  test.each([
    [
      'cannot reach',
      () => {
        throw new TypeError('fetch failed');
      },
    ],
    ['answers unavailable', () => new Response('offline', { status: 503 })],
  ] as const)(
    'a first start whose capabilities request the cloud %s keeps the folder held on the missing registration, so nothing syncs before the cloud registers it',
    async (_answer, answer) => {
      cloud.overrides.push((seen) =>
        atCapabilities(seen.path, seen.method) ? answer() : undefined,
      );

      await session.start();

      expect(cloud.seen.some((seen) => atCapabilities(seen.path, seen.method))).toBe(true);
      expect(identity.current).toBeNull();
      expect(gate.status.holds.map((hold) => hold.kind)).toEqual(['access-unavailable']);
      expect(gate.admit('remote-document-send').kind).toBe('refused');
      expect(gate.admit('local-landing').kind).toBe('refused');
    },
  );

  test.each([
    ['capabilities', atCapabilities],
    ['registration', atRegistration],
  ] as const)(
    'a first start whose %s the cloud refuses with a code this version does not know waits on the missing registration instead of asking for an update, and syncs once the cloud accepts it',
    async (_stage, matches) => {
      let refused = false;
      cloud.overrides.push((seen) => {
        if (refused || !matches(seen.path, seen.method)) return undefined;
        refused = true;
        return refusal(409, 'FOLDER_SYNC_NEW_REFUSAL', {});
      });

      await session.start();

      expect(refused).toBe(true);
      expect(identity.current).toBeNull();
      expect(
        gate.status.holds.flatMap((hold) =>
          hold.causes.map((cause) => `${hold.kind} ${String(cause.detail.cause)}`),
        ),
      ).toEqual(['access-unavailable folder-sync-unregistered']);

      expect(await session.ready()).toEqual(FIRST);
      expect(gate.status.holds.map((hold) => hold.kind)).toEqual([]);
    },
  );

  test('a binding the cloud no longer accepts registers again and adopts the new binding, never asking for an update', async () => {
    cloud.bindings.push(SECOND);
    expect(await session.ready()).toEqual(FIRST);
    session.reconnected();
    expect(await session.ready()).toEqual(FIRST);
    session.folderSyncRefused({
      kind: 'binding-not-current',
      cause: 'binding-not-found',
      binding: identityHeaderValue(FIRST),
    });
    expect(identityRefusals).toBe(1);
    expect(await session.ready()).toEqual(SECOND);
    expect(custody.folderSyncJournalFor(WORKSPACE).readBinding()?.identity).toEqual(SECOND);
    expect(gate.holds()).toEqual([]);
    expect(capabilityReads()).toBe(2);
  });

  test('a review approval whose binding the cloud replaces while it holds the session settles without retiring the held save and lets the session stop', async () => {
    cloud.bindings.push(SECOND);
    const replacedRefusal = () =>
      refusal(409, 'FOLDER_SYNC_BINDING_NOT_CURRENT', {
        folderSyncRefusal: 'stale_incarnation',
        committed: false,
      });
    let acknowledgements: 'dropped' | 'replaced' = 'dropped';
    let replaced = false;
    const { promise: capabilitiesHeld, resolve: releaseCapabilities } =
      Promise.withResolvers<void>();
    onTestFinished(() => releaseCapabilities());
    cloud.overrides.push(async (seen) => {
      if (seen.method === 'POST' && seen.path.endsWith('/acknowledge')) {
        if (acknowledgements === 'dropped')
          throw new TypeError('synthetic acknowledgement reply lost');
        replaced = true;
        return replacedRefusal();
      }
      if (replaced && seen.path === '/folder-sync/capabilities') {
        await capabilitiesHeld;
        return undefined;
      }
      if (replaced && seen.path.startsWith(`/folder-sync/bindings/${FIRST.bindingId}/`))
        return replacedRefusal();
      return undefined;
    });
    expect(await deleteOne()).toMatchObject({ kind: 'applied' });
    expect(session.journal.unacknowledged()).toMatchObject([{ state: 'terminal' }]);
    const folder = join(base, 'folder');
    writeFileSync(join(folder, 'notes.md'), '# Local\n');
    const item = { kind: 'document' as const, itemId: randomUUID() };
    const theirs = '# Cloud\n';
    const staging = vi.spyOn(session.api, 'snapshot').mockImplementation(async (_id, subjects) => ({
      entries: subjects.map((subject, index) => ({
        index,
        subject,
        kind: 'document' as const,
        item,
        path: 'notes.md',
        version: 'ofs1.cloud',
        parent: { kind: 'root' as const },
        pathVersion: 'ofs1.path',
        content: {
          source: theirs,
          digest: `sha256:${createHash('sha256').update(theirs).digest('hex')}`,
          length: Buffer.byteLength(theirs),
        },
      })),
      dependencies: [],
    }));
    const retirePublication = vi.fn(async () => null);
    let seq = 0;
    const held = new HeldConflicts(
      {
        custody,
        workspaceId: WORKSPACE,
        boundFolder: folder,
        gate,
        logger: silent,
        conflictSides: async () => ({
          docId: 'notes',
          documentPath: 'notes',
          relPath: 'notes.md',
          revision: 'rev-1',
          ours: '# Local\n',
          oursPresent: true,
          theirs,
          theirsPresent: true,
        }),
        conflictOpen: () => true,
        reviewCommandRunning: () => false,
        readCloudDoc: async () => null,
        freeCopyPath: async () => null,
        preserveDisplaced: async () => {},
        retirePublication,
        noteOwnLanding: () => {},
        noteOwnRemoval: () => {},
        noteOwnDirectory: () => {},
        dropBinding: () => {},
        nextSeq: () => ++seq,
        retireOutgoing: () => {},
        resolved: () => {},
        cloudMovedSince: () => false,
        remoteApplied: () => true,
        remoteWrote: () => true,
      },
      session,
    );
    gate.raise('bulk-review-required', { cause: 'test' });
    expect(
      await held.stage({
        bindingId: gate.bindingId ?? '',
        generation: gate.generation,
        conflictId: 'notes',
        conflictRevision: 'rev-1',
        strategy: 'cloud',
      }),
    ).toMatchObject({ ok: true });
    const key = { workspaceId: WORKSPACE, docId: 'notes' };
    custody.writePublication(key, {
      version: 2,
      id: randomUUID(),
      seq: 2,
      relPath: 'notes.md',
      accountedBytes: new TextEncoder().encode('# Saved\n'),
      incomingBytes: new TextEncoder().encode(theirs),
      displacedBytes: null,
      localBytes: new TextEncoder().encode('# Saved\n'),
      stagedIdentity: 'staged-identity',
      publicationSucceeded: true,
      acknowledgedDestination: null,
      displacedIdentity: null,
      sourceRemoval: null,
      phase: 'held',
      holdReason: 'recovery-required',
    });
    const content = await held.content();
    expect(content.operations).toEqual([]);
    const snapshot = buildReviewSnapshot({
      reviewId: randomUUID(),
      sequence: 1,
      bindingId: gate.bindingId ?? '',
      safetyGeneration: gate.generation,
      coveragePolicyRevision: '1',
      rootIdentity: 'root',
      createdAtMs: Date.now(),
      operations: content.operations,
      stagedChoices: content.choices,
      localEffects: content.effects,
    });
    staging.mockRestore();
    acknowledgements = 'replaced';
    let witnessReached = false;
    const prepare = HeldConflicts.prototype.prepare;
    vi.spyOn(held, 'prepare').mockImplementation(async (...args) => {
      witnessReached = true;
      releaseCapabilities();
      return prepare.apply(held, args);
    });
    const runner = new FolderSyncBatchRunner({
      channel: 'desktop_daemon',
      assertAdmitted: () => {},
      session,
      boundFolder: folder,
      serverUrl: BRAIN_URL,
      fetch: cloud.fetch,
      logger: silent,
      local: {
        documentBase: () => null,
        assetBase: () => null,
        assetCreateApplied: () => {},
        settle: async () => 'not-required' as const,
      },
      conflicts: () => held,
    });
    let settled = false;
    const approval = runner
      .run({ snapshot, bindingId: snapshot.bindingId, safetyGeneration: gate.generation })
      .finally(() => {
        settled = true;
      });
    await expect.poll(() => witnessReached, { timeout: 10_000 }).toBe(true);
    expect(replaced).toBe(true);
    await expect.poll(() => identity.current, { timeout: 10_000 }).toEqual(SECOND);
    await expect.poll(() => settled, { timeout: 10_000 }).toBe(true);
    expect(await approval).not.toMatchObject({ kind: 'applied' });
    expect(retirePublication).not.toHaveBeenCalled();
    expect(custody.readPublication(key)).not.toBeNull();
    let stopped = false;
    void session.stop().then(() => {
      stopped = true;
    });
    await expect.poll(() => stopped, { timeout: 10_000 }).toBe(true);
  });

  test('a cloud that registers the very binding it just refused holds state repair instead of looping', async () => {
    expect(await session.ready()).toEqual(FIRST);
    session.folderSyncRefused({
      kind: 'binding-not-current',
      cause: 'stale-incarnation',
      binding: identityHeaderValue(FIRST),
    });
    await expect(session.ready()).rejects.toThrow('binding-not-current');
    expect(holdDetail('state-repair-needed')).toEqual({ cause: 'binding-not-current' });
    expect(gate.has('protocol-upgrade-required')).toBe(false);
    const before = cloud.seen.length;
    session.reconnected();
    await expect(session.ready()).rejects.toThrow(FolderSyncNotReadyError);
    expect(cloud.seen.length).toBe(before);

    await session.stop();
    session = new FolderSyncSession({
      serverUrl: BRAIN_URL,
      transport,
      identity,
      journal: custody.folderSyncJournalFor(WORKSPACE),
      gate,
      logger: silent,
      retryDelaysMs: [60_000],
      assertAdmitted: (path) => admitPath(path),
      sleep: async () => {},
    });
    expect(await session.ready()).toEqual(FIRST);
    expect(gate.has('state-repair-needed')).toBe(false);
  });

  function bindingReply(seen: Seen, status: string): Response {
    return Response.json(
      {
        ...wireBinding(FIRST),
        clientBindingId: String(seen.body?.clientBindingId),
        status,
      },
      { status: 201 },
    );
  }

  test('a binding status the daemon does not know holds an update without halting, and a later active binding negotiates', async () => {
    let suspended = true;
    cloud.overrides.push((seen) =>
      suspended && isRegistration(seen) ? bindingReply(seen, 'suspended') : undefined,
    );
    await expect(session.ready()).rejects.toBeInstanceOf(FolderSyncNotReadyError);
    expect(holdDetail('protocol-upgrade-required')).toEqual({
      source: 'folder-sync',
      cause: 'binding-status',
    });
    expect(gate.has('state-repair-needed')).toBe(false);
    expect(identityRefusals).toBe(0);

    suspended = false;
    expect(await session.ready()).toEqual(FIRST);
    expect(gate.has('protocol-upgrade-required')).toBe(false);
  });

  test('after a restart that keeps the binding-status hold, the daemon logs the binding status it does not know once, not on every retry', async () => {
    cloud.overrides.push((seen) =>
      isRegistration(seen) ? bindingReply(seen, 'suspended') : undefined,
    );
    await expect(session.ready()).rejects.toBeInstanceOf(FolderSyncNotReadyError);
    await session.stop();
    gate.dispose();
    gate = BindingSafetyGate.load({
      store: custody.safetyFor(WORKSPACE),
      folder: join(base, 'folder'),
      identity: { serverUrl: BRAIN_URL, workspaceId: WORKSPACE, principalId: 'u1' },
      logger: silent,
    });
    gate.finishChecking();
    expect(holdDetail('protocol-upgrade-required')).toEqual({
      source: 'folder-sync',
      cause: 'binding-status',
    });
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    session = new FolderSyncSession({
      serverUrl: BRAIN_URL,
      transport,
      identity,
      journal: custody.folderSyncJournalFor(WORKSPACE),
      gate,
      logger,
      retryDelaysMs: [60_000],
      assertAdmitted: (path) => admitPath(path),
      sleep: async () => {},
    });
    const bindingReads = () => cloud.requests(isRegistration).length;
    const readsBefore = bindingReads();

    await expect(session.ready()).rejects.toBeInstanceOf(FolderSyncNotReadyError);
    await expect(session.ready()).rejects.toBeInstanceOf(FolderSyncNotReadyError);

    expect(bindingReads() - readsBefore).toBe(2);
    expect(logger.error.mock.calls.filter(([fields]) => fields?.status === 'suspended')).toEqual([
      [{ bindingId: FIRST.bindingId, status: 'suspended' }, expect.any(String)],
    ]);
  });

  test.each(['registered before', 'never registered'] as const)(
    'a binding status the daemon does not know while following a replacement keeps the saved registration when the folder was %s',
    async (history) => {
      const journal = custody.folderSyncJournalFor(WORKSPACE);
      journal.ensureClientBindingId();
      if (history === 'registered before') journal.writeIdentity(FIRST);
      journal.writeReplacement({ ...SECOND, stateDir: join(base, 'previous'), workspaceId: 'w0' });
      const saved = journal.readBinding();
      cloud.overrides.push((seen) => {
        if (isRegistration(seen)) return bindingReply(seen, 'suspended');
        if (
          seen.method === 'POST' &&
          seen.path === `/folder-sync/bindings/${SECOND.bindingId}/replace`
        )
          return Response.json({
            replaced: {
              ...wireBinding(SECOND),
              clientBindingId: `ok-daemon-${randomUUID()}`,
              status: 'revoked',
            },
            binding: {
              ...wireBinding(FIRST),
              clientBindingId: saved?.clientBindingId,
              status: 'suspended',
            },
          });
        return undefined;
      });

      await expect(session.ready()).rejects.toBeInstanceOf(FolderSyncNotReadyError);

      expect(journal.readBinding()).toEqual(saved);
      expect(holdDetail('protocol-upgrade-required')).toEqual({
        source: 'folder-sync',
        cause: 'binding-status',
      });
      expect(gate.has('state-repair-needed')).toBe(false);
    },
  );

  test('a revoked binding holds state repair and stops asking the cloud', async () => {
    expect(await session.ready()).toEqual(FIRST);
    cloud.overrides.push((seen) =>
      isRegistration(seen) ? refusal(409, 'FOLDER_SYNC_BINDING_REVOKED', {}) : undefined,
    );
    session.folderSyncRefused({
      kind: 'binding-not-current',
      cause: 'binding-revoked',
      binding: identityHeaderValue(FIRST),
    });
    await expect(session.ready()).rejects.toThrow('binding-revoked');
    expect(holdDetail('state-repair-needed')).toEqual({ cause: 'binding-revoked' });
    expect(gate.has('protocol-upgrade-required')).toBe(false);
    const before = cloud.seen.length;
    session.reconnected();
    await expect(session.ready()).rejects.toThrow(FolderSyncNotReadyError);
    expect(cloud.seen.length).toBe(before);
  });

  test('a 409 upgrade_required on any route reaches the session through the transport with the identity it carried', async () => {
    expect(await session.ready()).toEqual(FIRST);
    cloud.overrides.push((seen) =>
      seen.path.endsWith('/uploads')
        ? refusal(409, 'CONFLICT', {
            reason: 'upgrade_required',
            folderSyncRefusal: 'binding_malformed',
            committed: false,
          })
        : undefined,
    );
    const answer = await transport.fetch(`${BRAIN_URL}/v1/brains/${BRAIN_ID}/uploads`, {
      method: 'POST',
    });
    expect(answer.status).toBe(409);
    expect(holdDetail('protocol-upgrade-required')).toEqual({
      source: 'folder-sync',
      cause: 'client-outdated',
      refusal: 'binding-malformed',
    });
  });

  test('a capabilities reply naming a protocol the daemon does not speak holds an update and registers no binding', async () => {
    cloud.overrides.push((seen) =>
      seen.path === '/folder-sync/capabilities'
        ? Response.json({ protocol: 2, operations: FOLDER_SYNC_LISTED_OPERATION_KINDS })
        : undefined,
    );

    await expect(session.ready()).rejects.toThrow(FolderSyncNotReadyError);

    expect(gate.has('protocol-upgrade-required')).toBe(true);
    expect(cloud.requests((seen) => seen.path.startsWith('/folder-sync/bindings'))).toEqual([]);
  });

  test.each([
    ['a reply the daemon cannot read', () => Response.json({ protocol: 'one', operations: 'all' })],
    ['no capabilities route', () => new Response('Not Found', { status: 404 })],
    ['a request it rejects as invalid', () => refusal(400, 'FOLDER_SYNC_NEW_REQUEST_SHAPE', {})],
  ])(
    'a cloud that answers capabilities with %s holds an update and registers no binding',
    async (_answer, answer) => {
      cloud.overrides.push((seen) =>
        seen.path === '/folder-sync/capabilities' ? answer() : undefined,
      );

      await expect(session.ready()).rejects.toThrow(FolderSyncNotReadyError);

      expect(holdDetail('protocol-upgrade-required')).toEqual({
        source: 'folder-sync',
        cause: 'capabilities',
      });
      expect(cloud.requests((seen) => seen.path.startsWith('/folder-sync/bindings'))).toEqual([]);
    },
  );

  test('a capabilities reply that also lists an operation variant the daemon does not know still negotiates', async () => {
    cloud.offered = [...FOLDER_SYNC_LISTED_OPERATION_KINDS, 'folder-rename'];
    expect(await session.ready()).toEqual(FIRST);
    expect(capabilityReads()).toBe(1);
    expect(gate.has('protocol-upgrade-required')).toBe(false);
  });

  test('a client-outdated answer while negotiating holds an update and does not retry', async () => {
    cloud.overrides.push((seen) =>
      seen.path === '/folder-sync/capabilities'
        ? refusal(409, 'CONFLICT', {
            reason: 'client-outdated',
            minAppVersion: '9.0.0',
            appVersion: '1.0.0',
          })
        : undefined,
    );
    await expect(session.ready()).rejects.toThrow(FolderSyncNotReadyError);
    expect(holdDetail('protocol-upgrade-required')).toEqual({
      source: 'folder-sync',
      cause: 'client-outdated',
      refusal: 'client-outdated',
    });
    await expect(session.ready()).rejects.toThrow(FolderSyncNotReadyError);
    expect(capabilityReads()).toBe(1);
  });

  test('after a restart that keeps the update hold, a fresh client-outdated answer reports status though the hold is unchanged', async () => {
    cloud.overrides.push((seen) =>
      seen.path === '/folder-sync/capabilities'
        ? refusal(409, 'CONFLICT', {
            reason: 'client-outdated',
            minAppVersion: '9.0.0',
            appVersion: '1.0.0',
          })
        : undefined,
    );
    await expect(session.ready()).rejects.toThrow(FolderSyncNotReadyError);
    await session.stop();
    gate.dispose();
    gate = BindingSafetyGate.load({
      store: custody.safetyFor(WORKSPACE),
      folder: join(base, 'folder'),
      identity: { serverUrl: BRAIN_URL, workspaceId: WORKSPACE, principalId: 'u1' },
      logger: silent,
    });
    gate.finishChecking();
    const persisted = gate.status.holds;
    expect(persisted).toEqual([
      expect.objectContaining({
        kind: 'protocol-upgrade-required',
        detail: { source: 'folder-sync', cause: 'client-outdated', refusal: 'client-outdated' },
      }),
    ]);
    const gateChanges = vi.fn();
    onTestFinished(gate.onChange(gateChanges));
    const statusReports = vi.fn();
    session = new FolderSyncSession({
      serverUrl: BRAIN_URL,
      transport,
      identity,
      journal: custody.folderSyncJournalFor(WORKSPACE),
      gate,
      logger: silent,
      retryDelaysMs: [60_000],
      assertAdmitted: (path) => admitPath(path),
      sleep: async () => {},
      onStatus: statusReports,
    });
    expect(session.clientOutdated).toBe(false);

    await expect(session.ready()).rejects.toThrow(FolderSyncNotReadyError);

    expect(gate.status.holds).toEqual(persisted);
    expect(gateChanges).not.toHaveBeenCalled();
    expect(session.clientOutdated).toBe(true);
    await vi.waitFor(() => expect(statusReports).toHaveBeenCalled());
  });

  test('a review checked while an update stops folder sync asks for the update instead of a retry', async () => {
    cloud.overrides.push((seen) =>
      seen.path === '/folder-sync/capabilities'
        ? refusal(409, 'CONFLICT', {
            reason: 'client-outdated',
            minAppVersion: '9.0.0',
            appVersion: '1.0.0',
          })
        : undefined,
    );
    const halted = await session.ready().catch((error: unknown) => error);
    expect(gate.has('protocol-upgrade-required')).toBe(true);
    expect(halted).toBeInstanceOf(FolderSyncNotReadyError);
    expect(reviewCheckFailureCode(halted)).toBe('client-update-required');
  });

  const belowMinimum = () =>
    refusal(409, 'CONFLICT', {
      reason: 'client-outdated',
      minAppVersion: '9.0.0',
      appVersion: '1.0.0',
    });

  test.each([
    ['an access refusal', () => refusal(403, 'FORBIDDEN', {})],
    ['a brain the account cannot see', brainNotFound],
  ] as const)(
    'an automatic delete answered with %s is never settled and keeps its journal entry',
    async (_answer, answer) => {
      cloud.overrides.push((seen) =>
        seen.method === 'POST' && seen.path.includes('/operations/') ? answer() : undefined,
      );
      const failing = deleteOne();
      await expect(failing).rejects.toBeInstanceOf(FolderSyncOperationFailedError);
      await expect(failing).rejects.toMatchObject({ stop: { kind: 'failed' } });
      expect(gate.has('protocol-upgrade-required')).toBe(false);
      expect(
        session.journal.batches().flatMap((entry) => entry.operations.map((op) => op.remote)),
      ).toEqual(['refused']);
    },
  );

  test('an automatic operation the cloud refuses for a reason it knows returns the refusal', async () => {
    cloud.refusalReason = 'stale_version';
    await expect(deleteOne()).resolves.toMatchObject({ kind: 'refused', reason: 'stale_version' });
    expect(gate.has('protocol-upgrade-required')).toBe(false);
  });

  test('an automatic operation the cloud refuses for a reason this version does not know holds an update instead of returning a refusal to retry', async () => {
    cloud.refusalReason = 'quota_exhausted';

    const failing = deleteOne();
    await expect(failing).rejects.toBeInstanceOf(FolderSyncOperationFailedError);
    await expect(failing).rejects.toMatchObject({ beforeSend: false });

    expect(holdDetail('protocol-upgrade-required')).toMatchObject({
      source: 'folder-sync',
      cause: 'client-outdated',
    });
    expect(session.journal.unacknowledged()).toEqual([]);
    const before = cloud.seen.length;
    session.reconnected();
    await expect(session.ready()).rejects.toThrow(FolderSyncNotReadyError);
    expect(cloud.seen.length).toBe(before);
  });

  test('a batch the cloud partly applies before refusing an operation for a reason this version does not know keeps the applied page change owed here instead of handing it to the caller', async () => {
    const executed = () =>
      cloud.requests((seen) => seen.method === 'POST' && seen.path.endsWith('/execute')).length;
    cloud.overrides.push(() => {
      if (executed() === 2) cloud.refusalReason = 'quota_exhausted';
      return undefined;
    });
    const current = await session.ready();
    const operations = [deleteOperation(1), deleteOperation(2)];

    await expect(
      session.runAutomatic(
        current,
        operations.map((operation) => ({ operation, sourcePath: null })),
        {
          admit: () => gate.require('remote-document-delete', { relPath: 'notes' }),
          content: async () => ({ kind: 'none' }),
        },
      ),
    ).rejects.toBeInstanceOf(FolderSyncOperationFailedError);

    expect(holdDetail('protocol-upgrade-required')).toMatchObject({ cause: 'client-outdated' });
    expect(
      session.journal
        .unacknowledged()
        .flatMap((batch) => batch.operations)
        .filter((op) => op.remote === 'applied')
        .map((op) => [op.operationId, op.localPhase]),
    ).toEqual([['op-1', 'pending']]);
  });

  const absentAt = (index: number, path: string) => ({
    index,
    subject: { kind: 'path' as const, path },
    kind: 'absent' as const,
    path,
    parent: { kind: 'root' as const },
    pathVersion: `ofs1.absent.${path}`,
  });

  const sha256Of = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;

  function initialPages(...paths: string[]) {
    vi.spyOn(session.api, 'snapshot').mockImplementation(async (_id, subjects) => ({
      entries: subjects.map((subject, index) =>
        absentAt(index, subject.kind === 'path' ? subject.path : ''),
      ),
      dependencies: [],
    }));
    return paths.map((relPath) => ({
      relPath,
      permit: gate.require('remote-document-create', { relPath }),
      prepare: async () => {},
      saveIdentity: (_itemId: string) => {},
    }));
  }

  test('a refused initial create preserves the earlier receipt and leaves the rest unattempted', async () => {
    const pages = initialPages('first.md', 'collision.md', 'next.md');
    cloud.overrides.push((seen) => {
      if (seen.path.endsWith('/operations/op-2/execute'))
        cloud.refusalReason = 'destination_conflict';
      return undefined;
    });

    const outcomes = await new FolderSyncDocuments(session, silent).createInitial(pages);

    expect(outcomes.get('first.md')).toEqual({ kind: 'created', itemId: expect.any(String) });
    expect(outcomes.get('collision.md')).toEqual({ kind: 'exists' });
    expect(outcomes.get('next.md')).toEqual({ kind: 'retry' });
    expect(cloud.batches.size).toBe(1);
    expect(cloud.requests((seen) => seen.path.endsWith('/execute'))).toHaveLength(2);
    expect(session.journal.unacknowledged()).toEqual([]);
  });

  test.each(['confirmed', 'unanswered'] as const)(
    'a lost initial create response preserves previous successes when the seal is %s',
    async (seal) => {
      const pages = initialPages('first.md', 'interrupted.md', 'next.md');
      cloud.overrides.push((seen) => {
        if (seen.path.endsWith('/operations/op-2/execute')) {
          for (const batch of cloud.batches.values()) batch.applied.add('op-2');
          return refusal(504, 'WRITE_OUTCOME_UNKNOWN', {});
        }
        if (seal === 'unanswered' && seen.path.endsWith('/seal')) throw new TypeError('offline');
        return undefined;
      });

      const outcomes = await new FolderSyncDocuments(session, silent).createInitial(pages);

      expect(outcomes.get('first.md')).toEqual({ kind: 'created', itemId: expect.any(String) });
      const interrupted = outcomes.get('interrupted.md');
      if (seal === 'confirmed')
        expect(interrupted).toEqual({ kind: 'created', itemId: expect.any(String) });
      else {
        if (interrupted?.kind !== 'failed') throw new Error('the unconfirmed create should fail');
        expect(creationNotCommitted(interrupted.error)).toBe(false);
      }
      expect(outcomes.get('next.md')).toEqual({ kind: 'retry' });
      expect(cloud.requests((seen) => seen.path.endsWith('/execute'))).toHaveLength(2);
      cloud.overrides.length = 0;
      const recovered: string[] = [];
      session.automaticLocalPhases = async (op) => {
        if (op.operation.kind === 'document_create') recovered.push(op.operation.path);
        return 'done';
      };
      await session.exclusive(async () => {});
      expect(recovered).toEqual(seal === 'confirmed' ? [] : ['interrupted.md']);
      expect(session.journal.unacknowledged()).toEqual([]);
    },
  );

  test('an initial create excluded after registration never executes and keeps the earlier receipt', async () => {
    const pages = initialPages('first.md', 'excluded.md', 'next.md');
    cloud.overrides.push((seen) => {
      if (seen.path.endsWith('/execute')) {
        admitPath = (path) => {
          if (path === 'excluded.md') throw new DocumentAdmissionRefused();
        };
      }
      return undefined;
    });

    const outcomes = await new FolderSyncDocuments(session, silent).createInitial(pages);

    expect(outcomes.get('first.md')).toEqual({ kind: 'created', itemId: expect.any(String) });
    const excluded = outcomes.get('excluded.md');
    if (excluded?.kind !== 'failed') throw new Error('the excluded page should fail');
    expect(excluded.error).toBeInstanceOf(DocumentAdmissionRefused);
    expect(creationNotCommitted(excluded.error)).toBe(true);
    expect(outcomes.get('next.md')).toEqual({ kind: 'retry' });
    expect(cloud.requests((seen) => seen.path.endsWith('/execute'))).toHaveLength(1);
  });

  test('each initial page is prepared right before its own create and unsent pages never are', async () => {
    const steps: string[] = [];
    const pages = initialPages('first.md', 'collision.md', 'next.md').map((page) => ({
      ...page,
      prepare: async () => void steps.push(`prepare ${page.relPath}`),
      saveIdentity: () => void steps.push(`save ${page.relPath}`),
    }));
    cloud.overrides.push((seen) => {
      if (seen.path.endsWith('/execute')) steps.push('execute');
      if (seen.path.endsWith('/acknowledge')) steps.push('acknowledge');
      if (seen.path.endsWith('/operations/op-2/execute'))
        cloud.refusalReason = 'destination_conflict';
      return undefined;
    });

    await new FolderSyncDocuments(session, silent).createInitial(pages);

    expect(steps).toEqual([
      'prepare first.md',
      'execute',
      'prepare collision.md',
      'execute',
      'save first.md',
      'acknowledge',
    ]);
  });

  test('an initial page that cannot be prepared fails as not created and stops the group', async () => {
    const [first, broken, next] = initialPages('first.md', 'broken.md', 'next.md');
    if (first === undefined || broken === undefined || next === undefined)
      throw new Error('three initial pages are expected');
    const cause = new Error('the local file could not be read');

    const outcomes = await new FolderSyncDocuments(session, silent).createInitial([
      first,
      { ...broken, prepare: () => Promise.reject(cause) },
      next,
    ]);

    expect(outcomes.get('first.md')).toEqual({ kind: 'created', itemId: expect.any(String) });
    expect(outcomes.get('broken.md')).toEqual({ kind: 'failed', error: cause });
    expect(creationNotCommitted(cause)).toBe(true);
    expect(outcomes.get('next.md')).toEqual({ kind: 'retry' });
    expect(cloud.requests((seen) => seen.path.endsWith('/execute'))).toHaveLength(1);
  });

  test('an initial page whose identity could not be saved stays uncertain until recovery settles it', async () => {
    const [first, second] = initialPages('first.md', 'second.md');
    if (first === undefined || second === undefined)
      throw new Error('two initial pages are expected');
    const full = new Error('database or disk is full');

    const outcomes = await new FolderSyncDocuments(session, silent).createInitial([
      first,
      {
        ...second,
        saveIdentity: () => {
          throw full;
        },
      },
    ]);

    expect(outcomes.get('first.md')).toEqual({ kind: 'created', itemId: expect.any(String) });
    const unsaved = outcomes.get('second.md');
    if (unsaved?.kind !== 'failed') throw new Error('the unsaved page should fail');
    expect(unsaved.error).toBe(full);
    expect(creationNotCommitted(unsaved.error)).toBe(false);
    expect(gate.has('outcome-checking')).toBe(true);
    expect(cloud.requests((seen) => seen.path.endsWith('/acknowledge'))).toEqual([]);
    const recovered: string[] = [];
    session.automaticLocalPhases = async (op) => {
      if (op.operation.kind === 'document_create') recovered.push(op.operation.path);
      return 'done';
    };
    await session.exclusive(async () => {});
    expect(recovered).toEqual(['second.md']);
    expect(session.journal.unacknowledged()).toEqual([]);
  });

  test('a failed identity save keeps the refusal of the next page and leaves the unsent page ready to retry', async () => {
    const [first, refused, next] = initialPages('first.md', 'refused.md', 'next.md');
    if (first === undefined || refused === undefined || next === undefined)
      throw new Error('three initial pages are expected');
    cloud.overrides.push((seen) => {
      if (seen.path.endsWith('/operations/op-2/execute'))
        cloud.refusalReason = 'destination_conflict';
      return undefined;
    });
    const full = new Error('database or disk is full');

    const outcomes = await new FolderSyncDocuments(session, silent).createInitial([
      {
        ...first,
        saveIdentity: () => {
          throw full;
        },
      },
      refused,
      next,
    ]);

    const unsaved = outcomes.get('first.md');
    if (unsaved?.kind !== 'failed') throw new Error('the unsaved page should fail');
    expect(unsaved.error).toBe(full);
    expect(creationNotCommitted(unsaved.error)).toBe(false);
    expect(outcomes.get('refused.md')).toEqual({ kind: 'exists' });
    expect(outcomes.get('next.md')).toEqual({ kind: 'retry' });
  });

  test('a failed identity save leaves a page excluded before its create marked not created', async () => {
    const [first, excluded] = initialPages('first.md', 'excluded.md');
    if (first === undefined || excluded === undefined)
      throw new Error('two initial pages are expected');
    cloud.overrides.push((seen) => {
      if (seen.path.endsWith('/execute')) {
        admitPath = (path) => {
          if (path === 'excluded.md') throw new DocumentAdmissionRefused();
        };
      }
      return undefined;
    });
    const full = new Error('database or disk is full');

    const outcomes = await new FolderSyncDocuments(session, silent).createInitial([
      {
        ...first,
        saveIdentity: () => {
          throw full;
        },
      },
      excluded,
    ]);

    const unsaved = outcomes.get('first.md');
    if (unsaved?.kind !== 'failed') throw new Error('the unsaved page should fail');
    expect(creationNotCommitted(unsaved.error)).toBe(false);
    const unsent = outcomes.get('excluded.md');
    if (unsent?.kind !== 'failed') throw new Error('the excluded page should fail');
    expect(creationNotCommitted(unsent.error)).toBe(true);
    expect(cloud.requests((seen) => seen.path.endsWith('/execute'))).toHaveLength(1);
  });

  test('a page the cloud refused keeps that refusal when the group cannot be acknowledged', async () => {
    const pages = initialPages('first.md', 'refused.md');
    cloud.overrides.push((seen) => {
      if (seen.path.endsWith('/operations/op-2/execute'))
        cloud.refusalReason = 'permission_changed';
      return undefined;
    });
    const acknowledged = vi.spyOn(session.journal, 'markAcknowledged').mockImplementation(() => {
      throw new Error('database or disk is full');
    });
    onTestFinished(() => acknowledged.mockRestore());

    const outcomes = await new FolderSyncDocuments(session, silent).createInitial(pages);

    expect(acknowledged).toHaveBeenCalled();
    expect(outcomes.get('first.md')).toEqual({ kind: 'created', itemId: expect.any(String) });
    expect(outcomes.get('refused.md')).toEqual({
      kind: 'failed',
      error: new FolderSyncCreateRefusedError('refused.md', 'permission_changed'),
    });
  });

  test.each([1, 2])(
    'applied operations whose receipts never reached the caller are all recovered when hand-over write %i fails',
    async (failing) => {
      const current = await session.ready();
      const markLocalPhase = session.journal.markLocalPhase.bind(session.journal);
      const full = new Error('database or disk is full');
      let writes = 0;
      const marked = vi.spyOn(session.journal, 'markLocalPhase').mockImplementation((...args) => {
        if (args[2] === 'not-required') writes += 1;
        if (writes === failing) throw full;
        markLocalPhase(...args);
      });
      onTestFinished(() => marked.mockRestore());

      await expect(
        session.runAutomatic(
          current,
          [1, 2].map((index) => ({ operation: deleteOperation(index), sourcePath: null })),
          {
            admit: () => gate.require('remote-document-delete', { relPath: 'notes' }),
            content: async () => ({ kind: 'none' }),
          },
        ),
      ).rejects.toBe(full);
      marked.mockRestore();

      const recovered: string[] = [];
      session.automaticLocalPhases = async (op) => {
        recovered.push(op.operationId);
        return 'done';
      };
      await session.exclusive(async () => {});
      expect(recovered).toEqual(['op-1', 'op-2']);
      expect(session.journal.unacknowledged()).toEqual([]);
    },
  );

  test('a local failure after every initial page is confirmed keeps the pages created and settles the group later', async () => {
    const pages = initialPages('first.md', 'second.md');
    const failure = new Error('database or disk is full');
    const acknowledged = vi.spyOn(session.journal, 'markAcknowledged').mockImplementation(() => {
      throw failure;
    });
    onTestFinished(() => acknowledged.mockRestore());
    const warn = vi.spyOn(silent, 'warn');
    onTestFinished(() => warn.mockRestore());

    await session.ready();
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());

    const outcomes = await new FolderSyncDocuments(session, silent).createInitial(pages);

    expect([...outcomes.values()].map((result) => result.kind)).toEqual(['created', 'created']);
    expect(warn).toHaveBeenCalledWith({ err: failure, pages: 2 }, expect.any(String));
    expect(session.journal.unacknowledged()).toHaveLength(1);
    acknowledged.mockRestore();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(session.journal.unacknowledged()).toEqual([]);
  });

  test('a full brain refuses each initial page as a storage refusal that was never created', async () => {
    const pages = initialPages('first.md', 'second.md');
    cloud.overrides.push((seen) =>
      seen.path.endsWith('/batches') ? refusal(507, 'STORAGE_FULL', {}) : undefined,
    );

    const outcomes = await new FolderSyncDocuments(session, silent).createInitial(pages);

    for (const relPath of ['first.md', 'second.md']) {
      const outcome = outcomes.get(relPath);
      if (outcome?.kind !== 'failed') throw new Error(`${relPath} should be refused`);
      expect(outcome.error).toEqual(new FolderSyncCreateRefusedError(relPath, 'storage_full'));
      expect(creationNotCommitted(outcome.error)).toBe(true);
    }
    expect(cloud.requests((seen) => seen.path.endsWith('/execute'))).toEqual([]);
  });

  test('a path taken since the listing and a name Cloud cannot store leave the other page created', async () => {
    const decomposed = 'cafe\u0301.md';
    const pages = initialPages('new.md', 'taken.md', decomposed);
    vi.spyOn(session.api, 'snapshot').mockImplementation(async (_id, subjects) => ({
      entries: subjects.map((subject, index) => {
        const path = subject.kind === 'path' ? subject.path : '';
        return path !== 'taken.md'
          ? absentAt(index, path)
          : {
              ...absentAt(index, path),
              kind: 'document' as const,
              item: { kind: 'document' as const, itemId: randomUUID() },
              version: 'ofs1.theirs',
              content: { source: '# Theirs\n', digest: sha256Of('# Theirs\n'), length: 9 },
            };
      }),
      dependencies: [],
    }));

    const outcomes = await new FolderSyncDocuments(session, silent).createInitial(pages);

    expect(outcomes.get('new.md')).toEqual({ kind: 'created', itemId: expect.any(String) });
    expect(outcomes.get('taken.md')).toEqual({ kind: 'exists' });
    expect(outcomes.get(decomposed)).toEqual({ kind: 'retry' });
  });

  test('a throttled initial create waits and resends only that page in the same batch', async () => {
    const pages = initialPages('first.md', 'limited.md', 'next.md');
    let limited = false;
    cloud.overrides.push((seen) => {
      if (limited || !seen.path.endsWith('/operations/op-2/execute')) return undefined;
      limited = true;
      return refusal(429, 'TOO_MANY_REQUESTS', {}, { 'retry-after': '2' });
    });

    const outcomes = await new FolderSyncDocuments(session, silent).createInitial(pages);

    expect(sleeps).toEqual([2000]);
    expect([...outcomes.values()].map((result) => result.kind)).toEqual([
      'created',
      'created',
      'created',
    ]);
    const attempts = cloud.requests((seen) => seen.path.endsWith('/execute'));
    expect(attempts).toHaveLength(4);
    expect(attempts[2]).toEqual(attempts[1]);
    expect(session.journal.unacknowledged()).toEqual([]);
  });

  async function publishGroup(names: string[]) {
    vi.spyOn(session.api, 'snapshot').mockResolvedValue({
      entries: names.map((name, i) => absentAt(i, name)),
      dependencies: [],
    });
    const assets = new FolderSyncAssets({
      channel: 'desktop_daemon',
      session,
      assertAdmitted: admitPath,
      serverUrl: BRAIN_URL,
      fetch: transport.fetch,
      logger: silent,
    });
    const members = names.map((name) => {
      const localPath = join(gate.rootPath, name);
      const bytes = Buffer.from(name);
      writeFileSync(localPath, bytes);
      return {
        input: {
          name,
          size: bytes.length,
          contentType: 'image/png',
          sha256: sha256Bytes(bytes),
          idempotencyKey: name,
          target: { kind: 'mint', folder: '' },
          localPath,
        },
        options: {},
        readmit: async () => 'admitted',
        resolve: vi.fn(),
        reject(error) {
          throw error;
        },
      } satisfies UploadGroupMember;
    });
    await assets.publishGroup(members);
    return members.map(({ resolve }) => resolve);
  }

  test('an unfamiliar grouped upload answer pauses the file with the session instead of retrying', async () => {
    cloud.overrides.push((seen) =>
      seen.path.endsWith('/uploads')
        ? Response.json({ kind: 'existing_archive', requestId: null, pageUrl: null })
        : undefined,
    );
    const [resolve] = await publishGroup(['image.png']);
    expect(cloud.requests((seen) => seen.path.endsWith('/uploads'))).toHaveLength(1);
    expect(holdDetail('protocol-upgrade-required')).toMatchObject({ cause: 'client-outdated' });
    expect(resolve).toHaveBeenCalledExactlyOnceWith({ kind: 'unverified' });
  });

  test('an unfamiliar execute reply pauses the sent upload and leaves its sibling unattempted', async () => {
    const stage = vi.spyOn(upload, 'uploadAssetBytes').mockImplementation(async (input) => {
      const uploadId = randomUUID();
      input.onCreated?.(uploadId, 1);
      const etag = wholeFileEtag(sha256Bytes(Buffer.from(input.relPath)));
      return { kind: 'uploaded', uploadId, parts: 1, etag };
    });
    onTestFinished(() => stage.mockRestore());
    cloud.overrides.push((seen) =>
      seen.path.endsWith('/execute') ? Response.json({ kind: 'deferred' }) : undefined,
    );

    const [first, second] = await publishGroup(['one.png', 'two.png']);
    expect(holdDetail('protocol-upgrade-required')).toMatchObject({ cause: 'batch-status' });
    expect(cloud.requests((seen) => seen.path.endsWith('/execute'))).toHaveLength(1);
    expect(first).toHaveBeenCalledExactlyOnceWith({ kind: 'unverified' });
    expect(second).toHaveBeenCalledExactlyOnceWith({ kind: 'not-attempted' });
  });

  test('a page create the cloud refuses for a reason this version does not know is not created and holds an update', async () => {
    vi.spyOn(session.api, 'snapshot').mockImplementation(async (_id, subjects) => ({
      entries: subjects.map((subject, index) =>
        absentAt(index, subject.kind === 'path' ? subject.path : ''),
      ),
      dependencies: [],
    }));
    cloud.refusalReason = 'quota_exhausted';

    const failure = await new FolderSyncDocuments(session, silent)
      .create('notes.md', 'Local draft.\n', () => true)
      .then(
        () => null,
        (error: unknown) => error,
      );

    expect(failure).not.toBeNull();
    expect(creationNotCommitted(failure)).toBe(true);
    expect(holdDetail('protocol-upgrade-required')).toMatchObject({
      source: 'folder-sync',
      cause: 'client-outdated',
    });
  });

  test('a page path longer than folder sync accepts is refused as a name the cloud will not take, not as an interrupted create', async () => {
    const relPath = `${'nested/'.repeat(600)}page.md`;
    expect(relPath.length).toBeGreaterThan(FOLDER_SYNC_LIMITS.pathLength);

    const failure = await new FolderSyncDocuments(session, silent)
      .create(relPath, '# Deep\n', () => true)
      .then(
        () => null,
        (error: unknown) => error,
      );

    expect(failure).not.toBeNull();
    expect(creationNotCommitted(failure)).toBe(true);
    expect(classifyFailure(failure, 'batch-op')).toMatchObject({
      reason: 'name-refused',
      owner: 'user',
    });
    expect(gate.status.holds).toEqual([]);
  });

  test('a forced page delete the cloud refuses, whose page then cannot be read settled, records no deletion and fails for a retry', async () => {
    await session.ready();
    const relPath = 'forced.md';
    const text = 'Cloud text.\n';
    const item = { kind: 'document' as const, itemId: randomUUID() };
    let reads = 0;
    vi.spyOn(session.api, 'snapshot').mockImplementation(async (_id, subjects) => {
      reads += 1;
      return {
        entries: subjects.map((subject, index) =>
          reads === 1
            ? {
                index,
                subject,
                kind: 'document' as const,
                path: relPath,
                item,
                version: 'ofs1.v1',
                parent: { kind: 'root' as const },
                pathVersion: 'ofs1.path1',
                content: { source: text, digest: sha256Of(text), length: Buffer.byteLength(text) },
              }
            : { index, subject, kind: 'unavailable' as const, reason: 'busy' as const },
        ),
        dependencies: [],
      };
    });
    cloud.refusalReason = 'stale_version';
    const docId = 'forced';
    const key = { workspaceId: WORKSPACE, docId };
    custody.commit({
      key,
      seq: 1,
      replicaUpdate: new TextEncoder().encode(`replica:${text}`),
      baseBytes: new TextEncoder().encode(text),
      mapping: { relPath, contentHash: contentHash(text), size: Buffer.byteLength(text) },
    });
    const documents = new FolderSyncDocuments(session, silent);
    const deleteSync = new DeleteSync({
      workspaceId: WORKSPACE,
      boundFolder: join(base, 'folder'),
      custody,
      server: { conditionalDelete: (...args) => documents.delete(...args) },
      trash: new Trash({ boundFolder: join(base, 'folder'), trashDir: join(base, 'trash') }),
      notices: new NoticeRecorder(custody, silent),
      safety: gate,
    });

    await expect(deleteSync.forceLocalDelete({ docId, relPath }, 2)).rejects.toBeInstanceOf(
      FolderSyncSnapshotBusyError,
    );
    expect(reads).toBe(2);
    expect(custody.findMappingByPath(WORKSPACE, relPath)?.docId).toBe(docId);
  });

  async function renameRefusing(
    kind: 'document' | 'asset',
    refused: 'rename' | 'repair',
    reason: string,
    log: DaemonLogger = silent,
  ) {
    const extension = kind === 'document' ? 'md' : 'png';
    const fromPath = `old.${extension}`;
    const toPath = `new.${extension}`;
    const item = { kind, itemId: randomUUID() };
    const source = '# Old\n';
    const rewritten = `[moved](${toPath})\n`;
    vi.spyOn(session.api, 'snapshot').mockImplementation(async (_id, subjects, renames = []) => ({
      entries: subjects.map((subject, index) => {
        const path = subject.kind === 'path' ? subject.path : '';
        if (path !== fromPath) return absentAt(index, path);
        const present = {
          index,
          subject,
          path,
          version: 'ofs1.source',
          parent: { kind: 'root' as const },
          pathVersion: 'ofs1.source-path',
        };
        return kind === 'document'
          ? {
              ...present,
              kind: 'document' as const,
              item: { kind: 'document' as const, itemId: item.itemId },
              content: { source, digest: sha256Of(source), length: Buffer.byteLength(source) },
            }
          : {
              ...present,
              kind: 'asset' as const,
              item: { kind: 'asset' as const, itemId: item.itemId },
              content: {
                digest: { kind: 'sha256' as const, value: 'a'.repeat(64) },
                length: 4,
                contentType: 'image/png',
              },
            };
      }),
      dependencies: renames.map((rename, index) => ({
        index,
        rename,
        kind: 'complete' as const,
        references: {
          resource: { kind: 'references' as const, target: item },
          version: 'ofs1.references',
        },
        referrers: [
          {
            item: { kind: 'document' as const, itemId: randomUUID() },
            path: 'links.md',
            version: 'ofs1.links',
            current: { digest: sha256Of(`[moved](${fromPath})\n`) },
            rewritten: {
              source: rewritten,
              digest: sha256Of(rewritten),
              length: Buffer.byteLength(rewritten),
            },
          },
        ],
      })),
    }));
    const refusedKind = refused === 'repair' ? 'document_update' : `${kind}_rename`;
    cloud.overrides.push((seen) => {
      const route =
        /^\/folder-sync\/bindings\/[^/]+\/batches\/([^/]+)\/operations\/([^/]+)\/execute$/.exec(
          seen.path,
        );
      const batch = route === null ? undefined : cloud.batches.get(route[1] ?? '');
      const operationId = decodeURIComponent(route?.[2] ?? '');
      const operation = batch?.operations.find((op) => op.operationId === operationId);
      if (batch === undefined || operation?.kind !== refusedKind) return undefined;
      batch.refused.set(operationId, reason);
      return Response.json(cloud.outcome(batch, operation));
    });
    const renaming =
      kind === 'document'
        ? new FolderSyncDocuments(session, log).rename(fromPath, toPath)
        : new FolderSyncAssets({
            channel: 'desktop_daemon',
            session,
            assertAdmitted: () => {},
            serverUrl: BRAIN_URL,
            fetch: vi.fn(),
            logger: log,
          }).rename(fromPath as RelPath, toPath as RelPath, undefined);
    return renaming.then(
      (outcome) => outcome,
      (error: unknown) => error,
    );
  }

  test.each([
    { label: 'a page', kind: 'document' },
    { label: 'an attachment', kind: 'asset' },
  ] as const)(
    '$label rename the cloud applies while refusing its link repair as stale is renamed here and logs the link left unrepaired',
    async ({ kind }) => {
      const warn = vi.fn<DaemonLogger['warn']>();
      const log: DaemonLogger = { debug: () => {}, info: () => {}, warn, error: () => {} };
      expect(await renameRefusing(kind, 'repair', 'stale_version', log)).toMatchObject({
        kind: 'renamed',
      });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'stale_version', referrerPath: 'links.md' }),
        expect.any(String),
      );
    },
  );

  test.each([
    { label: 'a page', kind: 'document', renamedPath: 'new.md' },
    { label: 'an attachment', kind: 'asset', renamedPath: 'new.png' },
  ] as const)(
    '$label rename the cloud applies while refusing its link repair for a reason this version does not know is renamed here, logs the link left unrepaired and holds an update',
    async ({ kind, renamedPath }) => {
      const warn = vi.fn<DaemonLogger['warn']>();
      const log: DaemonLogger = { debug: () => {}, info: () => {}, warn, error: () => {} };
      expect(await renameRefusing(kind, 'repair', 'quota_exhausted', log)).toMatchObject({
        kind: 'renamed',
      });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: 'quota_exhausted',
          renamedPath,
          referrerPath: 'links.md',
        }),
        expect.any(String),
      );
      expect(holdDetail('protocol-upgrade-required')).toMatchObject({
        source: 'folder-sync',
        cause: 'client-outdated',
      });
    },
  );

  test.each([
    { label: 'a page', kind: 'document' },
    { label: 'an attachment', kind: 'asset' },
  ] as const)(
    '$label rename the cloud refuses for a reason this version does not know is not renamed here and holds an update',
    async ({ kind }) => {
      const outcome = await renameRefusing(kind, 'rename', 'quota_exhausted');
      expect(holdDetail('protocol-upgrade-required')).toMatchObject({
        source: 'folder-sync',
        cause: 'client-outdated',
      });
      expect(outcome).not.toMatchObject({ kind: 'renamed' });
    },
  );

  test.each([
    { label: 'a page', kind: 'document' },
    { label: 'an attachment', kind: 'asset' },
  ] as const)(
    '$label rename the cloud refuses as stale is reported stale and not renamed here',
    async ({ kind }) => {
      expect(await renameRefusing(kind, 'rename', 'stale_version')).toEqual({ kind: 'stale' });
    },
  );

  test.each(['rename', 'delete'] as const)(
    'an attachment %s preserves a local admission failure instead of classifying it as a network failure',
    async (operation) => {
      const warn = vi.fn<DaemonLogger['warn']>();
      const log: DaemonLogger = { debug: () => {}, info: () => {}, warn, error: () => {} };
      const item = { kind: 'asset' as const, itemId: randomUUID() };
      vi.spyOn(session.api, 'snapshot').mockImplementation(async (_id, subjects, renames = []) => ({
        entries: subjects.map((subject, index) => {
          const path = subject.kind === 'path' ? subject.path : '';
          if (path !== 'private.png') return absentAt(index, path);
          return {
            index,
            subject,
            path,
            kind: 'asset' as const,
            item,
            version: 'ofs1.source',
            parent: { kind: 'root' as const },
            pathVersion: 'ofs1.source-path',
            content: {
              digest: { kind: 'sha256' as const, value: 'a'.repeat(64) },
              length: 4,
              contentType: 'image/png',
            },
          };
        }),
        dependencies: renames.map((rename, index) => ({
          index,
          rename,
          kind: 'complete' as const,
          references: {
            resource: { kind: 'references' as const, target: item },
            version: 'ofs1.references',
          },
          referrers: [],
        })),
      }));
      const error = Object.assign(new Error('Synthetic policy read failed'), { code: 'EIO' });
      const assertAdmitted = () => {
        throw error;
      };
      const http = new FolderSyncAssets({
        channel: 'desktop_daemon',
        session,
        assertAdmitted: () => {},
        serverUrl: BRAIN_URL,
        fetch: vi.fn(),
        logger: log,
      }).decorate(createAssetHttp(BRAIN_URL, vi.fn(), log, { channel: 'desktop_daemon' }));

      const result =
        operation === 'rename'
          ? http.renamePath(
              'private.png' as RelPath,
              'renamed.png' as RelPath,
              undefined,
              undefined,
              assertAdmitted,
            )
          : http.deletePath('private.png' as RelPath, undefined, undefined, assertAdmitted);

      await expect(result).rejects.toBe(error);
      expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  test('an operation and the seal after it refused as below the minimum app version lead with the update hold, keep the batch for recovery and send nothing more', async () => {
    cloud.overrides.push((seen) =>
      seen.method === 'POST' && (seen.path.includes('/operations/') || seen.path.endsWith('/seal'))
        ? belowMinimum()
        : undefined,
    );

    await expect(deleteOne()).rejects.toThrow();

    expect(orderCloudFolderHolds(gate.status.holds)[0]).toMatchObject({
      kind: 'protocol-upgrade-required',
      detail: { source: 'folder-sync', cause: 'client-outdated' },
    });
    expect(session.journal.unacknowledged()).toHaveLength(1);
    const before = cloud.seen.length;
    session.reconnected();
    await expect(session.ready()).rejects.toThrow(FolderSyncNotReadyError);
    expect(cloud.seen.length).toBe(before);
  });

  test('a batch registration refused as below the minimum app version holds the update and keeps the batch to register again after the update', async () => {
    cloud.overrides.push((seen) =>
      seen.method === 'POST' && seen.path.endsWith('/batches') ? belowMinimum() : undefined,
    );

    await expect(deleteOne()).rejects.toThrow();

    expect(holdDetail('protocol-upgrade-required')).toMatchObject({
      source: 'folder-sync',
      cause: 'client-outdated',
    });
    expect(session.journal.unacknowledged()).toEqual([
      expect.objectContaining({ state: 'intent', origin: 'automatic' }),
    ]);
  });

  test('a registration the cloud answers not_supported holds an update naming the missing variants', async () => {
    cloud.overrides.push((seen) =>
      seen.method === 'POST' && seen.path.endsWith('/batches')
        ? refusal(501, 'NOT_IMPLEMENTED', { operations: ['document_delete'] })
        : undefined,
    );
    await expect(deleteOne()).rejects.toThrow('refused the folder sync operation');
    expect(holdDetail('protocol-upgrade-required')).toEqual({
      source: 'folder-sync',
      cause: 'variants-missing',
      missing: 'document-delete',
    });
  });

  test('an operation the cloud answers not_supported stops the batch and holds an update naming the variant', async () => {
    cloud.overrides.push((seen) =>
      seen.path.includes('/operations/')
        ? refusal(501, 'NOT_IMPLEMENTED', { operations: ['document_delete'] })
        : undefined,
    );
    await expect(deleteOne()).rejects.toThrow('not-supported');
    expect(holdDetail('protocol-upgrade-required')).toEqual({
      source: 'folder-sync',
      cause: 'variants-missing',
      missing: 'document-delete',
    });
  });

  test('dependency_pending is repeated under the same identity until the operation applies, and a refusal that is not retryable is not repeated', async () => {
    let pending = 2;
    cloud.overrides.push((seen) => {
      if (!seen.path.includes('/operations/') || pending === 0) return undefined;
      pending -= 1;
      return refusal(409, 'FOLDER_SYNC_DEPENDENCY_PENDING', {}, { 'retry-after': '2' });
    });
    expect((await deleteOne(1)).kind).toBe('applied');
    const executed = cloud.requests((seen) => seen.path.includes('/operations/'));
    expect(executed).toHaveLength(3);
    expect(new Set(executed.map((seen) => seen.body?.incarnationId))).toEqual(
      new Set([FIRST.incarnationId]),
    );

    cloud.overrides.push((seen) =>
      seen.path.includes('/operations/op-2')
        ? refusal(409, 'FOLDER_SYNC_OPERATION_MISMATCH', {})
        : undefined,
    );
    await expect(deleteOne(2)).rejects.toThrow('did not apply (failed)');
    expect(cloud.requests((seen) => seen.path.includes('/operations/op-2'))).toHaveLength(1);
  });

  test('a batch registration answered with a code this version does not know is a refusal, not a reason to update', async () => {
    await session.ready();
    cloud.overrides.push((seen) =>
      seen.method === 'POST' && seen.path.endsWith('/batches')
        ? refusal(409, 'FOLDER_SYNC_NEW_REFUSAL', {})
        : undefined,
    );

    await expect(deleteOne()).rejects.toThrow('refused the folder sync operation');

    expect(gate.has('protocol-upgrade-required')).toBe(false);
    expect(cloud.requests((seen) => seen.path.endsWith('/batches'))).toHaveLength(1);
    expect(session.journal.unacknowledged()).toEqual([]);
  });

  test.each([
    ['its outcome lost', () => refusal(504, 'WRITE_OUTCOME_UNKNOWN', {})],
    ['a server error without Retry-After', () => refusal(500, 'INTERNAL_SERVER_ERROR', {})],
    ['an outage code this version does not know', () => refusal(503, 'NEW_OUTAGE', {})],
    ['a 503 that did not come from the API', () => new Response('offline', { status: 503 })],
  ])(
    'a batch registration answered with %s is not sent again at once, and recovery sends it again with the same key once the cloud answers',
    async (_case, answer) => {
      await session.ready();
      let answered = false;
      cloud.overrides.push((seen) => {
        if (answered || seen.method !== 'POST' || !seen.path.endsWith('/batches')) return undefined;
        answered = true;
        return answer();
      });
      const registrations = () =>
        cloud.requests((seen) => seen.method === 'POST' && seen.path.endsWith('/batches'));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await expect(deleteOne()).rejects.toThrow(FolderSyncNotReadyError);

        expect(registrations()).toHaveLength(1);
        expect(sleeps).toEqual([]);
        expect(gate.has('protocol-upgrade-required')).toBe(false);
        expect(holdDetail('outcome-checking')).toMatchObject({ cause: 'batch-registration' });

        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(() => expect(session.journal.unacknowledged()).toEqual([]));

        const sent = registrations();
        expect(sent).toHaveLength(2);
        expect(sent[1]?.body?.idempotencyKey).toBe(sent[0]?.body?.idempotencyKey);
        expect(gate.has('outcome-checking')).toBe(false);
        expect(gate.has('protocol-upgrade-required')).toBe(false);
      } finally {
        try {
          await session.stop();
        } finally {
          vi.useRealTimers();
        }
      }
    },
  );

  test('a batch registration the brain is too busy for is sent again after the Retry-After delay', async () => {
    await session.ready();
    let busy = 1;
    cloud.overrides.push((seen) => {
      if (busy === 0 || seen.method !== 'POST' || !seen.path.endsWith('/batches')) return undefined;
      busy -= 1;
      return refusal(429, 'BRAIN_BUSY', {}, { 'retry-after': '3' });
    });

    expect(await deleteOne()).toMatchObject({ kind: 'applied' });

    expect(sleeps).toEqual([3_000]);
    expect(cloud.requests((seen) => seen.path.endsWith('/batches'))).toHaveLength(2);
  });

  test('an operation folder sync cannot apply yet is sent again after the Retry-After delay', async () => {
    let unavailable = 1;
    cloud.overrides.push((seen) => {
      if (unavailable === 0 || !seen.path.includes('/operations/')) return undefined;
      unavailable -= 1;
      return refusal(503, 'FOLDER_SYNC_UNAVAILABLE', { cause: 'busy' }, { 'retry-after': '7' });
    });

    expect(await deleteOne()).toMatchObject({ kind: 'applied' });

    expect(sleeps).toEqual([7_000]);
    expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toHaveLength(2);
  });

  function restartSession(retryDelaysMs: readonly number[]) {
    const previous = session;
    session = new FolderSyncSession({
      serverUrl: BRAIN_URL,
      transport,
      identity,
      journal: custody.folderSyncJournalFor(WORKSPACE),
      gate,
      logger: silent,
      retryDelaysMs,
      assertAdmitted: (path) => admitPath(path),
      sleep: async (ms) => {
        sleeps.push(ms);
        await pause(ms);
      },
    });
    return previous.stop();
  }

  test.each([
    ['a Retry-After longer than a minute', 1, '3600', [60_000], [], 3_600_000],
    ['a Retry-After on its last allowed attempt', 3, '30', [2_000], [30_000, 30_000], 30_000],
  ] as const)(
    'a batch registration answered with %s is left to recovery, which sends it again only once that delay has passed',
    async (_case, refusals, retryAfter, ladder, waitedInPlace, delayMs) => {
      await restartSession(ladder);
      await session.ready();
      let busy: number = refusals;
      cloud.overrides.push((seen) => {
        if (busy === 0 || seen.method !== 'POST' || !seen.path.endsWith('/batches'))
          return undefined;
        busy -= 1;
        return refusal(429, 'BRAIN_BUSY', {}, { 'retry-after': retryAfter });
      });
      const registrations = () => cloud.requests((seen) => seen.path.endsWith('/batches'));
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        await expect(deleteOne()).rejects.toThrow(FolderSyncNotReadyError);
        expect(sleeps).toEqual(waitedInPlace);
        expect(registrations()).toHaveLength(refusals);
        expect(holdDetail('outcome-checking')).toMatchObject({ cause: 'batch-registration' });

        session.reconnected();
        const foreground = await session.exclusive(async () => 'ran').catch(() => 'refused');
        await vi.advanceTimersByTimeAsync(delayMs - 1);
        expect(registrations()).toHaveLength(refusals);
        expect(foreground).toBe('refused');

        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(() => expect(session.journal.unacknowledged()).toEqual([]), {
          timeout: 4_000,
        });
        expect(registrations()).toHaveLength(refusals + 1);
      } finally {
        try {
          await session.stop();
        } finally {
          vi.useRealTimers();
        }
      }
    },
  );

  test('a Retry-After left to recovery pushes back a recovery attempt already scheduled sooner', async () => {
    await session.ready();
    let busy = 1;
    cloud.overrides.push((seen) => {
      if (busy === 0 || seen.method !== 'POST' || !seen.path.endsWith('/batches')) return undefined;
      busy -= 1;
      return refusal(429, 'BRAIN_BUSY', {}, { 'retry-after': '3600' });
    });
    const registrations = () => cloud.requests((seen) => seen.path.endsWith('/batches'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      session.holdOutcomeChecking();
      await expect(deleteOne()).rejects.toThrow(FolderSyncNotReadyError);

      await vi.advanceTimersByTimeAsync(3_600_000 - 1);
      expect(registrations()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(session.journal.unacknowledged()).toEqual([]), {
        timeout: 4_000,
      });
      expect(registrations()).toHaveLength(2);
    } finally {
      try {
        await session.stop();
      } finally {
        vi.useRealTimers();
      }
    }
  });

  test.each([
    ['capabilities', '3600', atCapabilities, 3_600_000],
    ['registration', '3600', atRegistration, 3_600_000],
    ['capabilities', '2592000', atCapabilities, 2_592_000_000],
  ] as const)(
    'a %s request the cloud throttles for %s seconds is not sent again until its Retry-After has passed',
    async (_stage, retryAfter, matches, delayMs) => {
      let throttled = false;
      cloud.overrides.push((seen) => {
        if (throttled || !matches(seen.path, seen.method)) return undefined;
        throttled = true;
        return refusal(429, 'BRAIN_BUSY', {}, { 'retry-after': retryAfter });
      });
      const sent = () => cloud.requests((seen) => matches(seen.path, seen.method)).length;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        await session.start();
        expect(throttled).toBe(true);
        expect(identity.current).toBeNull();

        session.reconnected();
        const readiness = await session.ready().then(
          () => 'ready',
          (error: unknown) => error,
        );
        await vi.advanceTimersByTimeAsync(delayMs - 1);
        expect(sent()).toBe(1);
        expect(readiness).toBeInstanceOf(FolderSyncNotReadyError);

        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(() => expect(identity.current).toEqual(FIRST), { timeout: 4_000 });
        expect(sent()).toBe(2);
      } finally {
        try {
          await session.stop();
        } finally {
          vi.useRealTimers();
        }
      }
    },
  );

  test.each([
    [
      'a batch registration',
      (seen: Seen) => seen.method === 'POST' && seen.path.endsWith('/batches'),
      () => refusal(429, 'BRAIN_BUSY', {}, { 'retry-after': '30' }),
    ],
    [
      'an operation',
      (seen: Seen) => seen.path.includes('/operations/'),
      () => refusal(503, 'FOLDER_SYNC_UNAVAILABLE', { cause: 'busy' }, { 'retry-after': '30' }),
    ],
  ] as const)(
    'stopping the session ends the Retry-After wait of %s instead of waiting it out',
    async (_case, matches, answer) => {
      await session.ready();
      const held = Promise.withResolvers<void>();
      pause = () => held.promise;
      cloud.overrides.push((seen) => (matches(seen) ? answer() : undefined));

      const sending = session.exclusive(() => deleteOne());
      sending.catch(() => {});
      let stopped = false;
      let sentBeforeStop = 0;
      try {
        await vi.waitFor(() => expect(sleeps).toEqual([30_000]), { timeout: 4_000 });
        sentBeforeStop = cloud.requests().length;
        const stopping = session.stop().then(() => {
          stopped = true;
        });
        await vi.waitFor(() => expect(stopped).toBe(true), { timeout: 4_000 });
        await stopping;
      } finally {
        held.resolve();
      }

      await expect(sending).rejects.toThrow();
      expect(cloud.requests(matches)).toHaveLength(1);
      expect(cloud.requests()).toHaveLength(sentBeforeStop);
    },
  );

  test('a shutdown that ends a batch registration Retry-After wait keeps that delay, so a caller queued behind it does not send the registration again', async () => {
    await session.ready();
    const held = Promise.withResolvers<void>();
    onTestFinished(() => held.resolve());
    pause = () => held.promise;
    let busy = 1;
    cloud.overrides.push((seen) => {
      if (busy === 0 || seen.method !== 'POST' || !seen.path.endsWith('/batches')) return undefined;
      busy -= 1;
      return refusal(429, 'BRAIN_BUSY', {}, { 'retry-after': '30' });
    });
    const registrations = () =>
      cloud.requests((seen) => seen.method === 'POST' && seen.path.endsWith('/batches'));

    const sending = session.exclusive(() => deleteOne());
    sending.catch(() => {});
    await vi.waitFor(() => expect(sleeps).toEqual([30_000]), { timeout: 4_000 });
    const queued = session.exclusive(async () => 'ran').catch((error: unknown) => error);
    session.endWaits();

    await expect(sending).rejects.toThrow(FolderSyncNotReadyError);
    await queued;
    expect(registrations()).toHaveLength(1);
  });

  test('a shutdown that ends a batch registration Retry-After wait reports that nothing was sent', async () => {
    await session.ready();
    const held = Promise.withResolvers<void>();
    onTestFinished(() => held.resolve());
    pause = () => held.promise;
    cloud.overrides.push((seen) =>
      seen.method === 'POST' && seen.path.endsWith('/batches')
        ? refusal(429, 'BRAIN_BUSY', {}, { 'retry-after': '30' })
        : undefined,
    );

    const sending = deleteOne().then(
      () => null,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(sleeps).toEqual([30_000]), { timeout: 4_000 });
    session.endWaits();

    const failure = await sending;
    expect(failure).toBeInstanceOf(FolderSyncNotReadyError);
    expect(creationNotCommitted(failure)).toBe(true);
  });

  test.each(['TOO_MANY_REQUESTS', 'BRAIN_BUSY'])(
    'a shutdown that ends the Retry-After wait of an operation the cloud refused with %s reports that nothing was committed',
    async (code) => {
      await session.ready();
      const held = Promise.withResolvers<void>();
      onTestFinished(() => held.resolve());
      pause = () => held.promise;
      cloud.overrides.push((seen) =>
        seen.method === 'POST' && seen.path.includes('/operations/')
          ? refusal(429, code, {}, { 'retry-after': '30' })
          : undefined,
      );

      const sending = deleteOne().then(
        () => null,
        (error: unknown) => error,
      );
      await vi.waitFor(() => expect(sleeps).toEqual([30_000]), { timeout: 4_000 });
      session.endWaits();

      const failure = await sending;
      expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toHaveLength(1);
      expect(failure).toBeInstanceOf(FolderSyncNotReadyError);
      expect(creationNotCommitted(failure)).toBe(true);
      expect(session.journal.unacknowledged()).toMatchObject([
        { state: 'open', operations: [{ remote: 'unsent' }] },
      ]);
    },
  );

  test('a shutdown that ends the Retry-After wait of an operation a gateway answered with a plain 429 keeps it sent, because the cloud may have applied it', async () => {
    await session.ready();
    const held = Promise.withResolvers<void>();
    onTestFinished(() => held.resolve());
    pause = () => held.promise;
    cloud.overrides.push((seen) =>
      seen.method === 'POST' && seen.path.includes('/operations/')
        ? new Response('Too Many Requests', {
            status: 429,
            headers: { 'content-type': 'text/plain', 'retry-after': '30' },
          })
        : undefined,
    );

    const sending = deleteOne().then(
      () => null,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(sleeps).toEqual([30_000]), { timeout: 4_000 });
    session.endWaits();

    const failure = await sending;
    expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toHaveLength(1);
    expect(failure).toBeInstanceOf(FolderSyncNotReadyError);
    expect(creationNotCommitted(failure)).toBe(false);
    expect(session.journal.unacknowledged()).toMatchObject([
      { state: 'open', operations: [{ remote: 'sent' }] },
    ]);
  });

  test('a shutdown that ends the Retry-After wait after a resend the cloud also refused with TOO_MANY_REQUESTS reports that nothing was committed', async () => {
    await session.ready();
    const held = Promise.withResolvers<void>();
    onTestFinished(() => held.resolve());
    pause = (ms) => (ms === 30_000 ? held.promise : Promise.resolve());
    const retryAfter = ['1', '30'];
    cloud.overrides.push((seen) => {
      if (seen.method !== 'POST' || !seen.path.includes('/operations/')) return undefined;
      return refusal(429, 'TOO_MANY_REQUESTS', {}, { 'retry-after': retryAfter.shift() ?? '30' });
    });

    const sending = deleteOne().then(
      () => null,
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(sleeps).toEqual([1_000, 30_000]), { timeout: 4_000 });
    session.endWaits();

    const failure = await sending;
    expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toHaveLength(2);
    expect(failure).toBeInstanceOf(FolderSyncNotReadyError);
    expect(creationNotCommitted(failure)).toBe(true);
    expect(session.journal.unacknowledged()).toMatchObject([
      { state: 'open', operations: [{ remote: 'unsent' }] },
    ]);
  });

  test('an operation the cloud refused with TOO_MANY_REQUESTS and the safety gate then holds before its resend was not committed', async () => {
    cloud.overrides.push((seen) => {
      if (seen.method === 'POST' && seen.path.endsWith('/seal'))
        throw new TypeError('synthetic seal unanswered');
      if (seen.method !== 'POST' || !seen.path.includes('/operations/')) return undefined;
      gate.enterSettling();
      return refusal(429, 'TOO_MANY_REQUESTS', {}, { 'retry-after': '1' });
    });
    const current = await session.ready();
    const operation = deleteOperation(1);
    const refused = await session
      .runAutomatic(current, [{ operation, sourcePath: null }], {
        admit: () => gate.require('remote-document-delete', { relPath: operation.path }),
        content: async () => ({ kind: 'none' }),
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(sleeps).toContain(1_000);
    expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toHaveLength(1);
    expect(refused).toBeInstanceOf(FolderSyncNotReadyError);
    expect(creationNotCommitted(refused)).toBe(true);
  });

  test('a binding the cloud no longer accepts registers again while a batch registration Retry-After still holds that batch', async () => {
    cloud.bindings.push(SECOND);
    expect(await session.ready()).toEqual(FIRST);
    cloud.overrides.push((seen) =>
      seen.method === 'POST' && seen.path.endsWith('/batches')
        ? refusal(429, 'BRAIN_BUSY', {}, { 'retry-after': '3600' })
        : undefined,
    );
    await expect(deleteOne()).rejects.toThrow(FolderSyncNotReadyError);

    session.folderSyncRefused({
      kind: 'binding-not-current',
      cause: 'binding-not-found',
      binding: identityHeaderValue(FIRST),
    });

    expect(await session.ready()).toEqual(SECOND);
    expect(
      cloud.requests((seen) => seen.method === 'POST' && seen.path.endsWith('/batches')),
    ).toHaveLength(1);
  });

  test('a completed batch read the cloud throttles on its last attempt is left to recovery instead of waited out', async () => {
    const batchRead = (seen: Seen) => seen.method === 'GET' && /\/batches\/[^/]+$/.test(seen.path);
    cloud.overrides.push((seen) =>
      batchRead(seen) ? refusal(429, 'BRAIN_BUSY', {}, { 'retry-after': '30' }) : undefined,
    );

    await deleteOne();

    expect(cloud.requests(batchRead)).toHaveLength(3);
    expect(sleeps).toEqual([30_000, 30_000]);
  });

  test('an operation whose outcome the cloud lost is read back from the batch instead of sent again', async () => {
    cloud.overrides.push((seen) => {
      const route =
        /^\/folder-sync\/bindings\/[^/]+\/batches\/([^/]+)\/operations\/([^/]+)\/execute$/.exec(
          seen.path,
        );
      const batch = route === null ? undefined : cloud.batches.get(route[1] ?? '');
      if (batch === undefined || route === null) return undefined;
      batch.applied.add(decodeURIComponent(route[2] ?? ''));
      return refusal(504, 'WRITE_OUTCOME_UNKNOWN', {});
    });

    expect(await deleteOne()).toMatchObject({ kind: 'applied' });

    expect(sleeps).toEqual([]);
    expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toHaveLength(1);
    expect(cloud.requests((seen) => seen.path.endsWith('/seal'))).toHaveLength(1);
  });

  test('local journal failures saving completed and sealed replies retain their error and source in diagnostics', async () => {
    await session.ready();
    const error = new Error('SQLITE_BUSY: terminal journal write failed');
    vi.spyOn(session.journal, 'markTerminal').mockImplementation(() => {
      throw error;
    });
    const warn = vi.spyOn(silent, 'warn');
    const logError = vi.spyOn(silent, 'error');
    await deleteOne(22);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'journal', err: error }),
      expect.stringContaining('local journal'),
    );
    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'journal', err: error }),
      expect.stringContaining('local journal'),
    );
    expect(countOutcomes(session.journal.unacknowledged()[0]?.operations ?? [])).toMatchObject({
      applied: 1,
      checking: 0,
    });
    expect(session.journal.unacknowledged()).toHaveLength(1);
  });

  test.each(['malformed', 'manifest-mismatch'])(
    'a deterministic %s registration failure raises a durable protocol hold without sending operations',
    async (reason) => {
      await session.ready();
      if (reason === 'malformed')
        cloud.overrides.push((seen) =>
          seen.method === 'POST' && seen.path.endsWith('/batches')
            ? Response.json({ unexpected: true })
            : undefined,
        );
      else {
        const register = session.api.registerBatch.bind(session.api);
        vi.spyOn(session.api, 'registerBatch').mockImplementation(async (...args) => ({
          ...(await register(...args)),
          manifestHash: `sha256:${'0'.repeat(64)}`,
        }));
      }
      await expect(deleteOne(20)).rejects.toThrow();
      expect(gate.causes('protocol-upgrade-required')).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            detail: expect.objectContaining({ cause: 'registration', reason }),
          }),
        ]),
      );
      expect(session.journal.unacknowledged()[0]).toMatchObject({
        state: 'intent',
        origin: 'automatic',
      });
      expect(session.status().pendingOutcomeCount).toBe(0);
      expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
      const reloaded = BindingSafetyGate.load({
        store: custody.safetyFor(WORKSPACE),
        folder: join(base, 'folder'),
        identity: { serverUrl: BRAIN_URL, workspaceId: WORKSPACE, principalId: 'u1' },
        logger: silent,
      });
      expect(reloaded.has('protocol-upgrade-required')).toBe(true);
    },
  );

  test.each(['malformed', 'manifest-mismatch'])(
    'a %s registration hold remains while broken and clears after the same key registers successfully',
    async (reason) => {
      await session.ready();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let broken = true;
      let recoveries = 0;
      const recover = session.executor.recover.bind(session.executor);
      vi.spyOn(session.executor, 'recover').mockImplementation(async (...args) => {
        const result = await recover(...args);
        recoveries += 1;
        return result;
      });
      const register = session.api.registerBatch.bind(session.api);
      vi.spyOn(session.api, 'registerBatch').mockImplementation(async (...args) => {
        const result = await register(...args);
        return broken && reason === 'manifest-mismatch'
          ? { ...result, manifestHash: `sha256:${'0'.repeat(64)}` }
          : result;
      });
      cloud.overrides.push((seen) =>
        broken && reason === 'malformed' && seen.method === 'POST' && seen.path.endsWith('/batches')
          ? Response.json({ unexpected: true })
          : undefined,
      );
      gate.raise('protocol-upgrade-required', { source: 'other-feature', cause: 'other-protocol' });
      gate.raise('protocol-upgrade-required', { source: 'folder-sync', cause: 'variants-missing' });
      try {
        await expect(deleteOne(23)).rejects.toThrow();
        const intent = session.journal.unacknowledged()[0];
        expect(intent).toMatchObject({ state: 'intent' });
        const registered = () =>
          cloud.requests((seen) => seen.method === 'POST' && seen.path.endsWith('/batches'));
        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(() => expect(recoveries).toBe(1));
        expect(registered()).toHaveLength(2);
        expect(session.journal.unacknowledged()[0]).toMatchObject({
          state: 'intent',
          batchKey: intent?.batchKey,
        });
        expect(gate.causes('protocol-upgrade-required')).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              detail: expect.objectContaining({
                source: 'folder-sync',
                cause: 'registration',
                reason,
              }),
            }),
          ]),
        );
        broken = false;
        await vi.advanceTimersByTimeAsync(60_000);
        await vi.waitFor(() => expect(session.journal.unacknowledged()).toEqual([]));
        expect(gate.causes('protocol-upgrade-required').map((hold) => hold.detail)).toEqual([
          expect.objectContaining({ source: 'other-feature', cause: 'other-protocol' }),
          expect.objectContaining({ source: 'folder-sync', cause: 'variants-missing' }),
        ]);
        expect(registered()).toHaveLength(3);
        expect(new Set(registered().map((seen) => seen.body?.idempotencyKey))).toEqual(
          new Set([intent?.idempotencyKey]),
        );
        expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
      } finally {
        try {
          await session.stop();
        } finally {
          vi.useRealTimers();
        }
      }
    },
  );

  test('an unanswered registration has a visible recovery pause but no unknown operation count', async () => {
    await session.ready();
    cloud.overrides.push((seen) => {
      if (seen.method === 'POST' && seen.path.endsWith('/batches'))
        throw new Error('network is down');
      return undefined;
    });
    await expect(deleteOne(21)).rejects.toThrow();
    expect(gate.causes('outcome-checking')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          detail: expect.objectContaining({ cause: 'batch-registration', registrations: 1 }),
        }),
      ]),
    );
    expect(session.status().pendingOutcomeCount).toBe(0);
    expect(countOutcomes(session.journal.unacknowledged()[0]?.operations ?? [])).toMatchObject({
      checking: 0,
      notAttempted: 1,
    });
  });

  async function approvedDeletion(assertAdmitted: () => void = () => {}) {
    admitPath = assertAdmitted;
    await session.ready();
    const item = { kind: 'document' as const, itemId: randomUUID() };
    const path = 'reviewed.md';
    vi.spyOn(session.api, 'snapshot').mockResolvedValue({
      entries: [
        {
          index: 0,
          subject: { kind: 'path', path },
          kind: 'document',
          path,
          item,
          version: 'ofs1.v1',
          parent: { kind: 'root' },
          pathVersion: 'ofs1.path1',
          content: { source: 'before', digest: `sha256:${'a'.repeat(64)}`, length: 6 },
        },
      ],
      dependencies: [],
    });
    const snapshot = buildReviewSnapshot({
      reviewId: randomUUID(),
      sequence: 1,
      bindingId: gate.bindingId ?? '',
      safetyGeneration: gate.generation,
      coveragePolicyRevision: '1',
      rootIdentity: 'root',
      createdAtMs: Date.now(),
      stagedChoices: [],
      localEffects: [],
      operations: [
        {
          operationId: 'review-delete',
          entity: 'review-delete',
          kind: 'delete',
          lane: 'document',
          itemId: serverItemKey(item),
          sourcePath: path,
          destinationPath: null,
          local: { path, presence: { kind: 'absent' } },
          intendedDigest: null,
          expectedCloud: [{ kind: 'version', itemId: serverItemKey(item), version: 'ofs1.v1' }],
          dependsOn: [],
          derived: false,
          outsideBinding: false,
          conflictId: null,
        },
      ],
    });
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const local = {
      documentBase: () => null,
      assetBase: () => null,
      assetCreateApplied: (path: string) =>
        custody.assets.forgetPageDemotion(WORKSPACE, pathFold(path)),
      settle: vi.fn(async () => 'not-required' as const),
    };
    const runner = new FolderSyncBatchRunner({
      channel: 'desktop_daemon',
      assertAdmitted,
      session,
      boundFolder: join(base, 'folder'),
      serverUrl: BRAIN_URL,
      fetch: cloud.fetch,
      logger,
      local,
    });
    return {
      runner,
      logger,
      local,
      batch: { snapshot, bindingId: snapshot.bindingId, safetyGeneration: gate.generation },
    };
  }

  test('automatic recovery keeps a nonempty document create unacknowledged when current local bytes no longer prove its committed baseline', async () => {
    const { local } = await approvedDeletion();
    const path = 'README.md';
    const current = 'changed after the unanswered create\n';
    const committed = 'the unconfirmed nonempty seed\n';
    writeFileSync(join(base, 'folder', path), current);
    const retiredId = randomUUID();
    const item = { kind: 'asset' as const, itemId: randomUUID() };
    const operation: FolderSyncOperation = {
      kind: 'document_create',
      operationId: 'automatic-nonempty-create',
      dependsOn: [],
      guards: [
        {
          resource: { kind: 'document', itemId: retiredId },
          expected: { kind: 'snapshot', version: 'ofs1.before' },
        },
      ],
      path,
      destination: {
        resource: { kind: 'path', path, parent: { kind: 'root' } },
        predicate: 'absent',
        expected: { kind: 'snapshot', version: 'ofs1.destination' },
      },
      effects: { createsFolders: [] },
      content: {
        digest: `sha256:${createHash('sha256').update(committed).digest('hex')}`,
        length: Buffer.byteLength(committed),
      },
    };
    const registered = await session.executor.register(
      {
        origin: 'automatic',
        reviewId: randomUUID(),
        reviewRevision: 0,
        safetyGeneration: gate.generation,
        policyVersion: 1,
        operations: [{ operation, sourcePath: null }],
      },
      FIRST,
    );
    if (registered.kind !== 'registered') throw new Error('the batch must register');
    const { batchKey } = registered.batch;
    session.journal.recordOutcome(batchKey, 0, {
      state: 'applied',
      receipt: {
        item,
        result: { state: 'present', path: 'README', version: 'ofs1.asset' },
        produced: [
          {
            resource: { kind: 'document', itemId: retiredId },
            version: 'ofs1.retired',
          },
        ],
        commitId: randomUUID(),
      },
    });
    session.journal.markTerminal(batchKey, `sha256:${'c'.repeat(64)}`);
    vi.spyOn(session.executor, 'acknowledge').mockResolvedValue(true);

    await session.exclusive(async () => {});

    expect(local.settle).not.toHaveBeenCalled();
    expect(session.journal.readBatch(batchKey)).toMatchObject({
      state: 'terminal',
      operations: [{ localPhase: 'pending' }],
    });
    expect(await filesystem.readFile(join(base, 'folder', path), 'utf8')).toBe(current);
  });

  test('automatic text sibling recovery uses the committed local baseline after the asset advances', async () => {
    const { local } = await approvedDeletion();
    const path = 'README.md';
    const textPath = 'README';
    const pageSource = '# README\n\nLocal page.\n';
    const textSource = 'original text\r\nwith emoji 🌩️\r\n';
    writeFileSync(join(base, 'folder', path), pageSource);
    writeFileSync(join(base, 'folder', textPath), textSource);
    const retiredId = randomUUID();
    const item = { kind: 'asset' as const, itemId: randomUUID() };
    const emptyDigest = createHash('sha256').update('').digest('hex');
    const operation: FolderSyncOperation = {
      kind: 'document_create',
      operationId: 'automatic-sibling-create',
      dependsOn: [],
      guards: [
        {
          resource: { kind: 'document', itemId: retiredId },
          expected: { kind: 'snapshot', version: 'ofs1.before' },
        },
      ],
      path,
      destination: {
        resource: { kind: 'path', path, parent: { kind: 'root' } },
        predicate: 'absent',
        expected: { kind: 'snapshot', version: 'ofs1.destination' },
      },
      effects: { createsFolders: [] },
      content: { digest: `sha256:${emptyDigest}`, length: 0 },
    };
    const registered = await session.executor.register(
      {
        origin: 'automatic',
        reviewId: randomUUID(),
        reviewRevision: 0,
        safetyGeneration: gate.generation,
        policyVersion: 1,
        operations: [{ operation, sourcePath: null }],
      },
      FIRST,
    );
    if (registered.kind !== 'registered') throw new Error('the batch must register');
    const { batchKey } = registered.batch;
    session.journal.recordOutcome(batchKey, 0, {
      state: 'applied',
      receipt: {
        item,
        result: { state: 'present', path: textPath, version: 'ofs1.committed-asset' },
        produced: [{ resource: { kind: 'document', itemId: retiredId }, version: 'ofs1.retired' }],
        commitId: randomUUID(),
      },
    });
    session.journal.markTerminal(batchKey, `sha256:${'c'.repeat(64)}`);
    vi.spyOn(session.executor, 'acknowledge').mockResolvedValue(true);
    vi.mocked(session.api.snapshot).mockClear();
    local.settle.mockResolvedValue('done');

    await session.exclusive(async () => {});

    expect(session.api.snapshot).not.toHaveBeenCalled();
    expect(local.settle).toHaveBeenCalledWith(
      expect.objectContaining({
        operation,
        source: '',
        localSource: pageSource,
        assetEtag: null,
        assetByteLength: null,
      }),
    );
    expect(session.journal.readBatch(batchKey)).toMatchObject({
      state: 'terminal',
      operations: [{ localPhase: 'done' }],
    });
  });

  test.each(['parts', 'unreachable', 'auth', 'missing', 'moved'] as const)(
    'approved asset recovery preserves its parts etag or retains the local result when the lookup is %s',
    async (reply) => {
      const { local, logger } = await approvedDeletion();
      const item = { kind: 'asset' as const, itemId: randomUUID() };
      const operation: FolderSyncOperation = {
        kind: 'asset_update',
        operationId: 'asset-review',
        dependsOn: [],
        guards: [],
        path: 'image.png',
        item: { resource: item, expected: { kind: 'snapshot', version: 'ofs1.before' } },
        content: { digest: `sha256:${'a'.repeat(64)}`, length: 100, contentType: 'image/png' },
      };
      const registered = await session.executor.register(
        {
          origin: 'approved',
          reviewId: randomUUID(),
          reviewRevision: 0,
          safetyGeneration: gate.generation,
          policyVersion: 1,
          operations: [{ operation, sourcePath: 'image.png' }],
        },
        FIRST,
      );
      if (registered.kind !== 'registered') throw new Error('the batch must register');
      const { batchKey } = registered.batch;
      session.journal.recordOutcome(batchKey, 0, {
        state: 'applied',
        receipt: {
          item,
          result: { state: 'present', path: 'image.png', version: 'ofs1.applied' },
          produced: [],
          commitId: randomUUID(),
        },
      });
      session.journal.markTerminal(batchKey, `sha256:${'c'.repeat(64)}`);
      vi.mocked(session.api.snapshot).mockImplementation(async () => {
        if (reply === 'unreachable') throw new TypeError('the lookup connection was lost');
        if (reply === 'auth') throw new DaemonAuthenticationError(401);
        return {
          entries:
            reply === 'missing'
              ? []
              : [
                  {
                    index: 0,
                    subject: { kind: 'item', item },
                    kind: 'asset',
                    item,
                    version: reply === 'moved' ? 'ofs1.later' : 'ofs1.applied',
                    path: 'image.png',
                    parent: { kind: 'root' },
                    pathVersion: 'ofs1.path',
                    content: {
                      digest: { kind: 'sha256_parts', partSize: 5242880, value: 'b'.repeat(64) },
                      length: 100,
                      contentType: 'image/png',
                    },
                  },
                ],
          dependencies: [],
        };
      });
      vi.spyOn(session.executor, 'acknowledge').mockResolvedValue(true);
      await session.exclusive(async () => {});
      if (reply === 'parts') {
        expect(local.settle).toHaveBeenCalledWith(
          expect.objectContaining({
            assetEtag: `"sha256-parts-5242880-${'b'.repeat(64)}"`,
          }),
        );
        expect(logger.error).not.toHaveBeenCalled();
      } else {
        expect(local.settle).not.toHaveBeenCalled();
        expect(session.journal.readBatch(batchKey)?.operations[0]?.localPhase).toBe('retained');
        expect(logger.error).toHaveBeenCalledWith(
          expect.objectContaining({
            batchKey,
            operationId: 'asset-review',
            failureCode: expect.any(String),
            err: expect.any(Error),
          }),
          expect.any(String),
        );
      }
    },
  );

  test('a pause during a registered reviewed document read remains a held executor stop', async () => {
    const { runner, batch } = await approvedDeletion();
    const path = 'document.md';
    const bytes = Buffer.from('# Reviewed document\n');
    writeFileSync(join(base, 'folder', path), bytes);
    const digest = createHash('sha256').update(bytes).digest('hex');
    vi.mocked(session.api.snapshot).mockResolvedValue({
      entries: [
        {
          index: 0,
          subject: { kind: 'path', path },
          kind: 'absent',
          path,
          parent: { kind: 'root' },
          pathVersion: 'ofs1.absent',
        },
      ],
      dependencies: [],
    });
    const original = batch.snapshot.operations[0];
    if (original === undefined) throw new Error('fixture operation missing');
    const snapshot = buildReviewSnapshot({
      ...batch.snapshot,
      operations: [
        {
          ...original,
          kind: 'create',
          itemId: null,
          sourcePath: null,
          destinationPath: path,
          local: { path, presence: { kind: 'present', digest } },
          intendedDigest: digest,
          expectedCloud: [{ kind: 'absent', path, version: 'ofs1.absent' }],
        },
      ],
    });
    let registered = false;
    let paused = false;
    const register = session.api.registerBatch.bind(session.api);
    vi.spyOn(session.api, 'registerBatch').mockImplementation(async (...args) => {
      const result = await register(...args);
      registered = true;
      return result;
    });
    const { open } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const originalOpen = vi.mocked(filesystem.open).getMockImplementation();
    onTestFinished(() => vi.mocked(filesystem.open).mockImplementation(originalOpen ?? open));
    vi.mocked(filesystem.open).mockImplementation(async (...args) => {
      const handle = await open(...args);
      const stat = handle.stat.bind(handle);
      vi.spyOn(handle, 'stat').mockImplementation(async (...statArgs) => {
        const value = await stat(...statArgs);
        if (registered && !paused && String(args[0]) === join(base, 'folder', path)) {
          paused = true;
          gate.raise('branch-mismatch', { cause: 'during-read' });
        }
        return value;
      });
      return handle;
    });
    let stopped: unknown;
    const run = session.executor.run.bind(session.executor);
    vi.spyOn(session.executor, 'run').mockImplementation(async (...args) => {
      const result = await run(...args);
      stopped = result;
      return result;
    });
    const result = await runner.run({ ...batch, snapshot });
    expect(paused).toBe(true);
    expect(stopped).toMatchObject({ kind: 'stopped', cause: { kind: 'held' } });
    expect(result).toMatchObject({
      kind: 'interrupted',
      message: expect.stringContaining('because folder sync paused'),
    });
    expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
  });

  async function approvedAsset(path = 'image.png') {
    const { runner, batch } = await approvedDeletion();
    const bytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
      'base64',
    );
    writeFileSync(join(base, 'folder', path), bytes);
    const digest = createHash('sha256').update(bytes).digest('hex');
    vi.mocked(session.api.snapshot).mockResolvedValue({
      entries: [
        {
          index: 0,
          subject: { kind: 'path', path },
          kind: 'absent',
          path,
          parent: { kind: 'root' },
          pathVersion: 'ofs1.absent',
        },
      ],
      dependencies: [],
    });
    const snapshot = buildReviewSnapshot({
      ...batch.snapshot,
      operations: [
        {
          operationId: 'review-image',
          entity: 'review-image',
          kind: 'create',
          lane: 'asset',
          itemId: null,
          sourcePath: null,
          destinationPath: path,
          local: { path, presence: { kind: 'present', digest } },
          intendedDigest: digest,
          expectedCloud: [{ kind: 'absent', path, version: 'ofs1.absent' }],
          dependsOn: [],
          derived: false,
          outsideBinding: false,
          conflictId: null,
        },
      ],
    });
    return { runner, batch: { ...batch, snapshot }, path, bytes };
  }

  test.each(['new', 'kept', 'update'] as const)(
    'an approved %s attachment sends no page demotion mark and preserves intent after upload refusal',
    async (kind) => {
      const { runner, batch, path } = await approvedAsset(
        kind === 'new' ? 'image.png' : 'notes.md',
      );
      if (kind !== 'new') custody.assets.recordPageDemotion(WORKSPACE, path as RelPath, Date.now());
      let snapshot = batch.snapshot;
      if (kind === 'update') {
        const item = { kind: 'asset' as const, itemId: randomUUID() };
        vi.mocked(session.api.snapshot).mockResolvedValue({
          entries: [
            {
              index: 0,
              subject: { kind: 'path', path },
              kind: 'asset',
              path,
              item,
              version: 'ofs1.before',
              parent: { kind: 'root' },
              pathVersion: 'ofs1.path',
              content: {
                digest: { kind: 'sha256', value: 'a'.repeat(64) },
                length: 100,
                contentType: 'image/png',
              },
            },
          ],
          dependencies: [],
        });
        snapshot = buildReviewSnapshot({
          ...batch.snapshot,
          operations: batch.snapshot.operations.map((operation) => ({
            ...operation,
            kind: 'update',
            itemId: serverItemKey(item),
            sourcePath: null,
            expectedCloud: [
              { kind: 'version', itemId: serverItemKey(item), version: 'ofs1.before' },
            ],
          })),
        });
      }
      cloud.overrides.push((seen) =>
        seen.path.endsWith('/uploads')
          ? Response.json({ code: 'STORAGE_FULL', message: 'Storage refused' }, { status: 507 })
          : undefined,
      );

      expect(await runner.run({ ...batch, snapshot })).toMatchObject({
        kind: 'interrupted',
        message: expect.stringContaining('storage-full'),
      });

      const requests = cloud.requests((seen) => seen.path.endsWith('/uploads'));
      expect(requests).toHaveLength(1);
      expect(requests[0]?.body).toHaveProperty(['target', 'kind'], 'folder_sync');
      expect(requests[0]?.body).not.toHaveProperty(['target', 'demotesPage']);
      expect(requests[0]?.body).not.toHaveProperty('demotesPage');
      expect(custody.assets.demotesPageAt(WORKSPACE, pathFold(path))).toBe(kind !== 'new');
      expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
    },
  );

  test.each(['present', 'unavailable', 'changed'] as const)(
    'recovery consumes a confirmed asset-create demotion before its metadata is %s and a second recovery is harmless',
    async (metadata) => {
      const { local } = await approvedDeletion();
      const path = 'notes.md' as RelPath;
      custody.assets.recordPageDemotion(WORKSPACE, path, Date.now());
      const item = { kind: 'asset' as const, itemId: randomUUID() };
      const operation: FolderSyncOperation = {
        kind: 'asset_create',
        operationId: 'kept-file',
        dependsOn: [],
        guards: [],
        path,
        destination: {
          resource: { kind: 'path', path, parent: { kind: 'root' } },
          predicate: 'absent',
          expected: { kind: 'snapshot', version: 'ofs1.absent' },
        },
        effects: { createsFolders: [] },
        content: { digest: `sha256:${'a'.repeat(64)}`, length: 100, contentType: 'text/markdown' },
      };
      const registered = await session.executor.register(
        {
          origin: 'approved',
          reviewId: randomUUID(),
          reviewRevision: 0,
          safetyGeneration: gate.generation,
          policyVersion: 1,
          operations: [{ operation, sourcePath: path }],
        },
        FIRST,
      );
      if (registered.kind !== 'registered') throw new Error('the batch must register');
      const { batchKey } = registered.batch;
      session.journal.recordOutcome(batchKey, 0, {
        state: 'applied',
        receipt: {
          item,
          result: { state: 'present', path, version: 'ofs1.applied' },
          produced: [],
          commitId: randomUUID(),
        },
      });
      session.journal.markTerminal(batchKey, `sha256:${'c'.repeat(64)}`);
      vi.mocked(session.api.snapshot).mockRestore();
      const pendingAtLookup: boolean[] = [];
      cloud.overrides.push((seen) => {
        if (!seen.path.endsWith('/snapshot')) return undefined;
        pendingAtLookup.push(custody.assets.demotesPageAt(WORKSPACE, pathFold(path)));
        if (metadata === 'unavailable') return new Response('offline', { status: 503 });
        return Response.json({
          id: `sha256:${'b'.repeat(64)}`,
          page: { kind: 'complete' },
          entries: [
            {
              index: 0,
              subject: { kind: 'item', item },
              kind: 'asset',
              item,
              path,
              version: metadata === 'changed' ? 'ofs1.later' : 'ofs1.applied',
              parent: { kind: 'root' },
              pathVersion: 'ofs1.path',
              content: {
                digest: { kind: 'sha256', value: 'a'.repeat(64) },
                length: 100,
                contentType: 'text/markdown',
              },
            },
          ],
          dependencies: [],
        });
      });

      await session.exclusive(async () => {});

      expect(custody.assets.demotesPageAt(WORKSPACE, pathFold(path))).toBe(false);
      expect(pendingAtLookup).toEqual([false]);
      expect(session.journal.readBatch(batchKey)).toMatchObject({
        state: 'acknowledged',
        operations: [
          { remote: 'applied', localPhase: metadata === 'present' ? 'not-required' : 'retained' },
        ],
      });
      expect(local.settle).toHaveBeenCalledTimes(metadata === 'present' ? 1 : 0);
      const lookups = cloud.requests((seen) => seen.path.endsWith('/snapshot')).length;
      expect(lookups).toBe(1);
      await session.exclusive(async () => {});
      expect(cloud.requests((seen) => seen.path.endsWith('/snapshot'))).toHaveLength(lookups);
      expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
    },
  );

  test.each([
    ['changed', new DocumentAdmissionRefused()],
    [
      'unavailable without a rule change',
      new IgnorePolicyUnavailableError('policy read failed', {
        cause: Object.assign(new Error('policy read failed'), { code: 'EIO' }),
      }),
    ],
  ] as const)(
    'admission %s after registration is a typed zero-send failure and leaves the operation unsent',
    async (_cause, failure) => {
      let refused = false;
      const { runner, batch } = await approvedDeletion(() => {
        if (refused) throw failure;
      });
      const register = session.api.registerBatch.bind(session.api);
      vi.spyOn(session.api, 'registerBatch').mockImplementation(async (...args) => {
        const result = await register(...args);
        refused = true;
        return result;
      });
      expect(await runner.run(batch)).toMatchObject({
        kind: 'failed',
        failureCode: 'admission-changed',
      });
      expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
      expect(session.journal.batches()[0]?.operations[0]).toMatchObject({
        remote: 'unsent',
        attempted: false,
      });
      expect(gate.has('batch-interrupted')).toBe(false);
    },
  );

  test('an admission failure after the durable sent boundary preserves an unknown outcome instead of claiming zero sent', async () => {
    let checks = 0;
    const { runner, batch } = await approvedDeletion(() => {
      if (++checks >= 2) throw new Error('synthetic admission lost after sent marker');
    });
    expect(await runner.run(batch)).toMatchObject({
      kind: 'interrupted',
      message: expect.stringContaining('1 are still being checked'),
    });
    expect(session.journal.batches()[0]?.operations[0]).toMatchObject({
      remote: 'sent',
      attempted: true,
    });
    expect(session.status().pendingOutcomeCount).toBe(1);
    expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
  });

  test('freshly incomplete rename dependencies are refused with path detail before registration', async () => {
    const { runner, batch } = await approvedDeletion();
    const observed = await session.api.snapshot(FIRST, []);
    const entry = observed.entries[0];
    if (entry?.kind !== 'document') throw new Error('the source document must exist');
    const operation = batch.snapshot.operations[0];
    if (operation === undefined) throw new Error('the reviewed operation must exist');
    vi.mocked(session.api.snapshot).mockImplementation(async (_identity, _subjects, renames) => ({
      entries:
        renames === undefined
          ? [
              ...observed.entries,
              {
                index: 1,
                subject: { kind: 'path', path: 'renamed.md' },
                kind: 'absent',
                path: 'renamed.md',
                parent: { kind: 'root' },
                pathVersion: 'ofs1.absent',
              },
            ]
          : [],
      dependencies:
        renames === undefined
          ? []
          : [
              {
                index: 0,
                rename: { item: entry.item, toPath: 'renamed.md' },
                kind: 'incomplete',
                reason: 'too_large',
              },
            ],
    }));
    const snapshot = buildReviewSnapshot({
      ...batch.snapshot,
      operations: [
        {
          ...operation,
          kind: 'rename',
          destinationPath: 'renamed.md',
          local: {
            path: 'renamed.md',
            presence: { kind: 'present', digest: 'synthetic-reviewed-digest' },
          },
          expectedCloud: [
            ...operation.expectedCloud,
            { kind: 'absent', path: 'renamed.md', version: 'ofs1.absent' },
          ],
        },
      ],
    });
    expect(await runner.run({ ...batch, snapshot })).toMatchObject({
      kind: 'stale',
      staleReasons: [
        {
          code: 'dependencies-incomplete',
          subject: 'reviewed.md',
          dependency: { path: 'reviewed.md', reason: 'too-large' },
        },
      ],
    });
    expect(session.journal.batches()).toEqual([]);
    expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
  });

  test.each([
    ['blocked', 'registration-incompatible'],
    ['unknown', 'registration-pending'],
    ['server-error', 'registration-pending'],
    ['refused', 'registration-refused'],
  ] as const)(
    'an approved %s registration is a typed zero-operation failure without a partial-apply hold',
    async (reply, failureCode) => {
      const { runner, batch } = await approvedDeletion();
      cloud.overrides.push((seen) => {
        if (seen.method !== 'POST' || !seen.path.endsWith('/batches')) return undefined;
        if (reply === 'unknown') throw new TypeError('synthetic cloud unavailable');
        if (reply === 'server-error') return refusal(500, 'INTERNAL_SERVER_ERROR', {});
        return reply === 'blocked'
          ? Response.json({})
          : refusal(400, 'FOLDER_SYNC_MANIFEST_INVALID', { problems: [] });
      });
      expect(await runner.run(batch)).toMatchObject({ kind: 'failed', failureCode });
      expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
      expect(session.journal.batches()).toHaveLength(1);
      expect(
        session.journal
          .batches()[0]
          ?.operations.every((operation) => operation.remote === 'unsent'),
      ).toBe(true);
      expect(gate.has('batch-interrupted')).toBe(false);
      expect(session.status().pendingOutcomeCount).toBe(0);
      if (reply === 'unknown' || reply === 'server-error') {
        const intent = session.journal.batches()[0];
        cloud.overrides.pop();
        await session.exclusive(async () => {});
        expect(session.journal.unacknowledged()).toEqual([]);
        expect(
          new Set(
            cloud
              .requests((seen) => seen.method === 'POST' && seen.path.endsWith('/batches'))
              .map((seen) => seen.body?.idempotencyKey),
          ),
        ).toEqual(new Set([intent?.idempotencyKey]));
        expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
        expect(gate.has('batch-interrupted')).toBe(false);
      }
    },
  );

  test.each([
    ['snapshot', 'forbidden', 'cloud-access-refused'],
    ['snapshot', 'outdated', 'client-update-required'],
    ['snapshot', 'identity', 'binding-refused'],
    ['snapshot', 'malformed', 'cloud-incompatible'],
    ['registration', 'forbidden', 'cloud-access-refused'],
    ['registration', 'outdated', 'client-update-required'],
    ['registration', 'identity', 'binding-refused'],
  ] as const)(
    'a real %s %s refusal has the matching zero-send remedy %s',
    async (stage, reply, failureCode) => {
      const { runner, batch } = await approvedAsset();
      if (stage === 'snapshot') vi.mocked(session.api.snapshot).mockRestore();
      cloud.overrides.push((seen) => {
        if (
          !(stage === 'snapshot'
            ? seen.path.endsWith('/snapshot')
            : seen.method === 'POST' && seen.path.endsWith('/batches'))
        )
          return undefined;
        if (reply === 'forbidden') return refusal(403, 'FORBIDDEN', {});
        if (reply === 'outdated')
          return refusal(409, 'CONFLICT', {
            reason: 'client-outdated',
            minAppVersion: '9.0.0',
            appVersion: '1.0.0',
          });
        if (reply === 'identity')
          return refusal(409, 'FOLDER_SYNC_BINDING_NOT_CURRENT', {
            folderSyncRefusal: 'binding_revoked',
            committed: false,
          });
        return Response.json({});
      });
      expect(await runner.run(batch)).toMatchObject({ kind: 'failed', failureCode });
      expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
      expect(gate.has('batch-interrupted')).toBe(false);
      expect(
        session.journal
          .batches()
          .every((entry) => entry.operations.every((op) => op.remote === 'unsent')),
      ).toBe(true);
    },
  );

  test.each(['cloud-unavailable', 'authentication-required', 'local-unreadable'] as const)(
    'a reviewed preflight reports typed %s without claiming another failure cause or sending operations',
    async (failureCode) => {
      const { runner, batch } = await approvedAsset();
      if (failureCode === 'local-unreadable')
        vi.mocked(filesystem.open).mockRejectedValueOnce(
          Object.assign(new Error('synthetic local permission failure'), { code: 'EACCES' }),
        );
      else if (failureCode === 'authentication-required')
        vi.mocked(session.api.snapshot).mockRejectedValueOnce(new DaemonAuthenticationError(401));
      else {
        vi.mocked(session.api.snapshot).mockRestore();
        cloud.overrides.push((seen) => {
          if (seen.path.endsWith('/snapshot')) throw new TypeError('synthetic offline snapshot');
          return undefined;
        });
      }
      expect(await runner.run(batch)).toMatchObject({ kind: 'failed', failureCode });
      expect(session.journal.batches()).toEqual([]);
      expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
      expect(gate.has('batch-interrupted')).toBe(false);
    },
  );

  test.each([
    ['storage-full', 'STORAGE_FULL', 'storage-full'],
    ['storage-quota-exceeded', 'STORAGE_QUOTA_EXCEEDED', 'over-quota'],
    ['storage-limit-reached', 'STORAGE_LIMIT_REACHED', 'storage-limit'],
  ])(
    'an actual approved upload refusal %s reports its cause and attachment path',
    async (_problem, code, reason) => {
      const { runner, batch, path } = await approvedAsset();
      cloud.overrides.push((seen) =>
        seen.path.endsWith('/uploads')
          ? Response.json({ code, message: 'Storage refused' }, { status: 507 })
          : undefined,
      );
      const result = await runner.run(batch);
      expect(result).toMatchObject({
        kind: 'interrupted',
        message: expect.stringContaining(reason),
      });
      expect(result).toMatchObject({ message: expect.stringContaining(path) });
      expect(cloud.requests((seen) => seen.path.endsWith('/uploads'))).toHaveLength(1);
      expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
      expect(session.status().outcomes).toMatchObject({ applied: 0, checking: 0, notAttempted: 1 });
    },
  );

  test.each([
    ['absent', 'local-changed'],
    ['refused', 'local-path-refused'],
  ])(
    'an approved attachment preflight distinguishes %s as %s before registration',
    async (state, code) => {
      const { runner, batch, path, bytes } = await approvedAsset();
      const local = join(base, 'folder', path);
      unlinkSync(local);
      if (state === 'refused') {
        const outside = join(base, 'private-outside.png');
        writeFileSync(outside, bytes);
        symlinkSync(outside, local);
      }
      expect(await runner.run(batch)).toMatchObject({
        kind: 'stale',
        staleReasons: [{ code, subject: path }],
      });
      expect(
        cloud.requests((seen) => seen.method === 'POST' && seen.path.endsWith('/batches')),
      ).toEqual([]);
      expect(cloud.requests((seen) => seen.path.endsWith('/uploads'))).toEqual([]);
      expect(session.journal.batches()).toEqual([]);
    },
  );

  test('an attachment replaced by an escaping symlink after planning is never opened or uploaded even when its digest matches', async () => {
    const { runner, batch, path, bytes } = await approvedAsset();
    const outside = join(base, 'private-outside.png');
    const local = join(base, 'folder', path);
    writeFileSync(outside, bytes);
    let swapped = false;
    const openedAfterSwap: unknown[] = [];
    const { open } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const spy = vi.spyOn(filesystem, 'open').mockImplementation((...args) => {
      if (swapped && (args[0] === outside || args[0] === local)) openedAfterSwap.push(args[0]);
      return open(...args);
    });
    const register = session.api.registerBatch.bind(session.api);
    vi.spyOn(session.api, 'registerBatch').mockImplementation(async (...args) => {
      const registered = await register(...args);
      unlinkSync(local);
      symlinkSync(outside, local);
      swapped = true;
      return registered;
    });
    try {
      const result = await runner.run(batch);
      expect(swapped).toBe(true);
      expect(spy).toHaveBeenCalled();
      expect(openedAfterSwap).toEqual([]);
      expect(result).toMatchObject({
        kind: 'interrupted',
        message: expect.stringContaining('path-refused'),
      });
      expect(cloud.requests((seen) => seen.path.endsWith('/uploads'))).toEqual([]);
      expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
      expect(session.status().outcomes).toMatchObject({ applied: 0, checking: 0, notAttempted: 1 });
    } finally {
      spy.mockRestore();
    }
  });

  test('an approved attachment read denied after planning reports EACCES and its path without sending bytes', async () => {
    const { runner, batch, path } = await approvedAsset();
    const local = join(base, 'folder', path);
    const error = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    let deny = false;
    const { open } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const spy = vi.spyOn(filesystem, 'open').mockImplementation((...args) => {
      if (deny && args[0] === local) return Promise.reject(error);
      return open(...args);
    });
    const register = session.api.registerBatch.bind(session.api);
    vi.spyOn(session.api, 'registerBatch').mockImplementation(async (...args) => {
      const result = await register(...args);
      deny = true;
      return result;
    });
    try {
      const result = await runner.run(batch);
      expect(deny).toBe(true);
      expect(result).toMatchObject({
        kind: 'interrupted',
        message: expect.stringContaining('EACCES'),
      });
      expect(result).toMatchObject({ message: expect.stringContaining(path) });
      expect(cloud.requests((seen) => seen.path.endsWith('/uploads'))).toEqual([]);
      expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
      expect(session.status().outcomes).toMatchObject({ applied: 0, checking: 0, notAttempted: 1 });
    } finally {
      spy.mockRestore();
    }
  });

  test.each(['storage-full', 'EACCES'])(
    'an approved %s content stop names the failure and path and logs the operation',
    async (reason) => {
      const { runner, batch } = await approvedDeletion();
      const run = session.executor.run.bind(session.executor);
      vi.spyOn(session.executor, 'run').mockImplementation((key, hooks) =>
        run(key, {
          ...hooks,
          content: async () => {
            throw new FolderSyncContentStop({
              kind: 'failed',
              message: `${reason}: reviewed.md could not be read or uploaded`,
            });
          },
        }),
      );
      const warn = vi.spyOn(silent, 'warn');
      const result = await runner.run(batch);
      expect(result).toMatchObject({
        kind: 'interrupted',
        message: expect.stringContaining(reason),
      });
      expect(result).toMatchObject({ message: expect.stringContaining('reviewed.md') });
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: 'document-delete',
          cause: 'failed',
          message: expect.stringContaining(reason),
        }),
        expect.any(String),
      );
      expect(session.status().outcomes).toMatchObject({
        applied: 0,
        refused: 0,
        checking: 0,
        notAttempted: 1,
      });
    },
  );

  test('an approved operation the safety gate refuses at its last check before sending counts as not attempted', async () => {
    const { runner, batch } = await approvedDeletion();
    const journal = custody.folderSyncJournalFor(WORKSPACE);
    readCredentials = async () => {
      if (journal.batches().some((entry) => entry.operations.some((op) => op.remote === 'sent')))
        gate.enterSettling();
      return { Cookie: 'session=one' };
    };
    const result = await runner.run(batch);
    expect(result.kind).toBe('interrupted');
    expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toEqual([]);
    expect(session.status().outcomes).toMatchObject({
      applied: 0,
      refused: 0,
      checking: 0,
      notAttempted: 1,
    });
  });

  test('an unreadable journal after an applied review reports unknown counts and autonomously recovers instead of rejecting', async () => {
    const { runner, batch, logger } = await approvedDeletion();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let fail = true;
    cloud.overrides.push((seen) => {
      if (fail && seen.path.endsWith('/acknowledge')) throw new DaemonAuthenticationError();
      return undefined;
    });
    const error = new Error('SQLITE_BUSY: approved batch journal cannot be read');
    const batches = vi.spyOn(session.journal, 'batches').mockImplementation(() => {
      throw error;
    });
    try {
      await expect(runner.run(batch)).resolves.toMatchObject({
        kind: 'interrupted',
        message: expect.stringContaining('could not confirm'),
      });
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: error }),
        expect.any(String),
      );
      expect(session.journal.unacknowledged()[0]?.operations[0]?.remote).toBe('applied');
      batches.mockRestore();
      fail = false;
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(session.journal.unacknowledged()).toEqual([]));
      expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toHaveLength(1);
    } finally {
      batches.mockRestore();
      try {
        await session.stop();
      } finally {
        vi.useRealTimers();
      }
    }
  });

  test.each(['settle', 'acknowledge'])(
    'authentication lost during %s after an approved operation preserves applied truth and recovers',
    async (where) => {
      const { runner, batch } = await approvedDeletion();
      let fail = true;
      cloud.overrides.push((seen) => {
        if (
          fail &&
          (where === 'settle'
            ? seen.method === 'GET' && /\/batches\/[^/]+$/.test(seen.path)
            : seen.path.endsWith('/acknowledge'))
        )
          throw new DaemonAuthenticationError();
        return undefined;
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const result = await runner.run(batch);
        expect(result).toMatchObject({
          kind: 'interrupted',
          message: expect.stringContaining('1 of 1'),
        });
        expect(result).toMatchObject({ message: expect.stringContaining('checking') });
        expect(result).not.toMatchObject({
          message: expect.stringContaining('Nothing new was applied'),
        });
        expect(session.status().outcomes).toMatchObject({ applied: 1, refused: 0, checking: 0 });
        expect(session.journal.unacknowledged()[0]).toMatchObject({ origin: 'approved' });
        fail = false;
        await vi.advanceTimersByTimeAsync(59_999);
        expect(session.journal.unacknowledged()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(() => expect(session.journal.unacknowledged()).toEqual([]));
        expect(cloud.requests((seen) => seen.path.includes('/operations/'))).toHaveLength(1);
      } finally {
        try {
          await session.stop();
        } finally {
          vi.useRealTimers();
        }
      }
    },
  );

  test('manifest_incomplete at finalize resends the missing pages and finalizes again under the same identity', async () => {
    const current = await session.ready();
    const operations = Array.from(
      { length: FOLDER_SYNC_LIMITS.operationsPerBatch + 1 },
      (_, index) => deleteOperation(index),
    );
    let incomplete = true;
    cloud.overrides.push((seen) => {
      if (!seen.path.endsWith('/finalize') || !incomplete) return undefined;
      incomplete = false;
      const staged = [...cloud.batches.values()][0];
      if (staged !== undefined) {
        staged.pagesReceived = 1;
        staged.operations.splice(FOLDER_SYNC_LIMITS.operationsPerBatch);
      }
      return refusal(409, 'FOLDER_SYNC_MANIFEST_INCOMPLETE', {}, { 'retry-after': '2' });
    });
    const registered = await session.executor.register(
      {
        origin: 'approved',
        reviewId: 'review-1',
        reviewRevision: 1,
        safetyGeneration: gate.generation,
        policyVersion: 1,
        operations: operations.map((operation) => ({ operation, sourcePath: null })),
      },
      current,
    );
    expect(registered.kind).toBe('registered');
    const pages = cloud.requests((seen) => seen.path.endsWith('/pages'));
    expect(pages.map((seen) => seen.body?.page)).toEqual([0, 1, 1]);
    expect(cloud.requests((seen) => seen.path.endsWith('/finalize'))).toHaveLength(2);
    expect(
      new Set(
        cloud
          .requests((seen) => seen.method === 'POST' && !isRegistration(seen))
          .map((seen) => seen.body?.incarnationId),
      ),
    ).toEqual(new Set([FIRST.incarnationId]));
  });

  test('a staged registration refused while staging seals the staged batch so the incarnation is free again', async () => {
    const current = await session.ready();
    cloud.overrides.push((seen) =>
      seen.path.endsWith('/pages') ? refusal(409, 'FOLDER_SYNC_PAGE_CONFLICT', {}) : undefined,
    );
    const operations = Array.from(
      { length: FOLDER_SYNC_LIMITS.operationsPerBatch + 1 },
      (_, index) => deleteOperation(index),
    );
    const registered = await session.executor.register(
      {
        origin: 'approved',
        reviewId: 'review-2',
        reviewRevision: 1,
        safetyGeneration: gate.generation,
        policyVersion: 1,
        operations: operations.map((operation) => ({ operation, sourcePath: null })),
      },
      current,
    );
    expect(registered.kind).toBe('refused');
    const staged = [...cloud.batches.values()][0];
    expect(cloud.requests((seen) => seen.path.endsWith('/seal')).map((seen) => seen.path)).toEqual([
      `/folder-sync/bindings/${FIRST.bindingId}/batches/${staged?.batchId}/seal`,
    ]);
  });

  test('a manifest past the staged byte or operation cap is refused before anything is sent or journaled', async () => {
    const current = await session.ready();
    const longPath = (index: number) => `${'d'.repeat(3_900)}/${index}.md`;
    const heavy: PlannedOperation[] = Array.from({ length: 5_000 }, (_, index) => ({
      operation: deleteOperation(index, longPath(index)),
      sourcePath: null,
    }));
    const before = cloud.seen.length;
    await expect(
      session.executor.register(
        {
          origin: 'approved',
          reviewId: 'review-3',
          reviewRevision: 1,
          safetyGeneration: gate.generation,
          policyVersion: 1,
          operations: heavy,
        },
        current,
      ),
    ).rejects.toThrow(FolderSyncManifestTooLargeError);
    expect(cloud.seen.length).toBe(before);
    expect(custody.folderSyncJournalFor(WORKSPACE).batches()).toEqual([]);

    const many = Array.from(
      { length: FOLDER_SYNC_LIMITS.stagedOperationsPerBatch + 1 },
      (_, index) => deleteOperation(index),
    );
    expect(() => assertManifestFits(many)).toThrow(FolderSyncManifestTooLargeError);
    expect(() =>
      assertManifestFits(many.slice(0, FOLDER_SYNC_LIMITS.operationsPerBatch + 1)),
    ).not.toThrow();
  });
});

describe('staged manifest size', () => {
  function canonical(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value !== null && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      return `{${Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
        .join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
  }

  test('counts the UTF-8 bytes of each page of canonical JSON, as the cloud does', () => {
    const operations = Array.from(
      { length: FOLDER_SYNC_LIMITS.operationsPerBatch + 7 },
      (_, index) => deleteOperation(index, `notes/é-文書-${index}.md`),
    );
    const size = FOLDER_SYNC_LIMITS.operationsPerBatch;
    const expected =
      new TextEncoder().encode(canonical(operations.slice(0, size))).byteLength +
      new TextEncoder().encode(canonical(operations.slice(size))).byteLength;
    expect(storedSpellingManifestBytes(operations)).toBe(expected);
  });

  test('counts an after_operation expectation in the spelling the cloud stores', () => {
    const published = {
      ...deleteOperation(1),
      item: {
        resource: { kind: 'document' as const, itemId: randomUUID() },
        expected: { kind: 'after_operation' as const, operationId: 'op-0' },
      },
    };
    const stored = {
      ...published,
      kind: 'document-delete',
      item: { ...published.item, expected: { kind: 'afterOperation', operationId: 'op-0' } },
    };
    expect(storedSpellingManifestBytes([published, published])).toBe(
      new TextEncoder().encode(JSON.stringify([stored, stored])).byteLength,
    );
  });
});
