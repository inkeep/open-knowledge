import type { ReceivedWarning } from '@inkeep/openknowledge-core/public-api';
import type { StorageUsage } from '@inkeep/openknowledge-core/uploads';
import { afterEach, expect, test } from 'vitest';
import { switchBrainScope } from './brain-scope';
import {
  __resetStorageUsageForTests,
  getStorageUsage,
  recordCreateStorageWarning,
  setStorageUsage,
  subscribeStorageUsage,
} from './storage-usage-store';

const usage = (usedBytes: number): StorageUsage => ({
  usedBytes,
  reservedBytes: 0,
  limitBytes: 1_000,
  warnAtBytes: 800,
});

const nearLimit = (detail: string): ReceivedWarning[] => [
  { code: 'capacity_near_full', detail: 'The brain is near its capacity.' },
  { code: 'storage_near_limit', detail },
];

afterEach(() => {
  __resetStorageUsageForTests();
});

test('a create past the warning line warns once with its detail, and a create without one lets the next warn again', () => {
  expect(recordCreateStorageWarning(nearLimit('uses 850 B'))).toEqual({
    kind: 'warn',
    detail: 'uses 850 B',
  });
  expect(recordCreateStorageWarning(nearLimit('uses 860 B'))).toEqual({ kind: 'quiet' });
  expect(
    recordCreateStorageWarning([{ code: 'capacity_near_full', detail: 'The brain is near.' }]),
  ).toEqual({ kind: 'quiet' });
  expect(recordCreateStorageWarning(nearLimit('uses 870 B'))).toEqual({
    kind: 'warn',
    detail: 'uses 870 B',
  });
  expect(recordCreateStorageWarning(undefined)).toEqual({ kind: 'quiet' });
  expect(recordCreateStorageWarning(nearLimit('uses 880 B'))).toEqual({
    kind: 'warn',
    detail: 'uses 880 B',
  });
});

test('a usage read below the warning line lets the next crossing warn again', () => {
  expect(recordCreateStorageWarning(nearLimit('first'))).toEqual({ kind: 'warn', detail: 'first' });
  expect(recordCreateStorageWarning(nearLimit('second'))).toEqual({ kind: 'quiet' });
  setStorageUsage(usage(500));
  expect(recordCreateStorageWarning(nearLimit('third'))).toEqual({ kind: 'warn', detail: 'third' });
});

test('a usage read at or above the warning line neither warns nor spends the next warning', () => {
  setStorageUsage(usage(900));
  expect(recordCreateStorageWarning(nearLimit('first'))).toEqual({ kind: 'warn', detail: 'first' });
  setStorageUsage(usage(960));
  expect(recordCreateStorageWarning(nearLimit('second'))).toEqual({ kind: 'quiet' });
});

test('subscribers hear each new figure a usage read records', () => {
  const heard: Array<number | undefined> = [];
  const unsubscribe = subscribeStorageUsage(() => heard.push(getStorageUsage()?.usedBytes));
  setStorageUsage(usage(100));
  setStorageUsage(usage(810));
  unsubscribe();
  setStorageUsage(usage(200));
  expect(heard).toEqual([100, 810]);
});

test('a brain switch forgets the last brain’s figures and lets the next brain warn on its first crossing', () => {
  const heard: Array<number | undefined> = [];
  setStorageUsage(usage(850));
  expect(recordCreateStorageWarning(nearLimit('first'))).toEqual({ kind: 'warn', detail: 'first' });
  const unsubscribe = subscribeStorageUsage(() => heard.push(getStorageUsage()?.usedBytes));

  switchBrainScope({ brainPath: '/brains/next' });

  expect(getStorageUsage()).toBeUndefined();
  expect(recordCreateStorageWarning(nearLimit('next'))).toEqual({ kind: 'warn', detail: 'next' });
  unsubscribe();
  expect(heard).toEqual([undefined]);
});
