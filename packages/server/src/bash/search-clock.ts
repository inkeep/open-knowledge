const EXEC_SEARCH_MS = 20_000;

const CHARS_PER_TURN = 1024 * 1024;

export const FROZEN_CLOCK_SEARCH_CHARS = 32 * 1024 * 1024;

export interface SearchClockDeps {
  readonly now: () => number;
  readonly turn: () => Promise<void>;
}

const REAL_TIME: SearchClockDeps = {
  now: () => Date.now(),
  turn: () => new Promise((resolve) => setTimeout(resolve, 0)),
};

export class SearchClock {
  private readonly limitMs: number;
  private readonly msPerChar: number;
  private readonly deps: SearchClockDeps;
  private running = 0;
  private startedAt = 0;
  private spentMs = 0;
  private unmeasuredChars = 0;
  private handedOverAt = Number.NEGATIVE_INFINITY;
  private charsSinceTurn = 0;
  private lastTurn: Promise<void> = Promise.resolve();

  constructor(limitMs: number = EXEC_SEARCH_MS, deps: SearchClockDeps = REAL_TIME) {
    this.limitMs = limitMs;
    this.msPerChar = limitMs / FROZEN_CLOCK_SEARCH_CHARS;
    this.deps = deps;
  }

  async time<T>(run: () => Promise<T>): Promise<T> {
    if (this.running++ === 0) this.startedAt = this.chargeTextLeftUntimed();
    try {
      return await run();
    } finally {
      if (--this.running === 0) this.spentMs += this.measure() - this.startedAt;
    }
  }

  searchedMs(): number {
    return this.spentMs + this.unmeasuredChars * this.msPerChar;
  }

  overLimit(): boolean {
    if (this.running === 0) return false;
    return this.exceeds(this.measure());
  }

  async admit(chars: number): Promise<boolean> {
    if (this.running === 0) return true;
    this.charsSinceTurn += chars;
    if (this.charsSinceTurn >= CHARS_PER_TURN) {
      this.charsSinceTurn = 0;
      this.lastTurn = this.lastTurn.then(this.deps.turn);
    }
    await this.lastTurn;
    const now = this.measure();
    this.unmeasuredChars += chars;
    this.handedOverAt = now;
    return !this.exceeds(now);
  }

  private chargeTextLeftUntimed(): number {
    const now = this.deps.now();
    if (now > this.handedOverAt) {
      this.spentMs += this.unmeasuredChars * this.msPerChar;
      this.unmeasuredChars = 0;
    }
    return now;
  }

  private measure(): number {
    const now = this.deps.now();
    if (now > this.handedOverAt) this.unmeasuredChars = 0;
    return now;
  }

  private exceeds(now: number): boolean {
    const searchedMs = this.spentMs + now - this.startedAt;
    return searchedMs + this.unmeasuredChars * this.msPerChar > this.limitMs;
  }
}
