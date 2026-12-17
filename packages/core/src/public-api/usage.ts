import * as z from 'zod';
import { USAGE_STATUSES } from '../public-api-values.ts';
import { responseEnum } from './response-enum.ts';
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
        'Latest reported usage, which can lag: brains report storage up to an hour after it grows and within seconds of a deletion. `0` until first reported. Refusals, not `usage`, decide what is allowed.',
    }),
    limit: z.number().int().nonnegative().nullable().meta({
      description:
        'Maximum allowed in `unit`, or `null` when no limit applies at this level, such as `documentStorage` on a brain, whose plan limit is on the workspace.',
    }),
    status: responseEnum(USAGE_STATUSES, {
      description:
        '`within`, `near` or `over`, computed from `used`: `over` when it exceeds `limit`, `near` from a warning point below it, such as 90% of a plan limit. Treat unknown statuses as `within`. Refusals and `capabilities` decide what is blocked.',
    }),
  })
  .meta({ id: 'MeasureUsage', description: 'Reported usage and limit for one measure.' });

export type MeasureUsage = z.output<typeof MeasureUsageSchema>;
export type KnownMeasureUsage = z.input<typeof MeasureUsageSchema>;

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
export type KnownWorkspaceUsage = z.input<typeof WorkspaceUsageSchema>;

export const BrainUsageSchema = z.looseObject(usageShape(BRAIN_MEASURE_IDS)).meta({
  id: 'BrainUsage',
  description: `Brain usage by measure ID. \`databaseStorage\` holds \`documentStorage\`, \`historyStorage\`, \`trashStorage\` and other data; \`retainedAssetStorage\` holds \`assetStorage\` plus earlier versions and deleted assets not yet erased. ${UNLISTED_MEASURES}`,
});

export type BrainUsage = z.output<typeof BrainUsageSchema>;
export type KnownBrainUsage = z.input<typeof BrainUsageSchema>;
