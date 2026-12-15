import { describe, expect, test } from 'vitest';
import {
  decideSoleOwnedBrains,
  formatWorkspaceRoles,
  highestWorkspaceRole,
  parseWorkspaceRoles,
  type WorkspaceRole,
} from './workspace-member-decisions.ts';

const ROLE_SETS: readonly {
  readonly held: readonly WorkspaceRole[];
  readonly wire: string;
  readonly highest: WorkspaceRole | null;
}[] = [
  { held: ['owner'], wire: 'owner', highest: 'owner' },
  { held: ['admin'], wire: 'admin', highest: 'admin' },
  { held: ['member'], wire: 'member', highest: 'member' },
  { held: ['owner', 'admin'], wire: 'admin,owner', highest: 'owner' },
  { held: ['admin', 'member'], wire: 'admin,member', highest: 'admin' },
  { held: [], wire: '', highest: null },
];

describe('workspace roles on the wire', () => {
  test.each(ROLE_SETS)(
    '"$wire": the held roles, highest first, format to it, parse back and rank',
    ({ held, wire, highest }) => {
      expect(formatWorkspaceRoles(held)).toBe(wire);
      expect(parseWorkspaceRoles(wire)).toEqual(held);
      expect(highestWorkspaceRole(held)).toBe(highest);
    },
  );

  test('the highest role wins whatever order the roles are listed in', () => {
    expect(highestWorkspaceRole(['member', 'owner'])).toBe('owner');
    expect(highestWorkspaceRole(['member', 'admin'])).toBe('admin');
    expect(highestWorkspaceRole(['admin', 'member', 'owner'])).toBe('owner');
  });

  test('a role string with an unknown or repeated part parses to the known roles once', () => {
    expect(parseWorkspaceRoles('member,guest,member')).toEqual(['member']);
    expect(highestWorkspaceRole(parseWorkspaceRoles('viewer'))).toBeNull();
  });
});

describe('decideSoleOwnedBrains', () => {
  const wine = { brainId: 'brain_wine', name: 'Wine' };
  const launch = { brainId: 'brain_launch', name: 'Launch plan' };

  test('a caller with can_remove_owners takes over every brain the person owns alone', () => {
    expect(decideSoleOwnedBrains({ soleOwned: [launch, wine], canRemoveOwners: true })).toEqual({
      kind: 'take_over',
      brains: [launch, wine],
    });
  });

  test('nobody takes over anything when the person owns no brain alone', () => {
    expect(decideSoleOwnedBrains({ soleOwned: [], canRemoveOwners: false })).toEqual({
      kind: 'take_over',
      brains: [],
    });
    expect(decideSoleOwnedBrains({ soleOwned: [], canRemoveOwners: true })).toEqual({
      kind: 'take_over',
      brains: [],
    });
  });

  test('anyone without can_remove_owners is refused with a count and no brain names', () => {
    expect(decideSoleOwnedBrains({ soleOwned: [wine, launch], canRemoveOwners: false })).toEqual({
      kind: 'refused',
      refusal: { reason: 'sole_brain_owner', brainCount: 2 },
    });
  });
});
