import { describe, expect, test } from 'vitest';
import { effectiveBrainAccess } from './effective-brain-access.ts';

const OWNER = {
  canView: true,
  canEdit: true,
  canComment: true,
  canShare: true,
  canRename: true,
  canManageOwners: true,
  canDelete: true,
};
const EDITOR = { ...OWNER, canManageOwners: false, canDelete: false };
const VIEWER = {
  canView: true,
  canEdit: false,
  canComment: false,
  canShare: false,
  canRename: false,
  canManageOwners: false,
  canDelete: false,
};

describe('one person’s effective access to a brain', () => {
  test.each([
    { named: 'owner', audience: 'team', role: 'owner', source: 'named', capabilities: OWNER },
    { named: 'editor', audience: 'team', role: 'editor', source: 'team', capabilities: EDITOR },
    { named: 'viewer', audience: 'team', role: 'editor', source: 'team', capabilities: EDITOR },
    { named: undefined, audience: 'team', role: 'editor', source: 'team', capabilities: EDITOR },
    {
      named: 'owner',
      audience: 'restricted',
      role: 'owner',
      source: 'named',
      capabilities: OWNER,
    },
    {
      named: 'editor',
      audience: 'restricted',
      role: 'editor',
      source: 'named',
      capabilities: EDITOR,
    },
    {
      named: 'viewer',
      audience: 'restricted',
      role: 'viewer',
      source: 'named',
      capabilities: VIEWER,
    },
  ] as const)(
    'a full member named $named on a $audience brain is $role, from $source',
    ({ named, audience, role, source, capabilities }) => {
      expect(
        effectiveBrainAccess({ named, audience, fullMember: true, workspaceReadOnly: false }),
      ).toEqual({ kind: 'role', role, source, capabilities });
    },
  );

  test('a full member with no named role on a Restricted brain has no access', () => {
    expect(
      effectiveBrainAccess({
        named: undefined,
        audience: 'restricted',
        fullMember: true,
        workspaceReadOnly: false,
      }),
    ).toEqual({ kind: 'none' });
  });

  test.each(['owner', 'editor', 'viewer', undefined] as const)(
    'someone who is not a full member of the workspace has no access, even named %s',
    (named) => {
      for (const audience of ['team', 'restricted'] as const)
        expect(
          effectiveBrainAccess({ named, audience, fullMember: false, workspaceReadOnly: false }),
        ).toEqual({ kind: 'none' });
    },
  );

  test.each([
    {
      named: 'owner',
      audience: 'restricted',
      role: 'owner',
      source: 'named',
      capabilities: { ...VIEWER, canRename: true, canManageOwners: true, canDelete: true },
    },
    {
      named: 'editor',
      audience: 'team',
      role: 'editor',
      source: 'team',
      capabilities: { ...VIEWER, canRename: true },
    },
    {
      named: undefined,
      audience: 'team',
      role: 'editor',
      source: 'team',
      capabilities: { ...VIEWER, canRename: true },
    },
    {
      named: 'editor',
      audience: 'restricted',
      role: 'editor',
      source: 'named',
      capabilities: { ...VIEWER, canRename: true },
    },
    {
      named: 'viewer',
      audience: 'restricted',
      role: 'viewer',
      source: 'named',
      capabilities: VIEWER,
    },
  ] as const)(
    'a read-only workspace keeps a full member named $named on a $audience brain $role, with only viewing, renaming, managing owners and deleting left',
    ({ named, audience, role, source, capabilities }) => {
      expect(
        effectiveBrainAccess({ named, audience, fullMember: true, workspaceReadOnly: true }),
      ).toEqual({
        kind: 'role',
        role,
        source,
        capabilities,
      });
    },
  );

  test('a read-only workspace grants nothing to someone the brain does not admit', () => {
    expect(
      effectiveBrainAccess({
        named: undefined,
        audience: 'restricted',
        fullMember: true,
        workspaceReadOnly: true,
      }),
    ).toEqual({ kind: 'none' });
  });
});
