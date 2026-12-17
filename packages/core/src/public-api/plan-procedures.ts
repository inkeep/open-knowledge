import * as z from 'zod';
import { WORKSPACE_KINDS } from '../public-api-values.ts';
import { ResourceIdSchemas } from '../resource-ids.ts';
import { procedure } from './define.ts';
import { IncludeTotalCountSchema, ListTotalCountSchema } from './list-count.ts';
import { newestFirst } from './list-order.ts';
import { PlanIdSchema, PlanSchema } from './plan-schema.ts';
import { responseEnum } from './response-enum.ts';
import { CursorSchema, LimitSchema, NextCursorSchema, PAGE_PAGINATION } from './schemas.ts';
import { timestampSchema } from './timestamps.ts';

const planCatalogPermission = {
  requires: { kind: 'authenticated-account' },
  text: 'Requires a signed-in account. Workspace membership is optional.',
} as const;

const PlanPageSchema = z.object({
  items: z.array(PlanSchema).meta({ description: 'Plans on this page.' }),
  nextCursor: NextCursorSchema,
  totalCount: ListTotalCountSchema,
});

const PlanListInputSchema = z.strictObject({
  cursor: CursorSchema,
  limit: LimitSchema,
  includeTotalCount: IncludeTotalCountSchema,
  workspaceKind: z.enum(WORKSPACE_KINDS).optional().meta({
    description: 'Filter plans by workspace type.',
  }),
});

export type PlanListInput = z.output<typeof PlanListInputSchema>;

export const listPlans = procedure(
  {
    method: 'GET',
    path: '/v1/plans',
    operationId: 'plans_list',
    summary: 'List plans',
    description:
      'Lists current plans, prices and limits by workspace type. `prices` can be empty with billing enabled. When billing is disabled, unfiltered `trialOffers_list` returns an empty list.',
  },
  {
    credentials: 'api-client',
    defaultOrder: newestFirst(),
    permission: planCatalogPermission,
    stability: 'stable',
    effect: 'read',
    pagination: PAGE_PAGINATION,
  },
)
  .input(PlanListInputSchema)
  .output(PlanPageSchema);

export const getPlan = procedure(
  {
    method: 'GET',
    path: '/v1/plans/{planId}',
    operationId: 'plans_get',
    summary: 'Get a plan',
    description: 'Returns a plan by ID, including discontinued plans.',
  },
  {
    credentials: 'api-client',
    permission: planCatalogPermission,
    stability: 'stable',
    effect: 'read',
  },
)
  .errors({ NOT_FOUND: {} })
  .input(z.strictObject({ planId: PlanIdSchema }))
  .output(PlanSchema);

const TrialOfferIdSchema = ResourceIdSchemas.trialOffer.meta({
  description: 'Trial offer ID. Treat it as opaque.',
});

export const TrialOfferSchema = z
  .object({
    id: TrialOfferIdSchema,
    name: z.string().meta({ description: 'Display name of the trial offer.' }),
    planId: PlanIdSchema.meta({
      description: 'Plan ID for the trial. Use `plans_get` to look up the plan.',
    }),
    workspaceKind: responseEnum(WORKSPACE_KINDS).nullable().meta({
      description:
        'Workspace type that receives this offer automatically at creation, such as `personal` or `team`. Each type has at most one offer. `null` means the offer is not automatic.',
    }),
    days: z.number().int().positive().nullable().meta({
      description:
        'Trial duration in days from the start date. `null` for trials with a fixed `endsAt`.',
    }),
    endsAt: z.iso.datetime().nullable().meta({
      description:
        'Fixed end time for trials under this offer, or `null` when `days` sets the duration.',
    }),
    createdAt: timestampSchema(
      'When the trial offer was added. Older entries use the date tracking began.',
    ),
  })
  .meta({
    id: 'TrialOffer',
    description:
      'A free trial of a paid plan. Exactly one of `days` and `endsAt` sets the duration. A matching `workspaceKind` automatically starts the trial when a workspace is created, unless the offer has expired.',
  });

const TrialOfferPageSchema = z.object({
  items: z.array(TrialOfferSchema).meta({
    description: 'Trial offers on this page. Empty when billing is disabled.',
  }),
  nextCursor: NextCursorSchema,
  totalCount: ListTotalCountSchema,
});

const TrialOfferListInputSchema = z.strictObject({
  cursor: CursorSchema,
  limit: LimitSchema,
  includeTotalCount: IncludeTotalCountSchema,
  workspaceKind: z.enum(WORKSPACE_KINDS).optional().meta({
    description:
      'Filter by the workspace type eligible for automatic enrollment. Results can include expired offers.',
  }),
  planId: PlanIdSchema.optional().meta({
    description: 'Filter trial offers by plan.',
  }),
});

export type TrialOfferListInput = z.output<typeof TrialOfferListInputSchema>;

export const listTrialOffers = procedure(
  {
    method: 'GET',
    path: '/v1/trial-offers',
    operationId: 'trialOffers_list',
    summary: 'List trial offers',
    description:
      'Lists current and expired trial offers with their plans and durations. Returns an empty list when billing is disabled.',
  },
  {
    credentials: 'api-client',
    defaultOrder: newestFirst(),
    permission: planCatalogPermission,
    stability: 'stable',
    effect: 'read',
    pagination: PAGE_PAGINATION,
  },
)
  .input(TrialOfferListInputSchema)
  .output(TrialOfferPageSchema);

export const getTrialOffer = procedure(
  {
    method: 'GET',
    path: '/v1/trial-offers/{trialOfferId}',
    operationId: 'trialOffers_get',
    summary: 'Get a trial offer',
    description:
      'Returns a trial offer by ID. `404` means the offer is unknown or billing is disabled.',
  },
  {
    credentials: 'api-client',
    permission: planCatalogPermission,
    stability: 'stable',
    effect: 'read',
  },
)
  .errors({ NOT_FOUND: {} })
  .input(z.strictObject({ trialOfferId: TrialOfferIdSchema }))
  .output(TrialOfferSchema);
