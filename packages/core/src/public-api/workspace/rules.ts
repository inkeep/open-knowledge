import { AUTHZ_PERMISSIONS } from '../authz-permissions.generated.ts';
import {
  type PlanLimitUse,
  planLimitReached,
  WORKSPACE_REFUSED_MEASURE_IDS,
} from '../plan-limits.ts';
import { REASON } from '../reasons.ts';
import type { WorkspaceRefusedMeasureId } from '../usage-measures.ts';
import { defineRule, type WorkspaceRule } from './define.ts';
import { FACTS, LIMIT_USE } from './facts.ts';

function planLimit<const Id extends WorkspaceRefusedMeasureId>(
  id: Id,
): WorkspaceRule<readonly [(typeof LIMIT_USE)[Id]], typeof REASON.plan_limit, false> {
  const useOf = (facts: Readonly<Record<string, unknown>>) =>
    facts[LIMIT_USE[id].name] as PlanLimitUse;
  return defineRule({
    reads: [LIMIT_USE[id]] as const,
    refusesWhen: (facts) => planLimitReached(useOf(facts)),
    reason: REASON.plan_limit,
    replacesRoleReason: false,
    limitReached: (facts) => {
      const { maximum } = useOf(facts);
      return maximum === null ? undefined : { limit: id, maximum };
    },
  }) as never;
}

export const WORKSPACE_RULE = {
  isWorkspaceUnpaid: defineRule({
    reads: [FACTS.workspaceReadOnly],
    refusesWhen: ({ workspaceReadOnly }) => workspaceReadOnly,
    reason: REASON.workspace_read_only,
    replacesRoleReason: false,
    keptWhileAccessIsApplied: true,
  }),
  isWorkspacePersonal: defineRule({
    reads: [FACTS.workspaceKind],
    refusesWhen: ({ workspaceKind }) => workspaceKind === 'personal',
    reason: REASON.team_workspace_required,
    replacesRoleReason: true,
  }),
  isInviterOutsideCompanyDomains: defineRule({
    reads: [FACTS.workspaceKind, FACTS.callerEmailDomainApproved],
    refusesWhen: ({ workspaceKind, callerEmailDomainApproved }) =>
      workspaceKind === 'team' && !callerEmailDomainApproved,
    reason: REASON.company_domain_required,
    replacesRoleReason: true,
    unlessHeld: AUTHZ_PERMISSIONS.workspace.manageMembers,
  }),
  isBillingUnavailable: defineRule({
    reads: [FACTS.billingConfigured],
    refusesWhen: ({ billingConfigured }) => !billingConfigured,
    reason: REASON.billing_not_configured,
    replacesRoleReason: true,
  }),
} as const;

export const PLAN_LIMIT_RULES = Object.fromEntries(
  WORKSPACE_REFUSED_MEASURE_IDS.map((id) => [id, planLimit(id)]),
) as { readonly [Id in WorkspaceRefusedMeasureId]: ReturnType<typeof planLimit<Id>> };
