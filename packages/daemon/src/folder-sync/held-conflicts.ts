import { createHash } from 'node:crypto';
import { rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CLOUD_DOCUMENT_MAX_BYTES } from '@inkeep/openknowledge-core';
import type { CloudFolderRecoveryCause } from '@inkeep/openknowledge-core/desktop-bridge';
import { atomicTempPath } from '@inkeep/openknowledge-core/server';
import type { BindingSafetyGate } from '../binding-safety/binding-safety-gate.ts';
import type {
  CompletionDescriptor,
  HeldConflictStore,
  LocalStep,
  LocalStepInput,
  StagedChoiceRecord,
  StagedStrategy,
} from '../binding-safety/held-conflict-store.ts';
import { ensureDirectoryInRoot } from '../binding-safety/root-directory.ts';
import {
  isSafetyRefusal,
  type SafetyGrant,
  type SafetyPermit,
  type SafetyStatus,
} from '../binding-safety/safety-model.ts';
import type { StagedReviewContent } from '../binding-settling.ts';
import { contentHash } from '../content-hash.ts';
import { CopyNameUnavailableError, type ServerDocSnapshot } from '../create-collision.ts';
import type { CustodyStore, DocKey } from '../custody-store.ts';
import { DocReadUnstableError, openContainedFile, readContainedChunks } from '../doc-target.ts';
import { CloudDocumentTooLargeError, PageTooLargeError } from '../document-size.ts';
import { isErrno, isLocalReadUnavailable, isMissingEntry } from '../errno.ts';
import type { FileId } from '../file-id.ts';
import { ReadEscapeError, resolveWriteTargetWithinFolder } from '../folder-escape.ts';
import { fileStatHints } from '../fs-identity.ts';
import type { DaemonLogger } from '../logger.ts';
import { serverDocName } from '../rename-sync.ts';
import type { ReviewStaleness } from '../review-commands.ts';
import type {
  CloudGuard,
  LocalEffect,
  LocalPresence,
  ReviewOperation,
  ReviewSnapshot,
  StagedConflictChoice,
} from '../review-snapshot.ts';
import type { FolderSyncSnapshotEntry } from './api.ts';
import type { FolderSyncBindingIdentity } from './identity.ts';
import { hexDigest, parseServerItemKey, serverItemKey } from './review-cloud.ts';
import type { FolderSyncSession } from './session.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

const REVIEW_COMMAND_RUNNING = 'a review command is running; try again when it finishes';

type ConflictStrategy = StagedStrategy;

export interface ConflictSides {
  readonly docId: string;
  readonly docName: string;
  readonly relPath: string;
  readonly revision: string;
  readonly ours: string;
  readonly oursPresent: boolean;
  readonly theirs: string;
  readonly theirsPresent: boolean;
}

export interface HeldConflictHost {
  readonly custody: CustodyStore;
  readonly workspaceId: string;
  readonly boundFolder: string;
  readonly gate: BindingSafetyGate;
  readonly logger: DaemonLogger;
  conflictSides(conflictId: string): Promise<ConflictSides | 'failed' | null>;
  conflictOpen(conflictId: string): boolean;
  reviewCommandRunning(): boolean;
  readCloudDoc(docName: string, relPath: string): Promise<ServerDocSnapshot | null>;
  freeCopyPath(relPath: string): Promise<string | null>;
  preserveDisplaced(key: DocKey, relPath: string, bytes: Uint8Array): Promise<void>;
  retirePublication(
    record: StagedChoiceRecord,
    grant: SafetyGrant,
  ): Promise<ReviewStaleness | null>;
  noteOwnLanding(relPath: string): void;
  noteOwnRemoval(relPath: string): void;
  noteOwnDirectory(absDir: string): void;
  dropBinding(docId: string): void;
  nextSeq(key: DocKey): number;
  retireOutgoing(key: DocKey): void;
  resolved(docId: string): void;
  cloudMovedSince(docName: string, sinceMs: number): boolean;
  remoteApplied(reviewId: string, kind: string, path: string): boolean;
  remoteWrote(reviewId: string, path: string, digest: string): boolean;
  readonly haltAfter?: LocalEffectHalt;
}

export type LocalEffectHalt = 'witness' | 'landing';

export interface StageRequest {
  readonly bindingId: string;
  readonly generation: number;
  readonly conflictId: string;
  readonly conflictRevision: string;
  readonly strategy: ConflictStrategy;
  readonly manualContent?: string;
}

export interface UnstageRequest {
  readonly bindingId: string;
  readonly generation: number;
  readonly conflictId: string;
}

type StageRefusalReason =
  | 'stale'
  | 'wrong-binding'
  | 'conflict-changed'
  | 'local-unavailable'
  | 'not-found'
  | 'not-held'
  | 'invalid-command'
  | 'busy'
  | 'persist-failed';

interface StageRefusal {
  readonly ok: false;
  readonly reason: StageRefusalReason;
  readonly message: string;
  readonly status: SafetyStatus;
}

export type StageResult =
  | {
      readonly ok: true;
      readonly status: SafetyStatus;
      readonly staged: {
        readonly conflictId: string;
        readonly strategy: ConflictStrategy;
        readonly stagedAtMs: number;
      };
    }
  | StageRefusal;

export type UnstageResult = { readonly ok: true; readonly status: SafetyStatus } | StageRefusal;

export type LocalStopReason =
  | 'local-changed'
  | 'local-unreadable'
  | 'local-busy'
  | 'cloud-changed'
  | 'cloud-unobserved'
  | 'cloud-unavailable'
  | 'cloud-still-present'
  | 'held'
  | 'failed'
  | 'choice-missing'
  | 'unsupported-effect'
  | 'remote-not-applied'
  | 'baseline-unknown'
  | 'not-landed'
  | 'effects-unfinished';

export interface DeferredLocalRecovery {
  readonly cause: CloudFolderRecoveryCause;
  readonly reviewId: string;
  readonly conflictId: string;
  readonly path: string;
}

export type LocalApplyResult =
  | { readonly kind: 'completed' }
  | { readonly kind: 'stopped'; readonly reason: LocalStopReason; readonly path: string | null };

interface HeldConflictSession {
  ready: FolderSyncSession['ready'];
  readonly api: Pick<FolderSyncSession['api'], 'snapshot'>;
}

type ConflictFileRead =
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unavailable'; readonly reason: 'refused' | 'too-large' };

type StepOutcome = 'done' | { readonly reason: LocalStopReason; readonly path: string | null };

type AbsenceWitness =
  | { readonly kind: 'absent'; readonly version: string }
  | { readonly kind: 'unobserved' }
  | { readonly kind: 'changed' };

export type ConflictContentSource =
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'manual'; readonly text: string };

class ConflictReadUnavailableError extends Error {
  readonly relPath: string | null;
  readonly retryable: boolean;

  constructor(relPath: string | null, cause: Error, retryable: boolean) {
    super(
      relPath === null
        ? 'the local conflict page could not be read'
        : `the local page '${relPath}' could not be read`,
      { cause },
    );
    this.name = 'ConflictReadUnavailableError';
    this.relPath = relPath;
    this.retryable = retryable;
  }
}

function localReadFailure(
  error: unknown,
  source: { readonly kind: 'conflict' } | { readonly kind: 'file'; readonly path: string },
): ConflictReadUnavailableError | null {
  const relPath = source.kind === 'file' ? source.path : null;
  if (error instanceof ConflictReadUnavailableError) return error;
  if (!(error instanceof Error)) return null;
  if (isLocalReadUnavailable(error)) return new ConflictReadUnavailableError(relPath, error, false);
  if (
    error instanceof DocReadUnstableError ||
    (source.kind === 'file' &&
      'code' in error &&
      typeof error.code === 'string' &&
      !error.code.startsWith('ERR_')) ||
    ['EAGAIN', 'EINTR', 'EBUSY', 'EMFILE', 'ENFILE', 'ESTALE', 'ETIMEDOUT'].some((code) =>
      isErrno(error, code),
    )
  )
    return new ConflictReadUnavailableError(relPath, error, true);
  return null;
}

class HaltedForTest extends Error {
  constructor(stage: LocalEffectHalt) {
    super(`local effects halted after ${stage}`);
    this.name = 'HaltedForTest';
  }
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function presenceOfBytes(bytes: Uint8Array | null): LocalPresence {
  return bytes === null ? { kind: 'absent' } : { kind: 'present', digest: sha256Hex(bytes) };
}

function samePresence(a: LocalPresence, b: LocalPresence): boolean {
  return a.kind === 'absent' ? b.kind === 'absent' : b.kind === 'present' && a.digest === b.digest;
}

function statHints(absPath: string): {
  readonly inode: FileId | null;
  readonly fileBirth: string | null;
  readonly size: number | null;
  readonly mtimeMs: number | null;
} {
  try {
    const { inode, fileBirth, size, mtimeMs } = fileStatHints(absPath);
    return { inode, fileBirth, size, mtimeMs };
  } catch {
    return { inode: null, fileBirth: null, size: null, mtimeMs: null };
  }
}

export class HeldConflicts {
  readonly #host: HeldConflictHost;
  readonly #store: HeldConflictStore;
  readonly #session: HeldConflictSession;
  readonly #log: DaemonLogger;

  constructor(host: HeldConflictHost, session: HeldConflictSession) {
    this.#host = host;
    this.#store = host.custody.heldConflictsFor(host.workspaceId);
    this.#session = session;
    this.#log = host.logger;
  }

  stagedChoice(conflictId: string, revision: string) {
    if (this.#host.gate.holds().length === 0 || !this.#host.conflictOpen(conflictId)) return null;
    const record = this.#store.staged().find((choice) => choice.conflictId === conflictId);
    if (record === undefined || record.conflictRevision !== revision) return null;
    return {
      conflictId: record.conflictId,
      strategy: record.strategy,
      stagedAtMs: record.stagedAtMs,
    };
  }

  count(): number {
    try {
      return this.#store.staged().filter((record) => this.#host.conflictOpen(record.conflictId))
        .length;
    } catch (error) {
      this.#log.warn({ err: error }, 'the staged conflict choices could not be counted');
      return 0;
    }
  }

  async stage(request: StageRequest): Promise<StageResult> {
    const gate = this.#host.gate;
    const refuse = (reason: StageRefusalReason, message: string): StageResult => ({
      ok: false,
      reason,
      message,
      status: gate.status,
    });
    const refuseUnavailable = (): StageResult =>
      refuse(
        'local-unavailable',
        'the local page is outside this folder, is not a regular file, or exceeds its size limit',
      );
    const refuseRead = (error: ConflictReadUnavailableError): StageResult => {
      this.#log.warn(
        {
          err: error.cause,
          ...(error.relPath === null
            ? { conflictId: request.conflictId }
            : { relPath: error.relPath }),
        },
        'the local conflict page could not be read',
      );
      return error.retryable
        ? refuse('busy', 'the local file could not be read yet')
        : refuse('local-unavailable', 'the local page could not be read');
    };
    if (gate.bindingId === null || request.bindingId !== gate.bindingId)
      return refuse('wrong-binding', 'the command names a different folder binding');
    if (request.generation !== gate.generation)
      return refuse('stale', 'the folder sync state changed since it was shown; look again');
    if (this.#host.reviewCommandRunning()) return refuse('busy', REVIEW_COMMAND_RUNNING);
    if (gate.holds().length === 0)
      return refuse(
        'not-held',
        'folder sync is not paused, so the conflict can be resolved directly',
      );
    if ((request.strategy === 'content') !== (request.manualContent !== undefined))
      return refuse('invalid-command', 'only a merged version carries its own content');
    let sides: ConflictSides | 'failed' | null;
    try {
      sides = await this.#host.conflictSides(request.conflictId);
    } catch (error) {
      const readFailure = localReadFailure(error, { kind: 'conflict' });
      if (readFailure !== null) return refuseRead(readFailure);
      if (
        !(error instanceof ReadEscapeError) &&
        !(error instanceof PageTooLargeError) &&
        !(error instanceof CloudDocumentTooLargeError)
      )
        throw error;
      return refuseUnavailable();
    }
    if (sides === null) return refuse('not-found', 'that conflict is no longer open');
    if (sides === 'failed')
      return refuse('busy', 'the cloud copy could not be read; try again once the cloud answers');
    if (sides.revision !== request.conflictRevision)
      return refuse('conflict-changed', 'the conflict changed since it was shown; reload it');
    let disk: ConflictFileRead;
    try {
      disk = await this.#readBytes(sides.relPath);
    } catch (error) {
      if (!(error instanceof ConflictReadUnavailableError)) throw error;
      return refuseRead(error);
    }
    if (disk.kind === 'unavailable') return refuseUnavailable();
    const bytes = disk.kind === 'bytes' ? disk.bytes : null;
    if (
      sides.oursPresent !== (bytes !== null) ||
      (bytes !== null && sha256Hex(bytes) !== sha256Hex(sides.ours))
    )
      return refuse(
        'conflict-changed',
        'the file on disk no longer matches the local version shown; reload the conflict',
      );
    const local = presenceOfBytes(bytes);
    const cloud = await this.#cloudSide(sides);
    if (cloud.kind === 'busy') return refuse('busy', cloud.message);
    if (cloud.kind === 'changed')
      return refuse('conflict-changed', 'the cloud copy changed since it was shown; reload it');
    if (local.kind === 'absent' && cloud.guard.kind === 'absent')
      return refuse('conflict-changed', 'neither side has this document any more');
    let copyPath: string | null = null;
    let copyGuard: CloudGuard | null = null;
    if (request.strategy === 'both' && local.kind === 'present' && cloud.guard.kind === 'version') {
      try {
        copyPath = await this.#host.freeCopyPath(sides.relPath);
      } catch (error) {
        if (!(error instanceof CopyNameUnavailableError)) throw error;
        this.#log.warn(
          { err: error },
          'a free name for the local copy could not be confirmed in the cloud',
        );
        return refuse('busy', 'a free name for the local copy could not be confirmed in the cloud');
      }
      if (copyPath === null)
        return refuse(
          'invalid-command',
          'the local copy would be outside the documents this folder syncs; change the ignore rules or choose a different resolution',
        );
      const copy = await this.#absence(copyPath);
      if (copy === null)
        return refuse('busy', 'a free name for the local copy could not be confirmed in the cloud');
      copyGuard = copy;
    }
    try {
      const staged = this.#store.stage({
        conflictId: request.conflictId,
        docId: sides.docId,
        relPath: sides.relPath,
        conflictRevision: request.conflictRevision,
        strategy: request.strategy,
        local,
        cloud: cloud.guard,
        cloudDigest: cloud.digest,
        manualContent: request.manualContent ?? null,
        manualDigest: request.manualContent === undefined ? null : sha256Hex(request.manualContent),
        copyPath,
        copyGuard,
      });
      this.#log.info(
        { strategy: staged.strategy },
        'a conflict choice was staged; it applies only with an approved review',
      );
      return {
        ok: true,
        status: gate.status,
        staged: {
          conflictId: staged.conflictId,
          strategy: staged.strategy,
          stagedAtMs: staged.stagedAtMs,
        },
      };
    } catch (error) {
      this.#log.error({ err: error }, 'the conflict choice could not be recorded');
      return refuse('persist-failed', 'the choice could not be recorded');
    }
  }

  unstage(request: UnstageRequest): UnstageResult {
    const gate = this.#host.gate;
    if (gate.bindingId === null || request.bindingId !== gate.bindingId)
      return {
        ok: false,
        reason: 'wrong-binding',
        message: 'the command names a different folder binding',
        status: gate.status,
      };
    if (request.generation !== gate.generation)
      return {
        ok: false,
        reason: 'stale',
        message: 'the folder sync state changed since it was shown; look again',
        status: gate.status,
      };
    if (this.#host.reviewCommandRunning())
      return { ok: false, reason: 'busy', message: REVIEW_COMMAND_RUNNING, status: gate.status };
    let removed: boolean;
    try {
      removed = this.#store.unstage(request.conflictId);
    } catch (error) {
      this.#log.error({ err: error }, 'the staged conflict choice could not be removed');
      return {
        ok: false,
        reason: 'persist-failed',
        message: 'the choice could not be removed',
        status: gate.status,
      };
    }
    if (!removed)
      return {
        ok: false,
        reason: 'not-found',
        message: 'no choice is staged for that conflict',
        status: gate.status,
      };
    return { ok: true, status: gate.status };
  }

  async content(): Promise<StagedReviewContent> {
    const choices: StagedConflictChoice[] = [];
    const operations: ReviewOperation[] = [];
    const effects: LocalEffect[] = [];
    const local = new Map<string, LocalPresence>();
    const reserved = new Set<string>();
    let next = 0;
    for (const record of this.#store.staged()) {
      if (!this.#host.conflictOpen(record.conflictId)) {
        this.#store.unstage(record.conflictId);
        continue;
      }
      for (const path of [record.relPath, record.copyPath]) {
        if (path === null) continue;
        try {
          const bytes = await this.#readBytes(path);
          if (bytes.kind !== 'unavailable')
            local.set(path, presenceOfBytes(bytes.kind === 'bytes' ? bytes.bytes : null));
        } catch (error) {
          if (!(error instanceof ConflictReadUnavailableError)) throw error;
          this.#log.warn(
            { err: error.cause, conflictId: record.conflictId, relPath: path },
            'a staged conflict file could not be observed for review',
          );
        }
      }
      if (record.cloud.kind === 'version') reserved.add(record.cloud.itemId);
      choices.push({
        conflictId: record.conflictId,
        path: record.relPath,
        local: record.local,
        cloud: record.cloud,
        strategy: record.strategy,
        manualDigest: record.manualDigest,
      });
      const planned = planChoice(record, () => {
        next += 1;
        return `chosen-${next}`;
      });
      operations.push(...planned.operations);
      effects.push(...planned.effects);
    }
    return { choices, operations, effects, local, reserved };
  }

  sources(snapshot: ReviewSnapshot): Map<string, ConflictContentSource> {
    const records = new Map(this.#store.staged().map((record) => [record.conflictId, record]));
    const sources = new Map<string, ConflictContentSource>();
    for (const op of snapshot.operations) {
      if (op.conflictId === null || op.kind === 'delete') continue;
      const record = records.get(op.conflictId);
      if (record === undefined) continue;
      if (record.strategy === 'content' && record.manualContent !== null)
        sources.set(op.operationId, { kind: 'manual', text: record.manualContent });
      else sources.set(op.operationId, { kind: 'file', path: record.relPath });
    }
    return sources;
  }

  ownsBaseline(op: ReviewOperation, snapshot: ReviewSnapshot): boolean {
    if (op.conflictId === null) return false;
    const choice = snapshot.stagedChoices.find((c) => c.conflictId === op.conflictId);
    return choice !== undefined && op.destinationPath === choice.path;
  }

  async prepare(
    snapshot: ReviewSnapshot,
    grant: SafetyGrant,
    identity?: FolderSyncBindingIdentity,
  ): Promise<ReviewStaleness | null> {
    const records = new Map(this.#store.staged().map((record) => [record.conflictId, record]));
    const steps: LocalStepInput[] = [];
    for (const choice of snapshot.stagedChoices) {
      const record = records.get(choice.conflictId);
      if (record === undefined)
        throw new Error('a staged conflict choice disappeared before it could be applied');
      if (this.#host.custody.readPublication(this.#key(record.docId)) !== null) {
        const stale =
          (await this.#stagedCloudChanged(record, identity)) ??
          (await this.#host.retirePublication(record, grant));
        if (stale !== null) return stale;
      }
      const own = snapshot.localEffects.filter((effect) => effect.conflictId === choice.conflictId);
      const ordered = [
        ...own.filter((effect) => effect.path !== choice.path),
        ...own.filter((effect) => effect.path === choice.path),
      ];
      for (const effect of ordered)
        steps.push({ kind: 'effect', conflictId: choice.conflictId, effect });
      steps.push({
        kind: 'complete',
        conflictId: choice.conflictId,
        completion: completionFor(record, snapshot),
      });
    }
    const finished = new Set<string>();
    const open = new Set<string>();
    for (const step of this.#store.steps())
      (step.phase === 'done' || step.phase === 'refused' || step.phase === 'interrupted'
        ? finished
        : open
      ).add(step.reviewId);
    for (const reviewId of finished)
      if (!open.has(reviewId) && reviewId !== snapshot.reviewId) this.#store.forgetReview(reviewId);
    if (steps.length > 0) this.#store.recordSteps(snapshot.reviewId, steps);
    return null;
  }

  abandon(reviewId: string, reason: string): void {
    for (const step of this.#store.steps(reviewId))
      if (step.phase === 'pending' || step.phase === 'witnessed')
        this.#store.markPhase(reviewId, step.stepId, 'interrupted', reason);
  }

  async applyLocal(
    reviewId: string,
    grant: SafetyGrant,
    identity?: FolderSyncBindingIdentity,
  ): Promise<LocalApplyResult> {
    const steps = this.#store.steps(reviewId);
    for (const step of steps) {
      if (step.phase === 'done') continue;
      let outcome: StepOutcome;
      try {
        outcome =
          step.kind === 'effect'
            ? await this.#runEffect(step, grant, identity)
            : await this.#complete(step);
      } catch (error) {
        if (error instanceof HaltedForTest) throw error;
        if (error instanceof ConflictReadUnavailableError) {
          this.#log.warn(
            { err: error, relPath: error.relPath },
            'a reviewed local file could not be read',
          );
          outcome = {
            reason: error.retryable ? 'local-busy' : 'local-unreadable',
            path: error.relPath,
          };
        } else if (isSafetyRefusal(error)) outcome = { reason: 'held', path: null };
        else {
          this.#log.error({ err: error }, 'a reviewed local change could not be applied');
          outcome = { reason: 'failed', path: null };
        }
      }
      if (outcome === 'done') continue;
      if (outcome.reason === 'local-busy')
        return { kind: 'stopped', reason: outcome.reason, path: outcome.path };
      const current = this.#store.steps(reviewId).find((other) => other.stepId === step.stepId);
      if (current !== undefined && current.phase !== 'landed')
        this.#store.markPhase(reviewId, step.stepId, 'refused', outcome.reason);
      this.abandon(reviewId, 'not-attempted');
      return { kind: 'stopped', reason: outcome.reason, path: outcome.path };
    }
    return { kind: 'completed' };
  }

  async recover(): Promise<{
    readonly interrupted: readonly string[];
    readonly deferred: readonly DeferredLocalRecovery[];
  }> {
    const interrupted = new Set<string>();
    const deferred = new Map<string, DeferredLocalRecovery>();
    for (const step of this.#store.steps()) {
      if (step.phase === 'done' || step.phase === 'refused') continue;
      const conflictKey = JSON.stringify([step.reviewId, step.conflictId]);
      if (deferred.has(conflictKey)) continue;
      if (step.kind === 'effect' && step.phase === 'interrupted') continue;
      let outcome: StepOutcome;
      try {
        outcome =
          step.kind === 'effect'
            ? await this.#recoverEffect(step)
            : await this.#recoverCompletion(step);
      } catch (error) {
        const pending: DeferredLocalRecovery = {
          cause:
            error instanceof ConflictReadUnavailableError && !error.retryable
              ? 'local-recovery'
              : 'recovery-pending',
          reviewId: step.reviewId,
          conflictId: step.conflictId,
          path: step.kind === 'effect' ? step.effect.path : step.completion.relPath,
        };
        deferred.set(conflictKey, pending);
        this.#log.warn(
          {
            err: error,
            reviewId: pending.reviewId,
            conflictId: pending.conflictId,
            relPath: pending.path,
          },
          'a reviewed local change could not be recovered yet',
        );
        continue;
      }
      if (outcome !== 'done' && step.phase !== 'interrupted') {
        this.#store.markPhase(step.reviewId, step.stepId, 'interrupted', outcome.reason);
        interrupted.add(step.reviewId);
      }
    }
    return { interrupted: [...interrupted], deferred: [...deferred.values()] };
  }

  manualFor(conflictId: string): string | null {
    return this.#record(conflictId)?.manualContent ?? null;
  }

  stepsFor(reviewId: string): readonly LocalStep[] {
    return this.#store.steps(reviewId);
  }

  allDone(reviewId: string): boolean {
    const steps = this.#store.steps(reviewId);
    return steps.length > 0 && steps.every((step) => step.phase === 'done');
  }

  hasUnfinished(reviewId: string): boolean {
    return this.#store
      .steps(reviewId)
      .some(
        (step) => step.phase !== 'done' && step.phase !== 'refused' && step.phase !== 'interrupted',
      );
  }

  async #cloudSide(
    sides: ConflictSides,
  ): Promise<
    | { readonly kind: 'ok'; readonly guard: CloudGuard; readonly digest: string | null }
    | { readonly kind: 'changed' }
    | { readonly kind: 'busy'; readonly message: string }
  > {
    let entry: FolderSyncSnapshotEntry | undefined;
    try {
      const identity = await this.#session.ready();
      ({
        entries: [entry],
      } = await this.#session.api.snapshot(identity, [{ kind: 'path', path: sides.relPath }]));
    } catch (error) {
      this.#log.warn({ err: error }, 'the cloud side of a conflict could not be read');
      return { kind: 'busy', message: 'the cloud copy could not be read; try again shortly' };
    }
    if (entry?.kind === 'unavailable' && entry.reason === 'document_too_large')
      return {
        kind: 'busy',
        message:
          "the cloud copy can no longer be loaded, because loading it crashed the brain's server; it cannot be synced",
      };
    if (entry === undefined || entry.kind === 'unavailable')
      return { kind: 'busy', message: 'the cloud copy is still settling; try again shortly' };
    if (entry.kind === 'document') {
      const digest = hexDigest(entry.content.digest);
      if (!sides.theirsPresent || digest !== sha256Hex(sides.theirs)) return { kind: 'changed' };
      const itemId = serverItemKey(entry.item);
      return { kind: 'ok', guard: { kind: 'version', itemId, version: entry.version }, digest };
    }
    if (entry.kind === 'absent') {
      if (sides.theirsPresent) return { kind: 'changed' };
      return {
        kind: 'ok',
        guard: { kind: 'absent', path: sides.relPath, version: entry.pathVersion },
        digest: null,
      };
    }
    return { kind: 'changed' };
  }

  async #absence(path: string): Promise<CloudGuard | null> {
    try {
      const identity = await this.#session.ready();
      const {
        entries: [entry],
      } = await this.#session.api.snapshot(identity, [{ kind: 'path', path }]);
      return entry?.kind === 'absent' ? { kind: 'absent', path, version: entry.pathVersion } : null;
    } catch {
      return null;
    }
  }

  async #readBytes(relPath: string): Promise<ConflictFileRead> {
    try {
      const opened = await openContainedFile(this.#host.boundFolder, relPath);
      if (opened.kind === 'absent') return { kind: 'absent' };
      if (opened.kind === 'undetermined') throw opened.cause;
      if (opened.kind !== 'opened') return { kind: 'unavailable', reason: 'refused' };
      try {
        if (opened.size > CLOUD_DOCUMENT_MAX_BYTES)
          return { kind: 'unavailable', reason: 'too-large' };
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of readContainedChunks(opened.handle, () => {})) {
          size += chunk.byteLength;
          if (size > CLOUD_DOCUMENT_MAX_BYTES) return { kind: 'unavailable', reason: 'too-large' };
          chunks.push(chunk);
        }
        return { kind: 'bytes', bytes: Buffer.concat(chunks) };
      } finally {
        await opened.handle.close();
      }
    } catch (error) {
      if (isMissingEntry(error)) return { kind: 'absent' };
      throw localReadFailure(error, { kind: 'file', path: relPath }) ?? error;
    }
  }

  #record(conflictId: string): StagedChoiceRecord | null {
    return this.#store.staged().find((record) => record.conflictId === conflictId) ?? null;
  }

  #key(docId: string): DocKey {
    return { workspaceId: this.#host.workspaceId, docId };
  }

  async #runEffect(
    step: Extract<LocalStep, { kind: 'effect' }>,
    grant: SafetyGrant,
    identity: FolderSyncBindingIdentity | undefined,
  ): Promise<StepOutcome> {
    const { effect } = step;
    const record = this.#record(step.conflictId);
    if (record === null) return { reason: 'choice-missing', path: effect.path };
    const docName = serverDocName(record.relPath);
    let bytes: Uint8Array | null = null;
    let replica: Uint8Array | null = null;
    let witnessedAt: number | null = null;
    const source = effect.cloudSource;
    if (source?.kind === 'version') {
      const witnessed = await this.#witnessItem(source, effect.landDigest, identity);
      if (witnessed !== 'ok') return { reason: witnessed, path: effect.path };
      const cloud = await this.#host.readCloudDoc(docName, record.relPath);
      if (cloud === null || sha256Hex(cloud.content) !== effect.landDigest)
        return { reason: 'cloud-changed', path: effect.path };
      witnessedAt = Date.now();
      this.#store.recordWitness(step.reviewId, step.stepId, {
        version: source.version,
        digest: effect.landDigest,
        readAtMs: witnessedAt,
      });
      this.#host.retireOutgoing(this.#key(record.docId));
      bytes = encoder.encode(cloud.content);
      replica = cloud.replicaUpdate;
    } else if (source?.kind === 'absent') {
      const witnessed = await this.#witnessAbsence(source, identity);
      if (witnessed.kind !== 'absent')
        return {
          reason: witnessed.kind === 'unobserved' ? 'cloud-unobserved' : 'cloud-changed',
          path: effect.path,
        };
      witnessedAt = Date.now();
      this.#store.recordWitness(step.reviewId, step.stepId, {
        version: witnessed.version,
        digest: null,
        readAtMs: witnessedAt,
      });
      this.#host.retireOutgoing(this.#key(record.docId));
    } else if (effect.kind === 'restore' || effect.kind === 'replace') {
      if (record.strategy === 'content' && record.manualContent !== null)
        bytes = encoder.encode(record.manualContent);
      else {
        const local = await this.#readBytes(record.relPath);
        if (local.kind === 'bytes') bytes = local.bytes;
      }
      if (bytes === null || sha256Hex(bytes) !== effect.landDigest)
        return { reason: 'local-changed', path: record.relPath };
    } else return { reason: 'unsupported-effect', path: effect.path };
    if (this.#host.haltAfter === 'witness') throw new HaltedForTest('witness');

    const permit = this.#landingPermit(effect.path, grant);
    if (permit === null) return { reason: 'held', path: effect.path };
    const current = await this.#readBytes(effect.path);
    if (
      current.kind === 'unavailable' ||
      !samePresence(
        presenceOfBytes(current.kind === 'bytes' ? current.bytes : null),
        effect.expectedLocal,
      )
    )
      return { reason: 'local-changed', path: effect.path };
    if (witnessedAt !== null && this.#host.cloudMovedSince(docName, witnessedAt))
      return { reason: 'cloud-changed', path: effect.path };
    const key = this.#key(record.docId);
    if (current.kind === 'bytes')
      await this.#host.preserveDisplaced(key, effect.path, current.bytes);
    const absPath = resolveWriteTargetWithinFolder(effect.path, this.#host.boundFolder);
    if (effect.kind === 'delete') {
      await permit.cross(() => unlink(absPath));
      this.#host.noteOwnRemoval(effect.path);
    } else {
      if (bytes === null) return { reason: 'failed', path: effect.path };
      this.#host.noteOwnDirectory(dirname(absPath));
      await ensureDirectoryInRoot(permit, this.#host.boundFolder, dirname(absPath));
      const landed = bytes;
      await permit.cross(async () => {
        const temp = atomicTempPath(absPath);
        await writeFile(temp, landed, { flag: 'wx' });
        try {
          await rename(temp, absPath);
        } catch (error) {
          await unlink(temp).catch(() => {});
          throw error;
        }
      });
      this.#host.noteOwnLanding(effect.path);
    }
    this.#store.markPhase(step.reviewId, step.stepId, 'landed');
    if (this.#host.haltAfter === 'landing') throw new HaltedForTest('landing');
    return this.#settleLanding(step, record, bytes, replica);
  }

  async #settleLanding(
    step: Extract<LocalStep, { kind: 'effect' }>,
    record: StagedChoiceRecord,
    bytes: Uint8Array | null,
    knownReplica: Uint8Array | null,
  ): Promise<StepOutcome> {
    const { effect } = step;
    const key = this.#key(record.docId);
    if (effect.path === record.relPath) {
      if (effect.kind === 'delete') {
        this.#host.dropBinding(record.docId);
        this.#host.custody.purgeDoc(key);
      } else {
        if (bytes === null) return { reason: 'failed', path: effect.path };
        let replica = knownReplica;
        if (replica === null) {
          const cloud = await this.#host.readCloudDoc(
            serverDocName(record.relPath),
            record.relPath,
          );
          if (cloud === null) return { reason: 'cloud-unavailable', path: effect.path };
          replica = cloud.replicaUpdate;
        }
        this.#commitBaseline(key, record.relPath, bytes, replica);
      }
    }
    this.#store.markPhase(step.reviewId, step.stepId, 'done');
    return 'done';
  }

  #commitBaseline(key: DocKey, relPath: string, bytes: Uint8Array, replica: Uint8Array): void {
    this.#host.dropBinding(key.docId);
    this.#host.custody.commit({
      key,
      seq: this.#host.nextSeq(key),
      replicaUpdate: replica,
      baseBytes: bytes,
      mapping: {
        relPath,
        contentHash: contentHash(decoder.decode(bytes)),
        ...statHints(join(this.#host.boundFolder, relPath)),
      },
    });
  }

  async #complete(step: Extract<LocalStep, { kind: 'complete' }>): Promise<StepOutcome> {
    const { completion } = step;
    const record = this.#record(step.conflictId);
    if (
      record === null ? this.#host.conflictOpen(step.conflictId) : !consumedBy(record, completion)
    )
      return { reason: 'choice-missing', path: completion.relPath };
    const outcome = await this.#finishBaseline(step.reviewId, completion);
    if (outcome !== 'done') return outcome;
    this.#host.resolved(completion.docId);
    this.#store.unstage(step.conflictId);
    this.#store.markPhase(step.reviewId, step.stepId, 'done');
    return 'done';
  }

  async #finishBaseline(reviewId: string, completion: CompletionDescriptor): Promise<StepOutcome> {
    if (completion.strategy !== 'mine') return 'done';
    const key = this.#key(completion.docId);
    const docName = serverDocName(completion.relPath);
    const written =
      completion.local.kind === 'absent'
        ? 'document_delete'
        : completion.cloud.kind === 'version'
          ? 'document_update'
          : 'document_create';
    if (!this.#host.remoteApplied(reviewId, written, completion.relPath))
      return { reason: 'remote-not-applied', path: completion.relPath };
    if (completion.local.kind === 'absent') {
      const cloud = await this.#host.readCloudDoc(docName, completion.relPath);
      if (cloud !== null) return { reason: 'cloud-still-present', path: completion.relPath };
      this.#host.dropBinding(completion.docId);
      this.#host.custody.purgeDoc(key);
      return 'done';
    }
    const cloud = await this.#host.readCloudDoc(docName, completion.relPath);
    if (cloud === null) return { reason: 'cloud-unavailable', path: completion.relPath };
    let bytes: Uint8Array | null = null;
    if (sha256Hex(cloud.content) === completion.baselineDigest)
      bytes = encoder.encode(cloud.content);
    else {
      const local = await this.#readBytes(completion.relPath);
      if (local.kind === 'bytes' && sha256Hex(local.bytes) === completion.baselineDigest)
        bytes = local.bytes;
    }
    if (bytes === null) return { reason: 'baseline-unknown', path: completion.relPath };
    this.#commitBaseline(key, completion.relPath, bytes, cloud.replicaUpdate);
    return 'done';
  }

  async #recoverEffect(step: Extract<LocalStep, { kind: 'effect' }>): Promise<StepOutcome> {
    const { effect } = step;
    const record = this.#consumedRecord(step.reviewId, step.conflictId);
    if (record === null) return { reason: 'choice-missing', path: effect.path };
    const cloudWritten =
      effect.dependsOn.length === 0 ||
      (effect.landDigest !== null &&
        this.#host.remoteWrote(step.reviewId, effect.path, effect.landDigest));
    if (!cloudWritten) return { reason: 'remote-not-applied', path: effect.path };
    const current = await this.#readBytes(effect.path);
    if (current.kind === 'unavailable') return { reason: 'local-changed', path: effect.path };
    const landedAlready =
      effect.kind === 'delete'
        ? current.kind === 'absent' && (step.phase === 'witnessed' || step.phase === 'landed')
        : current.kind === 'bytes' &&
          effect.landDigest !== null &&
          sha256Hex(current.bytes) === effect.landDigest;
    if (!landedAlready) return { reason: 'not-landed', path: effect.path };
    let replica: Uint8Array | null = null;
    if (effect.path === record.relPath && effect.kind !== 'delete') {
      const cloud = await this.#host.readCloudDoc(serverDocName(record.relPath), record.relPath);
      if (cloud === null) return { reason: 'cloud-unavailable', path: effect.path };
      if (sha256Hex(cloud.content) !== effect.landDigest)
        return { reason: 'cloud-changed', path: effect.path };
      replica = cloud.replicaUpdate;
    }
    if (step.phase !== 'landed') this.#store.markPhase(step.reviewId, step.stepId, 'landed');
    return this.#settleLanding(
      step,
      record,
      current.kind === 'bytes' ? current.bytes : null,
      replica,
    );
  }

  #consumedRecord(reviewId: string, conflictId: string): StagedChoiceRecord | null {
    const record = this.#record(conflictId);
    const completion = this.#store
      .steps(reviewId)
      .find(
        (other): other is Extract<LocalStep, { kind: 'complete' }> =>
          other.kind === 'complete' && other.conflictId === conflictId,
      );
    return record !== null && completion !== undefined && consumedBy(record, completion.completion)
      ? record
      : null;
  }

  async #recoverCompletion(step: Extract<LocalStep, { kind: 'complete' }>): Promise<StepOutcome> {
    const unfinished = this.#store
      .steps(step.reviewId)
      .some(
        (other) =>
          other.kind === 'effect' && other.conflictId === step.conflictId && other.phase !== 'done',
      );
    if (unfinished) return { reason: 'effects-unfinished', path: step.completion.relPath };
    return this.#complete(step);
  }

  async #stagedCloudChanged(
    record: StagedChoiceRecord,
    identity: FolderSyncBindingIdentity | undefined,
  ): Promise<ReviewStaleness | null> {
    const subject = record.relPath;
    if (record.cloud.kind === 'absent') {
      const absence = await this.#witnessAbsence(record.cloud, identity);
      if (absence.kind === 'absent') return null;
      return {
        code: absence.kind === 'unobserved' ? 'cloud-unobserved' : 'cloud-path-occupied',
        subject,
      };
    }
    const witnessed = await this.#witnessItem(record.cloud, record.cloudDigest, identity);
    if (witnessed === 'ok') return null;
    return {
      code: witnessed === 'cloud-unobserved' ? 'cloud-unobserved' : 'cloud-version-changed',
      subject,
    };
  }

  async #witnessItem(
    guard: Extract<CloudGuard, { kind: 'version' }>,
    digest: string | null,
    identity: FolderSyncBindingIdentity | undefined,
  ) {
    const item = parseServerItemKey(guard.itemId);
    if (item === null) return 'cloud-unobserved' as const;
    const {
      entries: [entry],
    } = await this.#session.api.snapshot(identity ?? (await this.#session.ready()), [
      { kind: 'item', item },
    ]);
    if (entry === undefined || entry.kind === 'unavailable') return 'cloud-unobserved' as const;
    if (entry.kind !== 'document' || entry.item.itemId !== item.itemId)
      return 'cloud-changed' as const;
    if (entry.version !== guard.version) return 'cloud-changed' as const;
    if (digest !== null && hexDigest(entry.content.digest) !== digest)
      return 'cloud-changed' as const;
    return 'ok' as const;
  }

  async #witnessAbsence(
    guard: Extract<CloudGuard, { kind: 'absent' }>,
    identity: FolderSyncBindingIdentity | undefined,
  ): Promise<AbsenceWitness> {
    const {
      entries: [entry],
    } = await this.#session.api.snapshot(identity ?? (await this.#session.ready()), [
      { kind: 'path', path: guard.path },
    ]);
    if (entry === undefined || entry.kind === 'unavailable') return { kind: 'unobserved' };
    if (entry.kind !== 'absent') return { kind: 'changed' };
    if (guard.version !== undefined && entry.pathVersion !== guard.version)
      return { kind: 'changed' };
    return { kind: 'absent', version: entry.pathVersion };
  }

  #landingPermit(relPath: string, grant: SafetyGrant): SafetyPermit | null {
    const admission = this.#host.gate.admit('local-landing', { relPath }, { grant });
    return admission.kind === 'permit' ? admission.permit : null;
  }
}

function baselineDigestOf(record: StagedChoiceRecord): string | null {
  if (record.strategy === 'mine')
    return record.local.kind === 'present' ? record.local.digest : null;
  return record.strategy === 'content' ? record.manualDigest : record.cloudDigest;
}

function sameGuard(a: CloudGuard, b: CloudGuard): boolean {
  if (a.kind === 'version')
    return b.kind === 'version' && a.itemId === b.itemId && a.version === b.version;
  return b.kind === 'absent' && a.path === b.path && a.version === b.version;
}

function consumedBy(record: StagedChoiceRecord, completion: CompletionDescriptor): boolean {
  return (
    record.docId === completion.docId &&
    record.relPath === completion.relPath &&
    record.strategy === completion.strategy &&
    samePresence(record.local, completion.local) &&
    sameGuard(record.cloud, completion.cloud) &&
    baselineDigestOf(record) === completion.baselineDigest
  );
}

function completionFor(record: StagedChoiceRecord, snapshot: ReviewSnapshot): CompletionDescriptor {
  const operationIds = snapshot.operations
    .filter((op) => op.conflictId === record.conflictId)
    .map((op) => op.operationId);
  return {
    docId: record.docId,
    relPath: record.relPath,
    strategy: record.strategy,
    local: record.local,
    cloud: record.cloud,
    baselineDigest: baselineDigestOf(record),
    operationIds,
  };
}

interface PlannedChoice {
  readonly operations: readonly ReviewOperation[];
  readonly effects: readonly LocalEffect[];
}

function conflictOperation(
  record: StagedChoiceRecord,
  fields: Pick<
    ReviewOperation,
    | 'operationId'
    | 'kind'
    | 'itemId'
    | 'sourcePath'
    | 'destinationPath'
    | 'local'
    | 'intendedDigest'
    | 'expectedCloud'
  > & { readonly entity?: string },
): ReviewOperation {
  return {
    entity: fields.entity ?? `conflict:${record.docId}`,
    lane: 'document',
    dependsOn: [],
    derived: false,
    outsideBinding: false,
    conflictId: record.conflictId,
    operationId: fields.operationId,
    kind: fields.kind,
    itemId: fields.itemId,
    sourcePath: fields.sourcePath,
    destinationPath: fields.destinationPath,
    local: fields.local,
    intendedDigest: fields.intendedDigest,
    expectedCloud: fields.expectedCloud,
  };
}

function remoteWrite(
  record: StagedChoiceRecord,
  operationId: string,
  digest: string,
): ReviewOperation {
  const local = { path: record.relPath, presence: record.local };
  if (record.cloud.kind === 'version')
    return conflictOperation(record, {
      operationId,
      kind: 'update',
      itemId: record.cloud.itemId,
      sourcePath: null,
      destinationPath: record.relPath,
      local,
      intendedDigest: digest,
      expectedCloud: [record.cloud],
    });
  return conflictOperation(record, {
    operationId,
    kind: 'create',
    itemId: null,
    sourcePath: null,
    destinationPath: record.relPath,
    local,
    intendedDigest: digest,
    expectedCloud: [record.cloud],
  });
}

function takeCloud(record: StagedChoiceRecord): LocalEffect[] {
  if (record.cloud.kind === 'version') {
    if (record.cloudDigest === null) return [];
    return [
      {
        effectId: `take-cloud:${record.conflictId}`,
        kind: record.local.kind === 'present' ? 'replace' : 'restore',
        conflictId: record.conflictId,
        path: record.relPath,
        fromPath: null,
        expectedLocal: record.local,
        landDigest: record.cloudDigest,
        cloudSource: record.cloud,
        dependsOn: [],
      },
    ];
  }
  if (record.local.kind === 'absent') return [];
  return [
    {
      effectId: `take-cloud:${record.conflictId}`,
      kind: 'delete',
      conflictId: record.conflictId,
      path: record.relPath,
      fromPath: null,
      expectedLocal: record.local,
      landDigest: null,
      cloudSource: record.cloud,
      dependsOn: [],
    },
  ];
}

function planChoice(record: StagedChoiceRecord, nextId: () => string): PlannedChoice {
  const strategy =
    record.strategy === 'both' && (record.local.kind === 'absent' || record.cloud.kind === 'absent')
      ? record.local.kind === 'absent'
        ? 'cloud'
        : 'mine'
      : record.strategy;
  switch (strategy) {
    case 'mine': {
      if (record.local.kind === 'present')
        return { operations: [remoteWrite(record, nextId(), record.local.digest)], effects: [] };
      if (record.cloud.kind !== 'version') return { operations: [], effects: [] };
      return {
        operations: [
          conflictOperation(record, {
            operationId: nextId(),
            kind: 'delete',
            itemId: record.cloud.itemId,
            sourcePath: record.relPath,
            destinationPath: null,
            local: { path: record.relPath, presence: { kind: 'absent' } },
            intendedDigest: null,
            expectedCloud: [record.cloud],
          }),
        ],
        effects: [],
      };
    }
    case 'cloud':
      return { operations: [], effects: takeCloud(record) };
    case 'content': {
      if (record.manualDigest === null) return { operations: [], effects: [] };
      const write = remoteWrite(record, nextId(), record.manualDigest);
      return {
        operations: [write],
        effects: [
          {
            effectId: `land:${record.conflictId}`,
            kind: record.local.kind === 'present' ? 'replace' : 'restore',
            conflictId: record.conflictId,
            path: record.relPath,
            fromPath: null,
            expectedLocal: record.local,
            landDigest: record.manualDigest,
            cloudSource: null,
            dependsOn: [write.operationId],
          },
        ],
      };
    }
    case 'both': {
      if (record.copyPath === null || record.copyGuard === null || record.local.kind !== 'present')
        return { operations: [], effects: [] };
      const copy = conflictOperation(record, {
        entity: `conflict-copy:${record.docId}`,
        operationId: nextId(),
        kind: 'create',
        itemId: null,
        sourcePath: null,
        destinationPath: record.copyPath,
        local: { path: record.relPath, presence: record.local },
        intendedDigest: record.local.digest,
        expectedCloud: [record.copyGuard],
      });
      return {
        operations: [copy],
        effects: [
          {
            effectId: `copy:${record.conflictId}`,
            kind: 'restore',
            conflictId: record.conflictId,
            path: record.copyPath,
            fromPath: null,
            expectedLocal: { kind: 'absent' },
            landDigest: record.local.digest,
            cloudSource: null,
            dependsOn: [copy.operationId],
          },
          ...takeCloud(record),
        ],
      };
    }
  }
}
