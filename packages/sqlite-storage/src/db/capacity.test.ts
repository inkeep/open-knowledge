import {
  CAPACITY_THRESHOLDS,
  DO_SQLITE_LIMIT_BYTES,
  thresholdOf,
} from '@inkeep/openknowledge-core/cloud-constants';
import { USAGE_MEASURES } from '@inkeep/openknowledge-core/public-api';
import {
  type BrainCapacitySnapshot,
  type BrainCapacityState,
  BrainStorageFullError,
  brainSpaceOf,
  isBrainStorageFullError,
} from '@inkeep/openknowledge-server/storage-runtime';
import { describe, expect, test } from 'vitest';
import { createCapacityTracker, nextCapacityState, unboundedCapacity } from './capacity.ts';

describe('nextCapacityState', () => {
  test.each([
    ['ok', 0.69, 'ok'],
    ['ok', 0.7, 'warn'],
    ['ok', 0.85, 'critical'],
    ['ok', 0.951, 'exhausted'],
    ['warn', 0.9, 'critical'],
    ['critical', 0.96, 'exhausted'],
  ] as const)('rises from %s at ratio %s to %s', (previous, ratio, expected) => {
    expect(nextCapacityState(previous, ratio)).toBe(expected);
  });

  test.each([
    ['exhausted', 0.93, 'exhausted'],
    ['exhausted', 0.921, 'exhausted'],
    ['exhausted', 0.919, 'critical'],
    ['exhausted', 0.5, 'ok'],
    ['critical', 0.83, 'critical'],
    ['critical', 0.81, 'warn'],
    ['warn', 0.68, 'warn'],
    ['warn', 0.66, 'ok'],
  ] as const)(
    'falls from %s at ratio %s only past the hysteresis band: %s',
    (previous, ratio, expected) => {
      expect(nextCapacityState(previous, ratio)).toBe(expected);
    },
  );
});

describe('createCapacityTracker', () => {
  function tracker(initialBytes: number, limitBytes = 1000) {
    let bytes = initialBytes;
    const samples: Array<[BrainCapacitySnapshot, BrainCapacitySnapshot]> = [];
    const capacity = createCapacityTracker({
      readSize: () => bytes,
      limitBytes,
      now: () => 42,
      onSample: (snapshot, previous) => samples.push([snapshot, previous]),
    });
    return {
      capacity,
      samples,
      setBytes(next: number) {
        bytes = next;
      },
    };
  }

  test('does not read storage until a snapshot or gate check needs it', () => {
    let reads = 0;
    const capacity = createCapacityTracker({
      readSize: () => {
        reads += 1;
        return 0;
      },
    });
    expect(reads).toBe(0);
    capacity.assertGrowthAllowed('collab-edit');
    capacity.snapshot();
    expect(reads).toBe(1);
  });

  test('measures on first use without reporting a sample', () => {
    const { capacity, samples } = tracker(800);
    expect(capacity.snapshot()).toEqual({
      bytes: 800,
      limitBytes: 1000,
      ratio: 0.8,
      state: 'warn',
      sampledAt: 42,
    });
    expect(samples).toEqual([]);
  });

  test('reports each sample with the snapshot it replaced', () => {
    const { capacity, samples, setBytes } = tracker(100);
    expect(capacity.snapshot().state).toBe('ok');
    setBytes(960);
    capacity.sample();
    expect(samples).toHaveLength(1);
    expect(samples[0]?.[1].state).toBe('ok');
    expect(samples[0]?.[0].state).toBe('exhausted');
    expect(capacity.snapshot().state).toBe('exhausted');
  });

  test('refuses growth only while exhausted, carrying the kind and snapshot', () => {
    const { capacity, setBytes } = tracker(940);
    expect(() => capacity.assertGrowthAllowed('collab-edit')).not.toThrow();

    setBytes(950);
    capacity.sample();
    let refusal: unknown;
    try {
      capacity.assertGrowthAllowed('agent-write');
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(BrainStorageFullError);
    expect(isBrainStorageFullError(refusal)).toBe(true);
    expect(refusal).toMatchObject({
      reason: 'project-storage-full',
      kind: 'agent-write',
      snapshot: { bytes: 950, state: 'exhausted' },
    });

    setBytes(925);
    capacity.sample();
    expect(() => capacity.assertGrowthAllowed('agent-write')).toThrow(BrainStorageFullError);

    setBytes(900);
    capacity.sample();
    expect(capacity.snapshot().state).toBe('critical');
    expect(() => capacity.assertGrowthAllowed('agent-write')).not.toThrow();
  });

  test('defaults to the decimal 10 GB Durable Object cap', () => {
    const capacity = createCapacityTracker({ readSize: () => 9_500_000_000 });
    expect(capacity.snapshot()).toMatchObject({
      limitBytes: DO_SQLITE_LIMIT_BYTES,
      ratio: 0.95,
      state: 'exhausted',
    });
  });

  test('a tracker seeded `exhausted` at 0.93 stays `exhausted` and refuses growth', () => {
    const capacity = createCapacityTracker({
      readSize: () => 930,
      limitBytes: 1000,
      initialState: 'exhausted',
    });
    expect(capacity.snapshot().state).toBe('exhausted');
    expect(() => capacity.assertGrowthAllowed('agent-write')).toThrow(BrainStorageFullError);
  });

  test('an unseeded tracker at 0.93 opens `critical` and allows growth', () => {
    const capacity = createCapacityTracker({ readSize: () => 930, limitBytes: 1000 });
    expect(capacity.snapshot().state).toBe('critical');
    expect(() => capacity.assertGrowthAllowed('agent-write')).not.toThrow();
  });

  test.each([
    ['exhausted', 919, 'critical'],
    ['exhausted', 500, 'ok'],
    ['critical', 830, 'critical'],
    ['critical', 810, 'warn'],
    ['ok', 960, 'exhausted'],
    ['warn', 860, 'critical'],
  ] as const)(
    'a tracker seeded %s at %s bytes of 1000 opens %s',
    (initialState, bytes, expected) => {
      const capacity = createCapacityTracker({
        readSize: () => bytes,
        limitBytes: 1000,
        initialState,
      });
      expect(capacity.snapshot().state).toBe(expected);
    },
  );

  test('rejects a non-positive limit', () => {
    expect(() => createCapacityTracker({ readSize: () => 0, limitBytes: 0 })).toThrow(RangeError);
  });
});

describe('the published space points match the enforced transitions', () => {
  function spreadOfLimits(): number[] {
    const limits = [10_000_000_000, 101, 103, 997, 1_001, 4_000_001, 9_999_999_967];
    let seed = 0x2545f491;
    for (let i = 0; i < 2_000; i += 1) {
      seed = (seed * 48_271) % 2_147_483_647;
      limits.push(101 + Math.floor((seed / 2_147_483_647) * 20_000_000_000));
    }
    return limits;
  }

  function spaceAt(limitBytes: number, bytes: number, initialState: BrainCapacityState) {
    return brainSpaceOf(
      createCapacityTracker({ readSize: () => bytes, limitBytes, initialState }).snapshot(),
    );
  }

  test('near_full and full start at warnAtBytes and stopBytes and end below resumeBelowBytes', () => {
    for (const limit of spreadOfLimits()) {
      const { stopBytes } = spaceAt(limit, 0, 'ok');
      const warnAtBytes = thresholdOf(limit, CAPACITY_THRESHOLDS.critical);
      if (stopBytes === null) {
        throw new Error(`no points for limit ${limit}`);
      }
      const nearFullResume = spaceAt(limit, warnAtBytes, 'critical').resumeBelowBytes;
      const fullResume = spaceAt(limit, stopBytes, 'exhausted').resumeBelowBytes;
      if (nearFullResume === null || fullResume === null) {
        throw new Error(`no resume points for limit ${limit}`);
      }
      const observed = {
        belowWarnAt: spaceAt(limit, warnAtBytes - 1, 'ok').state,
        atWarnAt: spaceAt(limit, warnAtBytes, 'ok').state,
        belowStop: spaceAt(limit, stopBytes - 1, 'critical').state,
        atStop: spaceAt(limit, stopBytes, 'critical').state,
        atNearFullResume: spaceAt(limit, nearFullResume, 'critical').state,
        belowNearFullResume: spaceAt(limit, nearFullResume - 1, 'critical').state,
        atFullResume: spaceAt(limit, fullResume, 'exhausted').state,
        belowFullResume: spaceAt(limit, fullResume - 1, 'exhausted').state,
      };
      expect({ limit, ...observed }).toEqual({
        limit,
        belowWarnAt: 'ok',
        atWarnAt: 'near_full',
        belowStop: 'near_full',
        atStop: 'full',
        atNearFullResume: 'near_full',
        belowNearFullResume: 'ok',
        atFullResume: 'full',
        belowFullResume: 'near_full',
      });
    }
  });
});

test('the databaseStorage measure is near and over where the default tracker turns near full and full', () => {
  const { limit, nearFrom } = USAGE_MEASURES.databaseStorage.brainLimit;
  const stateAt = (bytes: number, initialState: BrainCapacityState) =>
    createCapacityTracker({ readSize: () => bytes, initialState }).snapshot().state;
  expect({
    belowNear: stateAt(nearFrom - 1, 'ok'),
    atNear: stateAt(nearFrom, 'ok'),
    belowLimit: stateAt(limit - 1, 'critical'),
    atLimit: stateAt(limit, 'critical'),
  }).toEqual({
    belowNear: 'warn',
    atNear: 'critical',
    belowLimit: 'critical',
    atLimit: 'exhausted',
  });
});

test('unboundedCapacity never refuses', () => {
  expect(unboundedCapacity.sample().state).toBe('ok');
  expect(() => unboundedCapacity.assertGrowthAllowed('comment')).not.toThrow();
});
