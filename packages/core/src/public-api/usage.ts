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
        'Last reported usage. Each brain reports `documentStorage` and `assetStorage` within an hour of a change. A brain contributes zero until its first report.',
    }),
    limit: z.number().int().nonnegative().nullable().meta({
      description:
        'Maximum usage in `unit`, or `null` when this level has no limit, as for `documentStorage` and `assetStorage` on a brain. Workspace limits come from the active plan, or the plan offered for the workspace type when billing is off.',
    }),
    status: z.string().meta({
      description:
        '`over` when `used` exceeds `limit`, otherwise `within`; treat unknown values as `within`. `capabilities` says what you can do: `brainCount` is `within` at the limit, yet no brain can be added.',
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
