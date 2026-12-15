import { DETECTOR_POLICY } from './bulk-policy.ts';

export interface SettlerClock {
  now(): number;
}

export interface SettlerTimers {
  set(callback: () => void, delayMs: number): unknown;
  clear(handle: unknown): void;
}

export type DirtyHint =
  | { readonly scope: 'path'; readonly relPath: string }
  | { readonly scope: 'subtree'; readonly relPath: string }
  | { readonly scope: 'binding' };

export type HintScope = 'path' | 'subtree';

interface DirtyPathHint {
  readonly relPath: string;
  readonly scope: HintScope;
}

export type DirtySet =
  | { readonly kind: 'hints'; readonly hints: readonly DirtyPathHint[] }
  | { readonly kind: 'rescan' };

export type SignalRelevance = 'relevant' | 'pending';

export type RelevanceVerdict = 'relevant' | 'irrelevant' | 'echo';

export interface RelevanceToken {
  readonly generation: number;
  readonly observedAtMs: number;
}

export interface QuietEvent {
  readonly generation: number;
  readonly dirty: DirtySet;
}

export interface ActivityPass {
  readonly passId: number;
  readonly generation: number;
  readonly quietAtBegin: boolean;
  readonly dirty: DirtySet;
}

type PassInvalidation =
  | 'relevant-activity'
  | 'relevance-pending'
  | 'not-quiet-at-begin'
  | 'superseded';

export type PassVerdict =
  | { readonly kind: 'valid'; readonly generation: number }
  | { readonly kind: 'invalidated'; readonly reason: PassInvalidation };

export type SettlerPhase = 'settled' | 'settling' | 'quiet' | 'classifying';

export interface SettlerStatus {
  readonly phase: SettlerPhase;
  readonly outboundOpen: boolean;
  readonly generation: number;
  readonly pendingRelevance: number;
  readonly rescanRequired: boolean;
  readonly hintCount: number;
  readonly lastRelevantAtMs: number | null;
  readonly quietDueAtMs: number | null;
}

export interface ActivitySettlerConfig {
  readonly clock: SettlerClock;
  readonly timers: SettlerTimers;
  readonly onQuiet: (event: QuietEvent) => void;
}

class PendingRelevance implements RelevanceToken {
  readonly generation: number;
  readonly observedAtMs: number;
  #owner: ActivitySettler;
  #open = true;

  constructor(owner: ActivitySettler, generation: number, observedAtMs: number) {
    this.#owner = owner;
    this.generation = generation;
    this.observedAtMs = observedAtMs;
    Object.freeze(this);
  }

  claim(owner: ActivitySettler): boolean {
    if (!this.#open || this.#owner !== owner) return false;
    this.#open = false;
    return true;
  }
}

const NO_FIRE = -1;

export class ActivitySettler {
  #clock: SettlerClock;
  #timers: SettlerTimers;
  #onQuiet: (event: QuietEvent) => void;
  #generation = 0;
  #lastRelevantGeneration = 0;
  #lastRelevantAtMs: number | null = null;
  #pending = 0;
  #relevantUnconsumed = false;
  #rescanRequired = false;
  #hints: Map<string, HintScope> | null = new Map();
  #firedForGeneration = NO_FIRE;
  #firedWithRescan = false;
  #activePassId: number | null = null;
  #nextPassId = 1;
  #timer: unknown = null;
  #timerArmed = false;
  #disposed = false;

  constructor(config: ActivitySettlerConfig) {
    this.#clock = config.clock;
    this.#timers = config.timers;
    this.#onQuiet = config.onQuiet;
  }

  signal(hint: DirtyHint, relevance: SignalRelevance = 'pending'): RelevanceToken | null {
    const observedAtMs = this.#clock.now();
    this.#generation += 1;
    const generation = this.#generation;
    this.#recordHint(hint);
    if (relevance === 'relevant') {
      this.#markRelevant(generation, observedAtMs);
      this.#evaluate();
      return null;
    }
    this.#pending += 1;
    return new PendingRelevance(this, generation, observedAtMs);
  }

  resolve(token: RelevanceToken, verdict: RelevanceVerdict): boolean {
    if (!(token instanceof PendingRelevance) || !token.claim(this)) return false;
    this.#pending -= 1;
    if (verdict === 'relevant') this.#markRelevant(token.generation, token.observedAtMs);
    if (this.#pending === 0 && !this.#needsPass()) this.#forgetIrrelevantHints();
    this.#evaluate();
    return true;
  }

  beginPass(): ActivityPass {
    const passId = this.#nextPassId;
    this.#nextPassId += 1;
    this.#activePassId = passId;
    return Object.freeze({
      passId,
      generation: this.#generation,
      quietAtBegin: this.#isQuiet(this.#clock.now()),
      dirty: this.#dirtySet(),
    });
  }

  checkPass(pass: ActivityPass): PassVerdict {
    if (pass.passId !== this.#activePassId) return invalidated('superseded');
    if (!pass.quietAtBegin) return invalidated('not-quiet-at-begin');
    if (this.#lastRelevantGeneration > pass.generation) return invalidated('relevant-activity');
    if (this.#pending > 0) return invalidated('relevance-pending');
    return Object.freeze({ kind: 'valid', generation: pass.generation });
  }

  completePass(pass: ActivityPass): PassVerdict {
    const verdict = this.checkPass(pass);
    if (pass.passId === this.#activePassId) this.#activePassId = null;
    if (verdict.kind === 'valid') {
      this.#relevantUnconsumed = false;
      this.#rescanRequired = false;
      this.#hints = new Map();
      this.#firedForGeneration = NO_FIRE;
      this.#firedWithRescan = false;
    } else if (verdict.reason !== 'superseded') {
      this.#firedForGeneration = NO_FIRE;
      this.#firedWithRescan = false;
    }
    this.#evaluate();
    return verdict;
  }

  isOutboundOpen(): boolean {
    return this.#pending === 0 && !this.#needsPass();
  }

  generation(): number {
    return this.#generation;
  }

  status(): SettlerStatus {
    const now = this.#clock.now();
    return Object.freeze({
      phase: this.#phase(now),
      outboundOpen: this.isOutboundOpen(),
      generation: this.#generation,
      pendingRelevance: this.#pending,
      rescanRequired: this.#rescanRequired,
      hintCount: this.#hints?.size ?? 0,
      lastRelevantAtMs: this.#lastRelevantAtMs,
      quietDueAtMs:
        this.#lastRelevantAtMs === null ? null : this.#lastRelevantAtMs + DETECTOR_POLICY.quietMs,
    });
  }

  dispose(): void {
    this.#disposed = true;
    if (!this.#timerArmed) return;
    this.#timers.clear(this.#timer);
    this.#timerArmed = false;
    this.#timer = null;
  }

  #recordHint(hint: DirtyHint): void {
    if (hint.scope === 'binding') {
      this.#overflow();
      return;
    }
    const hints = this.#hints;
    if (hints === null) return;
    const prior = hints.get(hint.relPath);
    if (prior !== undefined) {
      if (prior === 'path' && hint.scope === 'subtree') hints.set(hint.relPath, 'subtree');
      return;
    }
    if (hints.size >= DETECTOR_POLICY.maxDirtyPathHints) {
      this.#overflow();
      return;
    }
    hints.set(hint.relPath, hint.scope);
  }

  #overflow(): void {
    this.#hints = null;
    this.#rescanRequired = true;
  }

  #markRelevant(generation: number, observedAtMs: number): void {
    this.#relevantUnconsumed = true;
    if (generation > this.#lastRelevantGeneration) this.#lastRelevantGeneration = generation;
    if (this.#lastRelevantAtMs === null || observedAtMs > this.#lastRelevantAtMs) {
      this.#lastRelevantAtMs = observedAtMs;
    }
  }

  #forgetIrrelevantHints(): void {
    if (this.#hints !== null && this.#hints.size > 0) this.#hints = new Map();
  }

  #needsPass(): boolean {
    return this.#relevantUnconsumed || this.#rescanRequired;
  }

  #quietDueAt(): number {
    return this.#lastRelevantAtMs === null
      ? Number.NEGATIVE_INFINITY
      : this.#lastRelevantAtMs + DETECTOR_POLICY.quietMs;
  }

  #isQuiet(now: number): boolean {
    return this.#pending === 0 && now >= this.#quietDueAt();
  }

  #phase(now: number): SettlerPhase {
    if (this.isOutboundOpen()) return 'settled';
    if (this.#activePassId !== null) return 'classifying';
    return this.#needsPass() && this.#isQuiet(now) ? 'quiet' : 'settling';
  }

  #dirtySet(): DirtySet {
    if (this.#hints === null) return Object.freeze({ kind: 'rescan' });
    const hints = [...this.#hints]
      .map(([relPath, scope]) => Object.freeze({ relPath, scope }))
      .sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
    return Object.freeze({ kind: 'hints', hints: Object.freeze(hints) });
  }

  #fireDue(): boolean {
    if (this.#disposed || this.#activePassId !== null) return false;
    if (this.#pending > 0 || !this.#needsPass()) return false;
    return (
      this.#firedForGeneration !== this.#lastRelevantGeneration ||
      (this.#rescanRequired && !this.#firedWithRescan)
    );
  }

  #evaluate(): void {
    if (this.#timerArmed || !this.#fireDue()) return;
    const delayMs = Math.max(0, this.#quietDueAt() - this.#clock.now());
    this.#timerArmed = true;
    this.#timer = this.#timers.set(() => this.#onTimer(), delayMs);
  }

  #onTimer(): void {
    this.#timerArmed = false;
    this.#timer = null;
    if (!this.#fireDue()) return;
    if (!this.#isQuiet(this.#clock.now())) {
      this.#evaluate();
      return;
    }
    this.#firedForGeneration = this.#lastRelevantGeneration;
    this.#firedWithRescan = this.#rescanRequired;
    this.#onQuiet(
      Object.freeze({
        generation: this.#generation,
        dirty: this.#dirtySet(),
      }),
    );
  }
}

function invalidated(reason: PassInvalidation): PassVerdict {
  return Object.freeze({ kind: 'invalidated', reason });
}

export function createActivitySettler(config: ActivitySettlerConfig): ActivitySettler {
  return new ActivitySettler(config);
}
