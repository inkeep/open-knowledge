import type { BrainAudience, BrainSortField } from '@inkeep/openknowledge-core/public-api';
import type { QueryKey } from '@tanstack/react-query';
import { operationQueryKey } from '@/lib/data/operation-key';
import { accountQueryPrefix } from '@/lib/data/query-client';
import {
  FILE_INVITATIONS_FOR_YOU_LIMIT,
  INVITATIONS_FOR_YOU_LIMIT,
} from '@/lib/invitations-for-you';

export const OLDEST_WORKSPACES_FIRST = { sortOrder: 'asc' } as const;

export type BrainBytesSort = Extract<BrainSortField, 'size' | 'documentStorage' | 'assetStorage'>;

export type SettingsScope =
  | { readonly layer: 'account'; readonly accountId: string }
  | { readonly layer: 'workspace'; readonly accountId: string; readonly workspaceId: string }
  | {
      readonly layer: 'project';
      readonly accountId: string;
      readonly workspaceId: string;
      readonly brainId: string;
      readonly brainPath: string;
    };

export type SettingsLayerScope<TLayer extends SettingsScope['layer']> = Extract<
  SettingsScope,
  { readonly layer: TLayer }
>;

export function readKey(accountId: string, path: readonly string[], input?: unknown): QueryKey {
  return operationQueryKey(path, input, accountQueryPrefix(accountId));
}

export function signedInAccountKey(accountId: string): QueryKey {
  return readKey(accountId, ['me', 'get']);
}

export function settingsKeys(accountId: string) {
  return {
    sessions: () => readKey(accountId, ['me', 'sessions', 'list']),
    workspaces: () => readKey(accountId, ['workspaces', 'list'], {}),
    workspaceDetails: () => readKey(accountId, ['workspaces', 'get']),
    workspace: (workspaceId: string) => readKey(accountId, ['workspaces', 'get'], { workspaceId }),
    workspaceUsage: (workspaceId: string) =>
      readKey(accountId, ['workspaces', 'get'], { workspaceId, includeUsage: true }),
    brains: (workspaceId: string) => readKey(accountId, ['brains', 'list'], { workspaceId }),
    workspaceBrainUsage: (workspaceId: string) =>
      readKey(accountId, ['brains', 'list'], { workspaceId, includeUsage: true }),
    lastOpenedReadyBrain: (workspaceId: string) =>
      readKey(accountId, ['brains', 'list'], {
        workspaceId,
        sortBy: 'lastOpenedAt',
        sortOrder: 'desc',
        limit: 1,
        until: 'ready-or-never-opened',
      }),
    largestBrains: (workspaceId: string, sortBy: BrainBytesSort = 'size') =>
      readKey(accountId, ['brains', 'list'], {
        workspaceId,
        includeUsage: true,
        sortBy,
        sortOrder: 'desc',
      }),
    workspaceMemberLists: () => readKey(accountId, ['workspaces', 'members', 'list']),
    brainMemberLists: () => readKey(accountId, ['members', 'list']),
    workspaceBrainUsageLists: () => readKey(accountId, ['brains', 'list'], { includeUsage: true }),
    workspaceActiveMembers: (workspaceId: string) =>
      readKey(accountId, ['workspaces', 'members', 'list'], { workspaceId, status: 'active' }),
    workspaceRoster: (workspaceId: string) =>
      readKey(accountId, ['workspaces', 'members', 'list'], { workspaceId, status: 'all' }),
    workspaceInvitations: (workspaceId: string) =>
      readKey(accountId, ['workspaces', 'invitations', 'list'], { workspaceId }),
    workspaceSentInvitations: (workspaceId: string) =>
      readKey(accountId, ['workspaces', 'invitations', 'list'], {
        workspaceId,
        sender: 'me',
        status: 'pending',
      }),
    brainInvitationLists: () => readKey(accountId, ['brains', 'invitations', 'list']),
    brainInvitations: (brainId: string) =>
      readKey(accountId, ['brains', 'invitations', 'list'], { brainId }),
    workspaceCompanyDomains: (workspaceId: string) =>
      readKey(accountId, ['workspaces', 'companyDomains', 'list'], { workspaceId }),
    brainLists: () => readKey(accountId, ['brains', 'list']),
    brainDetails: () => readKey(accountId, ['brains', 'get']),
    brainMembers: (brainId: string) => readKey(accountId, ['members', 'list'], { brainId }),
    brainSitePages: (brainId: string) =>
      readKey(accountId, ['brains', 'site', 'pages', 'list'], { brainId }),
    brainAudience: (brainId: string) =>
      readKey(accountId, ['brains', 'audience', 'get'], { brainId }),
    brain: (brainId: string) => readKey(accountId, ['brains', 'get'], { brainId }),
    brainTransferPreviews: () => readKey(accountId, ['brains', 'transfers', 'preview']),
    brainTransferPreview: (brainId: string, targetWorkspaceId: string, audience: BrainAudience) =>
      readKey(accountId, ['brains', 'transfers', 'preview'], {
        brainId,
        targetWorkspaceId,
        audience,
      }),
    brainUsage: (brainId: string) =>
      readKey(accountId, ['brains', 'get'], { brainId, includeUsage: true }),
    planOffers: () => readKey(accountId, ['plans', 'list'], {}),
    plan: (planId: string) => readKey(accountId, ['plans', 'get'], { planId }),
    invitationsForYou: () =>
      readKey(accountId, ['invitations', 'list'], {
        kind: 'workspace',
        limit: INVITATIONS_FOR_YOU_LIMIT,
        includeTotalCount: true,
      }),
    fileInvitationsForYou: () =>
      readKey(accountId, ['me', 'invitations', 'list'], {
        kind: 'document',
        limit: FILE_INVITATIONS_FOR_YOU_LIMIT,
      }),
    companyWorkspaces: () => readKey(accountId, ['me', 'joinableWorkspaces', 'list'], {}),
  };
}

export function workspaceReads(accountId: string): readonly QueryKey[] {
  const keys = settingsKeys(accountId);
  return [keys.workspaces(), keys.workspaceDetails()];
}

export function settingsKeyNamesDeletedResource(
  key: QueryKey,
  workspaceId: string,
  brainIds: ReadonlySet<string>,
): boolean {
  if (
    key.includes(workspaceId) ||
    key.some((part) => typeof part === 'string' && brainIds.has(part))
  )
    return true;
  const options = key[2];
  if (typeof options !== 'object' || options === null || !('input' in options)) return false;
  const input = options.input;
  if (typeof input !== 'object' || input === null) return false;
  return (
    ('workspaceId' in input && input.workspaceId === workspaceId) ||
    ('brainId' in input && typeof input.brainId === 'string' && brainIds.has(input.brainId))
  );
}

export function settingsScopeKey(scope: SettingsScope): QueryKey {
  switch (scope.layer) {
    case 'account':
      return [accountQueryPrefix(scope.accountId)];
    case 'workspace':
      return [accountQueryPrefix(scope.accountId), scope.workspaceId];
    case 'project':
      return [accountQueryPrefix(scope.accountId), scope.workspaceId, scope.brainId];
  }
}
