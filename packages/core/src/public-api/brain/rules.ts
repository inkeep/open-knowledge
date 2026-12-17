import { REASON } from '../reasons.ts';
import { PLAN_STORAGE_MEASURE_IDS } from '../usage-measures.ts';
import type { EntitlementLimitName } from '../workspace-entitlement-state.ts';
import { defineBrainRule } from './define.ts';
import { BRAIN_FACTS } from './facts.ts';

function storageLimit<const Limit extends EntitlementLimitName>(limit: Limit) {
  return defineBrainRule({
    reads: [BRAIN_FACTS.storageLimits],
    refusesWhen: ({ storageLimits }) => storageLimits?.[limit] === 'over',
    reason: REASON.storage_limit_reached,
    storageLimit: limit,
  });
}

export const BRAIN_RULE = {
  isWorkspaceUnpaid: defineBrainRule({
    reads: [BRAIN_FACTS.workspaceReadOnly],
    refusesWhen: ({ workspaceReadOnly }) => workspaceReadOnly,
    reason: REASON.workspace_read_only,
  }),
} as const;

export const STORAGE_LIMIT_RULES = Object.fromEntries(
  PLAN_STORAGE_MEASURE_IDS.map((name) => [name, storageLimit(name)]),
) as { readonly [Name in EntitlementLimitName]: ReturnType<typeof storageLimit<Name>> };
