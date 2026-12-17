import { randomUUID } from 'node:crypto';
import {
  type CauseCode,
  classifyPublicApiError,
  createPublicApiClient,
  FOLDER_SYNC_LIMITS,
  type FolderSyncBatch,
  type FolderSyncBinding,
  type FolderSyncOperation,
  type FolderSyncOperationKind,
  type FolderSyncRefusalReason,
  knownRows,
  type PublicApiClient,
  publicApiBrainAddress,
  publicApiRefusalRetryAfterMs,
  publicApiRequestIssues,
  refusalBlockedOnlyBy,
  type UnknownVariant,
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

type FolderSyncCapabilities = Awaited<ReturnType<Procedures['capabilities']['get']>>;
type FolderSyncReplacement = Awaited<ReturnType<Procedures['bindings']['replace']>>;
type SnapshotInput = Parameters<Procedures['bindings']['snapshot']['get']>[0];
export type FolderSyncSnapshotSubject = SnapshotInput['subjects'][number];
type FolderSyncSnapshotRename = SnapshotInput['renames'][number];
type SnapshotPage = Awaited<ReturnType<Procedures['bindings']['snapshot']['get']>>;
export type FolderSyncSnapshotEntry = Exclude<SnapshotPage['entries'][number], UnknownVariant>;
export type FolderSyncRenameDependency = Exclude<
  SnapshotPage['dependencies'][number],
  UnknownVariant
>;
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
      readonly code: string;
      readonly reason: FolderSyncRefusalReason | null;
      readonly retryAfterMs: number | null;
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
  | { readonly kind: 'identity-refused'; readonly refusal: string; readonly reason: string }
  | {
      readonly kind: 'unavailable';
      readonly cause: string | null;
      readonly retryAfterMs: number | null;
    }
  | { readonly kind: 'unreachable'; readonly answered: boolean }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'invalid'; readonly field?: 'subjects.item.itemId' }
  | { readonly kind: 'invalid'; readonly field: 'subjects.path'; readonly subject: number };

const REFUSAL_BY_CAUSE = {
  FOLDER_SYNC_MANIFEST_INVALID: 'invalid_manifest',
  FOLDER_SYNC_OPERATION_MISMATCH: 'operation_mismatch',
  CONTENT_MISMATCH: 'content_mismatch',
  FOLDER_SYNC_DEPENDENCY_PENDING: 'dependency_pending',
  FOLDER_SYNC_DETAILS_COMPACTED: 'terminal_details_compacted',
  FOLDER_SYNC_BINDING_REVOKED: 'binding_revoked',
  FOLDER_SYNC_STALE_INCARNATION: 'stale_incarnation',
  FOLDER_SYNC_BATCH_ACTIVE: 'batch_active',
  IDEMPOTENCY_KEY_REUSED: 'idempotency_conflict',
  FOLDER_SYNC_MANIFEST_MISMATCH: 'manifest_mismatch',
  FOLDER_SYNC_SUMMARY_MISMATCH: 'summary_mismatch',
  FOLDER_SYNC_BATCH_NOT_TERMINAL: 'batch_not_terminal',
  FOLDER_SYNC_REPLACEMENT_CONFLICT: 'replacement_conflict',
  STORAGE_FULL: 'storage_full',
  FOLDER_SYNC_BATCH_STAGING: 'batch_staging',
  FOLDER_SYNC_PAGE_OUT_OF_ORDER: 'page_out_of_order',
  FOLDER_SYNC_PAGE_CONFLICT: 'page_conflict',
  FOLDER_SYNC_MANIFEST_INCOMPLETE: 'manifest_incomplete',
  ASSET_NOT_READY: 'upload_incomplete',
  FOLDER_SYNC_BATCH_CLOSED: 'batch_closed',
  FOLDER_SYNC_MANIFEST_TOO_LARGE: 'manifest_too_large',
} as const satisfies Partial<Record<CauseCode, FolderSyncRefusalReason>>;

const IDENTITY_REFUSAL_BY_CAUSE = {
  FOLDER_SYNC_BINDING_NOT_CURRENT: 'binding_not_current',
  FOLDER_SYNC_OPERATION_REQUIRED: 'operation_required',
  FOLDER_SYNC_IDENTITY_REQUIRED: 'folder_sync_identity_required',
} as const satisfies Partial<Record<CauseCode, string>>;

function listedFor<Table extends Partial<Record<CauseCode, string>>>(
  table: Table,
  cause: CauseCode | undefined,
): Table[keyof Table] | undefined {
  return cause !== undefined && Object.hasOwn(table, cause)
    ? table[cause as keyof Table]
    : undefined;
}

class FolderSyncCallError extends Error {
  readonly operation: string;
  readonly failure: FolderSyncFailure;

  constructor(what: string, failure: FolderSyncFailure, options?: { cause?: unknown }) {
    super(`folder sync ${what} failed (${describeFailure(failure)})`, options);
    this.name = 'FolderSyncCallError';
    this.operation = what;
    this.failure = failure;
  }
}

function describeFailure(failure: FolderSyncFailure): string {
  switch (failure.kind) {
    case 'refused':
      return `${failure.status} ${failure.reason ?? failure.code}`;
    case 'missing':
      return `missing ${failure.resource}`;
    case 'not-supported':
      return `not supported: ${failure.operations.join(', ') || 'folder sync'}`;
    case 'identity-refused':
      return `identity refused: ${failure.refusal}`;
    case 'unavailable':
      return failure.cause === null ? 'unavailable' : `unavailable: ${failure.cause}`;
    case 'unreachable':
      return failure.answered ? 'write outcome unknown' : 'unreachable';
    default:
      return failure.kind;
  }
}

export function failureOf(error: unknown): FolderSyncFailure | null {
  return error instanceof FolderSyncCallError ? error.failure : null;
}

export function failedOperationOf(error: unknown): string | null {
  return error instanceof FolderSyncCallError ? error.operation : null;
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

const NO_ANSWER: FolderSyncFailure = { kind: 'unreachable', answered: false };

function invalidRequest(error: unknown): FolderSyncFailure {
  for (const { field } of publicApiRequestIssues(error)) {
    const path = /^subjects\.(\d+)\.path$/.exec(field);
    if (path !== null) return { kind: 'invalid', field: 'subjects.path', subject: Number(path[1]) };
    if (/^subjects\.\d+\.item\.itemId$/.test(field))
      return { kind: 'invalid', field: 'subjects.item.itemId' };
  }
  return { kind: 'invalid' };
}

function classifyFolderSyncError(error: unknown, qualification?: 'edit-access'): FolderSyncFailure {
  const failure = classifyPublicApiError(error);
  if (failure.source === 'transport') return NO_ANSWER;
  if (failure.source === 'response') return { kind: 'malformed' };
  if (failure.source === 'unknown' || (failure.source === 'client' && failure.kind === 'internal'))
    return NO_ANSWER;
  if (failure.source === 'client') return invalidRequest(error);
  const status = failure.status ?? 500;
  const retryAfterMs = publicApiRefusalRetryAfterMs(error, Date.now()) ?? null;
  if (failure.source === 'gateway') {
    if (status === 404) return { kind: 'route-missing' };
    if (status >= 500 || status === 429) return { kind: 'unavailable', cause: null, retryAfterMs };
    return { kind: 'malformed' };
  }
  if (failure.kind === 'client-outdated') return { kind: 'client-outdated' };
  const data = errorData(error, failure.defined ? failure.data : undefined);
  const { cause } = failure;
  const identityRefusal = listedFor(IDENTITY_REFUSAL_BY_CAUSE, cause);
  if (identityRefusal !== undefined)
    return {
      kind: 'identity-refused',
      refusal:
        typeof data?.folderSyncRefusal === 'string' ? data.folderSyncRefusal : identityRefusal,
      reason: identityRefusal,
    };
  if (cause === 'NOT_IMPLEMENTED')
    return { kind: 'not-supported', operations: operationKinds(data?.operations) };
  if (status === 404) {
    const resource = typeof data?.resource === 'string' ? data.resource : null;
    if (resource === 'brain') return { kind: 'forbidden', onlyWorkspaceReadOnly: false };
    return resource === null ? { kind: 'route-missing' } : { kind: 'missing', resource };
  }
  if (status === 403 || (cause !== undefined && BRAIN_ACCESS_REFUSALS.has(cause))) {
    const refusal = qualification && EditAccessRefusalSchema.safeParse(data).data;
    return {
      kind: 'forbidden',
      onlyWorkspaceReadOnly: refusalBlockedOnlyBy(data, WORKSPACE_READ_ONLY_REASON),
      ...(refusal?.permission === 'can_edit' &&
      (refusal.reasons?.includes('insufficient_role') === true || cause === 'INSUFFICIENT_ROLE')
        ? { requiresEditAccess: true }
        : {}),
    };
  }
  if (cause === 'WRITE_OUTCOME_UNKNOWN') return { kind: 'unreachable', answered: true };
  if (cause === 'FOLDER_SYNC_UNAVAILABLE')
    return {
      kind: 'unavailable',
      cause: typeof data?.cause === 'string' ? data.cause : null,
      retryAfterMs,
    };
  const reason = listedFor(REFUSAL_BY_CAUSE, cause) ?? null;
  if (reason === null && status === 400) return invalidRequest(error);
  if (reason === null && status === 429)
    return { kind: 'unavailable', cause: 'rate-limited', retryAfterMs };
  if (reason === null && status >= 500) return { kind: 'unavailable', cause: null, retryAfterMs };
  return {
    kind: 'refused',
    status,
    code: cause ?? ('laterCause' in failure ? failure.laterCause : undefined) ?? failure.code,
    reason,
    retryAfterMs,
    activeBatchId: typeof data?.activeBatchId === 'string' ? data.activeBatchId : null,
    operations: operationKinds(data?.operations),
  };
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
      timeoutMs: transport?.apiTimeoutMs,
      fetch: (url, init) => {
        const headers = new Headers(init.headers);
        for (const [name, value] of Object.entries(traceHeaders())) headers.set(name, value);
        headers.set(REQUEST_ID_HEADER, requestId);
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
        return request(String(url), { ...init, headers, redirect: 'error' });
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
      entries.push(...knownRows(page.entries));
      dependencies.push(...knownRows(page.dependencies));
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
