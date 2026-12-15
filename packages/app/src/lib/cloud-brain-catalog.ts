import {
  blockedOnlyBy,
  can,
  readWorkspaceCapabilities,
  type WorkspacePageSchema,
  whyNot,
} from '@inkeep/openknowledge-core/public-api';
import type { z } from 'zod';
import { compareTimes } from '@/lib/time';

type WorkspacePage = z.output<typeof WorkspacePageSchema>;
type ApiWorkspace = WorkspacePage['items'][number];

export interface CatalogWorkspace {
  readonly workspaceId: string;
  readonly name: string;
  readonly alias: string;
  readonly kind: ApiWorkspace['kind'];
  readonly canCreateBrains: boolean;
  readonly atBrainLimit: boolean;
  readonly canInviteMembers: boolean;
  readonly canManageMembers: boolean;
  readonly canManageBilling: boolean;
  readonly canDelete: boolean;
  readonly plan: ApiWorkspace['plan'];
  readonly billing: ApiWorkspace['billing'];
  readonly lastOpenedAt: string | null;
}

export function billingOffered(workspace: Pick<CatalogWorkspace, 'canManageBilling'>): boolean {
  return workspace.canManageBilling;
}

export function inviteOffered(
  workspace: Pick<CatalogWorkspace, 'kind' | 'canInviteMembers'>,
): boolean {
  return workspace.kind === 'team' && workspace.canInviteMembers;
}

export function isUnauthorized(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'code' in error && error.code === 'UNAUTHORIZED'
  );
}

export function catalogBrainPath(workspaceAlias: string, brainAlias: string): string {
  return `/${encodeURIComponent(workspaceAlias)}/${encodeURIComponent(brainAlias)}/`;
}

export function orderByRecent<T extends { name: string; lastOpenedAt: string | null }>(
  items: readonly T[],
): T[] {
  const opened = items.filter((item) => item.lastOpenedAt !== null);
  const never = items.filter((item) => item.lastOpenedAt === null);
  return [
    ...opened.sort((a, b) => compareTimes(b.lastOpenedAt, a.lastOpenedAt)),
    ...never.sort((a, b) => a.name.localeCompare(b.name)),
  ];
}

type ListedWorkspace = Omit<CatalogWorkspace, 'lastOpenedAt'>;

export function catalogWorkspace(workspace: ApiWorkspace): ListedWorkspace {
  const capabilities = readWorkspaceCapabilities(workspace.capabilities);
  return {
    workspaceId: workspace.id,
    name: workspace.name,
    alias: workspace.alias,
    kind: workspace.kind,
    canCreateBrains: can(capabilities, 'createBrains'),
    atBrainLimit: blockedOnlyBy(whyNot(capabilities, 'createBrains'), 'plan_limit'),
    canInviteMembers: can(capabilities, 'inviteMembers'),
    canManageMembers: can(capabilities, 'manageMembers'),
    canManageBilling: can(capabilities, 'manageBilling'),
    canDelete: can(capabilities, 'delete'),
    plan: workspace.plan,
    billing: workspace.billing,
  };
}

export function homeWorkspace(
  workspaces: readonly CatalogWorkspace[],
  preferredWorkspaceId: string | null = null,
): CatalogWorkspace | undefined {
  const [lastUsed] = orderByRecent(workspaces);
  return (
    workspaces.find((workspace) => workspace.workspaceId === preferredWorkspaceId) ??
    (lastUsed?.lastOpenedAt === null ? undefined : lastUsed) ??
    workspaces.find((workspace) => workspace.canDelete) ??
    workspaces[0]
  );
}
