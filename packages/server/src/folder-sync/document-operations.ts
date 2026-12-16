import { randomUUID } from 'node:crypto';
import {
  documentSourceBytes,
  growsPastPageLine,
  textSiblingOfPage,
} from '@inkeep/openknowledge-core';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  earlierSpelledFolderSyncOperationKind,
  type FolderSyncGuardResource,
  type FolderSyncOperation,
  type FolderSyncReceipt,
} from '@inkeep/openknowledge-core/public-api';
import { applyFastDiff } from '@inkeep/openknowledge-core/rename-links';
import * as Y from 'yjs';
import { withDerivedFragment } from '../bash/commit-staged.ts';
import { AssetRenameTooManyReferencesError } from '../brain-asset-reference-rewrite.ts';
import { isReservedForUserTree } from '../cc1-broadcast.ts';
import type { OwnedConditionalDocuments } from '../conditional-documents.ts';
import { isSupportedDocFile } from '../doc-extensions.ts';
import { getLogger } from '../runtime-logger.ts';
import type { ExecCommitSettlement } from '../services/exec-settlement.ts';
import { STAGED_SOURCE_ORIGIN } from '../staged-write-origin.ts';
import { foldCatalogName } from '../storage/asset-naming-policy.ts';
import { StorageLimitReachedError } from '../storage/brain-capacity.ts';
import type { DocId } from '../storage/doc-id.ts';
import { LinkCandidatesOverCapError } from '../storage/document-corpus-read-service.ts';
import type { FolderSyncDocumentObservation } from '../storage/folder-sync-store.ts';
import {
  type ExecCatalogPlan,
  type ExecCatalogRequest,
  type StagedDocumentWrite,
  StaleStagedWriteError,
  type StoredHeadVersion,
  type StoredStateReplay,
  type UnsettledResident,
} from '../storage/providers.ts';
import { stagedStoredFile } from '../stored-files.ts';
import { stageTextOnlyContentInto } from '../text-only-write.ts';
import { captureTransactionUpdate } from '../transaction-update.ts';
import {
  checkFolderSyncGuards,
  type FolderSyncGuardContext,
  type FolderSyncGuardFailure,
  guardedTextSibling,
  referenceDigestKey,
} from './guards.ts';
import {
  admissionUnavailable,
  completeCleanup,
  documentContentMatches,
  type FolderSyncExecuteResult,
  type FolderSyncExecutor,
  type FolderSyncExecutors,
  type FolderSyncHost,
  type FolderSyncJob,
  type FolderSyncTerminalRecord,
  type FolderSyncUnavailableCause,
  isTerminal,
  readOutcome,
} from './operations.ts';
import { countFolderSyncRefusal } from './telemetry.ts';
import {
  assetVersion,
  documentVersion,
  parentResourceOf,
  pathVersion,
  referenceSetDigest,
} from './versions.ts';

const log = getLogger('folder-sync:document-operations');

const ATTEMPTS = 3;

type OkPlan = Extract<ExecCatalogPlan, { readonly ok: true }>;

interface PreparedEffect {
  readonly catalog: ExecCatalogRequest;
  readonly writes: (plan: OkPlan) => StagedDocumentWrite[];
  readonly expectedHeads: readonly {
    readonly name: DocumentPath;
    readonly version: StoredHeadVersion;
  }[];
  readonly resident: (name: DocumentPath) => Y.Doc | undefined;
  readonly cleanup: 'pending' | 'complete';
  readonly receipt: (transaction: unknown, plan: OkPlan) => FolderSyncReceipt;
  readonly settlement: ExecCommitSettlement;
  readonly cleanupWhileHeld: boolean;
  readonly settleWhileHeld: boolean;
  readonly retireOwned?: (owned: OwnedConditionalDocuments) => Promise<void>;
  readonly releaseResident?: (host: FolderSyncHost) => Promise<void>;
  readonly settled: (host: FolderSyncHost) => boolean;
}

type DocumentSizeVerdict =
  | { readonly kind: 'within' }
  | { readonly kind: 'over-line'; readonly bytes: number; readonly line: number }
  | { readonly kind: 'over-cap'; readonly bytes: number; readonly cap: number }
  | { readonly kind: 'quarantined' };

type Preparation =
  | { readonly kind: 'ready'; readonly effect: PreparedEffect }
  | { readonly kind: 'decide' }
  | {
      readonly kind: 'too-large';
      readonly verdict: Exclude<DocumentSizeVerdict, { readonly kind: 'within' }>;
    }
  | { readonly kind: 'unavailable'; readonly cause: FolderSyncUnavailableCause };

export type FolderSyncCommitRefusal =
  | FolderSyncGuardFailure
  | 'invalid_name'
  | 'document_too_large'
  | 'storage_limit_reached'
  | 'symlink_outside_brain'
  | 'symlink_loop'
  | 'symlink_kind_mismatch'
  | 'symlink_reserved_path'
  | 'symlink_into_own_ancestor';

interface DocumentPlan {
  readonly docs: readonly { readonly id: DocId; readonly name?: DocumentPath }[];
  readonly namespaces: readonly string[];
  readonly references?: (owned: OwnedConditionalDocuments) => Promise<Map<string, string>>;
  readonly beforeAdmission?: () => Promise<void>;
  prepare(owned: OwnedConditionalDocuments): Promise<Preparation>;
}

export type Attempt =
  | { readonly kind: 'applied'; readonly effect: PreparedEffect }
  | { readonly kind: 'refused' }
  | { readonly kind: 'retry' }
  | { readonly kind: 'unavailable'; readonly cause: FolderSyncUnavailableCause };

export function isTooManyReferences(error: unknown): boolean {
  return (
    (error instanceof LinkCandidatesOverCapError && !error.retryable) ||
    error instanceof AssetRenameTooManyReferencesError
  );
}

export class ReferencesUnavailable extends Error {
  constructor(options: ErrorOptions) {
    super('The documents that link to a renamed item could not be enumerated', options);
    this.name = 'ReferencesUnavailable';
  }
}

export class GuardMismatch extends Error {
  readonly failure: FolderSyncGuardFailure;

  constructor(failure: FolderSyncGuardFailure) {
    super(`A folder sync guard no longer holds: ${failure}`);
    this.name = 'FolderSyncGuardMismatch';
    this.failure = failure;
  }
}

export function guardContext(
  job: FolderSyncJob,
  referenceDigests: ReadonlyMap<string, string>,
): FolderSyncGuardContext {
  const context: FolderSyncGuardContext = {
    projectId: job.host.projectId,
    catalog: job.host.store.catalog,
    fence: job.host.store.fence,
    bindingId: job.ref.bindingId,
    batchId: job.ref.batchId,
    referenceDigests,
  };
  return context;
}

export function emptyCatalog(job: FolderSyncJob): ExecCatalogRequest {
  return {
    origin: 'exec',
    deletedDocs: [],
    deletedFolders: [],
    renamedDocs: [],
    createdFolders: [],
    createdDocs: [],
    createdAssets: [],
    attribution: job.attribution,
  };
}

function stageSource(base: Y.Doc, intended: string, textOnly: boolean): Uint8Array {
  if (textOnly) return stageTextOnlyContentInto(base, intended);
  const text = base.getText('source');
  const update = captureTransactionUpdate(base, () =>
    base.transact(() => applyFastDiff(text, text.toString(), intended), STAGED_SOURCE_ORIGIN),
  );
  if (text.toString() !== intended)
    throw new Error('A staged folder sync write did not preserve its source bytes');
  return update;
}

function observeDocument(job: FolderSyncJob, docId: string) {
  return job.host.store.observe((transaction) =>
    job.host.store.catalog.document(transaction, docId),
  );
}

export function observedOrThrow(
  job: FolderSyncJob,
  transaction: unknown,
  docId: string,
): FolderSyncDocumentObservation {
  const observed = job.host.store.catalog.document(transaction, docId);
  if (observed === undefined) throw new Error('A committed folder sync document vanished');
  return observed;
}

export function pathPostState(
  job: FolderSyncJob,
  transaction: unknown,
  path: string,
): FolderSyncReceipt['produced'][number] {
  const observed = job.host.store.catalog.path(transaction, path);
  return {
    resource: { kind: 'path', path, parent: parentResourceOf(path, observed) },
    version: pathVersion(job.host.projectId, observed),
  };
}

export function itemPostState(
  job: FolderSyncJob,
  observed: FolderSyncDocumentObservation,
): FolderSyncReceipt['produced'][number] {
  const resource: FolderSyncGuardResource = { kind: 'document', itemId: observed.docId };
  return { resource, version: documentVersion(job.host.projectId, observed) };
}

function importedAsset(job: FolderSyncJob, transaction: unknown, path: string) {
  const occupant = job.host.store.catalog.path(transaction, path).occupant;
  if (occupant?.kind !== 'asset') throw new Error('A converted text sibling produced no asset');
  const observed = job.host.store.catalog.asset(transaction, occupant.itemId);
  if (observed === undefined || observed.deleted)
    throw new Error('A converted text sibling asset vanished during commit');
  return observed;
}

function witnessHead(owned: OwnedConditionalDocuments, docId: DocId) {
  const witness = owned.witness(docId);
  return witness.ok ? witness.witness.head : undefined;
}

function sameHead(head: StoredHeadVersion, observed: FolderSyncDocumentObservation): boolean {
  return head.epoch === observed.epoch && head.seq === observed.headSeq;
}

function durableHead(
  owned: OwnedConditionalDocuments,
  observed: FolderSyncDocumentObservation,
): StoredHeadVersion | undefined {
  const resident = owned.resident(observed.docId as DocId);
  const head = witnessHead(owned, observed.docId as DocId);
  if (resident === undefined) return { epoch: observed.epoch, seq: observed.headSeq };
  return head !== undefined && sameHead(head, observed) ? head : undefined;
}

export function catalogPlanRefusal(
  reason: Extract<ExecCatalogPlan, { readonly ok: false }>['reason'],
): FolderSyncCommitRefusal | undefined {
  if (reason === 'not-found') return undefined;
  return reason === 'invalid-name' ? 'invalid_name' : 'destination_conflict';
}

async function commitEffect(
  job: FolderSyncJob,
  effect: PreparedEffect,
  referenceDigests: ReadonlyMap<string, string>,
): Promise<
  | {
      readonly kind: 'committed';
      readonly unsettled: readonly UnsettledResident[];
      readonly notReplayed: readonly DocumentPath[];
    }
  | {
      readonly kind: 'mismatch';
      readonly planFailure?: FolderSyncCommitRefusal;
    }
> {
  const { host, ref } = job;
  const context = guardContext(job, referenceDigests);
  try {
    return await host.registry.runExecCommit(async (plan) => {
      if (!plan.ok) {
        const planFailure = catalogPlanRefusal(plan.reason);
        return {
          kind: 'mismatch' as const,
          ...(planFailure === undefined ? {} : { planFailure }),
        };
      }
      const outcome = await host.persistence.commitStagedWrites({
        writes: effect.writes(plan),
        authority: job.authority,
        attribution: job.attribution,
        command: `folder-sync ${ref.batchId} ${ref.operationId}`,
        residentDocument: async (name) => effect.resident(name),
        expectedHeads: effect.expectedHeads,
        catalog: {
          lineage: plan.docIds,
          sql: (transaction) => {
            host.store.fence.assertOperationExecutable(transaction, ref);
            const failure = checkFolderSyncGuards(context, transaction, job.operation);
            if (failure !== undefined) throw new GuardMismatch(failure);
            plan.sql(transaction as never);
          },
          complete: (transaction) => {
            host.store.fence.recordOperationReceipt(transaction, {
              ref,
              receipt: effect.receipt(transaction, plan),
              cleanup: effect.cleanup,
            });
          },
        },
      });
      plan.settle();
      if (outcome.kind === 'duplicate')
        throw new Error('A folder sync operation matched an unrelated command');
      return {
        kind: 'committed' as const,
        unsettled: outcome.unsettled,
        notReplayed: outcome.notReplayed ?? [],
      };
    }, effect.catalog);
  } catch (error) {
    if (error instanceof GuardMismatch || error instanceof StaleStagedWriteError)
      return { kind: 'mismatch' };
    if (error instanceof StorageLimitReachedError)
      return { kind: 'mismatch', planFailure: 'storage_limit_reached' };
    throw error;
  }
}

export async function decideRefusal(
  job: FolderSyncJob,
  referenceDigests: ReadonlyMap<string, string>,
  planFailure: FolderSyncCommitRefusal | undefined,
): Promise<Attempt> {
  const { host, ref } = job;
  const context = guardContext(job, referenceDigests);
  let refused: FolderSyncCommitRefusal | undefined;
  const attempt = await host.store.write(job.authority, (transaction): Attempt => {
    refused = undefined;
    host.store.fence.assertOperationExecutable(transaction, ref);
    const failure = checkFolderSyncGuards(context, transaction, job.operation) ?? planFailure;
    if (failure === undefined) return { kind: 'retry' };
    host.store.fence.recordOperationRefusal(transaction, { ref, reason: failure });
    refused = failure;
    return { kind: 'refused' };
  });
  if (attempt.kind === 'refused' && refused !== undefined)
    countFolderSyncRefusal(refused, job.operation.kind);
  return attempt;
}

function documentSizeVerdict(
  host: FolderSyncHost,
  name: DocumentPath,
  beforeBytes: number,
  source: string,
): DocumentSizeVerdict {
  const bytes = documentSourceBytes(source);
  const cap = host.maxDocBytes;
  if (cap !== undefined && bytes > cap) return { kind: 'over-cap', bytes, cap };
  const line = host.persistence.pageGrowthLimit;
  if (
    line !== undefined &&
    !isReservedForUserTree(name) &&
    growsPastPageLine(beforeBytes, bytes, line)
  )
    return { kind: 'over-line', bytes, line };
  return { kind: 'within' };
}

function unreplayedPreparation(
  refusal: Exclude<StoredStateReplay, { readonly ok: true }>,
): Preparation {
  if (refusal.reason === 'not-found') return { kind: 'decide' };
  if (refusal.reason === 'version-unreadable' && refusal.cause === 'quarantined')
    return { kind: 'too-large', verdict: { kind: 'quarantined' } };
  return { kind: 'unavailable', cause: 'storage' };
}

function sizeRefusal(
  job: FolderSyncJob,
  name: DocumentPath,
  beforeBytes: number,
  source: string,
): Preparation | undefined {
  const verdict = documentSizeVerdict(job.host, name, beforeBytes, source);
  if (verdict.kind === 'within') return undefined;
  log.info(
    {
      verdict,
      kind: earlierSpelledFolderSyncOperationKind(job.operation.kind),
      batchId: job.ref.batchId,
      operationId: job.ref.operationId,
    },
    'a folder sync document write is larger than an editor or agent write may be, so it is refused',
  );
  return { kind: 'too-large', verdict };
}

async function afterRelease(job: FolderSyncJob, effect: PreparedEffect): Promise<void> {
  try {
    if (!effect.cleanupWhileHeld) await effect.releaseResident?.(job.host);
    if (!effect.settleWhileHeld) await job.host.settle(effect.settlement);
    if (effect.cleanup === 'pending' && !effect.cleanupWhileHeld && effect.settled(job.host))
      await completeCleanup(job.host, job.ref);
  } catch (error) {
    log.warn(
      { err: error, kind: earlierSpelledFolderSyncOperationKind(job.executable.kind) },
      'a folder sync operation applied, but settling open copies afterwards failed; its cleanup stays pending',
    );
  }
}

async function runDocumentOperation(
  job: FolderSyncJob,
  plan: DocumentPlan,
): Promise<FolderSyncExecuteResult> {
  const { host } = job;
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    await plan.beforeAdmission?.();
    const held = await host.conditional<Attempt>(
      {
        docs: plan.docs,
        namespaces: plan.namespaces,
        ...(host.admissionDeadlineMs === undefined ? {} : { deadlineMs: host.admissionDeadlineMs }),
      },
      async (owned) => {
        for (const { id } of plan.docs) {
          const witness = owned.witness(id);
          if (!witness.ok) return { kind: 'unavailable', cause: unavailableCause(witness.reason) };
        }
        let referenceDigests: ReadonlyMap<string, string>;
        try {
          referenceDigests = (await plan.references?.(owned)) ?? new Map<string, string>();
        } catch (error) {
          if (error instanceof ReferencesUnavailable)
            return { kind: 'unavailable', cause: 'references' };
          throw error;
        }
        const preparation = await plan.prepare(owned);
        if (preparation.kind === 'unavailable') return preparation;
        const committed =
          preparation.kind === 'ready'
            ? await commitEffect(job, preparation.effect, referenceDigests)
            : preparation.kind === 'too-large'
              ? ({ kind: 'mismatch', planFailure: 'document_too_large' } as const)
              : ({ kind: 'mismatch' } as const);
        if (committed.kind === 'mismatch')
          return decideRefusal(job, referenceDigests, committed.planFailure);
        const effect = (preparation as Extract<Preparation, { kind: 'ready' }>).effect;
        if (effect.settleWhileHeld) {
          try {
            await effect.retireOwned?.(owned);
          } catch (error) {
            log.warn(
              { err: error },
              'a folder sync operation applied, but its owned resident retirement failed',
            );
          }
          try {
            await host.settle(effect.settlement);
          } catch (error) {
            log.warn(
              { err: error },
              'a folder sync operation applied, but its held lifecycle settlement failed',
            );
          }
        }
        if (
          effect.cleanup === 'pending' &&
          effect.cleanupWhileHeld &&
          committed.unsettled.length === 0 &&
          committed.notReplayed.length === 0
        ) {
          try {
            if (effect.settled(host)) await completeCleanup(host, job.ref);
          } catch (error) {
            log.warn(
              { err: error },
              'a folder sync operation applied, but settling its resident while held failed',
            );
          }
        }
        return { kind: 'applied', effect };
      },
    );
    if (!held.ok) return admissionUnavailable(held.reason);
    const attempted = held.value;
    if (attempted.kind === 'unavailable') return attempted;
    if (attempted.kind === 'retry') continue;
    if (attempted.kind === 'applied') await afterRelease(job, attempted.effect);
    const outcome = await readOutcome(host, job.ref);
    if (isTerminal(outcome)) return { kind: 'outcome', record: outcome };
    throw new Error('A folder sync operation finished without a terminal record');
  }
  return { kind: 'unavailable', cause: 'busy' };
}

function unavailableCause(reason: Parameters<typeof admissionUnavailable>[0]) {
  const answer = admissionUnavailable(reason);
  return answer.kind === 'unavailable' ? answer.cause : 'busy';
}

function residentSettled(docId: DocId) {
  return (host: FolderSyncHost) => {
    const resident = host.residentName(docId);
    return resident === undefined || resident === host.registry.pathForId(docId);
  };
}

function updatePlan(
  job: FolderSyncJob,
  operation: Extract<FolderSyncOperation, { kind: 'document_update' }>,
): DocumentPlan {
  const docId = operation.item.resource.itemId as DocId;
  const source = job.source ?? '';
  return {
    docs: [{ id: docId, name: job.host.registry.pathForId(docId) }],
    namespaces: [],
    async prepare(owned) {
      const observed = await observeDocument(job, docId);
      if (observed === undefined || observed.deleted) return { kind: 'decide' };
      const head = durableHead(owned, observed);
      if (head === undefined) return { kind: 'unavailable', cause: 'dirty' };
      const name = storedDocumentPath(observed.path);
      const resident = owned.resident(docId);
      const scratch = new Y.Doc();
      try {
        if (resident) Y.applyUpdate(scratch, Y.encodeStateAsUpdate(resident));
        else {
          const replay = await job.host.persistence.replayStoredState(name, scratch);
          if (!replay.ok) return unreplayedPreparation(replay);
          if (replay.version.epoch !== head.epoch || replay.version.seq !== head.seq)
            return { kind: 'decide' };
        }
        const tooLarge = sizeRefusal(
          job,
          name,
          documentSourceBytes(scratch.getText('source').toString()),
          source,
        );
        if (tooLarge !== undefined) return tooLarge;
        const textOnly = !isSupportedDocFile(name);
        const staged = stageSource(scratch, source, textOnly);
        const update =
          resident && !textOnly
            ? withDerivedFragment(
                resident,
                staged,
                job.host.persistence.unwrittenEmptyPageSeed?.(name),
              )
            : staged;
        return {
          kind: 'ready',
          effect: {
            catalog: emptyCatalog(job),
            writes: () => [{ documentName: name, update }],
            expectedHeads: [{ name, version: head }],
            resident: (target) => (target === name ? resident : undefined),
            cleanup: resident ? 'pending' : 'complete',
            receipt: (transaction) => {
              const after = observedOrThrow(job, transaction, docId);
              return {
                item: operation.item.resource,
                result: {
                  state: 'present',
                  path: foldCatalogName(after.path),
                  version: documentVersion(job.host.projectId, after),
                },
                produced: [itemPostState(job, after)],
                commitId: randomUUID(),
              };
            },
            settlement: { deleted: [], renamed: [], created: [], written: [name] },
            cleanupWhileHeld: true,
            settleWhileHeld: false,
            settled: () => true,
          },
        };
      } finally {
        scratch.destroy();
      }
    },
  };
}

function createPlan(
  job: FolderSyncJob,
  operation: Extract<FolderSyncOperation, { kind: 'document_create' }>,
): DocumentPlan {
  const sibling = guardedTextSibling(operation);
  if (sibling !== undefined)
    return createPageOverTextSiblingPlan(
      job,
      operation,
      sibling.path.path,
      sibling.item.itemId as DocId,
    );
  return ordinaryCreatePlan(job, operation);
}

function ordinaryCreatePlan(
  job: FolderSyncJob,
  operation: Extract<FolderSyncOperation, { kind: 'document_create' }>,
): DocumentPlan {
  const name = storedDocumentPath(operation.path);
  const folders = operation.effects.createsFolders;
  const source = job.source ?? '';
  return {
    docs: [],
    namespaces: [name, ...folders],
    async prepare() {
      const tooLarge = sizeRefusal(job, name, 0, source);
      if (tooLarge !== undefined) return tooLarge;
      const scratch = new Y.Doc();
      let update: Uint8Array;
      try {
        update = stageSource(scratch, source, !isSupportedDocFile(name));
      } finally {
        scratch.destroy();
      }
      return {
        kind: 'ready',
        effect: {
          catalog: {
            ...emptyCatalog(job),
            createdFolders: folders,
            createdDocs: [name],
          },
          writes: () => [{ documentName: name, update }],
          expectedHeads: [],
          resident: () => undefined,
          cleanup: 'complete',
          receipt: (transaction, plan) => {
            const created = plan.docIds.get(name);
            if (created === undefined) throw new Error('A folder sync create planned no document');
            const after = observedOrThrow(job, transaction, created.id);
            return {
              item: { kind: 'document', itemId: created.id },
              result: {
                state: 'present',
                path: foldCatalogName(after.path),
                version: documentVersion(job.host.projectId, after),
              },
              produced: [
                ...folders.map((folder) => pathPostState(job, transaction, folder)),
                pathPostState(job, transaction, operation.path),
              ],
              commitId: randomUUID(),
            };
          },
          settlement: { deleted: [], renamed: [], created: [name], changedFolders: folders },
          cleanupWhileHeld: false,
          settleWhileHeld: false,
          settled: () => true,
        },
      };
    },
  };
}

function createPageOverTextSiblingPlan(
  job: FolderSyncJob,
  operation: Extract<FolderSyncOperation, { kind: 'document_create' }>,
  siblingPath: string,
  siblingId: DocId,
): DocumentPlan {
  const name = storedDocumentPath(operation.path);
  const folders = operation.effects.createsFolders;
  const pageSource = job.source ?? '';
  const siblingName = job.host.registry.pathForId(siblingId);
  return {
    docs: [{ id: siblingId, name: siblingName }],
    namespaces: [name, ...folders],
    ...(siblingName === undefined
      ? {}
      : { beforeAdmission: () => job.host.settleReceivedEdits(siblingName) }),
    async prepare(owned) {
      const tooLarge = sizeRefusal(job, name, 0, pageSource);
      if (tooLarge !== undefined) return tooLarge;
      const observed = await observeDocument(job, siblingId);
      if (observed === undefined || observed.deleted || observed.path !== siblingPath)
        return { kind: 'decide' };
      const sibling = storedDocumentPath(observed.path);
      const head = durableHead(owned, observed);
      if (head === undefined) return { kind: 'unavailable', cause: 'dirty' };
      const resident = owned.resident(siblingId);
      let siblingSource: string;
      if (resident !== undefined) siblingSource = resident.getText('source').toString();
      else {
        const stored = await job.host.persistence.readStoredHead(sibling);
        if (!stored.ok || stored.version === undefined || !sameHead(stored.version, observed))
          return { kind: 'unavailable', cause: 'storage' };
        siblingSource = stored.content;
      }
      const file = await stagedStoredFile(
        job.host.registry,
        siblingPath,
        new TextEncoder().encode(siblingSource),
      );
      if (job.host.storeFile === undefined) return { kind: 'unavailable', cause: 'storage' };
      await job.host.storeFile(file);
      const scratch = new Y.Doc();
      let update: Uint8Array;
      try {
        update = stageSource(scratch, pageSource, false);
      } finally {
        scratch.destroy();
      }
      return {
        kind: 'ready',
        effect: {
          catalog: {
            ...emptyCatalog(job),
            deletedDocs: [sibling],
            createdFolders: folders,
            createdDocs: [name],
            importedAssets: [
              {
                path: siblingPath,
                sha256: file.sha256,
                ext: file.assetClass,
                byteLength: file.bytes.byteLength,
                contentType: file.contentType,
                replacesDocument: sibling,
              },
            ],
          },
          writes: () => [{ documentName: name, update }],
          expectedHeads: [{ name: sibling, version: head }],
          resident: () => undefined,
          cleanup: resident === undefined ? 'complete' : 'pending',
          receipt: (transaction, plan) => {
            const created = plan.docIds.get(name);
            if (created === undefined) throw new Error('A folder sync create planned no document');
            observedOrThrow(job, transaction, created.id);
            const retired = observedOrThrow(job, transaction, siblingId);
            const asset = importedAsset(job, transaction, siblingPath);
            return {
              item: { kind: 'asset', itemId: asset.assetId },
              result: {
                state: 'present',
                path: asset.path,
                version: assetVersion(job.host.projectId, asset),
              },
              produced: [
                ...folders.map((folder) => pathPostState(job, transaction, folder)),
                itemPostState(job, retired),
                pathPostState(job, transaction, siblingPath),
                pathPostState(job, transaction, operation.path),
              ],
              commitId: randomUUID(),
            };
          },
          settlement: {
            deleted: [{ id: siblingId, path: sibling }],
            ownedRetirements: [{ id: siblingId, path: sibling }],
            renamed: [],
            created: [name],
            changedFolders: folders,
            changedAssets: [siblingPath],
          },
          cleanupWhileHeld: true,
          settleWhileHeld: true,
          retireOwned: (owned) => owned.unload(siblingId),
          settled: residentSettled(siblingId),
        },
      };
    },
  };
}

function renameReferences(
  job: FolderSyncJob,
  operation: Extract<FolderSyncOperation, { kind: 'document_rename' }>,
  docId: DocId,
  to: DocumentPath,
) {
  return async (): Promise<Map<string, string>> => {
    const digests = new Map<string, string>();
    const preview = job.host.renameReferences;
    const from = job.host.registry.pathForId(docId);
    for (const { resource } of operation.guards) {
      if (resource.kind !== 'references' || preview === undefined || from === undefined) continue;
      if (resource.target.kind !== 'document' || resource.target.itemId !== docId) continue;
      try {
        const { candidates } = await preview({ from, to });
        const referrers = candidates.flatMap((name) => job.host.registry.idForPath(name) ?? []);
        digests.set(
          referenceDigestKey(resource.target),
          referenceSetDigest(docId, operation.toPath, referrers),
        );
      } catch (error) {
        if (isTooManyReferences(error)) {
          log.warn(
            { batchId: job.ref.batchId, operationId: job.ref.operationId },
            'a rename has more documents that may link to it than one enumeration reads, so its reviewed reference set cannot hold',
          );
          continue;
        }
        log.warn(
          { err: error, batchId: job.ref.batchId, operationId: job.ref.operationId },
          'a rename could not enumerate the documents that link to it; the operation stays pending',
        );
        throw new ReferencesUnavailable({ cause: error });
      }
    }
    return digests;
  };
}

function renamePlan(
  job: FolderSyncJob,
  operation: Extract<FolderSyncOperation, { kind: 'document_rename' }>,
): DocumentPlan {
  const docId = operation.item.resource.itemId as DocId;
  const to = storedDocumentPath(operation.toPath);
  const folders = operation.effects.createsFolders;
  return {
    docs: [{ id: docId, name: job.host.registry.pathForId(docId) }],
    namespaces: [to, ...folders],
    references: renameReferences(job, operation, docId, to),
    async prepare(owned) {
      const observed = await observeDocument(job, docId);
      if (observed === undefined || observed.deleted) return { kind: 'decide' };
      const head = durableHead(owned, observed);
      if (head === undefined) return { kind: 'unavailable', cause: 'dirty' };
      const from = storedDocumentPath(observed.path);
      const resident = owned.resident(docId);
      const textOnlyTransition = isSupportedDocFile(from) && !isSupportedDocFile(to);
      let update: Uint8Array | undefined;
      if (textOnlyTransition) {
        const scratch = new Y.Doc();
        try {
          if (resident) Y.applyUpdate(scratch, Y.encodeStateAsUpdate(resident));
          else {
            const replay = await job.host.persistence.replayStoredState(from, scratch);
            if (!replay.ok) return unreplayedPreparation(replay);
            if (replay.version.epoch !== head.epoch || replay.version.seq !== head.seq)
              return { kind: 'decide' };
          }
          update = stageTextOnlyContentInto(scratch, scratch.getText('source').toString());
        } finally {
          scratch.destroy();
        }
      }
      return {
        kind: 'ready',
        effect: {
          catalog: {
            ...emptyCatalog(job),
            createdFolders: folders,
            renamedDocs: [{ from, to }],
          },
          writes: () => (update === undefined ? [] : [{ documentName: to, update }]),
          expectedHeads: [{ name: from, version: head }],
          resident: (target) => (!textOnlyTransition && target === to ? resident : undefined),
          cleanup: resident ? 'pending' : 'complete',
          receipt: (transaction) => {
            const after = observedOrThrow(job, transaction, docId);
            return {
              item: operation.item.resource,
              result: {
                state: 'present',
                path: foldCatalogName(after.path),
                version: documentVersion(job.host.projectId, after),
              },
              produced: [
                ...folders.map((folder) => pathPostState(job, transaction, folder)),
                itemPostState(job, after),
                pathPostState(job, transaction, operation.fromPath),
                pathPostState(job, transaction, operation.toPath),
              ],
              commitId: randomUUID(),
            };
          },
          settlement: {
            deleted: [],
            renamed: [{ from, to, id: docId, epoch: observed.epoch }],
            created: [],
            changedFolders: folders,
          },
          cleanupWhileHeld: textOnlyTransition && resident !== undefined,
          settleWhileHeld: textOnlyTransition && resident !== undefined,
          ...(textOnlyTransition && resident !== undefined
            ? { retireOwned: (owned: OwnedConditionalDocuments) => owned.unload(docId) }
            : {}),
          releaseResident: async (host) => {
            if (host.residentName(docId) === from) await host.unloadResident(from);
          },
          settled: residentSettled(docId),
        },
      };
    },
  };
}

function deletePlan(
  job: FolderSyncJob,
  operation: Extract<FolderSyncOperation, { kind: 'document_delete' }>,
): DocumentPlan {
  const docId = operation.item.resource.itemId as DocId;
  return {
    docs: [{ id: docId, name: job.host.registry.pathForId(docId) }],
    namespaces: [],
    async prepare(owned) {
      const observed = await observeDocument(job, docId);
      if (observed === undefined || observed.deleted) return { kind: 'decide' };
      const head = durableHead(owned, observed);
      if (head === undefined) return { kind: 'unavailable', cause: 'dirty' };
      const path = storedDocumentPath(observed.path);
      const resident = owned.resident(docId) !== undefined;
      return {
        kind: 'ready',
        effect: {
          catalog: { ...emptyCatalog(job), deletedDocs: [path] },
          writes: () => [],
          expectedHeads: [{ name: path, version: head }],
          resident: () => undefined,
          cleanup: resident ? 'pending' : 'complete',
          receipt: (transaction) => {
            const after = observedOrThrow(job, transaction, docId);
            const version = documentVersion(job.host.projectId, after);
            return {
              item: operation.item.resource,
              result: { state: 'tombstone', path: operation.path, version },
              produced: [
                itemPostState(job, after),
                pathPostState(job, transaction, operation.path),
              ],
              commitId: randomUUID(),
            };
          },
          settlement: {
            deleted: [{ id: docId, path, epoch: observed.epoch }],
            renamed: [],
            created: [],
          },
          cleanupWhileHeld: false,
          settleWhileHeld: false,
          settled: residentSettled(docId),
        },
      };
    },
  };
}

async function retryDocumentCleanup(
  host: FolderSyncHost,
  ref: FolderSyncJob['ref'],
  record: Extract<FolderSyncTerminalRecord, { readonly state: 'applied' }>,
): Promise<void> {
  const retired =
    record.kind === 'document_create'
      ? record.receipt.produced.find(
          ({ resource }) =>
            resource.kind === 'document' && resource.itemId !== record.receipt.item.itemId,
        )?.resource
      : undefined;
  const docId =
    retired?.kind === 'document'
      ? (retired.itemId as DocId)
      : (record.receipt.item.itemId as DocId);
  try {
    if (record.kind === 'document_create' && retired?.kind === 'document') {
      const siblingPath = record.receipt.result.path;
      const pagePath = record.receipt.produced.find(
        ({ resource }) =>
          resource.kind === 'path' && textSiblingOfPage(resource.path) === siblingPath,
      )?.resource;
      if (pagePath?.kind !== 'path') return;
      const held = await host.conditional(
        {
          docs: [{ id: docId, name: storedDocumentPath(siblingPath) }],
          namespaces: [pagePath.path],
          ...(host.admissionDeadlineMs === undefined
            ? {}
            : { deadlineMs: host.admissionDeadlineMs }),
        },
        async (owned) => {
          await owned.unload(docId);
          return host.residentName(docId) === undefined;
        },
      );
      if (held.ok && held.value) await completeCleanup(host, ref);
      return;
    }
    if (record.kind === 'document_update') {
      const held = await host.conditional(
        {
          docs: [{ id: docId, name: host.registry.pathForId(docId) }],
          ...(host.admissionDeadlineMs === undefined
            ? {}
            : { deadlineMs: host.admissionDeadlineMs }),
        },
        async (owned) => owned.witness(docId).ok,
      );
      if (held.ok && held.value) await completeCleanup(host, ref);
      return;
    }
    const current = host.registry.pathForId(docId);
    const resident = host.residentName(docId);
    if (resident !== undefined && resident !== current) await host.unloadResident(resident);
    const remaining = host.residentName(docId);
    if (remaining === undefined || remaining === current) await completeCleanup(host, ref);
  } catch (error) {
    log.warn(
      { err: error, kind: earlierSpelledFolderSyncOperationKind(record.kind) },
      'retrying folder sync cleanup failed',
    );
  }
}

function executor<Kind extends FolderSyncOperation['kind']>(
  kind: Kind,
  plan: (
    job: FolderSyncJob,
    operation: Extract<FolderSyncOperation, { kind: Kind }>,
  ) => DocumentPlan,
): FolderSyncExecutor {
  return {
    accepts: documentContentMatches,
    run: (job) => {
      const { operation } = job;
      if (operation.kind !== kind) throw new Error(`A ${kind} executor received ${operation.kind}`);
      return runDocumentOperation(
        job,
        plan(job, operation as Extract<FolderSyncOperation, { kind: Kind }>),
      );
    },
    retryCleanup: retryDocumentCleanup,
  };
}

export const DOCUMENT_FOLDER_SYNC_EXECUTORS: FolderSyncExecutors = {
  document_create: executor('document_create', createPlan),
  document_update: executor('document_update', updatePlan),
  document_rename: executor('document_rename', renamePlan),
  document_delete: executor('document_delete', deletePlan),
};
