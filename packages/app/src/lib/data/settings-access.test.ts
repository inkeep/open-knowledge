import {
  type WorkspacePermission,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import {
  deriveCompanyAccessView,
  deriveMembersScreen,
  isBrainTransferTarget,
  workspaceSettingsAccess,
} from './settings-access';

function answered(
  kind: 'personal' | 'team',
  granted: readonly WorkspacePermission[],
  workspaceReadOnly = false,
) {
  return workspaceCapabilities(
    workspaceCapabilityInputs({
      workspaceKind: kind,
      workspaceReadOnly,
      permissions: { membership: 'applied', granted: new Set([...granted, 'can_create_brains']) },
    }),
  ).capabilities;
}

const MANAGER: readonly WorkspacePermission[] = [
  'can_manage_members',
  'can_invite_members',
  'can_update',
  'can_delete',
];

describe('deriveMembersScreen', () => {
  test.each([
    { kind: 'personal', manager: true, screen: 'personal' },
    { kind: 'personal', manager: false, screen: 'personal' },
    { kind: 'team', manager: true, screen: 'managed' },
    { kind: 'team', manager: false, screen: 'directory' },
  ] as const)(
    'a $kind workspace where you hold member management: $manager shows $screen',
    ({ kind, manager, screen }) => {
      const capabilities = answered(kind, manager ? MANAGER : []);
      expect(deriveMembersScreen({ kind, capabilities })).toEqual({ kind: screen });
    },
  );
});

describe('workspace settings access', () => {
  test('allows exactly the writes and actions the workspace capabilities allow', () => {
    const access = workspaceSettingsAccess({ capabilities: answered('team', MANAGER) });
    expect(access.allows({ operation: 'workspaces.update' })).toBe(true);
    expect(access.allows({ operation: 'workspaces.members.update' })).toBe(true);
    expect(access.allowsAction('workspaces.delete')).toBe(true);
    expect(access.allowsAction('workspaces.invitations.create')).toBe(true);

    const member = workspaceSettingsAccess({ capabilities: answered('team', []) });
    expect(member.allows({ operation: 'workspaces.update' })).toBe(false);
    expect(member.allowsAction('workspaces.delete')).toBe(false);
    expect(member.allowsAction('workspaces.invitations.create')).toBe(false);
  });

  test('allows company domain writes by manageCompanyDomains, not by update', () => {
    const domains = workspaceSettingsAccess({
      capabilities: answered('team', ['can_manage_company_domains']),
    });
    expect(domains.allows({ operation: 'workspaces.update' })).toBe(false);
    expect(domains.allowsAction('workspaces.companyDomains.approve')).toBe(true);
    expect(domains.allowsAction('workspaces.companyDomains.remove')).toBe(true);

    const updater = workspaceSettingsAccess({
      capabilities: answered('team', ['can_update']),
    });
    expect(updater.allowsAction('workspaces.companyDomains.approve')).toBe(false);
    expect(updater.allowsAction('workspaces.companyDomains.remove')).toBe(false);
  });
});

describe('isBrainTransferTarget', () => {
  const target = (capabilities: ReturnType<typeof answered>) =>
    ({ id: 'target', capabilities }) as Parameters<typeof isBrainTransferTarget>[0];

  test('a workspace you can create brains in, other than the one the brain is in, takes it', () => {
    expect(isBrainTransferTarget(target(answered('team', [])), 'source')).toBe(true);
    expect(isBrainTransferTarget(target(answered('team', [])), 'target')).toBe(false);
  });

  test('a read-only workspace does not take a brain', () => {
    expect(isBrainTransferTarget(target(answered('team', [], true)), 'source')).toBe(false);
  });
});

describe('deriveCompanyAccessView', () => {
  const row = (domain: string) => ({ domain });

  test('with nothing approved and no company domain to offer, the section is hidden', () => {
    expect(deriveCompanyAccessView({ approved: [], companyDomain: null })).toEqual({
      kind: 'hidden',
    });
  });

  test('with nothing approved, your company domain is offered', () => {
    expect(deriveCompanyAccessView({ approved: [], companyDomain: 'acme.test' })).toEqual({
      kind: 'offer',
      offer: 'acme.test',
    });
  });

  test('approved domains are listed, with your domain offered only when it is not one of them', () => {
    const approved = [row('acme.test')];
    expect(deriveCompanyAccessView({ approved, companyDomain: 'acme.test' })).toEqual({
      kind: 'listed',
      approved,
      offer: null,
    });
    expect(deriveCompanyAccessView({ approved, companyDomain: 'beta.test' })).toEqual({
      kind: 'listed',
      approved,
      offer: 'beta.test',
    });
    expect(deriveCompanyAccessView({ approved, companyDomain: null })).toEqual({
      kind: 'listed',
      approved,
      offer: null,
    });
  });
});
