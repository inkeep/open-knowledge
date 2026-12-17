import {
  CAUSES,
  type CauseCode,
  causeError,
  earlierSpelledFolderSyncOperation,
  FOLDER_SYNC_LIMITS,
  FOLDER_SYNC_LISTED_OPERATION_KINDS,
  FOLDER_SYNC_PROTOCOL,
  type FolderSyncOperation,
  type FolderSyncOperationKind,
  FolderSyncStoredOperationSchema,
  type PublicApiHandlerOutputs,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { implement, ORPCError, type ORPCErrorConstructorMap } from '@orpc/server';
import type { BrainActionAuthority } from '../brain-action-authority.ts';
import type { CommentsAuthorityContext } from '../comments/providers.ts';
import { boundFolderEvidence, type FolderSyncAdmission } from '../folder-sync/admission.ts';
import { canonicalJson } from '../folder-sync/digest.ts';
import type { FolderSyncExecution } from '../folder-sync/execution.ts';
import {
  createFolderSyncFinalizeVerification,
  type FolderSyncFinalizeVerdict,
  type FolderSyncFinalizeVerification,
} from '../folder-sync/finalize-verification.ts';
import {
  type FolderSyncManifestProblem,
  folderSyncPageHash,
  folderSyncRegistrationHash,
  folderSyncStagedRegistrationHash,
  prepareFolderSyncManifest,
} from '../folder-sync/manifest.ts';
import type {
  FolderSyncExecuteResult,
  FolderSyncUnavailableCause,
} from '../folder-sync/operations.ts';
import { folderSyncIdentityRequiredError, folderSyncRefusalError } from '../folder-sync/refusal.ts';
import type { FolderSyncService } from '../folder-sync/service.ts';
import type { WriterActor } from '../identity/resolve-actor.ts';
import { getLogger } from '../runtime-logger.ts';
import { BrainStorageFullError } from '../storage/brain-capacity.ts';
import type {
  FolderSyncBatchRecord,
  FolderSyncBindingRecord,
  FolderSyncFinalizeHead,
  FolderSyncFinalizeLookup,
  FolderSyncOperationRecord,
  FolderSyncStore,
  FolderSyncStoreRefusal,
} from '../storage/folder-sync-store.ts';
import { WRITE_LEASE_LOST_ERROR_NAME } from '../storage/providers.ts';
import { PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS } from './boundary.ts';
import type { BrainRequestContext } from './brain-authorization.ts';
import { type BrainFamilyOptions, brainFamily } from './family.ts';
import {
  answeringCreatedOrExisting,
  logPublicApiFailure,
  type PublicApiFailure,
  publicApiFailureRecord,
  publicApiRemainingMs,
  withRetryAfter,
} from './handler.ts';
import { localRequestAgent } from './request-agent-fields.ts';

export interface BrainFolderSyncPublicApiOptions extends BrainFamilyOptions {
  readonly store: FolderSyncStore;
  readonly execution: FolderSyncExecution;
  readonly service?: FolderSyncService;
  readonly admission?: FolderSyncAdmission;
  readonly verification?: FolderSyncFinalizeVerification;
}

const log = getLogger('public-api');

function folderSyncUnavailableCause(error: unknown): FolderSyncUnavailableCause | undefined {
  if (!(error instanceof ORPCError) || error.code !== 'FOLDER_SYNC_UNAVAILABLE') return undefined;
  return CAUSES.FOLDER_SYNC_UNAVAILABLE.data.safeParse(error.data).data?.cause;
}

function reportFolderSyncFailure(failure: PublicApiFailure<BrainRequestContext>): void {
  const cause = folderSyncUnavailableCause(failure.cause);
  if (cause !== undefined) {
    const record = { ...publicApiFailureRecord(failure), folderSyncCause: cause };
    switch (cause) {
      case 'busy':
      case 'dirty':
      case 'references':
      case 'resident_changed':
        log.info(record, 'Public API folder sync temporarily unavailable');
        return;
      case 'storage':
      case 'recovery_required':
        log.warn(record, 'Public API folder sync needs recovery or storage access');
        return;
    }
  }
  logPublicApiFailure(failure);
}

const servedContract = { brains: { folderSync: publicApiContract.brains.folderSync } };

const TRANSIENT_STORAGE_ERRORS: ReadonlySet<string> = new Set([
  WRITE_LEASE_LOST_ERROR_NAME,
  'ProjectDbBusyError',
]);

const STORAGE_RETRY_AFTER_SECONDS = '2';

type ErrorsOf<Procedure extends { readonly '~orpc': { readonly errorMap: object } }> =
  ORPCErrorConstructorMap<Procedure['~orpc']['errorMap']>;

type FolderSyncErrors = ErrorsOf<typeof publicApiContract.brains.folderSync.batches.execute>;

interface FolderSyncCallerContext {
  readonly actor: CommentsAuthorityContext;
  readonly writer?: WriterActor;
}

const MISSING_REFUSALS = {
  'binding-not-found': {
    resource: 'binding',
    message: 'This account has no folder sync binding by that ID in this brain.',
  },
  'batch-not-found': { resource: 'batch', message: 'The binding has no batch by that ID.' },
} as const;

type MissingReason = keyof typeof MISSING_REFUSALS;

type ConflictRefusal = Exclude<FolderSyncStoreRefusal, { readonly reason: MissingReason }>;

interface MissingErrors<Reason extends MissingReason> {
  readonly NOT_FOUND: (options: {
    readonly message: string;
    readonly data: { readonly resource: (typeof MISSING_REFUSALS)[Reason]['resource'] };
  }) => Error;
}

function missingRefusal<Reason extends MissingReason>(
  errors: MissingErrors<Reason>,
  reason: Reason,
): Error {
  const { resource, message } = MISSING_REFUSALS[reason];
  return errors.NOT_FOUND({ message, data: { resource } });
}

const STORE_REFUSAL_CAUSES = {
  'binding-revoked': 'FOLDER_SYNC_BINDING_REVOKED',
  'stale-incarnation': 'FOLDER_SYNC_STALE_INCARNATION',
  'batch-active': 'FOLDER_SYNC_BATCH_ACTIVE',
  'idempotency-conflict': 'IDEMPOTENCY_KEY_REUSED',
  'manifest-mismatch': 'FOLDER_SYNC_MANIFEST_MISMATCH',
  'summary-mismatch': 'FOLDER_SYNC_SUMMARY_MISMATCH',
  'batch-not-terminal': 'FOLDER_SYNC_BATCH_NOT_TERMINAL',
  'replacement-conflict': 'FOLDER_SYNC_REPLACEMENT_CONFLICT',
  'batch-staging': 'FOLDER_SYNC_BATCH_STAGING',
  'page-out-of-order': 'FOLDER_SYNC_PAGE_OUT_OF_ORDER',
  'page-conflict': 'FOLDER_SYNC_PAGE_CONFLICT',
  'manifest-incomplete': 'FOLDER_SYNC_MANIFEST_INCOMPLETE',
  'batch-closed': 'FOLDER_SYNC_BATCH_CLOSED',
  'manifest-too-large': 'FOLDER_SYNC_MANIFEST_TOO_LARGE',
} as const satisfies Record<ConflictRefusal['reason'], CauseCode>;

type ListedCauses<Refusal extends ConflictRefusal> = {
  readonly [Code in (typeof STORE_REFUSAL_CAUSES)[Refusal['reason']]]: unknown;
};

function bindingStoreRefusal<
  Refusal extends Exclude<FolderSyncStoreRefusal, { readonly reason: 'batch-not-found' }>,
>(
  errors: MissingErrors<'binding-not-found'> &
    ListedCauses<Exclude<Refusal, { readonly reason: MissingReason }>>,
  refusal: Refusal,
): Error {
  return refusal.reason === 'binding-not-found'
    ? missingRefusal(errors, refusal.reason)
    : conflictRefusal(errors, refusal as Exclude<Refusal, { readonly reason: MissingReason }>);
}

function batchStoreRefusal<Refusal extends FolderSyncStoreRefusal>(
  errors: MissingErrors<MissingReason> &
    ListedCauses<Exclude<Refusal, { readonly reason: MissingReason }>>,
  refusal: Refusal,
): Error {
  if (refusal.reason === 'batch-not-found' || refusal.reason === 'binding-not-found')
    return missingRefusal(errors, refusal.reason);
  return conflictRefusal(errors, refusal as Exclude<Refusal, { readonly reason: MissingReason }>);
}

function conflictRefusal<Refusal extends ConflictRefusal>(
  _listed: ListedCauses<Refusal>,
  refusal: Refusal,
): Error {
  const narrowed: ConflictRefusal = refusal;
  switch (narrowed.reason) {
    case 'binding-revoked':
      return causeError('FOLDER_SYNC_BINDING_REVOKED', {
        message: 'The folder sync binding was replaced and cannot be used again.',
      });
    case 'stale-incarnation':
      return causeError('FOLDER_SYNC_STALE_INCARNATION', {
        message: 'The expected binding incarnation is not current.',
        data: { incarnationId: narrowed.incarnationId },
      });
    case 'batch-active':
      return causeError('FOLDER_SYNC_BATCH_ACTIVE', {
        message: 'Another batch of this binding incarnation is still open.',
        data: { activeBatchId: narrowed.activeBatchId },
      });
    case 'idempotency-conflict':
      return causeError('IDEMPOTENCY_KEY_REUSED', {
        message: 'The idempotency key was used for a different batch registration.',
      });
    case 'manifest-mismatch':
      return causeError('FOLDER_SYNC_MANIFEST_MISMATCH', {
        message: 'The manifest hash is not the batch’s.',
      });
    case 'summary-mismatch':
      return causeError('FOLDER_SYNC_SUMMARY_MISMATCH', {
        message: 'The terminal summary digest is not the batch’s.',
      });
    case 'batch-not-terminal':
      return causeError('FOLDER_SYNC_BATCH_NOT_TERMINAL', {
        message: 'The batch still has a pending operation.',
      });
    case 'replacement-conflict':
      return causeError('FOLDER_SYNC_REPLACEMENT_CONFLICT', {
        message:
          'The binding was already replaced by a different client binding, or that client binding is in use.',
      });
    case 'batch-staging':
      return causeError('FOLDER_SYNC_BATCH_STAGING', {
        message: 'The batch is still receiving manifest pages; finalize it first.',
      });
    case 'page-out-of-order':
      return causeError('FOLDER_SYNC_PAGE_OUT_OF_ORDER', {
        message:
          'An earlier page is missing, or the page carries more operations than the batch declared.',
      });
    case 'page-conflict':
      return causeError('FOLDER_SYNC_PAGE_CONFLICT', {
        message: 'A page with this index was already stored with different operations.',
      });
    case 'manifest-incomplete':
      return causeError('FOLDER_SYNC_MANIFEST_INCOMPLETE', {
        message: 'Not every operation the batch declared has arrived.',
      });
    case 'batch-closed':
      return causeError('FOLDER_SYNC_BATCH_CLOSED', {
        message: 'The batch was sealed before it was finalized and can never execute.',
      });
    case 'manifest-too-large':
      return causeError('FOLDER_SYNC_MANIFEST_TOO_LARGE', {
        message:
          'The page would take the staged manifest past its byte limit, so it was not stored. Seal the batch and register the change in smaller batches.',
      });
  }
}

function unsupportedKinds(
  execution: FolderSyncExecution,
  operations: readonly FolderSyncOperation[],
): FolderSyncOperationKind[] {
  return [...new Set(operations.map(({ kind }) => kind))].filter(
    (kind) => !execution.executable.has(kind),
  );
}

function notSupported(
  _listed: { readonly NOT_IMPLEMENTED: unknown },
  operations: FolderSyncOperationKind[],
) {
  return causeError('NOT_IMPLEMENTED', {
    message: 'This brain cannot execute every operation variant of the batch.',
    data: { operations },
  });
}

function invalidManifest(
  _listed: { readonly FOLDER_SYNC_MANIFEST_INVALID: unknown },
  problems: readonly FolderSyncManifestProblem[],
) {
  return causeError('FOLDER_SYNC_MANIFEST_INVALID', {
    message: 'The operation manifest breaks the folder sync rules.',
    data: { problems: problems.map((problem) => ({ ...problem })) },
  });
}

function folderSyncUnavailable(
  message: string,
  cause: FolderSyncUnavailableCause,
  retryAfter: string,
  thrown?: unknown,
) {
  return withRetryAfter(
    causeError('FOLDER_SYNC_UNAVAILABLE', { message, data: { cause }, cause: thrown }),
    retryAfter,
  );
}

function stagedOperations(pages: readonly string[]): FolderSyncOperation[] {
  return pages.flatMap((page) => FolderSyncStoredOperationSchema.array().parse(JSON.parse(page)));
}

async function verifyStagedManifest(
  store: FolderSyncStore,
  execution: FolderSyncExecution,
  lookup: FolderSyncFinalizeLookup,
  head: FolderSyncFinalizeHead,
): Promise<FolderSyncFinalizeVerdict> {
  const staged = await store.readStagedPages({ ...lookup, pagesReceived: head.pagesReceived });
  if (staged.state === 'changed') return { kind: 'changed' };
  if (staged.state === 'incomplete') return { kind: 'incomplete' };
  const operations = stagedOperations(staged.pages);
  if (operations.length !== head.operationCount) return { kind: 'incomplete' };
  const unsupported = unsupportedKinds(execution, operations);
  if (unsupported.length > 0) return { kind: 'unsupported', operations: unsupported };
  const prepared = prepareFolderSyncManifest(operations);
  if (!prepared.ok)
    return { kind: 'invalid', problems: prepared.problems.map((problem) => ({ ...problem })) };
  if (prepared.manifest.manifestHash !== head.manifestHash) return { kind: 'mismatch' };
  return {
    kind: 'prepared',
    pages: staged.pages.length,
    operations: prepared.manifest.operations,
  };
}

function storageCheckedCall<T>(
  errors: { readonly STORAGE_FULL: unknown; readonly FOLDER_SYNC_UNAVAILABLE: unknown },
  run: () => Promise<T>,
): Promise<T> {
  return storeCall(errors, async () => {
    try {
      return await run();
    } catch (cause) {
      if (cause instanceof BrainStorageFullError)
        throw causeError('STORAGE_FULL', { message: cause.message, data: {}, cause });
      throw cause;
    }
  });
}

async function storeCall<T>(
  _listed: { readonly FOLDER_SYNC_UNAVAILABLE: unknown },
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    if (cause instanceof ORPCError) throw cause;
    if (cause instanceof Error && TRANSIENT_STORAGE_ERRORS.has(cause.name))
      throw folderSyncUnavailable(
        'Folder sync storage is temporarily unavailable. Retry the request unchanged.',
        'storage',
        STORAGE_RETRY_AFTER_SECONDS,
        cause,
      );
    throw cause;
  }
}

type FolderSyncAnswers = PublicApiHandlerOutputs['brains']['folderSync'];
type FolderSyncBindingAnswer = FolderSyncAnswers['bindings']['register'];
type FolderSyncBatchAnswer = FolderSyncAnswers['batches']['get'];
type FolderSyncOperationOutcomeAnswer = Extract<
  FolderSyncBatchAnswer,
  { readonly kind: 'detailed' }
>['operations'][number];
type FolderSyncOperationResultAnswer = FolderSyncAnswers['batches']['execute'];

function operationOutcomeOutput(
  operation: FolderSyncOperationRecord,
): FolderSyncOperationOutcomeAnswer {
  const base = {
    operationId: operation.operationId,
    operationKind: operation.kind,
    operationHash: operation.operationHash,
    cleanup: operation.cleanup,
  };
  switch (operation.state) {
    case 'pending':
      return { ...base, kind: 'pending' };
    case 'applied':
      return { ...base, kind: 'applied', receipt: operation.receipt };
    case 'refused':
      return { ...base, kind: 'refused', reason: operation.reason };
  }
}

function operationResultOutput(
  operation: Extract<FolderSyncExecuteResult, { readonly kind: 'outcome' }>['record'],
): FolderSyncOperationResultAnswer {
  const base = {
    operationId: operation.operationId,
    operationKind: operation.kind,
    operationHash: operation.operationHash,
    cleanup: operation.cleanup,
  };
  return operation.state === 'applied'
    ? { ...base, kind: 'applied', receipt: operation.receipt }
    : { ...base, kind: 'refused', reason: operation.reason };
}

function bindingOutput(binding: FolderSyncBindingRecord): FolderSyncBindingAnswer {
  return {
    id: binding.bindingId,
    clientBindingId: binding.clientBindingId,
    incarnationId: binding.incarnationId,
    status: binding.status,
  };
}

function batchOutput(batch: FolderSyncBatchRecord): FolderSyncBatchAnswer {
  const identity = {
    id: batch.batchId,
    bindingId: batch.bindingId,
    incarnationId: batch.incarnationId,
    sequence: batch.sequence,
    manifestHash: batch.manifestHash,
  };
  if (batch.compacted)
    return {
      ...identity,
      kind: 'compacted',
      status: 'terminal_details_compacted',
      summaryDigest: batch.summaryDigest,
    };
  if (batch.status === 'staging')
    return {
      ...identity,
      kind: 'staging',
      status: 'staging',
      reviewId: batch.reviewId,
      operationCount: batch.operationCount,
      pagesReceived: batch.pagesReceived,
    };
  return {
    ...identity,
    kind: 'detailed',
    status: batch.status,
    reviewId: batch.reviewId,
    ...(batch.summaryDigest === undefined ? {} : { summaryDigest: batch.summaryDigest }),
    operations: batch.operations.map(operationOutcomeOutput),
  };
}

function principalOf(context: FolderSyncCallerContext): string {
  return context.actor.actor.id;
}

function writerOf(context: FolderSyncCallerContext): WriterActor {
  if (context.writer === undefined) throw new Error('A folder sync write needs a resolved writer.');
  return context.writer;
}

async function controlAuthority(
  context: FolderSyncCallerContext,
): Promise<{ readonly authority?: BrainActionAuthority }> {
  const authority = await context.actor.actionAccess?.require();
  return authority === undefined ? {} : { authority };
}

async function requireRead(context: FolderSyncCallerContext): Promise<void> {
  await context.actor.actionAccess?.require();
}

const OPERATION_RETRY_AFTER_SECONDS = '1';

const EXECUTE_CONFLICT_MESSAGE = 'The folder sync operation cannot execute in its current state.';

function executeConflict(result: Extract<FolderSyncExecuteResult, { readonly kind: 'conflict' }>) {
  switch (result.reason) {
    case 'binding_revoked':
      return causeError('FOLDER_SYNC_BINDING_REVOKED', { message: EXECUTE_CONFLICT_MESSAGE });
    case 'stale_incarnation':
      return causeError('FOLDER_SYNC_STALE_INCARNATION', {
        message: EXECUTE_CONFLICT_MESSAGE,
        data: result.incarnationId === undefined ? {} : { incarnationId: result.incarnationId },
      });
    case 'operation_mismatch':
      return causeError('FOLDER_SYNC_OPERATION_MISMATCH', { message: EXECUTE_CONFLICT_MESSAGE });
    case 'dependency_pending':
      return withRetryAfter(
        causeError('FOLDER_SYNC_DEPENDENCY_PENDING', { message: EXECUTE_CONFLICT_MESSAGE }),
        PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS,
      );
    case 'dependency_refused':
      return causeError('FOLDER_SYNC_DEPENDENCY_PENDING', { message: EXECUTE_CONFLICT_MESSAGE });
    case 'terminal_details_compacted':
      return causeError('FOLDER_SYNC_DETAILS_COMPACTED', { message: EXECUTE_CONFLICT_MESSAGE });
    case 'batch_staging':
      return causeError('FOLDER_SYNC_BATCH_STAGING', { message: EXECUTE_CONFLICT_MESSAGE });
  }
}

function executeAnswer(errors: FolderSyncErrors, result: FolderSyncExecuteResult) {
  switch (result.kind) {
    case 'outcome':
      return operationResultOutput(result.record);
    case 'not-found':
      throw errors.NOT_FOUND({
        message: `No folder sync ${result.resource} matches this request.`,
        data: { resource: result.resource },
      });
    case 'conflict':
      throw executeConflict(result);
    case 'upload-incomplete':
      throw withRetryAfter(
        causeError('ASSET_NOT_READY', {
          message: 'The upload has not received every part yet; nothing was applied.',
          data: { state: 'uploading' },
        }),
        PUBLIC_API_DEFAULT_RETRY_AFTER_SECONDS,
      );
    case 'content-mismatch':
      throw causeError('CONTENT_MISMATCH', {
        message: 'The content does not match the registered operation.',
      });
    case 'not-supported':
      throw notSupported(errors, [result.operation]);
    case 'unavailable':
      throw folderSyncUnavailable(
        'This request could not apply the operation now. Retry unchanged or read its status.',
        result.cause,
        OPERATION_RETRY_AFTER_SECONDS,
      );
    case 'identity-required':
      throw result.refusal === undefined
        ? folderSyncIdentityRequiredError()
        : folderSyncRefusalError(result.refusal);
  }
}

export function createBrainFolderSyncPublicApi(options: BrainFolderSyncPublicApiOptions) {
  const { store, service, admission } = options;
  const verification = options.verification ?? createFolderSyncFinalizeVerification();
  const execution: FolderSyncExecution =
    service === undefined ? { executable: new Set() } : options.execution;
  const family = brainFamily(options, { resource: 'brain' });
  const os = implement(servedContract).$context<BrainRequestContext>();
  const api = os.use(family.authorized).use(family.owned).use(family.semantics).brains.folderSync;
  const router = os.router({
    brains: {
      folderSync: {
        capabilities: {
          get: api.capabilities.get.handler(async ({ context }) => {
            await requireRead(context);
            return {
              protocol: FOLDER_SYNC_PROTOCOL,
              operations: FOLDER_SYNC_LISTED_OPERATION_KINDS.filter((kind) =>
                execution.executable.has(kind),
              ),
            };
          }),
        },
        bindings: {
          register: api.bindings.register.handler(
            answeringCreatedOrExisting(async ({ input, context, errors }) => {
              const caller = await controlAuthority(context);
              const result = await storeCall(errors, () =>
                store.registerBinding({
                  principalId: principalOf(context),
                  clientBindingId: input.clientBindingId,
                  protocol: input.protocol,
                  ...caller,
                }),
              );
              if (!result.ok) throw conflictRefusal(errors, result);
              return { created: result.created, answer: bindingOutput(result.binding) };
            }),
          ),
          replace: api.bindings.replace.handler(async ({ input, context, errors }) => {
            const caller = await controlAuthority(context);
            const result = await storeCall(errors, () =>
              store.replaceBinding({
                principalId: principalOf(context),
                bindingId: input.bindingId,
                expectedIncarnationId: input.incarnationId,
                clientBindingId: input.clientBindingId,
                ...caller,
              }),
            );
            if (!result.ok) throw bindingStoreRefusal(errors, result);
            return {
              replaced: bindingOutput(result.replaced),
              sealedBatch:
                result.sealedBatch === undefined ? null : batchOutput(result.sealedBatch),
              binding: bindingOutput(result.binding),
            };
          }),
          snapshot: {
            get: api.bindings.snapshot.get.handler(async ({ input, context, errors, signal }) => {
              await requireRead(context);
              if (service === undefined)
                throw causeError('NOT_IMPLEMENTED', {
                  message: 'This brain does not serve folder sync snapshots.',
                  data: { operations: [] },
                });
              const result = await storeCall(errors, () =>
                service.snapshots.read({
                  principalId: principalOf(context),
                  bindingId: input.bindingId,
                  incarnationId: input.incarnationId,
                  subjects: input.subjects,
                  renames: input.renames,
                  ...(input.limit === undefined ? {} : { limit: input.limit }),
                  ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
                  remainingMs: () => publicApiRemainingMs(signal),
                }),
              );
              switch (result.kind) {
                case 'snapshot':
                  return result.snapshot;
                case 'not-found':
                  throw missingRefusal(errors, 'binding-not-found');
                case 'conflict':
                  throw conflictRefusal(
                    errors,
                    result.reason === 'binding_revoked'
                      ? { ok: false, reason: 'binding-revoked' }
                      : {
                          ok: false,
                          reason: 'stale-incarnation',
                          incarnationId: result.incarnationId ?? input.incarnationId,
                        },
                  );
                case 'bad-cursor':
                  throw errors.BAD_REQUEST({
                    message: 'The cursor does not belong to this snapshot request.',
                    data: {
                      issues: [
                        { path: ['cursor'], message: 'Not a cursor of this snapshot request.' },
                      ],
                    },
                  });
              }
            }),
          },
        },
        batches: {
          register: api.batches.register.handler(async ({ input, context, errors }) => {
            const caller = await controlAuthority(context);
            const unsupported = unsupportedKinds(execution, input.operations);
            if (unsupported.length > 0) throw notSupported(errors, unsupported);
            const prepared = prepareFolderSyncManifest(input.operations);
            if (!prepared.ok) throw invalidManifest(errors, prepared.problems);
            const { manifestHash, operations } = prepared.manifest;
            const result = await storageCheckedCall(errors, () =>
              store.registerBatch({
                principalId: principalOf(context),
                bindingId: input.bindingId,
                incarnationId: input.incarnationId,
                reviewId: input.reviewId,
                reviewRevision: input.reviewRevision,
                safetyGeneration: input.safetyGeneration,
                policyVersion: input.policyVersion,
                idempotencyKey: input.idempotencyKey,
                registrationHash: folderSyncRegistrationHash({
                  incarnationId: input.incarnationId,
                  reviewId: input.reviewId,
                  reviewRevision: input.reviewRevision,
                  safetyGeneration: input.safetyGeneration,
                  policyVersion: input.policyVersion,
                  manifestHash,
                }),
                manifestHash,
                operations,
                ...caller,
              }),
            );
            if (!result.ok) throw bindingStoreRefusal(errors, result);
            return batchOutput(result.batch);
          }),
          stage: api.batches.stage.handler(async ({ input, context, errors }) => {
            const caller = await controlAuthority(context);
            const result = await storageCheckedCall(errors, () =>
              store.stageBatch({
                principalId: principalOf(context),
                bindingId: input.bindingId,
                incarnationId: input.incarnationId,
                reviewId: input.reviewId,
                reviewRevision: input.reviewRevision,
                safetyGeneration: input.safetyGeneration,
                policyVersion: input.policyVersion,
                idempotencyKey: input.idempotencyKey,
                registrationHash: folderSyncStagedRegistrationHash({
                  incarnationId: input.incarnationId,
                  reviewId: input.reviewId,
                  reviewRevision: input.reviewRevision,
                  safetyGeneration: input.safetyGeneration,
                  policyVersion: input.policyVersion,
                  manifestHash: input.manifestHash,
                  operationCount: input.operationCount,
                }),
                manifestHash: input.manifestHash,
                operationCount: input.operationCount,
                ...caller,
              }),
            );
            if (!result.ok) throw bindingStoreRefusal(errors, result);
            return batchOutput(result.batch);
          }),
          pages: {
            add: api.batches.pages.add.handler(async ({ input, context, errors }) => {
              const caller = await controlAuthority(context);
              const unsupported = unsupportedKinds(execution, input.operations);
              if (unsupported.length > 0) throw notSupported(errors, unsupported);
              const result = await storageCheckedCall(errors, () =>
                store.putBatchPage({
                  principalId: principalOf(context),
                  bindingId: input.bindingId,
                  batchId: input.batchId,
                  incarnationId: input.incarnationId,
                  page: input.page,
                  pageHash: folderSyncPageHash(input.operations),
                  operationCount: input.operations.length,
                  operations: canonicalJson(
                    input.operations.map(earlierSpelledFolderSyncOperation),
                  ),
                  maxManifestBytes: FOLDER_SYNC_LIMITS.stagedManifestBytes,
                  ...caller,
                }),
              );
              if (!result.ok) throw batchStoreRefusal(errors, result);
              return batchOutput(result.batch);
            }),
          },
          finalize: api.batches.finalize.handler(async ({ input, context, errors }) => {
            const caller = await controlAuthority(context);
            const lookup = {
              principalId: principalOf(context),
              bindingId: input.bindingId,
              batchId: input.batchId,
              incarnationId: input.incarnationId,
            };
            const head = await storeCall(errors, () => store.readFinalizeHead(lookup));
            if (!head.ok) throw batchStoreRefusal(errors, head);
            if (head.compacted || head.manifestHash !== input.manifestHash)
              throw conflictRefusal(errors, { ok: false, reason: 'manifest-mismatch' });
            const finalize = async (
              pages: number,
              operations: Parameters<typeof store.finalizeBatch>[0]['operations'],
            ) => {
              const finalized = await storeCall(errors, () =>
                store.finalizeBatch({
                  ...lookup,
                  manifestHash: input.manifestHash,
                  pages,
                  operations,
                  ...caller,
                }),
              );
              if (!finalized.ok) throw batchStoreRefusal(errors, finalized);
              return batchOutput(finalized.batch);
            };
            if (!head.staging) return finalize(0, []);
            const check = verification.check(
              {
                brainId: options.projectId,
                principalId: lookup.principalId,
                bindingId: lookup.bindingId,
                incarnationId: lookup.incarnationId,
                batchId: lookup.batchId,
                manifestHash: head.manifestHash,
                pagesReceived: head.pagesReceived,
              },
              () => verifyStagedManifest(store, execution, lookup, head),
            );
            const answer = async (verdict: FolderSyncFinalizeVerdict) => {
              switch (verdict.kind) {
                case 'changed':
                  return finalize(0, []);
                case 'incomplete':
                  throw conflictRefusal(errors, { ok: false, reason: 'manifest-incomplete' });
                case 'unsupported':
                  throw notSupported(errors, [...verdict.operations]);
                case 'invalid':
                  throw invalidManifest(errors, verdict.problems);
                case 'mismatch':
                  throw conflictRefusal(errors, { ok: false, reason: 'manifest-mismatch' });
                case 'prepared':
                  return finalize(verdict.pages, verdict.operations);
              }
            };
            switch (check.kind) {
              case 'remembered':
                return answer(check.verdict);
              case 'busy':
                throw folderSyncUnavailable(
                  'Folder sync is checking another staged manifest. Retry the request unchanged.',
                  'busy',
                  OPERATION_RETRY_AFTER_SECONDS,
                );
              case 'joined':
                return answer(await storeCall(errors, () => check.verdict));
              case 'leading':
                try {
                  return await answer(await storeCall(errors, () => check.verdict));
                } finally {
                  check.release();
                }
            }
          }),
          get: api.batches.get.handler(async ({ input, context, errors }) => {
            await requireRead(context);
            const result = await storeCall(errors, () =>
              store.readBatch({
                principalId: principalOf(context),
                bindingId: input.bindingId,
                batchId: input.batchId,
              }),
            );
            if (!result.ok) throw missingRefusal(errors, result.reason);
            return batchOutput(result.batch);
          }),
          seal: api.batches.seal.handler(async ({ input, context, errors }) => {
            const caller = await controlAuthority(context);
            const result = await storeCall(errors, () =>
              store.sealBatch({
                principalId: principalOf(context),
                bindingId: input.bindingId,
                batchId: input.batchId,
                incarnationId: input.incarnationId,
                manifestHash: input.manifestHash,
                ...caller,
              }),
            );
            if (!result.ok) throw batchStoreRefusal(errors, result);
            return batchOutput(result.batch);
          }),
          execute: api.batches.execute.handler(async ({ input, context, errors }) => {
            if (service === undefined)
              throw causeError('NOT_IMPLEMENTED', {
                message: 'This brain cannot execute folder sync operations.',
                data: { operations: [] },
              });
            const result = await storageCheckedCall(errors, () =>
              service.operations.execute({
                principalId: principalOf(context),
                writer: writerOf(context),
                ref: {
                  bindingId: input.bindingId,
                  incarnationId: input.incarnationId,
                  batchId: input.batchId,
                  operationId: input.operationId,
                  operationHash: input.operationHash,
                },
                ...(input.content === undefined ? {} : { content: input.content }),
                ...(context.actor.actionAccess === undefined
                  ? {}
                  : { actionAccess: context.actor.actionAccess }),
                boundFolder: () =>
                  boundFolderEvidence(admission, context.request.headers, {
                    principalId: principalOf(context),
                    sessionId: context.principal?.sessionId,
                    clientId: context.client?.id,
                    effectiveActor:
                      localRequestAgent(context.request).agentId === undefined
                        ? 'principal'
                        : 'agent',
                  }),
              }),
            );
            return executeAnswer(errors, result);
          }),
          acknowledge: api.batches.acknowledge.handler(async ({ input, context, errors }) => {
            const caller = await controlAuthority(context);
            const result = await storeCall(errors, () =>
              store.acknowledgeBatch({
                principalId: principalOf(context),
                bindingId: input.bindingId,
                batchId: input.batchId,
                incarnationId: input.incarnationId,
                manifestHash: input.manifestHash,
                summaryDigest: input.summaryDigest,
                ...caller,
              }),
            );
            if (!result.ok) throw batchStoreRefusal(errors, result);
            return batchOutput(result.batch);
          }),
        },
      },
    },
  });
  return family.serve(router, { onFailure: reportFolderSyncFailure });
}
