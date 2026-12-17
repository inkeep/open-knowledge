import {
  BRAIN_MEASURE_IDS,
  type BrainMeasureId,
  type BrainUsage,
  brainLimitOf,
  type MeasureRecord,
  mapMeasures,
  USAGE_MEASURES,
  usageStatusOf,
} from '@inkeep/openknowledge-core/public-api';

export function brainUsageAt(used: Partial<MeasureRecord<BrainMeasureId, number>>): BrainUsage {
  return mapMeasures(BRAIN_MEASURE_IDS, (id) => {
    const limit = brainLimitOf(id);
    const amount = used[id] ?? 0;
    return {
      unit: USAGE_MEASURES[id].unit,
      used: amount,
      limit: limit?.limit ?? null,
      status: usageStatusOf(amount, limit),
    };
  });
}
