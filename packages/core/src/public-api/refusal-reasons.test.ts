import { describe, expect, test } from 'vitest';
import * as z from 'zod';
import { decodeRefusal, refusalDataSchema } from './refusal-reasons.ts';

describe('decodeRefusal', () => {
  test.each([
    [
      { reason: 'team_workspace_required', retryable: false },
      { reason: 'team_workspace_required' },
    ],
    [{ reason: 'busy' }, { reason: 'busy' }],
    [{ reason: 'busy', retryable: true }, { reason: 'busy' }],
    [
      { reason: 'last_brain_owner', brains: [{ brainId: 'p1', name: 'Handbook' }] },
      { reason: 'last_brain_owner', brains: [{ brainId: 'p1', name: 'Handbook' }] },
    ],
    [
      { reason: 'members_ineligible', userIds: ['u1'] },
      { reason: 'members_ineligible', userIds: ['u1'] },
    ],
    [
      { reason: 'invitation_limit', limit: 'email', maximum: 3, retryAt: '2026-11-02T18:00:00Z' },
      { reason: 'invitation_limit', limit: 'email', maximum: 3, retryAt: '2026-11-02T18:00:00Z' },
    ],
    [{ reason: 'already_invited' }, { reason: 'already_invited' }],
    [
      { reason: 'already_invited', invitationId: 'inv_1' },
      { reason: 'already_invited', invitationId: 'inv_1' },
    ],
    [{ reason: 'seat_payment_failed', retryable: false }, { reason: 'seat_payment_failed' }],
    [{ reason: 'seat_billing_blocked', retryable: false }, { reason: 'seat_billing_blocked' }],
    [
      { reason: 'brain_access_blocked', brainId: 'p1', retryable: false },
      { reason: 'brain_access_blocked', brainId: 'p1' },
    ],
    [{ reason: 'brain_access_blocked', retryable: false }, { reason: 'brain_access_blocked' }],
    [{ reason: 'brain_setting_up', retryable: true }, { reason: 'brain_setting_up' }],
  ])('a known reason with its required details decodes to that reason: %o', (data, expected) => {
    expect(decodeRefusal(data)).toEqual(expected);
  });

  test.each([
    ['last_brain_owner without brains', { reason: 'last_brain_owner' }],
    ['last_brain_owner with no brains', { reason: 'last_brain_owner', brains: [] }],
    ['members_ineligible without userIds', { reason: 'members_ineligible' }],
    ['invitation_limit without retryAt', { reason: 'invitation_limit', limit: 'email' }],
    ['an unknown reason', { reason: 'seats_frozen' }],
    ['a non-string reason', { reason: 7 }],
    ['data without a reason', {}],
    ['absent data', undefined],
  ])('%s decodes as generic', (_, data) => {
    expect(decodeRefusal(data)).toEqual({ reason: null });
  });
});

describe('refusalDataSchema', () => {
  const LeaveRefusal = refusalDataSchema({
    id: 'TestLeaveRefusal',
    description: 'Why leaving was refused.',
    reasons: {
      last_owner: 'You are the last Owner.',
      last_brain_owner: 'You are the last Owner of `brains`.',
      busy: 'A change is still applying. Retry shortly.',
    },
  });

  test('accepts each reason it names, with the details that reason sends', () => {
    const brains = [{ brainId: 'p1', name: 'Handbook' }];
    expect(LeaveRefusal.parse({ reason: 'last_owner', retryable: false })).toEqual({
      reason: 'last_owner',
      retryable: false,
    });
    expect(LeaveRefusal.parse({ reason: 'last_brain_owner', retryable: false, brains })).toEqual({
      reason: 'last_brain_owner',
      retryable: false,
      brains,
    });
    expect(LeaveRefusal.parse({ reason: 'busy', retryable: true })).toEqual({
      reason: 'busy',
      retryable: true,
    });
  });

  test.each([
    [
      'a reason it does not name',
      { reason: 'members_ineligible', retryable: false, userIds: ['u1'] },
    ],
    ['an unknown reason', { reason: 'seats_frozen', retryable: false }],
    [
      'a reason without the details it always sends',
      { reason: 'last_brain_owner', retryable: false },
    ],
    ['a retryable that contradicts the reason', { reason: 'busy', retryable: false }],
    ['no data', {}],
  ])('refuses %s', (_, data) => {
    expect(LeaveRefusal.safeParse(data).success).toBe(false);
  });

  test('describes each reason it names in the order given', () => {
    expect(z.globalRegistry.get(LeaveRefusal)?.description).toContain(
      [
        '`last_owner`: You are the last Owner.',
        '`last_brain_owner`: You are the last Owner of `brains`.',
        '`busy`: A change is still applying. Retry shortly.',
      ].join(' '),
    );
  });
});
