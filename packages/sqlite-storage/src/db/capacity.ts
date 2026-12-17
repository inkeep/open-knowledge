import {
  CAPACITY_THRESHOLDS,
  DO_SQLITE_LIMIT_BYTES,
} from '@inkeep/openknowledge-core/cloud-constants';
import {
  type BrainCapacityReader,
  type BrainCapacitySnapshot,
  type BrainCapacityState,
  type BrainGrowthKind,
  BrainStorageFullError,
} from '@inkeep/openknowledge-server/storage-runtime';

const STATE_RANK: Readonly<Record<BrainCapacityState, number>> = {
  ok: 0,
  warn: 1,
  critical: 2,
  exhausted: 3,
};

function stateForRatio(ratio: number): BrainCapacityState {
  if (ratio >= CAPACITY_THRESHOLDS.exhausted) return 'exhausted';
  if (ratio >= CAPACITY_THRESHOLDS.critical) return 'critical';
  if (ratio >= CAPACITY_THRESHOLDS.warn) return 'warn';
  return 'ok';
}

export function nextCapacityState(previous: BrainCapacityState, ratio: number): BrainCapacityState {
  const rising = stateForRatio(ratio);
  if (STATE_RANK[rising] >= STATE_RANK[previous]) return rising;
  const sticky = stateForRatio(ratio + CAPACITY_THRESHOLDS.hysteresis);
  return STATE_RANK[sticky] < STATE_RANK[previous] ? sticky : previous;
}

export interface BrainDbCapacity extends BrainCapacityReader {
  sample(): BrainCapacitySnapshot;
  admitsGrowth(incomingBytes: number): boolean;
  assertGrowthAllowed(kind: BrainGrowthKind): void;
}

export type CapacitySampleListener = (
  snapshot: BrainCapacitySnapshot,
  previous: BrainCapacitySnapshot,
) => void;

export interface CapacityTrackerOptions {
  readonly readSize: () => number;
  readonly limitBytes?: number;
  readonly now?: () => number;
  readonly onSample?: CapacitySampleListener;
  readonly initialState?: BrainCapacityState;
}

export function createCapacityTracker(options: CapacityTrackerOptions): BrainDbCapacity {
  const limitBytes = options.limitBytes ?? DO_SQLITE_LIMIT_BYTES;
  if (!Number.isFinite(limitBytes) || limitBytes <= 0) {
    throw new RangeError(`capacity limit must be a positive finite byte count, got ${limitBytes}`);
  }
  const now = options.now ?? Date.now;
  const measure = (previous: BrainCapacityState): BrainCapacitySnapshot => {
    const bytes = options.readSize();
    const ratio = bytes / limitBytes;
    return {
      bytes,
      limitBytes,
      ratio,
      state: nextCapacityState(previous, ratio),
      sampledAt: now(),
    };
  };
  let current: BrainCapacitySnapshot | undefined;
  const latest = (): BrainCapacitySnapshot => {
    current ??= measure(options.initialState ?? 'ok');
    return current;
  };
  const admitsGrowth = (incomingBytes: number): boolean => {
    const snapshot = latest();
    return (
      snapshot.state !== 'exhausted' &&
      stateForRatio((snapshot.bytes + incomingBytes) / limitBytes) !== 'exhausted'
    );
  };
  return {
    snapshot: latest,
    sample() {
      const previous = latest();
      const next = measure(previous.state);
      current = next;
      options.onSample?.(next, previous);
      return next;
    },
    admitsGrowth,
    assertGrowthAllowed(kind) {
      if (!admitsGrowth(0)) throw new BrainStorageFullError(kind, latest());
    },
  };
}

const UNBOUNDED_SNAPSHOT: BrainCapacitySnapshot = Object.freeze({
  bytes: 0,
  limitBytes: Number.POSITIVE_INFINITY,
  ratio: 0,
  state: 'ok',
  sampledAt: 0,
});

export const unboundedCapacity: BrainDbCapacity = Object.freeze({
  snapshot: () => UNBOUNDED_SNAPSHOT,
  sample: () => UNBOUNDED_SNAPSHOT,
  admitsGrowth: () => true,
  assertGrowthAllowed: () => undefined,
});

export interface MeasuredUnboundedCapacityOptions {
  readonly readSize: () => number;
  readonly isOpen: () => boolean;
  readonly now?: () => number;
}

export function createMeasuredUnboundedCapacity(
  options: MeasuredUnboundedCapacityOptions,
): BrainDbCapacity {
  const now = options.now ?? Date.now;
  let last = UNBOUNDED_SNAPSHOT;
  return {
    snapshot() {
      if (options.isOpen())
        last = { ...UNBOUNDED_SNAPSHOT, bytes: options.readSize(), sampledAt: now() };
      return last;
    },
    sample: () => last,
    admitsGrowth: () => true,
    assertGrowthAllowed: () => undefined,
  };
}
