import {
  brainCapabilities,
  type PublicApiOutputs,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';

export function cloudBrainAnswer(brain: {
  readonly brainId: string;
  readonly workspaceId: string;
  readonly alias: string;
}): PublicApiOutputs['brains']['get'] {
  return {
    id: brain.brainId,
    kind: 'cloud',
    audience: 'team',
    name: brain.alias,
    description: '',
    status: 'ready',
    origin: null,
    url: null,
    collabUrl: null,
    createdAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-10-02T10:30:00.000Z',
    ...brain,
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
    lastOpenedAt: null,
    owners: [],
  };
}

export function cloudWorkspaceListAnswer(
  workspaces: readonly { readonly workspaceId: string; readonly alias: string }[],
): PublicApiOutputs['workspaces']['list'] {
  return {
    items: workspaces.map((workspace) => ({
      id: workspace.workspaceId,
      name: workspace.alias,
      description: '',
      role: 'member',
      kind: 'team',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
      plan: TEAMS_PRO_PLAN,
      trial: null,
      billing: null,
      basePlanId: null,
      capabilities: {
        ...workspaceCapabilities(
          workspaceCapabilityInputs({
            workspaceKind: 'team',
            callerEmailDomainApproved: true,
            permissions: { membership: 'applied', granted: new Set() },
          }),
        ).capabilities,
        leave: { allowed: true, reasons: [] },
      },
      ...workspace,
    })),
    nextCursor: null,
  };
}
