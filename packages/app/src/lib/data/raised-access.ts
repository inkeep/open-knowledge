import {
  type BrainAudience,
  type BrainCapabilityList,
  effectiveBrainAccess,
  type OpenEnum,
  readBrainCapabilities,
  whyNot,
} from '@inkeep/openknowledge-core/public-api';
import type { BrainRole } from '@inkeep/openknowledge-core/public-api/brain-permissions';

export function everyoneInWorkspaceEdits(
  audience: BrainAudience,
  capabilities: BrainCapabilityList | undefined,
): boolean {
  const unnamedMember = effectiveBrainAccess({
    named: undefined,
    audience,
    fullMember: true,
    workspaceReadOnly:
      capabilities !== undefined &&
      whyNot(readBrainCapabilities(capabilities), 'edit').includes('workspace_read_only'),
  });
  return unnamedMember.kind === 'role' && unnamedMember.capabilities.canEdit;
}

export function isRaisedRole(role: OpenEnum<BrainRole>, workspaceEdits: boolean): boolean {
  return workspaceEdits && role === 'viewer';
}

export function shownRole(role: OpenEnum<BrainRole>, workspaceEdits: boolean): OpenEnum<BrainRole> {
  return isRaisedRole(role, workspaceEdits) ? 'editor' : role;
}
