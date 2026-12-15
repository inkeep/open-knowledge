import { startOperation } from './operation-tracing.ts';
import { getMeter } from './telemetry-api.ts';

export const BRAIN_BUSY_TYPE = 'urn:openknowledge:error:brain-busy';

export type BrainBusyReason =
  | 'queue-full'
  | 'queue-timeout'
  | 'resident-limit'
  | 'session-limit'
  | 'document-closing'
  | 'document-settling';

export class BrainBusyError extends Error {
  readonly reason: BrainBusyReason;
  readonly retryAfterSeconds: number;

  constructor(reason: BrainBusyReason, retryAfterSeconds: number) {
    super(
      reason === 'resident-limit'
        ? "This brain has reached its limit on open documents, by count or by memory, so another one can't start right now. It clears as other documents go idle."
        : reason === 'session-limit'
          ? 'This brain has too many open documents to start another one right now.'
          : reason === 'document-closing'
            ? 'This document is being renamed or deleted.'
            : reason === 'document-settling'
              ? 'This document is settling an earlier change.'
              : 'This brain is busy with other agent writes.',
    );
    this.name = 'ProjectBusyError';
    this.reason = reason;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export interface BrainWorkBudgetOptions {
  readonly capacity: number;
  readonly maxQueued: number;
  readonly maxWaitMs: number;
}

export const DEFAULT_BRAIN_WORK_BUDGET: BrainWorkBudgetOptions = {
  capacity: 8,
  maxQueued: 64,
  maxWaitMs: 5_000,
};

export const COLD_DOCUMENT_WORK_COST = 4;
export const WARM_DOCUMENT_WORK_COST = 1;

const SERVICE_ESTIMATE_WEIGHT = 0.2;
const INITIAL_SERVICE_ESTIMATE_MS = 50;

interface Waiter {
  readonly cost: number;
  readonly start: () => void;
}

let refusalCounter: ReturnType<ReturnType<typeof getMeter>['createCounter']> | null = null;

function recordRefusal(reason: BrainBusyReason): void {
  refusalCounter ||= getMeter().createCounter('ok.brain.agent_work.refused_total', {
    description:
      'Agent writes a brain refused before mutating anything because its per-brain work budget was saturated.',
    unit: '{writes}',
  });
  refusalCounter.add(1, { reason });
}

export function residentLimitRefusal(retryAfterSeconds = 5): BrainBusyError {
  recordRefusal('resident-limit');
  return new BrainBusyError('resident-limit', retryAfterSeconds);
}

export function recordSessionLimitRefusal(): void {
  recordRefusal('session-limit');
}

export function documentClosingRefusal(retryAfterSeconds = 1): BrainBusyError {
  recordRefusal('document-closing');
  return new BrainBusyError('document-closing', retryAfterSeconds);
}

export function documentSettlingRefusal(retryAfterSeconds = 1): BrainBusyError {
  recordRefusal('document-settling');
  return new BrainBusyError('document-settling', retryAfterSeconds);
}

export class BrainWorkBudget {
  readonly options: BrainWorkBudgetOptions;
  private inFlight = 0;
  private readonly waiting: Waiter[] = [];
  private serviceEstimateMs = INITIAL_SERVICE_ESTIMATE_MS;

  constructor(options: BrainWorkBudgetOptions = DEFAULT_BRAIN_WORK_BUDGET) {
    for (const [name, value] of Object.entries(options))
      if (!Number.isSafeInteger(value) || value < (name === 'maxQueued' ? 0 : 1))
        throw new Error(`Project work budget ${name} must be a positive safe integer.`);
    this.options = options;
  }

  get active(): number {
    return this.inFlight;
  }

  get queued(): number {
    return this.waiting.length;
  }

  private retryAfterSeconds(): number {
    return Math.max(1, Math.ceil(this.options.maxWaitMs / 1000));
  }

  private projectedWaitMs(): number {
    const queuedCost = this.waiting.reduce((sum, waiter) => sum + waiter.cost, 0);
    return ((queuedCost + this.inFlight) / this.options.capacity) * this.serviceEstimateMs;
  }

  async run<T>(requestedCost: number, work: () => Promise<T>): Promise<T> {
    const cost = Math.min(Math.max(1, Math.ceil(requestedCost)), this.options.capacity);
    const operation = startOperation('agent.admission', {
      active_requests: this.inFlight,
      queue_depth: this.waiting.length,
    });
    const enqueuedAt = Date.now();
    if (this.waiting.length === 0 && this.inFlight + cost <= this.options.capacity) {
      this.inFlight += cost;
    } else {
      const reason: BrainBusyReason | undefined =
        this.waiting.length >= this.options.maxQueued
          ? 'queue-full'
          : this.projectedWaitMs() > this.options.maxWaitMs
            ? 'queue-timeout'
            : undefined;
      if (reason) {
        operation.end('refused');
        recordRefusal(reason);
        throw new BrainBusyError(reason, this.retryAfterSeconds());
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = this.waiting.indexOf(waiter);
          if (index === -1) return;
          this.waiting.splice(index, 1);
          operation.set({ wait_ms: Date.now() - enqueuedAt });
          operation.end('refused');
          recordRefusal('queue-timeout');
          reject(new BrainBusyError('queue-timeout', this.retryAfterSeconds()));
          this.drain();
        }, this.options.maxWaitMs);
        const waiter: Waiter = {
          cost,
          start: () => {
            clearTimeout(timer);
            resolve();
          },
        };
        this.waiting.push(waiter);
      });
    }
    operation.set({ wait_ms: Date.now() - enqueuedAt });
    operation.end('ok');
    const started = Date.now();
    try {
      return await work();
    } finally {
      this.serviceEstimateMs +=
        SERVICE_ESTIMATE_WEIGHT * (Date.now() - started - this.serviceEstimateMs);
      this.inFlight -= cost;
      this.drain();
    }
  }

  private drain(): void {
    for (let head = this.waiting[0]; head; head = this.waiting[0]) {
      if (this.inFlight + head.cost > this.options.capacity) return;
      this.waiting.shift();
      this.inFlight += head.cost;
      head.start();
    }
  }
}
