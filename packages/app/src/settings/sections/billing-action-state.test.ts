import { describe, expect, test } from 'vitest';
import {
  type BillingActionEvent,
  type BillingActionState,
  billingActionBusy,
  billingActionFailureAt,
  billingActionPending,
  billingActionToast,
  IDLE_BILLING_ACTION,
  transitionBillingAction,
  trialRestoreSettled,
} from './billing-action-state';

const UNTIL = '2027-01-01T12:00:00.000Z';

const STATES = {
  idle: IDLE_BILLING_ACTION,
  'working checkout': { kind: 'working', action: 'checkout', interval: 'month' },
  'working portal from card': { kind: 'working', action: 'portal', from: 'card' },
  'working portal from change': { kind: 'working', action: 'portal', from: 'change' },
  'working trial end': { kind: 'working', action: 'trial-end', fallback: 'Creator' },
  'working trial restore': { kind: 'working', action: 'trial-restore', until: UNTIL },
  'leaving checkout': { kind: 'leaving', action: 'checkout', interval: 'month' },
  'leaving portal from card': { kind: 'leaving', action: 'portal', from: 'card' },
  'leaving portal from change': { kind: 'leaving', action: 'portal', from: 'change' },
  'changed trial end': { kind: 'changed', action: 'trial-end', fallback: 'Creator' },
  'changed trial restore': { kind: 'changed', action: 'trial-restore', until: UNTIL },
  'failed checkout': {
    kind: 'failed',
    action: 'checkout',
    interval: 'month',
    reason: 'unavailable',
  },
  'failed portal from card': {
    kind: 'failed',
    action: 'portal',
    from: 'card',
    reason: 'unavailable',
  },
  'failed portal from change': {
    kind: 'failed',
    action: 'portal',
    from: 'change',
    reason: 'unavailable',
  },
  'failed trial end': {
    kind: 'failed',
    action: 'trial-end',
    fallback: 'Creator',
    reason: 'unavailable',
  },
  'failed trial restore': {
    kind: 'failed',
    action: 'trial-restore',
    until: UNTIL,
    reason: 'unavailable',
  },
} as const satisfies Record<string, BillingActionState>;

type StateName = keyof typeof STATES;

const EVENTS = {
  'start checkout': { kind: 'started', target: { action: 'checkout', interval: 'month' } },
  'stripe opened': { kind: 'stripe-opened' },
  'trial changed': { kind: 'trial-changed' },
  refused: { kind: 'refused', error: new TypeError('Failed to fetch') },
  'page restored': { kind: 'page-restored' },
  dismissed: { kind: 'dismissed' },
} as const satisfies Record<string, BillingActionEvent>;

type EventName = keyof typeof EVENTS;

const TABLE: Record<StateName, Record<EventName, StateName>> = {
  idle: {
    'start checkout': 'working checkout',
    'stripe opened': 'idle',
    'trial changed': 'idle',
    refused: 'idle',
    'page restored': 'idle',
    dismissed: 'idle',
  },
  'working checkout': {
    'start checkout': 'working checkout',
    'stripe opened': 'leaving checkout',
    'trial changed': 'working checkout',
    refused: 'failed checkout',
    'page restored': 'working checkout',
    dismissed: 'working checkout',
  },
  'working portal from card': {
    'start checkout': 'working portal from card',
    'stripe opened': 'leaving portal from card',
    'trial changed': 'working portal from card',
    refused: 'failed portal from card',
    'page restored': 'working portal from card',
    dismissed: 'working portal from card',
  },
  'working portal from change': {
    'start checkout': 'working portal from change',
    'stripe opened': 'leaving portal from change',
    'trial changed': 'working portal from change',
    refused: 'failed portal from change',
    'page restored': 'working portal from change',
    dismissed: 'working portal from change',
  },
  'working trial end': {
    'start checkout': 'working trial end',
    'stripe opened': 'working trial end',
    'trial changed': 'changed trial end',
    refused: 'failed trial end',
    'page restored': 'working trial end',
    dismissed: 'working trial end',
  },
  'working trial restore': {
    'start checkout': 'working trial restore',
    'stripe opened': 'working trial restore',
    'trial changed': 'changed trial restore',
    refused: 'failed trial restore',
    'page restored': 'working trial restore',
    dismissed: 'working trial restore',
  },
  'leaving checkout': {
    'start checkout': 'leaving checkout',
    'stripe opened': 'leaving checkout',
    'trial changed': 'leaving checkout',
    refused: 'leaving checkout',
    'page restored': 'idle',
    dismissed: 'leaving checkout',
  },
  'leaving portal from card': {
    'start checkout': 'leaving portal from card',
    'stripe opened': 'leaving portal from card',
    'trial changed': 'leaving portal from card',
    refused: 'leaving portal from card',
    'page restored': 'idle',
    dismissed: 'leaving portal from card',
  },
  'leaving portal from change': {
    'start checkout': 'leaving portal from change',
    'stripe opened': 'leaving portal from change',
    'trial changed': 'leaving portal from change',
    refused: 'leaving portal from change',
    'page restored': 'idle',
    dismissed: 'leaving portal from change',
  },
  'changed trial end': {
    'start checkout': 'working checkout',
    'stripe opened': 'changed trial end',
    'trial changed': 'changed trial end',
    refused: 'changed trial end',
    'page restored': 'changed trial end',
    dismissed: 'idle',
  },
  'changed trial restore': {
    'start checkout': 'working checkout',
    'stripe opened': 'changed trial restore',
    'trial changed': 'changed trial restore',
    refused: 'changed trial restore',
    'page restored': 'changed trial restore',
    dismissed: 'idle',
  },
  'failed checkout': {
    'start checkout': 'working checkout',
    'stripe opened': 'failed checkout',
    'trial changed': 'failed checkout',
    refused: 'failed checkout',
    'page restored': 'idle',
    dismissed: 'idle',
  },
  'failed portal from card': {
    'start checkout': 'working checkout',
    'stripe opened': 'failed portal from card',
    'trial changed': 'failed portal from card',
    refused: 'failed portal from card',
    'page restored': 'idle',
    dismissed: 'idle',
  },
  'failed portal from change': {
    'start checkout': 'working checkout',
    'stripe opened': 'failed portal from change',
    'trial changed': 'failed portal from change',
    refused: 'failed portal from change',
    'page restored': 'idle',
    dismissed: 'idle',
  },
  'failed trial end': {
    'start checkout': 'working checkout',
    'stripe opened': 'failed trial end',
    'trial changed': 'failed trial end',
    refused: 'failed trial end',
    'page restored': 'failed trial end',
    dismissed: 'idle',
  },
  'failed trial restore': {
    'start checkout': 'working checkout',
    'stripe opened': 'failed trial restore',
    'trial changed': 'failed trial restore',
    refused: 'failed trial restore',
    'page restored': 'failed trial restore',
    dismissed: 'idle',
  },
};

const CELLS = Object.entries(TABLE).flatMap(([from, row]) =>
  Object.entries(row).map(([event, to]) => [from, event, to] as const),
);

describe('the billing action transition table', () => {
  test.each(CELLS)('%s, then %s, is %s', (from, event, to) => {
    expect(transitionBillingAction(STATES[from as StateName], EVENTS[event as EventName])).toEqual(
      STATES[to],
    );
  });

  test('every target can start from idle, and the change it names is kept', () => {
    expect(
      transitionBillingAction(IDLE_BILLING_ACTION, {
        kind: 'started',
        target: { action: 'trial-restore', until: UNTIL },
      }),
    ).toEqual(STATES['working trial restore']);
    expect(
      transitionBillingAction(STATES['failed trial end'], {
        kind: 'started',
        target: { action: 'portal', from: 'change' },
      }),
    ).toEqual(STATES['working portal from change']);
  });
});

describe('what the billing page shows for each state', () => {
  test('only an action in flight or a page leaving for Stripe holds the other buttons', () => {
    const busy = Object.entries(STATES)
      .filter(([, state]) => billingActionBusy(state))
      .map(([name]) => name);
    expect(busy).toEqual([
      'working checkout',
      'working portal from card',
      'working portal from change',
      'working trial end',
      'working trial restore',
      'leaving checkout',
      'leaving portal from card',
      'leaving portal from change',
    ]);
  });

  test('a button shows progress for the action in flight, wherever it was started', () => {
    const leaving = STATES['leaving portal from change'];
    expect(billingActionPending(leaving, 'portal')).toBe(true);
    expect(billingActionPending(leaving, 'checkout')).toBe(false);
    expect(billingActionPending(STATES['working trial restore'], 'trial-restore')).toBe(true);
    expect(billingActionPending(STATES['failed checkout'], 'checkout')).toBe(false);
  });

  test('a failure is reported where its action was started', () => {
    const shownAt = (name: StateName) =>
      (['plan-card', 'plans', 'change'] as const).filter(
        (surface) => billingActionFailureAt(STATES[name], surface) !== null,
      );
    expect(shownAt('failed checkout')).toEqual(['plan-card', 'plans']);
    expect(shownAt('failed portal from card')).toEqual(['plan-card']);
    expect(shownAt('failed portal from change')).toEqual(['change']);
    expect(shownAt('failed trial end')).toEqual(['change']);
    expect(shownAt('failed trial restore')).toEqual(['plans']);
    expect(shownAt('working checkout')).toEqual([]);
  });

  test('every failure but going back to the trial, which says so beside its button, is also toasted', () => {
    const toasted = Object.entries(STATES)
      .filter(([, state]) => billingActionToast(state) !== null)
      .map(([name]) => name);
    expect(toasted).toEqual([
      'failed checkout',
      'failed portal from card',
      'failed portal from change',
      'failed trial end',
    ]);
  });

  test('going back to the trial is also toasted when it was refused because the workspace now pays or has no free plan, which removes its button', () => {
    const reasons = ['trial_ended', 'paid_subscription', 'no_free_plan', 'unavailable'] as const;
    const toasted = reasons.filter(
      (reason) =>
        billingActionToast({ kind: 'failed', action: 'trial-restore', until: UNTIL, reason }) !==
        null,
    );
    expect(toasted).toEqual(['paid_subscription', 'no_free_plan']);
  });

  test('going back to the trial has settled once it changed the plan or failed', () => {
    const settled = Object.entries(STATES)
      .filter(([, state]) => trialRestoreSettled(state))
      .map(([name]) => name);
    expect(settled).toEqual(['changed trial restore', 'failed trial restore']);
  });
});
