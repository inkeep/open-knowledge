import type { OfferedPlan, PlanOffers, TrialOffer } from './plan-offers';

export const PLAN_IDS = {
  creator: 'plan_0000000000000000000creat0r',
  max: 'plan_00000000000000000000000max',
  teamsPro: 'plan_000000000000000000teamspr0',
} as const;

export const LAUNCH_TRIAL_END = '2099-01-01T12:00:00.000Z';

const CATALOG_CREATED_AT = '2026-10-01T00:00:00.000Z';

const CREATOR_LIMITS = [
  { name: 'documentStorage', unit: 'bytes', limit: 2_000_000_000, perSeat: false },
  { name: 'assetStorage', unit: 'bytes', limit: 10_000_000_000, perSeat: false },
  { name: 'brainCount', unit: 'count', limit: 3, perSeat: false },
];

const PAID_LIMITS = [
  { name: 'documentStorage', unit: 'bytes', limit: 10_000_000_000, perSeat: false },
  { name: 'assetStorage', unit: 'bytes', limit: 50_000_000_000, perSeat: false },
  { name: 'brainCount', unit: 'count', limit: null, perSeat: false },
];

const PER_SEAT_LIMITS = [
  { name: 'documentStorage', unit: 'bytes', limit: 10_000_000_000, perSeat: true },
  { name: 'assetStorage', unit: 'bytes', limit: 50_000_000_000, perSeat: true },
  { name: 'brainCount', unit: 'count', limit: null, perSeat: false },
];

export const CREATOR_PLAN: OfferedPlan = {
  id: PLAN_IDS.creator,
  name: 'Creator',
  workspaceKind: 'personal',
  paid: false,
  perSeat: false,
  limits: CREATOR_LIMITS,
  prices: [],
  createdAt: CATALOG_CREATED_AT,
};

export const MAX_PLAN: OfferedPlan = {
  id: PLAN_IDS.max,
  name: 'Max',
  workspaceKind: 'personal',
  paid: true,
  perSeat: false,
  limits: PAID_LIMITS,
  prices: [
    { interval: 'month', unitAmount: 1000, currency: 'usd', perSeat: false },
    { interval: 'year', unitAmount: 12000, currency: 'usd', perSeat: false },
  ],
  createdAt: CATALOG_CREATED_AT,
};

export const TEAMS_PRO_PLAN: OfferedPlan = {
  id: PLAN_IDS.teamsPro,
  name: 'Teams Pro',
  workspaceKind: 'team',
  paid: true,
  perSeat: true,
  limits: PER_SEAT_LIMITS,
  prices: [
    { interval: 'month', unitAmount: 1000, currency: 'usd', perSeat: true },
    { interval: 'year', unitAmount: 12000, currency: 'usd', perSeat: true },
  ],
  createdAt: CATALOG_CREATED_AT,
};

export const MAX_LAUNCH_TRIAL: TrialOffer = {
  id: 'offer_000000000000000000maxtr1a1',
  name: 'Max launch trial',
  planId: PLAN_IDS.max,
  workspaceKind: 'personal',
  days: null,
  endsAt: LAUNCH_TRIAL_END,
  createdAt: CATALOG_CREATED_AT,
};

export const TEAMS_PRO_LAUNCH_TRIAL: TrialOffer = {
  id: 'offer_0000000000000000teamstr1a1',
  name: 'Teams Pro launch trial',
  planId: PLAN_IDS.teamsPro,
  workspaceKind: 'team',
  days: null,
  endsAt: LAUNCH_TRIAL_END,
  createdAt: CATALOG_CREATED_AT,
};

export const OFFERED_PLANS: readonly OfferedPlan[] = [CREATOR_PLAN, MAX_PLAN, TEAMS_PRO_PLAN];

export const SIGN_UP_TRIALS: readonly TrialOffer[] = [MAX_LAUNCH_TRIAL, TEAMS_PRO_LAUNCH_TRIAL];

export function withoutBilling(plan: OfferedPlan): OfferedPlan {
  return { ...plan, prices: [] };
}

export const OFFERED_PLANS_WITHOUT_BILLING: readonly OfferedPlan[] =
  OFFERED_PLANS.map(withoutBilling);

export const PLAN_OFFERS: PlanOffers = {
  billingConfigured: true,
  personal: { paid: MAX_PLAN, free: CREATOR_PLAN, trialEndsAt: LAUNCH_TRIAL_END },
  team: { paid: TEAMS_PRO_PLAN, free: null, trialEndsAt: LAUNCH_TRIAL_END },
  plans: OFFERED_PLANS,
};

export const PLAN_OFFERS_WITHOUT_BILLING: PlanOffers = {
  billingConfigured: false,
  personal: {
    paid: withoutBilling(MAX_PLAN),
    free: withoutBilling(MAX_PLAN),
    trialEndsAt: null,
  },
  team: {
    paid: withoutBilling(TEAMS_PRO_PLAN),
    free: withoutBilling(TEAMS_PRO_PLAN),
    trialEndsAt: null,
  },
  plans: OFFERED_PLANS_WITHOUT_BILLING,
};
