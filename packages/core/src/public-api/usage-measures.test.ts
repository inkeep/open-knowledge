import { describe, expect, it } from 'vitest';
import {
  BRAIN_MEASURE_IDS,
  MEASURE_IDS,
  mapMeasures,
  STORAGE_MEASURE_IDS,
  USAGE_MEASURES,
  WORKSPACE_MEASURE_IDS,
} from './usage-measures.ts';

describe('usage measures', () => {
  it('measures documents, assets and brains in bytes and counts', () => {
    expect(MEASURE_IDS.map((id) => [id, USAGE_MEASURES[id].unit])).toEqual([
      ['documentStorage', 'bytes'],
      ['assetStorage', 'bytes'],
      ['brainCount', 'count'],
    ]);
  });

  it('builds a record with one value for every measure', () => {
    expect(mapMeasures(MEASURE_IDS, (id) => USAGE_MEASURES[id].unit)).toEqual({
      documentStorage: 'bytes',
      assetStorage: 'bytes',
      brainCount: 'count',
    });
  });

  it('measures every usage on the workspace, and documents and assets as storage', () => {
    expect(WORKSPACE_MEASURE_IDS).toEqual(['documentStorage', 'assetStorage', 'brainCount']);
    expect(STORAGE_MEASURE_IDS).toEqual(['documentStorage', 'assetStorage']);
  });

  it('builds a record with one value for each measure it is given', () => {
    expect(mapMeasures(BRAIN_MEASURE_IDS, (id) => USAGE_MEASURES[id].unit)).toEqual({
      documentStorage: 'bytes',
      assetStorage: 'bytes',
    });
  });

  it('keeps document and asset storage per brain, and brain count only per workspace', () => {
    expect(BRAIN_MEASURE_IDS).toEqual(['documentStorage', 'assetStorage']);
  });
});
