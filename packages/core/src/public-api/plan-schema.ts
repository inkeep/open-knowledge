import * as z from 'zod';
import { PLAN_PRICE_PERIODS, WORKSPACE_KINDS } from '../public-api-values.ts';
import { ResourceIdSchemas } from '../resource-ids.ts';
import { responseEnum } from './response-enum.ts';
import { timestampSchema } from './timestamps.ts';

export const planNameSchema = z.string().meta({
  description: 'The plan’s display name.',
});

const limitFields = {
  name: z.string().meta({
    description:
      'Usage measure ID. `brainCount` counts brains in the workspace. `documentStorage` measures editable content in bytes (Documents). `assetStorage` measures uploads such as images, videos and PDFs in bytes (Assets). Display unknown IDs as written.',
  }),
  unit: z.string().meta({
    description:
      '`count` for `brainCount` or `bytes` for storage. One GB equals 1,000,000,000 bytes. Other units may appear.',
  }),
  limit: z.number().int().nonnegative().nullable().meta({
    description: 'Maximum usage in the specified `unit`, or `null` for unlimited usage.',
  }),
};

export const OfferedPlanLimitSchema = z
  .object({
    ...limitFields,
    perSeat: z.boolean().meta({
      description:
        'If true, multiply `limit` by the number of active members, with a minimum of one seat. Otherwise, `limit` applies to the whole workspace.',
    }),
  })
  .meta({ id: 'OfferedPlanLimit', description: 'A usage limit for the plan.' });

export const PlanPriceSchema = z
  .object({
    period: responseEnum(PLAN_PRICE_PERIODS, {
      description: 'Billing period, such as `month` or `year`. Ignore prices with unknown periods.',
    }),
    amount: z.number().int().nonnegative().nullable().meta({
      description:
        'Charge per billing period in the smallest unit of `currency`. Prices without a fixed amount, such as tiered prices, return `null`.',
    }),
    currency: z.string().meta({ description: 'Lowercase ISO code, such as `usd`.' }),
    perSeat: z.boolean().meta({ description: 'Whether `amount` is charged per seat.' }),
  })
  .meta({
    id: 'PlanPrice',
    description: 'Price for one billing period.',
  });

export const PlanIdSchema = ResourceIdSchemas.plan.meta({
  description: 'Plan ID from the workspace’s `plan.id`, such as `plan_01m7p56r9wf3jtg6dpvx1etd74`.',
});

export const PlanSchema = z
  .object({
    id: PlanIdSchema,
    name: planNameSchema,
    workspaceKind: responseEnum(WORKSPACE_KINDS, {
      description: 'Workspace type this plan supports, such as `personal` or `team`.',
    }),
    paid: z.boolean().meta({
      description: 'Whether this is a paid plan. Free plans return `false`.',
    }),
    perSeat: z.boolean().meta({
      description: 'Whether billing is per seat. Each active workspace member counts as one seat.',
    }),
    limits: z.array(OfferedPlanLimitSchema).meta({
      description: 'Plan limits, one per usage measure.',
    }),
    prices: z.array(PlanPriceSchema).meta({
      description:
        'Available prices, at most one per `period`. You can buy any listed period, even if its `amount` is `null`. Empty if no prices are available.',
    }),
    createdAt: timestampSchema('When the plan was added. Older plans use the date tracking began.'),
  })
  .meta({ id: 'Plan', description: 'A workspace plan with its limits and prices.' });
