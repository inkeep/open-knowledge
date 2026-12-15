export type CollaborationSuspendReason = 'hidden' | 'requested';

export interface CollaborationLifecycleOwner {
  prepareSuspend?: () => boolean | Promise<boolean>;
  canSuspend?: () => boolean;
  suspend: (reason: CollaborationSuspendReason) => void;
  resume: () => void;
  onError?: (error: unknown) => void;
}

export interface CollaborationLifecycleOptions {
  graceMs?: number;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
}

export interface CollaborationLifecycleSnapshot {
  enabled: boolean;
  hidden: boolean;
  suspended: boolean;
}

const DEFAULT_GRACE_MS = 60_000;
const SUSPENSION_RETRY_BASE_MS = 1_000;
const SUSPENSION_QUICK_RETRIES = 5;
const SUSPENSION_SLOW_RETRY_MS = 60_000;
const SUSPENSION_SLOW_RETRY_JITTER_FLOOR = 0.5;

export class CollaborationLifecycle {
  private readonly graceMs: number;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;
  private readonly owners = new Map<CollaborationLifecycleOwner, number>();
  private readonly suspendedWhileHidden = new Set<CollaborationLifecycleOwner>();
  private enabledState = false;
  private hidden = false;
  private graceElapsed = false;
  private suspendedState = false;
  private suspendRequested = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retries = 0;
  private generation = 0;
  private nextPriority = 0;

  constructor(options: CollaborationLifecycleOptions = {}) {
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    this.setTimeoutFn = (options.setTimeoutFn ?? setTimeout).bind(globalThis);
    this.clearTimeoutFn = (options.clearTimeoutFn ?? clearTimeout).bind(globalThis);
  }

  getSnapshot(): CollaborationLifecycleSnapshot {
    return { enabled: this.enabledState, hidden: this.hidden, suspended: this.suspendedState };
  }

  get isEnabled(): boolean {
    return this.enabledState;
  }

  get isSuspended(): boolean {
    return this.suspendedState;
  }

  register(owner: CollaborationLifecycleOwner, priority = 100): () => void {
    this.owners.set(owner, priority * 1_000_000 + this.nextPriority++);
    this.invalidate(false);
    if (this.suspendedState) {
      void this.suspendRegisteredOwner(owner);
    } else if (this.shouldSuspend()) {
      void this.attemptSuspend();
    }
    return () => {
      if (!this.owners.delete(owner)) return;
      this.suspendedWhileHidden.delete(owner);
      if (this.owners.size === 0) {
        this.invalidate();
        this.suspendedState = false;
      } else {
        this.invalidate(false);
        if (this.shouldSuspend()) void this.attemptSuspend();
      }
    };
  }

  setEnabled(enabled: boolean): void {
    if (this.enabledState === enabled) return;
    this.enabledState = enabled;
    this.invalidate();
    if (!enabled) {
      this.suspendRequested = false;
      this.graceElapsed = false;
      if (this.suspendedState) {
        this.resumeOwners();
        this.suspendedState = false;
      }
      return;
    }
    if (this.hidden) this.beginHiddenPeriod();
  }

  setHidden(hidden: boolean): void {
    if (this.hidden === hidden) return;
    this.hidden = hidden;
    this.invalidate();
    if (!hidden) {
      this.suspendRequested = false;
      this.graceElapsed = false;
      if (this.suspendedState) {
        this.resumeOwners();
        this.suspendedState = false;
      }
      return;
    }
    if (this.enabledState) this.beginHiddenPeriod();
  }

  suspendNow(): void {
    if (!this.enabledState) return;
    this.suspendRequested = true;
    this.invalidate();
    if (this.suspendedState) {
      this.escalateHiddenSuspension();
      return;
    }
    void this.attemptSuspend();
  }

  resume(): void {
    this.suspendRequested = false;
    this.invalidate();
    if (this.enabledState) this.resumeOwners();
    this.suspendedState = false;
  }

  retry(): void {
    if (!this.shouldSuspend() || this.suspendedState) return;
    this.invalidate(false);
    void this.attemptSuspend();
  }

  private beginHiddenPeriod(): void {
    const generation = this.generation;
    this.graceElapsed = false;
    void this.prepareOwners(this.orderedOwners(), generation);
    this.clearTimer();
    this.timer = this.setTimeoutFn(() => {
      this.timer = undefined;
      this.graceElapsed = true;
      void this.attemptSuspend();
    }, this.graceMs);
  }

  private suspendReason(): CollaborationSuspendReason {
    return this.suspendRequested ? 'requested' : 'hidden';
  }

  private escalateHiddenSuspension(): void {
    const owners = this.orderedOwners().filter((owner) => this.suspendedWhileHidden.has(owner));
    this.suspendedWhileHidden.clear();
    for (const owner of owners) {
      try {
        owner.suspend('requested');
      } catch (error) {
        this.reportError(owner, error);
      }
    }
  }

  private shouldSuspend(): boolean {
    return this.enabledState && (this.suspendRequested || (this.hidden && this.graceElapsed));
  }

  private async attemptSuspend(): Promise<void> {
    if (!this.shouldSuspend() || this.suspendedState) return;
    const generation = this.generation;
    const owners = this.orderedOwners();
    if (owners.length === 0) return;
    const ready = await this.prepareOwners(owners, generation);
    if (generation !== this.generation || !this.shouldSuspend() || this.suspendedState) return;
    if (!ready) {
      this.deferSuspension('not-prepared');
      return;
    }
    if (!this.canSuspendOwners(owners)) {
      this.deferSuspension('cannot-suspend');
      return;
    }
    const reason = this.suspendReason();
    const suspended: CollaborationLifecycleOwner[] = [];
    for (const owner of owners) {
      if (!this.owners.has(owner)) return;
      try {
        owner.suspend(reason);
        suspended.push(owner);
      } catch (error) {
        this.reportError(owner, error);
        for (const prior of suspended) this.resumeOwner(prior);
        return;
      }
    }
    if (generation !== this.generation || !this.shouldSuspend()) {
      for (const owner of suspended) this.resumeOwner(owner);
      return;
    }
    if (reason === 'hidden') for (const owner of suspended) this.suspendedWhileHidden.add(owner);
    this.suspendedState = true;
    this.resetRetries();
  }

  private deferSuspension(reason: 'not-prepared' | 'cannot-suspend'): void {
    console.warn('[collaboration-lifecycle] suspension deferred', {
      reason,
      retriesUsed: this.retries,
    });
    if (this.retryTimer !== undefined) return;
    if (this.retries === SUSPENSION_QUICK_RETRIES)
      console.warn('[collaboration-lifecycle] suspension still refused; retrying slowly', {
        reason,
      });
    const delay =
      this.retries < SUSPENSION_QUICK_RETRIES
        ? SUSPENSION_RETRY_BASE_MS * 2 ** this.retries
        : SUSPENSION_SLOW_RETRY_MS *
          (SUSPENSION_SLOW_RETRY_JITTER_FLOOR +
            Math.random() * (1 - SUSPENSION_SLOW_RETRY_JITTER_FLOOR));
    this.retries += 1;
    this.retryTimer = this.setTimeoutFn(() => {
      this.retryTimer = undefined;
      void this.attemptSuspend();
    }, delay);
  }

  private resetRetries(): void {
    if (this.retryTimer !== undefined) this.clearTimeoutFn(this.retryTimer);
    this.retryTimer = undefined;
    this.retries = 0;
  }

  private async suspendRegisteredOwner(owner: CollaborationLifecycleOwner): Promise<void> {
    const ready = await this.prepareOwner(owner);
    if (!ready || !this.suspendedState || !this.owners.has(owner)) return;
    if (!this.canSuspendOwners([owner])) return;
    const reason = this.suspendReason();
    try {
      owner.suspend(reason);
    } catch (error) {
      this.reportError(owner, error);
      return;
    }
    if (reason === 'hidden') this.suspendedWhileHidden.add(owner);
  }

  private async prepareOwners(
    owners: readonly CollaborationLifecycleOwner[],
    generation: number,
  ): Promise<boolean> {
    const results = await Promise.all(owners.map((owner) => this.prepareOwner(owner)));
    return generation === this.generation && results.every(Boolean);
  }

  private async prepareOwner(owner: CollaborationLifecycleOwner): Promise<boolean> {
    if (!owner.prepareSuspend) return true;
    try {
      return await owner.prepareSuspend();
    } catch (error) {
      this.reportError(owner, error);
      return false;
    }
  }

  private orderedOwners(): CollaborationLifecycleOwner[] {
    return [...this.owners.entries()]
      .sort(([, left], [, right]) => left - right)
      .map(([owner]) => owner);
  }

  private canSuspendOwners(owners: readonly CollaborationLifecycleOwner[]): boolean {
    return owners.every((owner) => {
      try {
        return owner.canSuspend?.() ?? true;
      } catch (error) {
        this.reportError(owner, error);
        return false;
      }
    });
  }

  private resumeOwners(): void {
    this.suspendedWhileHidden.clear();
    for (const owner of this.orderedOwners()) this.resumeOwner(owner);
  }

  private resumeOwner(owner: CollaborationLifecycleOwner): void {
    try {
      owner.resume();
    } catch (error) {
      this.reportError(owner, error);
    }
  }

  private reportError(owner: CollaborationLifecycleOwner, error: unknown): void {
    try {
      owner.onError?.(error);
    } catch {}
  }

  private invalidate(clearTimer = true): void {
    this.generation += 1;
    if (!clearTimer) return;
    this.clearTimer();
    this.resetRetries();
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    this.clearTimeoutFn(this.timer);
    this.timer = undefined;
  }
}

let lifecycle: CollaborationLifecycle | undefined;

export function getCollaborationLifecycle(): CollaborationLifecycle {
  lifecycle ??= new CollaborationLifecycle();
  return lifecycle;
}

export function __resetCollaborationLifecycleForTests(): void {
  lifecycle = undefined;
}
