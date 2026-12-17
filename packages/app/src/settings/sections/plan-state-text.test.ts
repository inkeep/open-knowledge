import {
  type PublicApiOutputs,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { CREATOR_PLAN, MAX_PLAN, PLAN_OFFERS, TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import { planState } from './plan-state-text';

type WorkspaceEntry = PublicApiOutputs['workspaces']['list']['items'][number];

const NOW = Date.parse('2026-11-02T09:30:00.000Z');
const TRIAL_END = '2027-01-01T12:00:00.000Z';
const RUNNING = { status: 'active', endsAt: TRIAL_END, planId: TEAMS_PRO_PLAN.id };

const OWNER_PERMISSIONS = [
  'can_invite_members',
  'can_manage_members',
  'can_manage_billing',
  'can_update',
  'can_delete',
  'can_create_brains',
];
const MEMBER_PERMISSIONS = ['can_create_brains'];

function entry(
  trial: WorkspaceEntry['trial'],
  billing: WorkspaceEntry['billing'] = null,
  {
    kind = 'team',
    access = { readOnly: false },
    plan = TEAMS_PRO_PLAN,
    granted = OWNER_PERMISSIONS,
  }: {
    readonly kind?: 'team' | 'personal';
    readonly access?: {
      readonly readOnly: boolean;
      readonly membershipChangeUnsettled?: boolean;
    };
    readonly plan?: WorkspaceEntry['plan'];
    readonly granted?: readonly string[];
  } = {},
): WorkspaceEntry {
  return {
    id: 'ws_acme',
    name: 'Acme',
    alias: 'acme',
    description: '',
    role: 'owner',
    kind,
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    plan,
    trial,
    billing,
    basePlanId: null,
    capabilities: {
      ...workspaceCapabilities(
        workspaceCapabilityInputs({
          workspaceKind: kind,
          workspaceReadOnly: access.readOnly,
          membershipChangeUnsettled: access.membershipChangeUnsettled === true,
          permissions: { membership: 'applied', granted: new Set(granted) },
        }),
      ).capabilities,
      leave: { allowed: false, reasons: ['last_owner'] },
    },
  };
}

const READ_ONLY = { readOnly: true };
const READ_ONLY_WHILE_MEMBERSHIP_CHANGES = { ...READ_ONLY, membershipChangeUnsettled: true };
const CARD_ADDED = {
  status: 'trialing',
  cancelAt: null,
  nextCharge: { dueAt: TRIAL_END, amount: 3000, currency: 'usd' },
};
const PAYMENT_FAILED = { status: 'past_due', cancelAt: null, nextCharge: null };
const ENDING = { status: 'active', cancelAt: '2027-02-01T12:00:00.000Z', nextCharge: null };

describe('the plan on Workspace General', () => {
  test('names the plan in force for a read-only workspace of a kind this version does not know', () => {
    expect(
      planState(
        {
          ...entry(null, null, { access: READ_ONLY, plan: { id: 'lab', name: 'Lab' } }),
          kind: 'enterprise',
        },
        PLAN_OFFERS,
        NOW,
        'en',
      ),
    ).toEqual({ name: 'Lab', detail: 'Read-only' });
  });

  test('words each billing state for someone who manages the workspace', () => {
    expect(planState(entry(RUNNING), PLAN_OFFERS, NOW, 'en')).toEqual({
      name: 'Teams Pro',
      detail: 'Free trial until January 1, 2027',
    });
    expect(planState(entry(RUNNING, CARD_ADDED), PLAN_OFFERS, NOW, 'en')).toEqual({
      name: 'Teams Pro',
      detail: 'Next bill January 1, 2027',
    });
    expect(planState(entry(null, PAYMENT_FAILED), PLAN_OFFERS, NOW, 'en')).toEqual({
      name: 'Teams Pro',
      detail: 'Payment failed',
    });
    expect(planState(entry(null, ENDING), PLAN_OFFERS, NOW, 'en')).toEqual({
      name: 'Teams Pro',
      detail: 'Ends February 1, 2027',
    });
    expect(planState(entry(null, null, { access: READ_ONLY }), PLAN_OFFERS, NOW, 'en')).toEqual({
      name: 'Teams Pro',
      detail: 'Read-only',
    });
    expect(planState(entry(null, null), PLAN_OFFERS, NOW, 'en')).toEqual({
      name: 'Teams Pro',
      detail: null,
    });
    expect(
      planState(
        entry(null, null, {
          kind: 'personal',
          plan: CREATOR_PLAN,
        }),
        PLAN_OFFERS,
        NOW,
        'en',
      ),
    ).toEqual({ name: 'Creator', detail: null });
  });

  test('dates only the trial, not a bill, when the next charge is not sent or not known', () => {
    const { nextCharge: _ownersOnly, ...withoutCharge } = CARD_ADDED;
    for (const billing of [withoutCharge, { ...CARD_ADDED, nextCharge: null }])
      expect(planState(entry(RUNNING, billing), PLAN_OFFERS, NOW, 'en')).toEqual({
        name: 'Teams Pro',
        detail: 'Free trial until January 1, 2027',
      });
  });

  test('keeps the scheduled end beside a failed payment', () => {
    expect(
      planState(
        entry(null, { ...PAYMENT_FAILED, cancelAt: '2027-02-01T12:00:00.000Z' }),
        PLAN_OFFERS,
        NOW,
        'en',
      ),
    ).toEqual({ name: 'Teams Pro', detail: 'Payment failed, ends February 1, 2027' });
  });

  test('names a personal workspace that left its trial by its free plan', () => {
    expect(
      planState(
        entry({ status: 'ended_early', endsAt: TRIAL_END, planId: TEAMS_PRO_PLAN.id }, null, {
          kind: 'personal',
          plan: CREATOR_PLAN,
        }),
        PLAN_OFFERS,
        NOW,
        'en',
      ),
    ).toEqual({ name: 'Creator', detail: null });
  });

  test('names the workspace’s own free plan, not the free plan its kind offers', () => {
    expect(
      planState(
        entry(null, null, {
          kind: 'personal',
          plan: MAX_PLAN,
        }),
        PLAN_OFFERS,
        NOW,
        'en',
      ),
    ).toEqual({ name: 'Max', detail: null });
  });

  test('tells a member only the plan, its trial and whether the workspace is read-only', () => {
    const member = { granted: MEMBER_PERMISSIONS };
    expect(planState(entry(RUNNING, null, member), PLAN_OFFERS, NOW, 'en')).toEqual({
      name: 'Teams Pro',
      detail: 'Free trial until January 1, 2027',
    });
    expect(planState(entry(RUNNING, CARD_ADDED, member), PLAN_OFFERS, NOW, 'en')).toEqual({
      name: 'Teams Pro',
      detail: null,
    });
    expect(planState(entry(null, PAYMENT_FAILED, member), PLAN_OFFERS, NOW, 'en')).toEqual({
      name: 'Teams Pro',
      detail: null,
    });
    expect(
      planState(entry(null, null, { ...member, access: READ_ONLY }), PLAN_OFFERS, NOW, 'en'),
    ).toEqual({ name: 'Teams Pro', detail: 'Read-only' });
  });

  test('still says read-only while a membership change in the workspace is being applied', () => {
    for (const granted of [OWNER_PERMISSIONS, MEMBER_PERMISSIONS])
      expect(
        planState(
          entry(null, null, { granted, access: READ_ONLY_WHILE_MEMBERSHIP_CHANGES }),
          PLAN_OFFERS,
          NOW,
          'en',
        ),
      ).toEqual({ name: 'Teams Pro', detail: 'Read-only' });
  });

  test('words the workspace read alone while the plan catalog is loading', () => {
    expect(planState(entry(RUNNING), undefined, NOW, 'en')).toEqual({
      name: 'Teams Pro',
      detail: 'Free trial until January 1, 2027',
    });
    expect(planState(entry(RUNNING, CARD_ADDED), undefined, NOW, 'en')).toEqual({
      name: 'Teams Pro',
      detail: null,
    });
    expect(planState(entry(null, null, { access: READ_ONLY }), undefined, NOW, 'en')).toEqual({
      name: 'Teams Pro',
      detail: 'Read-only',
    });
    expect(planState(entry(null, null), undefined, NOW, 'en')).toEqual({
      name: 'Teams Pro',
      detail: null,
    });
  });

  test('says when a subscription cancelled during the trial ends', () => {
    expect(
      planState(
        entry(RUNNING, { status: 'trialing', cancelAt: TRIAL_END, nextCharge: null }),
        PLAN_OFFERS,
        NOW,
        'en',
      ),
    ).toEqual({ name: 'Teams Pro', detail: 'Ends January 1, 2027' });
  });
});
