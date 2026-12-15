import { describe, expect, test } from 'vitest';
import { brainRoleCapabilities } from './effective-brain-access.ts';
import {
  capabilitiesUnderWorkspaceAccess,
  readBrainEntitlements,
  WorkspaceEntitlementStateSchema,
} from './workspace-entitlement-state.ts';

describe('a project reading the entitlements the control plane sends', () => {
  test('reads access and both storage limits from a complete record', () => {
    expect(
      readBrainEntitlements({
        workspaceId: 'ws_1',
        access: { state: 'read_only' },
        limits: { documentStorage: { status: 'within' }, assetStorage: { status: 'over' } },
      }),
    ).toEqual({
      access: { state: 'read_only' },
      limits: { documentStorage: { status: 'within' }, assetStorage: { status: 'over' } },
    });
  });

  test('ignores the text and files keys from before the measure rename', () => {
    expect(
      readBrainEntitlements({
        workspaceId: 'ws_1',
        access: { state: 'full' },
        limits: { text: { status: 'over' }, files: { status: 'over' } },
      }),
    ).toEqual({ access: { state: 'full' }, limits: {} });
  });

  test('skips top-level fields and limits it does not know, and still applies access', () => {
    expect(
      readBrainEntitlements({
        workspaceId: 'ws_1',
        access: { state: 'read_only' },
        plan: 'teams_pro',
        asOf: '2026-11-16T00:00:00.000Z',
        limits: {
          documentStorage: { status: 'within' },
          assetStorage: { status: 'within' },
          brainCount: { status: 'over' },
          agentRuns: { status: 'over' },
        },
      }),
    ).toEqual({
      access: { state: 'read_only' },
      limits: { documentStorage: { status: 'within' }, assetStorage: { status: 'within' } },
    });
  });

  test.each([
    { name: 'a status it does not know', documentStorage: { status: 'near' } },
    { name: 'a bare status string', documentStorage: 'over' },
    { name: 'no status', documentStorage: {} },
    { name: 'null', documentStorage: null },
  ])('treats a limit with $name as absent and keeps the other limits', ({ documentStorage }) => {
    expect(
      readBrainEntitlements({
        workspaceId: 'ws_1',
        access: { state: 'full' },
        limits: { documentStorage, assetStorage: { status: 'over' } },
      }),
    ).toEqual({ access: { state: 'full' }, limits: { assetStorage: { status: 'over' } } });
  });

  test('reads the access state when access carries fields it does not know', () => {
    expect(
      readBrainEntitlements({
        workspaceId: 'ws_1',
        access: { state: 'read_only', reason: 'unpaid', since: '2026-11-16T00:00:00.000Z' },
        limits: { documentStorage: { status: 'within' }, assetStorage: { status: 'within' } },
      }),
    ).toEqual({
      access: { state: 'read_only' },
      limits: { documentStorage: { status: 'within' }, assetStorage: { status: 'within' } },
    });
  });

  test('reads a limit by its status when the limit carries fields it does not know', () => {
    expect(
      readBrainEntitlements({
        workspaceId: 'ws_1',
        access: { state: 'full' },
        limits: {
          documentStorage: { status: 'over', reason: 'plan', usedBytes: 12 },
          assetStorage: { status: 'within' },
        },
      }),
    ).toEqual({
      access: { state: 'full' },
      limits: { documentStorage: { status: 'over' }, assetStorage: { status: 'within' } },
    });
  });

  test('applies access when the record carries no readable limits', () => {
    expect(readBrainEntitlements({ workspaceId: 'ws_1', access: { state: 'read_only' } })).toEqual({
      access: { state: 'read_only' },
      limits: {},
    });
  });

  test.each([
    { name: 'no access', value: { workspaceId: 'ws_1', limits: {} } },
    {
      name: 'access in the earlier bare-string form',
      value: { workspaceId: 'ws_1', access: 'read_only', limits: {} },
    },
    { name: 'access with no state', value: { workspaceId: 'ws_1', access: {} } },
    {
      name: 'an access state it does not know',
      value: { workspaceId: 'ws_1', access: { state: 'locked' } },
    },
    {
      name: 'an access state of the wrong type',
      value: { workspaceId: 'ws_1', access: { state: true } },
    },
    { name: 'null access', value: { workspaceId: 'ws_1', access: null } },
    { name: 'null', value: null },
    { name: 'a string', value: 'read_only' },
  ])('reports a record with $name as unreadable', ({ value }) => {
    expect(readBrainEntitlements(value)).toBeUndefined();
  });
});

describe('a person’s permissions under the workspace’s access', () => {
  test.each([
    {
      role: 'owner',
      expected: {
        canView: true,
        canEdit: false,
        canComment: false,
        canShare: false,
        canRename: true,
        canManageOwners: true,
        canDelete: true,
      },
    },
    {
      role: 'editor',
      expected: {
        canView: true,
        canEdit: false,
        canComment: false,
        canShare: false,
        canRename: true,
        canManageOwners: false,
        canDelete: false,
      },
    },
    {
      role: 'viewer',
      expected: {
        canView: true,
        canEdit: false,
        canComment: false,
        canShare: false,
        canRename: false,
        canManageOwners: false,
        canDelete: false,
      },
    },
  ] as const)(
    'read-only keeps only viewing, renaming, managing owners and deleting for an $role',
    ({ role, expected }) => {
      expect(
        capabilitiesUnderWorkspaceAccess(brainRoleCapabilities(role), { state: 'read_only' }),
      ).toEqual(expected);
    },
  );

  test.each([
    { name: 'full', access: { state: 'full' }, role: 'owner' },
    { name: 'full', access: { state: 'full' }, role: 'editor' },
    { name: 'full', access: { state: 'full' }, role: 'viewer' },
    { name: 'unknown', access: null, role: 'owner' },
    { name: 'unknown', access: null, role: 'editor' },
    { name: 'unknown', access: null, role: 'viewer' },
  ] as const)(
    '$name access leaves an $role’s permissions as the role gives them',
    ({ access, role }) => {
      expect(capabilitiesUnderWorkspaceAccess(brainRoleCapabilities(role), access)).toEqual(
        brainRoleCapabilities(role),
      );
    },
  );
});

test('entitlements accept and preserve a limit added by a newer host', () => {
  const limits = {
    documentStorage: { status: 'within' },
    assetStorage: { status: 'within' },
    futureLimit: { status: 'over' },
  };
  expect(
    WorkspaceEntitlementStateSchema.parse({
      workspaceId: 'workspace',
      access: { state: 'full' },
      limits,
    }).limits,
  ).toEqual(limits);
});
