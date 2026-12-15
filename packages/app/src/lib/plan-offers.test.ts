import { describe, expect, test } from 'vitest';
import { type OfferedPlan, planOffers, workspaceOffer } from './plan-offers';
import {
  CREATOR_PLAN,
  LAUNCH_TRIAL_END,
  MAX_LAUNCH_TRIAL,
  MAX_PLAN,
  PLAN_OFFERS_WITHOUT_BILLING,
  TEAMS_PRO_LAUNCH_TRIAL,
  TEAMS_PRO_PLAN,
  withoutBilling,
} from './plan-offers.test-helper';

const NOW = Date.parse('2026-11-02T09:30:00.000Z');

describe('the plans a new workspace is offered', () => {
  test('with billing, each kind buys its paid plan, keeps its free plan or none, and starts on its sign-up trial', () => {
    expect(
      planOffers(
        [CREATOR_PLAN, MAX_PLAN, TEAMS_PRO_PLAN],
        [MAX_LAUNCH_TRIAL, TEAMS_PRO_LAUNCH_TRIAL],
        NOW,
      ),
    ).toEqual({
      billingConfigured: true,
      personal: { paid: MAX_PLAN, free: CREATOR_PLAN, trialEndsAt: LAUNCH_TRIAL_END },
      team: { paid: TEAMS_PRO_PLAN, free: null, trialEndsAt: LAUNCH_TRIAL_END },
      plans: [CREATOR_PLAN, MAX_PLAN, TEAMS_PRO_PLAN],
    });
  });

  test('without billing, each kind keeps its paid plan with no trial', () => {
    const max = withoutBilling(MAX_PLAN);
    const teamsPro = withoutBilling(TEAMS_PRO_PLAN);
    const creator = withoutBilling(CREATOR_PLAN);
    expect(planOffers([creator, max, teamsPro], [], NOW)).toEqual({
      billingConfigured: false,
      personal: { paid: max, free: max, trialEndsAt: null },
      team: { paid: teamsPro, free: teamsPro, trialEndsAt: null },
      plans: [creator, max, teamsPro],
    });
  });

  test('a trial given in days ends that many days from now', () => {
    const offers = planOffers(
      [CREATOR_PLAN, MAX_PLAN, TEAMS_PRO_PLAN],
      [{ ...MAX_LAUNCH_TRIAL, endsAt: null, days: 14 }],
      NOW,
    );
    expect(offers.personal.trialEndsAt).toBe('2026-11-16T09:30:00.000Z');
    expect(offers.team.trialEndsAt).toBeNull();
  });

  test('a sign-up trial whose end has passed is not offered', () => {
    const offers = planOffers(
      [CREATOR_PLAN, MAX_PLAN, TEAMS_PRO_PLAN],
      [MAX_LAUNCH_TRIAL, TEAMS_PRO_LAUNCH_TRIAL],
      Date.parse(LAUNCH_TRIAL_END),
    );
    expect(offers.personal).toEqual({ paid: MAX_PLAN, free: CREATOR_PLAN, trialEndsAt: null });
    expect(offers.team.trialEndsAt).toBeNull();
  });

  test('an offer not given at sign-up starts no trial', () => {
    const offers = planOffers(
      [CREATOR_PLAN, MAX_PLAN, TEAMS_PRO_PLAN],
      [{ ...MAX_LAUNCH_TRIAL, workspaceKind: null }],
      NOW,
    );
    expect(offers.personal.trialEndsAt).toBeNull();
  });

  test('billing is configured when only one kind can buy its paid plan', () => {
    const offers = planOffers([CREATOR_PLAN, withoutBilling(MAX_PLAN), TEAMS_PRO_PLAN], [], NOW);
    expect(offers.billingConfigured).toBe(true);
    expect(offers.personal.free).toEqual(CREATOR_PLAN);
  });

  test('with billing set up but neither paid plan priced yet, billing stays on and the sign-up trial is offered', () => {
    const max = withoutBilling(MAX_PLAN);
    const teamsPro = withoutBilling(TEAMS_PRO_PLAN);
    expect(
      planOffers([CREATOR_PLAN, max, teamsPro], [MAX_LAUNCH_TRIAL, TEAMS_PRO_LAUNCH_TRIAL], NOW),
    ).toEqual({
      billingConfigured: true,
      personal: { paid: max, free: CREATOR_PLAN, trialEndsAt: LAUNCH_TRIAL_END },
      team: { paid: teamsPro, free: null, trialEndsAt: LAUNCH_TRIAL_END },
      plans: [CREATOR_PLAN, max, teamsPro],
    });
  });

  test('listed trial offers keep billing on after both launch trials end and while no plan is priced', () => {
    const offers = planOffers(
      [CREATOR_PLAN, withoutBilling(MAX_PLAN), withoutBilling(TEAMS_PRO_PLAN)],
      [MAX_LAUNCH_TRIAL, TEAMS_PRO_LAUNCH_TRIAL],
      Date.parse(LAUNCH_TRIAL_END),
    );
    expect(offers.billingConfigured).toBe(true);
    expect(offers.personal.trialEndsAt).toBeNull();
    expect(offers.team.trialEndsAt).toBeNull();
  });

  test('a catalog missing the paid plan of a kind is refused rather than read as unpriced', () => {
    expect(() => planOffers([CREATOR_PLAN, MAX_PLAN], [], NOW)).toThrow('No paid team plan');
  });
});

describe('the plans of an existing workspace', () => {
  const TEAMS_FREE: OfferedPlan = {
    ...CREATOR_PLAN,
    id: 'plan_00000000000000000teamsfr33',
    name: 'Teams Free',
    workspaceKind: 'team',
  };
  const offers = planOffers(
    [CREATOR_PLAN, MAX_PLAN, TEAMS_PRO_PLAN],
    [MAX_LAUNCH_TRIAL, TEAMS_PRO_LAUNCH_TRIAL],
    NOW,
  );

  test('take the workspace’s own free plan, even one its kind no longer offers, over the one its kind offers', () => {
    expect(workspaceOffer(offers, 'personal', MAX_PLAN)).toEqual({
      paid: MAX_PLAN,
      free: MAX_PLAN,
      trialEndsAt: LAUNCH_TRIAL_END,
    });
    expect(workspaceOffer(offers, 'team', TEAMS_FREE).free).toEqual(TEAMS_FREE);
  });

  test('have no free plan when the workspace has none, though its kind offers one', () => {
    expect(workspaceOffer(offers, 'personal', null).free).toBeNull();
  });

  test('without billing keep the paid plan of the kind as the free plan', () => {
    expect(workspaceOffer(PLAN_OFFERS_WITHOUT_BILLING, 'personal', CREATOR_PLAN)).toEqual(
      PLAN_OFFERS_WITHOUT_BILLING.personal,
    );
  });
});
