import { REASON } from '../reasons.ts';
import { manageBilling, viewAdmin } from './actions.ts';
import { defineRule } from './define.ts';
import { FACTS } from './facts.ts';

export const ACCESS_BEING_APPLIED = {
  ownAccessChangePending: defineRule({
    reads: [FACTS.membershipPending],
    refusesWhen: ({ membershipPending }) => membershipPending,
    reason: REASON.membership_pending,
    replacesRoleReason: true,
  }),
  anyMembershipChangePending: defineRule({
    reads: [FACTS.membershipChangeUnsettled],
    refusesWhen: ({ membershipChangeUnsettled }) => membershipChangeUnsettled,
    reason: REASON.membership_pending,
    replacesRoleReason: true,
  }),
} as const;

export const PROCEED_DURING_OTHERS_ACCESS_CHANGES = [manageBilling, viewAdmin] as const;
