import * as z from 'zod';
import { WorkspaceIdSchema } from '../resource-ids.ts';
import { BRAIN_ACTION_REGISTRY, UNREPORTED_BRAIN_PERMISSIONS } from './brain/actions.ts';
import type { AnyBrainActionEntry } from './brain/define.ts';
import { BRAIN_RULE } from './brain/rules.ts';
import {
  BRAIN_PERMISSION_ACTIONS,
  type BrainCapabilities,
  type BrainPermissionAction,
  brainCapabilityKey,
} from './brain-permissions.ts';
import { PLAN_STORAGE_MEASURE_IDS, type PlanStorageMeasureId } from './usage-measures.ts';

export type EntitlementLimitName = PlanStorageMeasureId;

export const WorkspaceEntitlementAccessStateSchema = z.enum(['full', 'read_only']).meta({
  description:
    '`read_only` blocks edits, comments, sharing, brain creation and transfers until a workspace Owner subscribes in Billing. Brain Owners can still manage access for workspace members. Reading, deletion and workspace management remain available according to each person’s role.',
});

export type WorkspaceEntitlementAccessState = z.infer<typeof WorkspaceEntitlementAccessStateSchema>;

export const WorkspaceEntitlementAccessSchema = z
  .strictObject({ state: WorkspaceEntitlementAccessStateSchema })
  .meta({
    description:
      'Access restrictions from the workspace plan and billing status. Role permissions still apply.',
  });

export type WorkspaceEntitlementAccess = z.infer<typeof WorkspaceEntitlementAccessSchema>;

export const WorkspaceEntitlementLimitStatusSchema = z.enum(['within', 'over']).meta({
  description: '`over` if usage exceeds the plan limit, otherwise `within`.',
});

export const WorkspaceEntitlementLimitSchema = z
  .strictObject({ status: WorkspaceEntitlementLimitStatusSchema })
  .meta({ description: 'The state of one plan limit for the workspace.' });

export type WorkspaceEntitlementLimit = z.infer<typeof WorkspaceEntitlementLimitSchema>;

const limitFields = {
  documentStorage: WorkspaceEntitlementLimitSchema.meta({
    description:
      'Storage for editable documents. When `over`, you cannot create or import documents. You can still read, edit existing documents, comment and delete.',
  }),
  assetStorage: WorkspaceEntitlementLimitSchema.meta({
    description:
      'Storage for assets, including images, videos and PDFs. When `over`, you cannot add assets. You can still read, edit existing documents, comment and delete.',
  }),
} satisfies Record<EntitlementLimitName, z.ZodType>;

export const WorkspaceEntitlementStateSchema = z
  .strictObject({
    workspaceId: WorkspaceIdSchema,
    access: WorkspaceEntitlementAccessSchema,
    limits: z.looseObject(limitFields).meta({
      description:
        'Plan limits enforced by each brain, keyed by the same measure IDs as workspace `usage`.',
    }),
  })
  .meta({
    id: 'WorkspaceEntitlements',
    description:
      'Current plan and billing restrictions. These apply to everyone in the workspace alongside role permissions.',
  });

export type WorkspaceEntitlementState = z.infer<typeof WorkspaceEntitlementStateSchema>;

export interface BrainEntitlements {
  readonly access: WorkspaceEntitlementAccess;
  readonly limits: Partial<Record<EntitlementLimitName, WorkspaceEntitlementLimit>>;
}

export type BrainLimitStatuses = {
  readonly [L in EntitlementLimitName]: WorkspaceEntitlementLimit['status'];
};

export function brainLimitStatuses(
  limits: BrainEntitlements['limits'] | undefined,
): BrainLimitStatuses {
  return Object.fromEntries(
    PLAN_STORAGE_MEASURE_IDS.map((name) => [name, limits?.[name]?.status ?? 'within']),
  ) as BrainLimitStatuses;
}

export const WITHIN_EVERY_LIMIT: BrainLimitStatuses = Object.freeze(brainLimitStatuses(undefined));

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null;
}

function readLimit(value: unknown): WorkspaceEntitlementLimit | undefined {
  if (!isRecord(value)) return undefined;
  const status = WorkspaceEntitlementLimitStatusSchema.safeParse(value.status);
  return status.success ? { status: status.data } : undefined;
}

function readAccess(value: unknown): WorkspaceEntitlementAccess | undefined {
  if (!isRecord(value)) return undefined;
  const state = WorkspaceEntitlementAccessStateSchema.safeParse(value.state);
  return state.success ? { state: state.data } : undefined;
}

export function readBrainEntitlements(value: unknown): BrainEntitlements | undefined {
  if (!isRecord(value)) return undefined;
  const access = readAccess(value.access);
  if (access === undefined) return undefined;
  const sent = isRecord(value.limits) ? value.limits : {};
  const limits: Partial<Record<EntitlementLimitName, WorkspaceEntitlementLimit>> = {};
  for (const name of PLAN_STORAGE_MEASURE_IDS) {
    const limit = readLimit(sent[name]);
    if (limit !== undefined) limits[name] = limit;
  }
  return { access, limits };
}

type WhileWorkspaceReadOnly<Action extends BrainPermissionAction> =
  Action extends keyof typeof UNREPORTED_BRAIN_PERMISSIONS
    ? 'keep'
    : Action extends keyof typeof BRAIN_ACTION_REGISTRY
      ? [typeof BRAIN_RULE.isWorkspaceUnpaid] extends [
          (typeof BRAIN_ACTION_REGISTRY)[Action]['blockedWhen'][number],
        ]
        ? 'off'
        : 'keep'
      : never;

function whileWorkspaceReadOnly(action: BrainPermissionAction): 'keep' | 'off' {
  if (Object.hasOwn(UNREPORTED_BRAIN_PERMISSIONS, action)) return 'keep';
  const entry: AnyBrainActionEntry =
    BRAIN_ACTION_REGISTRY[action as keyof typeof BRAIN_ACTION_REGISTRY];
  return entry.blockedWhen.includes(BRAIN_RULE.isWorkspaceUnpaid) ? 'off' : 'keep';
}

export const READ_ONLY_CAPABILITIES = Object.fromEntries(
  BRAIN_PERMISSION_ACTIONS.map((action) => [
    brainCapabilityKey(action),
    whileWorkspaceReadOnly(action),
  ]),
) as {
  readonly [Action in BrainPermissionAction as `can${Capitalize<Action>}`]: WhileWorkspaceReadOnly<Action>;
};

export type ReadOnlyKeptCapability = {
  [K in keyof typeof READ_ONLY_CAPABILITIES]: (typeof READ_ONLY_CAPABILITIES)[K] extends 'keep'
    ? K
    : never;
}[keyof typeof READ_ONLY_CAPABILITIES];

const READ_ONLY_OFF_CAPABILITIES = BRAIN_PERMISSION_ACTIONS.map(brainCapabilityKey).filter(
  (key) => READ_ONLY_CAPABILITIES[key] === 'off',
);

type UnderWorkspaceAccess<C> = {
  [K in keyof C]: K extends ReadOnlyKeptCapability ? C[K] : boolean;
};

export function capabilitiesUnderWorkspaceAccess<C extends Partial<BrainCapabilities>>(
  capabilities: C,
  access: WorkspaceEntitlementAccess | null,
): UnderWorkspaceAccess<C> {
  const effective: Partial<BrainCapabilities> = { ...capabilities };
  if (access?.state === 'read_only')
    for (const key of READ_ONLY_OFF_CAPABILITIES) if (key in effective) effective[key] = false;
  return effective as UnderWorkspaceAccess<C>;
}
