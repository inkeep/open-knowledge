import { describe, expect, test } from 'vitest';
import {
  type CompanyWorkspace,
  type InvitationForYou,
  splitInvitationsForYou,
} from './invitations-for-you';

function invitation(workspaceId: string, member: boolean): InvitationForYou {
  return {
    kind: 'workspace',
    workspaceAlias: workspaceId,
    id: `i-${workspaceId}`,
    workspaceId,
    workspaceName: `Workspace ${workspaceId}`,
    invitedBy: { userId: 'user-inviter', name: 'Ada', image: null, email: 'inviter@example.test' },
    email: 'sam@example.com',
    role: 'member',
    status: 'pending',
    acceptedByYou: false,
    workspaceRole: 'member',
    brains: [],
    member,
    createdAt: '2026-12-01T00:00:00.000Z',
    expiresAt: '2027-01-01T00:00:00.000Z',
  };
}

function company(workspaceId: string): CompanyWorkspace {
  return {
    id: workspaceId,
    name: `Workspace ${workspaceId}`,
    alias: workspaceId,
    domain: 'acme.com',
  };
}

describe('splitInvitationsForYou', () => {
  test('lists an invitation to a workspace you belong to only among the inbox rows', () => {
    const own = invitation('own', true);
    const other = invitation('other', false);
    const split = splitInvitationsForYou([own, other], []);
    expect(split.joinRows).toEqual([{ kind: 'invitation', invitation: other }]);
    expect(split.inboxRows).toEqual([own, other]);
  });

  test('gives each workspace one join row, invitations first, an invitation replacing its company row', () => {
    const invited = invitation('both', false);
    const split = splitInvitationsForYou([invited], [company('only-company'), company('both')]);
    expect(split.joinRows).toEqual([
      { kind: 'invitation', invitation: invited },
      { kind: 'company', workspace: company('only-company') },
    ]);
  });
});
