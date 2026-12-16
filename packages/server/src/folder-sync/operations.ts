import { createHash } from 'node:crypto';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  earlierSpelledFolderSyncOperationKind,
  type FolderSyncOperation,
  type FolderSyncOperationKind,
  FolderSyncStoredOperationSchema,
} from '@inkeep/openknowledge-core/public-api';
import type { StagedStoredFile } from '../bash/crdt-fs.ts';
import {
  type BrainActionAccess,
  type BrainActionAuthority,
  recordBrainActionAuthority,
  withFolderSyncOperationBookkeeping,
} from '../brain-action-authority.ts';
import type {
  ConditionalDocumentsRequest,
  ConditionalDocumentsResult,
  OwnedConditionalDocuments,
} from '../conditional-documents.ts';
import type { AdmissionRefusalReason } from '../document-admission.ts';
import { folderSyncActor, type WriterActor } from '../identity/resolve-actor.ts';
import type { SettleReceivedEdits } from '../received-edits.ts';
import { getLogger } from '../runtime-logger.ts';
import type { ExecCommitSettlement } from '../services/exec-settlement.ts';
import type { LifecycleCleanupFailure } from '../services/lifecycle-cleanup.ts';
import type { RenameReferencePreview } from '../services/store-rename-references.ts';
import {
  type FolderSyncExecutableOperation,
  FolderSyncFenceError,
  type FolderSyncFenceRefusal,
  type FolderSyncOperationRecord,
  type FolderSyncOperationRef,
  type FolderSyncStore,
} from '../storage/folder-sync-store.ts';
import type {
  AgentWriteAttribution,
  CollaborationPersistence,
  DocRegistry,
  ExecCatalogPlan,
  ExecCatalogRequest,
  FolderSyncExecutableBit,
} from '../storage/providers.ts';
import type { BoundFolderEvidence, FolderSyncAdmissionRefusal } from './admission.ts';
import type { FolderSyncExecution } from './execution.ts';
import { countFolderSyncRefusal } from './telemetry.ts';

const log = getLogger('folder-sync:operations');

export type FolderSyncTerminalRecord = Exclude<
  FolderSyncOperationRecord,
  { readonly state: 'pending' }
>;

export type FolderSyncUnavailableCause =
  | 'busy'
  | 'dirty'
  | 'recovery_required'
  | 'resident_changed'
  | 'storage'
  | 'references';

export type FolderSyncExecuteResult =
  | { readonly kind: 'outcome'; readonly record: FolderSyncTerminalRecord }
  | { readonly kind: 'not-found'; readonly resource: 'binding' | 'batch' | 'operation' }
  | {
      readonly kind: 'conflict';
      readonly reason:
        | 'binding_revoked'
        | 'stale_incarnation'
        | 'operation_mismatch'
        | 'dependency_pending'
        | 'dependency_refused'
        | 'terminal_details_compacted'
        | 'batch_staging';
      readonly incarnationId?: string;
    }
  | { readonly kind: 'content-mismatch' }
  | { readonly kind: 'upload-incomplete' }
  | { readonly kind: 'not-supported'; readonly operation: FolderSyncOperationKind }
  | { readonly kind: 'unavailable'; readonly cause: FolderSyncUnavailableCause }
  | { readonly kind: 'identity-required'; readonly refusal?: FolderSyncAdmissionRefusal };

export type FolderSyncOperationContent =
  | { readonly kind: 'document'; readonly source: string }
  | { readonly kind: 'upload'; readonly uploadId: string };

interface FolderSyncExecuteRequest {
  readonly principalId: string;
  readonly writer: WriterActor;
  readonly ref: FolderSyncOperationRef;
  readonly content?: FolderSyncOperationContent;
  readonly actionAccess?: BrainActionAccess;
  readonly boundFolder?: () => Promise<BoundFolderEvidence>;
}

interface FolderSyncRegistry {
  idForPath: DocRegistry['idForPath'];
  pathForId: DocRegistry['pathForId'];
  resolvePath: DocRegistry['resolvePath'];
  checkSymlinkTarget?: DocRegistry['checkSymlinkTarget'];
  clashingSibling?: DocRegistry['clashingSibling'];
  runExecCommit<T>(
    commit: (plan: ExecCatalogPlan) => Promise<T>,
    request: ExecCatalogRequest,
  ): Promise<T>;
}

type FolderSyncPersistence = Pick<
  CollaborationPersistence,
  'readStoredHead' | 'unwrittenEmptyPageSeed' | 'pageGrowthLimit'
> &
  Required<Pick<CollaborationPersistence, 'commitStagedWrites' | 'replayStoredState'>>;

type FolderSyncConditionalDocuments = <T>(
  request: ConditionalDocumentsRequest,
  work: (owned: OwnedConditionalDocuments) => Promise<T>,
) => Promise<ConditionalDocumentsResult<T>>;

export interface FolderSyncHost {
  readonly projectId: string;
  readonly store: FolderSyncStore;
  readonly registry: FolderSyncRegistry;
  readonly persistence: FolderSyncPersistence;
  readonly conditional: FolderSyncConditionalDocuments;
  readonly settle: (
    settlement: ExecCommitSettlement,
  ) => Promise<readonly LifecycleCleanupFailure[]>;
  readonly residentName: (docId: string) => DocumentPath | undefined;
  readonly unloadResident: (name: DocumentPath) => Promise<void>;
  readonly settleReceivedEdits: SettleReceivedEdits;
  readonly renameReferences?: (mapping: {
    readonly from: DocumentPath;
    readonly to: DocumentPath;
  }) => Promise<RenameReferencePreview>;
  readonly assetRenameReferences?: (mapping: {
    readonly fromPath: string;
    readonly toPath: string;
  }) => Promise<RenameReferencePreview>;
  readonly admissionDeadlineMs?: number;
  readonly maxDocBytes?: number;
  readonly assets?: FolderSyncAssetUploads;
  readonly storeFile?: (file: StagedStoredFile) => Promise<void>;
}

export interface FolderSyncUploadReference {
  readonly principalId: string;
  readonly ref: FolderSyncOperationRef;
  readonly uploadId: string;
}

export interface FolderSyncStagedObject {
  readonly uploadId: string;
  readonly digest:
    | { readonly kind: 'sha256'; readonly value: string }
    | { readonly kind: 'sha256_parts'; readonly value: string; readonly partSize: number };
  readonly storedKey: string;
  readonly byteLength: number;
  readonly ext: string;
  readonly contentType: string;
}

export type FolderSyncStagedUpload =
  | { readonly kind: 'staged'; readonly object: FolderSyncStagedObject }
  | { readonly kind: 'not-staged' }
  | { readonly kind: 'incomplete' }
  | { readonly kind: 'content-mismatch' }
  | { readonly kind: 'unavailable' };

export interface FolderSyncAssetPublication {
  readonly reference: FolderSyncUploadReference;
  readonly object: FolderSyncStagedObject;
  readonly target:
    | { readonly kind: 'create'; readonly path: string; readonly naming?: 'exact' | 'keep' }
    | { readonly kind: 'update'; readonly assetId: string };
  readonly attribution: AgentWriteAttribution;
  readonly executable?: FolderSyncExecutableBit;
  readonly sql: (transaction: unknown) => void;
  readonly complete: (transaction: unknown, assetId: string) => void;
}

export type FolderSyncAssetPublished =
  | { readonly kind: 'published' }
  | { readonly kind: 'not-staged' }
  | { readonly kind: 'name-refused' }
  | { readonly kind: 'destination-taken' }
  | { readonly kind: 'target-missing' };

export interface FolderSyncAssetUploads {
  stage(
    reference: FolderSyncUploadReference & {
      readonly intended: {
        readonly digest: string;
        readonly length: number;
        readonly contentType: string;
      };
    },
  ): Promise<FolderSyncStagedUpload>;
  publish(publication: FolderSyncAssetPublication): Promise<FolderSyncAssetPublished>;
  release(reference: FolderSyncUploadReference): Promise<void>;
}

export interface FolderSyncJob {
  readonly host: FolderSyncHost;
  readonly ref: FolderSyncOperationRef;
  readonly executable: FolderSyncExecutableOperation;
  readonly operation: FolderSyncOperation;
  readonly source: string | undefined;
  readonly content: FolderSyncOperationContent | undefined;
  readonly principalId: string;
  readonly executableBit?: FolderSyncExecutableBit;
  readonly authority: BrainActionAuthority | undefined;
  readonly isAuthorityRefusal: (error: unknown) => boolean;
  readonly attribution: AgentWriteAttribution;
}

export interface FolderSyncExecutor {
  accepts(operation: FolderSyncOperation, content: FolderSyncOperationContent | undefined): boolean;
  run(job: FolderSyncJob): Promise<FolderSyncExecuteResult>;
  retryCleanup(
    host: FolderSyncHost,
    ref: FolderSyncOperationRef,
    record: Extract<FolderSyncTerminalRecord, { readonly state: 'applied' }>,
  ): Promise<void>;
  abandon?(
    host: FolderSyncHost,
    principalId: string,
    ref: FolderSyncOperationRef,
    content: FolderSyncOperationContent,
  ): Promise<void>;
}

export type FolderSyncExecutors = Partial<Record<FolderSyncOperationKind, FolderSyncExecutor>>;

type ContentlessOperation = Exclude<FolderSyncOperation, { readonly content: unknown }>;

export function contentlessExecutor<Kind extends ContentlessOperation['kind']>(
  kind: Kind,
  run: (
    job: FolderSyncJob,
    operation: Extract<FolderSyncOperation, { readonly kind: Kind }>,
  ) => Promise<FolderSyncExecuteResult>,
): FolderSyncExecutor {
  return {
    accepts: (operation, content) => operation.kind === kind && content === undefined,
    run: (job) => {
      if (job.operation.kind !== kind)
        throw new Error(`A ${kind} executor received ${job.operation.kind}`);
      return run(job, job.operation as Extract<FolderSyncOperation, { readonly kind: Kind }>);
    },
    retryCleanup: async () => undefined,
  };
}

const UNAVAILABLE_CAUSES = {
  busy: 'busy',
  dirty: 'dirty',
  'recovery-required': 'recovery_required',
  'resident-changed': 'resident_changed',
  unavailable: 'busy',
} as const satisfies Record<AdmissionRefusalReason, FolderSyncUnavailableCause>;

export function admissionUnavailable(reason: AdmissionRefusalReason): FolderSyncExecuteResult {
  return { kind: 'unavailable', cause: UNAVAILABLE_CAUSES[reason] };
}

export function sourceDigest(source: string): { readonly digest: string; readonly length: number } {
  const bytes = Buffer.from(source, 'utf8');
  return {
    digest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
    length: bytes.byteLength,
  };
}

export async function readOutcome(
  host: FolderSyncHost,
  ref: FolderSyncOperationRef,
): Promise<FolderSyncOperationRecord | undefined> {
  try {
    return await host.store.observe((transaction) =>
      host.store.fence.readOperationOutcome(transaction, {
        bindingId: ref.bindingId,
        batchId: ref.batchId,
        operationId: ref.operationId,
      }),
    );
  } catch (error) {
    log.warn({ err: error, ...ref }, 'A folder sync operation outcome could not be read');
    throw error;
  }
}

export function isTerminal(
  record: FolderSyncOperationRecord | undefined,
): record is FolderSyncTerminalRecord {
  return record !== undefined && record.state !== 'pending';
}

function fenceConflict(
  reason: FolderSyncFenceRefusal,
  incarnationId: string,
): FolderSyncExecuteResult {
  switch (reason) {
    case 'binding-not-found':
      return { kind: 'not-found', resource: 'binding' };
    case 'batch-not-found':
      return { kind: 'not-found', resource: 'batch' };
    case 'operation-not-found':
      return { kind: 'not-found', resource: 'operation' };
    case 'binding-revoked':
      return { kind: 'conflict', reason: 'binding_revoked' };
    case 'stale-incarnation':
      return { kind: 'conflict', reason: 'stale_incarnation', incarnationId };
    case 'batch-closed':
      return { kind: 'conflict', reason: 'terminal_details_compacted' };
    case 'batch-staging':
      return { kind: 'conflict', reason: 'batch_staging' };
    case 'operation-hash-mismatch':
    case 'operation-terminal':
      return { kind: 'conflict', reason: 'operation_mismatch' };
    case 'dependency-not-applied':
    case 'predecessor-unavailable':
      return { kind: 'conflict', reason: 'dependency_pending' };
    case 'dependency-refused':
      return { kind: 'conflict', reason: 'dependency_refused' };
    case 'receipt-mismatch':
      throw new Error('A folder sync receipt did not match its registered operation');
  }
}

async function fenceResult(
  host: FolderSyncHost,
  ref: FolderSyncOperationRef,
  error: FolderSyncFenceError,
  incarnationId: string,
): Promise<FolderSyncExecuteResult> {
  if (ref.incarnationId !== incarnationId)
    return { kind: 'conflict', reason: 'stale_incarnation', incarnationId };
  const outcome = await readOutcome(host, ref);
  if (isTerminal(outcome) && outcome.operationHash === ref.operationHash)
    return { kind: 'outcome', record: outcome };
  if (error.reason === 'batch-closed' && outcome !== undefined)
    return { kind: 'conflict', reason: 'operation_mismatch' };
  return fenceConflict(error.reason, incarnationId);
}

function writeOperationBookkeeping(
  host: FolderSyncHost,
  record: (fence: FolderSyncHost['store']['fence'], transaction: unknown) => void,
): Promise<void> {
  return withFolderSyncOperationBookkeeping(() =>
    host.store.write(undefined, (transaction) => record(host.store.fence, transaction)),
  );
}

export async function completeCleanup(
  host: FolderSyncHost,
  ref: FolderSyncOperationRef,
): Promise<void> {
  await writeOperationBookkeeping(host, (fence, transaction) =>
    fence.completeOperationCleanup(transaction, {
      bindingId: ref.bindingId,
      batchId: ref.batchId,
      operationId: ref.operationId,
    }),
  );
}

async function recordPermissionRefusal(
  host: FolderSyncHost,
  ref: FolderSyncOperationRef,
  operation: FolderSyncOperationKind,
): Promise<void> {
  await writeOperationBookkeeping(host, (fence, transaction) =>
    fence.recordOperationRefusal(transaction, { ref, reason: 'permission_changed' }),
  );
  countFolderSyncRefusal('permission_changed', operation);
}

type Inspection =
  | { readonly ok: true; readonly executable: FolderSyncExecutableOperation }
  | { readonly ok: false; readonly error: FolderSyncFenceError };

function inspect(host: FolderSyncHost, ref: FolderSyncOperationRef): Promise<Inspection> {
  return host.store.observe((transaction): Inspection => {
    try {
      return { ok: true, executable: host.store.fence.assertOperationExecutable(transaction, ref) };
    } catch (error) {
      if (error instanceof FolderSyncFenceError) return { ok: false, error };
      throw error;
    }
  });
}

export function documentContentMatches(
  operation: FolderSyncOperation,
  content: FolderSyncOperationContent | undefined,
): boolean {
  if (operation.kind !== 'document_create' && operation.kind !== 'document_update')
    return content === undefined;
  if (content?.kind !== 'document') return false;
  const actual = sourceDigest(content.source);
  return actual.digest === operation.content.digest && actual.length === operation.content.length;
}

type ExecutableBitAdmission =
  | { readonly kind: 'admitted'; readonly bit?: FolderSyncExecutableBit }
  | Extract<FolderSyncExecuteResult, { readonly kind: 'identity-required' }>;

async function admitExecutableBit(
  operation: FolderSyncOperation,
  request: FolderSyncExecuteRequest,
): Promise<ExecutableBitAdmission> {
  if (!('executable' in operation) || operation.executable === undefined)
    return { kind: 'admitted' };
  const evidence = (await request.boundFolder?.()) ?? { purpose: 'other' };
  if (evidence.purpose === 'daemon-folder-sync' && evidence.bindingId === request.ref.bindingId)
    return { kind: 'admitted', bit: { executable: operation.executable, boundFolder: evidence } };
  const refused = operation.kind === 'document_mode';
  log.info(
    {
      event: refused ? 'folder-sync.executable.refused' : 'folder-sync.executable.ignored',
      callerClass: evidence.purpose,
      reason:
        evidence.purpose === 'daemon-legacy'
          ? evidence.reason
          : evidence.purpose === 'daemon-folder-sync'
            ? 'binding-mismatch'
            : 'folder_sync_identity_required',
      kind: earlierSpelledFolderSyncOperationKind(operation.kind),
      principalId: request.principalId,
      bindingId: request.ref.bindingId,
      batchId: request.ref.batchId,
      operationId: request.ref.operationId,
    },
    refused
      ? "A folder sync document mode change was refused, because its caller is not this binding's sync client"
      : "A folder sync operation's executable bit was ignored, because its caller is not this binding's sync client",
  );
  if (!refused) return { kind: 'admitted' };
  return evidence.purpose === 'daemon-legacy'
    ? { kind: 'identity-required', refusal: evidence.reason }
    : { kind: 'identity-required' };
}

export interface FolderSyncOperations {
  execute(request: FolderSyncExecuteRequest): Promise<FolderSyncExecuteResult>;
}

export function createFolderSyncOperations(
  host: FolderSyncHost,
  execution: FolderSyncExecution,
  executors: FolderSyncExecutors,
): FolderSyncOperations {
  const executorFor = (kind: FolderSyncOperationKind) =>
    execution.executable.has(kind) ? executors[kind] : undefined;

  const abandonContent = async (
    request: FolderSyncExecuteRequest,
    record: FolderSyncTerminalRecord,
  ): Promise<void> => {
    const { content } = request;
    const abandon = executors[record.kind]?.abandon;
    if (content === undefined || abandon === undefined) return;
    try {
      await abandon(host, request.principalId, request.ref, content);
    } catch (error) {
      log.warn(
        { err: error, kind: earlierSpelledFolderSyncOperationKind(record.kind) },
        'a folder sync operation is terminal, but releasing the content it was sent with failed',
      );
    }
  };

  const replay = async (
    ref: FolderSyncOperationRef,
    record: FolderSyncTerminalRecord,
  ): Promise<FolderSyncExecuteResult> => {
    const executor = executors[record.kind];
    if (record.state !== 'applied' || record.cleanup !== 'pending' || !executor)
      return { kind: 'outcome', record };
    await executor.retryCleanup(host, ref, record);
    const current = await readOutcome(host, ref);
    return { kind: 'outcome', record: isTerminal(current) ? current : record };
  };

  return {
    async execute(request) {
      const { ref } = request;
      const recorded = recordBrainActionAuthority(await request.actionAccess?.require());
      const binding = await host.store.readBinding({
        principalId: request.principalId,
        bindingId: ref.bindingId,
      });
      if (binding === undefined) return { kind: 'not-found', resource: 'binding' };
      const base = {
        host,
        ref,
        authority: recorded.authority,
        isAuthorityRefusal: recorded.isRefusal,
        attribution: {
          actor: request.principalId,
          session: `folder-sync-${ref.batchId}`,
          summary: undefined,
          writer: folderSyncActor(request.writer, ref.bindingId),
        },
      };
      const inspection = await inspect(host, ref);
      if (!inspection.ok) {
        const answer = await fenceResult(host, ref, inspection.error, binding.incarnationId);
        if (answer.kind !== 'outcome') return answer;
        await abandonContent(request, answer.record);
        return replay(ref, answer.record);
      }
      const { executable } = inspection;
      const executor = executorFor(executable.kind);
      if (!executor) return { kind: 'not-supported', operation: executable.kind };
      const operation = FolderSyncStoredOperationSchema.parse(JSON.parse(executable.descriptor));
      if (!executor.accepts(operation, request.content)) return { kind: 'content-mismatch' };
      const admission = await admitExecutableBit(operation, request);
      if (admission.kind === 'identity-required') return admission;
      const job: FolderSyncJob = {
        ...base,
        executable,
        ...(admission.bit === undefined ? {} : { executableBit: admission.bit }),
        operation,
        source: request.content?.kind === 'document' ? request.content.source : undefined,
        content: request.content,
        principalId: request.principalId,
      };
      try {
        const result = await executor.run(job);
        if (result.kind !== 'outcome') return result;
        await abandonContent(request, result.record);
        return replay(ref, result.record);
      } catch (error) {
        if (error instanceof FolderSyncFenceError) {
          const answer = await fenceResult(host, ref, error, binding.incarnationId);
          if (answer.kind === 'outcome') await abandonContent(request, answer.record);
          return answer;
        }
        if (job.isAuthorityRefusal(error)) {
          try {
            await recordPermissionRefusal(host, ref, operation.kind);
          } catch (refusalError) {
            if (!(refusalError instanceof FolderSyncFenceError)) throw refusalError;
          }
          const outcome = await readOutcome(host, ref);
          if (isTerminal(outcome)) {
            await abandonContent(request, outcome);
            return { kind: 'outcome', record: outcome };
          }
        }
        throw error;
      }
    },
  };
}
