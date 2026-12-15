import {
  type BrainListingPageSchema,
  can,
  knownBrainAudience,
  readWorkspaceCapabilities,
  type WorkspacePageSchema,
  whyNot,
} from '@inkeep/openknowledge-core/public-api';
import {
  knownWorkspaceKind,
  type WorkspaceKind,
} from '@inkeep/openknowledge-core/public-api-values';
import type { z } from 'zod';
import type { WatchedCreation } from '@/components/launcher/creation-watch-state';
import { orderByRecent } from '@/lib/cloud-brain-catalog';
import { type WorkspaceAccess, workspaceAccessOf } from '@/settings/sections/billing-view';

type WorkspacePage = z.output<typeof WorkspacePageSchema>;
type BrainPage = z.output<typeof BrainListingPageSchema>;

type WorkspaceEntry = WorkspacePage['items'][number];

export function callerMembershipPending(
  capabilities: ReturnType<typeof readWorkspaceCapabilities>,
): boolean {
  return whyNot(capabilities, 'viewAdmin').includes('membership_pending');
}

export function pendingGeneralAccess(capabilities: ReturnType<typeof readWorkspaceCapabilities>) {
  if (!whyNot(capabilities, 'update').includes('membership_pending')) return null;
  if (can(capabilities, 'viewAdmin')) return 'admin-reader';
  return callerMembershipPending(capabilities) ? 'unresolved' : null;
}

export interface ShellWorkspace {
  readonly pendingGeneral?: ReturnType<typeof pendingGeneralAccess>;
  readonly workspaceId: string;
  readonly name: string;
  readonly alias: string;
  readonly createdAt: string;
  readonly kind?: WorkspaceKind;
  readonly plan?: WorkspaceEntry['plan'];
  readonly trial?: WorkspaceEntry['trial'];
  readonly billing?: WorkspaceEntry['billing'];
  readonly access?: WorkspaceAccess;
  readonly sharesName: boolean;
  readonly canManageBilling: boolean;
  readonly canUpdate: boolean;
  readonly canManageMembers: boolean;
}

type ShellBrainAvailability = 'ready' | 'setting-up' | 'setup-failed' | 'unavailable';

export interface ShellBrain {
  readonly brainId: string;
  readonly name: string;
  readonly description: string;
  readonly alias: string;
  readonly audience: 'team' | 'restricted' | null;
  readonly capabilities?: BrainPage['items'][number]['capabilities'];
  readonly availability: ShellBrainAvailability;
  readonly lastOpenedAt: string | null;
  readonly failedCreation?: WatchedCreation;
}

export type ShellBrainIdentity = Pick<ShellBrain, 'brainId'> | Pick<ShellBrain, 'alias'>;

export function matchesShellBrain(brain: ShellBrain, identity: ShellBrainIdentity | null): boolean {
  if (identity === null) return false;
  return 'brainId' in identity
    ? brain.brainId === identity.brainId
    : brain.alias === identity.alias;
}

export interface ListedShellWorkspace {
  readonly shell: ShellWorkspace;
  readonly entry: WorkspaceEntry;
}

export function shellWorkspaces(page: WorkspacePage): readonly ShellWorkspace[] {
  return listedShellWorkspaces(page).map(({ shell }) => shell);
}

export function listedShellWorkspaces(page: WorkspacePage): readonly ListedShellWorkspace[] {
  const nameCounts = new Map<string, number>();
  for (const workspace of page.items)
    nameCounts.set(workspace.name, (nameCounts.get(workspace.name) ?? 0) + 1);
  return page.items.map((workspace) => {
    const capabilities = readWorkspaceCapabilities(workspace.capabilities);
    return {
      entry: workspace,
      shell: {
        workspaceId: workspace.id,
        name: workspace.name,
        alias: workspace.alias,
        createdAt: workspace.createdAt,
        kind: knownWorkspaceKind(workspace.kind),
        plan: workspace.plan,
        trial: workspace.trial,
        billing: workspace.billing,
        access: workspaceAccessOf(workspace),
        sharesName: (nameCounts.get(workspace.name) ?? 0) > 1,
        canManageBilling: can(capabilities, 'manageBilling'),
        canUpdate: can(capabilities, 'update'),
        pendingGeneral: pendingGeneralAccess(capabilities),
        canManageMembers: can(capabilities, 'manageMembers'),
      },
    };
  });
}

export function opensFromList(brain: Pick<ShellBrain, 'availability'>): boolean {
  return brain.availability === 'ready' || brain.availability === 'setting-up';
}

type ListedBrainFields = Pick<
  BrainPage['items'][number],
  'id' | 'name' | 'description' | 'alias' | 'audience' | 'capabilities' | 'status' | 'lastOpenedAt'
>;

function availability(brain: ListedBrainFields): ShellBrainAvailability {
  if (brain.status === 'ready') return 'ready';
  if (brain.status === 'pending') return 'setting-up';
  return 'unavailable';
}

export function shellBrain(brain: ListedBrainFields): ShellBrain {
  return {
    brainId: brain.id,
    name: brain.name,
    description: brain.description,
    alias: brain.alias,
    audience: brain.audience === undefined ? null : (knownBrainAudience(brain.audience) ?? null),
    capabilities: brain.capabilities,
    availability: availability(brain),
    lastOpenedAt: brain.lastOpenedAt ?? null,
  };
}

export function shellBrains(page: Pick<BrainPage, 'items'>): readonly ShellBrain[] {
  return orderByRecent(page.items.map(shellBrain));
}

export function withFailedCreations(
  brains: readonly ShellBrain[],
  failed: readonly WatchedCreation[],
): readonly ShellBrain[] {
  const shown = failed.filter(
    (creation) =>
      !brains.some(
        (brain) => brain.alias === creation.alias && brain.availability !== 'setting-up',
      ),
  );
  if (shown.length === 0) return brains;
  return [
    ...shown.map(
      (creation): ShellBrain => ({
        brainId: `creation:${creation.brainId}`,
        name: creation.name,
        description: '',
        alias: creation.alias,
        audience: creation.audience,
        availability: 'setup-failed',
        lastOpenedAt: null,
        failedCreation: creation,
      }),
    ),
    ...brains.filter((brain) => !shown.some((creation) => creation.alias === brain.alias)),
  ];
}
