import { describe, expect, test } from 'vitest';
import * as z from 'zod';
import { BrainRoleSchema } from './brain-permissions.ts';
import {
  AccountSettingCapabilitiesSchema,
  BRAIN_ACTIONS,
  BrainCapabilitiesSchema,
  type BrainCapabilityAction,
  type BrainCapabilityInputs,
  BrainMemberCapabilitiesSchema,
  BrainRefusalReasonsSchema,
  BrainSettingCapabilitiesSchema,
  blockedOnlyBy,
  brainActionLimitReached,
  brainActionReasons,
  brainCapabilities,
  brainPermissionReasons,
  brainSettingCapabilities,
  DOCUMENT_ACTIONS,
  DocumentCapabilitiesSchema,
  type DocumentCapabilityInputs,
  documentActionReasons,
  documentCapabilities,
  documentPermissionReasons,
  readBrainCapabilities,
  readDocumentCapabilities,
  refusalBlockedOnlyBy,
  WorkspaceMemberCapabilitiesSchema,
} from './capabilities.ts';
import { can, whyNot } from './capability-list.ts';
import { brainRoleCapabilities, effectiveBrainAccess } from './effective-brain-access.ts';
import { WorkspaceCapabilitiesSchema } from './workspace-capabilities.ts';
import { capabilitiesUnderWorkspaceAccess } from './workspace-entitlement-state.ts';

const ROLE = 'insufficient_role';
const READ_ONLY = 'workspace_read_only';
const SETTING_UP = 'brain_setting_up';
const REOPENING = 'brain_reopening';
const STORAGE_LIMIT = 'storage_limit_reached';

const LIMITED_ACTIONS = ['createDocuments', 'upload'] as const;

const CAPABILITY_KEYS = [
  'canEdit',
  'canComment',
  'canShare',
  'canManageOwners',
  'canDelete',
  'canRename',
] as const;

type CapabilityKey = (typeof CAPABILITY_KEYS)[number];

const ACTION_OF = {
  canEdit: 'edit',
  canComment: 'comment',
  canShare: 'share',
  canManageOwners: 'manageOwners',
  canDelete: 'delete',
  canRename: 'rename',
} as const satisfies Record<CapabilityKey, BrainCapabilityAction>;

function asObject<Key extends CapabilityKey>(
  keys: readonly Key[],
  capabilities: Record<Key, boolean>,
  capabilityReasons: Partial<Record<Key, string[]>>,
) {
  return Object.fromEntries(
    keys.map((key) => [
      ACTION_OF[key],
      {
        allowed: capabilities[key],
        reasons: capabilityReasons[key] ?? [],
      },
    ]),
  );
}

const ALL_ON = {
  canEdit: true,
  canComment: true,
  canShare: true,
  canManageOwners: true,
  canDelete: true,
  canRename: true,
};
const ALL_OFF = {
  canEdit: false,
  canComment: false,
  canShare: false,
  canManageOwners: false,
  canDelete: false,
  canRename: false,
};

function everyCapability(reasons: readonly string[]) {
  return {
    canEdit: [...reasons],
    canComment: [...reasons],
    canShare: [...reasons],
    canManageOwners: [...reasons],
    canDelete: [...reasons],
    canRename: [...reasons],
  };
}

const TRUTH_TABLE: readonly {
  readonly name: string;
  readonly inputs: BrainCapabilityInputs;
  readonly capabilities: Record<(typeof CAPABILITY_KEYS)[number], boolean>;
  readonly capabilityReasons: Partial<Record<(typeof CAPABILITY_KEYS)[number], string[]>>;
}[] = [
  {
    name: 'an owner in a writable workspace',
    inputs: { kind: 'role', role: 'owner', workspaceReadOnly: false },
    capabilities: ALL_ON,
    capabilityReasons: {},
  },
  {
    name: 'an editor in a writable workspace',
    inputs: { kind: 'role', role: 'editor', workspaceReadOnly: false },
    capabilities: { ...ALL_ON, canManageOwners: false, canDelete: false },
    capabilityReasons: { canManageOwners: [ROLE], canDelete: [ROLE] },
  },
  {
    name: 'a viewer in a writable workspace',
    inputs: { kind: 'role', role: 'viewer', workspaceReadOnly: false },
    capabilities: ALL_OFF,
    capabilityReasons: everyCapability([ROLE]),
  },
  {
    name: 'an owner in a read-only workspace',
    inputs: { kind: 'role', role: 'owner', workspaceReadOnly: true },
    capabilities: { ...ALL_OFF, canManageOwners: true, canDelete: true, canRename: true },
    capabilityReasons: { canEdit: [READ_ONLY], canComment: [READ_ONLY], canShare: [READ_ONLY] },
  },
  {
    name: 'an editor in a read-only workspace',
    inputs: { kind: 'role', role: 'editor', workspaceReadOnly: true },
    capabilities: { ...ALL_OFF, canRename: true },
    capabilityReasons: {
      canEdit: [READ_ONLY],
      canComment: [READ_ONLY],
      canShare: [READ_ONLY],
      canManageOwners: [ROLE],
      canDelete: [ROLE],
    },
  },
  {
    name: 'a viewer in a read-only workspace',
    inputs: { kind: 'role', role: 'viewer', workspaceReadOnly: true },
    capabilities: ALL_OFF,
    capabilityReasons: {
      canEdit: [ROLE, READ_ONLY],
      canComment: [ROLE, READ_ONLY],
      canShare: [ROLE, READ_ONLY],
      canManageOwners: [ROLE],
      canDelete: [ROLE],
      canRename: [ROLE],
    },
  },
  {
    name: 'the creator of a brain still being set up',
    inputs: { kind: 'setting_up' },
    capabilities: ALL_OFF,
    capabilityReasons: everyCapability([SETTING_UP]),
  },
  {
    name: 'the account of a brain still reopening after it came back',
    inputs: { kind: 'reopening' },
    capabilities: ALL_OFF,
    capabilityReasons: everyCapability([REOPENING]),
  },
];

const EVERY_INPUT: readonly { readonly name: string; readonly inputs: BrainCapabilityInputs }[] = [
  { name: 'brain still being set up', inputs: { kind: 'setting_up' } },
  { name: 'brain still reopening', inputs: { kind: 'reopening' } },
  ...BrainRoleSchema.options.flatMap((role) =>
    [false, true].map((workspaceReadOnly) => ({
      name: `${role} in a ${workspaceReadOnly ? 'read-only' : 'writable'} workspace`,
      inputs: { kind: 'role' as const, role, workspaceReadOnly },
    })),
  ),
];

describe('what a person can do on a brain, and why not', () => {
  test.each(TRUTH_TABLE)('$name', ({ inputs, capabilities, capabilityReasons }) => {
    expect(brainCapabilities(inputs)).toEqual({
      capabilities: {
        ...asObject(CAPABILITY_KEYS, capabilities, capabilityReasons),
        ...Object.fromEntries(
          LIMITED_ACTIONS.map((action) => [
            action,
            {
              allowed: capabilities.canEdit,
              reasons: capabilityReasons.canEdit ?? [],
            },
          ]),
        ),
      },
    });
  });

  test('the table covers every input a brain reply can be built from', () => {
    expect(TRUTH_TABLE.map(({ inputs }) => inputs)).toEqual(
      expect.arrayContaining(EVERY_INPUT.map(({ inputs }) => inputs)),
    );
    expect(TRUTH_TABLE).toHaveLength(EVERY_INPUT.length);
  });

  test.each(EVERY_INPUT)(
    'every action is listed once, refused exactly when it has reasons: $name',
    ({ inputs }) => {
      const { capabilities } = brainCapabilities(inputs);
      expect(Object.keys(capabilities)).toEqual([
        ...CAPABILITY_KEYS.map((key) => ACTION_OF[key]),
        ...LIMITED_ACTIONS,
      ]);
      expect(Object.keys(capabilities)).toEqual(BRAIN_ACTIONS);
      for (const entry of Object.values(capabilities))
        expect(entry.allowed).toBe(entry.reasons.length === 0);
    },
  );

  test('a viewer in a read-only workspace learns that subscribing alone would not let them edit', () => {
    const read = readBrainCapabilities(
      brainCapabilities({ kind: 'role', role: 'viewer', workspaceReadOnly: true }).capabilities,
    );
    expect(can(read, 'edit')).toBe(false);
    expect(whyNot(read, 'edit')).toEqual([ROLE, READ_ONLY]);
  });

  test('an editor in a read-only workspace learns that subscribing alone would not let them delete the brain', () => {
    const read = readBrainCapabilities(
      brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: true }).capabilities,
    );
    expect(whyNot(read, 'delete')).toEqual([ROLE]);
    expect(whyNot(read, 'manageOwners')).toEqual([ROLE]);
  });

  test.each(
    BrainRoleSchema.options.flatMap((role) =>
      [false, true].map((workspaceReadOnly) => ({
        role,
        workspaceReadOnly,
        workspace: workspaceReadOnly ? 'read-only' : 'writable',
      })),
    ),
  )(
    'the reply offers the $role role in a $workspace workspace what the enforced read-only keep list allows, with renaming on the role alone',
    ({ role, workspaceReadOnly }) => {
      const enforced = effectiveBrainAccess({
        named: role,
        audience: 'restricted',
        fullMember: true,
        workspaceReadOnly,
      });
      if (enforced.kind !== 'role') throw new Error('A named role always grants brain access');
      const roleGrants = brainRoleCapabilities(role);
      const combined = capabilitiesUnderWorkspaceAccess(
        roleGrants,
        workspaceReadOnly ? { state: 'read_only' } : null,
      );
      expect(combined).toEqual(enforced.capabilities);
      const { canEdit, canComment, canShare, canManageOwners, canDelete } = enforced.capabilities;
      const read = readBrainCapabilities(
        brainCapabilities({ kind: 'role', role, workspaceReadOnly }).capabilities,
      );
      expect(
        Object.fromEntries(BRAIN_ACTIONS.map((action) => [action, can(read, action)])),
      ).toEqual({
        edit: canEdit,
        comment: canComment,
        share: canShare,
        manageOwners: canManageOwners,
        delete: canDelete,
        rename: roleGrants.canShare,
        createDocuments: canEdit,
        upload: canEdit,
      });
    },
  );
});

describe('what a workspace over a storage limit stops on a brain', () => {
  const within = { documentStorage: 'within', assetStorage: 'within' } as const;
  const limited = (inputs: BrainCapabilityInputs) => {
    const read = readBrainCapabilities(brainCapabilities(inputs).capabilities);
    return Object.fromEntries(
      (['edit', ...LIMITED_ACTIONS] as const).map((action) => [action, whyNot(read, action)]),
    );
  };

  test.each([
    {
      name: 'an editor while pages are over the limit cannot create a page, and can still edit and upload',
      inputs: {
        role: 'editor',
        workspaceReadOnly: false,
        limits: { ...within, documentStorage: 'over' },
      },
      refused: { edit: [], createDocuments: [STORAGE_LIMIT], upload: [] },
    },
    {
      name: 'an editor while assets are over the limit cannot upload, and can still edit and create a page',
      inputs: {
        role: 'editor',
        workspaceReadOnly: false,
        limits: { ...within, assetStorage: 'over' },
      },
      refused: { edit: [], createDocuments: [], upload: [STORAGE_LIMIT] },
    },
    {
      name: 'an owner within both limits can do all three',
      inputs: { role: 'owner', workspaceReadOnly: false, limits: within },
      refused: { edit: [], createDocuments: [], upload: [] },
    },
    {
      name: 'a viewer over both limits is told about the role first',
      inputs: {
        role: 'viewer',
        workspaceReadOnly: false,
        limits: { documentStorage: 'over', assetStorage: 'over' },
      },
      refused: {
        edit: [ROLE],
        createDocuments: [ROLE, STORAGE_LIMIT],
        upload: [ROLE, STORAGE_LIMIT],
      },
    },
    {
      name: 'an owner in a read-only workspace over both limits is told about read-only first',
      inputs: {
        role: 'owner',
        workspaceReadOnly: true,
        limits: { documentStorage: 'over', assetStorage: 'over' },
      },
      refused: {
        edit: [READ_ONLY],
        createDocuments: [READ_ONLY, STORAGE_LIMIT],
        upload: [READ_ONLY, STORAGE_LIMIT],
      },
    },
  ] as const)('$name', ({ inputs, refused }) => {
    expect(limited({ kind: 'role', ...inputs })).toEqual(refused);
  });

  test('a host with no workspace limits reports creating and uploading by the role alone', () => {
    expect(limited({ kind: 'role', role: 'editor', workspaceReadOnly: false })).toEqual({
      edit: [],
      createDocuments: [],
      upload: [],
    });
  });

  test('the guard names the limit that stops each limited action, and none within the limits', () => {
    const over = { documentStorage: 'over', assetStorage: 'over' } as const;
    expect(brainActionLimitReached(over, 'createDocuments')).toBe('documentStorage');
    expect(brainActionLimitReached(over, 'import')).toBe('documentStorage');
    expect(brainActionLimitReached(over, 'upload')).toBe('assetStorage');
    expect(
      brainActionLimitReached({ ...within, assetStorage: 'over' }, 'createDocuments'),
    ).toBeUndefined();
    expect(
      brainActionLimitReached({ ...within, documentStorage: 'over' }, 'upload'),
    ).toBeUndefined();
    for (const action of ['createDocuments', 'upload', 'import'] as const)
      expect(brainActionLimitReached(within, action)).toBeUndefined();
  });

  test('the guard and the reply read one rule: an action is refused for the limit exactly when the guard names one', () => {
    for (const documentStorage of ['within', 'over'] as const)
      for (const assetStorage of ['within', 'over'] as const) {
        const limits = { documentStorage, assetStorage };
        const refused = limited({ kind: 'role', role: 'owner', workspaceReadOnly: false, limits });
        for (const action of LIMITED_ACTIONS)
          expect(
            refused[action],
            `${action} with documents ${documentStorage}, assets ${assetStorage}`,
          ).toEqual(brainActionLimitReached(limits, action) === undefined ? [] : [STORAGE_LIMIT]);
      }
  });

  test('a permission refusal does not name a storage limit', () => {
    expect(
      brainPermissionReasons(
        {
          kind: 'role',
          role: 'viewer',
          workspaceReadOnly: false,
          limits: { documentStorage: 'over', assetStorage: 'over' },
        },
        'can_edit',
      ),
    ).toEqual([ROLE]);
  });
});

describe('the published capability shape', () => {
  test.each(EVERY_INPUT)('it describes every answer exactly: $name', ({ inputs }) => {
    const { capabilities } = brainCapabilities(inputs);
    expect(BrainCapabilitiesSchema.parse(capabilities)).toEqual(capabilities);
  });

  test.each([
    { allowed: true, reasons: [ROLE] },
    { allowed: false, reasons: [] },
  ])('an entry allowed with reasons, or refused without any, is not a capability: %j', (edit) => {
    const { capabilities } = brainCapabilities({
      kind: 'role',
      role: 'owner',
      workspaceReadOnly: false,
    });
    expect(BrainCapabilitiesSchema.safeParse({ ...capabilities, edit }).success).toBe(false);
  });

  test('a brain still being set up gives that reason alone', () => {
    for (const { inputs } of EVERY_INPUT)
      for (const { reasons } of Object.values(brainCapabilities(inputs).capabilities))
        if (reasons.includes(SETTING_UP)) expect(reasons).toEqual([SETTING_UP]);
  });

  test('actions and reasons are advertised as open strings', () => {
    const json = JSON.stringify(
      z.toJSONSchema(BrainCapabilitiesSchema, { io: 'output', metadata: z.registry() }),
    );
    expect(json).not.toContain('"enum"');
  });

  test('every reason the answer can give is published as a known value', () => {
    const json = JSON.stringify(z.toJSONSchema(BrainCapabilitiesSchema, { io: 'output' }));
    const given = new Set(
      EVERY_INPUT.flatMap(({ inputs }) =>
        Object.values(brainCapabilities(inputs).capabilities).flatMap(({ reasons }) => reasons),
      ),
    );
    expect([...given].sort()).toEqual([ROLE, READ_ONLY, SETTING_UP, REOPENING].sort());
    for (const reason of given) expect(json).toContain(`\`${reason}\`:`);
  });

  test('a client accepts a reason and an action it does not know yet, and reads only the actions it knows', () => {
    const owner = brainCapabilities({
      kind: 'role',
      role: 'owner',
      workspaceReadOnly: false,
    }).capabilities;
    const reply = {
      ...owner,
      edit: { allowed: false, reasons: ['a_reason_added_later'] },
      archive: { allowed: false, reasons: [ROLE] },
    };
    const parsed = BrainCapabilitiesSchema.parse(reply);
    expect(parsed).toEqual(reply);
    const read = readBrainCapabilities(parsed);
    expect(whyNot(read, 'edit')).toEqual(['a_reason_added_later']);
    expect(can(read, 'comment')).toBe(true);
    expect(Object.keys(read)).not.toContain('archive');
  });

  test('the schema requires every known action and permits unknown actions', () => {
    const owner = brainCapabilities({
      kind: 'role',
      role: 'owner',
      workspaceReadOnly: false,
    }).capabilities;
    const { edit, ...missing } = owner;
    expect(BrainCapabilitiesSchema.safeParse(missing).success).toBe(false);
    expect(BrainCapabilitiesSchema.parse({ ...owner, archive: edit })).toEqual({
      ...owner,
      archive: edit,
    });
  });
});

function editBlockedBy(
  capabilities: Parameters<typeof readBrainCapabilities>[0],
  reason: string,
): boolean {
  return whyNot(readBrainCapabilities(capabilities), 'edit').includes(reason);
}

function brainReply(reasons: Partial<Record<BrainCapabilityAction, string[]>>) {
  return Object.fromEntries(
    BRAIN_ACTIONS.map((action) => [
      action,
      { allowed: (reasons[action] ?? []).length === 0, reasons: reasons[action] ?? [] },
    ]),
  );
}

describe('whether a reason blocks a brain capability', () => {
  test.each(['owner', 'editor', 'viewer'] as const)(
    'a read-only workspace blocks editing a brain with the %s role',
    (role) => {
      const { capabilities } = brainCapabilities({ kind: 'role', role, workspaceReadOnly: true });
      expect(editBlockedBy(capabilities, READ_ONLY)).toBe(true);
    },
  );

  test('a brain viewer in a workspace in good standing is blocked by role, not by the workspace', () => {
    const { capabilities } = brainCapabilities({
      kind: 'role',
      role: 'viewer',
      workspaceReadOnly: false,
    });
    expect(editBlockedBy(capabilities, ROLE)).toBe(true);
    expect(editBlockedBy(capabilities, READ_ONLY)).toBe(false);
  });

  test('an allowed brain capability is blocked by nothing', () => {
    const { capabilities } = brainCapabilities({
      kind: 'role',
      role: 'owner',
      workspaceReadOnly: false,
    });
    expect(editBlockedBy(capabilities, ROLE)).toBe(false);
  });

  test('a reason given for another capability does not block this one', () => {
    expect(editBlockedBy(brainReply({ delete: [READ_ONLY] }), READ_ONLY)).toBe(false);
  });

  test('a reason this client does not know is no specific cause', () => {
    expect(editBlockedBy(brainReply({ edit: ['plan_paused'] }), READ_ONLY)).toBe(false);
  });
});

describe('why a refused brain action was refused', () => {
  test.each(
    TRUTH_TABLE.flatMap(({ name, inputs, capabilityReasons }) =>
      CAPABILITY_KEYS.map((capability) => ({
        name,
        inputs,
        capability,
        expected: capabilityReasons[capability] ?? [],
      })),
    ),
  )(
    'an action that needs $capability lists what the reply lists for it: $name',
    ({ inputs, capability, expected }) => {
      expect(brainActionReasons(inputs, [ACTION_OF[capability]])).toEqual(expected);
    },
  );

  test.each([
    { role: 'viewer', workspaceReadOnly: true, reasons: [ROLE, READ_ONLY] },
    { role: 'editor', workspaceReadOnly: true, reasons: [ROLE, READ_ONLY] },
    { role: 'owner', workspaceReadOnly: true, reasons: [READ_ONLY] },
    { role: 'editor', workspaceReadOnly: false, reasons: [ROLE] },
    { role: 'owner', workspaceReadOnly: false, reasons: [] },
  ] as const)(
    'an action that needs two capabilities lists every reason either names once, the role first: $role, read-only $workspaceReadOnly',
    ({ role, workspaceReadOnly, reasons }) => {
      expect(
        brainActionReasons({ kind: 'role', role, workspaceReadOnly }, ['manageOwners', 'share']),
      ).toEqual(reasons);
    },
  );

  test.each([
    { role: 'viewer', workspaceReadOnly: false, reasons: [ROLE] },
    { role: 'viewer', workspaceReadOnly: true, reasons: [ROLE] },
    { role: 'editor', workspaceReadOnly: true, reasons: [] },
    { role: 'owner', workspaceReadOnly: true, reasons: [] },
  ] as const)(
    'changing or removing a member, or listing file invitations, follows the role alone: $role, read-only $workspaceReadOnly',
    ({ role, workspaceReadOnly, reasons }) => {
      expect(
        brainActionReasons({ kind: 'role', role, workspaceReadOnly }, ['manageExistingAccess']),
      ).toEqual(reasons);
    },
  );

  test('a refusal made before the role is checked names only the workspace', () => {
    expect(brainActionReasons({ kind: 'state_only', workspaceReadOnly: true }, ['share'])).toEqual([
      READ_ONLY,
    ]);
    expect(
      brainActionReasons({ kind: 'state_only', workspaceReadOnly: true }, ['manageOwners']),
    ).toEqual([]);
  });

  test.each([
    { permission: 'can_edit', role: 'viewer', workspaceReadOnly: true, reasons: [ROLE, READ_ONLY] },
    { permission: 'can_edit', role: 'editor', workspaceReadOnly: true, reasons: [READ_ONLY] },
    { permission: 'can_comment', role: 'viewer', workspaceReadOnly: false, reasons: [ROLE] },
    { permission: 'can_share', role: 'owner', workspaceReadOnly: true, reasons: [READ_ONLY] },
    { permission: 'can_delete', role: 'editor', workspaceReadOnly: true, reasons: [ROLE] },
    { permission: 'can_manage_owners', role: 'owner', workspaceReadOnly: true, reasons: [] },
    { permission: 'can_view', role: 'viewer', workspaceReadOnly: true, reasons: [] },
  ] as const)(
    'a brain permission names the reasons of the capability it gates: $permission for a $role, read-only $workspaceReadOnly',
    ({ permission, role, workspaceReadOnly, reasons }) => {
      expect(brainPermissionReasons({ kind: 'role', role, workspaceReadOnly }, permission)).toEqual(
        reasons,
      );
    },
  );

  test('the published refusal reasons are an open list that needs at least one entry', () => {
    expect(BrainRefusalReasonsSchema.parse([ROLE, 'a_reason_added_later'])).toEqual([
      ROLE,
      'a_reason_added_later',
    ]);
    expect(BrainRefusalReasonsSchema.safeParse([]).success).toBe(false);
    const { description } = z.toJSONSchema(BrainRefusalReasonsSchema);
    expect(description).toContain('`BrainCapabilities` and `DocumentCapabilities` explain');
    const explained = [BrainCapabilitiesSchema, DocumentCapabilitiesSchema]
      .map((schema) => schema.meta()?.description ?? '')
      .join(' ');
    for (const reason of [ROLE, READ_ONLY, SETTING_UP, 'document_share_only'])
      expect(explained).toContain(`\`${reason}\`:`);
  });
});

describe('whether a reason alone blocks a refused action', () => {
  test('a refusal that lists only the reason is blocked by it alone', () => {
    expect(
      refusalBlockedOnlyBy(
        { reason: 'permission', retryable: false, reasons: [READ_ONLY] },
        READ_ONLY,
      ),
    ).toBe(true);
    expect(blockedOnlyBy([READ_ONLY], READ_ONLY)).toBe(true);
  });

  test('a refusal the role also blocks is not blocked by read-only alone, so its wording asks for the role', () => {
    expect(
      refusalBlockedOnlyBy(
        { reason: 'permission', retryable: false, reasons: [ROLE, READ_ONLY] },
        READ_ONLY,
      ),
    ).toBe(false);
    expect(blockedOnlyBy([ROLE, READ_ONLY], READ_ONLY)).toBe(false);
  });

  test('a refusal that lists other reasons, none, or something unreadable is not', () => {
    expect(refusalBlockedOnlyBy({ reason: 'permission', reasons: [ROLE] }, READ_ONLY)).toBe(false);
    expect(refusalBlockedOnlyBy({ reason: 'permission', retryable: false }, READ_ONLY)).toBe(false);
    expect(refusalBlockedOnlyBy({ reasons: 'workspace_read_only' }, READ_ONLY)).toBe(false);
    expect(refusalBlockedOnlyBy(undefined, READ_ONLY)).toBe(false);
    expect(blockedOnlyBy(undefined, READ_ONLY)).toBe(false);
  });
});

const FILE_SHARE = 'document_share_only';
const DOCUMENT_KEYS = [
  'canEdit',
  'canComment',
  'canShare',
] as const satisfies readonly CapabilityKey[];
const DOCUMENT_ALL_ON = { canEdit: true, canComment: true, canShare: true };
const DOCUMENT_ALL_OFF = { canEdit: false, canComment: false, canShare: false };

function everyDocumentCapability(reasons: readonly string[]) {
  return { canEdit: [...reasons], canComment: [...reasons], canShare: [...reasons] };
}

const DOCUMENT_TRUTH_TABLE: readonly {
  readonly name: string;
  readonly inputs: DocumentCapabilityInputs;
  readonly role: string;
  readonly capabilities: Record<(typeof DOCUMENT_KEYS)[number], boolean>;
  readonly capabilityReasons: Partial<Record<(typeof DOCUMENT_KEYS)[number], string[]>>;
}[] = [
  {
    name: 'a brain owner in a writable workspace',
    inputs: { kind: 'brain_role', role: 'owner', workspaceReadOnly: false },
    role: 'owner',
    capabilities: DOCUMENT_ALL_ON,
    capabilityReasons: {},
  },
  {
    name: 'a brain editor in a writable workspace',
    inputs: { kind: 'brain_role', role: 'editor', workspaceReadOnly: false },
    role: 'editor',
    capabilities: DOCUMENT_ALL_ON,
    capabilityReasons: {},
  },
  {
    name: 'a brain viewer in a writable workspace',
    inputs: { kind: 'brain_role', role: 'viewer', workspaceReadOnly: false },
    role: 'viewer',
    capabilities: DOCUMENT_ALL_OFF,
    capabilityReasons: everyDocumentCapability([ROLE]),
  },
  {
    name: 'someone the file was shared with, in a writable workspace',
    inputs: { kind: 'file_share', workspaceReadOnly: false },
    role: 'viewer',
    capabilities: DOCUMENT_ALL_OFF,
    capabilityReasons: everyDocumentCapability([FILE_SHARE]),
  },
  {
    name: 'a brain owner in a read-only workspace',
    inputs: { kind: 'brain_role', role: 'owner', workspaceReadOnly: true },
    role: 'owner',
    capabilities: DOCUMENT_ALL_OFF,
    capabilityReasons: everyDocumentCapability([READ_ONLY]),
  },
  {
    name: 'a brain editor in a read-only workspace',
    inputs: { kind: 'brain_role', role: 'editor', workspaceReadOnly: true },
    role: 'editor',
    capabilities: DOCUMENT_ALL_OFF,
    capabilityReasons: everyDocumentCapability([READ_ONLY]),
  },
  {
    name: 'a brain viewer in a read-only workspace',
    inputs: { kind: 'brain_role', role: 'viewer', workspaceReadOnly: true },
    role: 'viewer',
    capabilities: DOCUMENT_ALL_OFF,
    capabilityReasons: everyDocumentCapability([ROLE, READ_ONLY]),
  },
  {
    name: 'someone the file was shared with, in a read-only workspace',
    inputs: { kind: 'file_share', workspaceReadOnly: true },
    role: 'viewer',
    capabilities: DOCUMENT_ALL_OFF,
    capabilityReasons: everyDocumentCapability([FILE_SHARE, READ_ONLY]),
  },
];

describe('what a person can do with one file, and why not', () => {
  test.each(DOCUMENT_TRUTH_TABLE)('$name', ({ inputs, role, capabilities, capabilityReasons }) => {
    expect(documentCapabilities(inputs)).toEqual({
      role,
      capabilities: asObject(DOCUMENT_KEYS, capabilities, capabilityReasons),
    });
  });

  test('the table covers every way a file reply can be built', () => {
    const every = [
      ...BrainRoleSchema.options.map((role) => ({ kind: 'brain_role' as const, role })),
      { kind: 'file_share' as const },
    ].flatMap((access) =>
      [false, true].map((workspaceReadOnly) => ({ ...access, workspaceReadOnly })),
    );
    expect(DOCUMENT_TRUTH_TABLE.map(({ inputs }) => inputs)).toEqual(expect.arrayContaining(every));
    expect(DOCUMENT_TRUTH_TABLE).toHaveLength(every.length);
  });

  test.each(
    BrainRoleSchema.options.flatMap((role) =>
      [false, true].map((workspaceReadOnly) => ({
        role,
        workspaceReadOnly,
        workspace: workspaceReadOnly ? 'read-only' : 'writable',
      })),
    ),
  )(
    'a file is never narrower than its brain: the $role role in a $workspace workspace gets the editing, comments and sharing the brain enforces',
    ({ role, workspaceReadOnly }) => {
      const enforced = effectiveBrainAccess({
        named: role,
        audience: 'restricted',
        fullMember: true,
        workspaceReadOnly,
      });
      if (enforced.kind !== 'role') throw new Error('A named role always grants brain access');
      const { canEdit, canComment, canShare } = enforced.capabilities;
      const read = readDocumentCapabilities(
        documentCapabilities({ kind: 'brain_role', role, workspaceReadOnly }).capabilities,
      );
      expect(
        Object.fromEntries(DOCUMENT_ACTIONS.map((action) => [action, can(read, action)])),
      ).toEqual({ edit: canEdit, comment: canComment, share: canShare });
    },
  );

  test('a file share gives viewing only, so subscribing alone would not let someone with a share edit', () => {
    const read = readDocumentCapabilities(
      documentCapabilities({ kind: 'file_share', workspaceReadOnly: true }).capabilities,
    );
    expect(whyNot(read, 'edit')).toEqual([FILE_SHARE, READ_ONLY]);
  });

  test.each(DOCUMENT_TRUTH_TABLE)(
    'the published shape describes the answer exactly: $name',
    ({ inputs }) => {
      const { capabilities } = documentCapabilities(inputs);
      expect(DocumentCapabilitiesSchema.parse(capabilities)).toEqual(capabilities);
      expect(Object.keys(capabilities)).toEqual(DOCUMENT_ACTIONS);
      for (const entry of Object.values(capabilities))
        expect(entry.allowed).toBe(entry.reasons.length === 0);
    },
  );

  test.each([
    { allowed: true, reasons: [ROLE] },
    { allowed: false, reasons: [] },
  ])(
    'an entry allowed with reasons, or refused without any, is not a file capability: %j',
    (edit) => {
      const { capabilities } = documentCapabilities({
        kind: 'brain_role',
        role: 'owner',
        workspaceReadOnly: false,
      });
      expect(DocumentCapabilitiesSchema.safeParse({ ...capabilities, edit }).success).toBe(false);
    },
  );

  test('actions and reasons are advertised as open strings, with every reason the answer gives', () => {
    const json = JSON.stringify(
      z.toJSONSchema(DocumentCapabilitiesSchema, { io: 'output', metadata: z.registry() }),
    );
    expect(json).not.toContain('"enum"');
    const described = JSON.stringify(z.toJSONSchema(DocumentCapabilitiesSchema, { io: 'output' }));
    const given = new Set(
      DOCUMENT_TRUTH_TABLE.flatMap(({ inputs }) =>
        Object.values(documentCapabilities(inputs).capabilities).flatMap(({ reasons }) => reasons),
      ),
    );
    expect([...given].sort()).toEqual([FILE_SHARE, ROLE, READ_ONLY].sort());
    for (const reason of given) expect(described).toContain(`\`${reason}\`:`);
  });

  test('a client reads each file action it knows and ignores one it does not', () => {
    const editor = documentCapabilities({
      kind: 'brain_role',
      role: 'editor',
      workspaceReadOnly: false,
    }).capabilities;
    const reply = { ...editor, archive: { allowed: false, reasons: ['a_reason_added_later'] } };
    const read = readDocumentCapabilities(DocumentCapabilitiesSchema.parse(reply));
    expect(can(read, 'edit')).toBe(true);
    expect(Object.keys(read)).not.toContain('archive');
    const { edit: _edit, ...missing } = editor;
    expect(DocumentCapabilitiesSchema.safeParse(missing).success).toBe(false);
  });
});

describe('why a refused file action was refused', () => {
  const FILE_PERMISSIONS = {
    canEdit: 'can_edit',
    canComment: 'can_comment',
    canShare: 'can_share',
  } as const;

  test.each(
    DOCUMENT_TRUTH_TABLE.flatMap(({ name, inputs, capabilityReasons }) =>
      DOCUMENT_KEYS.map((capability) => ({
        name,
        inputs,
        capability,
        expected: capabilityReasons[capability] ?? [],
      })),
    ),
  )(
    'a file action that needs $capability lists what the file reply lists for it: $name',
    ({ inputs, capability, expected }) => {
      expect(documentActionReasons(inputs, [ACTION_OF[capability]])).toEqual(expected);
      expect(documentPermissionReasons(inputs, FILE_PERMISSIONS[capability])).toEqual(expected);
    },
  );

  test('viewing a file is never refused for a reason', () => {
    expect(
      documentPermissionReasons({ kind: 'file_share', workspaceReadOnly: true }, 'can_view'),
    ).toEqual([]);
  });

  test.each([
    { workspaceReadOnly: false, reasons: [FILE_SHARE] },
    { workspaceReadOnly: true, reasons: [FILE_SHARE] },
  ])(
    'changing who has a file for someone it was only shared with names only the share, since read-only keeps that change: read-only $workspaceReadOnly',
    ({ workspaceReadOnly, reasons }) => {
      expect(
        documentActionReasons({ kind: 'file_share', workspaceReadOnly }, ['manageExistingAccess']),
      ).toEqual(reasons);
    },
  );

  test.each(BrainRoleSchema.options)(
    'a file action through a brain role lists what the brain action lists: %s',
    (role) => {
      for (const workspaceReadOnly of [false, true])
        for (const action of ['edit', 'comment', 'share', 'manageExistingAccess'] as const)
          expect(
            documentActionReasons({ kind: 'brain_role', role, workspaceReadOnly }, [action]),
          ).toEqual(brainActionReasons({ kind: 'role', role, workspaceReadOnly }, [action]));
    },
  );
});

describe('brain setting changes', () => {
  test.each([
    ['editor', false, []],
    ['viewer', false, [ROLE]],
    ['editor', true, [READ_ONLY]],
    ['viewer', true, [ROLE, READ_ONLY]],
  ] as const)('a %s in a workspace with read-only %s', (role, workspaceReadOnly, reasons) => {
    expect(
      brainSettingCapabilities({ kind: 'role', role, workspaceReadOnly, settingBlocked: false }),
    ).toEqual({
      change: { allowed: reasons.length === 0, reasons },
    });
  });
  test.each([
    [false, false, []],
    [true, false, ['git_operation_in_progress']],
    [false, true, ['settings_unreadable']],
    [true, true, ['git_operation_in_progress', 'settings_unreadable']],
  ] as const)('Git held %s, setting blocked %s', (gitHeld, settingBlocked, reasons) => {
    expect(brainSettingCapabilities({ kind: 'local', gitHeld, settingBlocked })).toEqual({
      change: { allowed: reasons.length === 0, reasons },
    });
  });
});

describe('public action objects', () => {
  test.each([
    ['workspace', WorkspaceCapabilitiesSchema],
    ['brain', BrainCapabilitiesSchema],
    ['brain setting', BrainSettingCapabilitiesSchema],
    ['account setting', AccountSettingCapabilitiesSchema],
    ['document', DocumentCapabilitiesSchema],
    ['workspace member', WorkspaceMemberCapabilitiesSchema],
    ['brain member', BrainMemberCapabilitiesSchema],
  ] as const)(
    '%s requires every documented action and allows additional actions',
    (_name, schema) => {
      const document = z.toJSONSchema(schema, { io: 'output' });
      const json = document.$defs?.[schema.meta()?.id ?? ''] ?? document;
      expect(json.type).toBe('object');
      expect(json.additionalProperties).not.toBe(false);
      expect(json.required).toEqual(Object.keys(json.properties ?? {}));
      expect(json.description).toContain('ignore unknown actions');
    },
  );

  test('an action with no refusal reasons describes the action alone', () => {
    const schema = AccountSettingCapabilitiesSchema;
    expect(schema.shape.change.description).toBe('Whether you can set or reset this setting now.');
    expect(schema.description).not.toContain('Reasons:');
  });

  test('each action describes only its own refusal reasons', () => {
    const reasons = (schema: z.ZodType) => JSON.stringify(z.toJSONSchema(schema, { io: 'output' }));
    expect(reasons(BrainCapabilitiesSchema.shape.edit)).not.toContain('storage_limit_reached');
    expect(reasons(BrainCapabilitiesSchema.shape.upload)).toContain('storage_limit_reached');
    expect(reasons(WorkspaceCapabilitiesSchema.shape.leave)).toContain('last_brain_owner');
    expect(reasons(WorkspaceCapabilitiesSchema.shape.leave)).not.toContain('membership_pending');
    expect(reasons(WorkspaceMemberCapabilitiesSchema.shape.changeRole)).not.toContain('`self`');
    expect(reasons(WorkspaceMemberCapabilitiesSchema.shape.remove)).not.toContain('last_owner');
  });

  test.each([
    ['workspace', WorkspaceCapabilitiesSchema],
    ['brain', BrainCapabilitiesSchema],
    ['brain setting', BrainSettingCapabilitiesSchema],
    ['account setting', AccountSettingCapabilitiesSchema],
    ['document', DocumentCapabilitiesSchema],
    ['workspace member', WorkspaceMemberCapabilitiesSchema],
    ['brain member', BrainMemberCapabilitiesSchema],
  ] as const)('%s explains every reason an action names, once, on the object', (_name, schema) => {
    const document = z.toJSONSchema(schema, { io: 'output' });
    const json = document.$defs?.[schema.meta()?.id ?? ''] ?? document;
    const named = Object.values(json.properties ?? {}).flatMap((entry) =>
      typeof entry === 'object' && typeof entry.description === 'string'
        ? [...entry.description.matchAll(/Reasons: (.*)\.$/g)].flatMap(([, list]) =>
            (list ?? '').split(', ').map((code) => code.replaceAll('`', '')),
          )
        : [],
    );
    if (_name === 'account setting') {
      expect(named).toEqual([]);
      expect(JSON.stringify(json)).not.toContain('Reasons:');
      return;
    }
    expect(named.length).toBeGreaterThan(0);
    for (const reason of new Set(named)) expect(json.description).toContain(`\`${reason}\`:`);
  });

  test('every plain action is one shared CapabilityDecision, described where it is used', () => {
    const document = z.toJSONSchema(BrainCapabilitiesSchema, { io: 'output' });
    const brain = document.$defs?.BrainCapabilities;
    expect(brain?.properties?.edit).toMatchObject({ $ref: '#/$defs/CapabilityDecision' });
    expect(document.$defs?.CapabilityDecision).toMatchObject({
      type: 'object',
      required: ['allowed', 'reasons'],
    });
  });
});
