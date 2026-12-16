import { createHash } from 'node:crypto';
import {
  ASSET_CLASS_PROBE_BYTES,
  cloudAssetClassFor,
  cloudUploadContentType,
} from '@inkeep/openknowledge-core/asset-type';
import type { FetchLike } from '@inkeep/openknowledge-core/cloud-auth';
import {
  type CloudFolderReviewFailureCode,
  normalizeCloudFolderReviewDependencyGapReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { FolderSyncOperation, FolderSyncReceipt } from '@inkeep/openknowledge-core/public-api';
import {
  type ApprovedBatch,
  type ApprovedBatchCapabilities,
  type ApprovedBatchOutcome,
  type ApprovedBatchRunner,
  OPERATION_VARIANTS,
  requiredVariants,
} from '../approved-batch.ts';
import { type DaemonUploadChannel, etagOf, executableBitOf } from '../asset-model.ts';
import type { SafetyGrant, SafetyPermit } from '../binding-safety/safety-model.ts';
import { openContainedFile } from '../doc-target.ts';
import type { DaemonLogger } from '../logger.ts';
import type { ReviewStaleness } from '../review-commands.ts';
import type { ReviewOperation, ReviewSnapshot } from '../review-snapshot.ts';
import { AdmissionCheck } from './admission-check.ts';
import type { FolderSyncApi, FolderSyncRenameDependency, FolderSyncSnapshotEntry } from './api.ts';
import {
  assertManifestFits,
  type ContentResult,
  FolderSyncManifestTooLargeError,
  type PlannedOperation,
  type StopCause,
} from './executor.ts';
import type { ConflictContentSource, HeldConflicts, LocalStopReason } from './held-conflicts.ts';
import type { FolderSyncBindingIdentity } from './identity.ts';
import {
  countOutcomes,
  type JournalBatch,
  type JournalOperation,
  type LocalPhase,
} from './journal.ts';
import { type ApprovedLocalState, type AssetOperation, isAssetOperation } from './local-phases.ts';
import {
  type AssetContent,
  type DocumentContent,
  type ItemRef,
  ManifestBuilder,
  ManifestProblemError,
  pathSubjects,
  SnapshotIndex,
} from './manifest.ts';
import { frozenVersion, parseServerItemKey, serverItemKey } from './review-cloud.ts';
import {
  cloudReviewFailureCode,
  REVIEW_FAILURE_MESSAGE,
  reviewCheckFailureCode,
  reviewFailureCode,
} from './review-failure.ts';
import { effectFor, type FolderSyncSession, targetPath } from './session.ts';
import { stagingStop, uploadAssetBytes } from './upload.ts';

type CompleteDependency = Extract<FolderSyncRenameDependency, { kind: 'complete' }>;
type PresentEntry = Extract<FolderSyncSnapshotEntry, { kind: 'document' | 'asset' }>;

export type StaleReason = ReviewStaleness;

interface ApprovalAttempt {
  registrationStarted: boolean;
  localStarted: boolean;
  batchKey: string | null;
}

const OUTCOMES_UNCONFIRMED =
  'Folder sync could not confirm how many reviewed changes were applied. It is checking the recorded outcomes and retries on its own. Refresh the review to continue.';

interface ApprovedPlan {
  readonly operations: readonly PlannedOperation[];
  readonly derivedSources: ReadonlyMap<string, string>;
  readonly manualSources: ReadonlyMap<string, string>;
  readonly conflictOwned: ReadonlySet<string>;
  readonly paths: readonly string[];
}

export interface ApprovedRunnerConfig {
  readonly session: FolderSyncSession;
  readonly boundFolder: string;
  readonly assertAdmitted: (relPath: string) => void;
  readonly serverUrl: string;
  readonly fetch: FetchLike;
  readonly local: ApprovedLocalState;
  readonly logger: DaemonLogger;
  readonly channel: DaemonUploadChannel;
  readonly conflicts?: () => HeldConflicts | null;
}

class StalePlan extends Error {
  readonly reasons: readonly StaleReason[];

  constructor(reasons: readonly StaleReason[]) {
    super('the reviewed changes are out of date');
    this.name = 'StalePlan';
    this.reasons = reasons;
  }
}

class PreSendFailure extends Error {
  readonly code: CloudFolderReviewFailureCode;

  constructor(code: CloudFolderReviewFailureCode, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.code = code;
  }
}

function preSendFailure(
  error: unknown,
  checking = false,
): Extract<ApprovedBatchOutcome, { kind: 'failed' }> {
  const failureCode =
    error instanceof PreSendFailure
      ? error.code
      : checking
        ? reviewCheckFailureCode(error)
        : reviewFailureCode(error);
  return { kind: 'failed', failureCode, message: REVIEW_FAILURE_MESSAGE[failureCode] };
}

const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();

type LocalBytes =
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array; readonly mode: number }
  | { readonly kind: 'absent' }
  | { readonly kind: 'refused' };

async function readLocalBytes(
  boundFolder: string,
  path: string,
  assertAdmitted: () => void,
): Promise<LocalBytes> {
  const admission = new AdmissionCheck(assertAdmitted);
  try {
    return await readLocalBytesChecked(boundFolder, path, admission.assert);
  } catch (error) {
    admission.throwIfFailed();
    if (error instanceof PreSendFailure) throw error;
    throw new PreSendFailure('local-unreadable', error);
  }
}

async function readLocalBytesChecked(
  boundFolder: string,
  path: string,
  assertAdmitted: () => void,
): Promise<LocalBytes> {
  const opened = await openContainedFile(boundFolder, path, undefined, assertAdmitted);
  if (opened.kind === 'undetermined') throw opened.cause;
  if (opened.kind !== 'opened') return opened;
  try {
    assertAdmitted();
    const { mode } = await opened.handle.stat();
    return { kind: 'bytes', bytes: await opened.handle.readFile(), mode };
  } finally {
    await opened.handle.close();
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function hexOf(digest: string): string {
  return digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
}

const LOCAL_STOP_CAUSE = {
  'local-changed': 'the file changed after the review was shown',
  'local-unreadable': 'the file could not be read on this computer',
  'local-busy': 'the file could not be read yet',
  'cloud-changed': 'the cloud copy changed after the review was shown',
  'cloud-unobserved': 'the cloud copy could not be checked',
  'cloud-unavailable': 'the cloud copy could not be read',
  'cloud-still-present': 'the cloud copy is still present',
  held: 'folder sync paused for another reason',
  failed: 'the local change could not be completed',
  'choice-missing': 'the staged choice is no longer available',
  'unsupported-effect': 'this local change is not supported',
  'remote-not-applied': 'the cloud change has not been confirmed',
  'baseline-unknown': 'the applied version could not be confirmed',
  'not-landed': 'the local change has not landed',
  'effects-unfinished': 'an earlier local change has not finished',
} satisfies Readonly<Record<LocalStopReason, string>>;

function describeLocalStop(reason: LocalStopReason, path: string | null): string {
  const where = path === null ? '' : ` at ${path}`;
  const action =
    reason === 'local-unreadable'
      ? 'Restore file access or remove or exclude the file, then review again.'
      : reason === 'local-busy'
        ? 'Try again with a fresh review once the file can be read.'
        : 'Refresh the review to continue.';
  return `A reviewed local change${where} was not applied because ${LOCAL_STOP_CAUSE[reason]}. Changes already applied stay. ${action}`;
}

function describeStop(cause: StopCause, operations: readonly JournalOperation[]): string {
  const stopped = operations.find(
    (operation) => operation.operationId === cause.operationId,
  )?.operation;
  const failedPath =
    stopped === undefined ? null : 'path' in stopped ? stopped.path : stopped.fromPath;
  const counts = countOutcomes(operations);
  const parts = [`${counts.applied} of ${operations.length} reviewed changes were applied`];
  if (counts.refused > 0) parts.push(`${counts.refused} were not applied`);
  if (counts.checking > 0) parts.push(`${counts.checking} are still being checked`);
  if (counts.notAttempted > 0) parts.push(`${counts.notAttempted} were not attempted`);
  const why =
    cause.kind === 'refused'
      ? ` because the cloud refused one (${cause.reason})`
      : cause.kind === 'unknown'
        ? ' because the cloud did not answer'
        : cause.kind === 'local-changed'
          ? ` because ${cause.path} changed locally`
          : cause.kind === 'held'
            ? ' because folder sync paused'
            : cause.kind === 'not-supported'
              ? ' because the cloud cannot apply this kind of change yet'
              : cause.kind === 'client-outdated'
                ? ' because the cloud needs a newer version of OpenKnowledge'
                : cause.kind === 'failed'
                  ? ` because the change${failedPath === null ? '' : ` at ${failedPath}`} could not be completed (${cause.message})`
                  : '';
  return `${parts.join(', ')}${why}. Refresh the review to continue.`;
}

export class FolderSyncBatchRunner implements ApprovedBatchRunner {
  readonly #session: FolderSyncSession;
  readonly #boundFolder: string;
  readonly #assertAdmitted: (relPath: string) => void;
  readonly #serverUrl: string;
  readonly #fetch: FetchLike;
  readonly #local: ApprovedLocalState;
  readonly #log: DaemonLogger;
  readonly #channel: DaemonUploadChannel;
  readonly #conflicts: () => HeldConflicts | null;

  constructor(config: ApprovedRunnerConfig) {
    this.#session = config.session;
    this.#boundFolder = config.boundFolder;
    this.#assertAdmitted = (path) => {
      try {
        config.assertAdmitted(path);
      } catch (error) {
        throw new PreSendFailure('admission-changed', error);
      }
    };
    this.#serverUrl = config.serverUrl;
    this.#fetch = config.fetch;
    this.#local = config.local;
    this.#log = config.logger;
    this.#channel = config.channel;
    this.#conflicts = config.conflicts ?? (() => null);
    this.#session.approvedLocalPhases = (operation, receipt, batchKey) =>
      this.#settle(operation, receipt, null, batchKey, 'approved');
    this.#session.automaticLocalPhases = (op, receipt, batchKey) => {
      const { operation } = op;
      return isAssetOperation(operation) ||
        (operation.kind === 'document_create' && receipt.item.kind === 'asset')
        ? this.#settle(op, receipt, null, batchKey, 'automatic')
        : this.#settleAutomatic(op, operation, receipt, batchKey);
    };
  }

  capabilities(): ApprovedBatchCapabilities {
    return { executableVariants: this.#session.negotiatedVariants() };
  }

  async run(batch: ApprovedBatch): Promise<ApprovedBatchOutcome> {
    const { snapshot } = batch;
    const offered = new Set(this.#session.negotiatedVariants());
    const missing = requiredVariants(snapshot).filter((variant) => !offered.has(variant));
    if (missing.length > 0)
      return {
        kind: 'upgrade-required',
        missingVariants: missing,
        message: 'The cloud cannot apply these reviewed changes yet; folder sync stays paused.',
      };
    const conflicts = this.#conflicts();
    if (snapshot.stagedChoices.length > 0 && conflicts === null)
      return {
        kind: 'failed',
        failureCode: 'unsupported-local-choice',
        message:
          'This review includes local conflict choices, which this folder cannot apply. Nothing was changed.',
      };
    if (
      snapshot.operations.length === 0 &&
      snapshot.localEffects.length === 0 &&
      snapshot.stagedChoices.length === 0
    )
      return { kind: 'applied' };
    const attempt: ApprovalAttempt = {
      registrationStarted: false,
      localStarted: false,
      batchKey: null,
    };
    try {
      return await this.#session.exclusive((identity) =>
        this.#apply(batch, identity, conflicts, attempt),
      );
    } catch (error) {
      this.#log.warn(
        { err: error instanceof Error ? error : new Error(String(error)) },
        'the approved folder sync batch could not run',
      );
      if (attempt.localStarted) this.#session.raiseInterrupted({ cause: 'local-effects' });
      if (!attempt.registrationStarted)
        return attempt.localStarted
          ? { kind: 'interrupted', message: OUTCOMES_UNCONFIRMED }
          : preSendFailure(error);
      let recorded: JournalBatch | undefined;
      try {
        this.#session.holdOutcomeChecking();
        recorded = this.#session.journal
          .batches()
          .find((entry) => entry.batchKey === attempt.batchKey);
      } catch (journalError) {
        this.#log.error(
          { err: journalError instanceof Error ? journalError : new Error(String(journalError)) },
          'the approved batch outcomes could not be read from the local journal',
        );
        return { kind: 'interrupted', message: OUTCOMES_UNCONFIRMED };
      }
      if (recorded === undefined || recorded.operations.every((op) => op.remote === 'unsent'))
        return preSendFailure(error);
      const counts = countOutcomes(recorded.operations);
      return {
        kind: 'interrupted',
        message: `${counts.applied} of ${recorded.operations.length} reviewed changes were applied, ${counts.refused} were refused, ${counts.checking} are still being checked, and ${counts.notAttempted} were not attempted. Folder sync is checking the batch completion and retries on its own. Refresh the review to continue.`,
      };
    }
  }

  async #apply(
    batch: ApprovedBatch,
    identity: FolderSyncBindingIdentity,
    conflicts: HeldConflicts | null,
    attempt: ApprovalAttempt,
  ): Promise<ApprovedBatchOutcome> {
    const { snapshot } = batch;
    let planned: ApprovedPlan;
    try {
      planned = await this.#plan(snapshot, identity, conflicts);
    } catch (error) {
      if (error instanceof StalePlan)
        return {
          kind: 'stale',
          staleReasons: error.reasons,
        };
      this.#log.warn(
        { err: error instanceof Error ? error : new Error(String(error)) },
        'the reviewed changes could not be checked before registration',
      );
      return preSendFailure(error, true);
    }
    try {
      assertManifestFits(planned.operations.map(({ operation }) => operation));
    } catch (error) {
      if (!(error instanceof FolderSyncManifestTooLargeError)) throw error;
      this.#log.warn(
        { operations: error.operationCount, bytes: error.manifestBytes },
        'an approved folder sync review is larger than one cloud batch; nothing was sent',
      );
      return {
        kind: 'too-large',
        message: `This review has more changes than the cloud can apply as one batch (${error.operationCount} changes). Nothing was changed; reduce the changes in the folder and refresh the review.`,
      };
    }
    const gate = this.#session.gate;
    const issued = gate.issueGrant({
      bindingId: batch.bindingId,
      generation: batch.safetyGeneration,
      batchKey: snapshot.reviewId,
      paths: planned.paths,
    });
    if (issued.kind === 'refused')
      return {
        kind: 'failed',
        failureCode: issued.reason === 'held' ? 'held' : 'start-failed',
        message:
          issued.reason === 'held'
            ? `Folder sync is paused for another reason (${issued.holds.join(', ')}). Nothing was changed.`
            : 'The folder changed after the review was shown. Refresh the review to continue.',
      };
    const { grant } = issued;
    try {
      if (conflicts !== null) {
        const stale = await conflicts.prepare(snapshot, grant, identity);
        if (stale !== null) return { kind: 'stale', staleReasons: [stale] };
      }
      if (planned.operations.length > 0) {
        const remote = await this.#applyRemote(batch, identity, planned, grant, attempt);
        if (remote !== null) {
          conflicts?.abandon(snapshot.reviewId, 'remote-stopped');
          return remote;
        }
      }
      if (conflicts === null) return { kind: 'applied' };
      attempt.localStarted = true;
      const local = await conflicts.applyLocal(snapshot.reviewId, grant, identity);
      if (local.kind === 'completed') return { kind: 'applied' };
      this.#session.raiseInterrupted({ cause: 'local-effects' });
      return {
        kind: 'interrupted',
        message: describeLocalStop(local.reason, local.path),
      };
    } finally {
      gate.releaseGrant(grant);
    }
  }

  async #applyRemote(
    batch: ApprovedBatch,
    identity: FolderSyncBindingIdentity,
    planned: ApprovedPlan,
    grant: SafetyGrant,
    attempt: ApprovalAttempt,
  ): Promise<ApprovedBatchOutcome | null> {
    const { snapshot } = batch;
    const gate = this.#session.gate;
    attempt.registrationStarted = true;
    const registered = await this.#session.executor.register(
      {
        origin: 'approved',
        reviewId: snapshot.reviewId,
        reviewRevision: snapshot.sequence,
        safetyGeneration: batch.safetyGeneration,
        policyVersion: Math.max(1, snapshot.detectorVersion),
        operations: planned.operations,
      },
      identity,
    );
    attempt.batchKey = registered.batch.batchKey;
    if (registered.kind === 'refused') {
      this.#session.cloudRefused(registered.failure);
      const { failure } = registered;
      if (failure.kind === 'not-supported')
        return {
          kind: 'upgrade-required',
          missingVariants: OPERATION_VARIANTS.filter((variant) =>
            failure.operations.includes(variant),
          ),
          message: 'The cloud cannot apply these reviewed changes yet; folder sync stays paused.',
        };
    }
    if (registered.kind !== 'registered') {
      const failureCode =
        registered.kind === 'blocked'
          ? 'registration-incompatible'
          : registered.kind === 'unknown'
            ? 'registration-pending'
            : cloudReviewFailureCode(registered.failure);
      const registrationCode =
        failureCode === 'cloud-refused' ? 'registration-refused' : failureCode;
      return {
        kind: 'failed',
        failureCode: registrationCode,
        message: REVIEW_FAILURE_MESSAGE[registrationCode],
      };
    }
    const { batchKey } = registered.batch;
    const result = await this.#session.executor.run(batchKey, {
      admit: this.#session.admitting((op) =>
        gate.require(
          planned.derivedSources.has(op.operationId) ? 'derived-write' : effectFor(op.kind),
          { relPath: targetPath(op.operation) },
          { grant },
        ),
      ),
      content: (op, journaled, permit) => this.#content(op, journaled, planned, permit),
      applied: (op, receipt) =>
        planned.conflictOwned.has(op.operationId)
          ? Promise.resolve<LocalPhase>('not-required')
          : this.#settle(
              op,
              receipt,
              planned.derivedSources.get(op.operationId) ?? null,
              batchKey,
              'approved',
            ),
    });
    if (result.kind === 'completed') {
      if (!(await this.#session.executor.acknowledge(batchKey)))
        this.#session.holdOutcomeChecking();
      return null;
    }
    this.#session.operationStopped(result.cause);
    this.#session.raiseInterrupted({ cause: result.cause.kind });
    if (result.sealed) {
      if (!(await this.#session.executor.acknowledge(batchKey)))
        this.#session.holdOutcomeChecking();
    } else this.#session.holdOutcomeChecking();
    const after = this.#session.journal.readBatch(batchKey) ?? result.batch;
    return { kind: 'interrupted', message: describeStop(result.cause, after.operations) };
  }

  async #snapshot(...args: Parameters<FolderSyncApi['snapshot']>) {
    try {
      return await this.#session.api.snapshot(...args);
    } catch (error) {
      throw new PreSendFailure(reviewCheckFailureCode(error), error);
    }
  }

  async #plan(
    snapshot: ReviewSnapshot,
    identity: FolderSyncBindingIdentity,
    conflicts: HeldConflicts | null,
  ): Promise<ApprovedPlan> {
    const operations = snapshot.operations;
    const byId = new Map(operations.map((op) => [op.operationId, op]));
    const sources = conflicts?.sources(snapshot) ?? new Map<string, ConflictContentSource>();
    const renamedFirst = (op: ReviewOperation): ReviewOperation | undefined =>
      op.dependsOn
        .map((id) => byId.get(id))
        .find((dep) => dep?.kind === 'rename' && dep.entity === op.entity);
    const subjects = new Set<string>();
    const ancestors = new Set<string>();
    for (const op of operations) {
      if (op.derived) continue;
      if (op.kind === 'create' && op.destinationPath !== null) ancestors.add(op.destinationPath);
      if (op.kind === 'rename') {
        if (op.sourcePath !== null) subjects.add(op.sourcePath);
        if (op.destinationPath !== null) ancestors.add(op.destinationPath);
      }
      if (op.kind === 'delete' && op.sourcePath !== null)
        subjects.add(op.cloudPath ?? op.sourcePath);
      if (op.kind === 'update' && op.destinationPath !== null && renamedFirst(op) === undefined)
        subjects.add(op.destinationPath);
    }
    const requested = [...pathSubjects(subjects, false), ...pathSubjects(ancestors)];
    const view = new SnapshotIndex(
      requested.length === 0 ? [] : (await this.#snapshot(identity, requested)).entries,
    );
    const stale: StaleReason[] = [];
    const present = (op: ReviewOperation, path: string | null): PresentEntry | null => {
      if (path === null) return null;
      const item = parseServerItemKey(op.itemId ?? '');
      const version = frozenVersion(op);
      if (item === null || version === null) {
        stale.push({ code: 'cloud-unobserved', subject: path });
        return null;
      }
      const entry = view.at(path);
      if (entry === undefined || entry.kind === 'unavailable') {
        stale.push({ code: 'cloud-unobserved', subject: path });
        return null;
      }
      if (entry.kind !== op.lane || entry.item.itemId !== item.itemId) {
        stale.push({ code: 'cloud-item-missing', subject: path });
        return null;
      }
      if (entry.version !== version) {
        stale.push({ code: 'cloud-version-changed', subject: path });
        return null;
      }
      return entry;
    };
    for (const op of operations) {
      if (op.derived) continue;
      for (const guard of op.expectedCloud) {
        if (guard.kind !== 'absent' || guard.version === undefined) continue;
        const entry = view.at(guard.path);
        if (entry?.kind === 'absent' && entry.pathVersion !== guard.version)
          stale.push({ code: 'cloud-path-occupied', subject: guard.path });
      }
    }
    const renameItems = new Map<string, ItemRef>();
    const renames: { item: ItemRef; toPath: string }[] = [];
    for (const op of operations) {
      if (op.kind !== 'rename' || op.sourcePath === null || op.destinationPath === null) continue;
      const entry = present(op, op.sourcePath);
      if (entry === null) continue;
      renameItems.set(op.operationId, entry.item);
      renames.push({ item: entry.item, toPath: op.destinationPath });
    }
    if (stale.length > 0) throw new StalePlan(stale);
    const dependencies =
      renames.length === 0 ? [] : (await this.#snapshot(identity, [], renames)).dependencies;

    const builder = new ManifestBuilder(view);
    const ids = new Map<string, string>();
    const derivedSources = new Map<string, string>();
    const manualSources = new Map<string, string>();
    const conflictOwned = new Set<string>();
    const consumed = new Set<string>();
    const paths = new Set<string>();
    const planned: PlannedOperation[] = [];
    const sourcePaths = new Map<string, string | null>();
    const build = async (op: ReviewOperation): Promise<void> => {
      const deps = op.dependsOn.flatMap((id) => {
        const mapped = ids.get(id);
        return mapped === undefined ? [] : [mapped];
      });
      const document = op.lane === 'document';
      const source = sources.get(op.operationId);
      const remember = (id: string, sourcePath: string | null): void => {
        ids.set(op.operationId, id);
        sourcePaths.set(id, sourcePath);
        if (source?.kind === 'manual') manualSources.set(id, source.text);
        if (conflicts?.ownsBaseline(op, snapshot)) conflictOwned.add(id);
      };
      switch (op.kind) {
        case 'create': {
          const path = op.destinationPath ?? '';
          const content = await this.#localContent(op, source, stale);
          if (content === null) return;
          remember(
            builder.create(document ? 'document_create' : 'asset_create', path, content, deps),
            source?.kind === 'manual'
              ? null
              : source?.kind === 'file'
                ? source.path
                : (op.local?.path ?? path),
          );
          paths.add(path);
          if (op.local !== null) paths.add(op.local.path);
          return;
        }
        case 'update': {
          const path = op.destinationPath ?? '';
          const content = await this.#localContent(op, source, stale);
          if (content === null) return;
          const renamed = renamedFirst(op);
          const item =
            renamed === undefined ? present(op, path)?.item : renameItems.get(renamed.operationId);
          if (item === undefined) return;
          const version = renamed === undefined ? frozenVersion(op) : null;
          remember(
            builder.update(
              document ? 'document_update' : 'asset_update',
              path,
              item,
              version,
              content,
              deps,
            ),
            source?.kind === 'manual' ? null : (op.local?.path ?? path),
          );
          paths.add(path);
          return;
        }
        case 'delete': {
          const path = op.cloudPath ?? op.sourcePath ?? '';
          const entry = present(op, path);
          if (entry === null) return;
          remember(
            builder.delete(
              document ? 'document_delete' : 'asset_delete',
              path,
              entry.item,
              entry.version,
              deps,
            ),
            op.cloudPath === undefined ? null : op.sourcePath,
          );
          paths.add(path);
          if (op.sourcePath !== null) paths.add(op.sourcePath);
          return;
        }
        case 'rename': {
          const fromPath = op.sourcePath ?? '';
          const toPath = op.destinationPath ?? '';
          const item = renameItems.get(op.operationId);
          const entry = view.at(fromPath) as PresentEntry | undefined;
          if (item === undefined || entry === undefined) return;
          const dependency = dependencies.find(
            (dep) => dep.rename.item.itemId === item.itemId && dep.rename.toPath === toPath,
          );
          if (dependency === undefined || dependency.kind !== 'complete') {
            stale.push({
              code: 'dependencies-incomplete',
              subject: fromPath,
              dependency: {
                path: fromPath,
                reason:
                  dependency?.kind === 'incomplete'
                    ? normalizeCloudFolderReviewDependencyGapReason(dependency.reason)
                    : 'unanswered',
              },
            });
            return;
          }
          const renameId = builder.rename(
            document ? 'document_rename' : 'asset_rename',
            fromPath,
            toPath,
            item,
            entry.version,
            dependency.references,
            deps,
          );
          ids.set(op.operationId, renameId);
          paths.add(fromPath);
          paths.add(toPath);
          this.#addRepairs(op, dependency, item, toPath, renameId, operations, builder, {
            ids,
            derivedSources,
            consumed,
            paths,
            stale,
          });
          return;
        }
      }
    };
    try {
      for (const op of operations) {
        if (op.derived) continue;
        await build(op);
      }
    } catch (error) {
      if (error instanceof ManifestProblemError)
        stale.push({
          code: error.problem.code === 'occupied' ? 'cloud-path-occupied' : 'cloud-unobserved',
          subject: error.problem.path,
        });
      else throw error;
    }
    for (const op of operations)
      if (op.derived && !consumed.has(op.operationId))
        stale.push({ code: 'candidate-removed', subject: op.destinationPath });
    if (stale.length > 0) throw new StalePlan(stale);
    for (const operation of builder.operations())
      planned.push({ operation, sourcePath: sourcePaths.get(operation.operationId) ?? null });
    for (const effect of snapshot.localEffects) {
      paths.add(effect.path);
      if (effect.fromPath !== null) paths.add(effect.fromPath);
    }
    return {
      operations: planned,
      derivedSources,
      manualSources,
      conflictOwned,
      paths: [...paths],
    };
  }

  #addRepairs(
    rename: ReviewOperation,
    dependency: CompleteDependency,
    item: ItemRef,
    toPath: string,
    renameId: string,
    operations: readonly ReviewOperation[],
    builder: ManifestBuilder,
    state: {
      readonly ids: Map<string, string>;
      readonly derivedSources: Map<string, string>;
      readonly consumed: Set<string>;
      readonly paths: Set<string>;
      readonly stale: StaleReason[];
    },
  ): void {
    const reviewed = operations.filter(
      (op) => op.derived && op.dependsOn.includes(rename.operationId),
    );
    for (const referrer of dependency.referrers) {
      const self = referrer.item.itemId === item.itemId && item.kind === 'document';
      const path = self ? toPath : referrer.path;
      const key = serverItemKey({ kind: 'document', itemId: referrer.item.itemId });
      const digest = hexOf(referrer.rewritten.digest);
      const match = reviewed.find(
        (op) =>
          !state.consumed.has(op.operationId) &&
          op.itemId === key &&
          op.destinationPath === path &&
          op.intendedDigest !== null &&
          hexOf(op.intendedDigest) === digest &&
          (self || frozenVersion(op) === referrer.version),
      );
      if (match === undefined) {
        state.stale.push({ code: 'new-candidate', subject: referrer.path });
        continue;
      }
      state.consumed.add(match.operationId);
      const id = builder.update(
        'document_update',
        path,
        { kind: 'document', itemId: referrer.item.itemId },
        self ? null : referrer.version,
        { digest: referrer.rewritten.digest, length: referrer.rewritten.length },
        [renameId],
      );
      state.ids.set(match.operationId, id);
      state.derivedSources.set(id, referrer.rewritten.source);
      state.paths.add(path);
    }
  }

  async #localContent(
    op: ReviewOperation,
    source: ConflictContentSource | undefined,
    stale: StaleReason[],
  ): Promise<DocumentContent | AssetContent | null> {
    const path = source?.kind === 'file' ? source.path : (op.local?.path ?? op.destinationPath);
    if (path === null || op.intendedDigest === null) {
      stale.push({ code: 'local-unobserved', subject: path });
      return null;
    }
    if (source?.kind === 'manual') {
      if (sha256Hex(encoder.encode(source.text)) !== hexOf(op.intendedDigest)) {
        stale.push({ code: 'staged-choice-changed', subject: path });
        return null;
      }
      const bytes = encoder.encode(source.text);
      return { digest: `sha256:${sha256Hex(bytes)}`, length: bytes.byteLength };
    }
    const local = await readLocalBytes(this.#boundFolder, path, () => this.#assertAdmitted(path));
    if (local.kind !== 'bytes') {
      stale.push({
        code: local.kind === 'absent' ? 'local-changed' : 'local-path-refused',
        subject: path,
      });
      return null;
    }
    const { bytes, mode } = local;
    if (sha256Hex(bytes) !== hexOf(op.intendedDigest)) {
      stale.push({ code: 'local-changed', subject: path });
      return null;
    }
    const digest = `sha256:${sha256Hex(bytes)}`;
    if (op.lane === 'document') {
      try {
        decoder.decode(bytes);
      } catch {
        stale.push({ code: 'local-unreadable', subject: path });
        return null;
      }
      return { digest, length: bytes.byteLength };
    }
    const name = path.slice(path.lastIndexOf('/') + 1);
    const assetClass = await cloudAssetClassFor(name, bytes.subarray(0, ASSET_CLASS_PROBE_BYTES));
    const executable = executableBitOf(mode, process.platform);
    return {
      digest,
      length: bytes.byteLength,
      contentType: cloudUploadContentType(assetClass),
      ...(executable === undefined ? {} : { executable }),
    };
  }

  async #content(
    op: JournalOperation,
    batch: {
      readonly batchKey: string;
      readonly batchId: string | null;
      readonly identity: FolderSyncBindingIdentity;
    },
    planned: ApprovedPlan,
    permit: SafetyPermit,
  ): Promise<ContentResult> {
    const derived =
      planned.derivedSources.get(op.operationId) ?? planned.manualSources.get(op.operationId);
    if (derived !== undefined)
      return { kind: 'content', content: { kind: 'document', source: derived } };
    const operation = op.operation;
    if (operation.kind === 'document_create' || operation.kind === 'document_update') {
      const path = op.sourcePath ?? operation.path;
      const local = await readLocalBytes(this.#boundFolder, path, () =>
        permit.cross(() => this.#assertAdmitted(path)),
      );
      if (local.kind !== 'bytes') return { kind: 'changed', path };
      const { bytes } = local;
      if (`sha256:${sha256Hex(bytes)}` !== operation.content.digest)
        return { kind: 'changed', path };
      return { kind: 'content', content: { kind: 'document', source: decoder.decode(bytes) } };
    }
    if (operation.kind === 'asset_create' || operation.kind === 'asset_update') {
      const path = op.sourcePath ?? operation.path;
      const uploaded = await uploadAssetBytes({
        serverUrl: this.#serverUrl,
        fetch: this.#fetch,
        boundFolder: this.#boundFolder,
        relPath: path,
        assertAdmitted: () => {
          permit.cross(() => {
            this.#assertAdmitted(path);
            this.#assertAdmitted(operation.path);
          });
        },
        operation,
        channel: this.#channel,
        association: {
          bindingId: batch.identity.bindingId,
          incarnationId: batch.identity.incarnationId,
          batchId: batch.batchId ?? '',
          operationId: op.operationId,
        },
        idempotencyKey: `ok-upload-${batch.batchKey}-${op.position}`,
        onCreated: (uploadId, parts) =>
          this.#session.journal.attachUpload(batch.batchKey, op.position, uploadId, parts),
      });
      if (uploaded.kind === 'uploaded') {
        this.#session.journal.attachUpload(
          batch.batchKey,
          op.position,
          uploaded.uploadId,
          uploaded.parts,
        );
        return { kind: 'content', content: { kind: 'upload', uploadId: uploaded.uploadId } };
      }
      if (uploaded.kind === 'changed') return { kind: 'changed', path };
      if (
        uploaded.kind === 'staging-refused' ||
        uploaded.kind === 'identity-refused' ||
        uploaded.kind === 'client-outdated'
      )
        throw stagingStop(uploaded, operation, batch.identity, this.#session);
      throw new Error(
        `the attachment ${path} could not be uploaded (${uploaded.kind === 'refused' ? uploaded.refusal.kind : 'transient'})`,
      );
    }
    return { kind: 'none' };
  }

  async #settle(
    op: JournalOperation,
    receipt: FolderSyncReceipt,
    derivedSource: string | null,
    batchKey: string,
    origin: 'approved' | 'automatic',
  ): Promise<LocalPhase> {
    if (derivedSource !== null) return 'retained';
    const operation = op.operation;
    let source: string | null = null;
    let localSource: string | null = null;
    if (operation.kind === 'document_create' || operation.kind === 'document_update') {
      try {
        const bytes = await readLocalBytes(this.#boundFolder, op.sourcePath ?? operation.path, () =>
          this.#assertAdmitted(op.sourcePath ?? operation.path),
        );
        if (bytes.kind === 'bytes') {
          localSource = decoder.decode(bytes.bytes);
          if (`sha256:${sha256Hex(bytes.bytes)}` === operation.content.digest) source = localSource;
        }
      } catch {
        source = null;
      }
      if (
        source === null &&
        localSource !== null &&
        origin === 'automatic' &&
        operation.kind === 'document_create' &&
        operation.content.length === 0 &&
        operation.content.digest === `sha256:${sha256Hex(new Uint8Array(0))}`
      )
        source = '';
      if (source === null) return 'retained';
    }
    try {
      if (operation.kind === 'asset_create')
        this.#local.assetCreateApplied(op.sourcePath ?? operation.path);
      const asset =
        origin === 'approved' &&
        receipt.item.kind === 'asset' &&
        receipt.result.state === 'present' &&
        operation.kind !== 'document_create'
          ? await this.#assetIdentity(receipt)
          : null;
      return await this.#local.settle({
        origin,
        operation,
        receipt,
        localPath:
          operation.kind === 'document_delete' ||
          (origin === 'automatic' && isAssetOperation(operation))
            ? op.sourcePath
            : null,
        source,
        localSource,
        assetEtag: origin === 'automatic' ? op.uploadEtag : (asset?.etag ?? null),
        assetByteLength: asset?.byteLength ?? null,
      });
    } catch (error) {
      return this.#recordingFailed(error, op, batchKey);
    }
  }

  async #settleAutomatic(
    op: JournalOperation,
    operation: Exclude<FolderSyncOperation, AssetOperation>,
    receipt: FolderSyncReceipt,
    batchKey: string,
  ): Promise<LocalPhase> {
    try {
      return await this.#local.settleAutomatic(operation, receipt);
    } catch (error) {
      return this.#recordingFailed(error, op, batchKey);
    }
  }

  #recordingFailed(error: unknown, op: JournalOperation, batchKey: string): LocalPhase {
    this.#log.error(
      {
        err: error instanceof Error ? error : new Error(String(error)),
        batchKey,
        operationId: op.operationId,
        failureCode: reviewCheckFailureCode(error),
      },
      'recording the local result of an applied folder sync operation failed',
    );
    return 'retained';
  }

  async #assetIdentity(receipt: FolderSyncReceipt) {
    const identity = this.#session.identity;
    if (identity === null) throw new Error('the applied asset has no active folder sync identity');
    const item = { kind: 'asset' as const, itemId: receipt.item.itemId };
    const view = new SnapshotIndex(
      (await this.#session.api.snapshot(identity, [{ kind: 'item', item }])).entries,
    );
    const entry = view.item(item);
    if (entry?.kind !== 'asset' || entry.version !== receipt.result.version)
      throw new Error('the applied asset version could not be confirmed for local settlement');
    return { etag: etagOf(entry.content.digest), byteLength: entry.content.length };
  }
}
