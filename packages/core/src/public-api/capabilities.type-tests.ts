import { expectTypeOf } from 'vitest';
import type { BrainCapabilities } from './brain-permissions.ts';
import type {
  BrainMemberCapabilityFacts,
  MemberCapabilityAction,
  MemberChange,
  WorkspaceMemberActionRules,
} from './capabilities.ts';

expectTypeOf<
  Pick<BrainMemberCapabilityFacts, 'roster' | 'member'> & {
    callerRole: 'owner';
    callerCapabilities: BrainCapabilities;
  }
>().not.toExtend<BrainMemberCapabilityFacts>();

expectTypeOf<MemberChange<string>['action']>().toEqualTypeOf<MemberCapabilityAction>();
expectTypeOf<
  Extract<MemberChange<'owner'>, { action: 'changeRole' }>['role']
>().toEqualTypeOf<'owner'>();

type ChangeRole = WorkspaceMemberActionRules<'changeRole'>;
type Remove = WorkspaceMemberActionRules<'remove'>;

expectTypeOf<Omit<ChangeRole, 'membershipChangePending'>>().not.toExtend<ChangeRole>();
expectTypeOf<Omit<ChangeRole, 'callerAuthority'>>().not.toExtend<ChangeRole>();
expectTypeOf<Omit<ChangeRole, 'ownerAuthority'>>().not.toExtend<ChangeRole>();
expectTypeOf<Omit<ChangeRole, 'removed'>>().not.toExtend<ChangeRole>();
expectTypeOf<Omit<ChangeRole, 'pendingAddition'>>().not.toExtend<ChangeRole>();
expectTypeOf<Omit<ChangeRole, 'newOwnerAuthority' | 'lastOwner' | 'self'>>().toExtend<ChangeRole>();

expectTypeOf<Omit<Remove, 'membershipChangePending'>>().not.toExtend<Remove>();
expectTypeOf<Omit<Remove, 'callerAuthority'>>().not.toExtend<Remove>();
expectTypeOf<Omit<Remove, 'ownerAuthority'>>().not.toExtend<Remove>();
expectTypeOf<Omit<Remove, 'removed'>>().not.toExtend<Remove>();
expectTypeOf<Omit<Remove, 'pendingAddition'>>().not.toExtend<Remove>();
expectTypeOf<Omit<Remove, 'newOwnerAuthority' | 'lastOwner' | 'self'>>().toExtend<Remove>();
