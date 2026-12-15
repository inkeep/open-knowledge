import { DEFAULT_ARCHIVED_READS_IN_FLIGHT } from './archive-settings.ts';

export interface ArchivedReadsSaturated {
  readonly ok: false;
  readonly reason: 'saturated';
}

export const ARCHIVED_READS_SATURATED: ArchivedReadsSaturated = Object.freeze({
  ok: false,
  reason: 'saturated',
});

export class ArchivedReadGate {
  private readonly cap: number;
  private inFlight = 0;

  constructor(cap: number = DEFAULT_ARCHIVED_READS_IN_FLIGHT) {
    this.cap = cap;
  }

  async admit<T>(read: () => Promise<T>): Promise<T | ArchivedReadsSaturated> {
    if (this.inFlight >= this.cap) return ARCHIVED_READS_SATURATED;
    this.inFlight += 1;
    try {
      return await read();
    } finally {
      this.inFlight -= 1;
    }
  }
}
