import {
  type BrainAudience,
  type BrainCapabilities,
  type BrainRole,
  brainCapabilitiesFrom,
  brainRoleGrants,
} from './brain-permissions.ts';
import { capabilitiesUnderWorkspaceAccess } from './workspace-entitlement-state.ts';

export type EffectiveBrainAccess =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'role';
      readonly role: BrainRole;
      readonly source: 'named' | 'team';
      readonly capabilities: BrainCapabilities;
    };

export interface EffectiveBrainAccessInputs {
  readonly named: BrainRole | undefined;
  readonly audience: BrainAudience;
  readonly fullMember: boolean;
  readonly workspaceReadOnly: boolean;
}

const NO_BRAIN_ACCESS: EffectiveBrainAccess = Object.freeze({ kind: 'none' });

export function brainRoleCapabilities(
  role: BrainRole,
): BrainCapabilities & { readonly canView: true } {
  return {
    ...brainCapabilitiesFrom((_, action) => brainRoleGrants(role, action)),
    canView: true,
  };
}

export function effectiveBrainAccess({
  named,
  audience,
  fullMember,
  workspaceReadOnly,
}: EffectiveBrainAccessInputs): EffectiveBrainAccess {
  if (!fullMember) return NO_BRAIN_ACCESS;
  const inherits = audience === 'team';
  const role = named === 'owner' ? 'owner' : inherits ? 'editor' : named;
  if (role === undefined) return NO_BRAIN_ACCESS;
  const source = inherits && role !== 'owner' ? 'team' : 'named';
  const capabilities = brainRoleCapabilities(role);
  if (!workspaceReadOnly) return { kind: 'role', role, source, capabilities };
  return {
    kind: 'role',
    role,
    source,
    capabilities: capabilitiesUnderWorkspaceAccess(capabilities, { state: 'read_only' }),
  };
}
