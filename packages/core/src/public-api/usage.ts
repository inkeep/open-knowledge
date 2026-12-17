import * as z from 'zod';
import {
  BRAIN_MEASURE_IDS,
  type MeasureId,
  mapMeasures,
  USAGE_MEASURES,
  WORKSPACE_MEASURE_IDS,
} from './usage-measures.ts';

const MeasureUsageSchema = z
  .object({
    unit: z.string().meta({
      description:
        'Unit for `used` and `limit`, such as `bytes` or `count`. One GB equals 1,000,000,000 bytes.',
    }),
    used: z.number().int().nonnegative().meta({
      description:
        'Latest reported usage. Brains report `documentStorage` and `assetStorage` within an hour of changes and count as `0` until first reported.',
    }),
    limit: z.number().int().nonnegative().nullable().meta({
      description:
        'Maximum allowed in `unit`, or `null` when no limit applies at this level (such as brain-level storage).',
    }),
    status: z.string().meta({
      description:
        '`over` means `used` exceeds `limit`. Otherwise `within`; treat unknown statuses as `within`. Check `capabilities` for blocked actions.',
    }),
  })
  .meta({ id: 'MeasureUsage', description: 'Reported usage and limit for one measure.' });

export type MeasureUsage = z.output<typeof MeasureUsageSchema>;

const usageShape = <Id extends MeasureId>(ids: readonly Id[]) =>
  mapMeasures(ids, (id) =>
    MeasureUsageSchema.meta({ description: USAGE_MEASURES[id].description }),
  );

const UNLISTED_MEASURES = 'Ignore unknown measure IDs.';

export const WorkspaceUsageSchema = z.looseObject(usageShape(WORKSPACE_MEASURE_IDS)).meta({
  id: 'WorkspaceUsage',
  description: `Workspace usage and active plan limits by measure ID. ${UNLISTED_MEASURES}`,
});

export type WorkspaceUsage = z.output<typeof WorkspaceUsageSchema>;

export const BrainUsageSchema = z.looseObject(usageShape(BRAIN_MEASURE_IDS)).meta({
  id: 'BrainUsage',
  description: `Brain usage by measure ID. ${UNLISTED_MEASURES}`,
});

export type BrainUsage = z.output<typeof BrainUsageSchema>;
