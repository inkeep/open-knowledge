import {
  brainCapabilities,
  type EntitlementLimitName,
} from '@inkeep/openknowledge-core/public-api';
import type { BrainRole } from '@inkeep/openknowledge-core/public-api/brain-permissions';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { PrincipalSuccessSchema } from '@inkeep/openknowledge-core/schemas/api';

function reportedAccess(role: BrainRole, workspaceReadOnly: boolean) {
  return brainCapabilities({ kind: 'role', role, workspaceReadOnly });
}

export function brainPrincipalFor(role: BrainRole, id = `principal-${role}`): Principal {
  return PrincipalSuccessSchema.parse({
    id,
    displayName: `Person ${role}`,
    displayEmail: `${id}@example.test`,
    displayImage: null,
    display_name: `Person ${role}`,
    display_email: `${id}@example.test`,
    source: 'authenticated',
    createdAt: '2026-11-04T00:00:00.000Z',
    ...reportedAccess(role, false),
  });
}

export function brainPrincipalOverStorageLimit(
  role: BrainRole,
  over: EntitlementLimitName,
  id = `principal-over-${over}-${role}`,
): Principal {
  const limits = { documentStorage: 'within', assetStorage: 'within', [over]: 'over' } as const;
  return PrincipalSuccessSchema.parse({
    ...brainPrincipalFor(role, id),
    ...brainCapabilities({ kind: 'role', role, workspaceReadOnly: false, limits }),
  });
}

export function brainPrincipalInReadOnlyWorkspace(
  role: BrainRole,
  id = `principal-read-only-${role}`,
): Principal {
  return PrincipalSuccessSchema.parse({
    ...brainPrincipalFor(role, id),
    ...reportedAccess(role, true),
  });
}

export function accountAnswerFor(principal: Principal) {
  return {
    userId: principal.id,
    name: principal.displayName,
    email: principal.displayEmail,
    image: null,
    imageSource: null,
    createdAt: principal.createdAt,
    companyDomain: null,
    deactivatedAt: null,
  };
}

export function brainAnswerFor(brainId: string, access: Pick<Principal, 'capabilities'>) {
  return {
    id: brainId,
    kind: 'cloud' as const,
    workspaceId: 'workspace',
    audience: 'team' as const,
    name: 'Brain',
    alias: 'brain',
    description: '',
    status: 'ready' as const,
    origin: null,
    url: null,
    collabUrl: null,
    createdAt: '2026-11-04T00:00:00.000Z',
    updatedAt: '2026-11-04T00:00:00.000Z',
    capabilities: access.capabilities,
    lastOpenedAt: null,
    owners: [],
  };
}
