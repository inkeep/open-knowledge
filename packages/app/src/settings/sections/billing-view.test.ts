import { describe, expect, test } from 'vitest';
import { CREATOR_PLAN, TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import {
  billingArrivalOf,
  billingCheckoutHref,
  billingCheckoutStart,
  billingDate,
  billingSearch,
  billingState,
  isSubscribed,
  minorUnitAmount,
  onFreePlan,
  type WorkspaceBilling,
  type WorkspaceBillingView,
} from './billing-view';

const NOW = Date.parse('2026-11-02T09:30:00.000Z');
const TRIAL_END = '2027-01-01T12:00:00.000Z';
const FULL = { state: 'full', readOnlyAt: null };
const DATES = { readOnlyAt: '2027-01-31T12:00:00.000Z' };
const RUNNING = { status: 'active', endsAt: TRIAL_END, planId: TEAMS_PRO_PLAN.id };
const NEXT_CHARGE = { dueAt: TRIAL_END, amount: 3000, currency: 'usd' };

function details(
  overrides: {
    readonly trial?: WorkspaceBillingView['trial'];
    readonly billing?: WorkspaceBilling;
  } = {},
): WorkspaceBillingView {
  return {
    plan: TEAMS_PRO_PLAN,
    trial: overrides.trial === undefined ? RUNNING : overrides.trial,
    billing: overrides.billing ?? null,
    plans: { paid: TEAMS_PRO_PLAN, free: null },
  };
}

function withCreatorFreePlan(team: WorkspaceBillingView): WorkspaceBillingView {
  return { ...team, plans: { ...team.plans, free: CREATOR_PLAN } };
}

describe('the Billing page state', () => {
  test('follows the subscription, the trial and when the subscription ends', () => {
    expect(billingState(details(), FULL, NOW)).toBe('trial');
    expect(
      billingState(
        details({ billing: { status: 'trialing', cancelAt: null, nextCharge: NEXT_CHARGE } }),
        FULL,
        NOW,
      ),
    ).toBe('card-added');
    expect(
      billingState(
        details({ trial: null, billing: { status: 'active', cancelAt: null } }),
        FULL,
        NOW,
      ),
    ).toBe('paid');
    expect(
      billingState(
        details({ trial: null, billing: { status: 'past_due', cancelAt: null, nextCharge: null } }),
        FULL,
        NOW,
      ),
    ).toBe('payment-failed');
    expect(
      billingState(
        details({ billing: { status: 'trialing', cancelAt: '2027-02-01T12:00:00.000Z' } }),
        FULL,
        NOW,
      ),
    ).toBe('ending');
    expect(billingState(withCreatorFreePlan(details({ trial: null })), FULL, NOW)).toBe('free');
  });

  test('reads a failed payment before a cancellation, as Stripe retries it either way', () => {
    expect(
      billingState(
        details({
          trial: null,
          billing: { status: 'past_due', cancelAt: '2027-02-01T12:00:00.000Z' },
        }),
        FULL,
        NOW,
      ),
    ).toBe('payment-failed');
  });

  test('reads a trial left early as over, on the free plan the workspace moved to', () => {
    const left = withCreatorFreePlan(
      details({ trial: { status: 'ended_early', endsAt: TRIAL_END, planId: TEAMS_PRO_PLAN.id } }),
    );
    expect(billingState(left, FULL, NOW)).toBe('free');
  });

  test('reads an unpaid team from the workspace access the server states', () => {
    const lapsed = details({ trial: null });
    expect(billingState(lapsed, { state: 'read_only', ...DATES }, NOW)).toBe('read-only');
    expect(billingState(details(), { state: 'read_only', ...DATES }, NOW)).toBe('trial');
  });

  test('reads an unpaid team past its trial as without a subscription, never on a free plan, while its access still says full', () => {
    expect(billingState(details({ trial: null }), FULL, NOW)).toBe('no-subscription');
    expect(billingState(details(), FULL, Date.parse(TRIAL_END) + 1)).toBe('no-subscription');
  });

  test('reads a trial that has passed as over, whatever the stored date', () => {
    expect(billingState(withCreatorFreePlan(details()), FULL, Date.parse(TRIAL_END) + 1)).toBe(
      'free',
    );
  });
});

describe('paying for the plan', () => {
  test('counts any subscription the workspace read sends as paying, whatever its status, since it sends none that does not give the plan', () => {
    expect(isSubscribed({ billing: { status: 'active', cancelAt: null } })).toBe(true);
    expect(isSubscribed({ billing: { status: 'past_due', cancelAt: null } })).toBe(true);
    expect(isSubscribed({ billing: { status: 'grace', cancelAt: null } })).toBe(true);
    expect(isSubscribed({ billing: null })).toBe(false);
  });
});

describe('the free plan', () => {
  test('puts a personal workspace on Creator on its free plan, and a team with none never on one', () => {
    const team = details({ trial: null });
    const personal: WorkspaceBillingView = {
      ...withCreatorFreePlan(team),
      plan: CREATOR_PLAN,
      trial: null,
    };
    expect(onFreePlan(personal)).toBe(true);
    expect(onFreePlan({ ...personal, plan: team.plan })).toBe(false);
    expect(onFreePlan(team)).toBe(false);
  });
});

describe('the Stripe return parameters', () => {
  test('keeps only the values Stripe sends back', () => {
    expect(billingSearch({ checkout: 'success', other: '1' })).toEqual({
      checkout: 'success',
    });
    expect(billingSearch({ checkout: 'paid', portal: 'gone' })).toEqual({});
    expect(billingArrivalOf(billingSearch({ checkout: 'start' }))).toEqual({
      kind: 'checkout-start',
      interval: 'month',
    });
    expect(billingArrivalOf(billingSearch({ checkout: 'success' }))).toEqual({
      kind: 'checkout-success',
    });
    expect(billingArrivalOf(billingSearch({ checkout: 'cancelled', seats: 3 }))).toEqual({
      kind: 'checkout-cancelled',
      pricedSeats: 3,
    });
    expect(billingArrivalOf(billingSearch({ portal: 'return' }))).toEqual({
      kind: 'portal-return',
    });
    expect(billingArrivalOf({})).toBeNull();
  });

  test('starts Checkout for the billing interval the handoff names, and monthly when it names none it sells', () => {
    expect(billingArrivalOf(billingSearch({ checkout: 'start', interval: 'year' }))).toEqual({
      kind: 'checkout-start',
      interval: 'year',
    });
    expect(billingArrivalOf(billingSearch({ checkout: 'start', interval: 'week' }))).toEqual({
      kind: 'checkout-start',
      interval: 'month',
    });
    expect(billingSearch({ checkout: 'success', interval: 'year' })).toEqual({
      checkout: 'success',
    });
  });

  test('links a desktop handoff to Checkout with the interval only when it is not monthly', () => {
    const billing = 'https://cloud.test/~/workspaces/ws_1/settings/billing';
    expect(billingCheckoutHref(billing, 'month')).toBe(`${billing}?checkout=start`);
    expect(billingCheckoutHref(billing, 'year')).toBe(`${billing}?checkout=start&interval=year`);
    expect(billingCheckoutStart({ checkout: 'start', interval: 'year' })).toEqual({
      checkout: 'start',
      interval: 'year',
    });
    expect(billingCheckoutStart({ interval: 'year' })).toEqual({});
  });

  test.each([undefined, 'three', 0, 2.5])(
    'reads a cancelled Checkout with a seats value of %s as having no seat count',
    (seats) => {
      expect(billingArrivalOf(billingSearch({ checkout: 'cancelled', seats }))).toEqual({
        kind: 'checkout-cancelled',
        pricedSeats: null,
      });
    },
  );
});

describe('money and dates', () => {
  test('formats minor units in the currency, without cents for a whole amount', () => {
    expect(minorUnitAmount(1000, 'usd', 'en')).toBe('$10');
    expect(minorUnitAmount(4050, 'usd', 'en')).toBe('$40.50');
    expect(minorUnitAmount(1000, 'jpy', 'en')).toBe('¥1,000');
  });

  test('names the launch trial end as January 1 in every time zone', () => {
    expect(billingDate(TRIAL_END, 'en')).toBe('January 1, 2027');
  });
});
