import { randomUUID } from 'node:crypto';
import { accessSync, constants, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { currentCloudBrainUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import { isSamePath } from '../folder-escape.ts';
import {
  decodeFsIdentity,
  encodeFsIdentity,
  type FsIdentity,
  probeFsIdentity,
  probeRootIdentity,
  sameFolderAtPath,
  sameFsIdentity,
} from '../fs-identity.ts';
import type { DaemonLogger } from '../logger.ts';
import {
  admittedWhileSettling,
  type EffectGate,
  GRANT_PASSABLE_HOLD_KINDS,
  GRANTABLE_EFFECT_KINDS,
  isSafetyHoldKind,
  ROOT_HOLD_KINDS,
  revokedByActivity,
  type SafetyAdmission,
  type SafetyAdmitOptions,
  type SafetyEffectKind,
  type SafetyGrant,
  type SafetyGrantIssue,
  type SafetyGrantRequest,
  type SafetyHold,
  type SafetyHoldDetail,
  type SafetyHoldKind,
  type SafetyPermit,
  type SafetyPhase,
  type SafetyRefusal,
  SafetyRefusedError,
  type SafetyScope,
  type SafetyStatus,
} from './safety-model.ts';
import {
  BINDING_SAFETY_SCHEMA_VERSION,
  type BindingIdentityRecord,
  type BindingSafetyStore,
  type StoredBindingSafety,
} from './safety-store.ts';

export interface BindingSafetyGateConfig {
  readonly store: BindingSafetyStore;
  readonly folder: string;
  readonly identity: BindingIdentityRecord;
  readonly logger: DaemonLogger;
  readonly now?: () => number;
}

export interface RootCommandExpectation {
  readonly bindingId: string;
  readonly generation: number;
}

export type RootCommandRefusalReason =
  | 'stopping'
  | 'wrong-binding'
  | 'stale'
  | 'not-held'
  | 'root-missing'
  | 'root-unreadable'
  | 'identity-changed'
  | 'identity-unknown'
  | 'path-changed'
  | 'persist-failed';

export type RootCommandResult =
  | { readonly ok: true; readonly status: SafetyStatus }
  | {
      readonly ok: false;
      readonly reason: RootCommandRefusalReason;
      readonly message: string;
      readonly status: SafetyStatus;
    };

export type BindingCommandRefusalReason = RootCommandRefusalReason | 'wrong-account';

export type BindingCommandResult =
  | { readonly ok: true; readonly status: SafetyStatus }
  | {
      readonly ok: false;
      readonly reason: BindingCommandRefusalReason;
      readonly message: string;
      readonly status: SafetyStatus;
    };

export type SafetyChangeListener = (status: SafetyStatus, previous: SafetyStatus) => void;

type LocatedRoot =
  | { readonly kind: 'present'; readonly path: string; readonly identity: FsIdentity }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable'; readonly code: string }
  | { readonly kind: 'not-a-directory'; readonly path: string };

function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const { code } = error;
    if (typeof code === 'string') return code;
  }
  return 'UNKNOWN';
}

function parseDetail(raw: string): SafetyHoldDetail | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const detail: Record<string, string | number | boolean | null> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (
        value === null ||
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean'
      )
        detail[key] = value;
    }
    return detail;
  } catch {
    return null;
  }
}

export function locateRoot(folder: string): LocatedRoot {
  let canonical: string;
  try {
    canonical = realpathSync(folder);
  } catch (error) {
    const code = errorCode(error);
    return code === 'ENOENT' || code === 'ENOTDIR'
      ? { kind: 'absent' }
      : { kind: 'unreadable', code };
  }
  const probe = probeRootIdentity(canonical);
  switch (probe.kind) {
    case 'absent':
      return { kind: 'absent' };
    case 'unreadable':
      return { kind: 'unreadable', code: probe.code };
    case 'present':
      return probe.isDirectory
        ? { kind: 'present', path: canonical, identity: probe.identity }
        : { kind: 'not-a-directory', path: canonical };
  }
}

function sameHolds(a: SafetyStatus, b: SafetyStatus): boolean {
  return (
    a.holds.length === b.holds.length &&
    a.holds.every((hold, index) => JSON.stringify(hold) === JSON.stringify(b.holds[index]))
  );
}

export function readableDirectory(path: string): string | null {
  try {
    accessSync(path, constants.R_OK | constants.X_OK);
    return null;
  } catch (error) {
    return errorCode(error);
  }
}

class BatchGrant implements SafetyGrant {
  readonly id = randomUUID();
  readonly generation: number;
  readonly batchKey: string;
  readonly #paths: ReadonlySet<string>;

  constructor(generation: number, batchKey: string, paths: readonly string[]) {
    this.generation = generation;
    this.batchKey = batchKey;
    this.#paths = new Set(paths);
  }

  covers(effect: SafetyEffectKind, scope: SafetyScope): boolean {
    if (!GRANTABLE_EFFECT_KINDS.has(effect)) return false;
    return scope.relPath === undefined || this.#paths.has(scope.relPath);
  }
}

function waitsOutSettling(
  refusal: SafetyRefusal,
  generation: number,
  grant: SafetyGrant | undefined,
): boolean {
  return (
    grant === undefined &&
    refusal.generation === generation &&
    refusal.reason === 'phase' &&
    refusal.phase === 'settling'
  );
}

class GatePermit implements SafetyPermit {
  readonly effect: SafetyEffectKind;
  readonly scope: SafetyScope;
  readonly generation: number;
  readonly #gate: BindingSafetyGate;
  readonly #grant: SafetyGrant | undefined;
  #activity: number;

  constructor(
    gate: BindingSafetyGate,
    effect: SafetyEffectKind,
    scope: SafetyScope,
    generation: number,
    grant: SafetyGrant | undefined,
    activity: number,
  ) {
    this.#gate = gate;
    this.effect = effect;
    this.scope = scope;
    this.generation = generation;
    this.#grant = grant;
    this.#activity = activity;
  }

  recheck(): SafetyRefusal | null {
    return this.#gate.recheckPermit(
      this.effect,
      this.scope,
      this.generation,
      this.#grant,
      this.#activity,
    );
  }

  settlingRefusal(): SafetyRefusal | null {
    const refusal = this.recheck();
    return refusal !== null && waitsOutSettling(refusal, this.generation, this.#grant)
      ? refusal
      : null;
  }

  async readmit(signal: AbortSignal): Promise<boolean> {
    const activity = await this.#gate.readmission(
      this.effect,
      this.scope,
      this.generation,
      this.#grant,
      this.#activity,
      signal,
    );
    if (activity === this.#activity) return false;
    this.#activity = activity;
    return true;
  }

  cross<T>(effect: () => T): T {
    const refusal = this.recheck();
    if (refusal !== null) throw new SafetyRefusedError(refusal);
    return this.#gate.trackInFlight(effect());
  }
}

export class BindingSafetyGate implements EffectGate {
  readonly #store: BindingSafetyStore;
  readonly #folder: string;
  readonly #identity: BindingIdentityRecord;
  readonly #log: DaemonLogger;
  readonly #now: () => number;
  readonly #holds = new Map<SafetyHoldKind, SafetyHold>();
  readonly #causes = new Map<SafetyHoldKind, readonly SafetyHold[]>();
  readonly #listeners = new Set<SafetyChangeListener>();
  readonly #releaseListeners = new Set<() => void>();
  #bindingId: string | null = null;
  #storedPrincipal: string | null = null;
  #rootPath: string;
  #accepted: FsIdentity | null = null;
  #generation = 1;
  #phase: SafetyPhase = 'checking';
  #rescanRequired = false;
  #settling = false;
  #activity = 0;
  #inFlight = 0;
  #deferred = 0;
  #disposed = false;
  #rechecking = false;
  #recheckDeferredMark = 0;
  #releaseOwed = false;
  #startupChecked = false;
  #replacementRestore = false;
  #grant: BatchGrant | null = null;

  private constructor(config: BindingSafetyGateConfig) {
    this.#store = config.store;
    this.#folder = config.folder;
    this.#identity = config.identity;
    this.#log = config.logger;
    this.#now = config.now ?? Date.now;
    this.#rootPath = resolve(config.folder);
  }

  static load(config: BindingSafetyGateConfig): BindingSafetyGate {
    const gate = new BindingSafetyGate(config);
    gate.#loadDurable();
    return gate;
  }

  get rootPath(): string {
    return this.#rootPath;
  }

  get bindingId(): string | null {
    return this.#bindingId;
  }

  get generation(): number {
    return this.#generation;
  }

  get phase(): SafetyPhase {
    return this.#phase;
  }

  get deferredCount(): number {
    return this.#deferred;
  }

  get settling(): boolean {
    return this.#settling;
  }

  get acceptedRootIdentity(): string | null {
    return this.#accepted === null ? null : encodeFsIdentity(this.#accepted);
  }

  coverageRevision(): number {
    try {
      return this.#store.read()?.coverageRevision ?? 0;
    } catch {
      return 0;
    }
  }

  get rechecking(): boolean {
    return this.#rechecking;
  }

  get replacementRestorePending(): boolean {
    return this.#replacementRestore;
  }

  finishReplacementRestore(): void {
    if (!this.#replacementRestore) return;
    if (this.#persist('replacement-restored', (store) => store.writeReplacementRestore(false)))
      this.#replacementRestore = false;
  }

  get status(): SafetyStatus {
    return {
      bindingId: this.#bindingId,
      phase: this.#phase,
      generation: this.#generation,
      holds: [...this.#holds.values()]
        .map((hold) => ({
          ...hold,
          causes: this.#holdCauses(hold.kind).map(({ since, detail }) => ({ since, detail })),
        }))
        .sort((a, b) => a.since - b.since || a.kind.localeCompare(b.kind)),
      rescanRequired: this.#rescanRequired,
    };
  }

  causes(kind: SafetyHoldKind): readonly SafetyHold[] {
    return this.#holdCauses(kind);
  }

  holds(): readonly SafetyHoldKind[] {
    return [...this.#holds.keys()];
  }

  has(kind: SafetyHoldKind): boolean {
    return this.#holds.has(kind);
  }

  isOpen(): boolean {
    return this.#phase === 'ready' && this.#holds.size === 0;
  }

  rootHeld(): boolean {
    for (const kind of ROOT_HOLD_KINDS) if (this.#holds.has(kind)) return true;
    return false;
  }

  onChange(listener: SafetyChangeListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  onRelease(listener: () => void): () => void {
    this.#releaseListeners.add(listener);
    return () => this.#releaseListeners.delete(listener);
  }

  enterSettling(): boolean {
    this.#activity += 1;
    if (this.#settling) return false;
    this.#settling = true;
    if (this.#phase === 'ready')
      this.#mutate(() => {
        this.#phase = 'settling';
      });
    return true;
  }

  finishSettling(): boolean {
    if (!this.#settling) return false;
    this.#settling = false;
    if (this.#phase !== 'settling') return true;
    this.#mutate(() => {
      this.#phase = 'ready';
    });
    return true;
  }

  admit(
    effect: SafetyEffectKind,
    scope: SafetyScope = {},
    options: SafetyAdmitOptions = {},
  ): SafetyAdmission {
    const refusal = this.#refusalFor(effect, options.grant, scope);
    if (refusal !== null) return { kind: 'refused', refusal };
    return {
      kind: 'permit',
      permit: new GatePermit(this, effect, scope, this.#generation, options.grant, this.#activity),
    };
  }

  require(
    effect: SafetyEffectKind,
    scope: SafetyScope = {},
    options: SafetyAdmitOptions = {},
  ): SafetyPermit {
    const admission = this.admit(effect, scope, options);
    if (admission.kind === 'refused') throw new SafetyRefusedError(admission.refusal);
    return admission.permit;
  }

  recheckPermit(
    effect: SafetyEffectKind,
    scope: SafetyScope,
    generation: number,
    grant: SafetyGrant | undefined,
    activity: number = this.#activity,
  ): SafetyRefusal | null {
    const refusal = this.#refusalFor(effect, grant, scope);
    if (refusal !== null) return refusal;
    if (generation !== this.#generation) return this.#refusal('revoked', effect, []);
    if (activity !== this.#activity && revokedByActivity(effect))
      return this.#refusal('revoked', effect, []);
    return null;
  }

  async readmission(
    effect: SafetyEffectKind,
    scope: SafetyScope,
    generation: number,
    grant: SafetyGrant | undefined,
    activity: number,
    signal: AbortSignal,
  ): Promise<number> {
    for (;;) {
      const refusal = this.recheckPermit(effect, scope, generation, grant, activity);
      if (refusal === null) return activity;
      if (waitsOutSettling(refusal, generation, grant)) {
        await this.#nextChange(signal);
        continue;
      }
      if (grant === undefined && refusal.generation === generation && refusal.reason === 'revoked')
        return this.#activity;
      throw new SafetyRefusedError(refusal);
    }
  }

  #nextChange(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const aborted = () => reject(signal.reason);
    const unsubscribe = this.onChange(() => resolve());
    signal.addEventListener('abort', aborted, { once: true });
    return promise.finally(() => {
      unsubscribe();
      signal.removeEventListener('abort', aborted);
    });
  }

  trackInFlight<T>(result: T): T {
    if (!(result instanceof Promise)) return result;
    this.#inFlight += 1;
    return result.finally(() => {
      this.#inFlight -= 1;
      if (this.#inFlight === 0 && this.#phase === 'pausing')
        this.#mutate(() => {
          this.#phase = 'paused';
        });
    }) as T;
  }

  checkRoot(): 'intact' | 'held' {
    if (this.rootHeld()) return 'held';
    const probe = probeFsIdentity(this.#rootPath);
    switch (probe.kind) {
      case 'absent':
        this.raise('root-missing', { cause: 'absent' });
        return 'held';
      case 'unreadable':
        this.raise('root-missing', { cause: 'unreadable', code: probe.code });
        return 'held';
      case 'present':
        if (!probe.isDirectory) {
          this.raise('root-replaced', { cause: 'not-a-directory' });
          return 'held';
        }
        if (
          this.#accepted !== null &&
          !sameFsIdentity(this.#accepted, probe.identity) &&
          !this.#sameRootReplugged(this.#accepted)
        ) {
          this.raise('root-replaced', { cause: 'identity-changed' });
          return 'held';
        }
        return 'intact';
    }
  }

  revoke(cause: string): void {
    this.#mutate(() => this.#bumpGeneration(cause));
  }

  raise(kind: SafetyHoldKind, detail: SafetyHoldDetail = {}): boolean {
    if (
      this.#holdCauses(kind).some(
        (hold) => this.#causeKey(kind, hold.detail) === this.#causeKey(kind, detail),
      )
    )
      return false;
    this.#mutate(() => {
      this.#putHold(kind, detail);
      this.#bumpGeneration(kind);
    });
    return true;
  }

  clear(kind: SafetyHoldKind): boolean {
    if (!this.#holds.has(kind) || this.#holdCauses(kind).length > 1) return false;
    let cleared = false;
    this.#mutate(() => {
      cleared = this.#deleteHold(kind);
      this.#bumpGeneration(`clear:${kind}`);
    });
    return cleared;
  }

  clearCause(kind: SafetyHoldKind, detail: SafetyHoldDetail): boolean {
    const remaining = this.#holdCauses(kind).filter(
      (hold) => this.#causeKey(kind, hold.detail) !== this.#causeKey(kind, detail),
    );
    if (remaining.length === this.#holdCauses(kind).length) return false;
    const first = remaining[0];
    if (first === undefined) return this.clear(kind);
    let cleared = false;
    this.#mutate(() => {
      cleared = this.#persist(`clear-cause:${kind}`, (store) =>
        store.reviseHold(kind, this.#encodeCauses(remaining), first.since),
      );
      if (cleared) this.#setCauses(kind, remaining);
      else this.#holdInMemory('state-repair-needed', { cause: 'hold-not-cleared', kind });
      this.#bumpGeneration(`clear-cause:${kind}`);
    });
    return cleared;
  }

  finishChecking(): void {
    if (this.#phase !== 'checking') return;
    this.#startupChecked = true;
    if (this.#rechecking && this.#holds.size === 0) {
      this.#releaseOwed = true;
      return;
    }
    this.#mutate(() => {
      this.#phase = this.#holds.size > 0 ? 'paused' : this.#settling ? 'settling' : 'ready';
    });
  }

  beginRecheck(cause: string): void {
    if (this.#disposed) return;
    if (!this.#rechecking) {
      this.#rechecking = true;
      this.#recheckDeferredMark = this.#deferred;
    }
    if (this.#phase === 'checking' || this.#phase === 'paused' || this.#phase === 'pausing') return;
    this.#mutate(() => {
      this.#bumpGeneration(cause);
      if (this.#phase === 'ready' || this.#phase === 'settling') this.#phase = 'checking';
    });
  }

  endRecheck(): void {
    if (!this.#rechecking) return;
    this.#rechecking = false;
    const owed = this.#releaseOwed || this.#deferred !== this.#recheckDeferredMark;
    this.#releaseOwed = false;
    if (this.#phase !== 'checking' || !this.#startupChecked || this.#disposed) return;
    this.#mutate(() => {
      if (this.#holds.size === 0) this.#phase = this.#settling ? 'settling' : 'ready';
      else this.#phase = this.#inFlight > 0 ? 'pausing' : 'paused';
    });
    if (this.#holds.size === 0 && this.#phase !== 'checking' && owed) this.#notifyRelease();
  }

  reviseHold(kind: SafetyHoldKind, detail: SafetyHoldDetail): boolean {
    const causes = this.#holdCauses(kind);
    const first = causes[0];
    const current =
      causes.find((hold) => this.#causeKey(kind, hold.detail) === this.#causeKey(kind, detail)) ??
      (causes.length === 1 &&
      kind !== 'state-repair-needed' &&
      kind !== 'access-unavailable' &&
      kind !== 'protocol-upgrade-required'
        ? causes[0]
        : undefined);
    if (current === undefined || first === undefined) return false;
    if (JSON.stringify(current.detail) === JSON.stringify(detail)) return true;
    const previous = this.status;
    const updated = causes.map((hold) =>
      hold === current ? { kind, since: current.since, detail } : hold,
    );
    const persisted = this.#persist(`revise:${kind}`, (store) =>
      store.reviseHold(kind, this.#encodeCauses(updated), first.since),
    );
    this.#setCauses(kind, updated);
    if (!persisted)
      this.#holdInMemory('state-repair-needed', { cause: 'hold-not-persisted', kind });
    this.#notifyChange(previous);
    return true;
  }

  deferUntilRelease(): void {
    this.#deferred += 1;
    if (this.#rescanRequired) return;
    this.#rescanRequired = true;
    this.#persist('rescan-required', (store) => store.writeRescanRequired(true));
  }

  markRescanned(): void {
    if (!this.#rescanRequired || !this.isOpen()) return;
    this.#rescanRequired = false;
    this.#persist('rescan-done', (store) => store.writeRescanRequired(false));
  }

  reconnectRoot(expect: RootCommandExpectation): RootCommandResult {
    const stale = this.#refuseUnexpected(expect);
    if (stale !== null) return stale;
    if (this.#holds.has('root-replaced'))
      return this.#refuseRoot(
        'identity-changed',
        'the folder at this path is not the folder this binding synced; confirm it as a replacement instead',
      );
    if (!this.#holds.has('root-missing'))
      return this.#refuseRoot('not-held', 'the folder is not marked missing');
    if (this.#accepted === null)
      return this.#refuseRoot(
        'identity-unknown',
        'no folder identity was recorded for this binding; confirm the folder as a replacement instead',
      );
    const located = locateRoot(this.#folder);
    const refused = this.#refuseLocated(located);
    if (refused !== null) return refused;
    if (located.kind !== 'present')
      return this.#refuseRoot('root-missing', 'the folder is missing');
    if (!isSamePath(located.path, this.#rootPath))
      return this.#refuseRoot(
        'path-changed',
        'the folder now resolves to a different location; restart folder sync to pick it up',
      );
    if (!sameFolderAtPath(this.#accepted, located.identity))
      return this.#refuseRoot(
        'identity-changed',
        'the folder at this path is a different folder; confirm it as a replacement instead',
      );
    if (!this.clear('root-missing'))
      return this.#refuseRoot('persist-failed', 'the reconnect could not be recorded');
    this.#strengthenRoot(located.path, this.#accepted, located.identity);
    this.#log.info({ bindingId: this.#bindingId }, 'the bound folder was reconnected');
    return { ok: true, status: this.status };
  }

  confirmRootReplacement(expect: RootCommandExpectation): RootCommandResult {
    const stale = this.#refuseUnexpected(expect);
    if (stale !== null) return stale;
    if (!this.rootHeld())
      return this.#refuseRoot('not-held', 'the folder is neither missing nor replaced');
    const located = locateRoot(this.#folder);
    const refused = this.#refuseLocated(located);
    if (refused !== null) return refused;
    if (located.kind !== 'present')
      return this.#refuseRoot('root-missing', 'the folder is missing');
    if (!isSamePath(located.path, this.#rootPath))
      return this.#refuseRoot(
        'path-changed',
        'the folder now resolves to a different location; restart folder sync to pick it up',
      );
    const cleared = [...ROOT_HOLD_KINDS].filter((kind) => this.#holds.has(kind));
    try {
      this.#writable().replaceRoot(located.path, encodeFsIdentity(located.identity), cleared, true);
    } catch (error) {
      this.#log.error(
        { bindingId: this.#bindingId, err: error },
        'the replacement folder could not be recorded; the binding stays paused',
      );
      return this.#refuseRoot('persist-failed', 'the replacement could not be recorded');
    }
    this.#replacementRestore = true;
    this.#mutate(() => {
      this.#accepted = located.identity;
      for (const kind of cleared) {
        this.#holds.delete(kind);
        this.#causes.delete(kind);
      }
      this.#bumpGeneration('root-replacement');
    });
    this.#log.info(
      { bindingId: this.#bindingId },
      'a replacement folder was confirmed; files it lacks are restored from the cloud',
    );
    return { ok: true, status: this.status };
  }

  disable(cause: string): boolean {
    return this.raise('binding-disabled', { cause });
  }

  issueGrant(request: SafetyGrantRequest): SafetyGrantIssue {
    const refuse = (reason: Extract<SafetyGrantIssue, { kind: 'refused' }>['reason']) =>
      ({ kind: 'refused', reason, holds: this.holds() }) as const;
    if (this.#disposed) return refuse('stale');
    if (this.#bindingId === null || request.bindingId !== this.#bindingId)
      return refuse('wrong-binding');
    if (request.generation !== this.#generation) return refuse('stale');
    if (this.#phase === 'checking' || this.#rechecking) return refuse('checking');
    if (this.#grant !== null) return refuse('busy');
    if ([...this.#holds.keys()].some((kind) => !GRANT_PASSABLE_HOLD_KINDS.has(kind)))
      return refuse('held');
    const grant = new BatchGrant(this.#generation, request.batchKey, request.paths);
    this.#grant = grant;
    this.#mutate(() => {
      this.#phase = 'applying';
    });
    this.#log.info(
      { bindingId: this.#bindingId, generation: this.#generation },
      'an approved batch started applying under its grant',
    );
    return { kind: 'granted', grant };
  }

  releaseGrant(grant: SafetyGrant): void {
    if (this.#grant === null || this.#grant !== grant) return;
    this.#grant = null;
    this.#mutate(() => {});
  }

  reenable(expect: RootCommandExpectation): BindingCommandResult {
    const stale = this.#refuseUnexpected(expect);
    if (stale !== null) return stale;
    if (!this.#holds.has('binding-disabled'))
      return this.#refuseRoot('not-held', 'folder sync is not turned off for this folder');
    if (this.#storedPrincipal !== null && this.#storedPrincipal !== this.#identity.principalId)
      return {
        ok: false,
        reason: 'wrong-account',
        message:
          'another account turned off folder sync for this folder; only that account can turn it back on',
        status: this.status,
      };
    if (!this.clear('binding-disabled'))
      return this.#refuseRoot(
        'persist-failed',
        'turning folder sync back on could not be recorded',
      );
    this.#log.info(
      { bindingId: this.#bindingId, holds: this.holds() },
      'folder sync was turned back on; any other hold still applies',
    );
    return { ok: true, status: this.status };
  }

  dispose(): void {
    this.#disposed = true;
    this.#listeners.clear();
    this.#releaseListeners.clear();
  }

  #loadDurable(): void {
    let stored: StoredBindingSafety | null;
    try {
      stored = this.#store.read();
    } catch (error) {
      this.#log.error({ err: error }, 'the binding safety record could not be read');
      this.#holdInMemory('state-repair-needed', { cause: 'unreadable' });
      this.#loadHolds();
      this.#adoptRootPathOnly();
      return;
    }
    if (stored === null) {
      const orphaned = this.#storedHoldsRemain();
      try {
        stored = this.#store.create(this.#identity);
      } catch (error) {
        this.#log.error({ err: error }, 'the binding safety record could not be created');
        this.#holdInMemory('state-repair-needed', { cause: 'unwritable' });
        this.#loadHolds();
        this.#adoptRootPathOnly();
        return;
      }
      if (orphaned) {
        this.#log.error(
          { bindingId: stored.bindingId },
          'the binding safety record was missing while its holds remained; sync stays paused',
        );
        this.#bindingId = stored.bindingId;
        this.#storedPrincipal = stored.principalId;
        this.#generation = stored.generation + 1;
        if (!this.#persist('generation', (store) => store.writeGeneration(this.#generation)))
          this.#putHold('state-repair-needed', { cause: 'generation-not-persisted' });
        this.#loadHolds();
        this.#putHold('state-repair-needed', { cause: 'missing' });
        this.#adoptRootPathOnly();
        return;
      }
    }
    this.#bindingId = stored.bindingId;
    this.#storedPrincipal = stored.principalId ?? this.#identity.principalId;
    this.#rescanRequired = stored.rescanRequired;
    this.#replacementRestore = this.#readReplacementRestore();
    this.#generation = stored.generation + 1;
    if (!this.#persist('generation', (store) => store.writeGeneration(this.#generation)))
      this.#putHold('state-repair-needed', { cause: 'generation-not-persisted' });
    this.#loadHolds();
    if (stored.schemaVersion > BINDING_SAFETY_SCHEMA_VERSION)
      this.#putHold('state-repair-needed', {
        cause: 'unsupported-version',
        version: stored.schemaVersion,
      });
    this.#checkIdentity(stored);
    this.#evaluateRoot(stored);
  }

  #readReplacementRestore(): boolean {
    try {
      return this.#store.replacementRestorePending();
    } catch (error) {
      this.#log.error({ err: error }, 'the replacement restore marker could not be read');
      this.#putHold('state-repair-needed', { cause: 'replacement-restore-unreadable' });
      return false;
    }
  }

  #storedHoldsRemain(): boolean {
    try {
      return this.#store.holds().length > 0;
    } catch {
      return true;
    }
  }

  #loadHolds(): void {
    let rows: ReturnType<BindingSafetyStore['holds']>;
    try {
      rows = this.#store.holds();
    } catch (error) {
      this.#log.error({ err: error }, 'the binding safety holds could not be read');
      this.#holdInMemory('state-repair-needed', { cause: 'holds-unreadable' });
      return;
    }
    const unknown: string[] = [];
    let corrupt = false;
    for (const row of rows) {
      if (!isSafetyHoldKind(row.kind)) {
        unknown.push(row.kind);
        continue;
      }
      const detail = parseDetail(row.detail);
      if (detail === null) corrupt = true;
      if (typeof detail?.holdCauses === 'string') {
        try {
          const parsed: unknown = JSON.parse(detail.holdCauses);
          if (!Array.isArray(parsed) || parsed.length === 0) throw new Error('invalid hold causes');
          const causes: SafetyHold[] = parsed.map((raw: unknown) => {
            if (
              typeof raw !== 'object' ||
              raw === null ||
              !('detail' in raw) ||
              !('since' in raw) ||
              typeof raw.since !== 'number' ||
              !Number.isFinite(raw.since)
            )
              throw new Error('invalid hold cause');
            const value = parseDetail(JSON.stringify(raw.detail));
            if (value === null || !isSafetyHoldKind(row.kind))
              throw new Error('invalid hold detail');
            return { kind: row.kind, detail: value, since: raw.since };
          });
          this.#setCauses(row.kind, causes);
        } catch {
          corrupt = true;
          this.#holds.set(row.kind, { kind: row.kind, since: row.sinceMs, detail: {} });
        }
      } else
        this.#holds.set(row.kind, { kind: row.kind, since: row.sinceMs, detail: detail ?? {} });
    }
    if (unknown.length > 0)
      this.#putHold('state-repair-needed', {
        cause: 'unknown-hold',
        kinds: unknown.sort().join(','),
      });
    else if (corrupt) this.#putHold('state-repair-needed', { cause: 'corrupt-hold-detail' });
  }

  #checkIdentity(stored: StoredBindingSafety): void {
    if (
      stored.serverUrl !== null &&
      currentCloudBrainUrl(stored.serverUrl) !== currentCloudBrainUrl(this.#identity.serverUrl)
    ) {
      this.#putHold('state-repair-needed', { cause: 'identity-mismatch' });
      return;
    }
    if (!this.#persist('identity', (store) => store.writeIdentity(this.#identity)))
      this.#putHold('state-repair-needed', { cause: 'unwritable', write: 'identity' });
  }

  #adoptRootPathOnly(): void {
    const located = locateRoot(this.#folder);
    if (located.kind === 'present') this.#rootPath = located.path;
  }

  #evaluateRoot(stored: StoredBindingSafety): void {
    const recorded = stored.rootIdentity === null ? null : decodeFsIdentity(stored.rootIdentity);
    if (stored.rootIdentity !== null && recorded === null)
      this.#putHold('state-repair-needed', { cause: 'corrupt-root-identity' });
    this.#accepted = recorded;
    const located = locateRoot(this.#folder);
    if (located.kind !== 'present') {
      if (stored.rootPath !== null) this.#rootPath = stored.rootPath;
      switch (located.kind) {
        case 'absent':
          this.#putHold('root-missing', { cause: 'absent' });
          break;
        case 'unreadable':
          this.#putHold('root-missing', { cause: 'unreadable', code: located.code });
          break;
        case 'not-a-directory':
          this.#putHold(stored.rootIdentity === null ? 'root-missing' : 'root-replaced', {
            cause: 'not-a-directory',
          });
          break;
      }
      return;
    }
    this.#rootPath = located.path;
    if (stored.rootIdentity === null) {
      if (
        !this.#persist('accept-root', (store) =>
          store.writeRoot(located.path, encodeFsIdentity(located.identity)),
        )
      ) {
        this.#putHold('state-repair-needed', { cause: 'unwritable', write: 'accept-root' });
        return;
      }
      this.#accepted = located.identity;
      this.#log.info(
        { bindingId: this.#bindingId },
        'recorded the identity of the bound folder for the first time',
      );
      return;
    }
    if (recorded === null) return;
    if (stored.rootPath !== null && !isSamePath(stored.rootPath, located.path)) {
      this.#putHold('root-replaced', { cause: 'path-changed' });
      return;
    }
    if (!sameFolderAtPath(recorded, located.identity)) {
      this.#putHold('root-replaced', { cause: 'identity-changed' });
      return;
    }
    this.#strengthenRoot(located.path, recorded, located.identity);
  }

  #sameRootReplugged(accepted: FsIdentity): boolean {
    const seen = probeRootIdentity(this.#rootPath);
    if (seen.kind !== 'present' || !sameFolderAtPath(accepted, seen.identity)) return false;
    this.#strengthenRoot(this.#rootPath, accepted, seen.identity);
    return true;
  }

  #strengthenRoot(path: string, recorded: FsIdentity, seen: FsIdentity): void {
    const birth = recorded.birth ?? seen.birth;
    const volume = recorded.volume ?? seen.volume;
    if (seen.dev === recorded.dev && birth === recorded.birth && volume === recorded.volume) return;
    const stronger: FsIdentity = {
      ...recorded,
      dev: seen.dev,
      ...(birth === undefined ? {} : { birth }),
      ...(volume === undefined ? {} : { volume }),
    };
    try {
      this.#writable().writeRoot(path, encodeFsIdentity(stronger));
    } catch (error) {
      this.#log.warn(
        { bindingId: this.#bindingId, err: error },
        'the identity of the bound folder could not be updated where it was found; the next start updates it',
      );
      return;
    }
    this.#accepted = stronger;
    this.#log.info(
      { bindingId: this.#bindingId },
      'updated the identity of the bound folder where it was found',
    );
  }

  #grantLive(): boolean {
    return (
      this.#grant !== null &&
      this.#grant.generation === this.#generation &&
      [...this.#holds.keys()].every((kind) => GRANT_PASSABLE_HOLD_KINDS.has(kind))
    );
  }

  #refusalFor(
    effect: SafetyEffectKind,
    grant: SafetyGrant | undefined,
    scope: SafetyScope,
  ): SafetyRefusal | null {
    this.checkRoot();
    if (this.#phase === 'checking') return this.#refusal('checking', effect, []);
    const granted =
      grant !== undefined &&
      grant === this.#grant &&
      this.#phase === 'applying' &&
      this.#grantLive() &&
      grant.covers(effect, scope);
    const blocking = [...this.#holds.keys()].filter(
      (kind) => !(granted && GRANT_PASSABLE_HOLD_KINDS.has(kind)),
    );
    if (blocking.length > 0) return this.#refusal('held', effect, blocking);
    if (grant !== undefined && grant.generation !== this.#generation)
      return this.#refusal('grant-stale', effect, []);
    if (this.#phase === 'ready' || granted) return null;
    if (this.#phase === 'settling' && admittedWhileSettling(effect, scope)) return null;
    return this.#refusal('phase', effect, []);
  }

  #refusal(
    reason: SafetyRefusal['reason'],
    effect: SafetyEffectKind,
    holds: readonly SafetyHoldKind[],
  ): SafetyRefusal {
    return { reason, effect, generation: this.#generation, phase: this.#phase, holds };
  }

  #refuseUnexpected(expect: RootCommandExpectation): RootCommandResult | null {
    if (this.#bindingId === null || expect.bindingId !== this.#bindingId)
      return this.#refuseRoot('wrong-binding', 'the command names a different folder binding');
    if (expect.generation !== this.#generation)
      return this.#refuseRoot(
        'stale',
        'the folder sync state changed since it was shown; review it again',
      );
    return null;
  }

  #refuseLocated(located: LocatedRoot): RootCommandResult | null {
    switch (located.kind) {
      case 'absent':
        return this.#refuseRoot('root-missing', 'the folder is still missing');
      case 'unreadable':
        return this.#refuseRoot('root-unreadable', `the folder cannot be read (${located.code})`);
      case 'not-a-directory':
        return this.#refuseRoot('root-missing', 'the path no longer names a folder');
      case 'present': {
        const code = readableDirectory(located.path);
        return code === null
          ? null
          : this.#refuseRoot('root-unreadable', `the folder cannot be read (${code})`);
      }
    }
  }

  #refuseRoot(reason: RootCommandRefusalReason, message: string): RootCommandResult {
    return { ok: false, reason, message, status: this.status };
  }

  #causeKey(kind: SafetyHoldKind, detail: SafetyHoldDetail): string {
    if (
      kind !== 'state-repair-needed' &&
      kind !== 'access-unavailable' &&
      kind !== 'protocol-upgrade-required'
    )
      return kind;
    return JSON.stringify([detail.source ?? null, detail.cause ?? null, detail.kind ?? null]);
  }

  #holdCauses(kind: SafetyHoldKind): readonly SafetyHold[] {
    const hold = this.#holds.get(kind);
    return this.#causes.get(kind) ?? (hold === undefined ? [] : [hold]);
  }

  #setCauses(kind: SafetyHoldKind, causes: readonly SafetyHold[]): void {
    const first = causes[0];
    if (first === undefined) return;
    this.#holds.set(kind, first);
    this.#causes.set(kind, causes);
  }

  #encodeCauses(causes: readonly SafetyHold[]): string {
    const first = causes[0];
    return JSON.stringify(
      causes.length === 1
        ? first?.detail
        : { ...first?.detail, holdCauses: JSON.stringify(causes) },
    );
  }

  #putHold(kind: SafetyHoldKind, detail: SafetyHoldDetail): void {
    const causes = this.#holdCauses(kind);
    if (causes.some((hold) => this.#causeKey(kind, hold.detail) === this.#causeKey(kind, detail)))
      return;
    const hold: SafetyHold = { kind, since: this.#now(), detail };
    const updated = [...causes, hold];
    const persisted = this.#persist(`hold:${kind}`, (store) => {
      const first = causes[0];
      if (first === undefined) store.putHold(kind, this.#encodeCauses(updated), hold.since);
      else store.reviseHold(kind, this.#encodeCauses(updated), first.since);
    });
    this.#setCauses(kind, updated);
    if (!persisted)
      this.#holdInMemory('state-repair-needed', { cause: 'hold-not-persisted', kind });
  }

  #deleteHold(kind: SafetyHoldKind): boolean {
    const deleted = this.#persist(`clear:${kind}`, (store) => store.deleteHold(kind));
    if (!deleted) {
      this.#holdInMemory('state-repair-needed', { cause: 'hold-not-cleared', kind });
      return false;
    }
    this.#holds.delete(kind);
    this.#causes.delete(kind);
    return true;
  }

  #holdInMemory(kind: SafetyHoldKind, detail: SafetyHoldDetail): void {
    const causes = this.#holdCauses(kind);
    if (causes.some((hold) => this.#causeKey(kind, hold.detail) === this.#causeKey(kind, detail)))
      return;
    this.#setCauses(kind, [...causes, { kind, since: this.#now(), detail }]);
  }

  #bumpGeneration(cause: string): void {
    this.#generation += 1;
    if (!this.#persist('generation', (store) => store.writeGeneration(this.#generation)))
      this.#holdInMemory('state-repair-needed', { cause: 'generation-not-persisted' });
    this.#log.debug({ generation: this.#generation, cause }, 'binding safety generation advanced');
  }

  #writable(): BindingSafetyStore {
    if (this.#disposed) throw new Error('the binding safety record is closed');
    return this.#store;
  }

  #persist(what: string, write: (store: BindingSafetyStore) => void): boolean {
    try {
      write(this.#writable());
      return true;
    } catch (error) {
      this.#log.error(
        { bindingId: this.#bindingId, what, err: error },
        'binding safety state could not be persisted; sync stays paused',
      );
      return false;
    }
  }

  #notifyChange(previous: SafetyStatus): void {
    const current = this.status;
    for (const listener of this.#listeners) {
      try {
        listener(current, previous);
      } catch (error) {
        this.#log.warn({ err: error }, 'a binding safety listener threw');
      }
    }
  }

  #notifyRelease(): void {
    for (const listener of this.#releaseListeners) {
      try {
        listener();
      } catch (error) {
        this.#log.warn({ err: error }, 'a binding safety release listener threw');
      }
    }
  }

  #mutate(change: () => void): void {
    const previous = this.status;
    const hadHolds = this.#holds.size > 0;
    change();
    let released = false;
    if (this.#phase === 'applying' && !this.#grantLive()) {
      this.#grant = null;
      if (this.#holds.size > 0) this.#phase = this.#inFlight > 0 ? 'pausing' : 'paused';
      else if (this.#rechecking) {
        this.#phase = 'checking';
        if (hadHolds) this.#releaseOwed = true;
      } else {
        this.#phase = this.#settling ? 'settling' : 'ready';
        released = hadHolds;
      }
    }
    if (this.#phase !== 'checking' && this.#phase !== 'applying') {
      if (this.#holds.size > 0) {
        if (this.#phase !== 'paused' && this.#phase !== 'pausing')
          this.#phase = this.#inFlight > 0 ? 'pausing' : 'paused';
      } else if (hadHolds && this.#rechecking) {
        this.#phase = 'checking';
        this.#releaseOwed = true;
      } else if (hadHolds) {
        this.#phase = this.#settling ? 'settling' : 'ready';
        released = true;
      }
    }
    const current = this.status;
    if (current.phase === previous.phase && sameHolds(current, previous)) return;
    for (const listener of this.#listeners) {
      try {
        listener(current, previous);
      } catch (error) {
        this.#log.warn({ err: error }, 'a binding safety listener threw');
      }
    }
    if (!released) return;
    for (const listener of this.#releaseListeners) {
      try {
        listener();
      } catch (error) {
        this.#log.warn({ err: error }, 'a binding safety release listener threw');
      }
    }
  }
}
