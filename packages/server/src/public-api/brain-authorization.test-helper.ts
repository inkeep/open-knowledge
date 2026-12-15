import {
  type BrainLimitStatuses,
  type BrainRole,
  brainRoleCapabilities,
  WITHIN_EVERY_LIMIT,
} from '@inkeep/openknowledge-core/public-api';

export function brainAuthorization(
  role: BrainRole,
  facts: { readonly workspaceReadOnly?: boolean; readonly limits?: BrainLimitStatuses } = {},
) {
  return async () => ({
    decision: {
      allowed: true as const,
      scope: 'project' as const,
      role,
      authorizationRevision: '1',
      capabilities: { ...brainRoleCapabilities(role), canView: true as const },
    },
    workspaceReadOnly: facts.workspaceReadOnly ?? false,
    limits: facts.limits ?? WITHIN_EVERY_LIMIT,
    assertCurrent() {},
  });
}
