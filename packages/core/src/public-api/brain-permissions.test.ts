import { expect, expectTypeOf, test } from 'vitest';
import * as z from 'zod';
import { AUTHZ_PERMISSION_RELATIONS } from './authz-permissions.ts';
import {
  BRAIN_PERMISSION_ACTIONS,
  BRAIN_PERMISSION_ALIASES,
  type BrainActionPermission,
  type BrainAuthorizationDecision,
  BrainAuthorizationDecisionSchema,
  type BrainCapabilities,
  BrainPermissionCapabilitiesSchema,
  BrainPermissionSchema,
  BrainRevisionSchema,
  type BrainRole,
  BrainRoleSchema,
  brainCapabilitiesFrom,
  brainCapabilityPermissions,
  checkedBrainPermission,
  knownBrainAudience,
  knownBrainRole,
} from './brain-permissions.ts';

const viewer: BrainCapabilities = {
  canView: true,
  canEdit: false,
  canComment: true,
  canShare: false,
  canRename: false,
  canManageOwners: false,
  canDelete: false,
};

test('project roles and action permissions are separate closed vocabularies', () => {
  expectTypeOf<BrainRole>().toEqualTypeOf<'owner' | 'editor' | 'viewer'>();
  expectTypeOf<BrainActionPermission>().toEqualTypeOf<
    | 'can_view'
    | 'can_edit'
    | 'can_comment'
    | 'can_share'
    | 'can_rename'
    | 'can_manage_owners'
    | 'can_delete'
  >();
  expect(BrainPermissionSchema.options.toSorted()).toEqual([
    'can_comment',
    'can_delete',
    'can_edit',
    'can_manage_owners',
    'can_rename',
    'can_share',
    'can_view',
  ]);
  expect(new Set(Object.values(brainCapabilityPermissions)).size).toBe(7);
  for (const role of ['owner', 'editor', 'viewer']) {
    expect(BrainRoleSchema.parse(role)).toBe(role);
    expect(BrainPermissionSchema.safeParse(role).success).toBe(false);
  }
  expect(BrainPermissionSchema.safeParse('can_archive').success).toBe(false);
  for (const permission of BrainPermissionSchema.options) {
    expect(BrainPermissionSchema.parse(permission)).toBe(permission);
    expect(BrainRoleSchema.safeParse(permission).success).toBe(false);
  }
  for (const capability of Object.keys(viewer)) {
    expect(BrainPermissionSchema.safeParse(capability).success).toBe(false);
  }
  for (const value of ['admin', 'member', 'guest', 'reader', 'Owner', '', null]) {
    expect(BrainRoleSchema.safeParse(value).success).toBe(false);
    expect(BrainPermissionSchema.safeParse(value).success).toBe(false);
  }
});

test('capabilities are booleans without coercion, a missing one is not granted and an unknown one is ignored', () => {
  expect(BrainPermissionCapabilitiesSchema.parse(viewer)).toEqual(viewer);
  for (const permission of BrainPermissionCapabilitiesSchema.keyof().options) {
    const missing: Partial<BrainCapabilities> = { ...viewer };
    delete missing[permission];
    expect(BrainPermissionCapabilitiesSchema.parse(missing), permission).toEqual({
      ...viewer,
      [permission]: false,
    });
    for (const value of [null, 'false', 'true', 0, 1]) {
      expect(
        BrainPermissionCapabilitiesSchema.safeParse({ ...viewer, [permission]: value }).success,
        permission,
      ).toBe(false);
    }
  }
  expect(BrainPermissionCapabilitiesSchema.parse({ ...viewer, canPublish: true })).toEqual(viewer);
  const fgaKeys = Object.fromEntries(
    BrainPermissionCapabilitiesSchema.keyof().options.map((key) => [
      brainCapabilityPermissions[key],
      true,
    ]),
  );
  expect(BrainPermissionCapabilitiesSchema.parse(fgaKeys)).toEqual(
    Object.fromEntries(
      BrainPermissionCapabilitiesSchema.keyof().options.map((key) => [key, false]),
    ),
  );
  for (const malformed of [null, [], 'canView', 7])
    expect(BrainPermissionCapabilitiesSchema.safeParse(malformed).success).toBe(false);
});

test('an allowed decision requires role, capabilities and the applied numeric revision', () => {
  const decision = {
    allowed: true,
    scope: 'project',
    authorizationRevision: '7',
    role: 'viewer',
    capabilities: viewer,
  } satisfies BrainAuthorizationDecision;
  expect(BrainAuthorizationDecisionSchema.parse(decision)).toEqual(decision);
  for (const key of ['scope', 'role', 'capabilities', 'authorizationRevision']) {
    expect(
      BrainAuthorizationDecisionSchema.safeParse({ ...decision, [key]: undefined }).success,
    ).toBe(false);
  }
  for (const revision of ['01', '-1', '2026-10-09', '', '10000000000000000', 7]) {
    expect(
      BrainAuthorizationDecisionSchema.safeParse({
        ...decision,
        authorizationRevision: revision,
      }).success,
    ).toBe(false);
  }
  for (const revision of ['0', '9999999999999999']) {
    expect(
      BrainAuthorizationDecisionSchema.safeParse({
        ...decision,
        authorizationRevision: revision,
      }).success,
    ).toBe(true);
  }
  expect(BrainAuthorizationDecisionSchema.safeParse({ ...decision, role: 'admin' }).success).toBe(
    false,
  );
});

test('a denied decision cannot carry permissions, roles, revisions or identity', () => {
  expect(BrainAuthorizationDecisionSchema.parse({ allowed: false, scope: 'project' })).toEqual({
    scope: 'project',
    allowed: false,
  });
  for (const extra of [
    { role: 'owner' },
    { capabilities: viewer },
    { authorizationRevision: '7' },
    { principal: { id: 'person' } },
  ]) {
    expect(
      BrainAuthorizationDecisionSchema.safeParse({ allowed: false, scope: 'project', ...extra })
        .success,
    ).toBe(false);
  }
  expect(BrainAuthorizationDecisionSchema.safeParse({}).success).toBe(false);
  expect(BrainAuthorizationDecisionSchema.safeParse({ allowed: 'false' }).success).toBe(false);
});

test('authorization schemas can become JSON Schema without a parallel wire definition', () => {
  const capabilities = z.toJSONSchema(BrainPermissionCapabilitiesSchema);
  expect(capabilities.required?.toSorted()).toEqual(Object.keys(viewer).toSorted());
  expect(capabilities.additionalProperties).toBe(false);
  expect(() => z.toJSONSchema(BrainAuthorizationDecisionSchema)).not.toThrow();
});

test('allowed decisions require view authority without prescribing a role bundle', () => {
  const decision = {
    allowed: true,
    scope: 'project',
    authorizationRevision: '1',
    role: 'owner',
    capabilities: viewer,
  };
  expect(BrainAuthorizationDecisionSchema.safeParse(decision).success).toBe(true);
  expect(
    BrainAuthorizationDecisionSchema.safeParse({
      ...decision,
      capabilities: { ...viewer, canView: false },
    }).success,
  ).toBe(false);
  const schema = z.toJSONSchema(BrainAuthorizationDecisionSchema);
  expect(schema.anyOf?.[2]).toMatchObject({
    properties: {
      capabilities: { properties: { canView: { const: true } } },
    },
  });
});

test('membership hints require a revision and cannot masquerade as a refusal', () => {
  for (const decision of [
    { allowed: false, mode: 'membership' },
    { allowed: false, authorizationRevision: '7' },
    { allowed: false, mode: 'membership', authorizationRevision: '7', role: 'owner' },
  ])
    expect(
      BrainAuthorizationDecisionSchema.safeParse({ ...decision, scope: 'project' }).success,
    ).toBe(false);
  expect(BrainAuthorizationDecisionSchema.parse({ allowed: false, scope: 'project' })).toEqual({
    scope: 'project',
    allowed: false,
  });
  expect(
    BrainAuthorizationDecisionSchema.parse({
      allowed: false,
      mode: 'membership',
      scope: 'project',
      authorizationRevision: '7',
    }),
  ).toEqual({ scope: 'project', allowed: false, mode: 'membership', authorizationRevision: '7' });
});

test('every decision requires explicit project scope', () => {
  for (const decision of [
    { allowed: false },
    { allowed: false, mode: 'membership', authorizationRevision: '7' },
    { allowed: true, role: 'viewer', authorizationRevision: '7', capabilities: viewer },
  ]) {
    const scoped = { ...decision, scope: 'project' };
    expect(BrainAuthorizationDecisionSchema.parse(scoped)).toEqual(scoped);
    for (const scope of [undefined, 'documents', 'future', null])
      expect(BrainAuthorizationDecisionSchema.safeParse({ ...decision, scope }).success).toBe(
        false,
      );
  }
});

test('an allowed decision can say what limits it, and a refusal cannot', () => {
  const decision = {
    allowed: true,
    scope: 'project',
    authorizationRevision: '7',
    role: 'viewer',
    capabilities: viewer,
  } satisfies BrainAuthorizationDecision;
  expect(BrainAuthorizationDecisionSchema.parse(decision)).toEqual(decision);
  for (const accessLimit of ['workspace_read_only', 'a_limit_added_later']) {
    const limited = { ...decision, accessLimit };
    expect(BrainAuthorizationDecisionSchema.parse(limited)).toEqual(limited);
  }
  for (const accessLimit of ['', 7, null])
    expect(BrainAuthorizationDecisionSchema.safeParse({ ...decision, accessLimit }).success).toBe(
      false,
    );
  expect(
    BrainAuthorizationDecisionSchema.safeParse({
      allowed: false,
      scope: 'project',
      accessLimit: 'workspace_read_only',
    }).success,
  ).toBe(false);
});

test('the revision help never says a pending access change fails with a conflict', () => {
  const description = z.toJSONSchema(BrainRevisionSchema).description ?? '';
  expect(description).not.toContain('Pending delivery fails with conflict');
});

test('the decision carries one boolean for every brain permission the model declares, except the action aliases, and nothing else', () => {
  const asked: string[] = [];
  const none = brainCapabilitiesFrom((permission) => {
    asked.push(permission);
    return false;
  });
  const checked = AUTHZ_PERMISSION_RELATIONS.brain.filter(
    (relation) => checkedBrainPermission(relation) === relation,
  );
  expect(AUTHZ_PERMISSION_RELATIONS.brain.length - checked.length).toBe(
    Object.keys(BRAIN_PERMISSION_ALIASES).length,
  );
  expect(asked.toSorted()).toEqual([...checked].toSorted());
  expect(Object.keys(none).toSorted()).toEqual(
    BrainPermissionCapabilitiesSchema.keyof().options.toSorted(),
  );
  expect(Object.keys(none)).toHaveLength(BRAIN_PERMISSION_ACTIONS.length);
  expect(Object.values(brainCapabilityPermissions).toSorted()).toEqual([...checked].toSorted());
  expect(brainCapabilitiesFrom((permission) => permission === 'can_manage_owners')).toEqual({
    ...none,
    canManageOwners: true,
  });
});

test('a brain audience or role this version does not know reads as unknown', () => {
  expect(['team', 'restricted', 'organization'].map(knownBrainAudience)).toEqual([
    'team',
    'restricted',
    undefined,
  ]);
  expect(['owner', 'editor', 'viewer', 'commenter'].map(knownBrainRole)).toEqual([
    'owner',
    'editor',
    'viewer',
    undefined,
  ]);
});
