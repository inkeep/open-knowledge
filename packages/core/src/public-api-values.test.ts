import { describe, expect, it } from 'vitest';
import {
  knownWorkspaceKind,
  publicBilling,
  STRIPE_SUBSCRIPTION_STATUSES,
  subscriptionGrantsPlan,
  type WorkspaceBillingState,
} from './public-api-values.ts';

const active: WorkspaceBillingState = { status: 'active', inTrial: false };
const inactive: WorkspaceBillingState = { status: 'canceled', inTrial: false };

describe('subscriptionGrantsPlan', () => {
  it('grants the paid plan to trialing, active and past-due subscriptions only', () => {
    expect(
      Object.fromEntries(
        STRIPE_SUBSCRIPTION_STATUSES.map((status) => [status, subscriptionGrantsPlan(status)]),
      ),
    ).toEqual({
      incomplete: false,
      incomplete_expired: false,
      trialing: true,
      active: true,
      past_due: true,
      canceled: false,
      unpaid: false,
      paused: false,
    });
  });

  it('grants nothing to a customer with no subscription', () => {
    expect(subscriptionGrantsPlan(null)).toBe(false);
  });
});

describe('publicBilling', () => {
  it('reports a failed payment that Stripe retries as past due', () => {
    expect(publicBilling({ billing: { status: 'past_due', inTrial: false } })).toEqual({
      status: 'past_due',
    });
  });

  it('reports a subscription during its free trial as trialing', () => {
    expect(publicBilling({ billing: { status: 'trialing', inTrial: true } })).toEqual({
      status: 'trialing',
    });
  });

  it('reports a subscription whose synced row still says trialing after its trial end as active', () => {
    expect(publicBilling({ billing: { status: 'trialing', inTrial: false } })).toEqual({
      status: 'active',
    });
  });

  it('reports an active subscription whose first charge waits for the trial end as trialing', () => {
    expect(publicBilling({ billing: { status: 'active', inTrial: true } })).toEqual({
      status: 'trialing',
    });
  });

  it('reports no billing for a customer who never finished Checkout', () => {
    expect(publicBilling({ billing: { status: null, inTrial: false } })).toBeNull();
  });

  it('reports an active subscription past any trial as active', () => {
    expect(publicBilling({ billing: active })).toEqual({ status: 'active' });
  });

  it('reports no billing for a lapsed or cancelled subscription', () => {
    expect(publicBilling({ billing: inactive })).toBeNull();
  });

  it('reports no billing for a workspace that never added a card', () => {
    expect(publicBilling({ billing: null })).toBeNull();
  });
});

describe('knownWorkspaceKind', () => {
  it('keeps a kind this version knows and drops any other', () => {
    expect(['personal', 'team', 'enterprise', ''].map(knownWorkspaceKind)).toEqual([
      'personal',
      'team',
      undefined,
      undefined,
    ]);
  });
});
