import { randomUUID } from 'node:crypto';
import {
  earlierSpelledFolderSyncOperationKind,
  type FolderSyncOperation,
  type FolderSyncReceipt,
} from '@inkeep/openknowledge-core/public-api';
import { assertBrainMutationAuthority } from '../brain-action-authority.ts';
import { getLogger } from '../runtime-logger.ts';
import type { ExecCommitSettlement } from '../services/exec-settlement.ts';
import { StorageLimitReachedError } from '../storage/brain-capacity.ts';
import type { FolderSyncAssetObservation } from '../storage/folder-sync-store.ts';
import type { ExecCatalogPlan, ExecCatalogRequest } from '../storage/providers.ts';
import {
  decideRefusal,
  emptyCatalog,
  type FolderSyncCommitRefusal,
  GuardMismatch,
  guardContext,
  isTooManyReferences,
  pathPostState,
  ReferencesUnavailable,
} from './document-operations.ts';
import {
  checkFolderSyncGuards,
  type FolderSyncGuardFailure,
  referenceDigestKey,
} from './guards.ts';
import {
  type FolderSyncAssetPublication,
  type FolderSyncAssetPublished,
  type FolderSyncExecuteResult,
  type FolderSyncExecutor,
  type FolderSyncExecutors,
  type FolderSyncJob,
  isTerminal,
  readOutcome,
} from './operations.ts';
import { assetVersion, referenceSetDigest } from './versions.ts';

const log = getLogger('folder-sync:asset-operations');

const ATTEMPTS = 3;

const NO_REFERENCES: ReadonlyMap<string, string> = new Map();

type AssetOperation<Kind extends FolderSyncOperation['kind']> = Extract<
  FolderSyncOperation,
  { readonly kind: Kind }
>;

type Produced = FolderSyncReceipt['produced'];

type ExecutableChanges = Extract<ExecCatalogPlan, { readonly ok: true }>['executableChanges'];

type CatalogAttempt =
  | { readonly kind: 'applied'; readonly executableChanges: ExecutableChanges }
  | { readonly kind: 'refused' }
  | { readonly kind: 'retry' };

function observedAsset(
  job: FolderSyncJob,
  transaction: unknown,
  assetId: string,
): FolderSyncAssetObservation {
  const observed = job.host.store.catalog.asset(transaction, assetId);
  if (observed === undefined) throw new Error('A committed folder sync attachment vanished');
  return observed;
}

function assetPostState(
  job: FolderSyncJob,
  observed: FolderSyncAssetObservation,
): Produced[number] {
  return {
    resource: { kind: 'asset', itemId: observed.assetId },
    version: assetVersion(job.host.projectId, observed),
  };
}

function assetReceipt(
  job: FolderSyncJob,
  transaction: unknown,
  assetId: string,
  produced: (after: FolderSyncAssetObservation) => Produced,
): FolderSyncReceipt {
  const after = observedAsset(job, transaction, assetId);
  const version = assetVersion(job.host.projectId, after);
  return {
    item: { kind: 'asset', itemId: assetId },
    result: after.deleted
      ? {
          state: 'tombstone',
          path: job.operation.kind === 'asset_delete' ? job.operation.path : after.path,
          version,
        }
      : { state: 'present', path: after.path, version },
    produced: produced(after),
    commitId: randomUUID(),
  };
}

function guardedSql(
  job: FolderSyncJob,
  referenceDigests: ReadonlyMap<string, string> = NO_REFERENCES,
): (transaction: unknown) => void {
  const context = guardContext(job, referenceDigests);
  return (transaction) => {
    assertBrainMutationAuthority(job.authority);
    job.host.store.fence.assertOperationExecutable(transaction, job.ref);
    const failure = checkFolderSyncGuards(context, transaction, job.operation);
    if (failure !== undefined) throw new GuardMismatch(failure);
  };
}

function recordReceipt(job: FolderSyncJob, transaction: unknown, receipt: FolderSyncReceipt): void {
  job.host.store.fence.recordOperationReceipt(transaction, {
    ref: job.ref,
    receipt,
    cleanup: 'complete',
  });
}

async function decide(
  job: FolderSyncJob,
  planFailure: FolderSyncCommitRefusal | undefined,
  referenceDigests: ReadonlyMap<string, string> = NO_REFERENCES,
): Promise<CatalogAttempt> {
  const decided = await decideRefusal(job, referenceDigests, planFailure);
  return decided.kind === 'retry' ? { kind: 'retry' } : { kind: 'refused' };
}

async function terminalOutcome(job: FolderSyncJob): Promise<FolderSyncExecuteResult> {
  const outcome = await readOutcome(job.host, job.ref);
  if (isTerminal(outcome)) return { kind: 'outcome', record: outcome };
  throw new Error('A folder sync operation finished without a terminal record');
}

type PlanRefusal = Extract<ExecCatalogPlan, { readonly ok: false }>['reason'];

export interface CatalogOperationOptions {
  readonly references?: () => Promise<ReadonlyMap<string, string>>;
  readonly planRefusal?: (reason: PlanRefusal) => FolderSyncCommitRefusal | undefined;
  readonly admit?: () => FolderSyncCommitRefusal | 'retry' | undefined;
}

function defaultPlanRefusal(reason: PlanRefusal): FolderSyncCommitRefusal | undefined {
  return reason === 'not-found' ? undefined : 'destination_conflict';
}

async function attemptCatalog(
  job: FolderSyncJob,
  catalog: ExecCatalogRequest,
  receipt: (transaction: unknown) => FolderSyncReceipt,
  referenceDigests: ReadonlyMap<string, string>,
  options: CatalogOperationOptions,
): Promise<CatalogAttempt> {
  const { host, ref } = job;
  const sql = guardedSql(job, referenceDigests);
  const planRefusal = options.planRefusal ?? defaultPlanRefusal;
  let executableChanges: ExecutableChanges = [];
  try {
    const committed = await host.registry.runExecCommit(
      async (plan): Promise<{ readonly planFailure?: FolderSyncCommitRefusal } | undefined> => {
        if (!plan.ok) {
          const planFailure = planRefusal(plan.reason);
          return planFailure === undefined ? {} : { planFailure };
        }
        const admitted = options.admit?.();
        if (admitted === 'retry') return {};
        if (admitted !== undefined) return { planFailure: admitted };
        await host.persistence.commitStagedWrites({
          writes: [],
          authority: job.authority,
          attribution: job.attribution,
          command: `folder-sync ${ref.batchId} ${ref.operationId}`,
          residentDocument: async () => undefined,
          expectedHeads: [],
          catalog: {
            lineage: plan.docIds,
            sql: (transaction) => {
              sql(transaction);
              plan.sql(transaction as never);
            },
            complete: (transaction) => recordReceipt(job, transaction, receipt(transaction)),
          },
        });
        plan.settle();
        executableChanges = plan.executableChanges;
        return undefined;
      },
      catalog,
    );
    return committed === undefined
      ? { kind: 'applied', executableChanges }
      : decide(job, committed.planFailure, referenceDigests);
  } catch (error) {
    if (error instanceof GuardMismatch) return decide(job, undefined, referenceDigests);
    if (error instanceof StorageLimitReachedError)
      return decide(job, 'storage_limit_reached', referenceDigests);
    throw error;
  }
}

export async function runCatalogOperation(
  job: FolderSyncJob,
  catalog: ExecCatalogRequest | (() => ExecCatalogRequest),
  receipt: (transaction: unknown) => FolderSyncReceipt,
  settlement: ExecCommitSettlement,
  options: CatalogOperationOptions = {},
): Promise<FolderSyncExecuteResult> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    let referenceDigests: ReadonlyMap<string, string>;
    try {
      referenceDigests = await (options.references?.() ?? NO_REFERENCES);
    } catch (error) {
      if (error instanceof ReferencesUnavailable)
        return { kind: 'unavailable', cause: 'references' };
      throw error;
    }
    const request = typeof catalog === 'function' ? catalog() : catalog;
    const attempted = await attemptCatalog(job, request, receipt, referenceDigests, options);
    if (attempted.kind === 'retry') continue;
    if (attempted.kind === 'applied') {
      for (const { name, executable } of attempted.executableChanges)
        log.info(
          {
            event: 'document.executable.changed',
            principalId: job.principalId,
            bindingId: job.ref.bindingId,
            batchId: job.ref.batchId,
            operationId: job.ref.operationId,
            kind: earlierSpelledFolderSyncOperationKind(job.operation.kind),
            docName: name,
            executable,
          },
          'A bound folder changed whether a document is executable',
        );
      await job.host
        .settle({
          ...settlement,
          changedModes: attempted.executableChanges.map(({ name }) => name),
        })
        .catch((error: unknown) =>
          log.warn(
            { err: error, kind: earlierSpelledFolderSyncOperationKind(job.operation.kind) },
            'a folder sync attachment change applied, but announcing it to open views failed',
          ),
        );
    }
    return terminalOutcome(job);
  }
  return { kind: 'unavailable', cause: 'busy' };
}

function renameReferences(
  job: FolderSyncJob,
  operation: AssetOperation<'asset_rename'>,
): () => Promise<ReadonlyMap<string, string>> {
  return async () => {
    const digests = new Map<string, string>();
    const preview = job.host.assetRenameReferences;
    const assetId = operation.item.resource.itemId;
    for (const { resource } of operation.guards) {
      if (resource.kind !== 'references' || preview === undefined) continue;
      if (resource.target.kind !== 'asset' || resource.target.itemId !== assetId) continue;
      try {
        const { candidates } = await preview({
          fromPath: operation.fromPath,
          toPath: operation.toPath,
        });
        const referrers = candidates.flatMap((name) => job.host.registry.idForPath(name) ?? []);
        digests.set(
          referenceDigestKey(resource.target),
          referenceSetDigest(assetId, operation.toPath, referrers),
        );
      } catch (error) {
        if (isTooManyReferences(error)) {
          log.warn(
            { batchId: job.ref.batchId, operationId: job.ref.operationId },
            'an attachment rename has more documents that may link to it than one enumeration reads, so its reviewed reference set cannot hold',
          );
          continue;
        }
        log.warn(
          { err: error, batchId: job.ref.batchId, operationId: job.ref.operationId },
          'an attachment rename could not enumerate the documents that link to it; the operation stays pending',
        );
        throw new ReferencesUnavailable({ cause: error });
      }
    }
    return digests;
  };
}

function renameOperation(
  job: FolderSyncJob,
  operation: AssetOperation<'asset_rename'>,
): Promise<FolderSyncExecuteResult> {
  const folders = operation.effects.createsFolders;
  return runCatalogOperation(
    job,
    {
      ...emptyCatalog(job),
      createdFolders: folders,
      renamedAssets: [{ from: operation.fromPath, to: operation.toPath }],
    },
    (transaction) =>
      assetReceipt(job, transaction, operation.item.resource.itemId, (after) => [
        ...folders.map((folder) => pathPostState(job, transaction, folder)),
        assetPostState(job, after),
        pathPostState(job, transaction, operation.fromPath),
        pathPostState(job, transaction, operation.toPath),
      ]),
    {
      deleted: [],
      renamed: [],
      created: [],
      changedFolders: folders,
      changedAssets: [operation.fromPath, operation.toPath],
    },
    { references: renameReferences(job, operation) },
  );
}

function deleteOperation(
  job: FolderSyncJob,
  operation: AssetOperation<'asset_delete'>,
): Promise<FolderSyncExecuteResult> {
  return runCatalogOperation(
    job,
    { ...emptyCatalog(job), deletedAssets: [operation.path] },
    (transaction) =>
      assetReceipt(job, transaction, operation.item.resource.itemId, (after) => [
        assetPostState(job, after),
        pathPostState(job, transaction, operation.path),
      ]),
    { deleted: [], renamed: [], created: [], changedAssets: [operation.path] },
  );
}

function planFailureOf(published: FolderSyncAssetPublished): FolderSyncGuardFailure | undefined {
  return published.kind === 'name-refused' || published.kind === 'destination-taken'
    ? 'destination_conflict'
    : undefined;
}

async function publishOperation(
  job: FolderSyncJob,
  operation: AssetOperation<'asset_create' | 'asset_update'>,
): Promise<FolderSyncExecuteResult> {
  const { assets } = job.host;
  if (assets === undefined) return { kind: 'not-supported', operation: operation.kind };
  const { content } = job;
  if (content?.kind !== 'upload') return { kind: 'content-mismatch' };
  const reference = { principalId: job.principalId, ref: job.ref, uploadId: content.uploadId };
  const staged = await assets.stage({ ...reference, intended: operation.content });
  switch (staged.kind) {
    case 'not-staged':
      return { kind: 'content-mismatch' };
    case 'incomplete':
      return { kind: 'upload-incomplete' };
    case 'unavailable':
      return { kind: 'unavailable', cause: 'storage' };
    case 'content-mismatch':
      await assets.release(reference);
      return { kind: 'content-mismatch' };
    case 'staged':
      break;
  }
  const folders = operation.kind === 'asset_create' ? operation.effects.createsFolders : [];
  const publication: FolderSyncAssetPublication = {
    reference,
    object: staged.object,
    target:
      operation.kind === 'asset_create'
        ? { kind: 'create', path: operation.path }
        : { kind: 'update', assetId: operation.item.resource.itemId },
    attribution: job.attribution,
    ...(job.executableBit === undefined ? {} : { executable: job.executableBit }),
    sql: guardedSql(job),
    complete: (transaction, assetId) =>
      recordReceipt(
        job,
        transaction,
        assetReceipt(job, transaction, assetId, (after) =>
          operation.kind === 'asset_create'
            ? [
                ...folders.map((folder) => pathPostState(job, transaction, folder)),
                pathPostState(job, transaction, operation.path),
              ]
            : [assetPostState(job, after)],
        ),
      ),
  };
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    let published: FolderSyncAssetPublished | undefined;
    try {
      published = await assets.publish(publication);
    } catch (error) {
      if (!(error instanceof GuardMismatch)) throw error;
    }
    if (published?.kind === 'published') return terminalOutcome(job);
    if (published?.kind === 'not-staged') return { kind: 'content-mismatch' };
    const decided = await decide(
      job,
      published === undefined ? undefined : planFailureOf(published),
    );
    if (decided.kind === 'retry') continue;
    return terminalOutcome(job);
  }
  return { kind: 'unavailable', cause: 'busy' };
}

function assetExecutor<Kind extends FolderSyncOperation['kind']>(
  kind: Kind,
  run: (job: FolderSyncJob, operation: AssetOperation<Kind>) => Promise<FolderSyncExecuteResult>,
  takesUpload: boolean,
): FolderSyncExecutor {
  return {
    accepts: (operation, content) =>
      operation.kind === kind && (takesUpload ? content?.kind === 'upload' : content === undefined),
    run: (job) => {
      if (job.operation.kind !== kind)
        throw new Error(`A ${kind} executor received ${job.operation.kind}`);
      return run(job, job.operation as AssetOperation<Kind>);
    },
    retryCleanup: async () => undefined,
    ...(takesUpload
      ? {
          abandon: async (host, principalId, ref, content) => {
            if (content.kind === 'upload' && host.assets !== undefined)
              await host.assets.release({ principalId, ref, uploadId: content.uploadId });
          },
        }
      : {}),
  };
}

export const ASSET_CATALOG_FOLDER_SYNC_EXECUTORS: FolderSyncExecutors = {
  asset_rename: assetExecutor('asset_rename', renameOperation, false),
  asset_delete: assetExecutor('asset_delete', deleteOperation, false),
};

export const ASSET_PUBLICATION_FOLDER_SYNC_EXECUTORS: FolderSyncExecutors = {
  asset_create: assetExecutor('asset_create', publishOperation, true),
  asset_update: assetExecutor('asset_update', publishOperation, true),
};
