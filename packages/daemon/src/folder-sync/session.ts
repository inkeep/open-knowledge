import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  FOLDER_SYNC_OUTCOME_EDIT_ACCESS_KEY,
  FOLDER_SYNC_UNREGISTERED_CAUSE,
  type FolderSyncRegistrationDetail,
  folderSyncOutcomeNeedsEditAccess,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  earlierSpelledFolderSyncOperationKind,
  FOLDER_SYNC_OPERATION_REFUSAL_REASONS,
  FOLDER_SYNC_PROTOCOL,
  type FolderSyncBatch,
  type FolderSyncOperationKind,
  type FolderSyncOperationRefusalReason,
  type FolderSyncReceipt,
} from '@inkeep/openknowledge-core/public-api';
import { withSpan } from '@inkeep/openknowledge-server/telemetry';
import { OPERATION_VARIANTS, type OperationVariant } from '../approved-batch.ts';
import type { BindingSafetyGate } from '../binding-safety/binding-safety-gate.ts';
import {
  isSafetyRefusal,
  type SafetyEffectKind,
  type SafetyHoldDetail,
  type SafetyHoldKind,
  type SafetyPermit,
  SafetyRefusedError,
} from '../binding-safety/safety-model.ts';
import {
  beforeCreateSent,
  DocumentAdmissionRefused,
  FolderSyncNotReadyError,
  FolderSyncOperationFailedError,
  FolderSyncOutcomeUnknownError,
  FolderSyncUnknownRefusalError,
} from '../failure-classes.ts';
import { toPosix } from '../folder-escape.ts';
import type { DaemonLogger } from '../logger.ts';
import { SyncFailureBackoff } from '../sync-failure-backoff.ts';
import {
  DaemonAuthenticationError,
  type DaemonTransport,
  type FolderSyncRefusalNotice,
} from '../transport.ts';
import {
  createFolderSyncApi,
  type FolderSyncApi,
  type FolderSyncFailure,
  failureOf,
} from './api.ts';
import {
  FolderSyncExecutor,
  type OperationHooks,
  type PlannedOperation,
  type StopCause,
} from './executor.ts';
import {
  type FolderSyncBindingIdentity,
  type FolderSyncIdentitySlot,
  identityHeaderValue,
} from './identity.ts';
import type {
  FolderSyncJournal,
  JournalBatch,
  JournalOperation,
  LocalPhase,
  OutcomeCounts,
  PendingReplacement,
} from './journal.ts';
import { countOutcomes } from './journal.ts';
import { ASSET_OPERATION_KINDS } from './local-phases.ts';

const DEFAULT_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;
const STATUS_THROTTLE_MS = 250;
const DEFAULT_STARTUP_BUDGET_MS = 15_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface FolderSyncStatus {
  readonly pendingOutcomeCount: number;
  readonly outcomes: (OutcomeCounts & { readonly interrupted: boolean }) | null;
}

export interface ReplacedBatchSink {
  record(
    replaces: { readonly stateDir: string; readonly workspaceId: string },
    sealed: FolderSyncBatch,
  ): Promise<void>;
}

export interface FolderSyncSessionConfig {
  readonly serverUrl: string;
  readonly assertAdmitted?: (relPath: string) => void;
  readonly transport?: DaemonTransport;
  readonly identity: FolderSyncIdentitySlot;
  readonly journal: FolderSyncJournal;
  readonly gate: BindingSafetyGate;
  readonly logger: DaemonLogger;
  readonly api?: FolderSyncApi;
  readonly retryDelaysMs?: readonly number[];
  readonly startupBudgetMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onStatus?: () => void;
  readonly onIdentityRefused?: () => void;
  readonly onNegotiated?: () => void;
  readonly replacedBatches?: ReplacedBatchSink;
  readonly onApprovedRecovered?: (reviewId: string) => void;
}

export type AutomaticResult =
  | { readonly kind: 'applied'; readonly receipts: readonly FolderSyncReceipt[] }
  | {
      readonly kind: 'refused';
      readonly operationId: string;
      readonly reason: FolderSyncOperationRefusalReason;
      readonly receipts: readonly FolderSyncReceipt[];
    };

type Waiter = () => void;

const LINK_OPERATION_KINDS: ReadonlySet<FolderSyncOperationKind> = new Set([
  'symlink_create',
  'symlink_delete',
  'folder_delete',
]);

function isPageOverTextSibling(kind: FolderSyncOperationKind, receipt: FolderSyncReceipt): boolean {
  return kind === 'document_create' && receipt.item.kind === 'asset';
}

function settlementSendsDraft(op: JournalOperation): boolean {
  return op.receipt !== null && isPageOverTextSibling(op.kind, op.receipt);
}

function nothingCommitted(batch: JournalBatch | null): boolean {
  return (
    batch?.operations.every((op) => op.remote === 'unsent' || op.remote === 'refused') === true
  );
}

function deliveredByReturn(op: JournalOperation): boolean {
  return (
    op.receipt !== null &&
    !ASSET_OPERATION_KINDS.has(op.kind) &&
    !isPageOverTextSibling(op.kind, op.receipt)
  );
}

class SerialSlot {
  #held = false;
  readonly #queue: Waiter[] = [];

  async acquire(): Promise<() => void> {
    if (this.#held) await new Promise<void>((resolve) => this.#queue.push(resolve));
    this.#held = true;
    return this.#releaser();
  }

  acquireIfFree(): (() => void) | null {
    if (this.#held) return null;
    this.#held = true;
    return this.#releaser();
  }

  #releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.#queue.shift();
      if (next === undefined) this.#held = false;
      else next();
    };
  }
}

export function effectFor(kind: FolderSyncOperationKind): SafetyEffectKind {
  switch (kind) {
    case 'document_create':
      return 'remote-document-create';
    case 'document_update':
    case 'document_mode':
      return 'remote-document-send';
    case 'document_rename':
      return 'remote-document-rename';
    case 'document_delete':
      return 'remote-document-delete';
    case 'asset_create':
    case 'asset_update':
      return 'asset-publication';
    case 'asset_rename':
      return 'remote-asset-rename';
    case 'asset_delete':
      return 'remote-asset-delete';
    case 'symlink_create':
      return 'remote-symlink-create';
    case 'symlink_delete':
      return 'remote-symlink-delete';
    case 'folder_delete':
      return 'remote-folder-delete';
  }
}

export function targetPath(operation: JournalOperation['operation']): string {
  return 'toPath' in operation ? operation.toPath : operation.path;
}

function receiptsOf(batch: JournalBatch): FolderSyncReceipt[] {
  return batch.operations.flatMap((op) => (op.receipt === null ? [] : [op.receipt]));
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function holdDetail(detail: Record<string, string | number | boolean>): SafetyHoldDetail {
  return detail;
}

function noticingOutcomes(api: FolderSyncApi, outcome: (answered: boolean) => void): FolderSyncApi {
  const noticed = <T>(request: Promise<T>, answered: (result: T) => boolean = () => true) =>
    request.then(
      (result) => {
        outcome(answered(result));
        return result;
      },
      (error: unknown) => {
        outcome(false);
        throw error;
      },
    );
  return {
    projectId: api.projectId,
    discardUpload: (...args) => noticed(api.discardUpload(...args), (discarded) => discarded),
    capabilities: () => noticed(api.capabilities()),
    registerBinding: (...args) => noticed(api.registerBinding(...args)),
    replaceBinding: (...args) => noticed(api.replaceBinding(...args)),
    snapshot: (...args) => noticed(api.snapshot(...args)),
    registerBatch: (...args) => noticed(api.registerBatch(...args)),
    stageBatch: (...args) => noticed(api.stageBatch(...args)),
    putPage: (...args) => noticed(api.putPage(...args)),
    finalizeBatch: (...args) => noticed(api.finalizeBatch(...args)),
    getBatch: (...args) => noticed(api.getBatch(...args)),
    sealBatch: (...args) => noticed(api.sealBatch(...args)),
    acknowledgeBatch: (...args) => noticed(api.acknowledgeBatch(...args)),
    execute: (...args) => noticed(api.execute(...args)),
  };
}

export class FolderSyncSession {
  readonly #api: FolderSyncApi;
  readonly #journal: FolderSyncJournal;
  readonly #identity: FolderSyncIdentitySlot;
  readonly #gate: BindingSafetyGate;
  readonly #log: DaemonLogger;
  readonly #executor: FolderSyncExecutor;
  readonly #batchesNeedingEditAccess = new Set<string>();
  readonly #batchesWithUnknownStatus = new Set<string>();
  readonly #bindingStatusesLogged = new Set<string>();
  readonly #slot = new SerialSlot();
  readonly #turnAway = new Set<(refusal: SafetyRefusedError) => void>();
  readonly #parked = new Set<{ readonly permit: SafetyPermit }>();
  readonly #retryDelaysMs: readonly number[];
  readonly #startupBudgetMs: number;
  readonly #onStatus: () => void;
  readonly #onIdentityRefused: () => void;
  readonly #onNegotiated: () => void;
  readonly #replacedBatches: ReplacedBatchSink | undefined;
  readonly #onApprovedRecovered: (reviewId: string) => void;
  #variants: readonly OperationVariant[] = [];
  #negotiated = false;
  #recoveryOwed = true;
  #crashedApproved = new Set<string>();
  #retryTimer: ReturnType<typeof setTimeout> | null = null;
  #retryDueAt = 0;
  #retryNotBefore = 0;
  #negotiationNotBefore = 0;
  readonly #stopping = new AbortController();
  #retryIndex = 0;
  readonly #retryBackoff = new SyncFailureBackoff();
  #cloudRequestFailed = false;
  #cloudAnswered = false;
  #ticking: Promise<void> | null = null;
  #statusTimer: ReturnType<typeof setTimeout> | null = null;
  #stopped = false;
  #approvedPhases: OperationHooks['applied'] | undefined;
  #automaticPhases: OperationHooks['applied'] | undefined;
  #halted: 'client-outdated' | 'binding-revoked' | 'binding-not-current' | null = null;
  #rebindFrom: string | null = null;

  constructor(config: FolderSyncSessionConfig) {
    this.#api = config.api ?? createFolderSyncApi(config.serverUrl, config.transport);
    this.#journal = config.journal;
    this.#identity = config.identity;
    this.#gate = config.gate;
    this.#log = config.logger;
    this.#retryDelaysMs = config.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.#startupBudgetMs = config.startupBudgetMs ?? DEFAULT_STARTUP_BUDGET_MS;
    this.#onStatus = config.onStatus ?? (() => {});
    this.#onIdentityRefused = config.onIdentityRefused ?? (() => {});
    this.#onNegotiated = config.onNegotiated ?? (() => {});
    this.#replacedBatches = config.replacedBatches;
    this.#onApprovedRecovered = config.onApprovedRecovered ?? (() => {});
    this.#executor = new FolderSyncExecutor({
      api: noticingOutcomes(this.#api, (answered) => {
        if (answered) this.#cloudAnswered = true;
        else this.#cloudRequestFailed = true;
      }),
      assertAdmitted: (entry, permit) => {
        if (
          permit.effect === 'derived-write' &&
          entry.kind === 'document_update' &&
          entry.sourcePath === null
        )
          return;
        if (LINK_OPERATION_KINDS.has(entry.kind)) return;
        const operation = entry.operation;
        const paths =
          'fromPath' in operation ? [operation.fromPath, operation.toPath] : [operation.path];
        if (entry.sourcePath !== null) {
          const source = relative(
            this.#gate.rootPath,
            resolve(this.#gate.rootPath, entry.sourcePath),
          );
          if (
            source === '' ||
            source === '..' ||
            source.startsWith(`..${sep}`) ||
            isAbsolute(source)
          )
            throw new DocumentAdmissionRefused();
          paths.push(toPosix(source));
        }
        for (const path of new Set(paths)) config.assertAdmitted?.(path);
      },
      journal: this.#journal,
      logger: this.#log,
      ...(config.sleep === undefined ? {} : { sleep: config.sleep }),
      stopping: this.#stopping.signal,
      retryAfter: (ms) => this.#retryAfter(ms),
      changed: () => this.#statusChanged(),
      onWriteEditAccess: (batchKey, requiresEditAccess) => {
        if (requiresEditAccess) this.#batchesNeedingEditAccess.add(batchKey);
        else this.#batchesNeedingEditAccess.delete(batchKey);
      },
      registrationPending: () => this.holdOutcomeChecking(),
      registrationBlocked: (reason) => this.#holdUpgrade({ cause: 'registration', reason }),
      batchStatusUnknown: (batchKey) => {
        this.#batchesWithUnknownStatus.add(batchKey);
        this.#holdUpgrade({ cause: 'batch-status' });
      },
    });
    this.#identity.set(this.#readStoredIdentity());
  }

  get api(): FolderSyncApi {
    return this.#api;
  }

  get executor(): FolderSyncExecutor {
    return this.#executor;
  }

  get gate(): BindingSafetyGate {
    return this.#gate;
  }

  get journal(): FolderSyncJournal {
    return this.#journal;
  }

  get negotiated(): boolean {
    return this.#negotiated;
  }

  get clientOutdated(): boolean {
    return this.#halted === 'client-outdated';
  }

  get identity(): FolderSyncBindingIdentity | null {
    return this.#identity.current;
  }

  set approvedLocalPhases(phases: OperationHooks['applied'] | undefined) {
    this.#approvedPhases = phases;
  }

  set automaticLocalPhases(phases: OperationHooks['applied'] | undefined) {
    this.#automaticPhases = phases;
  }

  negotiatedVariants(): readonly OperationVariant[] {
    return this.#negotiated ? this.#variants : [];
  }

  status(): FolderSyncStatus {
    try {
      const status = this.#journal.status();
      return {
        pendingOutcomeCount: status.pendingOutcomeCount,
        outcomes:
          status.latest === null
            ? null
            : {
                applied: status.latest.applied,
                refused: status.latest.refused,
                checking: status.latest.checking,
                notAttempted: status.latest.notAttempted,
                interrupted: status.latest.interrupted,
              },
      };
    } catch (error) {
      this.#log.error({ err: asError(error) }, 'the folder sync journal could not be read');
      return { pendingOutcomeCount: 0, outcomes: null };
    }
  }

  async start(): Promise<void> {
    try {
      const batches = this.#journal.unacknowledged();
      for (const batch of batches)
        if (batch.origin === 'approved' && batch.state !== 'terminal')
          this.#crashedApproved.add(batch.batchKey);
      if (this.#gate.causes('outcome-checking').some(folderSyncOutcomeNeedsEditAccess)) {
        const pending = batches.filter((batch) => this.#hasCurrentSentWrite(batch));
        if (pending.length === 1) this.#batchesNeedingEditAccess.add(pending[0].batchKey);
      }
      if (
        this.#gate
          .causes('protocol-upgrade-required')
          .some(({ detail }) => detail.source === 'folder-sync' && detail.cause === 'batch-status')
      )
        for (const batch of batches)
          if (batch.state !== 'intent') this.#batchesWithUnknownStatus.add(batch.batchKey);
      this.#reflectPendingOutcomes(batches);
    } catch (error) {
      this.#log.error({ err: asError(error) }, 'the folder sync journal could not be read');
      this.#gate.raise('state-repair-needed', { cause: 'folder-sync-journal' });
      return;
    }
    if (this.#identity.current === null && !this.#gate.has('access-unavailable'))
      this.#gate.raise('access-unavailable', { cause: FOLDER_SYNC_UNREGISTERED_CAUSE });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.#startupBudgetMs);
      timer.unref?.();
    });
    try {
      await Promise.race([this.#tick(), budget]);
    } finally {
      clearTimeout(timer);
    }
  }

  reconnected(): void {
    if (this.#stopped) return;
    this.#retryBackoff.recoverySignalled();
    this.#retryIndex = 0;
    this.#clearRetry();
    void this.#tick();
  }

  get stopped(): boolean {
    return this.#stopped;
  }

  endWaits(): void {
    this.#stopping.abort();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#stopping.abort();
    this.#clearRetry();
    if (this.#statusTimer !== null) clearTimeout(this.#statusTimer);
    this.#statusTimer = null;
    await this.#ticking;
    const release = await this.#slot.acquire();
    release();
  }

  admitting(admit: OperationHooks['admit']): OperationHooks['admit'] {
    return (operation) => {
      if (this.#stopped)
        throw new SafetyRefusedError({
          reason: 'checking',
          effect: effectFor(operation.kind),
          generation: this.#gate.generation,
          phase: this.#gate.phase,
          holds: this.#gate.holds(),
        });
      return admit(operation);
    };
  }

  folderSyncRefused(notice: FolderSyncRefusalNotice): void {
    if (this.#stopped || this.#halted !== null) return;
    const cause = notice.cause ?? 'unspecified';
    const current = this.#identity.current;
    const named = current !== null && notice.binding === identityHeaderValue(current);
    if (notice.kind === 'operation-required') {
      this.#log.error(
        { cause },
        'the cloud refused a change this folder sync binding may only make as a folder sync operation',
      );
      return;
    }
    if (!named) {
      this.#log.info(
        { kind: notice.kind, cause },
        'the cloud refused a connection that carried an earlier folder sync identity; it reconnects with the current one',
      );
      this.#onIdentityRefused();
      return;
    }
    if (notice.kind === 'binding-not-current') {
      this.#log.warn(
        { cause },
        'the cloud no longer accepts this folder sync binding; registering it again',
      );
      this.#negotiated = false;
      this.#rebindFrom = notice.binding;
      this.#onIdentityRefused();
      this.#clearRetry();
      const inFlight = this.#ticking;
      if (inFlight === null) void this.#tick();
      else void inFlight.then(() => this.#tick());
      return;
    }
    this.#requireUpdate(cause);
  }

  cloudRefused(failure: FolderSyncFailure): void {
    if (this.#stopped) return;
    if (failure.kind === 'client-outdated') this.#requireUpdate('client-outdated');
    else if (failure.kind === 'not-supported') this.#holdNotSupported(failure.operations);
  }

  async ready(): Promise<FolderSyncBindingIdentity> {
    const identity = this.#identity.current;
    if (this.#negotiated && identity !== null) return identity;
    if (!this.#stopped) await this.#tick();
    const after = this.#identity.current;
    if (this.#negotiated && after !== null) return after;
    throw new FolderSyncNotReadyError(
      this.#halted !== null ? this.#halted : this.#negotiated ? 'no binding' : 'not negotiated',
      { beforeSend: true },
    );
  }

  exclusive<T>(body: (identity: FolderSyncBindingIdentity) => Promise<T>): Promise<T> {
    return this.#holdingSlot(() => this.#slot.acquire(), body);
  }

  exclusiveIfFree<T>(body: (identity: FolderSyncBindingIdentity) => Promise<T>): Promise<T> {
    return this.#holdingSlot(async () => {
      const release = this.#slot.acquireIfFree();
      if (release === null)
        throw new FolderSyncNotReadyError('another folder sync batch is running', {
          beforeSend: true,
        });
      return release;
    }, body);
  }

  async parked<T>(permit: SafetyPermit, wait: () => Promise<T>): Promise<T> {
    const parking = { permit };
    this.#parked.add(parking);
    const turnAway = () => {
      const refusal = this.#parkedRefusal();
      if (refusal !== null) for (const turn of this.#turnAway) turn(refusal);
    };
    const unsubscribe = this.#gate.onChange(turnAway);
    turnAway();
    try {
      return await wait();
    } finally {
      unsubscribe();
      this.#parked.delete(parking);
    }
  }

  #parkedRefusal(): SafetyRefusedError | null {
    for (const { permit } of this.#parked) {
      const refusal = permit.settlingRefusal();
      if (refusal !== null) return new SafetyRefusedError(refusal);
    }
    return null;
  }

  async #acquireUnlessParked(acquire: () => Promise<() => void>): Promise<() => void> {
    const refusal = this.#parkedRefusal();
    if (refusal !== null) throw refusal;
    const turned = Promise.withResolvers<never>();
    this.#turnAway.add(turned.reject);
    const acquiring = acquire();
    try {
      return await Promise.race([acquiring, turned.promise]);
    } catch (error) {
      void acquiring.then(
        (release) => release(),
        () => {},
      );
      throw error;
    } finally {
      this.#turnAway.delete(turned.reject);
    }
  }

  async #holdingSlot<T>(
    acquire: () => Promise<() => void>,
    body: (identity: FolderSyncBindingIdentity) => Promise<T>,
  ): Promise<T> {
    const identity = await this.ready();
    const release = await this.#acquireUnlessParked(acquire);
    try {
      if (this.#stopped) throw new FolderSyncNotReadyError('stopping', { beforeSend: true });
      if (this.#retryBackoff.admit()) await this.#recover();
      if (this.#hasUnresolved())
        throw this.#batchesWithUnknownStatus.size > 0
          ? new FolderSyncNotReadyError('batch-status', { beforeSend: true })
          : new FolderSyncOutcomeUnknownError({ beforeSend: true });
      return await body(identity);
    } finally {
      release();
    }
  }

  async runAutomatic(
    identity: FolderSyncBindingIdentity,
    operations: readonly PlannedOperation[],
    hooks: Pick<
      OperationHooks,
      | 'admit'
      | 'readmit'
      | 'content'
      | 'assertAdmitted'
      | 'dispatched'
      | 'prepareTogether'
      | 'settled'
    > & {
      readonly acceptOutcome?: (
        operation: JournalOperation,
        settle: () => void,
        refusal: FolderSyncOperationRefusalReason | null,
      ) => void;
    },
  ): Promise<AutomaticResult> {
    const registered = await this.#executor.register(
      {
        origin: 'automatic',
        reviewId: `auto-${randomUUID()}`,
        reviewRevision: 0,
        safetyGeneration: this.#gate.generation,
        policyVersion: 1,
        operations,
      },
      identity,
    );
    if (registered.kind === 'refused') {
      this.cloudRefused(registered.failure);
      throw new FolderSyncOperationFailedError(
        'the cloud refused the folder sync operation before running it',
        registered.failure,
        { beforeSend: true },
      );
    }
    if (registered.kind === 'unknown' || registered.kind === 'blocked') {
      this.#recoveryOwed = true;
      this.#scheduleRetry();
      throw new FolderSyncNotReadyError(
        registered.kind === 'unknown'
          ? 'registration unanswered'
          : `registration ${registered.reason}`,
        { beforeSend: true },
      );
    }
    const { batchKey } = registered.batch;
    const settle = (operations: readonly JournalOperation[]) =>
      this.#journal.markDelivered(
        batchKey,
        operations
          .filter(
            (op) => op.remote === 'applied' && op.localPhase === 'pending' && deliveredByReturn(op),
          )
          .map((op) => op.position),
      );
    const handOver = (batch: JournalBatch, outcome: AutomaticResult | null = null) => {
      const failures: unknown[] = [];
      const attempt = (step: () => void) => {
        try {
          step();
        } catch (error) {
          failures.push(error);
        }
      };
      const { acceptOutcome } = hooks;
      if (acceptOutcome === undefined) attempt(() => settle(batch.operations));
      else
        for (const op of batch.operations) {
          const refusal =
            outcome?.kind === 'refused' && outcome.operationId === op.operationId
              ? outcome.reason
              : null;
          attempt(() => acceptOutcome(op, () => settle([op]), refusal));
        }
      if (failures.length === 0) return;
      this.holdOutcomeChecking();
      throw failures[0];
    };
    let result: Awaited<ReturnType<FolderSyncExecutor['run']>>;
    try {
      result = await this.#executor.run(batchKey, {
        ...hooks,
        admit: this.admitting(hooks.admit),
        applied: (operation, receipt, key) => this.#settleAutomatic(operation, receipt, key),
      });
    } catch (error) {
      const batch = this.#journal.readBatch(batchKey);
      if (
        batch?.operations.every(
          (op) => op.remote === 'applied' && (op.localPhase !== 'pending' || deliveredByReturn(op)),
        )
      ) {
        this.#log.warn(
          { err: asError(error), batchKey },
          'a folder sync batch failed after every operation was applied; its result was taken from the journal',
        );
        handOver(batch);
        this.holdOutcomeChecking();
        return { kind: 'applied', receipts: receiptsOf(batch) };
      }
      if (batch !== null && hooks.acceptOutcome) handOver(batch);
      this.#recoveryOwed = true;
      this.#reflectPendingOutcomes();
      this.#scheduleRetry();
      throw nothingCommitted(batch) ? beforeCreateSent(error) : error;
    }
    if (result.kind === 'completed') {
      handOver(result.batch);
      await this.#acknowledgeDecided(batchKey);
      return { kind: 'applied', receipts: receiptsOf(result.batch) };
    }
    const { cause, sealed } = result;
    if (!sealed) {
      if (hooks.acceptOutcome) handOver(result.batch);
      this.#recoveryOwed = true;
      this.#reflectPendingOutcomes();
      this.#scheduleRetry();
      if (cause.kind === 'held')
        throw new FolderSyncNotReadyError('held', {
          beforeSend: result.batch.operations.every((op) => op.remote === 'unsent'),
        });
      const unknown = new FolderSyncOutcomeUnknownError({ stop: cause });
      throw nothingCommitted(result.batch) ? beforeCreateSent(unknown) : unknown;
    }
    const batch = this.#journal.readBatch(batchKey) ?? result.batch;
    const receipts = receiptsOf(batch);
    const refused = batch.operations.find(
      (op) =>
        op.remote === 'refused' &&
        (op.refusalReason !== 'batch_sealed' ||
          (cause.kind === 'refused' &&
            op.kind === 'document_create' &&
            op.operationId === cause.operationId &&
            op.refusalReason === cause.reason)),
    );
    const reported = refused?.refusalReason ?? null;
    const reason = FOLDER_SYNC_OPERATION_REFUSAL_REASONS.find((known) => known === reported);
    const returned: AutomaticResult | null =
      refused !== undefined && reason !== undefined
        ? {
            kind: 'refused',
            operationId: refused.operationId,
            reason,
            receipts,
          }
        : batch.operations.every((op) => op.remote === 'applied')
          ? { kind: 'applied', receipts }
          : null;
    if (returned !== null || hooks.acceptOutcome) handOver(batch, returned);
    await this.#acknowledgeDecided(batchKey);
    if (hooks.settled !== undefined) {
      for (const op of batch.operations)
        if (op.receipt !== null) await hooks.settled(op, op.receipt);
    }
    if (refused !== undefined && reported !== null && reason === undefined) {
      this.#log.error(
        { batchKey, operationId: refused.operationId, reason: reported },
        'the cloud refused a folder sync operation for a reason this version does not know; folder sync stays paused until an update',
      );
      this.#requireUpdate('refusal-reason');
      throw new FolderSyncUnknownRefusalError(refused.operationId, reported, receipts);
    }
    if (returned !== null) return returned;
    this.operationStopped(cause);
    if (cause.kind === 'held') throw cause.error;
    const failed = new FolderSyncOperationFailedError(
      `the folder sync operation did not apply (${cause.kind})`,
      cause,
    );
    throw nothingCommitted(batch) ? beforeCreateSent(failed) : failed;
  }

  async #acknowledgeDecided(batchKey: string): Promise<void> {
    let acknowledged = false;
    try {
      acknowledged = await this.#executor.acknowledge(batchKey);
    } catch (error) {
      if (!(error instanceof DaemonAuthenticationError)) throw error;
    } finally {
      if (!acknowledged) this.holdOutcomeChecking();
    }
  }

  async #settleAutomatic(
    operation: JournalOperation,
    receipt: FolderSyncReceipt,
    batchKey: string,
  ): Promise<LocalPhase> {
    if (isPageOverTextSibling(operation.kind, receipt))
      return this.#settlePageOverTextSibling(operation, receipt, batchKey);
    return ASSET_OPERATION_KINDS.has(operation.kind) ? 'not-required' : 'pending';
  }

  async #recoverAutomatic(
    operation: JournalOperation,
    receipt: FolderSyncReceipt,
    batchKey: string,
  ): Promise<LocalPhase> {
    if (isPageOverTextSibling(operation.kind, receipt))
      return this.#settlePageOverTextSibling(operation, receipt, batchKey);
    return (await this.#automaticPhases?.(operation, receipt, batchKey)) ?? 'retained';
  }

  async #settlePageOverTextSibling(
    operation: JournalOperation,
    receipt: FolderSyncReceipt,
    batchKey: string,
  ): Promise<LocalPhase> {
    const phase = await this.#automaticPhases?.(operation, receipt, batchKey);
    if (phase !== 'done') throw new FolderSyncOutcomeUnknownError();
    return phase;
  }

  operationStopped(cause: StopCause): void {
    if (cause.kind === 'not-supported') this.#holdNotSupported(cause.operations);
    else if (cause.kind === 'client-outdated') this.#requireUpdate('client-outdated');
  }

  holdOutcomeChecking(): void {
    this.#recoveryOwed = true;
    this.#scheduleRetry();
    this.#reflectPendingOutcomes();
  }

  raiseInterrupted(detail: Record<string, string | number | boolean>): void {
    this.#gate.raise('batch-interrupted', holdDetail(detail));
  }

  async #tick(): Promise<void> {
    if (this.#halted !== null) return;
    if (this.#ticking !== null) return this.#ticking;
    if (!this.#retryBackoff.admit()) {
      this.#scheduleRetry();
      return;
    }
    const probing = this.#retryBackoff.remainingMs > 0;
    this.#ticking = Promise.resolve().then(async () => {
      try {
        const throttledMs = this.#negotiationNotBefore - Date.now();
        if (throttledMs > 0) {
          if (probing) this.#retryBackoff.nothingSent();
          if (!this.#stopped && this.#halted === null && this.#retryTimer === null)
            this.#armRetry(throttledMs);
          return;
        }
        if (!this.#negotiated) {
          const negotiated = await this.#negotiate();
          if (negotiated !== 'ready') {
            this.#retryBackoff.failed();
            this.#scheduleRetry();
            return;
          }
          this.#retryBackoff.succeeded();
        }
        if (this.#recoveryOwed || this.#hasUnresolved()) {
          const release = await this.#acquireUnlessParked(() => this.#slot.acquire()).catch(
            (error: unknown) => {
              if (isSafetyRefusal(error)) return null;
              throw error;
            },
          );
          if (release === null) {
            if (probing) this.#retryBackoff.nothingSent();
            this.#scheduleRetry();
            return;
          }
          try {
            if (this.#stopped) return;
            if (!probing && !this.#retryBackoff.admit()) {
              this.#scheduleRetry();
              return;
            }
            await this.#recover();
          } finally {
            release();
          }
        }
        if (this.#hasUnresolved() || this.#recoveryOwed) this.#scheduleRetry();
        else {
          this.#retryBackoff.succeeded();
          this.#retryIndex = 0;
        }
      } catch (error) {
        if (error instanceof DaemonAuthenticationError) {
          this.#retryBackoff.failed();
          this.#scheduleRetry();
          return;
        }
        this.#log.error({ err: asError(error) }, 'folder sync negotiation or recovery failed');
        this.#scheduleRetry();
      } finally {
        this.#ticking = null;
      }
    });
    return this.#ticking;
  }

  async #negotiate(): Promise<'ready' | 'held' | 'unreachable'> {
    let capabilities: Awaited<ReturnType<FolderSyncApi['capabilities']>>;
    try {
      capabilities = await this.#api.capabilities();
    } catch (error) {
      if (error instanceof DaemonAuthenticationError) throw error;
      return this.#negotiationFailed(failureOf(error), 'capabilities');
    }
    if (capabilities.protocol !== FOLDER_SYNC_PROTOCOL) {
      this.#holdUpgrade({ cause: 'protocol' });
      return 'held';
    }
    const offered = new Set<string>(capabilities.operations);
    const missing = OPERATION_VARIANTS.filter((variant) => !offered.has(variant));
    if (missing.length > 0) {
      this.#holdUpgrade({
        cause: 'variants-missing',
        missing: missing.map(earlierSpelledFolderSyncOperationKind).join(','),
      });
      return 'held';
    }
    this.#variants = OPERATION_VARIANTS.filter((variant) => offered.has(variant));
    const registered = await this.#registerBinding();
    if (registered !== 'ready') return registered;
    if (this.#halted !== null) return 'held';
    this.#negotiated = true;
    this.#clearOwned(
      'protocol-upgrade-required',
      (detail) => detail.source === 'folder-sync' && detail.cause !== 'batch-status',
    );
    this.#clearOwned(
      'access-unavailable',
      (detail) =>
        detail.cause === FOLDER_SYNC_UNREGISTERED_CAUSE || detail.cause === 'folder-sync-forbidden',
    );
    this.#clearOwned(
      'state-repair-needed',
      (detail) => detail.cause === 'binding-not-current' || detail.cause === 'replacement-conflict',
    );
    this.#log.info(
      { bindingId: this.#identity.current?.bindingId ?? null },
      'folder sync negotiated conditional operations with the cloud',
    );
    this.#onNegotiated();
    return 'ready';
  }

  async #registerBinding(): Promise<'ready' | 'held' | 'unreachable'> {
    const stored = this.#journal.readBinding();
    const clientBindingId = this.#journal.ensureClientBindingId();
    try {
      if (stored?.replaces !== undefined && stored.replaces !== null)
        return await this.#follow(stored.replaces, stored.identity !== null, clientBindingId);
      const binding = await this.#api.registerBinding(clientBindingId);
      if (binding.status === 'revoked') {
        this.#halt('binding-revoked');
        this.#gate.raise('state-repair-needed', { cause: 'binding-revoked' });
        return 'held';
      }
      if (binding.status !== 'active') return this.#holdBindingStatus(binding);
      return this.#adopt({ bindingId: binding.id, incarnationId: binding.incarnationId });
    } catch (error) {
      if (error instanceof DaemonAuthenticationError) throw error;
      const failure = failureOf(error);
      this.#rebindFrom = null;
      if (failure?.kind === 'refused' && failure.reason === 'binding_revoked') {
        this.#halt('binding-revoked');
        this.#gate.raise('state-repair-needed', { cause: 'binding-revoked' });
        return 'held';
      }
      if (failure?.kind === 'refused' && failure.reason === 'replacement_conflict') {
        this.#gate.raise('state-repair-needed', { cause: 'replacement-conflict' });
        return 'held';
      }
      return this.#negotiationFailed(failure, 'binding');
    }
  }

  async #follow(
    followed: PendingReplacement,
    registeredBefore: boolean,
    clientBindingId: string,
  ): Promise<'ready' | 'held'> {
    if (registeredBefore) {
      const own = await this.#ownRegistration(clientBindingId);
      if (own !== null) return own;
    }
    try {
      return await this.#replace(followed);
    } catch (error) {
      const failure = failureOf(error);
      if (
        registeredBefore ||
        failure?.kind !== 'refused' ||
        failure.reason !== 'replacement_conflict'
      )
        throw error;
    }
    const own = await this.#ownRegistration(this.#journal.ensureClientBindingId());
    if (own !== null) return own;
    return await this.#replace(followed);
  }

  async #replace(followed: PendingReplacement): Promise<'ready' | 'held'> {
    const replacement = await this.#api.replaceBinding(
      followed,
      this.#journal.ensureClientBindingId(),
    );
    if (replacement.sealedBatch != null)
      await this.#replacedBatches
        ?.record(followed, replacement.sealedBatch)
        .catch((error: unknown) => {
          this.#log.warn(
            { err: asError(error) },
            'the outcomes of the batch the replacement sealed could not be recorded',
          );
        });
    if (replacement.binding.status !== 'active')
      return this.#holdBindingStatus(replacement.binding);
    return this.#adopt({
      bindingId: replacement.binding.id,
      incarnationId: replacement.binding.incarnationId,
    });
  }

  async #ownRegistration(clientBindingId: string): Promise<'ready' | 'held' | null> {
    try {
      const binding = await this.#api.registerBinding(clientBindingId);
      if (binding.status === 'active')
        return this.#adopt({ bindingId: binding.id, incarnationId: binding.incarnationId });
      if (binding.status !== 'revoked') return this.#holdBindingStatus(binding);
    } catch (error) {
      const failure = failureOf(error);
      if (failure?.kind !== 'refused' || failure.reason !== 'binding_revoked') throw error;
    }
    this.#log.info(
      {},
      'this folder synced with the cloud before under a registration that was since replaced; it registers again in place of the folder it follows',
    );
    this.#journal.forgetIdentity();
    return null;
  }

  #adopt(identity: FolderSyncBindingIdentity): 'ready' | 'held' {
    const refused = this.#rebindFrom;
    this.#rebindFrom = null;
    if (refused !== null && identityHeaderValue(identity) === refused) {
      this.#log.error(
        { bindingId: identity.bindingId },
        'the cloud registered the same folder sync binding it had just refused; folder sync stays paused',
      );
      this.#halt('binding-not-current');
      this.#gate.raise('state-repair-needed', { cause: 'binding-not-current' });
      return 'held';
    }
    this.#journal.writeIdentity(identity);
    this.#identity.set(identity);
    return 'ready';
  }

  #negotiationFailed(
    failure: FolderSyncFailure | null,
    step: 'capabilities' | 'binding',
  ): 'held' | 'unreachable' {
    if (
      (failure?.kind === 'refused' || failure?.kind === 'unavailable') &&
      failure.retryAfterMs !== null
    ) {
      this.#negotiationNotBefore = Date.now() + failure.retryAfterMs;
      this.#retryAfter(failure.retryAfterMs);
    }
    switch (failure?.kind) {
      case 'refused':
      case 'missing':
      case 'identity-refused':
        this.#log.warn(
          { step, failure },
          'the cloud refused folder sync negotiation; it is checked again',
        );
        return this.#waitForRegistration();
      case 'unreachable':
      case 'unavailable':
      case undefined:
        return this.#waitForRegistration();
      case 'forbidden': {
        const detail = {
          cause: 'folder-sync-forbidden',
          ...(failure.requiresEditAccess ? { requiresEditAccess: true } : {}),
        };
        if (!this.#gate.reviseHold('access-unavailable', detail))
          this.#gate.raise('access-unavailable', detail);
        return 'held';
      }
      case 'client-outdated':
        this.#requireUpdate('client-outdated');
        return 'held';
      case 'not-supported':
        this.#holdNotSupported(failure.operations);
        return 'held';
      case 'route-missing':
      case 'malformed':
      case 'invalid':
        this.#holdUpgrade({ cause: step });
        return 'held';
    }
  }

  #waitForRegistration(): 'unreachable' {
    if (this.#identity.current === null && !this.#gate.has('access-unavailable'))
      this.#gate.raise('access-unavailable', { cause: FOLDER_SYNC_UNREGISTERED_CAUSE });
    return 'unreachable';
  }

  #requireUpdate(cause: string): void {
    if (this.#halted === null)
      this.#log.warn(
        { cause },
        'the cloud requires a newer folder sync client; folder sync stays paused',
      );
    this.#halt('client-outdated');
    this.#holdUpgrade({ cause: 'client-outdated', refusal: cause });
    this.#clearOwned(
      'access-unavailable',
      (detail) => detail.cause === FOLDER_SYNC_UNREGISTERED_CAUSE,
    );
    this.#statusChanged();
  }

  #halt(reason: 'client-outdated' | 'binding-revoked' | 'binding-not-current'): void {
    this.#halted = reason;
    this.#negotiated = false;
    this.#clearRetry();
    this.#onIdentityRefused();
  }

  #holdNotSupported(operations: readonly FolderSyncOperationKind[]): void {
    this.#negotiated = false;
    this.#holdUpgrade({
      cause: 'variants-missing',
      missing:
        operations.length === 0
          ? 'folder-sync'
          : operations.map(earlierSpelledFolderSyncOperationKind).join(','),
    });
    this.#scheduleRetry();
  }

  #holdUpgrade(detail: Record<string, string>): void {
    this.#gate.reviseHold('access-unavailable', { cause: 'folder-sync-forbidden' });
    this.#gate.raise('protocol-upgrade-required', { ...detail, source: 'folder-sync' });
  }

  #holdBindingStatus(binding: { readonly id: string; readonly status: string }): 'held' {
    this.#holdUpgrade({ cause: 'binding-status' });
    const logged = `${binding.id} ${binding.status}`;
    if (!this.#bindingStatusesLogged.has(logged)) {
      this.#bindingStatusesLogged.add(logged);
      this.#log.error(
        { bindingId: binding.id, status: binding.status },
        'the cloud answered with a folder sync binding status this version cannot sync under; folder sync stays paused',
      );
    }
    return 'held';
  }

  #clearOwned(kind: SafetyHoldKind, owned: (detail: SafetyHoldDetail) => boolean): void {
    for (const hold of this.#gate.causes(kind))
      if (owned(hold.detail)) this.#gate.clearCause(kind, hold.detail);
  }

  async #recover(): Promise<void> {
    this.#cloudRequestFailed = false;
    this.#cloudAnswered = false;
    await this.#recoverPending();
    if (this.#cloudRequestFailed) this.#retryBackoff.failed();
    else if (this.#cloudAnswered || (!this.#hasUnresolved() && !this.#recoveryOwed))
      this.#retryBackoff.succeeded();
    else this.#retryBackoff.nothingSent();
  }

  async #recoverPending(): Promise<void> {
    const pending = this.#journal.unacknowledged();
    if (pending.length === 0) {
      this.#recoveryOwed = false;
      if (this.#gate.has('outcome-checking')) this.#reflectPendingOutcomes();
      return;
    }
    if (Date.now() < this.#retryNotBefore) return;
    await withSpan(
      'daemon.folder_sync.recover',
      { attributes: { 'recover.batches': pending.length } },
      async (span) => {
        const recovered = await this.#recoverBatches(pending);
        span.setAttributes({
          'recover.unresolved': this.#recoveryOwed,
          'recover.completed_reviews': recovered,
        });
      },
    );
  }

  async #recoverBatches(pending: readonly JournalBatch[]): Promise<number> {
    let unresolved = false;
    const recovered: string[] = [];
    for (const batch of pending) {
      const applied =
        batch.origin === 'approved'
          ? this.#approvedPhases
          : batch.origin === 'automatic'
            ? (operation: JournalOperation, receipt: FolderSyncReceipt, batchKey: string) =>
                this.#recoverAutomatic(operation, receipt, batchKey)
            : undefined;
      let result: 'resolved' | 'unresolved';
      try {
        result = (await this.#statusKnown(batch))
          ? await this.#executor.recover(batch.batchKey, applied)
          : 'unresolved';
      } catch (error) {
        if (error instanceof DaemonAuthenticationError) throw error;
        this.#log.warn(
          { batchKey: batch.batchKey, err: asError(error) },
          'recovering a folder sync batch failed',
        );
        result = 'unresolved';
      }
      const after = this.#journal.readBatch(batch.batchKey);
      if (
        after !== null &&
        after.origin === 'approved' &&
        (after.state === 'terminal' || after.state === 'acknowledged') &&
        (this.#crashedApproved.has(after.batchKey) ||
          after.interrupted ||
          after.operations.some((op) => op.remote !== 'applied'))
      ) {
        this.#crashedApproved.delete(after.batchKey);
        const allApplied = after.operations.every((op) => op.remote === 'applied');
        const localDone = after.operations.every((op) => op.localPhase !== 'pending');
        if (!allApplied) {
          if (countOutcomes(after.operations).notAttempted < after.operations.length)
            this.#gate.raise('batch-interrupted', { cause: 'recovered' });
        } else if (localDone && after.state === 'acknowledged') recovered.push(after.reviewId);
        else this.#gate.raise('batch-interrupted', { cause: 'restart' });
      }
      if (result === 'unresolved') unresolved = true;
    }
    this.#recoveryOwed = unresolved;
    this.#reflectPendingOutcomes();
    for (const reviewId of recovered) this.#onApprovedRecovered(reviewId);
    return recovered.length;
  }

  async #statusKnown(batch: JournalBatch): Promise<boolean> {
    if (!this.#batchesWithUnknownStatus.has(batch.batchKey)) return true;
    if (!(await this.#executor.recheckForRecovery(batch))) return false;
    this.#batchesWithUnknownStatus.delete(batch.batchKey);
    return true;
  }

  #hasUnresolved(): boolean {
    return this.#journal
      .unacknowledged()
      .some(
        (batch) =>
          batch.state !== 'terminal' ||
          this.#batchesWithUnknownStatus.has(batch.batchKey) ||
          batch.operations.some((op) => op.remote === 'sent'),
      );
  }

  #hasCurrentSentWrite(batch: JournalBatch): boolean {
    const identity = this.#identity.current;
    return (
      identity !== null &&
      batch.identity.bindingId === identity.bindingId &&
      batch.identity.incarnationId === identity.incarnationId &&
      batch.operations.some((op) => op.remote === 'sent')
    );
  }

  #reflectPendingOutcomes(batches = this.#journal.unacknowledged()): void {
    const pending = this.#journal.status().pendingOutcomeCount;
    const registrations = batches.filter((batch) => batch.state === 'intent').length;
    const settlementOwed = batches.some((batch) =>
      batch.operations.some(
        (op) => op.remote === 'applied' && op.localPhase === 'pending' && !settlementSendsDraft(op),
      ),
    );
    for (const key of this.#batchesNeedingEditAccess) {
      if (!batches.some((batch) => batch.batchKey === key && this.#hasCurrentSentWrite(batch)))
        this.#batchesNeedingEditAccess.delete(key);
    }
    for (const key of this.#batchesWithUnknownStatus) {
      if (!batches.some((batch) => batch.batchKey === key))
        this.#batchesWithUnknownStatus.delete(key);
    }
    if (registrations === 0)
      this.#clearOwned(
        'protocol-upgrade-required',
        (detail) => detail.source === 'folder-sync' && detail.cause === 'registration',
      );
    if (this.#batchesWithUnknownStatus.size === 0)
      this.#clearOwned(
        'protocol-upgrade-required',
        (detail) => detail.source === 'folder-sync' && detail.cause === 'batch-status',
      );
    if (pending > 0 || registrations > 0 || settlementOwed) {
      const pendingDetail = {
        pending,
        ...(this.#batchesNeedingEditAccess.size > 0
          ? { [FOLDER_SYNC_OUTCOME_EDIT_ACCESS_KEY]: true }
          : {}),
      };
      const detail: SafetyHoldDetail =
        registrations > 0
          ? ({
              ...pendingDetail,
              registrations,
              cause: 'batch-registration',
            } satisfies FolderSyncRegistrationDetail)
          : pendingDetail;
      if (this.#gate.has('outcome-checking')) this.#gate.reviseHold('outcome-checking', detail);
      else this.#gate.raise('outcome-checking', detail);
    } else if (this.#gate.has('outcome-checking')) this.#gate.clear('outcome-checking');
    this.#statusChanged();
  }

  #readStoredIdentity(): FolderSyncBindingIdentity | null {
    try {
      const stored = this.#journal.readBinding();
      return stored === null || stored.replaces !== null ? null : stored.identity;
    } catch (error) {
      this.#log.error({ err: asError(error) }, 'the folder sync binding record could not be read');
      this.#gate.raise('state-repair-needed', { cause: 'folder-sync-journal' });
      return null;
    }
  }

  #scheduleRetry(): void {
    if (this.#stopped || this.#halted !== null || this.#retryTimer !== null) return;
    const backoffMs =
      this.#retryDelaysMs[Math.min(this.#retryIndex, this.#retryDelaysMs.length - 1)] ?? 60_000;
    this.#retryIndex += 1;
    this.#armRetry(
      Math.max(backoffMs, this.#retryNotBefore - Date.now(), this.#retryBackoff.admitsInMs),
    );
  }

  #retryAfter(delayMs: number): void {
    const notBefore = Date.now() + delayMs;
    if (notBefore <= this.#retryNotBefore) return;
    this.#retryNotBefore = notBefore;
    if (this.#retryTimer === null || this.#retryDueAt >= notBefore) return;
    this.#clearRetry();
    this.#armRetry(delayMs);
  }

  #armRetry(delayMs: number): void {
    this.#retryDueAt = Date.now() + delayMs;
    this.#retryTimer = setTimeout(
      () => {
        this.#retryTimer = null;
        void this.#tick();
      },
      Math.min(delayMs, MAX_TIMER_DELAY_MS),
    );
    this.#retryTimer.unref?.();
  }

  #clearRetry(): void {
    if (this.#retryTimer !== null) clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
  }

  #statusChanged(): void {
    if (this.#stopped || this.#statusTimer !== null) return;
    this.#statusTimer = setTimeout(() => {
      this.#statusTimer = null;
      if (!this.#stopped) this.#onStatus();
    }, STATUS_THROTTLE_MS);
    this.#statusTimer.unref?.();
  }
}
