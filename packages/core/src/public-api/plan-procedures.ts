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
      'Lists current plans, prices and limits for each workspace type. Workspaces without a subscription or trial use the free plan. `prices` can be empty even when billing is enabled. To check whether billing is disabled, call `trialOffers_list` without filters and look for an empty list.',
  },
  {
    credentials: 'api-client',
    defaultOrder: newestFirst(),
    permission: planCatalogPermission,
    stability: 'beta',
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
    description: 'Returns a plan by ID, including discontinued plans. Unknown IDs return `404`.',
  },
  {
    credentials: 'api-client',
    permission: planCatalogPermission,
    stability: 'beta',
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
    name: z.string().meta({ description: 'The trial offer’s name.' }),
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
        'Fixed end date for all trials under this offer, in ISO 8601 UTC. Workspaces created at or after this time are ineligible. `null` when `days` sets the duration.',
    }),
    createdAt: timestampSchema(
      'When the offer was added. Older offers use the date tracking began.',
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
      'Lists current and expired trial offers, their plans and end dates or durations. New workspaces receive the active offer for their `workspaceKind`. Returns an empty list when billing is disabled.',
  },
  {
    credentials: 'api-client',
    defaultOrder: newestFirst(),
    permission: planCatalogPermission,
    stability: 'beta',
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
      'Returns a trial offer by ID. Returns `404` if the ID is unknown or billing is disabled.',
  },
  {
    credentials: 'api-client',
    permission: planCatalogPermission,
    stability: 'beta',
    effect: 'read',
  },
)
  .errors({ NOT_FOUND: {} })
  .input(z.strictObject({ trialOfferId: TrialOfferIdSchema }))
  .output(TrialOfferSchema);
