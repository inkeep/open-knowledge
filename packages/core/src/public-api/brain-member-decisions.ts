import type { BrainActionPermission, BrainRole } from './brain-permissions.ts';

export interface BrainAssignment {
  readonly userId: string;
  readonly role: BrainRole;
}

export type BrainOwnership = 'owned' | 'ownerless';

export function brainOwnership(assignments: readonly BrainAssignment[]): BrainOwnership {
  return assignments.some((entry) => entry.role === 'owner') ? 'owned' : 'ownerless';
}

export function losesLastBrainOwner(
  before: readonly BrainAssignment[],
  after: readonly BrainAssignment[],
): boolean {
  return brainOwnership(before) === 'owned' && brainOwnership(after) === 'ownerless';
}

export type BrainMemberChange =
  | { readonly kind: 'update'; readonly role: BrainRole }
  | { readonly kind: 'remove' };

export type BrainMemberChangePermission = Extract<
  BrainActionPermission,
  'can_share' | 'can_manage_owners'
>;

export function brainMemberChangePermission(
  held: BrainRole | undefined,
  change: BrainMemberChange,
): BrainMemberChangePermission {
  return held === 'owner' || (change.kind === 'update' && change.role === 'owner')
    ? 'can_manage_owners'
    : 'can_share';
}
