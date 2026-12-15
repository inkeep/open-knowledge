import { describe, expect, it } from 'vitest';
import {
  brainMemberChangePermission,
  brainOwnership,
  losesLastBrainOwner,
} from './brain-member-decisions.ts';

const roster = [
  { userId: 'alice', role: 'owner' },
  { userId: 'bob', role: 'editor' },
  { userId: 'carol', role: 'viewer' },
] as const;

describe('brain ownership', () => {
  it('names a brain owned while any assignment is an Owner, and ownerless otherwise', () => {
    expect(brainOwnership(roster)).toBe('owned');
    expect(
      brainOwnership([
        { userId: 'alice', role: 'owner' },
        { userId: 'dave', role: 'owner' },
      ]),
    ).toBe('owned');
    expect(
      brainOwnership([
        { userId: 'bob', role: 'editor' },
        { userId: 'carol', role: 'viewer' },
      ]),
    ).toBe('ownerless');
    expect(brainOwnership([])).toBe('ownerless');
  });

  it('counts a change as losing the last Owner only when an owned brain would have none', () => {
    const withoutAlice = roster.filter((entry) => entry.userId !== 'alice');
    expect(losesLastBrainOwner(roster, withoutAlice)).toBe(true);
    expect(losesLastBrainOwner(roster, roster)).toBe(false);
    expect(losesLastBrainOwner(withoutAlice, withoutAlice)).toBe(false);
  });
});

describe('the permission a change to one brain member needs', () => {
  it.each([
    { held: 'editor', change: { kind: 'update', role: 'viewer' }, needs: 'can_share' },
    { held: 'viewer', change: { kind: 'remove' }, needs: 'can_share' },
    { held: 'viewer', change: { kind: 'update', role: 'owner' }, needs: 'can_manage_owners' },
    { held: 'owner', change: { kind: 'update', role: 'editor' }, needs: 'can_manage_owners' },
    { held: 'owner', change: { kind: 'remove' }, needs: 'can_manage_owners' },
    { held: undefined, change: { kind: 'remove' }, needs: 'can_share' },
  ] as const)('$change.kind of a $held to $change.role needs $needs', ({ held, change, needs }) => {
    expect(brainMemberChangePermission(held, change)).toBe(needs);
  });
});
