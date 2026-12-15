import { type BrainAssignment, brainMemberChangePermission } from './brain-member-decisions.ts';
import type { BrainActionPermission, BrainRole } from './brain-permissions.ts';
import type { BrainAction } from './capabilities.ts';

export type BrainRoleAssignment = BrainAssignment;

export type BrainRoleMutation =
  | { kind: 'add'; members: readonly BrainRoleAssignment[] }
  | { kind: 'update'; userId: string; role: BrainRole }
  | { kind: 'remove'; userId: string }
  | { kind: 'leave'; userId: string };

export function brainRoleMutationPermission(
  current: readonly BrainRoleAssignment[],
  mutation: BrainRoleMutation,
): BrainActionPermission {
  const heldBy = (userId: string) => current.find((entry) => entry.userId === userId)?.role;
  switch (mutation.kind) {
    case 'leave':
      return 'can_view';
    case 'add':
      return mutation.members.some((entry) => entry.role === 'owner')
        ? 'can_manage_owners'
        : 'can_share';
    case 'update':
      return brainMemberChangePermission(heldBy(mutation.userId), {
        kind: 'update',
        role: mutation.role,
      });
    case 'remove':
      return brainMemberChangePermission(heldBy(mutation.userId), { kind: 'remove' });
  }
}

export function brainRoleMutationActions(
  current: readonly BrainRoleAssignment[],
  mutation: BrainRoleMutation,
): BrainAction[] {
  const managesOwners = brainRoleMutationPermission(current, mutation) === 'can_manage_owners';
  switch (mutation.kind) {
    case 'leave':
      return [];
    case 'add':
      return [
        ...(managesOwners ? (['manageOwners'] as const) : []),
        ...(mutation.members.some((entry) => entry.role !== 'owner') ? (['share'] as const) : []),
      ];
    case 'update':
    case 'remove':
      return [managesOwners ? 'manageOwners' : 'manageExistingAccess'];
  }
}
