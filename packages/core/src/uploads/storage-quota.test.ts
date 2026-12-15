import { describe, expect, test } from 'vitest';
import { storageQuotaFigures } from './storage-quota.ts';

const QUOTA = 'urn:openknowledge:error:storage-quota-exceeded';

describe('storageQuotaFigures', () => {
  test('returns the three figures of a quota refusal that carries all of them', () => {
    expect(
      storageQuotaFigures({ type: QUOTA, limitBytes: 100, usedBytes: 90, requestedBytes: 20 }),
    ).toEqual({ limitBytes: 100, usedBytes: 90, requestedBytes: 20 });
  });

  test.each([
    ['limitBytes', { usedBytes: 90, requestedBytes: 20 }],
    ['usedBytes', { limitBytes: 100, requestedBytes: 20 }],
    ['requestedBytes', { limitBytes: 100, usedBytes: 90 }],
  ])('returns nothing for a quota refusal missing %s', (_missing, figures) => {
    expect(storageQuotaFigures({ type: QUOTA, ...figures })).toBeUndefined();
  });

  test('returns nothing for another problem type even when it carries figures', () => {
    expect(
      storageQuotaFigures({
        type: 'urn:openknowledge:error:storage-full',
        limitBytes: 100,
        usedBytes: 90,
        requestedBytes: 20,
      }),
    ).toBeUndefined();
  });
});
