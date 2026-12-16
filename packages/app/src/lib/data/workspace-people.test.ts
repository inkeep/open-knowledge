import { describe, expect, test } from 'vitest';
import { pickablePeoplePage, pickableWorkspacePeople } from './workspace-people';

const settled = {
  changeRole: { allowed: true, reasons: [], assignableRoles: ['admin'] },
  remove: { allowed: true, reasons: [] },
};
const anotherChangeApplying = {
  changeRole: { allowed: false, reasons: ['membership_pending'], assignableRoles: [] },
  remove: { allowed: false, reasons: ['membership_pending'] },
};
const person = (
  userId: string,
  role: 'owner' | 'admin' | 'member' | null,
  capabilities = settled,
) => ({
  user: { userId, name: userId, email: `${userId}@example.test`, image: null },
  role,
  capabilities,
});

describe('pickableWorkspacePeople', () => {
  test('leaves out people with no role on record', () => {
    expect(
      pickableWorkspacePeople([
        person('owner', 'owner'),
        person('no-role', null),
        person('member', 'member'),
      ]).map((row) => row.user.userId),
    ).toEqual(['owner', 'member']);
  });

  test('keeps everyone with a role while an unrelated membership change is applying', () => {
    expect(
      pickableWorkspacePeople([
        person('owner', 'owner', anotherChangeApplying),
        person('admin', 'admin', anotherChangeApplying),
        person('member', 'member', anotherChangeApplying),
      ]).map((row) => row.user.userId),
    ).toEqual(['owner', 'admin', 'member']);
  });
});

describe('pickablePeoplePage', () => {
  test('returns the profiles of people with a role', () => {
    expect(
      pickablePeoplePage({ items: [person('a', 'member'), person('b', null)], nextCursor: null }),
    ).toEqual({ items: [person('a', 'member').user], nextCursor: null });
  });
});
