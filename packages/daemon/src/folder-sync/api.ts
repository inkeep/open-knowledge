import { randomUUID } from 'node:crypto';
import {
  classifyPublicApiError,
  createPublicApiClient,
  FOLDER_SYNC_LIMITS,
  type FolderSyncBatch,
  type FolderSyncBinding,
  type FolderSyncOperation,
  type FolderSyncOperationKind,
  type FolderSyncRefusalReason,
  folderSyncRefusalRetryable,
  type OperationRefusalReason,
  type PublicApiClient,
  publicApiBrainAddress,
  refusalBlockedOnlyBy,
  WORKSPACE_READ_ONLY_REASON,
} from '@inkeep/openknowledge-core/public-api';
import { BrainAuthorizationRefusalSchema } from '@inkeep/openknowledge-core/public-api/brain-authorization-refusal';
import { brainUploadsUrl, createUploadClient } from '@inkeep/openknowledge-core/uploads';
import { REQUEST_ID_HEADER } from '@inkeep/openknowledge-server/public-api-boundary';
import { httpTimeoutSignal } from '../http-timeout.ts';
import { traceHeaders } from '../telemetry.ts';
import {
  DaemonAuthenticationError,
  type DaemonTransport,
  withRequestAdmission,
} from '../transport.ts';
import { AdmissionCheck } from './admission-check.ts';
import type { FolderSyncBindingIdentity } from './identity.ts';

type Procedures = PublicApiClient['brains']['folderSync'];

const FOLDER_SYNC_IDENTITY_REQUIRED =
  'folder_sync_identity_required' satisfies OperationRefusalReason;

type FolderSyncCapabilities = Awaited<ReturnType<Procedures['capabilities']['get']>>;
type FolderSyncReplacement = Awaited<ReturnType<Procedures['bindings']['replace']>>;
type SnapshotInput = Parameters<Procedures['bindings']['snapshot']['get']>[0];
export type FolderSyncSnapshotSubject = SnapshotInput['subjects'][number];
type FolderSyncSnapshotRename = SnapshotInput['renames'][number];
type SnapshotPage = Awaited<ReturnType<Procedures['bindings']['snapshot']['get']>>;
export type FolderSyncSnapshotEntry = SnapshotPage['entries'][number];
export type FolderSyncRenameDependency = SnapshotPage['dependencies'][number];
type FolderSyncOperationResult = Awaited<ReturnType<Procedures['batches']['execute']>>;
type ExecuteInput = Parameters<Procedures['batches']['execute']>[0];
export type FolderSyncOperationContent = NonNullable<ExecuteInput['content']>;

interface FolderSyncSnapshot {
  readonly entries: readonly FolderSyncSnapshotEntry[];
  readonly dependencies: readonly FolderSyncRenameDependency[];
}

export interface FolderSyncBatchHeader {
  readonly reviewId: string;
  readonly reviewRevision: number;
  readonly safetyGeneration: number;
  readonly policyVersion: number;
  readonly idempotencyKey: string;
}

export type FolderSyncFailure =
  | {
      readonly kind: 'refused';
      readonly status: number;
      readonly reason: FolderSyncRefusalReason;
      readonly retryable: boolean;
      readonly activeBatchId: string | null;
      readonly operations: readonly FolderSyncOperationKind[];
    }
  | { readonly kind: 'missing'; readonly resource: string }
  | { readonly kind: 'route-missing' }
  | {
      readonly kind: 'forbidden';
      readonly onlyWorkspaceReadOnly: boolean;
      readonly requiresEditAccess?: true;
    }
  | { readonly kind: 'not-supported'; readonly operations: readonly FolderSyncOperationKind[] }
  | { readonly kind: 'client-outdated' }
  | { readonly kind: 'identity-refused'; readonly refusal: string; readonly reason: string | null }
  | { readonly kind: 'unavailable'; readonly cause: string | null }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'invalid' };

const FOLDER_SYNC_REFUSALS = {
  invalid_manifest: true,
  operation_mismatch: true,
  content_mismatch: true,
  dependency_pending: true,
  terminal_details_compacted: true,
  not_supported: true,
  binding_revoked: true,
  stale_incarnation: true,
  batch_active: true,
  idempotency_conflict: true,
  manifest_mismatch: true,
  summary_mismatch: true,
  batch_not_terminal: true,
  replacement_conflict: true,
  storage_full: true,
  unavailable: true,
  batch_staging: true,
  page_out_of_order: true,
  page_conflict: true,
  manifest_incomplete: true,
  upload_incomplete: true,
  batch_closed: true,
  manifest_too_large: true,
} as const satisfies Record<FolderSyncRefusalReason, true>;

function refusalReasonOf(reason: string | null): FolderSyncRefusalReason | null {
  return reason !== null && Object.hasOwn(FOLDER_SYNC_REFUSALS, reason)
    ? (reason as FolderSyncRefusalReason)
    : null;
}

class FolderSyncCallError extends Error {
  readonly failure: FolderSyncFailure;

  constructor(what: string, failure: FolderSyncFailure, options?: { cause?: unknown }) {
    super(`folder sync ${what} failed (${describeFailure(failure)})`, options);
    this.name = 'FolderSyncCallError';
    this.failure = failure;
  }
}

function describeFailure(failure: FolderSyncFailure): string {
  switch (failure.kind) {
    case 'refused':
      return `${failure.status} ${failure.reason}`;
    case 'missing':
      return `missing ${failure.resource}`;
    case 'not-supported':
      return `not supported: ${failure.operations.join(', ') || 'folder sync'}`;
    case 'identity-refused':
      return `identity refused: ${failure.refusal}`;
    case 'unavailable':
      return failure.cause === null ? 'unavailable' : `unavailable: ${failure.cause}`;
    default:
      return failure.kind;
  }
}

export function failureOf(error: unknown): FolderSyncFailure | null {
  return error instanceof FolderSyncCallError ? error.failure : null;
}

function record(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function operationKinds(value: unknown): readonly FolderSyncOperationKind[] {
  return Array.isArray(value)
    ? value.filter((kind): kind is FolderSyncOperationKind => typeof kind === 'string')
    : [];
}

function errorData(error: unknown, defined: unknown): Readonly<Record<string, unknown>> | null {
  return record(defined) ?? record(Reflect.get(Object(error), 'data'));
}

const BRAIN_ACCESS_REFUSALS: ReadonlySet<string> = new Set([
  'INSUFFICIENT_ROLE',
  'WORKSPACE_READ_ONLY',
  'DOCUMENT_SHARE_ONLY',
  'BRAIN_SETTING_UP',
  'BRAIN_REOPENING',
  'BRAIN_CREATION_FAILED',
  'BRAIN_ACTION_SUPERSEDED',
]);

const EditAccessRefusalSchema = BrainAuthorizationRefusalSchema.pick({
  permission: true,
  reasons: true,
}).loose();

function classifyFolderSyncError(error: unknown, qualification?: 'edit-access'): FolderSyncFailure {
  const failure = classifyPublicApiError(error);
  const data = errorData(error, failure.defined ? failure.data : undefined);
  const reason = typeof data?.reason === 'string' ? data.reason : null;
  if (failure.source === 'transport') return { kind: 'unreachable' };
  if (failure.source === 'response') return { kind: 'malformed' };
  if (failure.source === 'unknown' || (failure.source === 'client' && failure.kind === 'internal'))
    return { kind: 'unreachable' };
  if (failure.source === 'client') return { kind: 'invalid' };
  const status = failure.status ?? 500;
  if (failure.kind === 'client-outdated') return { kind: 'client-outdated' };
  if (typeof data?.folderSyncRefusal === 'string')
    return { kind: 'identity-refused', refusal: data.folderSyncRefusal, reason };
  if (reason === FOLDER_SYNC_IDENTITY_REQUIRED)
    return { kind: 'identity-refused', refusal: reason, reason };
  if (reason === 'not_supported')
    return { kind: 'not-supported', operations: operationKinds(data?.operations) };
  if (failure.source === 'gateway') {
    if (status === 404) return { kind: 'route-missing' };
    if (status >= 500 || status === 429) return { kind: 'unavailable', cause: null };
    return { kind: 'malformed' };
  }
  if (status === 404) {
    const resource = typeof data?.resource === 'string' ? data.resource : null;
    if (resource === 'brain') return { kind: 'forbidden', onlyWorkspaceReadOnly: false };
    return resource === null ? { kind: 'route-missing' } : { kind: 'missing', resource };
  }
  if (status === 403 || (failure.cause !== undefined && BRAIN_ACCESS_REFUSALS.has(failure.cause))) {
    const refusal = qualification && EditAccessRefusalSchema.safeParse(data).data;
    return {
      kind: 'forbidden',
      onlyWorkspaceReadOnly: refusalBlockedOnlyBy(data, WORKSPACE_READ_ONLY_REASON),
      ...(refusal?.permission === 'can_edit' &&
      (refusal.reasons?.includes('insufficient_role') === true ||
        failure.cause === 'INSUFFICIENT_ROLE')
        ? { requiresEditAccess: true }
        : {}),
    };
  }
  if (status === 429) return { kind: 'unavailable', cause: 'rate-limited' };
  if (reason === 'unavailable' || (status >= 500 && reason === null && status !== 507))
    return { kind: 'unavailable', cause: typeof data?.cause === 'string' ? data.cause : null };
  const known = refusalReasonOf(reason);
  if (known !== null)
    return {
      kind: 'refused',
      status,
      reason: known,
      retryable:
        typeof data?.retryable === 'boolean' ? data.retryable : folderSyncRefusalRetryable(known),
      activeBatchId: typeof data?.activeBatchId === 'string' ? data.activeBatchId : null,
      operations: operationKinds(data?.operations),
    };
  if (reason !== null) return status === 400 ? { kind: 'invalid' } : { kind: 'malformed' };
  return status === 400 ? { kind: 'invalid' } : { kind: 'unavailable', cause: null };
}

async function call<T>(
  what: string,
  run: () => Promise<T>,
  qualification?: 'edit-access',
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof DaemonAuthenticationError) throw error;
    throw new FolderSyncCallError(what, classifyFolderSyncError(error, qualification), {
      cause: error,
    });
  }
}

export interface FolderSyncApi {
  discardUpload(uploadId: string): Promise<boolean>;
  readonly projectId: string;
  capabilities(): Promise<FolderSyncCapabilities>;
  registerBinding(clientBindingId: string): Promise<FolderSyncBinding>;
  replaceBinding(
    from: FolderSyncBindingIdentity,
    clientBindingId: string,
  ): Promise<FolderSyncReplacement>;
  snapshot(
    identity: FolderSyncBindingIdentity,
    subjects: readonly FolderSyncSnapshotSubject[],
    renames?: readonly FolderSyncSnapshotRename[],
  ): Promise<FolderSyncSnapshot>;
  registerBatch(
    identity: FolderSyncBindingIdentity,
    header: FolderSyncBatchHeader,
    operations: readonly FolderSyncOperation[],
  ): Promise<FolderSyncBatch>;
  stageBatch(
    identity: FolderSyncBindingIdentity,
    header: FolderSyncBatchHeader,
    manifestHash: string,
    operationCount: number,
  ): Promise<FolderSyncBatch>;
  putPage(
    identity: FolderSyncBindingIdentity,
    batchId: string,
    page: number,
    operations: readonly FolderSyncOperation[],
  ): Promise<FolderSyncBatch>;
  finalizeBatch(
    identity: FolderSyncBindingIdentity,
    batchId: string,
    manifestHash: string,
  ): Promise<FolderSyncBatch>;
  getBatch(identity: FolderSyncBindingIdentity, batchId: string): Promise<FolderSyncBatch>;
  sealBatch(
    identity: FolderSyncBindingIdentity,
    batchId: string,
    manifestHash: string,
  ): Promise<FolderSyncBatch>;
  acknowledgeBatch(
    identity: FolderSyncBindingIdentity,
    batchId: string,
    manifestHash: string,
    summaryDigest: string,
  ): Promise<FolderSyncBatch>;
  execute(
    identity: FolderSyncBindingIdentity,
    batchId: string,
    operationId: string,
    operationHash: string,
    content?: FolderSyncOperationContent,
    assertAdmitted?: () => void,
    dispatched?: () => void,
  ): Promise<FolderSyncOperationResult>;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size)
    out.push(items.slice(index, index + size));
  return out;
}

export function createFolderSyncApi(serverUrl: string, transport?: DaemonTransport): FolderSyncApi {
  const send = transport?.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
  const { projectId: brainId, ...address } = publicApiBrainAddress(serverUrl);
  const requestId = randomUUID();
  const clientFor = (assertAdmitted?: () => void, dispatched?: () => void) =>
    createPublicApiClient({
      validation: 'full',
      connection: { connectionType: 'folder_sync' },
      ...address,
      fetch: (url, init) => {
        const headers = new Headers(init.headers);
        for (const [name, value] of Object.entries(traceHeaders())) headers.set(name, value);
        headers.set(REQUEST_ID_HEADER, requestId);
        const signal =
          init.signal === undefined || init.signal === null
            ? httpTimeoutSignal()
            : AbortSignal.any([init.signal, httpTimeoutSignal()]);
        const dispatching: typeof send =
          dispatched === undefined
            ? send
            : (input, options) =>
                send(input, {
                  ...options,
                  assertAdmitted: () => {
                    options?.assertAdmitted?.();
                    dispatched();
                  },
                });
        const request =
          assertAdmitted === undefined
            ? dispatching
            : withRequestAdmission(dispatching, assertAdmitted);
        return request(String(url), { ...init, headers, signal, redirect: 'error' });
      },
    });
  const procedures = clientFor().brains.folderSync;
  const uploads = createUploadClient({
    connection: { connectionType: 'folder_sync' },
    uploadsUrl: () => brainUploadsUrl(serverUrl, brainId),
    fetch: send,
    headers: () => traceHeaders({}),
  });

  const readSnapshot = async (
    identity: FolderSyncBindingIdentity,
    subjects: readonly FolderSyncSnapshotSubject[],
    renames: readonly FolderSyncSnapshotRename[],
  ): Promise<FolderSyncSnapshot> => {
    const entries: FolderSyncSnapshotEntry[] = [];
    const dependencies: FolderSyncRenameDependency[] = [];
    let cursor: string | undefined;
    let snapshotId: string | null = null;
    for (;;) {
      const page = await call('snapshot', () =>
        procedures.bindings.snapshot.get({
          brainId,
          bindingId: identity.bindingId,
          incarnationId: identity.incarnationId,
          subjects: [...subjects],
          renames: [...renames],
          ...(cursor === undefined ? {} : { cursor }),
        }),
      );
      if (snapshotId !== null && page.id !== snapshotId)
        throw new FolderSyncCallError('snapshot', { kind: 'malformed' });
      snapshotId = page.id;
      entries.push(...page.entries);
      dependencies.push(...page.dependencies);
      if (page.page.kind === 'complete') break;
      cursor = page.page.cursor;
    }
    return { entries, dependencies };
  };

  return {
    projectId: brainId,
    discardUpload: async (uploadId) => {
      const result = await uploads.delete(uploadId, { signal: httpTimeoutSignal() });
      return (
        result.ok ||
        (result.kind === 'problem' &&
          result.problem.type === 'urn:openknowledge:error:upload-not-found')
      );
    },
    capabilities: () => call('capabilities', () => procedures.capabilities.get({ brainId })),
    registerBinding: (clientBindingId) =>
      call(
        'binding registration',
        () => procedures.bindings.register({ brainId, clientBindingId, protocol: 1 }),
        'edit-access',
      ),
    replaceBinding: (from, clientBindingId) =>
      call('binding replacement', () =>
        procedures.bindings.replace({
          brainId,
          bindingId: from.bindingId,
          incarnationId: from.incarnationId,
          clientBindingId,
        }),
      ),
    async snapshot(identity, subjects, renames = []) {
      const entries: FolderSyncSnapshotEntry[] = [];
      const dependencies: FolderSyncRenameDependency[] = [];
      let base = 0;
      for (const chunk of chunks(subjects, FOLDER_SYNC_LIMITS.snapshotSubjects)) {
        const read = await readSnapshot(identity, chunk, []);
        for (const entry of read.entries) entries.push({ ...entry, index: entry.index + base });
        base += chunk.length;
      }
      base = 0;
      for (const chunk of chunks(renames, FOLDER_SYNC_LIMITS.snapshotRenames)) {
        const read = await readSnapshot(identity, [], chunk);
        for (const dependency of read.dependencies)
          dependencies.push({ ...dependency, index: dependency.index + base });
        base += chunk.length;
      }
      return { entries, dependencies };
    },
    registerBatch: (identity, header, operations) =>
      call(
        'batch registration',
        () =>
          procedures.batches.register({
            brainId,
            bindingId: identity.bindingId,
            incarnationId: identity.incarnationId,
            ...header,
            operations: [...operations],
          }),
        'edit-access',
      ),
    stageBatch: (identity, header, manifestHash, operationCount) =>
      call('staged batch registration', () =>
        procedures.batches.stage({
          brainId,
          bindingId: identity.bindingId,
          incarnationId: identity.incarnationId,
          ...header,
          manifestHash,
          operationCount,
        }),
      ),
    putPage: (identity, batchId, page, operations) =>
      call('batch page', () =>
        procedures.batches.pages.add({
          brainId,
          bindingId: identity.bindingId,
          batchId,
          incarnationId: identity.incarnationId,
          page,
          operations: [...operations],
        }),
      ),
    finalizeBatch: (identity, batchId, manifestHash) =>
      call('batch finalize', () =>
        procedures.batches.finalize({
          brainId,
          bindingId: identity.bindingId,
          batchId,
          incarnationId: identity.incarnationId,
          manifestHash,
        }),
      ),
    getBatch: (identity, batchId) =>
      call('batch read', () =>
        procedures.batches.get({ brainId, bindingId: identity.bindingId, batchId }),
      ),
    sealBatch: (identity, batchId, manifestHash) =>
      call(
        'batch seal',
        () =>
          procedures.batches.seal({
            brainId,
            bindingId: identity.bindingId,
            batchId,
            incarnationId: identity.incarnationId,
            manifestHash,
          }),
        'edit-access',
      ),
    acknowledgeBatch: (identity, batchId, manifestHash, summaryDigest) =>
      call('batch acknowledgment', () =>
        procedures.batches.acknowledge({
          brainId,
          bindingId: identity.bindingId,
          batchId,
          incarnationId: identity.incarnationId,
          manifestHash,
          summaryDigest,
        }),
      ),
    execute: async (
      identity,
      batchId,
      operationId,
      operationHash,
      content,
      assertAdmitted,
      dispatched,
    ) => {
      const admission = assertAdmitted === undefined ? null : new AdmissionCheck(assertAdmitted);
      try {
        return await call(
          'operation',
          () =>
            (admission === null && dispatched === undefined
              ? procedures
              : clientFor(admission?.assert, dispatched).brains.folderSync
            ).batches.execute({
              brainId,
              bindingId: identity.bindingId,
              batchId,
              operationId,
              incarnationId: identity.incarnationId,
              operationHash,
              ...(content === undefined ? {} : { content }),
            }),
          'edit-access',
        );
      } catch (error) {
        admission?.throwIfFailed();
        throw error;
      }
    },
  };
}
