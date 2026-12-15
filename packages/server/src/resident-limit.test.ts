import { describe, expect, test } from 'vitest';
import {
  RESIDENT_LIMIT_REJECTION_REASON,
  ResidentLimitError,
  ResidentSlots,
} from './resident-limit.ts';

function slots(
  resident: Record<string, number>,
  budgetBytes?: number,
  limit = 100,
  loading: Record<string, number | undefined> = {},
) {
  return new ResidentSlots(
    limit,
    () => [...Object.keys(resident), ...Object.keys(loading)],
    budgetBytes === undefined
      ? undefined
      : {
          bytes: budgetBytes,
          unloadedBytes: 10,
          sizeOf: (name) => resident[name],
          loadingSizeOf: (name) => loading[name],
          grownSizeOf: (name, sourceBytes) => (name in resident ? 2 * sourceBytes : undefined),
        },
  );
}

test('without a byte budget only the document count limits residency', () => {
  const capped = slots({ a: 1_000_000, b: 1_000_000 }, undefined, 3);
  expect(capped.reserve('c')).toBeDefined();
  expect(capped.reserve('d')).toBeUndefined();
});

test('a reservation that would carry the resident heap past the budget is refused', () => {
  const budgeted = slots({ a: 60, b: 25 }, 100);
  expect(budgeted.wouldExceed('c')).toBe(false);
  const release = budgeted.reserve('c');
  expect(release).toBeDefined();
  expect(budgeted.reserve('d')).toBeUndefined();
  release?.();
  expect(budgeted.reserve('d')).toBeDefined();
});

test('a resident document is counted at its loaded size, not the unloaded estimate', () => {
  expect(slots({ big: 95 }, 100).wouldExceed('next')).toBe(true);
  expect(slots({ small: 5 }, 100).wouldExceed('next')).toBe(false);
});

test('one document always fits when nothing else is resident, whatever its size', () => {
  expect(slots({}, 100).wouldExceed('huge')).toBe(false);
  expect(slots({ huge: 500 }, 100).wouldExceed('huge')).toBe(false);
});

test('a document already resident stays writable while the loaded heap exceeds the budget', () => {
  const over = slots({ a: 80, b: 70 }, 100);
  expect(over.wouldExceed('a')).toBe(false);
  const release = over.reserve('b');
  expect(release).toBeDefined();
  release?.();
  expect(over.wouldExceed('c')).toBe(true);
});

test('a document starting to load is admitted only within the budget, counting itself', () => {
  const loading = slots({ a: 80, b: 70 }, 100);
  expect(loading.loadWouldExceed('b')).toBe(true);
  expect(slots({ a: 60 }, 100).loadWouldExceed('a')).toBe(false);
});

test('pressure diagnostics identify the enforcing budget and unknown-source charge', () => {
  const budgeted = slots({ held: 95 }, 100);
  expect(budgeted.snapshot('incoming')).toMatchObject({
    reason: 'heap-bytes',
    documents: 2,
    document_limit: 100,
    heap_bytes: 105,
    heap_limit: 100,
    estimated_documents: 1,
    estimated_bytes: 10,
  });
  expect(budgeted.reserve('incoming')).toBeUndefined();
  const counted = slots({ held: 95 }, 100, 1);
  expect(counted.snapshot('incoming')).toMatchObject({ reason: 'count', documents: 2 });
  expect(counted.reserve('incoming')).toBeUndefined();
});

test('diagnostics preserve reservation bypasses and do not create reservations', () => {
  const budgeted = slots({ first: 80, second: 70 }, 100);
  expect(budgeted.snapshot('first', true)).toMatchObject({
    reason: 'none',
    heap_evaluated: false,
  });
  expect(budgeted.snapshot('incoming')).toMatchObject({ reason: 'heap-bytes', reservations: 0 });
  expect(budgeted.occupied).toBe(2);
  expect(budgeted.isReserved('incoming')).toBe(false);
});

test('live growth charges the budget the grown size of the page, not its source bytes', () => {
  const budgeted = slots({ growing: 40, other: 20 }, 100);
  expect(budgeted.growthFits('growing', 10, 40)).toBe(true);
  expect(budgeted.growthFits('growing', 10, 41)).toBe(false);
  expect(budgeted.growthFits('growing', 50, 45)).toBe(true);
  expect(budgeted.growthFits('unmeasured', 0, 1_000)).toBe(true);
});

test('a reservation for a page with a known stored size is charged its loading charge', () => {
  const budgeted = slots({ held: 50 }, 100);
  expect(budgeted.wouldExceed('big', 60)).toBe(true);
  expect(budgeted.reserve('big', 60)).toBeUndefined();
  const release = budgeted.reserve('big', 40);
  expect(release).toBeDefined();
  expect(budgeted.snapshot('incoming')).toMatchObject({
    reason: 'none',
    heap_bytes: 100,
    estimated_documents: 2,
    estimated_bytes: 50,
  });
  release?.();
  expect(budgeted.snapshot('incoming')).toMatchObject({ heap_bytes: 60 });
});

test('a page starting to load with a known stored size is admitted against its loading charge', () => {
  expect(slots({ held: 50 }, 100, 100, { big: 60 }).loadWouldExceed('big')).toBe(true);
  expect(slots({ held: 50 }, 100, 100, { big: 40 }).loadWouldExceed('big')).toBe(false);
});

test('a page still loading holds its loading charge against the next admission', () => {
  const budgeted = slots({ held: 30 }, 100, 100, { first: 60 });
  expect(budgeted.snapshot()).toMatchObject({
    reason: 'none',
    heap_bytes: 90,
    estimated_documents: 1,
    estimated_bytes: 60,
  });
  expect(budgeted.wouldExceed('second', 20)).toBe(true);
  expect(budgeted.reserve('second', 5)).toBeDefined();
});

test('a page loading with no readable stored size is charged the unloaded estimate', () => {
  const budgeted = slots({ held: 85 }, 100, 100, { fresh: undefined });
  expect(budgeted.snapshot()).toMatchObject({ heap_bytes: 95, estimated_bytes: 10 });
  expect(budgeted.loadWouldExceed('next')).toBe(true);
});

test('a loaded page is charged its loaded size, not a loading charge recorded for it', () => {
  const budgeted = slots({ loaded: 5, other: 10 }, 100, 100, { loaded: 90 });
  expect(budgeted.snapshot()).toMatchObject({ heap_bytes: 15, estimated_documents: 0 });
});

describe('ResidentLimitError', () => {
  test('carries the reason Hocuspocus copies into its PermissionDenied frame', () => {
    const error = new ResidentLimitError();

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('ResidentLimitError');
    expect(error.message).toBe('The resident-document limit has been reached.');
    expect(error.reason).toBe(RESIDENT_LIMIT_REJECTION_REASON);
    expect(error.reason).toBe('resident-limit');
  });

  test('a reasonless error would leave the frame on the generic permission-denied reason', () => {
    const plain = new Error('The resident-document limit has been reached.') as Error & {
      reason?: string;
    };

    expect(plain.reason ?? 'permission-denied').toBe('permission-denied');
    expect(new ResidentLimitError().reason ?? 'permission-denied').toBe('resident-limit');
  });
});
