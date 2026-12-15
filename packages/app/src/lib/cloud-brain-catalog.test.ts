import {
  type WorkspaceCapabilityFacts,
  type WorkspacePermission,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { describe, expect, it } from 'vitest';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import {
  type CatalogWorkspace,
  catalogWorkspace,
  homeWorkspace,
  orderByRecent,
} from './cloud-brain-catalog';

const MAX_TRIAL = {
  id: PLAN_IDS.max,
  trial: { status: 'active', endsAt: '2027-01-01T00:00:00.000Z' },
} as const;

function answered(
  granted: readonly WorkspacePermission[],
  facts: Partial<WorkspaceCapabilityFacts> = {},
  createsBrains = true,
) {
  return {
    capabilities: workspaceCapabilities(
      workspaceCapabilityInputs({
        ...facts,
        permissions: {
          membership: 'applied',
          granted: new Set(createsBrains ? [...granted, 'can_create_brains'] : granted),
        },
      }),
    ).capabilities,
  };
}

const ADMIN_GRANTS: readonly WorkspacePermission[] = [
  'can_invite_members',
  'can_manage_members',
  'can_update',
];

describe('homeWorkspace', () => {
  const workspace = (
    workspaceId: string,
    isOwner: boolean,
    lastOpenedAt: string | null = null,
  ): CatalogWorkspace => ({
    workspaceId,
    name: workspaceId,
    alias: workspaceId,
    kind: 'team',
    canCreateBrains: isOwner,
    atBrainLimit: false,
    canInviteMembers: true,
    canManageMembers: isOwner,
    canManageBilling: isOwner,
    canDelete: isOwner,
    plan: MAX_TRIAL,
    billing: null,
    lastOpenedAt,
  });

  it('shows the workspace the person used most recently, even one they do not own', () => {
    const workspaces = [
      workspace('own', true, new Date(10).toISOString()),
      workspace('joined', false, new Date(20).toISOString()),
    ];
    expect(homeWorkspace(workspaces)?.workspaceId).toBe('joined');
  });

  it('shows the first workspace the person owns when none has been used', () => {
    expect(homeWorkspace([workspace('joined', false), workspace('own', true)])?.workspaceId).toBe(
      'own',
    );
  });

  it('prefers the requested workspace, such as one just created', () => {
    const workspaces = [workspace('own', true, new Date(30).toISOString()), workspace('new', true)];
    expect(homeWorkspace(workspaces, 'new')?.workspaceId).toBe('new');
    expect(homeWorkspace(workspaces, 'missing')?.workspaceId).toBe('own');
  });

  it('falls back to the first workspace, or none', () => {
    expect(homeWorkspace([workspace('a', false), workspace('b', false)])?.workspaceId).toBe('a');
    expect(homeWorkspace([])).toBeUndefined();
  });
});

describe('orderByRecent', () => {
  it('puts opened entries first, newest first, then the rest A to Z', () => {
    const ordered = orderByRecent([
      { name: 'zeta', lastOpenedAt: null },
      { name: 'old', lastOpenedAt: new Date(10).toISOString() },
      { name: 'Alpha', lastOpenedAt: null },
      { name: 'new', lastOpenedAt: new Date(30).toISOString() },
      { name: 'beta', lastOpenedAt: null },
    ]);
    expect(ordered.map((item) => item.name)).toEqual(['new', 'old', 'Alpha', 'beta', 'zeta']);
  });

  it('keeps the input order for equal open times', () => {
    const ordered = orderByRecent([
      { name: 'b', lastOpenedAt: new Date(5).toISOString() },
      { name: 'a', lastOpenedAt: new Date(5).toISOString() },
    ]);
    expect(ordered.map((item) => item.name)).toEqual(['b', 'a']);
  });
});

describe('catalogWorkspace', () => {
  const listed = (row: object) => catalogWorkspace(row as Parameters<typeof catalogWorkspace>[0]);

  it('takes every flag from the capabilities, whatever the combined role string says', () => {
    const workspaces = [
      {
        id: 'o1',
        name: 'Acme',
        alias: 'acme',
        role: 'admin,owner',
        kind: 'team',
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
        plan: MAX_TRIAL,
        ...answered(ADMIN_GRANTS),
      },
      {
        id: 'o2',
        name: 'Beta',
        alias: 'beta',
        role: 'member',
        kind: 'team',
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
        plan: MAX_TRIAL,
        ...answered([]),
      },
      {
        id: 'o3',
        name: 'Ops',
        alias: 'ops',
        role: 'none',
        kind: 'team',
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
        plan: MAX_TRIAL,
        ...answered([], {}, false),
      },
    ].map(listed);
    expect(
      workspaces.map(
        ({ workspaceId, canCreateBrains, canInviteMembers, canManageMembers, canDelete }) => ({
          workspaceId,
          canCreateBrains,
          canInviteMembers,
          canManageMembers,
          canDelete,
        }),
      ),
    ).toEqual([
      {
        workspaceId: 'o1',
        canCreateBrains: true,
        canInviteMembers: true,
        canManageMembers: true,
        canDelete: false,
      },
      {
        workspaceId: 'o2',
        canCreateBrains: true,
        canInviteMembers: false,
        canManageMembers: false,
        canDelete: false,
      },
      {
        workspaceId: 'o3',
        canCreateBrains: false,
        canInviteMembers: false,
        canManageMembers: false,
        canDelete: false,
      },
    ]);
  });

  it("marks a workspace whose only obstacle to a new brain is its plan's brain limit", () => {
    const row = (
      workspaceId: string,
      facts: Partial<WorkspaceCapabilityFacts>,
      createsBrains = true,
    ) => ({
      id: workspaceId,
      name: workspaceId,
      alias: workspaceId,
      role: createsBrains ? 'member' : 'none',
      kind: 'team',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
      plan: MAX_TRIAL,
      ...answered([], facts, createsBrains),
    });
    const workspaces = [
      row('below', {}),
      row('at-limit', { limits: { brainCount: { used: 1, maximum: 1 } } }),
      row('read-only-at-limit', {
        limits: { brainCount: { used: 1, maximum: 1 } },
        workspaceReadOnly: true,
      }),
      row('no-role-at-limit', { limits: { brainCount: { used: 1, maximum: 1 } } }, false),
    ].map(listed);
    expect(
      workspaces.map(({ workspaceId, canCreateBrains, atBrainLimit }) => ({
        workspaceId,
        canCreateBrains,
        atBrainLimit,
      })),
    ).toEqual([
      { workspaceId: 'below', canCreateBrains: true, atBrainLimit: false },
      { workspaceId: 'at-limit', canCreateBrains: false, atBrainLimit: true },
      { workspaceId: 'read-only-at-limit', canCreateBrains: false, atBrainLimit: false },
      { workspaceId: 'no-role-at-limit', canCreateBrains: false, atBrainLimit: false },
    ]);
  });

  it('takes whether this person can manage billing and members from the workspace answer, not the role', () => {
    const owned = (workspaceId: string, granted: readonly WorkspacePermission[]) => ({
      id: workspaceId,
      name: workspaceId,
      alias: workspaceId,
      role: 'owner',
      kind: 'team',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
      plan: MAX_TRIAL,
      billing: null,
      ...answered(granted),
    });
    const workspaces = [
      owned('o1', ['can_manage_billing', 'can_manage_members', 'can_update', 'can_delete']),
      owned('o2', ['can_update', 'can_delete']),
    ].map(listed);
    expect(
      workspaces.map(({ workspaceId, canManageBilling, canManageMembers }) => ({
        workspaceId,
        canManageBilling,
        canManageMembers,
      })),
    ).toEqual([
      { workspaceId: 'o1', canManageBilling: true, canManageMembers: true },
      { workspaceId: 'o2', canManageBilling: false, canManageMembers: false },
    ]);
  });

  it('keeps Personal-owner invitations disabled according to the server capability', () => {
    const workspaces = [
      {
        id: 'personal',
        name: 'Personal',
        alias: 'personal',
        role: 'owner',
        kind: 'personal',
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
        plan: MAX_TRIAL,
        ...answered(['can_manage_billing', 'can_update', 'can_delete'], {
          kind: 'personal',
        }),
      },
    ].map(listed);
    expect(workspaces[0]).toMatchObject({ canDelete: true, canInviteMembers: false });
  });
});
