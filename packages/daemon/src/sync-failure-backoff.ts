import { jitterBackoff, SLOW_RETRY_BACKOFF_MS } from './stuck-registry.ts';

const PAUSE_AFTER_FAILURES = 3;

type EarlyProbe = 'available' | 'granted' | 'admitted' | 'spent';

export class SyncFailureBackoff {
  readonly #now: () => number;
  readonly #random: () => number;
  #failures = 0;
  #retryAt = 0;
  #earlyProbe: EarlyProbe = 'available';

  constructor(now = () => Date.now(), random = () => Math.random()) {
    this.#now = now;
    this.#random = random;
  }

  get failures(): number {
    return this.#failures;
  }

  get remainingMs(): number {
    return Math.max(0, this.#retryAt - this.#now());
  }

  get admitsInMs(): number {
    return this.#earlyProbe === 'granted' ? 0 : this.remainingMs;
  }

  recoverySignalled(): boolean {
    if (this.#earlyProbe !== 'available' || this.remainingMs === 0) return false;
    this.#earlyProbe = 'granted';
    return true;
  }

  admit(): boolean {
    if (this.remainingMs === 0) return true;
    if (this.#earlyProbe !== 'granted') return false;
    this.#earlyProbe = 'admitted';
    return true;
  }

  nothingSent(): void {
    if (this.#earlyProbe === 'admitted') this.#earlyProbe = 'granted';
  }

  failed(): void {
    const earlyCheckFailed = this.#earlyProbe === 'admitted';
    this.failedUnadmitted();
    this.#earlyProbe = earlyCheckFailed ? 'spent' : 'available';
  }

  failedUnadmitted(): void {
    if (this.#earlyProbe === 'spent' && this.remainingMs === 0) this.#earlyProbe = 'available';
    this.#failures++;
    const step = this.#failures - PAUSE_AFTER_FAILURES;
    if (step < 0) return;
    const delay = SLOW_RETRY_BACKOFF_MS[Math.min(step, SLOW_RETRY_BACKOFF_MS.length - 1)];
    this.#retryAt = this.#now() + jitterBackoff(delay, this.#random);
  }

  succeeded(): void {
    this.#failures = 0;
    this.#retryAt = 0;
    this.#earlyProbe = 'available';
  }
}
