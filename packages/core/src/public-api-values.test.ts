import { describe, expect, it } from 'vitest';
import {
  knownWorkspaceKind,
  publicBilling,
  STRIPE_SUBSCRIPTION_STATUSES,
  subscriptionGrantsPlan,
  type WorkspaceBillingState,
} from './public-api-values.ts';

const active: WorkspaceBillingState = { status: 'active' };
const inactive: WorkspaceBillingState = { status: 'canceled' };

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
    expect(publicBilling({ billing: { status: 'past_due' } })).toEqual({ status: 'past_due' });
  });

  it('reports a subscription during its free trial', () => {
    expect(publicBilling({ billing: { status: 'trialing' } })).toEqual({ status: 'subscribed' });
  });

  it('reports no billing for a customer who never finished Checkout', () => {
    expect(publicBilling({ billing: { status: null } })).toBeNull();
  });

  it('reports a subscription for an active subscription', () => {
    expect(publicBilling({ billing: active })).toEqual({ status: 'subscribed' });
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
