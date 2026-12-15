import { assignableRolesOf, type WorkspaceRole } from '@inkeep/openknowledge-core/public-api';
import { WORKSPACE_ROLES } from '@inkeep/openknowledge-core/public-api-values';

export type RoleChangeCopy =
  | 'self'
  | 'promote-owner'
  | 'demote-owner'
  | 'demote-owner-to-member'
  | 'demote-admin';

export type RoleChange =
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'apply' }
  | { readonly kind: 'confirm'; readonly copy: RoleChangeCopy };

export function memberWorkspaceRole(role: string | null): WorkspaceRole | null {
  return WORKSPACE_ROLES.find((known) => known === role) ?? null;
}

export function holdsOtherWorkspaceRoles(member: {
  readonly role: string | null;
  readonly capabilities: { readonly changeRole: { readonly assignableRoles: readonly string[] } };
}): boolean {
  const role = memberWorkspaceRole(member.role);
  return role !== null && assignableRolesOf(member.capabilities).includes(role);
}

export function classifyRoleChange(input: {
  readonly self: boolean;
  readonly from: WorkspaceRole | null;
  readonly holdsOtherRoles: boolean;
  readonly to: WorkspaceRole;
}): RoleChange {
  const { self, from: highest, holdsOtherRoles, to } = input;
  if (to === highest) return holdsOtherRoles ? { kind: 'apply' } : { kind: 'unchanged' };
  if (self) return { kind: 'confirm', copy: 'self' };
  if (to === 'owner') return { kind: 'confirm', copy: 'promote-owner' };
  if (highest === 'owner')
    return { kind: 'confirm', copy: to === 'member' ? 'demote-owner-to-member' : 'demote-owner' };
  if (highest === 'admin') return { kind: 'confirm', copy: 'demote-admin' };
  return { kind: 'apply' };
}
