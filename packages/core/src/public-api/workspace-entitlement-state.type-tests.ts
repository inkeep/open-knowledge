import { expectTypeOf } from 'vitest';
import type { BrainCapabilities } from './brain-permissions.ts';
import { brainRoleCapabilities } from './effective-brain-access.ts';
import {
  capabilitiesUnderWorkspaceAccess,
  type EntitlementLimitName,
  type READ_ONLY_CAPABILITIES,
  type WorkspaceEntitlementState,
} from './workspace-entitlement-state.ts';

expectTypeOf<EntitlementLimitName>().toEqualTypeOf<'documentStorage' | 'assetStorage'>();
expectTypeOf<keyof WorkspaceEntitlementState['limits']>().toEqualTypeOf<string>();

expectTypeOf<WorkspaceEntitlementState['access']>().toEqualTypeOf<{
  state: 'full' | 'read_only';
}>();

expectTypeOf<keyof typeof READ_ONLY_CAPABILITIES>().toEqualTypeOf<keyof BrainCapabilities>();

expectTypeOf(
  capabilitiesUnderWorkspaceAccess(brainRoleCapabilities('editor'), {
    state: 'read_only',
  }).canView,
).toEqualTypeOf<true>();
expectTypeOf(
  capabilitiesUnderWorkspaceAccess(brainRoleCapabilities('editor'), {
    state: 'read_only',
  }),
).toExtend<BrainCapabilities>();
