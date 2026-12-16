import { describe, expect, test } from 'vitest';
import * as z from 'zod';
import { AUTHZ_PERMISSIONS } from './authz-permissions.generated.ts';
import { blockedOnlyBy } from './capabilities.ts';
import { can, MalformedCapabilitiesError, readCapabilities, whyNot } from './capability-list.ts';
import {
  readWorkspaceCapabilities,
  WORKSPACE_ACTIONS,
  WorkspaceCapabilitiesSchema,
  type WorkspaceCapabilityAction,
  type WorkspaceCapabilityInputs,
  type WorkspacePermission,
  workspaceActionDenial,
  workspaceCapabilities,
  workspaceCapabilityChecks,
  workspaceCapabilityInputs,
} from './workspace-capabilities.ts';

const READ_ONLY = 'workspace_read_only';

const ROLE = 'insufficient_role';
const WORKSPACE_ROLE = ROLE;
const COMPANY_DOMAIN = 'company_domain_required';
const PERSONAL = 'team_workspace_required';
const NO_BILLING = 'billing_not_configured';
const PENDING = 'membership_pending';
const PLAN_LIMIT = 'plan_limit';

const WORKSPACE_CAPABILITY_KEYS = [
  'canInviteMembers',
  'canCreateBrains',
  'canManageBilling',
  'canUpdate',
  'canDelete',
  'canManageMembers',
  'canManageCompanyDomains',
  'canViewAdmin',
] as const;

type WorkspaceCapabilityKey = (typeof WORKSPACE_CAPABILITY_KEYS)[number];

const EVERY_WORKSPACE_PERMISSION: readonly WorkspacePermission[] = [
  'can_invite_members',
  'can_manage_members',
  'can_manage_billing',
  'can_update',
  'can_delete',
  'can_create_brains',
  'can_manage_company_domains',
  'can_view_admin',
];

const OWNER_GRANTS = new Set(EVERY_WORKSPACE_PERMISSION);
const ADMIN_GRANTS = new Set<WorkspacePermission>([
  'can_invite_members',
  'can_manage_members',
  'can_update',
  'can_create_brains',
  'can_manage_company_domains',
  'can_view_admin',
]);
const MEMBER_GRANTS = new Set<WorkspacePermission>(['can_create_brains', 'can_invite_members']);

const TEAM = {
  workspaceKind: 'team',
  workspaceReadOnly: false,
  billingConfigured: true,
  callerEmailDomainApproved: false,
} as const;

const AT_BRAIN_LIMIT = { brainCount: { used: 1, maximum: 1 } } as const;

function applied(granted: ReadonlySet<WorkspacePermission>) {
  return { membership: 'applied' as const, granted };
}

const WORKSPACE_ALL_ON = {
  canInviteMembers: true,
  canCreateBrains: true,
  canManageBilling: true,
  canUpdate: true,
  canDelete: true,
  canManageMembers: true,
  canManageCompanyDomains: true,
  canViewAdmin: true,
};

const WORKSPACE_TRUTH_TABLE: readonly {
  readonly name: string;
  readonly inputs: WorkspaceCapabilityInputs;
  readonly capabilities: Record<WorkspaceCapabilityKey, boolean>;
  readonly capabilityReasons: Partial<Record<WorkspaceCapabilityKey, string[]>>;
}[] = [
  {
    name: 'an owner of a team workspace in good standing',
    inputs: workspaceCapabilityInputs({ ...TEAM, permissions: applied(OWNER_GRANTS) }),
    capabilities: WORKSPACE_ALL_ON,
    capabilityReasons: {},
  },
  {
    name: 'an administrator of a team workspace',
    inputs: workspaceCapabilityInputs({ ...TEAM, permissions: applied(ADMIN_GRANTS) }),
    capabilities: { ...WORKSPACE_ALL_ON, canManageBilling: false, canDelete: false },
    capabilityReasons: { canManageBilling: [WORKSPACE_ROLE], canDelete: [WORKSPACE_ROLE] },
  },
  {
    name: 'a member whose email is at no approved company domain',
    inputs: workspaceCapabilityInputs({ ...TEAM, permissions: applied(MEMBER_GRANTS) }),
    capabilities: {
      canInviteMembers: false,
      canCreateBrains: true,
      canManageBilling: false,
      canUpdate: false,
      canDelete: false,
      canManageMembers: false,
      canManageCompanyDomains: false,
      canViewAdmin: false,
    },
    capabilityReasons: {
      canInviteMembers: [COMPANY_DOMAIN],
      canManageBilling: [WORKSPACE_ROLE],
      canUpdate: [WORKSPACE_ROLE],
      canDelete: [WORKSPACE_ROLE],
      canManageMembers: [WORKSPACE_ROLE],
      canManageCompanyDomains: [WORKSPACE_ROLE],
      canViewAdmin: [WORKSPACE_ROLE],
    },
  },
  {
    name: 'a member whose email is at an approved company domain',
    inputs: workspaceCapabilityInputs({
      ...TEAM,
      callerEmailDomainApproved: true,
      permissions: applied(MEMBER_GRANTS),
    }),
    capabilities: {
      canInviteMembers: true,
      canCreateBrains: true,
      canManageBilling: false,
      canUpdate: false,
      canDelete: false,
      canManageMembers: false,
      canManageCompanyDomains: false,
      canViewAdmin: false,
    },
    capabilityReasons: {
      canManageBilling: [WORKSPACE_ROLE],
      canUpdate: [WORKSPACE_ROLE],
      canDelete: [WORKSPACE_ROLE],
      canManageMembers: [WORKSPACE_ROLE],
      canManageCompanyDomains: [WORKSPACE_ROLE],
      canViewAdmin: [WORKSPACE_ROLE],
    },
  },
  {
    name: 'an owner of a read-only team workspace',
    inputs: workspaceCapabilityInputs({
      ...TEAM,
      workspaceReadOnly: true,
      permissions: applied(OWNER_GRANTS),
    }),
    capabilities: { ...WORKSPACE_ALL_ON, canCreateBrains: false },
    capabilityReasons: { canCreateBrains: [READ_ONLY] },
  },
  {
    name: 'a member of a read-only team workspace',
    inputs: workspaceCapabilityInputs({
      ...TEAM,
      workspaceReadOnly: true,
      permissions: applied(MEMBER_GRANTS),
    }),
    capabilities: {
      canInviteMembers: false,
      canCreateBrains: false,
      canManageBilling: false,
      canUpdate: false,
      canDelete: false,
      canManageMembers: false,
      canManageCompanyDomains: false,
      canViewAdmin: false,
    },
    capabilityReasons: {
      canInviteMembers: [COMPANY_DOMAIN],
      canCreateBrains: [READ_ONLY],
      canManageBilling: [WORKSPACE_ROLE],
      canUpdate: [WORKSPACE_ROLE],
      canDelete: [WORKSPACE_ROLE],
      canManageMembers: [WORKSPACE_ROLE],
      canManageCompanyDomains: [WORKSPACE_ROLE],
      canViewAdmin: [WORKSPACE_ROLE],
    },
  },
  {
    name: 'a caller holding no workspace role in a read-only team workspace',
    inputs: workspaceCapabilityInputs({
      ...TEAM,
      workspaceReadOnly: true,
      permissions: applied(new Set()),
    }),
    capabilities: {
      canInviteMembers: false,
      canCreateBrains: false,
      canManageBilling: false,
      canUpdate: false,
      canDelete: false,
      canManageMembers: false,
      canManageCompanyDomains: false,
      canViewAdmin: false,
    },
    capabilityReasons: {
      canInviteMembers: [COMPANY_DOMAIN],
      canCreateBrains: [WORKSPACE_ROLE, READ_ONLY],
      canManageBilling: [WORKSPACE_ROLE],
      canUpdate: [WORKSPACE_ROLE],
      canDelete: [WORKSPACE_ROLE],
      canManageMembers: [WORKSPACE_ROLE],
      canManageCompanyDomains: [WORKSPACE_ROLE],
      canViewAdmin: [WORKSPACE_ROLE],
    },
  },
  {
    name: "an owner of a team workspace at its plan's brain limit",
    inputs: workspaceCapabilityInputs({
      ...TEAM,
      limits: AT_BRAIN_LIMIT,
      permissions: applied(OWNER_GRANTS),
    }),
    capabilities: { ...WORKSPACE_ALL_ON, canCreateBrains: false },
    capabilityReasons: { canCreateBrains: [PLAN_LIMIT] },
  },
  {
    name: "an owner of a team workspace at its plan's brain limit on a deployment without billing, where the plan's limit still applies",
    inputs: workspaceCapabilityInputs({
      ...TEAM,
      billingConfigured: false,
      limits: AT_BRAIN_LIMIT,
      permissions: applied(OWNER_GRANTS),
    }),
    capabilities: { ...WORKSPACE_ALL_ON, canManageBilling: false, canCreateBrains: false },
    capabilityReasons: { canManageBilling: [NO_BILLING], canCreateBrains: [PLAN_LIMIT] },
  },
  {
    name: "an owner of a personal workspace at its plan's brain limit",
    inputs: workspaceCapabilityInputs({
      ...TEAM,
      workspaceKind: 'personal',
      limits: AT_BRAIN_LIMIT,
      permissions: applied(OWNER_GRANTS),
    }),
    capabilities: {
      ...WORKSPACE_ALL_ON,
      canInviteMembers: false,
      canCreateBrains: false,
      canManageMembers: false,
      canManageCompanyDomains: false,
    },
    capabilityReasons: {
      canInviteMembers: [PERSONAL],
      canCreateBrains: [PLAN_LIMIT],
      canManageMembers: [PERSONAL],
      canManageCompanyDomains: [PERSONAL],
    },
  },
  {
    name: "a caller holding no workspace role in a read-only team workspace at its plan's brain limit",
    inputs: workspaceCapabilityInputs({
      ...TEAM,
      workspaceReadOnly: true,
      limits: AT_BRAIN_LIMIT,
      permissions: applied(new Set()),
    }),
    capabilities: {
      canInviteMembers: false,
      canCreateBrains: false,
      canManageBilling: false,
      canUpdate: false,
      canDelete: false,
      canManageMembers: false,
      canManageCompanyDomains: false,
      canViewAdmin: false,
    },
    capabilityReasons: {
      canInviteMembers: [COMPANY_DOMAIN],
      canCreateBrains: [WORKSPACE_ROLE, READ_ONLY, PLAN_LIMIT],
      canManageBilling: [WORKSPACE_ROLE],
      canUpdate: [WORKSPACE_ROLE],
      canDelete: [WORKSPACE_ROLE],
      canManageMembers: [WORKSPACE_ROLE],
      canManageCompanyDomains: [WORKSPACE_ROLE],
      canViewAdmin: [WORKSPACE_ROLE],
    },
  },
  {
    name: 'the owner of a personal workspace',
    inputs: workspaceCapabilityInputs({
      ...TEAM,
      workspaceKind: 'personal',
      permissions: applied(OWNER_GRANTS),
    }),
    capabilities: {
      ...WORKSPACE_ALL_ON,
      canInviteMembers: false,
      canManageMembers: false,
      canManageCompanyDomains: false,
    },
    capabilityReasons: {
      canInviteMembers: [PERSONAL],
      canManageMembers: [PERSONAL],
      canManageCompanyDomains: [PERSONAL],
    },
  },
  {
    name: 'an owner of a team workspace on a deployment without billing',
    inputs: workspaceCapabilityInputs({
      ...TEAM,
      billingConfigured: false,
      permissions: applied(OWNER_GRANTS),
    }),
    capabilities: { ...WORKSPACE_ALL_ON, canManageBilling: false },
    capabilityReasons: { canManageBilling: [NO_BILLING] },
  },
  {
    name: 'an administrator on a deployment without billing, whose role is not asked about billing',
    inputs: workspaceCapabilityInputs({
      ...TEAM,
      billingConfigured: false,
      permissions: applied(ADMIN_GRANTS),
    }),
    capabilities: { ...WORKSPACE_ALL_ON, canManageBilling: false, canDelete: false },
    capabilityReasons: { canManageBilling: [NO_BILLING], canDelete: [WORKSPACE_ROLE] },
  },
  {
    name: "an owner while another member's change is unsettled, who can still pay and list the brains they cannot open",
    inputs: workspaceCapabilityInputs({
      ...TEAM,
      membershipChangeUnsettled: true,
      permissions: applied(OWNER_GRANTS),
    }),
    capabilities: {
      canInviteMembers: false,
      canCreateBrains: false,
      canManageBilling: true,
      canUpdate: false,
      canDelete: false,
      canManageMembers: false,
      canManageCompanyDomains: false,
      canViewAdmin: true,
    },
    capabilityReasons: {
      canInviteMembers: [PENDING],
      canCreateBrains: [PENDING],
      canUpdate: [PENDING],
      canDelete: [PENDING],
      canManageMembers: [PENDING],
      canManageCompanyDomains: [PENDING],
    },
  },
  {
    name: 'the creator of a team workspace whose ownership is still being applied',
    inputs: workspaceCapabilityInputs({ ...TEAM, permissions: { membership: 'pending' } }),
    capabilities: {
      canInviteMembers: false,
      canCreateBrains: false,
      canManageBilling: false,
      canUpdate: false,
      canDelete: false,
      canManageMembers: false,
      canManageCompanyDomains: false,
      canViewAdmin: false,
    },
    capabilityReasons: {
      canInviteMembers: [PENDING],
      canCreateBrains: [PENDING],
      canManageBilling: [PENDING],
      canUpdate: [PENDING],
      canDelete: [PENDING],
      canManageMembers: [PENDING],
      canManageCompanyDomains: [PENDING],
      canViewAdmin: [PENDING],
    },
  },
  {
    name: 'a member of a read-only team workspace whose own access is still being applied, told it is read-only only for creating brains',
    inputs: workspaceCapabilityInputs({
      ...TEAM,
      workspaceReadOnly: true,
      permissions: { membership: 'pending' },
    }),
    capabilities: {
      canInviteMembers: false,
      canCreateBrains: false,
      canManageBilling: false,
      canUpdate: false,
      canDelete: false,
      canManageMembers: false,
      canManageCompanyDomains: false,
      canViewAdmin: false,
    },
    capabilityReasons: {
      canInviteMembers: [PENDING],
      canCreateBrains: [PENDING, READ_ONLY],
      canManageBilling: [PENDING],
      canUpdate: [PENDING],
      canDelete: [PENDING],
      canManageMembers: [PENDING],
      canManageCompanyDomains: [PENDING],
      canViewAdmin: [PENDING],
    },
  },
  {
    name: "an owner of a read-only team workspace while another member's change is unsettled, told it is read-only when creating brains",
    inputs: workspaceCapabilityInputs({
      ...TEAM,
      workspaceReadOnly: true,
      membershipChangeUnsettled: true,
      limits: AT_BRAIN_LIMIT,
      permissions: applied(OWNER_GRANTS),
    }),
    capabilities: {
      canInviteMembers: false,
      canCreateBrains: false,
      canManageBilling: true,
      canUpdate: false,
      canDelete: false,
      canManageMembers: false,
      canManageCompanyDomains: false,
      canViewAdmin: true,
    },
    capabilityReasons: {
      canInviteMembers: [PENDING],
      canCreateBrains: [PENDING, READ_ONLY],
      canUpdate: [PENDING],
      canDelete: [PENDING],
      canManageMembers: [PENDING],
      canManageCompanyDomains: [PENDING],
    },
  },
  {
    name: 'the creator of a personal workspace whose ownership is still being applied, without billing',
    inputs: workspaceCapabilityInputs({
      ...TEAM,
      workspaceKind: 'personal',
      billingConfigured: false,
      permissions: { membership: 'pending' },
    }),
    capabilities: {
      canInviteMembers: false,
      canCreateBrains: false,
      canManageBilling: false,
      canUpdate: false,
      canDelete: false,
      canManageMembers: false,
      canManageCompanyDomains: false,
      canViewAdmin: false,
    },
    capabilityReasons: {
      canInviteMembers: [PENDING],
      canCreateBrains: [PENDING],
      canManageBilling: [PENDING],
      canUpdate: [PENDING],
      canDelete: [PENDING],
      canManageMembers: [PENDING],
      canManageCompanyDomains: [PENDING],
      canViewAdmin: [PENDING],
    },
  },
];

function subsets<T>(items: readonly T[]): T[][] {
  let sets: T[][] = [[]];
  for (const item of items) sets = sets.concat(sets.map((set) => [...set, item]));
  return sets;
}

const EVERY_WORKSPACE_FACT = (['personal', 'team'] as const).flatMap((workspaceKind) =>
  [false, true].flatMap((workspaceReadOnly) =>
    [false, true].flatMap((billingConfigured) =>
      [false, true].flatMap((callerEmailDomainApproved) =>
        [false, true].map((atBrainLimit) => ({
          workspaceKind,
          workspaceReadOnly,
          billingConfigured,
          callerEmailDomainApproved,
          ...(atBrainLimit ? { limits: AT_BRAIN_LIMIT } : {}),
        })),
      ),
    ),
  ),
);

const EVERY_GRANT = subsets(EVERY_WORKSPACE_PERMISSION).map((granted) => new Set(granted));

const EVERY_WORKSPACE_INPUT: readonly WorkspaceCapabilityInputs[] = EVERY_WORKSPACE_FACT.flatMap(
  (facts) => [
    workspaceCapabilityInputs({ ...facts, permissions: { membership: 'pending' } }),
    ...EVERY_GRANT.map((granted) =>
      workspaceCapabilityInputs({ ...facts, permissions: applied(granted) }),
    ),
  ],
);

const ACTION_OF = {
  canInviteMembers: 'inviteMembers',
  canCreateBrains: 'createBrains',
  canManageBilling: 'manageBilling',
  canUpdate: 'update',
  canDelete: 'delete',
  canManageMembers: 'manageMembers',
  canManageCompanyDomains: 'manageCompanyDomains',
  canViewAdmin: 'viewAdmin',
} as const satisfies Record<WorkspaceCapabilityKey, WorkspaceCapabilityAction>;

function asObject(
  capabilities: Record<WorkspaceCapabilityKey, boolean>,
  capabilityReasons: Partial<Record<WorkspaceCapabilityKey, string[]>>,
) {
  return Object.fromEntries(
    WORKSPACE_CAPABILITY_KEYS.map((key) => [
      ACTION_OF[key],
      {
        allowed: capabilities[key],
        reasons: capabilityReasons[key] ?? [],
      },
    ]),
  );
}

function reasonsOf(inputs: WorkspaceCapabilityInputs, action: WorkspaceCapabilityAction) {
  return whyNot(readWorkspaceCapabilities(workspaceCapabilities(inputs).capabilities), action);
}

describe('what a person can do in a workspace, and why not', () => {
  test.each(WORKSPACE_TRUTH_TABLE)('$name', ({ inputs, capabilities, capabilityReasons }) => {
    expect(workspaceCapabilities(inputs).capabilities).toEqual(
      asObject(capabilities, capabilityReasons),
    );
  });

  test('every action is listed once, refused exactly when it has reasons, for every input', () => {
    for (const inputs of EVERY_WORKSPACE_INPUT) {
      const list = workspaceCapabilities(inputs).capabilities;
      expect(Object.keys(list)).toEqual(WORKSPACE_CAPABILITY_KEYS.map((key) => ACTION_OF[key]));
      for (const entry of Object.values(list))
        expect(entry.allowed).toBe(entry.reasons.length === 0);
    }
  });

  test('a reason no change to your role would clear is given alone, but for a pending change beside read-only brain creation', () => {
    const givenAlone = [PERSONAL, NO_BILLING, PENDING, COMPANY_DOMAIN];
    for (const inputs of EVERY_WORKSPACE_INPUT) {
      for (const [action, { reasons }] of Object.entries(
        workspaceCapabilities(inputs).capabilities,
      )) {
        const [first, ...rest] = reasons;
        if (first === undefined || !givenAlone.includes(first)) continue;
        const keepsReadOnly =
          action === 'createBrains' && first === PENDING && inputs.workspaceReadOnly;
        expect(rest).toEqual(keepsReadOnly ? [READ_ONLY] : []);
      }
    }
  });

  test('a refusal names the limit and its value only when the plan limit is its leading reason', () => {
    const atLimitFacts = {
      ...TEAM,
      limits: { brainCount: { used: 3, maximum: 3 } },
      permissions: applied(OWNER_GRANTS),
    };
    const atLimit = workspaceCapabilityInputs(atLimitFacts);
    expect(workspaceActionDenial(atLimit, 'createBrains')).toEqual({
      reasons: [PLAN_LIMIT],
      limit: { limit: 'brainCount', maximum: 3 },
    });
    expect(workspaceActionDenial({ ...atLimit, workspaceReadOnly: true }, 'createBrains')).toEqual({
      reasons: [READ_ONLY, PLAN_LIMIT],
    });
    expect(
      workspaceActionDenial(
        workspaceCapabilityInputs({ ...atLimitFacts, permissions: applied(new Set()) }),
        'createBrains',
      ),
    ).toEqual({ reasons: ['insufficient_role', PLAN_LIMIT] });
    expect(
      workspaceActionDenial(
        workspaceCapabilityInputs({
          ...atLimitFacts,
          limits: { brainCount: { used: 2, maximum: 3 } },
        }),
        'createBrains',
      ),
    ).toBeUndefined();
  });

  test('a plan limit stops brain creation the same way with or without billing', () => {
    const atLimit = (billingConfigured: boolean) =>
      workspaceCapabilityInputs({
        ...TEAM,
        billingConfigured,
        limits: { brainCount: { used: 0, maximum: 0 } },
        permissions: applied(OWNER_GRANTS),
      });
    expect(workspaceActionDenial(atLimit(true), 'createBrains')).toBeDefined();
    expect(workspaceActionDenial(atLimit(false), 'createBrains')).toEqual(
      workspaceActionDenial(atLimit(true), 'createBrains'),
    );
  });

  test('the answer reads only the permissions the workspace facts say to check', () => {
    for (const facts of EVERY_WORKSPACE_FACT) {
      const checked = new Set(workspaceCapabilityChecks(facts));
      for (const granted of EVERY_GRANT) {
        const onlyChecked = new Set([...granted].filter((permission) => checked.has(permission)));
        expect(
          workspaceCapabilities(
            workspaceCapabilityInputs({ ...facts, permissions: applied(granted) }),
          ).capabilities,
        ).toEqual(
          workspaceCapabilities(
            workspaceCapabilityInputs({ ...facts, permissions: applied(onlyChecked) }),
          ).capabilities,
        );
      }
    }
  });

  test('every permission the workspace facts say to check can change the answer', () => {
    for (const facts of EVERY_WORKSPACE_FACT) {
      for (const permission of workspaceCapabilityChecks(facts)) {
        const matters = EVERY_GRANT.some((granted) => {
          const without = new Set([...granted].filter((held) => held !== permission));
          const withIt = new Set([...without, permission]);
          return (
            JSON.stringify(
              workspaceCapabilities(
                workspaceCapabilityInputs({ ...facts, permissions: applied(without) }),
              ).capabilities,
            ) !==
            JSON.stringify(
              workspaceCapabilities(
                workspaceCapabilityInputs({ ...facts, permissions: applied(withIt) }),
              ).capabilities,
            )
          );
        });
        expect(matters, `${permission} for ${JSON.stringify(facts)}`).toBe(true);
      }
    }
  });

  test('a member who leaves the company domain loses inviting, and learns it is the domain, not a lapse in permission', () => {
    const atDomain = workspaceCapabilityInputs({
      ...TEAM,
      callerEmailDomainApproved: true,
      permissions: applied(MEMBER_GRANTS),
    });
    expect(reasonsOf(atDomain, 'inviteMembers')).toEqual([]);
    expect(reasonsOf({ ...atDomain, callerEmailDomainApproved: false }, 'inviteMembers')).toEqual([
      COMPANY_DOMAIN,
    ]);
  });

  test('every reported action is a can_ permission of the workspace in the OpenFGA model', () => {
    for (const action of WORKSPACE_ACTIONS)
      expect(Object.keys(AUTHZ_PERMISSIONS.workspace)).toContain(action);
  });
});

describe('the published workspace capability shape', () => {
  test('it describes every answer exactly', () => {
    for (const inputs of EVERY_WORKSPACE_INPUT) {
      const list = workspaceCapabilities(inputs).capabilities;
      expect(
        WorkspaceCapabilitiesSchema.parse({
          ...list,
          leave: { allowed: true, reasons: [] },
        }),
      ).toEqual({ ...list, leave: { allowed: true, reasons: [] } });
    }
  });

  test.each([
    { allowed: true, reasons: [ROLE] },
    { allowed: false, reasons: [] },
  ])('an entry allowed with reasons, or refused without any, is not a capability: %j', (update) => {
    const { capabilities } = workspaceCapabilities(
      workspaceCapabilityInputs({ ...TEAM, permissions: applied(OWNER_GRANTS) }),
    );
    expect(
      WorkspaceCapabilitiesSchema.safeParse({
        ...capabilities,
        leave: { allowed: true, reasons: [] },
        update,
      }).success,
    ).toBe(false);
  });

  test('actions and reasons are advertised as open strings', () => {
    const json = JSON.stringify(
      z.toJSONSchema(WorkspaceCapabilitiesSchema, { io: 'output', metadata: z.registry() }),
    );
    expect(json).not.toContain('"enum"');
  });

  test('every reason the answer can give is published as a known value', () => {
    const json = JSON.stringify(z.toJSONSchema(WorkspaceCapabilitiesSchema, { io: 'output' }));
    const given = new Set(
      EVERY_WORKSPACE_INPUT.flatMap((inputs) =>
        Object.values(workspaceCapabilities(inputs).capabilities).flatMap(({ reasons }) => reasons),
      ),
    );
    expect([...given].sort()).toEqual(
      [ROLE, COMPANY_DOMAIN, PERSONAL, NO_BILLING, READ_ONLY, PENDING, PLAN_LIMIT].sort(),
    );
    for (const reason of given) expect(json).toContain(`\`${reason}\`:`);
  });
});

describe('reading capabilities from a reply', () => {
  const ownerAtLimit = workspaceCapabilities(
    workspaceCapabilityInputs({
      ...TEAM,
      limits: AT_BRAIN_LIMIT,
      permissions: applied(OWNER_GRANTS),
    }),
  ).capabilities;

  test('a client reads each action it knows and ignores one it does not', () => {
    const read = readWorkspaceCapabilities({
      ...ownerAtLimit,
      archive: { allowed: false, reasons: ['a_reason_added_later'] },
    });
    expect(can(read, 'update')).toBe(true);
    expect(can(read, 'createBrains')).toBe(false);
    expect(whyNot(read, 'createBrains')).toEqual([PLAN_LIMIT]);
    expect(Object.keys(read)).not.toContain('archive');
  });

  test('a capability cannot be allowed with reasons', () => {
    expect(() =>
      readCapabilities(['update'], { update: { allowed: true, reasons: [ROLE] } }),
    ).toThrow(MalformedCapabilitiesError);
  });
});

describe('whether one reason alone blocks a workspace capability', () => {
  test("the plan's brain limit alone blocks creating brains", () => {
    const read = readWorkspaceCapabilities(
      workspaceCapabilities(
        workspaceCapabilityInputs({
          ...TEAM,
          limits: AT_BRAIN_LIMIT,
          permissions: applied(OWNER_GRANTS),
        }),
      ).capabilities,
    );
    expect(blockedOnlyBy(whyNot(read, 'createBrains'), PLAN_LIMIT)).toBe(true);
  });

  test('the brain limit beside another reason is not the only obstacle', () => {
    const read = readWorkspaceCapabilities(
      workspaceCapabilities(
        workspaceCapabilityInputs({
          ...TEAM,
          workspaceReadOnly: true,
          limits: AT_BRAIN_LIMIT,
          permissions: applied(OWNER_GRANTS),
        }),
      ).capabilities,
    );
    expect(whyNot(read, 'createBrains')).toEqual([READ_ONLY, PLAN_LIMIT]);
    expect(blockedOnlyBy(whyNot(read, 'createBrains'), PLAN_LIMIT)).toBe(false);
  });

  test('another single reason, or no reasons at all, is not the brain limit', () => {
    const readOnly = readWorkspaceCapabilities(
      workspaceCapabilities(
        workspaceCapabilityInputs({
          ...TEAM,
          workspaceReadOnly: true,
          permissions: applied(OWNER_GRANTS),
        }),
      ).capabilities,
    );
    expect(blockedOnlyBy(whyNot(readOnly, 'createBrains'), PLAN_LIMIT)).toBe(false);
    const open = readWorkspaceCapabilities(
      workspaceCapabilities(
        workspaceCapabilityInputs({ ...TEAM, permissions: applied(OWNER_GRANTS) }),
      ).capabilities,
    );
    expect(blockedOnlyBy(whyNot(open, 'createBrains'), PLAN_LIMIT)).toBe(false);
  });
});
