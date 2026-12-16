import { describe, expect, test } from 'vitest';
import * as z from 'zod';
import type { BrainRole } from './brain-permissions.ts';
import {
  assignableRolesOf,
  BrainMemberCapabilitiesSchema,
  brainMemberCapabilities,
  brainMemberChangeDenial,
  brainMemberWithoutNamedRoleCapabilities,
  MEMBER_ACTIONS,
  type MemberCapability,
  type MemberChange,
  readMemberCapabilities,
  WorkspaceMemberCapabilitiesSchema,
  workspaceMemberCapabilities,
  workspaceMemberChangeDenial,
} from './capabilities.ts';
import { can, whyNot } from './capability-list.ts';
import { BRAIN_MEMBER_ACTION_REFUSALS, WORKSPACE_MEMBER_ACTION_REFUSALS } from './permission.ts';
import type { WorkspaceRosterEntry } from './workspace-member-decisions.ts';

const ROLE = 'insufficient_role';
const LAST_OWNER = 'last_owner';
const SELF = 'self';
const REMOVED = 'member_removed';
const PENDING = 'membership_pending';
const NO_NAMED_ROLE = 'no_named_role';

const OWNER_AUTHORITY = { canManageMembers: true, canRemoveOwners: true };
const ADMIN_AUTHORITY = { canManageMembers: true, canRemoveOwners: false };
const NO_AUTHORITY = { canManageMembers: false, canRemoveOwners: false };

const TWO_OWNERS: readonly WorkspaceRosterEntry[] = [
  { userId: 'me', role: 'owner' },
  { userId: 'partner', role: 'owner' },
  { userId: 'ada', role: 'admin' },
  { userId: 'mo', role: 'member' },
];
const ONE_OWNER: readonly WorkspaceRosterEntry[] = TWO_OWNERS.filter(
  (entry) => entry.userId !== 'partner',
);
const ADMIN_CALLER: readonly WorkspaceRosterEntry[] = [
  { userId: 'olu', role: 'owner' },
  { userId: 'me', role: 'admin' },
  { userId: 'ada', role: 'admin' },
  { userId: 'mo', role: 'member' },
];

const OLD_NAMES = { changeRole: 'canChangeRole', remove: 'canRemove' } as const;

function decision(capabilities: MemberCapability<string, string>) {
  const read = readMemberCapabilities(capabilities);
  const reasons: Partial<Record<'canChangeRole' | 'canRemove', readonly string[]>> = {};
  for (const action of MEMBER_ACTIONS)
    if (!can(read, action)) reasons[OLD_NAMES[action]] = whyNot(read, action);
  return {
    assignableRoles: assignableRolesOf(capabilities),
    capabilities: { canChangeRole: can(read, 'changeRole'), canRemove: can(read, 'remove') },
    capabilityReasons: reasons,
  };
}

function workspaceAnswer(
  roster: readonly WorkspaceRosterEntry[],
  userId: string,
  authority: typeof OWNER_AUTHORITY,
  seated = true,
  membershipChangeUnsettled = false,
) {
  return workspaceMemberCapabilities({
    roster,
    actorUserId: 'me',
    userId,
    authority,
    recordedRoles: [],
    seated,
    membershipChangeUnsettled,
  });
}

function workspaceRow(
  roster: readonly WorkspaceRosterEntry[],
  userId: string,
  authority: typeof OWNER_AUTHORITY,
  seated = true,
) {
  return decision(workspaceAnswer(roster, userId, authority, seated).capabilities);
}

function allowed(assignableRoles: readonly string[]) {
  return {
    assignableRoles,
    capabilities: { canChangeRole: true, canRemove: true },
    capabilityReasons: {},
  };
}

describe('what a workspace owner or administrator can do to each person in the members list', () => {
  test.each([
    {
      who: 'an owner, to another owner, while a second owner remains',
      row: () => workspaceRow(TWO_OWNERS, 'partner', OWNER_AUTHORITY),
      answer: allowed(['admin', 'member']),
    },
    {
      who: 'an owner, to an administrator',
      row: () => workspaceRow(TWO_OWNERS, 'ada', OWNER_AUTHORITY),
      answer: allowed(['owner', 'member']),
    },
    {
      who: 'an owner, to a member',
      row: () => workspaceRow(TWO_OWNERS, 'mo', OWNER_AUTHORITY),
      answer: allowed(['owner', 'admin']),
    },
    {
      who: 'an administrator, to another administrator, who can be made a member but not an owner',
      row: () => workspaceRow(ADMIN_CALLER, 'ada', ADMIN_AUTHORITY),
      answer: allowed(['member']),
    },
    {
      who: 'an administrator, to a member, who can be made an administrator but not an owner',
      row: () => workspaceRow(ADMIN_CALLER, 'mo', ADMIN_AUTHORITY),
      answer: allowed(['admin']),
    },
  ])('$who', ({ row, answer }) => {
    expect(row()).toEqual(answer);
  });

  test('an owner can step down while another owner remains, but leaves rather than removing themself', () => {
    expect(workspaceRow(TWO_OWNERS, 'me', OWNER_AUTHORITY)).toEqual({
      assignableRoles: ['admin', 'member'],
      capabilities: { canChangeRole: true, canRemove: false },
      capabilityReasons: { canRemove: [SELF] },
    });
  });

  test('the only owner cannot step down, because the workspace would have no owner', () => {
    expect(workspaceRow(ONE_OWNER, 'me', OWNER_AUTHORITY)).toEqual({
      assignableRoles: [],
      capabilities: { canChangeRole: false, canRemove: false },
      capabilityReasons: { canChangeRole: [LAST_OWNER], canRemove: [SELF] },
    });
  });

  test('an administrator cannot change or remove an owner, because only an owner can', () => {
    expect(workspaceRow(ADMIN_CALLER, 'olu', ADMIN_AUTHORITY)).toEqual({
      assignableRoles: [],
      capabilities: { canChangeRole: false, canRemove: false },
      capabilityReasons: { canChangeRole: [ROLE], canRemove: [ROLE] },
    });
  });

  test('an administrator can make themself a member and leaves rather than removing themself', () => {
    expect(workspaceRow(ADMIN_CALLER, 'me', ADMIN_AUTHORITY)).toEqual({
      assignableRoles: ['member'],
      capabilities: { canChangeRole: true, canRemove: false },
      capabilityReasons: { canRemove: [SELF] },
    });
  });

  test('someone without the right to manage members can do nothing to anyone else, for their role', () => {
    for (const userId of ['partner', 'ada', 'mo'])
      expect(workspaceRow(TWO_OWNERS, userId, NO_AUTHORITY), userId).toEqual({
        assignableRoles: [],
        capabilities: { canChangeRole: false, canRemove: false },
        capabilityReasons: { canChangeRole: [ROLE], canRemove: [ROLE] },
      });
  });

  test('a person who holds two roles can be given any one of the three', () => {
    const roster = [...TWO_OWNERS, { userId: 'mo', role: 'admin' as const }];
    expect(workspaceRow(roster, 'mo', OWNER_AUTHORITY)).toEqual(
      allowed(['owner', 'admin', 'member']),
    );
  });

  test('nothing can be done to someone who was removed, for that reason alone, by a caller who could manage them', () => {
    expect(workspaceRow(ONE_OWNER, 'gone', OWNER_AUTHORITY, false)).toEqual({
      assignableRoles: [],
      capabilities: { canChangeRole: false, canRemove: false },
      capabilityReasons: { canChangeRole: [REMOVED], canRemove: [REMOVED] },
    });
    expect(workspaceRow(ONE_OWNER, 'gone', ADMIN_AUTHORITY, false).capabilityReasons).toEqual({
      canChangeRole: [REMOVED],
      canRemove: [REMOVED],
    });
  });

  test('a caller without the authority is refused for their role before anything about the person, so the answer reveals nothing', () => {
    const removedOwner = workspaceMemberCapabilities({
      roster: ONE_OWNER,
      actorUserId: 'me',
      userId: 'gone',
      authority: ADMIN_AUTHORITY,
      recordedRoles: ['owner'],
      seated: false,
      membershipChangeUnsettled: false,
    });
    expect(decision(removedOwner.capabilities).capabilityReasons).toEqual({
      canChangeRole: [ROLE],
      canRemove: [ROLE],
    });
    for (const [userId, seated] of [
      ['mo', false],
      ['newcomer', true],
      ['me', true],
    ] as const)
      expect({
        userId,
        reasons: workspaceRow(ONE_OWNER, userId, NO_AUTHORITY, seated).capabilityReasons,
      }).toEqual({ userId, reasons: { canChangeRole: [ROLE], canRemove: [ROLE] } });
  });

  test('nothing can be done to anyone while a change to the workspace members is being applied, for that reason alone', () => {
    for (const userId of ['partner', 'ada', 'mo'])
      expect(
        decision(workspaceAnswer(TWO_OWNERS, userId, OWNER_AUTHORITY, true, true).capabilities),
      ).toEqual({
        assignableRoles: [],
        capabilities: { canChangeRole: false, canRemove: false },
        capabilityReasons: { canChangeRole: [PENDING], canRemove: [PENDING] },
      });
    expect(
      decision(workspaceAnswer(ONE_OWNER, 'gone', OWNER_AUTHORITY, false, true).capabilities)
        .capabilityReasons,
    ).toEqual({ canChangeRole: [PENDING], canRemove: [PENDING] });
  });

  test('nothing can be done yet to someone whose addition is still being applied, for that reason alone', () => {
    expect(workspaceRow(ONE_OWNER, 'newcomer', OWNER_AUTHORITY)).toEqual({
      assignableRoles: [],
      capabilities: { canChangeRole: false, canRemove: false },
      capabilityReasons: { canChangeRole: [PENDING], canRemove: [PENDING] },
    });
  });
});

const BRAIN_ROLES = ['owner', 'editor', 'viewer'] as const satisfies readonly BrainRole[];

const BRAIN: readonly { readonly userId: string; readonly role: BrainRole }[] = [
  { userId: 'me', role: 'owner' },
  { userId: 'partner', role: 'owner' },
  { userId: 'ed', role: 'editor' },
  { userId: 'vi', role: 'viewer' },
];

function brainAnswer(
  callerRole: BrainRole,
  roster: readonly { readonly userId: string; readonly role: BrainRole }[],
  userId: string,
) {
  const member = roster.find((entry) => entry.userId === userId);
  if (member === undefined) throw new Error(`${userId} is not on the brain`);
  return brainMemberCapabilities({ callerRole, roster, member });
}

function brainRow(
  callerRole: BrainRole,
  roster: readonly { readonly userId: string; readonly role: BrainRole }[],
  userId: string,
) {
  return decision(brainAnswer(callerRole, roster, userId).capabilities);
}

const REFUSED_FOR_ROLE = {
  assignableRoles: [],
  capabilities: { canChangeRole: false, canRemove: false },
  capabilityReasons: { canChangeRole: [ROLE], canRemove: [ROLE] },
};

describe('what a brain member can do to each person in the brain members list', () => {
  test('uses the caller role when capabilities are explicitly undefined', () => {
    const facts = {
      callerRole: 'owner' as const,
      callerCapabilities: undefined,
      roster: BRAIN,
      member: BRAIN[1],
    };
    expect(brainMemberChangeDenial(facts, { action: 'remove' })).toBeUndefined();
  });

  test.each([
    {
      who: 'an Owner, to another Owner while one remains',
      row: () => brainRow('owner', BRAIN, 'partner'),
      answer: allowed(['editor', 'viewer']),
    },
    {
      who: 'an Owner, to themself while another Owner remains',
      row: () => brainRow('owner', BRAIN, 'me'),
      answer: allowed(['editor', 'viewer']),
    },
    {
      who: 'an Owner, to an Editor',
      row: () => brainRow('owner', BRAIN, 'ed'),
      answer: allowed(['owner', 'viewer']),
    },
    {
      who: 'an Owner, to a Viewer',
      row: () => brainRow('owner', BRAIN, 'vi'),
      answer: allowed(['owner', 'editor']),
    },
    {
      who: 'an Editor, to a Viewer, who can be made an Editor but not an Owner',
      row: () => brainRow('editor', BRAIN, 'vi'),
      answer: allowed(['editor']),
    },
    {
      who: 'an Editor, to themself, who can step down to Viewer or remove their own role',
      row: () => brainRow('editor', BRAIN, 'ed'),
      answer: allowed(['viewer']),
    },
  ])('$who', ({ row, answer }) => {
    expect(row()).toEqual(answer);
  });

  test('an Editor cannot change or remove an Owner, because only an Owner can', () => {
    expect(brainRow('editor', BRAIN, 'partner')).toEqual(REFUSED_FOR_ROLE);
  });

  test('a Viewer can do nothing to anyone, themself included, for their role', () => {
    for (const { userId } of BRAIN)
      expect(brainRow('viewer', BRAIN, userId), userId).toEqual(REFUSED_FOR_ROLE);
  });

  test('the only Owner cannot step down or remove their role, because the brain would have no Owner', () => {
    const roster = BRAIN.filter((entry) => entry.userId !== 'partner');
    expect(brainRow('owner', roster, 'me')).toEqual({
      assignableRoles: [],
      capabilities: { canChangeRole: false, canRemove: false },
      capabilityReasons: { canChangeRole: [LAST_OWNER], canRemove: [LAST_OWNER] },
    });
  });

  test('an Editor of a brain with no Owner still changes and removes Editors and Viewers', () => {
    const roster = BRAIN.filter((entry) => entry.role !== 'owner');
    expect(brainRow('editor', roster, 'vi')).toEqual(allowed(['editor']));
  });

  test('an Editor told about the only Owner hears about their own role, which the brain checks first', () => {
    const roster = BRAIN.filter((entry) => entry.userId !== 'me');
    expect(brainRow('editor', roster, 'partner')).toEqual(REFUSED_FOR_ROLE);
  });
});

const EVERY_WORKSPACE_ROW = [TWO_OWNERS, ONE_OWNER, ADMIN_CALLER].flatMap((roster) =>
  [OWNER_AUTHORITY, ADMIN_AUTHORITY, NO_AUTHORITY].flatMap((authority) =>
    [...roster.map((entry) => entry.userId), 'newcomer'].flatMap((userId) =>
      [true, false].map(
        (seated) => workspaceAnswer(roster, userId, authority, seated).capabilities,
      ),
    ),
  ),
);

const EVERY_BRAIN_ROW = [
  ...BRAIN_ROLES.flatMap((callerRole) =>
    [BRAIN, BRAIN.filter((entry) => entry.userId !== 'partner')].flatMap((roster) =>
      roster.map(({ userId }) => brainAnswer(callerRole, roster, userId).capabilities),
    ),
  ),
  brainMemberWithoutNamedRoleCapabilities().capabilities,
];

describe.each([
  {
    kind: 'workspace member',
    rows: EVERY_WORKSPACE_ROW,
    schema: WorkspaceMemberCapabilitiesSchema,
    reasons: [ROLE, LAST_OWNER, SELF, REMOVED, PENDING],
    givenAlone: [SELF, REMOVED, PENDING],
    roles: ['owner', 'admin', 'member'],
  },
  {
    kind: 'brain member',
    rows: EVERY_BRAIN_ROW,
    schema: BrainMemberCapabilitiesSchema,
    reasons: [ROLE, LAST_OWNER, NO_NAMED_ROLE],
    givenAlone: [NO_NAMED_ROLE],
    roles: ['owner', 'editor', 'viewer'],
  },
])('the published $kind row capability list', ({ rows, schema, reasons, givenAlone, roles }) => {
  const described = () => JSON.stringify(z.toJSONSchema(schema, { io: 'output' }));

  test('it describes every answer exactly, changeRole allowed exactly when it has a role to assign', () => {
    for (const row of rows) {
      expect(schema.parse(row)).toEqual(row);
      expect(Object.keys(row)).toEqual([...MEMBER_ACTIONS]);
      const changeRole = row.changeRole;
      expect(changeRole?.allowed).toBe(assignableRolesOf(row).length > 0);
    }
  });

  test('a changeRole entry that disagrees with its roles, or an entry that disagrees with its reasons, is not a capability', () => {
    const refused = {
      changeRole: { allowed: false, reasons: [ROLE], assignableRoles: [] },
      remove: { allowed: false, reasons: [ROLE] },
    };
    expect(schema.safeParse(refused).success).toBe(true);
    expect(
      schema.safeParse({
        ...refused,
        changeRole: { ...refused.changeRole, assignableRoles: ['owner'] },
      }).success,
    ).toBe(false);
    expect(
      schema.safeParse({
        ...refused,
        changeRole: { allowed: true, reasons: [], assignableRoles: [] },
      }).success,
    ).toBe(false);
    expect(
      schema.safeParse({ ...refused, remove: { allowed: true, reasons: [ROLE] } }).success,
    ).toBe(false);
    expect(
      schema.safeParse({ ...refused, changeRole: { allowed: false, reasons: [ROLE] } }).success,
    ).toBe(false);
  });

  test('a reason about the person themselves is given alone', () => {
    for (const row of rows)
      for (const { reasons: given } of Object.values(row))
        if (given.some((reason) => givenAlone.includes(reason))) expect(given).toHaveLength(1);
  });

  test('every reason a row can give is published as a known value', () => {
    const given = new Set(
      rows.flatMap((row) => Object.values(row).flatMap((entry) => entry.reasons)),
    );
    expect([...given].sort()).toEqual([...reasons].sort());
    for (const reason of given) expect(described()).toContain(`\`${reason}\`:`);
  });

  test('actions and reasons are advertised as open strings, and the assignable roles as an open list of known roles', () => {
    const json = JSON.stringify(z.toJSONSchema(schema, { io: 'output' }));
    expect(json.match(/"enum"/g) ?? []).toHaveLength(0);
    expect(json).toContain(`"x-extensible-enum":${JSON.stringify(roles)}`);
  });

  test('a client accepts a role, a reason and an action it does not know yet, and reads only the actions it knows', () => {
    const offered = [...roles.slice(1), 'a_role_added_later'];
    const reply = {
      changeRole: { allowed: true, reasons: [], assignableRoles: offered },
      remove: { allowed: false, reasons: ['a_reason_added_later'] },
      suspend: { allowed: false, reasons: [ROLE] },
    };
    const parsed = schema.parse(reply);
    expect(parsed).toEqual(reply);
    expect(assignableRolesOf(parsed)).toEqual(offered);
    const read = readMemberCapabilities(parsed);
    expect(can(read, 'changeRole')).toBe(true);
    expect(whyNot(read, 'remove')).toEqual(['a_reason_added_later']);
    expect(Object.keys(read)).not.toContain('suspend');
  });
});

describe('the refusals each member route publishes are the ones its rules can give', () => {
  const workspaceChanges: readonly MemberChange<WorkspaceRosterEntry['role']>[] = [
    { action: 'remove' },
    ...(['owner', 'admin', 'member'] as const).map((role) => ({
      action: 'changeRole' as const,
      role,
    })),
  ];

  test('every workspace member state refuses an action only with a reason its route text names', () => {
    const given = { changeRole: new Set<string>(), remove: new Set<string>() };
    for (const roster of [TWO_OWNERS, ONE_OWNER, ADMIN_CALLER])
      for (const authority of [OWNER_AUTHORITY, ADMIN_AUTHORITY, NO_AUTHORITY])
        for (const userId of ['me', 'partner', 'olu', 'ada', 'mo', 'gone', 'newcomer'])
          for (const seated of [true, false])
            for (const recordedRoles of [[], ['owner']] as const)
              for (const change of workspaceChanges) {
                const denial = workspaceMemberChangeDenial(
                  {
                    roster,
                    actorUserId: 'me',
                    userId,
                    authority,
                    recordedRoles,
                    seated,
                    membershipChangeUnsettled: false,
                  },
                  change,
                );
                if (denial !== undefined && denial.reason !== PENDING)
                  given[change.action].add(denial.reason);
              }
    expect({ changeRole: [...given.changeRole].sort(), remove: [...given.remove].sort() }).toEqual({
      changeRole: [...WORKSPACE_MEMBER_ACTION_REFUSALS.changeRole].sort(),
      remove: [...WORKSPACE_MEMBER_ACTION_REFUSALS.remove, REMOVED].sort(),
    });
  });

  test('every brain member state refuses an action only with a reason its route text names', () => {
    const given = { changeRole: new Set<string>(), remove: new Set<string>() };
    const roster = BRAIN.filter((entry) => entry.userId !== 'partner');
    for (const members of [BRAIN, roster])
      for (const callerRole of BRAIN_ROLES)
        for (const member of members)
          for (const change of [
            { action: 'remove' } as const,
            ...BRAIN_ROLES.map((role) => ({ action: 'changeRole' as const, role })),
          ]) {
            const denial = brainMemberChangeDenial({ callerRole, roster: members, member }, change);
            if (denial !== undefined) given[change.action].add(denial.reason);
          }
    expect({ changeRole: [...given.changeRole].sort(), remove: [...given.remove].sort() }).toEqual({
      changeRole: [...BRAIN_MEMBER_ACTION_REFUSALS.changeRole].sort(),
      remove: [...BRAIN_MEMBER_ACTION_REFUSALS.remove].sort(),
    });
  });
});
