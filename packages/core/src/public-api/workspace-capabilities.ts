import * as z from 'zod';
import { AUTHZ_PERMISSION_HOLDERS, AUTHZ_PERMISSIONS } from './authz-permissions.generated.ts';
import { type Capabilities, readCapabilities } from './capability-list.ts';
import {
  type CapabilityObjectOptions,
  capabilityObjectMeta,
  capabilityObjectShape,
} from './capability-list-schema.ts';
import { type PlanLimitUse, WORKSPACE_REFUSED_MEASURE_IDS } from './plan-limits.ts';
import { type ReasonOf, reasonMeanings } from './reasons.ts';
import type { FactValue } from './rule-facts.ts';
import type { WorkspaceRefusedMeasureId } from './usage-measures.ts';
import {
  ACCESS_BEING_APPLIED,
  PROCEED_DURING_OTHERS_ACCESS_CHANGES,
} from './workspace/access-being-applied.ts';
import { WORKSPACE_ACTION_REGISTRY } from './workspace/actions.ts';
import type {
  WorkspaceAction,
  WorkspaceActionSpec,
  WorkspaceLimitReached,
  WorkspacePermission,
  WorkspaceRule,
} from './workspace/define.ts';
import { type FACTS, LIMIT_USE } from './workspace/facts.ts';
import { PLAN_LIMIT_RULES, WORKSPACE_RULE } from './workspace/rules.ts';

export type { WorkspaceLimitReached, WorkspacePermission } from './workspace/define.ts';

const INSUFFICIENT_ROLE = 'insufficient_role' satisfies ReasonOf<'workspace'>;

export type KnownWorkspaceCapabilityReason = ReasonOf<'workspace'>;

export type WorkspaceLimitUse = PlanLimitUse;

export type WorkspacePermissionsHeld =
  | { readonly membership: 'pending' }
  | { readonly membership: 'applied'; readonly granted: ReadonlySet<WorkspacePermission> };

export type WorkspaceLimit = WorkspaceRefusedMeasureId;

export const WORKSPACE_LIMITS: readonly WorkspaceLimit[] = WORKSPACE_REFUSED_MEASURE_IDS;

export type WorkspaceCapabilityInputs = {
  readonly [Key in keyof typeof FACTS as (typeof FACTS)[Key]['name']]: FactValue<
    (typeof FACTS)[Key]
  >;
};

export type WorkspaceCapabilityAction = keyof typeof WORKSPACE_ACTION_REGISTRY;

type Entry<Action extends WorkspaceCapabilityAction> = (typeof WORKSPACE_ACTION_REGISTRY)[Action];

type KeyRuleOf<Spec extends WorkspaceActionSpec> = Spec['blockedWhen'][number];

type RuleOfLimit<Limit> = Limit extends WorkspaceRefusedMeasureId
  ? (typeof PLAN_LIMIT_RULES)[Limit]
  : never;

type LimitRuleOf<Spec extends WorkspaceActionSpec> = RuleOfLimit<Spec['limitedBy'][number]>;

type ProceedingAction = (typeof PROCEED_DURING_OTHERS_ACCESS_CHANGES)[number]['name'];

type AccessRuleOf<Spec extends WorkspaceAction> =
  | typeof ACCESS_BEING_APPLIED.ownAccessChangePending
  | (Spec['name'] extends ProceedingAction
      ? never
      : typeof ACCESS_BEING_APPLIED.anyMembershipChangePending);

type RulesOfSpec<Spec extends WorkspaceAction> =
  | AccessRuleOf<Spec>
  | KeyRuleOf<Spec>
  | LimitRuleOf<Spec>;

type RuleOf<Action extends WorkspaceCapabilityAction> = Action extends WorkspaceCapabilityAction
  ? RulesOfSpec<Entry<Action>>
  : never;

export type PlanLimitedWorkspaceAction = {
  [Action in WorkspaceCapabilityAction]: Entry<Action>['limitedBy'] extends readonly []
    ? never
    : Action;
}[WorkspaceCapabilityAction];

export const WORKSPACE_ACTIONS = Object.keys(
  WORKSPACE_ACTION_REGISTRY,
) as readonly WorkspaceCapabilityAction[];

const BLOCKING_RULES = Object.values(WORKSPACE_RULE);

function accessRules(spec: WorkspaceAction): readonly WorkspaceRule[] {
  return PROCEED_DURING_OTHERS_ACCESS_CHANGES.some((action) => action.name === spec.name)
    ? [ACCESS_BEING_APPLIED.ownAccessChangePending]
    : [
        ACCESS_BEING_APPLIED.ownAccessChangePending,
        ACCESS_BEING_APPLIED.anyMembershipChangePending,
      ];
}

function limitRules(spec: WorkspaceActionSpec): readonly WorkspaceRule[] {
  return spec.limitedBy.map((name): WorkspaceRule => PLAN_LIMIT_RULES[name]);
}

function declaredRules(spec: WorkspaceActionSpec): readonly WorkspaceRule[] {
  return [...BLOCKING_RULES.filter((rule) => spec.blockedWhen.includes(rule)), ...limitRules(spec)];
}

function composedRules(spec: WorkspaceAction): readonly WorkspaceRule[] {
  return [...accessRules(spec), ...declaredRules(spec)];
}

const WORKSPACE_ACTION_RULES = Object.fromEntries(
  WORKSPACE_ACTIONS.map((action) => [action, composedRules(WORKSPACE_ACTION_REGISTRY[action])]),
) as Readonly<Record<WorkspaceCapabilityAction, readonly WorkspaceRule[]>>;

function held(inputs: WorkspaceCapabilityInputs, permission: WorkspacePermission): boolean {
  return inputs.grantedPermissions.has(permission);
}

type LimitUseFactName = (typeof LIMIT_USE)[WorkspaceLimit]['name'];

export type WorkspaceCapabilityFacts = Omit<
  WorkspaceCapabilityInputs,
  'membershipPending' | 'grantedPermissions' | LimitUseFactName
> & {
  readonly limits: { readonly [L in WorkspaceLimit]: WorkspaceLimitUse };
};

type WorkspaceCapabilityInputOverrides = Partial<Omit<WorkspaceCapabilityFacts, 'limits'>> & {
  readonly permissions?: WorkspacePermissionsHeld;
  readonly limits?: { readonly [L in WorkspaceLimit]?: WorkspaceLimitUse };
};

export function workspaceCapabilityInputs(
  overrides: WorkspaceCapabilityInputOverrides = {},
): WorkspaceCapabilityInputs {
  const {
    limits,
    permissions = { membership: 'applied', granted: new Set() },
    ...rest
  } = overrides;
  return {
    workspaceKind: 'team',
    workspaceReadOnly: false,
    billingConfigured: true,
    callerEmailDomainApproved: false,
    membershipChangeUnsettled: false,
    ...rest,
    membershipPending: permissions.membership === 'pending',
    grantedPermissions: permissions.membership === 'applied' ? permissions.granted : new Set(),
    ...(Object.fromEntries(
      WORKSPACE_LIMITS.map((limit) => [
        LIMIT_USE[limit].name,
        limits?.[limit] ?? { used: 0, maximum: null },
      ]),
    ) as Pick<WorkspaceCapabilityInputs, (typeof LIMIT_USE)[WorkspaceLimit]['name']>),
  };
}

export function workspaceActionPermission(action: WorkspaceCapabilityAction): WorkspacePermission {
  return AUTHZ_PERMISSIONS.workspace[action];
}

type RuleBesideTheRole<Action extends WorkspaceCapabilityAction> =
  RuleOf<Action> extends infer Rule
    ? Rule extends { readonly replacesRoleReason: true }
      ? never
      : Rule
    : never;

export type WorkspaceActionRefusedForRoleAlone = {
  [Action in WorkspaceCapabilityAction]: [RuleBesideTheRole<Action>] extends [never]
    ? Action
    : never;
}[WorkspaceCapabilityAction];

export type WorkspaceActionReason<
  Action extends WorkspaceCapabilityAction = WorkspaceCapabilityAction,
> = typeof INSUFFICIENT_ROLE | RuleOf<Action>['reason'];

export interface WorkspaceActionDenial<
  Action extends WorkspaceCapabilityAction = WorkspaceCapabilityAction,
> {
  readonly reasons: readonly [WorkspaceActionReason<Action>, ...WorkspaceActionReason<Action>[]];
  readonly limit?: WorkspaceLimitReached;
}

const ACCESS_RULES: readonly WorkspaceRule[] = Object.values(ACCESS_BEING_APPLIED);

function blockingRules(inputs: WorkspaceCapabilityInputs, action: WorkspaceCapabilityAction) {
  const refusing = WORKSPACE_ACTION_RULES[action].filter(
    (rule) =>
      rule.refusesWhen(inputs) && (rule.unlessHeld === undefined || !held(inputs, rule.unlessHeld)),
  );
  const replacing = refusing.find((rule) => rule.replacesRoleReason);
  if (replacing === undefined)
    return { permitted: held(inputs, workspaceActionPermission(action)), blocking: refusing };
  const kept = ACCESS_RULES.includes(replacing)
    ? refusing.filter((rule) => rule.keptWhileAccessIsApplied === true)
    : [];
  return { permitted: true, blocking: [replacing, ...kept] };
}

export function workspaceActionReasons<Action extends WorkspaceCapabilityAction>(
  inputs: WorkspaceCapabilityInputs,
  action: Action,
): readonly WorkspaceActionReason<Action>[] {
  const { permitted, blocking } = blockingRules(inputs, action);
  const reasons = blocking.map((rule) => rule.reason) as WorkspaceActionReason<Action>[];
  return permitted ? reasons : [INSUFFICIENT_ROLE, ...reasons];
}

export function workspaceActionDenial<Action extends WorkspaceCapabilityAction>(
  inputs: WorkspaceCapabilityInputs,
  action: Action,
): WorkspaceActionDenial<Action> | undefined {
  const [first, ...rest] = workspaceActionReasons(inputs, action);
  if (first === undefined) return undefined;
  const reasons = [first, ...rest] as const;
  const [leading] = blockingRules(inputs, action).blocking;
  const limit = first === 'plan_limit' ? leading?.limitReached?.(inputs) : undefined;
  return limit === undefined ? { reasons } : { reasons, limit };
}

export interface WorkspaceCapability {
  allowed: boolean;
  reasons: KnownWorkspaceCapabilityReason[];
}

export function workspaceCapability(
  inputs: WorkspaceCapabilityInputs,
  action: WorkspaceCapabilityAction,
): WorkspaceCapability {
  const reasons = [...workspaceActionReasons(inputs, action)];
  return { allowed: reasons.length === 0, reasons };
}

export function workspaceCapabilities(inputs: WorkspaceCapabilityInputs): {
  capabilities: Record<WorkspaceCapabilityAction, WorkspaceCapability>;
} {
  return {
    capabilities: Object.fromEntries(
      WORKSPACE_ACTIONS.map((action) => [action, workspaceCapability(inputs, action)]),
    ) as Record<WorkspaceCapabilityAction, WorkspaceCapability>,
  };
}

export type WorkspaceCheckFacts = Pick<
  WorkspaceCapabilityFacts,
  'workspaceKind' | 'billingConfigured' | 'callerEmailDomainApproved'
>;

export function workspaceCapabilityChecks(
  facts: WorkspaceCheckFacts,
): readonly WorkspacePermission[] {
  const inputs = workspaceCapabilityInputs(facts);
  const checks = new Set<WorkspacePermission>();
  for (const action of WORKSPACE_ACTIONS) {
    const asked: WorkspacePermission[] = [];
    let decidedByFacts = false;
    for (const rule of WORKSPACE_ACTION_RULES[action]) {
      if (!rule.refusesWhen(inputs)) continue;
      if (rule.unlessHeld !== undefined) {
        asked.push(rule.unlessHeld);
        continue;
      }
      if (rule.replacesRoleReason) {
        decidedByFacts = true;
        break;
      }
    }
    if (decidedByFacts) continue;
    asked.push(workspaceActionPermission(action));
    for (const permission of asked) checks.add(permission);
  }
  return [...checks];
}

export function readWorkspaceCapabilities(
  capabilities: Capabilities<WorkspaceCapabilityAction>,
): Capabilities<WorkspaceCapabilityAction> {
  return readCapabilities(WORKSPACE_ACTIONS, capabilities);
}

const ROLE_NAMES = { owner: 'Owners', admin: 'Admins', member: 'Members' } as const;

type Role = keyof typeof ROLE_NAMES;

function roleList(roles: readonly Role[]): string {
  const names = roles.map((role) => ROLE_NAMES[role]);
  return names.length === 1
    ? names[0]
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

type ReportedWorkspacePermission = Entry<WorkspaceCapabilityAction>['permission'];

const HOLDERS: { readonly [Permission in ReportedWorkspacePermission]: readonly Role[] } =
  AUTHZ_PERMISSION_HOLDERS.workspace;

function workspaceActionDescription(action: WorkspaceCapabilityAction): string {
  const spec = WORKSPACE_ACTION_REGISTRY[action];
  return `${roleList(HOLDERS[spec.permission])} can ${spec.description}.`;
}

const WORKSPACE_OPTIONS: CapabilityObjectOptions<WorkspaceCapabilityAction> = {
  id: 'Workspace',
  subject: 'in the workspace',
  actions: Object.fromEntries(
    WORKSPACE_ACTIONS.map((action) => [action, workspaceActionDescription(action)]),
  ) as Record<WorkspaceCapabilityAction, string>,
  reasonsFor: (action) => [
    INSUFFICIENT_ROLE,
    ...WORKSPACE_ACTION_RULES[action].map(({ reason }) => reason),
  ],
  reasons: reasonMeanings('workspace'),
};

export const WorkspaceLeaveCapabilitySchema = capabilityObjectShape({
  id: 'WorkspaceLeave',
  subject: 'to leave the workspace',
  actions: {
    leave:
      'Whether you can leave the workspace. The server also checks for pending changes and blocked brain access when you leave.',
  },
  reasons: {
    last_owner: 'You are the last workspace Owner.',
    last_brain_owner: 'You are the only Owner of at least one brain in this workspace.',
  },
  reasonsFor: () => ['last_owner', 'last_brain_owner'],
  firstReasonOnly: true,
}).leave;

export const WorkspaceCapabilitiesSchema = z
  .looseObject({
    ...capabilityObjectShape(WORKSPACE_OPTIONS),
    leave: WorkspaceLeaveCapabilitySchema,
  })
  .meta(capabilityObjectMeta(WORKSPACE_OPTIONS));

export function readWorkspaceLeaveCapabilities(
  capabilities: Capabilities<'leave'>,
): Capabilities<'leave'> {
  return readCapabilities(['leave'], capabilities);
}

export type WorkspaceCapabilityList = z.output<typeof WorkspaceCapabilitiesSchema>;

interface WorkspaceActionRuleSummary {
  readonly rule: WorkspaceRule;
  readonly reason: KnownWorkspaceCapabilityReason;
  readonly replacesRoleReason: boolean;
}

export function workspaceActionRules(
  action: WorkspaceCapabilityAction,
): readonly WorkspaceActionRuleSummary[] {
  return WORKSPACE_ACTION_RULES[action].map((rule) => ({
    rule,
    reason: rule.reason,
    replacesRoleReason: rule.replacesRoleReason,
  }));
}
