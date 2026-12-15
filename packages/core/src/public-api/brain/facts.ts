import { defineFacts, factOf } from '../rule-facts.ts';
import type { BrainLimitStatuses } from '../workspace-entitlement-state.ts';

export const BRAIN_FACTS = defineFacts({
  workspaceReadOnly: factOf<boolean>(),
  storageLimits: factOf<BrainLimitStatuses | undefined>(),
});
