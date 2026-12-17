import { describe, expect, test } from 'vitest';
import {
  CREATOR_PLAN,
  MAX_PLAN,
  PLAN_IDS,
  PLAN_OFFERS,
  PLAN_OFFERS_WITHOUT_BILLING,
  TEAMS_PRO_PLAN,
} from '@/lib/plan-offers.test-helper';
import { planCardState } from './plan-card-state';
import type { ShellWorkspace } from './shell-lists';

const NOW = Date.parse('2026-11-02T09:30:00.000Z');
const SUBSCRIBED = { status: 'active', cancelAt: null };

function workspace(
  plan: NonNullable<ShellWorkspace['plan']>,
  changes: Pick<ShellWorkspace, 'billing' | 'access' | 'trial'> = {},
): ShellWorkspace {
  return {
    workspaceId: 'wsp_acme',
    name: 'Acme',
    alias: 'acme',
    kind: plan.workspaceKind === 'personal' ? 'personal' : 'team',
    plan,
    trial: null,
    billing: null,
    access: { state: 'full', readOnlyAt: null },
    createdAt: '2026-01-01T00:00:00.000Z',
    sharesName: false,
    canManageBilling: false,
    canUpdate: false,
    canManageMembers: false,
    ...changes,
  };
}

const TRIAL = {
  status: 'active',
  endsAt: '2027-01-01T12:00:00.000Z',
  planId: PLAN_IDS.teamsPro,
};
const READ_ONLY = {
  state: 'read_only',
  readOnlyAt: '2027-01-31T12:00:00.000Z',
};

describe('the sidebar plan card', () => {
  test('shows a trial without a card, a personal free plan, and a team that is read-only', () => {
    expect(planCardState(workspace(TEAMS_PRO_PLAN, { trial: TRIAL }), PLAN_OFFERS, NOW)).toBe(
      'trial',
    );
    expect(planCardState(workspace(CREATOR_PLAN), PLAN_OFFERS, NOW)).toBe('free');
    expect(planCardState(workspace(TEAMS_PRO_PLAN, { access: READ_ONLY }), PLAN_OFFERS, NOW)).toBe(
      'read-only',
    );
  });

  test('shows no card for a personal workspace whose free plan is Max, and the trial card while its trial runs', () => {
    expect(planCardState(workspace(MAX_PLAN), PLAN_OFFERS, NOW)).toBeNull();
    expect(
      planCardState(
        workspace(MAX_PLAN, { trial: { ...TRIAL, planId: PLAN_IDS.max } }),
        PLAN_OFFERS,
        NOW,
      ),
    ).toBe('trial');
  });

  test('hides once a card is added, for a paid plan in good standing and without billing', () => {
    expect(
      planCardState(
        workspace(TEAMS_PRO_PLAN, { trial: TRIAL, billing: { ...SUBSCRIBED, status: 'trialing' } }),
        PLAN_OFFERS,
        NOW,
      ),
    ).toBeNull();
    expect(
      planCardState(workspace(TEAMS_PRO_PLAN, { billing: SUBSCRIBED }), PLAN_OFFERS, NOW),
    ).toBeNull();
    expect(
      planCardState(workspace(TEAMS_PRO_PLAN, { trial: TRIAL }), PLAN_OFFERS_WITHOUT_BILLING, NOW),
    ).toBeNull();
  });
});
