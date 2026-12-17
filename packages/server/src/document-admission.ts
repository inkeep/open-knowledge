import { LIFECYCLE_ROOT, LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type * as Y from 'yjs';
import { documentPathOfRoom } from './room-name.ts';
import { getLogger } from './runtime-logger.ts';
import { foldAssetName } from './storage/asset-naming-policy.ts';
import type { DocId } from './storage/doc-id.ts';
import type {
  CollaborationPersistence,
  DocRegistry,
  DocumentLineage,
  DocumentSettlementFailure,
  DocumentSettlementSink,
} from './storage/providers.ts';
import { hasUnresolvedUpdates, updateIsRepresented } from './update-representation.ts';

const log = getLogger('document-admission');

export const BRAIN_DOCUMENT_DRAIN_TIMEOUT_MS = 5_000;

export type AdmissionKey = `doc:${string}` | `ns:${string}`;

export type AdmissionPurpose = 'mutation' | 'load' | 'unload';

export type AdmissionRefusalReason =
  | 'busy'
  | 'dirty'
  | 'recovery-required'
  | 'resident-changed'
  | 'unavailable';

export type BridgeSettlementState =
  | 'attaching'
  | 'clean'
  | 'dirty'
  | 'deferred'
  | 'failed'
  | 'not-applicable';

export class DocumentAdmissionRefusedError extends Error {
  override readonly name = 'DocumentAdmissionRefusedError' as const;
  readonly reason: AdmissionRefusalReason;

  constructor(reason: AdmissionRefusalReason, message?: string) {
    super(message ?? `Document admission refused: ${reason}`);
    this.reason = reason;
  }
}

export class StaleDocumentLoadError extends Error {
  override readonly name = 'StaleDocumentLoadError' as const;
  readonly reason = COLLABORATION_REJECTION.temporarilyUnavailable;

  constructor() {
    super('The document load completed for an earlier lifetime of this name.');
  }
}

export class RebuildBusyError extends Error {
  override readonly name = 'RebuildBusyError' as const;
  readonly reason = COLLABORATION_REJECTION.temporarilyUnavailable;

  constructor(documentName: string) {
    super(`Another large document is loading, so "${documentName}" cannot open yet.`);
  }
}

export function isDocumentSettlingLoadError(
  error: unknown,
): error is StaleDocumentLoadError | RebuildBusyError {
  return error instanceof StaleDocumentLoadError || error instanceof RebuildBusyError;
}

function documentAdmissionKey(docId: string): AdmissionKey {
  return `doc:${docId}`;
}

export function namespaceAdmissionKey(path: string): AdmissionKey {
  return `ns:${foldAssetName(path)}`;
}

export interface AdmissionOwner {
  readonly id: number;
  readonly mode: 'shared' | 'exclusive';
  readonly purpose: AdmissionPurpose | 'conditional';
  readonly keys: readonly AdmissionKey[];
  readonly released: boolean;
  covers(key: AdmissionKey): boolean;
  track(task: Promise<unknown>): void;
  finish(): Promise<void>;
}

export type DocumentWitnessResult =
  | {
      readonly ok: true;
      readonly witness: {
        readonly docId: DocId;
        readonly epoch: string | undefined;
        readonly residentInstance: number | undefined;
        readonly generation: number;
        readonly bridge: BridgeSettlementState;
        readonly pendingTasks: number;
        readonly head: { readonly epoch: string; readonly seq: number } | undefined;
        readonly persistence: 'settled';
      };
    }
  | { readonly ok: false; readonly reason: AdmissionRefusalReason; readonly docId: DocId };

interface BridgeSettlementReader {
  state(document: Y.Doc): BridgeSettlementState;
  clearFailure(document: Y.Doc): boolean;
}

export interface AdmissionTimers {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface DocumentAdmissionOptions {
  readonly registry: Pick<DocRegistry, 'idForPath' | 'pathForId' | 'list' | 'currentEpochForPath'>;
  readonly persistence?: Pick<
    CollaborationPersistence,
    'settleDocument' | 'segmentRefusing' | 'reconcileResident'
  >;
  readonly bridge?: BridgeSettlementReader;
  readonly timers?: AdmissionTimers;
  readonly exclusiveDeadlineMs?: number;
  readonly admissionWaitMs?: number;
  readonly recoveryDelaysMs?: readonly number[];
}

interface ExclusiveClaim {
  readonly owner: Owner;
  phase: 'closing' | 'held';
}

interface KeyState {
  readonly shared: Set<Owner>;
  holder: ExclusiveClaim | undefined;
  readonly queue: ExclusiveClaim[];
  readonly tasks: Set<Promise<unknown>>;
  readonly listeners: Set<() => void>;
}

interface ResidentRecord {
  readonly document: Y.Doc;
  readonly instanceId: number;
  readonly name: string | undefined;
  readonly lineage: DocumentLineage;
  durableSeq: number;
  readonly unrepresented: Set<number>;
  uncovered: number;
  readonly detach: () => void;
}

interface CapturedFrameUpdate {
  readonly lineage: DocumentLineage;
  readonly seq: number;
  readonly update: Uint8Array;
}

interface FrameRecord {
  readonly owner: AdmissionOwner;
  readonly document: Y.Doc;
  readonly captured: CapturedFrameUpdate[];
}

interface RecoveryState {
  readonly cause: DocumentSettlementFailure;
  readonly lineage: DocumentLineage;
  attempts: number;
  timer: unknown;
  running: boolean;
  rerun: boolean;
  stuck: boolean;
}

export interface DocumentRecoveryStatus {
  readonly cause: DocumentSettlementFailure;
  readonly attempts: number;
  readonly stuck: boolean;
}

const DEFAULT_EXCLUSIVE_DEADLINE_MS = 10_000;
const DEFAULT_ADMISSION_WAIT_MS = 30_000;
const RECOVERY_SETTLE_MS = 5_000;
const DEFAULT_RECOVERY_DELAYS_MS = [0, 1_000, 5_000, 30_000];

const defaultTimers: AdmissionTimers = {
  setTimeout(run, ms) {
    const handle = setTimeout(run, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

class Owner implements AdmissionOwner {
  readonly id: number;
  readonly mode: 'shared' | 'exclusive';
  readonly purpose: AdmissionPurpose | 'conditional';
  readonly keys: readonly AdmissionKey[];
  readonly tasks = new Set<Promise<unknown>>();
  readonly keySet: ReadonlySet<AdmissionKey>;
  released = false;
  private readonly release: (owner: Owner) => void;
  private finishing: Promise<void> | undefined;

  constructor(
    id: number,
    mode: 'shared' | 'exclusive',
    purpose: AdmissionPurpose | 'conditional',
    keys: readonly AdmissionKey[],
    release: (owner: Owner) => void,
  ) {
    this.id = id;
    this.mode = mode;
    this.purpose = purpose;
    this.keys = keys;
    this.release = release;
    this.keySet = new Set(keys);
  }

  covers(key: AdmissionKey): boolean {
    return this.keySet.has(key);
  }

  track(task: Promise<unknown>): void {
    if (this.released) throw new Error('A released admission owner cannot take more work.');
    this.tasks.add(task);
    const done = (): void => {
      this.tasks.delete(task);
    };
    task.then(done, done);
  }

  finish(): Promise<void> {
    this.finishing ??= (async () => {
      await Promise.allSettled(this.tasks);
      this.released = true;
      this.release(this);
    })();
    return this.finishing;
  }
}

function sortedKeys(keys: Iterable<AdmissionKey>): AdmissionKey[] {
  return [...new Set(keys)].sort();
}

export class DocumentAdmission implements DocumentSettlementSink {
  private readonly states = new Map<AdmissionKey, KeyState>();
  private readonly residents = new Map<Y.Doc, ResidentRecord>();
  private readonly current = new Map<DocId, ResidentRecord>();
  private readonly generations = new Map<DocId, number>();
  private generationClock = 0;
  private generationFloor = 0;
  private readonly recovery = new Map<DocId, RecoveryState>();
  private readonly frames = new WeakMap<object, FrameRecord>();
  private readonly deferredFrames = new WeakMap<
    object,
    { readonly document: Y.Doc; readonly keys: readonly AdmissionKey[] }
  >();
  private readonly appliedFrameOwners = new WeakSet<AdmissionOwner>();
  private readonly applying = new Map<Y.Doc, AdmissionOwner>();
  private readonly ownedUnloads = new WeakMap<Y.Doc, AdmissionOwner>();
  private readonly timers: AdmissionTimers;
  private readonly recoveryDelaysMs: readonly number[];
  private nextOwnerId = 1;
  private nextInstanceId = 1;
  private destroyed = false;
  uncoveredIngress = 0;
  private readonly options: DocumentAdmissionOptions;

  constructor(options: DocumentAdmissionOptions) {
    this.options = options;
    this.timers = options.timers ?? defaultTimers;
    this.recoveryDelaysMs = options.recoveryDelaysMs ?? DEFAULT_RECOVERY_DELAYS_MS;
  }

  keysForDocument(docId: DocId | undefined, name: string | undefined): AdmissionKey[] {
    const keys: AdmissionKey[] = [];
    if (docId !== undefined) keys.push(documentAdmissionKey(docId));
    if (name !== undefined) keys.push(namespaceAdmissionKey(name));
    return keys;
  }

  keysForName(name: DocumentPath): AdmissionKey[] {
    return this.keysForDocument(this.options.registry.idForPath(name), name);
  }

  keysForRoom(name: string): AdmissionKey[] {
    return this.keysForDocument(this.idForRoom(name), name);
  }

  keysForResident(document: Y.Doc, name: string): AdmissionKey[] {
    const record = this.residents.get(document);
    if (record) return this.keysForDocument(record.lineage.id, record.name ?? name);
    const stamped = document.getMap(LIFECYCLE_ROOT).get(LINEAGE_DOC_ID_KEY);
    const docId =
      typeof stamped === 'string' && stamped.length > 0 ? (stamped as DocId) : this.idForRoom(name);
    return this.keysForDocument(docId, name);
  }

  private idForRoom(name: string): DocId | undefined {
    const path = documentPathOfRoom(name);
    return path === undefined ? undefined : this.options.registry.idForPath(path);
  }

  keysForSubtree(folder: string): AdmissionKey[] {
    const prefix = `${folder}/`;
    return [
      namespaceAdmissionKey(folder),
      ...this.options.registry
        .list()
        .filter((name) => name.startsWith(prefix))
        .flatMap((name) => this.keysForName(name)),
    ];
  }

  async admit(keys: Iterable<AdmissionKey>, purpose: AdmissionPurpose): Promise<AdmissionOwner> {
    const sorted = sortedKeys(keys);
    await this.waitToEnter(sorted, purpose);
    const owner = new Owner(this.nextOwnerId++, 'shared', purpose, sorted, (released) =>
      this.releaseShared(released),
    );
    for (const key of sorted) this.state(key).shared.add(owner);
    if (purpose === 'mutation') for (const key of sorted) this.bumpKey(key);
    return owner;
  }

  async run<T>(
    keys: Iterable<AdmissionKey>,
    purpose: AdmissionPurpose,
    work: (owner: AdmissionOwner) => Promise<T>,
  ): Promise<T> {
    const owner = await this.admit(keys, purpose);
    try {
      return await work(owner);
    } finally {
      await owner.finish();
    }
  }

  inherit(
    owner: AdmissionOwner | undefined,
    keys: Iterable<AdmissionKey>,
    purpose: AdmissionPurpose,
  ): Promise<AdmissionOwner> | undefined {
    if (owner === undefined) return undefined;
    const needed = sortedKeys(keys);
    if (owner.released || !needed.every((key) => owner.covers(key)))
      throw new DocumentAdmissionRefusedError(
        'resident-changed',
        `An inherited ${owner.mode} admission does not cover the ${purpose} targets it was handed.`,
      );
    return Promise.resolve(borrowed(owner));
  }

  async acquire(
    owner: AdmissionOwner | undefined,
    keys: Iterable<AdmissionKey>,
    purpose: AdmissionPurpose,
  ): Promise<AdmissionOwner> {
    return (await this.inherit(owner, keys, purpose)) ?? (await this.admit(keys, purpose));
  }

  async exclusive<T>(
    keys: Iterable<AdmissionKey>,
    work: (owner: AdmissionOwner) => Promise<T>,
    options: { readonly exclude?: AdmissionOwner; readonly deadlineMs?: number } = {},
  ): Promise<T> {
    const sorted = sortedKeys(keys);
    const owner = new Owner(this.nextOwnerId++, 'exclusive', 'conditional', sorted, () => {});
    const claim: ExclusiveClaim = { owner, phase: 'closing' };
    const touched: KeyState[] = [];
    let expired = false;
    const deadline = this.timers.setTimeout(
      () => {
        expired = true;
        for (const key of sorted) this.notify(key);
      },
      options.deadlineMs ?? this.options.exclusiveDeadlineMs ?? DEFAULT_EXCLUSIVE_DEADLINE_MS,
    );
    const excluded = options.exclude === undefined ? undefined : originOf(options.exclude);
    const quiet = (state: KeyState): boolean =>
      [...state.shared].every((shared) => shared === excluded) &&
      [...state.tasks].every((task) => excluded?.tasks.has(task) === true);
    try {
      for (const key of sorted) {
        const state = this.state(key);
        touched.push(state);
        if (state.holder === undefined) {
          state.holder = claim;
          this.notify(key);
          continue;
        }
        state.queue.push(claim);
        while (state.holder !== claim) {
          if (expired) throw new DocumentAdmissionRefusedError('busy');
          await this.change([key]);
        }
      }
      while (!touched.every(quiet)) {
        if (expired) throw new DocumentAdmissionRefusedError('busy');
        await this.change(sorted);
      }
      this.timers.clearTimeout(deadline);
      claim.phase = 'held';
      for (const key of sorted) this.bumpKey(key);
      try {
        return await work(owner);
      } finally {
        await owner.finish();
      }
    } finally {
      this.timers.clearTimeout(deadline);
      for (const [index, state] of touched.entries()) {
        const key = sorted[index];
        if (state.holder === claim) state.holder = state.queue.shift();
        else {
          const queued = state.queue.indexOf(claim);
          if (queued >= 0) state.queue.splice(queued, 1);
        }
        if (key !== undefined) this.notify(key);
      }
      if (claim.phase === 'held') this.reviewOwnerless(sorted);
    }
  }

  admitUnload(keys: Iterable<AdmissionKey>): Promise<AdmissionOwner> | undefined {
    const sorted = sortedKeys(keys);
    if (sorted.some((key) => this.states.get(key)?.holder?.phase === 'held')) return undefined;
    return this.admit(sorted, 'unload');
  }

  async whenUnheld(keys: Iterable<AdmissionKey>): Promise<void> {
    const sorted = sortedKeys(keys);
    while (sorted.some((key) => this.states.get(key)?.holder?.phase === 'held'))
      await this.change(sorted);
  }

  async whenRecovered(docId: DocId): Promise<void> {
    const key = documentAdmissionKey(docId);
    while (this.recovery.has(docId)) await this.change([key]);
  }

  async settleUnderOwnership(owner: AdmissionOwner, docId: DocId): Promise<void> {
    const key = documentAdmissionKey(docId);
    const holder = this.states.get(key)?.holder;
    if (holder?.phase !== 'held' || holder.owner !== originOf(owner))
      throw new Error('Only the exclusive owner holding a document can settle its witness.');
    const record = this.current.get(docId);
    if (!record || this.recovery.has(docId)) return;
    const bridge = this.options.bridge;
    if (bridge?.state(record.document) === 'failed') bridge.clearFailure(record.document);
    if (record.uncovered === 0 || this.pendingTasks(docId) > 0) return;
    const reconcile = this.options.persistence?.reconcileResident;
    if (!reconcile) return;
    const proving = record.uncovered;
    let result: Awaited<ReturnType<typeof reconcile>>;
    try {
      result = await reconcile(record.document, record.lineage, { applyDurable: true });
    } catch (error) {
      log.warn({ err: error, docId }, 'could not prove an uncovered resident change settled');
      return;
    }
    if (!result.ok || this.current.get(docId) !== record) return;
    record.durableSeq = Math.max(record.durableSeq, result.seq);
    record.uncovered = Math.max(0, record.uncovered - proving);
  }

  recoveryStatus(docId: DocId): DocumentRecoveryStatus | undefined {
    const state = this.recovery.get(docId);
    return state && { cause: state.cause, attempts: state.attempts, stuck: state.stuck };
  }

  retainedState(): { readonly keys: number; readonly generations: number } {
    return { keys: this.states.size, generations: this.generations.size };
  }

  coversResident(document: Y.Doc): boolean {
    const record = this.residents.get(document);
    if (!record) return this.activeOwnersFor(this.residentKeysOf(document)).length > 0;
    return this.activeOwnersFor(this.keysForDocument(record.lineage.id, record.name)).length > 0;
  }

  bindFrame(connection: object, owner: AdmissionOwner, document: Y.Doc): void {
    this.deferredFrames.delete(connection);
    this.frames.set(connection, { owner, document, captured: [] });
  }

  deferFrame(connection: object, document: Y.Doc, keys: readonly AdmissionKey[]): void {
    this.deferredFrames.set(connection, { document, keys });
  }

  async admitCapture(document: Y.Doc, connection: object): Promise<void> {
    await this.admitDeferredFrame(document, connection, () => this.residents.has(document));
  }

  async admitDeferredFrame(
    document: Y.Doc,
    connection: object,
    attached: () => boolean,
  ): Promise<void> {
    const deferred = this.deferredFrames.get(connection);
    if (!deferred || deferred.document !== document || this.frames.has(connection)) return;
    this.deferredFrames.delete(connection);
    const owner = await this.admit(deferred.keys, 'mutation');
    if (!attached()) {
      await owner.finish();
      throw new DocumentAdmissionRefusedError(
        'resident-changed',
        'This connection is attached to a document that is no longer resident.',
      );
    }
    this.bindFrame(connection, owner, document);
  }

  private frameApplying(document: Y.Doc, transaction: Y.Transaction): void {
    const origin = transaction.origin as { source?: unknown; connection?: unknown } | null;
    if (typeof origin !== 'object' || origin === null || origin.source !== 'connection') return;
    const connection = origin.connection;
    if (typeof connection !== 'object' || connection === null) return;
    const frame = this.frames.get(connection);
    if (!frame || frame.document !== document) return;
    this.appliedFrameOwners.add(frame.owner);
    this.applying.set(document, frame.owner);
    queueMicrotask(() => {
      if (this.applying.get(document) === frame.owner) this.applying.delete(document);
    });
  }

  async completeFrame(connection: object): Promise<void> {
    this.deferredFrames.delete(connection);
    const frame = this.frames.get(connection);
    if (!frame) return;
    this.frames.delete(connection);
    try {
      for (const { lineage, seq, update } of frame.captured) {
        if (updateIsRepresented(frame.document, update))
          this.represented(frame.document, lineage, seq);
        else this.failed(frame.document, lineage, 'socket-application-unproven');
      }
    } finally {
      await frame.owner.finish();
    }
  }

  frameOwner(connection: object): AdmissionOwner | undefined {
    return this.frames.get(connection)?.owner;
  }

  async withOwnedUnload<T>(
    document: Y.Doc,
    owner: AdmissionOwner,
    unload: () => Promise<T>,
  ): Promise<T> {
    this.ownedUnloads.set(document, owner);
    try {
      return await unload();
    } finally {
      this.ownedUnloads.delete(document);
    }
  }

  ownedUnloadOf(document: Y.Doc): AdmissionOwner | undefined {
    return this.ownedUnloads.get(document);
  }

  async settleResident(
    document: Y.Doc,
    timeoutMs: number,
    options: { readonly cacheTimeoutMs?: number } = {},
  ): Promise<boolean> {
    const record = this.residents.get(document);
    if (!record) return true;
    const started = Date.now();
    const key = documentAdmissionKey(record.lineage.id);
    let expired = false;
    const deadline = this.timers.setTimeout(() => {
      expired = true;
      this.notify(key);
    }, timeoutMs);
    try {
      while ((this.states.get(key)?.tasks.size ?? 0) > 0 && !expired) await this.change([key]);
    } finally {
      this.timers.clearTimeout(deadline);
    }
    if (expired) return false;
    const remaining = Math.max(0, timeoutMs - (Date.now() - started));
    const cacheTimeoutMs =
      options.cacheTimeoutMs === undefined
        ? undefined
        : Math.max(0, options.cacheTimeoutMs - (Date.now() - started));
    return (
      (await this.options.persistence?.settleDocument?.(
        record.lineage,
        remaining,
        cacheTimeoutMs === undefined ? {} : { cacheTimeoutMs },
      )) ?? true
    );
  }

  forgetResident(document: Y.Doc): void {
    const record = this.residents.get(document);
    if (!record) return;
    record.detach();
    this.residents.delete(document);
    this.applying.delete(document);
    if (this.current.get(record.lineage.id) === record) {
      this.current.delete(record.lineage.id);
      this.endSkippedReplayRecovery(record.lineage);
    }
    this.pruneGeneration(record.lineage.id);
  }

  residentRecord(
    docId: DocId,
  ): { readonly document: Y.Doc; readonly instanceId: number } | undefined {
    const record = this.current.get(docId);
    return record && { document: record.document, instanceId: record.instanceId };
  }

  residentLineage(document: Y.Doc): DocumentLineage | undefined {
    return this.residents.get(document)?.lineage;
  }

  assertResidentLineage(document: Y.Doc, lineage: DocumentLineage): void {
    const record = this.residents.get(document);
    if (record?.lineage.id === lineage.id && record.lineage.epoch === lineage.epoch) return;
    throw new DocumentAdmissionRefusedError(
      'resident-changed',
      'The document changed lifetime before its write was captured.',
    );
  }

  residentMatchesName(document: Y.Doc, name: string): boolean {
    const record = this.residents.get(document);
    const current = this.lineageForName(name);
    if (!record) return current === undefined;
    return current?.id === record.lineage.id && current.epoch === record.lineage.epoch;
  }

  private lineageForName(name: string): DocumentLineage | undefined {
    const path = documentPathOfRoom(name);
    if (path === undefined) return undefined;
    const id = this.options.registry.idForPath(path);
    if (id === undefined) return undefined;
    const epoch = this.options.registry.currentEpochForPath?.(path);
    return epoch === undefined ? undefined : { id, epoch };
  }

  residentsNamed(name: string): Y.Doc[] {
    return [...this.residents.values()]
      .filter((record) => record.name === name)
      .map((record) => record.document);
  }

  isRecovering(docId: DocId): boolean {
    return this.recovery.has(docId);
  }

  generation(docId: DocId): number {
    return this.generations.get(docId) ?? this.generationFloor;
  }

  pendingTasks(docId: DocId): number {
    return this.states.get(documentAdmissionKey(docId))?.tasks.size ?? 0;
  }

  inspect(docId: DocId): DocumentWitnessResult {
    const refuse = (reason: AdmissionRefusalReason): DocumentWitnessResult => ({
      ok: false,
      reason,
      docId,
    });
    if (this.recovery.has(docId)) return refuse('recovery-required');
    const pendingTasks = this.pendingTasks(docId);
    if (pendingTasks > 0) return refuse('busy');
    const persistence = this.options.persistence;
    const record = this.current.get(docId);
    if (!record) {
      const lineage = this.registeredLineage(docId);
      if (lineage && persistence?.segmentRefusing?.(lineage)) return refuse('recovery-required');
      return {
        ok: true,
        witness: {
          docId,
          epoch: undefined,
          residentInstance: undefined,
          generation: this.generation(docId),
          bridge: 'not-applicable',
          pendingTasks,
          head: undefined,
          persistence: 'settled',
        },
      };
    }
    if (persistence?.segmentRefusing?.(record.lineage)) return refuse('recovery-required');
    const bridge = this.options.bridge?.state(record.document) ?? 'not-applicable';
    if (bridge === 'attaching') return refuse('unavailable');
    if (bridge === 'failed') return refuse('recovery-required');
    if (record.unrepresented.size > 0) return refuse('recovery-required');
    if (bridge === 'dirty' || bridge === 'deferred') return refuse('dirty');
    if (hasUnresolvedUpdates(record.document)) return refuse('dirty');
    if (record.uncovered > 0) return refuse('dirty');
    return {
      ok: true,
      witness: {
        docId,
        epoch: record.lineage.epoch,
        residentInstance: record.instanceId,
        generation: this.generation(docId),
        bridge,
        pendingTasks,
        head: { epoch: record.lineage.epoch, seq: record.durableSeq },
        persistence: 'settled',
      },
    };
  }

  async recover(docId: DocId): Promise<boolean> {
    const pending = this.recovery.get(docId);
    if (!pending) return true;
    const record = this.current.get(docId);
    const name = record?.name ?? this.options.registry.pathForId(docId);
    const persistence = this.options.persistence;
    try {
      return await this.exclusive(this.keysForDocument(docId, name), async () => {
        const resident = this.current.get(docId);
        if (!resident || resident.lineage.epoch !== pending.lineage.epoch) {
          await persistence?.settleDocument?.(pending.lineage, RECOVERY_SETTLE_MS, {
            retryParked: true,
          });
          if (persistence?.segmentRefusing?.(pending.lineage)) return false;
          this.recovered(pending);
          return true;
        }
        const reconcile = persistence?.reconcileResident;
        if (!reconcile) return false;
        const result = await reconcile(resident.document, resident.lineage, {
          applyDurable: true,
        });
        if (!result.ok) {
          if (result.reason !== 'lineage-changed') return false;
          this.recovered(pending);
          return true;
        }
        const bridge = this.options.bridge;
        bridge?.clearFailure(resident.document);
        if (bridge?.state(resident.document) === 'attaching') return false;
        resident.durableSeq = Math.max(resident.durableSeq, result.seq);
        resident.unrepresented.clear();
        resident.uncovered = 0;
        this.recovered(pending);
        return true;
      });
    } catch (error) {
      if (error instanceof DocumentAdmissionRefusedError) return false;
      throw error;
    }
  }

  destroy(): void {
    this.destroyed = true;
    for (const state of this.recovery.values())
      if (state.timer !== undefined) this.timers.clearTimeout(state.timer);
    for (const record of this.residents.values()) record.detach();
    this.residents.clear();
    this.current.clear();
    this.applying.clear();
  }

  loaded(document: Y.Doc, lineage: DocumentLineage, seq: number): void {
    this.forgetResident(document);
    const name = (document as { name?: unknown }).name;
    const onUpdate = (): void => {
      this.bump(lineage.id);
      const record = this.residents.get(document);
      if (record && !this.coversResident(document)) {
        record.uncovered += 1;
        this.uncoveredIngress += 1;
        log.debug({ docId: lineage.id }, 'a resident document changed outside any admission');
      }
    };
    const onTransaction = (transaction: Y.Transaction): void =>
      this.frameApplying(document, transaction);
    document.on('update', onUpdate);
    document.on('beforeTransaction', onTransaction);
    const record: ResidentRecord = {
      document,
      instanceId: this.nextInstanceId++,
      name: typeof name === 'string' ? name : undefined,
      lineage,
      durableSeq: seq,
      unrepresented: new Set(),
      uncovered: 0,
      detach: () => {
        document.off('update', onUpdate);
        document.off('beforeTransaction', onTransaction);
      },
    };
    this.residents.set(document, record);
    this.current.set(lineage.id, record);
  }

  captured(
    document: Y.Doc,
    connection: object,
    lineage: DocumentLineage,
    seq: number,
    update: Uint8Array,
  ): void {
    const record = this.recordFor(document, lineage);
    if (record) {
      record.durableSeq = Math.max(record.durableSeq, seq);
      record.unrepresented.add(seq);
    }
    this.bump(lineage.id);
    this.frames.get(connection)?.captured.push({ lineage, seq, update });
  }

  appended(lineage: DocumentLineage, seq: number, representedBy: Y.Doc | undefined): void {
    const record = this.current.get(lineage.id);
    if (!record || record.lineage.epoch !== lineage.epoch) return;
    record.durableSeq = Math.max(record.durableSeq, seq);
    if (representedBy !== record.document) record.unrepresented.add(seq);
  }

  represented(document: Y.Doc, lineage: DocumentLineage, seq: number): void {
    const record = this.recordFor(document, lineage);
    if (!record) return;
    record.durableSeq = Math.max(record.durableSeq, seq);
    record.unrepresented.delete(seq);
  }

  failed(
    document: Y.Doc | undefined,
    lineage: DocumentLineage,
    cause: DocumentSettlementFailure,
  ): void {
    const known = document === undefined ? undefined : this.residents.get(document);
    if (known && (known.lineage.id !== lineage.id || known.lineage.epoch !== lineage.epoch)) return;
    const current = this.current.get(lineage.id);
    if (!known && current && current.lineage.epoch !== lineage.epoch) return;
    if (!known && !current && cause === 'committed-replay-skipped') return;
    log.warn(
      { docId: lineage.id, cause, resident: known !== undefined || current !== undefined },
      'a document change was accepted but not proven settled; the document needs recovery before it accepts more changes',
    );
    this.markRecovery(lineage, cause);
  }

  bridgeFailed(document: Y.Doc): void {
    const record = this.residents.get(document);
    if (record) this.markRecovery(record.lineage, 'bridge-failed');
  }

  task(lineage: DocumentLineage, task: Promise<unknown>): void {
    const record = this.current.get(lineage.id);
    const keys = this.keysForDocument(lineage.id, record?.name);
    const covering = this.activeOwnersFor(keys);
    if (covering.length === 0) {
      this.uncoveredIngress += 1;
      log.debug({ docId: lineage.id }, 'a document persistence task started outside any admission');
    }
    const applying = record && this.applying.get(record.document);
    const triggering =
      applying !== undefined && !applying.released
        ? [applying]
        : covering.filter((owner) => !this.appliedFrameOwners.has(owner));
    for (const owner of triggering) owner.track(task);
    for (const key of keys) this.state(key).tasks.add(task);
    const done = (): void => {
      for (const key of keys) {
        this.states.get(key)?.tasks.delete(task);
        this.notify(key);
      }
    };
    task.then(done, done);
  }

  retainedLanded(lineage: DocumentLineage): void {
    const state = this.recovery.get(lineage.id);
    if (!state) return;
    state.attempts = 0;
    this.scheduleRecovery(lineage.id, true);
  }

  private registeredLineage(docId: DocId): DocumentLineage | undefined {
    const name = this.options.registry.pathForId(docId);
    const epoch =
      name === undefined ? undefined : this.options.registry.currentEpochForPath?.(name);
    return epoch === undefined ? undefined : { id: docId, epoch };
  }

  private recordFor(document: Y.Doc, lineage: DocumentLineage): ResidentRecord | undefined {
    const record = this.residents.get(document);
    return record && record.lineage.id === lineage.id && record.lineage.epoch === lineage.epoch
      ? record
      : undefined;
  }

  private residentKeysOf(document: Y.Doc): AdmissionKey[] {
    const name = (document as { name?: unknown }).name;
    return typeof name === 'string' ? this.keysForResident(document, name) : [];
  }

  private reviewOwnerless(keys: readonly AdmissionKey[]): void {
    for (const key of keys) {
      if (!key.startsWith('doc:')) continue;
      const docId = key.slice('doc:'.length) as DocId;
      const record = this.current.get(docId);
      if (!record || record.unrepresented.size === 0 || this.recovery.has(docId)) continue;
      if (this.activeOwnersFor(this.keysForDocument(docId, record.name)).length > 0) continue;
      log.warn(
        { docId, unrepresented: record.unrepresented.size },
        'an admitted change left durable bytes the resident document does not represent',
      );
      this.markRecovery(record.lineage, 'committed-replay-skipped');
    }
  }

  private markRecovery(lineage: DocumentLineage, cause: DocumentSettlementFailure): void {
    const docId = lineage.id;
    if (this.recovery.has(docId)) return;
    this.recovery.set(docId, {
      cause,
      lineage,
      attempts: 0,
      timer: undefined,
      running: false,
      rerun: false,
      stuck: false,
    });
    this.bump(docId);
    this.scheduleRecovery(docId);
  }

  private endSkippedReplayRecovery(lineage: DocumentLineage): void {
    const pending = this.recovery.get(lineage.id);
    if (
      pending?.cause !== 'committed-replay-skipped' ||
      pending.lineage.epoch !== lineage.epoch ||
      this.options.persistence?.segmentRefusing?.(lineage)
    )
      return;
    this.clearRecovery(pending);
    log.info(
      { docId: lineage.id, cause: pending.cause, attempts: pending.attempts, stuck: pending.stuck },
      'the stale page that skipped a committed change was unloaded, so the document accepts changes again without a repair',
    );
  }

  private recovered(state: RecoveryState): void {
    if (this.clearRecovery(state) && state.stuck)
      log.info(
        { docId: state.lineage.id, cause: state.cause, attempts: state.attempts },
        'a document that could not recover earlier recovered and accepts changes again',
      );
  }

  private clearRecovery(state: RecoveryState): boolean {
    const docId = state.lineage.id;
    if (this.recovery.get(docId) !== state) return false;
    if (state.timer !== undefined) this.timers.clearTimeout(state.timer);
    this.recovery.delete(docId);
    this.bump(docId);
    this.notify(documentAdmissionKey(docId));
    return true;
  }

  private scheduleRecovery(docId: DocId, immediate = false): void {
    const state = this.recovery.get(docId);
    if (!state || this.destroyed) return;
    if (state.running) {
      if (immediate) state.rerun = true;
      return;
    }
    if (state.timer !== undefined) {
      if (!immediate) return;
      this.timers.clearTimeout(state.timer);
      state.timer = undefined;
    }
    const delay = immediate
      ? 0
      : (this.recoveryDelaysMs[Math.min(state.attempts, this.recoveryDelaysMs.length - 1)] ?? 0);
    state.timer = this.timers.setTimeout(() => {
      state.timer = undefined;
      state.running = true;
      state.attempts += 1;
      this.recover(docId)
        .catch((error: unknown) => {
          log.error({ err: error, docId }, 'document recovery failed');
          return false;
        })
        .then((recovered) => {
          state.running = false;
          const rerun = state.rerun;
          state.rerun = false;
          if (recovered || this.recovery.get(docId) !== state) return;
          if (!state.stuck && state.attempts >= this.recoveryDelaysMs.length) {
            state.stuck = true;
            log.error(
              { docId, cause: state.cause, attempts: state.attempts },
              'a document cannot recover an unsettled change yet; it refuses new changes and retries on the slowest recovery cadence',
            );
          }
          this.scheduleRecovery(docId, rerun);
        });
    }, delay);
  }

  private assertNotRecovering(keys: readonly AdmissionKey[]): void {
    for (const key of keys) {
      if (!key.startsWith('doc:')) continue;
      if (this.recovery.has(key.slice('doc:'.length) as DocId))
        throw new DocumentAdmissionRefusedError(
          'recovery-required',
          'This document is recovering an unsettled change and accepts no new changes yet.',
        );
    }
  }

  private async waitToEnter(
    sorted: readonly AdmissionKey[],
    purpose: AdmissionPurpose,
  ): Promise<void> {
    let expired = false;
    let deadline: unknown;
    try {
      for (;;) {
        if (purpose === 'mutation') this.assertNotRecovering(sorted);
        if (sorted.every((key) => this.enterable(key, purpose))) return;
        if (expired) throw this.waitExpired(sorted, purpose);
        if (purpose !== 'unload' && deadline === undefined)
          deadline = this.timers.setTimeout(() => {
            expired = true;
            for (const key of sorted) this.notify(key);
          }, this.options.admissionWaitMs ?? DEFAULT_ADMISSION_WAIT_MS);
        await this.change(sorted);
      }
    } finally {
      if (deadline !== undefined) this.timers.clearTimeout(deadline);
    }
  }

  private waitExpired(
    sorted: readonly AdmissionKey[],
    purpose: AdmissionPurpose,
  ): DocumentAdmissionRefusedError {
    const held = sorted.flatMap((key) => {
      const holder = this.states.get(key)?.holder;
      return holder === undefined ? [] : [{ key, holder }];
    });
    log.warn(
      {
        purpose,
        keys: held.map(({ key }) => (key.startsWith('doc:') ? key : 'ns')),
        holders: held.map(({ holder }) => ({
          purpose: holder.owner.purpose,
          phase: holder.phase,
          pendingTasks: holder.owner.tasks.size,
        })),
      },
      'a document stayed held by other work past the admission bound; the waiting request is refused as busy',
    );
    return new DocumentAdmissionRefusedError(
      'busy',
      'The document is held by other work. Nothing was applied; retry shortly.',
    );
  }

  private enterable(key: AdmissionKey, purpose: AdmissionPurpose): boolean {
    const holder = this.states.get(key)?.holder;
    return holder === undefined || (holder.phase === 'closing' && purpose !== 'mutation');
  }

  private activeOwnersFor(keys: readonly AdmissionKey[]): Owner[] {
    const owners = new Set<Owner>();
    for (const key of keys) {
      const state = this.states.get(key);
      if (!state) continue;
      for (const owner of state.shared) if (!owner.released) owners.add(owner);
      if (state.holder?.phase === 'held' && !state.holder.owner.released)
        owners.add(state.holder.owner);
    }
    return [...owners];
  }

  private releaseShared(owner: Owner): void {
    for (const key of owner.keys) {
      const state = this.states.get(key);
      if (!state) continue;
      state.shared.delete(owner);
      this.notify(key);
    }
    this.reviewOwnerless(owner.keys);
  }

  private bumpKey(key: AdmissionKey): void {
    if (key.startsWith('doc:')) this.bump(key.slice('doc:'.length) as DocId);
  }

  private bump(docId: DocId): void {
    this.generationClock = Math.max(this.generationClock, this.generationFloor) + 1;
    this.generations.set(docId, this.generationClock);
  }

  private pruneGeneration(docId: DocId): void {
    const value = this.generations.get(docId);
    if (value === undefined) return;
    if (this.current.has(docId) || this.recovery.has(docId)) return;
    if (this.states.has(documentAdmissionKey(docId))) return;
    this.generations.delete(docId);
    this.generationFloor = Math.max(this.generationFloor, value);
  }

  private state(key: AdmissionKey): KeyState {
    let state = this.states.get(key);
    if (!state) {
      state = {
        shared: new Set(),
        holder: undefined,
        queue: [],
        tasks: new Set(),
        listeners: new Set(),
      };
      this.states.set(key, state);
    }
    return state;
  }

  private notify(key: AdmissionKey): void {
    const state = this.states.get(key);
    if (!state) return;
    const listeners = [...state.listeners];
    state.listeners.clear();
    for (const listener of listeners) listener();
    this.pruneState(key);
  }

  private pruneState(key: AdmissionKey): void {
    const state = this.states.get(key);
    if (
      !state ||
      state.shared.size > 0 ||
      state.holder !== undefined ||
      state.queue.length > 0 ||
      state.tasks.size > 0 ||
      state.listeners.size > 0
    )
      return;
    this.states.delete(key);
    if (key.startsWith('doc:')) this.pruneGeneration(key.slice('doc:'.length) as DocId);
  }

  private change(keys: readonly AdmissionKey[]): Promise<void> {
    return new Promise((resolve) => {
      const watched = keys.map((key) => [key, this.state(key)] as const);
      const wake = (): void => {
        for (const [key, state] of watched) {
          if (!state.listeners.delete(wake)) continue;
          if (this.states.get(key) === state) this.pruneState(key);
        }
        resolve();
      };
      for (const [, state] of watched) state.listeners.add(wake);
    });
  }
}

const borrowedOrigins = new WeakMap<AdmissionOwner, Owner>();

function originOf(owner: AdmissionOwner): Owner | undefined {
  return owner instanceof Owner ? owner : borrowedOrigins.get(owner);
}

function borrowed(owner: AdmissionOwner): AdmissionOwner {
  const loan: AdmissionOwner = {
    id: owner.id,
    mode: owner.mode,
    purpose: owner.purpose,
    keys: owner.keys,
    get released() {
      return owner.released;
    },
    covers: (key) => owner.covers(key),
    track: (task) => owner.track(task),
    finish: async () => {},
  };
  const origin = originOf(owner);
  if (origin) borrowedOrigins.set(loan, origin);
  return loan;
}
