import type { WorkspaceRole } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { classifyRoleChange, type RoleChange } from './workspace-role';

type Held = 'owner' | 'admin' | 'member' | 'admin,owner' | 'admin,member';

const APPLY: RoleChange = { kind: 'apply' };
const UNCHANGED: RoleChange = { kind: 'unchanged' };
const confirm = (copy: Extract<RoleChange, { kind: 'confirm' }>['copy']): RoleChange => ({
  kind: 'confirm',
  copy,
});

const OTHERS: readonly [Held, WorkspaceRole, RoleChange][] = [
  ['owner', 'owner', UNCHANGED],
  ['owner', 'admin', confirm('demote-owner')],
  ['owner', 'member', confirm('demote-owner-to-member')],
  ['admin', 'owner', confirm('promote-owner')],
  ['admin', 'admin', UNCHANGED],
  ['admin', 'member', confirm('demote-admin')],
  ['member', 'owner', confirm('promote-owner')],
  ['member', 'admin', APPLY],
  ['member', 'member', UNCHANGED],
  ['admin,owner', 'owner', APPLY],
  ['admin,owner', 'admin', confirm('demote-owner')],
  ['admin,owner', 'member', confirm('demote-owner-to-member')],
  ['admin,member', 'owner', confirm('promote-owner')],
  ['admin,member', 'admin', APPLY],
  ['admin,member', 'member', confirm('demote-admin')],
];

const YOURSELF: readonly [Held, WorkspaceRole, RoleChange][] = [
  ['owner', 'owner', UNCHANGED],
  ['owner', 'admin', confirm('self')],
  ['owner', 'member', confirm('self')],
  ['admin', 'owner', confirm('self')],
  ['admin', 'admin', UNCHANGED],
  ['admin', 'member', confirm('self')],
  ['member', 'owner', confirm('self')],
  ['member', 'admin', confirm('self')],
  ['member', 'member', UNCHANGED],
  ['admin,owner', 'owner', APPLY],
  ['admin,owner', 'admin', confirm('self')],
  ['admin,owner', 'member', confirm('self')],
  ['admin,member', 'owner', confirm('self')],
  ['admin,member', 'admin', APPLY],
  ['admin,member', 'member', confirm('self')],
];

function highestOf(held: Held): WorkspaceRole {
  return held.includes('owner') ? 'owner' : held.includes('admin') ? 'admin' : 'member';
}

function from(held: Held) {
  return { from: highestOf(held), holdsOtherRoles: held.includes(',') };
}

describe('classifyRoleChange', () => {
  test.each(OTHERS)('someone else from %s to %s: %o', (held, to, expected) => {
    expect(classifyRoleChange({ self: false, ...from(held), to })).toEqual(expected);
  });

  test.each(YOURSELF)('yourself from %s to %s: %o', (held, to, expected) => {
    expect(classifyRoleChange({ self: true, ...from(held), to })).toEqual(expected);
  });

  test("outside the new demotion confirmations and choosing a multi-role row's own highest role, a change asks first exactly when it did before: for yourself or to make an Owner", () => {
    for (const [self, cases] of [
      [false, OTHERS],
      [true, YOURSELF],
    ] as const)
      for (const [held, to, expected] of cases) {
        const highest = highestOf(held);
        const demotion =
          !self &&
          highest !== to &&
          (highest === 'owner' || (highest === 'admin' && to === 'member'));
        if (demotion || (held.includes(',') && to === highest)) continue;
        const before =
          to === highest ? UNCHANGED.kind : self || to === 'owner' ? 'confirm' : APPLY.kind;
        expect(expected.kind, `${self ? 'yourself' : 'someone else'} ${held} -> ${to}`).toBe(
          before,
        );
      }
  });
});
