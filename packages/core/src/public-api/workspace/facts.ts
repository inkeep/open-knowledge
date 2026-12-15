import type { PlanLimitUse } from '../plan-limits.ts';
import { WORKSPACE_REFUSED_MEASURE_IDS } from '../plan-limits.ts';
import { defineFacts, factOf } from '../rule-facts.ts';
import type { WorkspaceRefusedMeasureId } from '../usage-measures.ts';
import type { WorkspacePermission } from './define.ts';

type LimitUseFactSpecs = {
  readonly [Id in WorkspaceRefusedMeasureId as `${Id}Use`]: { readonly '~value'?: PlanLimitUse };
};

const LIMIT_USE_FACT_SPECS = Object.fromEntries(
  WORKSPACE_REFUSED_MEASURE_IDS.map((id) => [`${id}Use`, factOf<PlanLimitUse>()]),
) as LimitUseFactSpecs;

export const FACTS = defineFacts({
  workspaceKind: factOf<'personal' | 'team'>(),
  workspaceReadOnly: factOf<boolean>(),
  billingConfigured: factOf<boolean>(),
  callerEmailDomainApproved: factOf<boolean>(),
  membershipPending: factOf<boolean>(),
  membershipChangeUnsettled: factOf<boolean>(),
  grantedPermissions: factOf<ReadonlySet<WorkspacePermission>>(),
  ...LIMIT_USE_FACT_SPECS,
});

export const LIMIT_USE = Object.fromEntries(
  WORKSPACE_REFUSED_MEASURE_IDS.map((id) => [id, FACTS[`${id}Use`]]),
) as { readonly [Id in WorkspaceRefusedMeasureId]: (typeof FACTS)[`${Id}Use`] };
