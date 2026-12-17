import type { ReceivedWarning } from '@inkeep/openknowledge-core/public-api';
import { afterEach, expect, test } from 'vitest';
import { switchBrainScope } from './brain-scope';
import {
  __resetStorageUsageForTests,
  noteRetainedAssetUsage,
  recordCreateStorageWarning,
} from './storage-usage-store';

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

test('a brain switch lets the next brain warn on its first crossing', () => {
  expect(recordCreateStorageWarning(nearLimit('first'))).toEqual({ kind: 'warn', detail: 'first' });

  switchBrainScope({ brainPath: '/brains/next' });

  expect(recordCreateStorageWarning(nearLimit('next'))).toEqual({ kind: 'warn', detail: 'next' });
});

const retained = (status: 'within' | 'near' | 'over') => ({
  unit: 'bytes' as const,
  used: 0,
  limit: 100,
  status,
});

test('a usage read with stored uploads back within the limit lets the next crossing warn again', () => {
  expect(recordCreateStorageWarning(nearLimit('first'))).toEqual({ kind: 'warn', detail: 'first' });
  expect(recordCreateStorageWarning(nearLimit('second'))).toEqual({ kind: 'quiet' });
  noteRetainedAssetUsage(retained('within'));
  expect(recordCreateStorageWarning(nearLimit('third'))).toEqual({ kind: 'warn', detail: 'third' });
});

test('a usage read still near or over the limit does not spend or restore the warning', () => {
  expect(recordCreateStorageWarning(nearLimit('first'))).toEqual({ kind: 'warn', detail: 'first' });
  noteRetainedAssetUsage(retained('near'));
  noteRetainedAssetUsage(retained('over'));
  noteRetainedAssetUsage(undefined);
  expect(recordCreateStorageWarning(nearLimit('second'))).toEqual({ kind: 'quiet' });
});
