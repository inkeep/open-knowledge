import { describe, expect, test } from 'vitest';
import type { KindOffer, PlanOffers } from '@/lib/plan-offers';
import {
  CREATOR_PLAN,
  MAX_PLAN,
  PLAN_OFFERS,
  PLAN_OFFERS_WITHOUT_BILLING,
  TEAMS_PRO_PLAN,
} from '@/lib/plan-offers.test-helper';
import { deriveStartOffer, teamSeatsBilled } from './plan-offer-state';

const TRIAL_END = '2026-12-01T00:00:00.000Z';

describe('the plan a new workspace starts on', () => {
  test.each([
    ['no offer read', null, { kind: 'unknown' }],
    [
      'a trial that falls to a free plan',
      { paid: MAX_PLAN, free: CREATOR_PLAN, trialEndsAt: TRIAL_END },
      { kind: 'trial', badge: 'Max', trialEndsAt: TRIAL_END, afterTrial: 'Creator' },
    ],
    [
      'a trial with no plan after it',
      { paid: TEAMS_PRO_PLAN, free: null, trialEndsAt: TRIAL_END },
      { kind: 'trial', badge: 'Teams Pro', trialEndsAt: TRIAL_END, afterTrial: null },
    ],
    [
      'no trial, starting on the free plan',
      { paid: MAX_PLAN, free: CREATOR_PLAN, trialEndsAt: null },
      { kind: 'plan', badge: 'Creator' },
    ],
    [
      'no trial and no free plan',
      { paid: TEAMS_PRO_PLAN, free: null, trialEndsAt: null },
      { kind: 'read-only', badge: 'Teams Pro' },
    ],
  ] satisfies readonly (readonly [string, KindOffer | null, unknown])[])(
    '%s',
    (_name, offer, expected) => {
      expect(deriveStartOffer(offer)).toEqual(expected);
    },
  );

  test.each([
    ['bills no team seats before the offers are read', null, false],
    ['bills team seats on a deployment with billing', PLAN_OFFERS, true],
    ['bills no team seats on a deployment without billing', PLAN_OFFERS_WITHOUT_BILLING, false],
    [
      'bills no team seats when the team plan is not billed per seat',
      {
        ...PLAN_OFFERS,
        team: { ...PLAN_OFFERS.team, paid: { ...TEAMS_PRO_PLAN, perSeat: false } },
      },
      false,
    ],
  ] satisfies readonly (readonly [string, PlanOffers | null, boolean])[])(
    '%s',
    (_name, offers, billed) => {
      expect(teamSeatsBilled(offers)).toBe(billed);
    },
  );
});
