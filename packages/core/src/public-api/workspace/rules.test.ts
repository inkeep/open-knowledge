import { expect, test } from 'vitest';
import { PLAN_LIMIT_RULES, WORKSPACE_RULE } from './rules.ts';

test('a personal workspace refuses an action only in a personal workspace', () => {
  expect(WORKSPACE_RULE.isWorkspacePersonal.refusesWhen({ workspaceKind: 'personal' })).toBe(true);
  expect(WORKSPACE_RULE.isWorkspacePersonal.refusesWhen({ workspaceKind: 'team' })).toBe(false);
});

test('an inviter is outside the company domains when a team workspace has not approved their email domain, and only managing members exempts them', () => {
  const rule = WORKSPACE_RULE.isInviterOutsideCompanyDomains;
  const team = { workspaceKind: 'team' } as const;
  expect(rule.refusesWhen({ ...team, callerEmailDomainApproved: false })).toBe(true);
  expect(rule.refusesWhen({ ...team, callerEmailDomainApproved: true })).toBe(false);
  expect(rule.refusesWhen({ workspaceKind: 'personal', callerEmailDomainApproved: false })).toBe(
    false,
  );
  expect(rule.unlessHeld).toBe('can_manage_members');
});

test('the brain count limit refuses at its maximum, never without one, and names it', () => {
  const brainCount = PLAN_LIMIT_RULES.brainCount;
  const full = { brainCountUse: { used: 3, maximum: 3 } };
  expect(brainCount.refusesWhen(full)).toBe(true);
  expect(brainCount.refusesWhen({ brainCountUse: { used: 2, maximum: 3 } })).toBe(false);
  expect(brainCount.refusesWhen({ brainCountUse: { used: 3, maximum: null } })).toBe(false);
  expect(brainCount.limitReached?.(full)).toEqual({ limit: 'brainCount', maximum: 3 });
});
