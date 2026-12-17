import { describe, expect, it } from 'vitest';
import {
  BRAIN_MEASURE_IDS,
  brainLimitOf,
  MEASURE_IDS,
  mapMeasures,
  PLAN_STORAGE_MEASURE_IDS,
  planLimitNearFrom,
  USAGE_MEASURES,
  WORKSPACE_MEASURE_IDS,
} from './usage-measures.ts';

describe('usage measures', () => {
  it('measures storage in bytes and brains as a count', () => {
    expect(MEASURE_IDS.map((id) => [id, USAGE_MEASURES[id].unit])).toEqual([
      ['documentStorage', 'bytes'],
      ['assetStorage', 'bytes'],
      ['brainCount', 'count'],
      ['databaseStorage', 'bytes'],
      ['retainedAssetStorage', 'bytes'],
      ['historyStorage', 'bytes'],
      ['trashStorage', 'bytes'],
    ]);
  });

  it('builds a record with one value for each measure it is given', () => {
    expect(mapMeasures(WORKSPACE_MEASURE_IDS, (id) => USAGE_MEASURES[id].unit)).toEqual({
      documentStorage: 'bytes',
      assetStorage: 'bytes',
      brainCount: 'count',
    });
  });

  it('keeps only the plan measures on the workspace', () => {
    expect(WORKSPACE_MEASURE_IDS).toEqual(['documentStorage', 'assetStorage', 'brainCount']);
  });

  it('sums only document and asset storage from brains into plan storage', () => {
    expect(PLAN_STORAGE_MEASURE_IDS).toEqual(['documentStorage', 'assetStorage']);
  });

  it('keeps plan storage and the brain-only measures per brain, and brain count only per workspace', () => {
    expect(BRAIN_MEASURE_IDS).toEqual([
      'documentStorage',
      'assetStorage',
      'databaseStorage',
      'retainedAssetStorage',
      'historyStorage',
      'trashStorage',
    ]);
  });
});

describe('brain limits', () => {
  it('caps the database at 9.5 GB, near from 8.5 GB', () => {
    expect(brainLimitOf('databaseStorage')).toEqual({
      limit: 9_500_000_000,
      nearFrom: 8_500_000_000,
    });
  });

  it('caps retained assets at the 100 GB quota, near from 80 GB', () => {
    expect(brainLimitOf('retainedAssetStorage')).toEqual({
      limit: 100_000_000_000,
      nearFrom: 80_000_000_000,
    });
  });

  it('gives history, trash and plan storage no limit on a brain', () => {
    expect(
      mapMeasures(
        ['documentStorage', 'assetStorage', 'historyStorage', 'trashStorage'] as const,
        brainLimitOf,
      ),
    ).toEqual({
      documentStorage: null,
      assetStorage: null,
      historyStorage: null,
      trashStorage: null,
    });
  });
});

describe('plan limits', () => {
  it.each([
    [2_000_000_000, 1_800_000_000],
    [10_000_000_000, 9_000_000_000],
    [3, 3],
    [10, 9],
  ])('a plan limit of %i is near from %i', (limit, nearFrom) => {
    expect(planLimitNearFrom(limit)).toBe(nearFrom);
  });
});
