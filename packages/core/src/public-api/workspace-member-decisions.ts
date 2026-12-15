import { WORKSPACE_ROLES } from '../public-api-values.ts';

export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

export interface WorkspaceRosterEntry {
  readonly userId: string;
  readonly role: WorkspaceRole;
}

export interface WorkspaceMemberAuthority {
  readonly canManageMembers: boolean;
  readonly canRemoveOwners: boolean;
}

export type WorkspaceMemberPermission = 'can_manage_members' | 'can_remove_owners';

export interface SoleOwnedBrain {
  readonly brainId: string;
  readonly name: string;
}

export type WorkspaceLeaveRefusal =
  | { readonly reason: 'last_owner' }
  | { readonly reason: 'last_brain_owner'; readonly brains: readonly SoleOwnedBrain[] };

export type WorkspaceLeaveDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly refusal: WorkspaceLeaveRefusal };

export function parseWorkspaceRoles(wire: string): WorkspaceRole[] {
  const held = wire.split(',');
  return WORKSPACE_ROLES.filter((role) => held.includes(role));
}

export function highestWorkspaceRole(
  roles: readonly [WorkspaceRole, ...WorkspaceRole[]],
): WorkspaceRole;
export function highestWorkspaceRole(roles: readonly WorkspaceRole[]): WorkspaceRole | null;
export function highestWorkspaceRole(roles: readonly WorkspaceRole[]): WorkspaceRole | null {
  return WORKSPACE_ROLES.find((role) => roles.includes(role)) ?? null;
}

export function formatWorkspaceRoles(roles: readonly WorkspaceRole[]): string {
  return [...roles].sort().join(',');
}

function holdsRole(roster: readonly WorkspaceRosterEntry[], userId: string, role: WorkspaceRole) {
  return roster.some((entry) => entry.userId === userId && entry.role === role);
}

export function decideLeave(input: {
  readonly roster: readonly WorkspaceRosterEntry[];
  readonly userId: string;
  readonly soleOwnedProjects: readonly SoleOwnedBrain[];
}): WorkspaceLeaveDecision {
  if (
    holdsRole(input.roster, input.userId, 'owner') &&
    !input.roster.some((entry) => entry.userId !== input.userId && entry.role === 'owner')
  )
    return { allowed: false, refusal: { reason: 'last_owner' } };
  if (input.soleOwnedProjects.length)
    return {
      allowed: false,
      refusal: { reason: 'last_brain_owner', brains: input.soleOwnedProjects },
    };
  return { allowed: true };
}

export interface SoleBrainOwnerRefusal {
  readonly reason: 'sole_brain_owner';
  readonly brainCount: number;
}

export type SoleOwnedBrainsDecision =
  | { readonly kind: 'take_over'; readonly brains: readonly SoleOwnedBrain[] }
  | { readonly kind: 'refused'; readonly refusal: SoleBrainOwnerRefusal };

export function decideSoleOwnedBrains(input: {
  readonly soleOwned: readonly SoleOwnedBrain[];
  readonly canRemoveOwners: boolean;
}): SoleOwnedBrainsDecision {
  const brainCount = input.soleOwned.length;
  return input.canRemoveOwners || brainCount === 0
    ? { kind: 'take_over', brains: input.soleOwned }
    : { kind: 'refused', refusal: { reason: 'sole_brain_owner', brainCount } };
}
