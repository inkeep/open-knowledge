import {
  BrainShareRoleSchema,
  CAUSES,
  type CloudBrain,
  type CompanyDomainRefusal,
  classifyPublicApiError,
  decodeRefusal,
  isRetryableCause,
  type ListedBrain,
  MemberInvitationRefusalSchema,
  type PublicApiOutputs,
  publicApiChangeMayHaveApplied,
  REASON,
  scopeNotFoundResource,
  WorkspaceSubscriptionCanceledSchema,
} from '@inkeep/openknowledge-core/public-api';
import {
  type MEMBER_ROLES,
  WORKSPACE_DELETION_LIMIT_REASON,
} from '@inkeep/openknowledge-core/public-api-values';
import type { QueryClient, QueryKey, UseMutationOptions } from '@tanstack/react-query';
import type { z } from 'zod';
import { shellBrainPath } from '@/lib/cloud-brain-path';
import type { KnownWorkspace as WorkspaceEntry } from '@/lib/data/settings-reads';
import { classifyInvitationEmail, type InvitationEmail } from '@/lib/invitation-email-state';
import { answeredUnknownServerFault } from '@/lib/public-api-failure';
import { classifyActionFailure } from './action-failure';
import {
  BrainActionError,
  type BrainActionFailure,
  brainOwnerAssignment,
  executeBrainAction,
} from './brain-actions';
import { patchCachedReads } from './cached-reads';
import { isPublicApiResourceMissing } from './public-api-resource';
import { accountQueryPrefix, serverReadsLanded } from './query-client';
import { forgetMentionPeople } from './resources/mention-people';
import { settingsAccessReads, type WorkspaceAction } from './settings-access';
import {
  type SettingsLayerScope,
  settingsKeyNamesDeletedResource,
  settingsKeys,
  settingsScopeKey,
  workspaceReads,
} from './settings-keys';
import {
  brainReadOptions,
  type readAllPages,
  readWorkspaces,
  workspaceListReadOptions,
} from './settings-reads';
import type { SettingsWriteClients } from './settings-write';
import {
  classifyWorkspaceActionFailure,
  type WorkspaceActionFailureBase,
  workspaceActionFailureRefresh,
} from './workspace-action-failure';
import {
  classifyLeaveRefusal,
  type HandedOver,
  type LeaveRefusalReason,
  type SoleOwnedBrain,
} from './workspace-leave';

type WorkspaceScope = SettingsLayerScope<'workspace'>;
type WorkspacePage = Awaited<ReturnType<typeof readWorkspaces>>;

type WorkspaceDeletionResult = {
  readonly remaining: readonly WorkspaceEntry[];
} & (
  | { readonly outcome: 'deleted' }
  | { readonly outcome: 'unavailable'; readonly subscriptionCanceled: boolean }
);

function workspaceDeletionCancellation(
  error: unknown,
): { readonly retryable: boolean } | undefined {
  const classified = classifyPublicApiError(error);
  if (classified.source !== 'api' || !classified.defined) return undefined;
  const parsed = WorkspaceSubscriptionCanceledSchema.loose().safeParse(classified.data);
  const cause = 'cause' in classified ? classified.cause : undefined;
  return parsed.success ? { retryable: isRetryableCause(cause) } : undefined;
}

async function workspaceListWithout(
  host: SettingsWriteClients,
  workspaceId: string,
): Promise<WorkspacePage | undefined> {
  let reread: WorkspacePage;
  try {
    reread = await readWorkspaces(host);
  } catch {
    return undefined;
  }
  if (
    reread.otherWorkspaces?.some(({ raw }) => typeof raw.id !== 'string' || raw.id === workspaceId)
  )
    return undefined;
  return reread.items.some((entry) => entry.id === workspaceId) ? undefined : reread;
}

export class WorkspaceDeletionSupersededError extends Error {
  override name = 'WorkspaceDeletionSupersededError';
}

type WorkspaceDeletionFailure =
  | { readonly kind: 'superseded' }
  | { readonly kind: 'unanswered' }
  | { readonly kind: 'name-changed'; readonly subscriptionCanceled: boolean }
  | { readonly kind: 'subscription-cancelled'; readonly retryable: boolean }
  | { readonly kind: 'internal' }
  | { readonly kind: 'deletion-limit' }
  | { readonly kind: 'billing-not-configured' }
  | { readonly kind: 'brain-access-blocked'; readonly subscriptionCanceled: boolean }
  | { readonly kind: 'busy' }
  | { readonly kind: 'unavailable-shortly' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'failed' };

export function classifyWorkspaceDeletionFailure(error: unknown): WorkspaceDeletionFailure {
  if (error instanceof WorkspaceDeletionSupersededError) return { kind: 'superseded' };
  const failure = classifyPublicApiError(error);
  if (failure.source !== 'api') return { kind: 'unanswered' };
  const cancellation = workspaceDeletionCancellation(error);
  const reason =
    failure.defined &&
    typeof failure.data === 'object' &&
    failure.data !== null &&
    'reason' in failure.data
      ? failure.data.reason
      : undefined;
  if (reason === REASON.brain_access_blocked)
    return { kind: 'brain-access-blocked', subscriptionCanceled: cancellation !== undefined };
  if (cancellation !== undefined)
    return failure.code === 'BAD_REQUEST'
      ? { kind: 'name-changed', subscriptionCanceled: true }
      : { kind: 'subscription-cancelled', retryable: cancellation.retryable };
  if (answeredUnknownServerFault(failure)) return { kind: 'unanswered' };
  if (failure.status === 500) return { kind: 'internal' };
  switch (failure.code) {
    case 'CONFLICT':
      if (reason === WORKSPACE_DELETION_LIMIT_REASON) return { kind: 'deletion-limit' };
      if (reason === REASON.billing_not_configured) return { kind: 'billing-not-configured' };
      return { kind: 'busy' };
    case 'SERVICE_UNAVAILABLE':
      return { kind: 'unavailable-shortly' };
    case 'FORBIDDEN':
      return { kind: 'refused' };
    case 'BAD_REQUEST':
      return { kind: 'name-changed', subscriptionCanceled: false };
    default:
      return { kind: 'failed' };
  }
}

export function workspaceDeletionKey(scope: WorkspaceScope): QueryKey {
  return ['ok-workspace-action', 'workspaces.delete', ...settingsScopeKey(scope)];
}

export function workspaceDeletionOptions(
  host: SettingsWriteClients,
  scope: WorkspaceScope,
  brainIds: readonly string[],
): UseMutationOptions<WorkspaceDeletionResult, Error, string> {
  const keys = settingsKeys(scope.accountId);
  return {
    mutationKey: workspaceDeletionKey(scope),
    networkMode: 'offlineFirst',
    retry: false,
    meta: {
      staleReads: workspaceReads(scope.accountId),
      failureReads: () => [...workspaceReads(scope.accountId), keys.brains(scope.workspaceId)],
    },
    mutationFn: async (confirmation, { client }) => {
      const listed = client.getQueryData<{ items: WorkspaceEntry[] }>(keys.workspaces());
      if (listed === undefined)
        throw new WorkspaceDeletionSupersededError('The workspace is no longer available.');
      let outcome: WorkspaceDeletionResult['outcome'] = 'deleted';
      let subscriptionCanceled = false;
      let reconciled: WorkspacePage | undefined;
      try {
        await host.accountApi.workspaces.delete({
          params: { workspaceId: scope.workspaceId },
          query: { confirmation },
        });
      } catch (error) {
        const failure = classifyPublicApiError(error);
        subscriptionCanceled = workspaceDeletionCancellation(error) !== undefined;
        if (isPublicApiResourceMissing(error)) {
          outcome = 'unavailable';
        } else {
          if (!publicApiChangeMayHaveApplied(failure)) throw error;
          reconciled = await workspaceListWithout(host, scope.workspaceId);
          if (reconciled === undefined) throw error;
          outcome = 'unavailable';
        }
      }
      const deletedBrains = new Set(brainIds);
      for (const [, brain] of client.getQueriesData<CloudBrain>({
        queryKey: keys.brainDetails(),
      }))
        if (brain?.workspaceId === scope.workspaceId) deletedBrains.add(brain.id);
      for (const [, page] of client.getQueriesData<{ readonly items: readonly ListedBrain[] }>({
        queryKey: keys.brainLists(),
      }))
        for (const brain of page?.items ?? [])
          if (brain.workspaceId === scope.workspaceId) deletedBrains.add(brain.id);
      const deletedQueries = {
        predicate: ({ queryKey }: { queryKey: QueryKey }) =>
          queryKey[0] === accountQueryPrefix(scope.accountId) &&
          settingsKeyNamesDeletedResource(queryKey, scope.workspaceId, deletedBrains),
      };
      await client.cancelQueries(deletedQueries);
      client.removeQueries(deletedQueries);
      await client.cancelQueries({ queryKey: keys.workspaces() });
      const current = client.getQueryData<{ items: WorkspaceEntry[] }>(keys.workspaces());
      const remaining = (reconciled ?? current ?? listed).items.filter(
        (entry) => entry.id !== scope.workspaceId,
      );
      if (current !== undefined)
        client.setQueryData(workspaceListReadOptions(host, scope).queryKey, {
          ...(reconciled ?? current),
          items: remaining,
          nextCursor: null,
        });
      return outcome === 'deleted'
        ? { remaining, outcome }
        : { remaining, outcome, subscriptionCanceled };
    },
  };
}

export type InvitedRole = (typeof MEMBER_ROLES)[number];

export type InvitedBrainRole = z.output<typeof BrainShareRoleSchema>;

const INVITED_BRAIN_ROLE_ORDER: Readonly<Record<InvitedBrainRole, number>> = {
  viewer: 0,
  editor: 1,
};

export const INVITED_BRAIN_ROLES: readonly InvitedBrainRole[] =
  BrainShareRoleSchema.options.toSorted(
    (a, b) => INVITED_BRAIN_ROLE_ORDER[a] - INVITED_BRAIN_ROLE_ORDER[b],
  );

export interface InvitedBrain {
  readonly brainId: string;
  readonly role: InvitedBrainRole;
}

export interface WorkspaceInvitationRequest {
  readonly email: string;
  readonly role: InvitedRole;
  readonly brains: readonly InvitedBrain[];
}

export interface SentInvitationTarget {
  readonly invitationId: string;
  readonly email: string;
}

const INVITATION_LIMIT_KINDS = [
  'workspace',
  'email',
  'inviter',
  'email_resends',
  'inviter_resends',
] as const;

type InvitationLimitKind = (typeof INVITATION_LIMIT_KINDS)[number];

function isInvitationLimitKind(limit: string): limit is InvitationLimitKind {
  return (INVITATION_LIMIT_KINDS as readonly string[]).includes(limit);
}

type WorkspaceActionRefusal =
  | { readonly kind: 'outside-company-domains' }
  | {
      readonly kind: 'limit';
      readonly limit: InvitationLimitKind;
      readonly maximum: number;
      readonly retryAt: string;
    }
  | { readonly kind: 'domain-refused'; readonly reason: CompanyDomainRefusal['reason'] }
  | { readonly kind: 'already-invited'; readonly invitationId: string | null }
  | { readonly kind: 'already-member' }
  | { readonly kind: 'invitation-answered' }
  | { readonly kind: 'brain-access-blocked' }
  | { readonly kind: 'sole-brain-owner'; readonly count: number }
  | { readonly kind: 'brain-unshareable' }
  | { readonly kind: 'gone' };

export type WorkspaceActionFailure = WorkspaceActionFailureBase | WorkspaceActionRefusal;

export class WorkspaceActionError extends Error {
  override name = 'WorkspaceActionError';
  readonly action: WorkspaceAction;
  readonly failure: WorkspaceActionFailure;

  constructor(action: WorkspaceAction, failure: WorkspaceActionFailure, cause: unknown) {
    super(`The ${action} action ended ${failure.kind}.`, { cause });
    this.action = action;
    this.failure = failure;
  }
}

export interface WorkspaceActionDefinition<
  TVariables,
  TAction extends WorkspaceAction = WorkspaceAction,
  TResult = unknown,
> {
  readonly action: TAction;
  readonly staleReads: (scope: WorkspaceScope) => readonly QueryKey[];
  readonly send: (
    host: SettingsWriteClients,
    scope: WorkspaceScope,
    variables: TVariables,
  ) => Promise<TResult>;
  readonly storeLanded?: (
    client: QueryClient,
    scope: WorkspaceScope,
    variables: TVariables,
  ) => Promise<void>;
}

export const invitationCreation: WorkspaceActionDefinition<
  WorkspaceInvitationRequest,
  'workspaces.invitations.create',
  InvitationEmail
> = {
  action: 'workspaces.invitations.create',
  staleReads: (scope) => invitationReads(scope),
  send: async (host, scope, { email, role, brains }) => {
    const created = await host.accountApi.workspaces.invitations.create({
      workspaceId: scope.workspaceId,
      kind: 'workspace',
      email,
      role,
      brains: [...brains],
    });
    return classifyInvitationEmail(created);
  },
};

export const invitationResend: WorkspaceActionDefinition<
  SentInvitationTarget,
  'workspaces.invitations.resend',
  InvitationEmail | { readonly kind: 'unknown' }
> = {
  action: 'workspaces.invitations.resend',
  staleReads: (scope) => invitationReads(scope),
  send: async (host, scope, { invitationId }) => {
    const resent = await host.accountApi.workspaces.invitations.resend({
      workspaceId: scope.workspaceId,
      invitationId,
    });
    return resent.kind === 'unknown' ? { kind: 'unknown' } : classifyInvitationEmail(resent);
  },
};

type ListedPages<TList extends { readonly items: readonly unknown[] }> = Awaited<
  ReturnType<typeof readAllPages<TList['items'][number]>>
>;

type InvitationListItem = PublicApiOutputs['workspaces']['invitations']['list']['items'][number];

function unlistInvitation<TList extends { readonly items: readonly InvitationListItem[] }>(
  client: QueryClient,
  queryKey: QueryKey,
  invitationId: string,
): Promise<void> {
  return patchCachedReads<ListedPages<TList>>(client, queryKey, (listed) => ({
    ...listed,
    items: listed.items.filter(
      (invitation) => invitation.kind === 'unknown' || invitation.id !== invitationId,
    ),
  }));
}

export const invitationRevocation: WorkspaceActionDefinition<
  SentInvitationTarget,
  'workspaces.invitations.delete'
> = {
  action: 'workspaces.invitations.delete',
  staleReads: (scope) => invitationReads(scope),
  send: (host, scope, { invitationId }) =>
    host.accountApi.workspaces.invitations.delete({
      workspaceId: scope.workspaceId,
      invitationId,
    }),
  storeLanded: async (client, scope, { invitationId }) => {
    for (const list of invitationLists(scope)) await list.unlist(client, invitationId);
  },
};

export interface MemberTarget {
  readonly userId: string;
  readonly name: string;
}

export type TakenOverBrains =
  PublicApiOutputs['workspaces']['members']['remove']['takenOverBrains'];

class WorkspaceMemberGoneError extends Error {
  override name = 'WorkspaceMemberGoneError';
}

async function readRemovalTarget(
  host: SettingsWriteClients,
  target: { readonly workspaceId: string; readonly userId: string },
): Promise<'removed' | 'present' | 'absent' | 'unread'> {
  try {
    const person = await host.accountApi.workspaces.members.get(target);
    return person.status === 'removed' ? 'removed' : 'present';
  } catch (error) {
    return scopeNotFoundResource(error) === 'member' ? 'absent' : 'unread';
  }
}

export const memberRemoval: WorkspaceActionDefinition<
  MemberTarget,
  'workspaces.members.remove',
  TakenOverBrains
> = {
  action: 'workspaces.members.remove',
  staleReads: (scope) => [membersRead(scope), rosterRead(scope), invitationsRead(scope)],
  send: async (host, scope, { userId }) => {
    const target = { workspaceId: scope.workspaceId, userId };
    try {
      const result = await host.accountApi.workspaces.members.remove(target);
      return result.takenOverBrains;
    } catch (error) {
      if (publicApiChangeMayHaveApplied(classifyPublicApiError(error))) {
        if ((await readRemovalTarget(host, target)) === 'removed') return [];
        throw error;
      }
      const resource = scopeNotFoundResource(error);
      if (
        resource === 'member' ||
        (resource === undefined &&
          isPublicApiResourceMissing(error) &&
          (await readRemovalTarget(host, target)) === 'absent')
      )
        throw new WorkspaceMemberGoneError('The person has no membership in this workspace.', {
          cause: error,
        });
      throw error;
    }
  },
  storeLanded: async (client, scope, { userId }) => {
    await listRemovedMember(client, scope, userId);
    forgetMentionPeople();
  },
};

type WorkspaceMemberPage = PublicApiOutputs['workspaces']['members']['list'];

async function listRemovedMember(
  client: QueryClient,
  scope: WorkspaceScope,
  userId: string,
): Promise<void> {
  const removedAt = new Date().toISOString();
  await patchCachedReads<WorkspaceMemberPage>(client, membersRead(scope), (listed) => ({
    ...listed,
    items: listed.items.filter((person) => person.user.id !== userId),
  }));
  await patchCachedReads<WorkspaceMemberPage>(client, rosterRead(scope), (listed) => ({
    ...listed,
    items: listed.items.map((person) =>
      person.user.id === userId && person.status === 'active'
        ? { ...person, status: 'removed' as const, removedAt, updatedAt: removedAt }
        : person,
    ),
  }));
}

export interface CompanyDomainRequest {
  readonly domain: string;
}

function companyAccessReads(scope: WorkspaceScope): QueryKey[] {
  return [
    settingsKeys(scope.accountId).workspaceCompanyDomains(scope.workspaceId),
    ...workspaceReads(scope.accountId),
  ];
}

export const companyDomainApproval: WorkspaceActionDefinition<CompanyDomainRequest> = {
  action: 'workspaces.companyDomains.approve',
  staleReads: companyAccessReads,
  send: (host, scope, { domain }) =>
    host.accountApi.workspaces.companyDomains.approve({ workspaceId: scope.workspaceId, domain }),
};

export const companyDomainRemoval: WorkspaceActionDefinition<CompanyDomainRequest> = {
  action: 'workspaces.companyDomains.remove',
  staleReads: (scope) => [...companyAccessReads(scope), invitationsRead(scope)],
  send: async (host, scope, { domain }) => {
    try {
      await host.accountApi.workspaces.companyDomains.remove({
        workspaceId: scope.workspaceId,
        domain,
      });
    } catch (error) {
      if (!isPublicApiResourceMissing(error) || scopeNotFoundResource(error) !== undefined)
        throw error;
    }
  },
};

function domainRefusalOf(data: unknown): WorkspaceActionRefusal | undefined {
  const refusal = CAUSES.COMPANY_DOMAIN_REFUSED.data.safeParse(data).data;
  return refusal === undefined
    ? undefined
    : { kind: 'domain-refused', reason: refusal.domainRefusal };
}

function conflictOf(data: unknown): WorkspaceActionRefusal | undefined {
  const refusal = decodeRefusal(data);
  if (
    refusal.reason === REASON.invitation_limit &&
    refusal.limit !== undefined &&
    isInvitationLimitKind(refusal.limit) &&
    refusal.maximum !== undefined
  )
    return {
      kind: 'limit',
      limit: refusal.limit,
      maximum: refusal.maximum,
      retryAt: refusal.retryAt,
    };
  if (refusal.reason === REASON.already_invited)
    return { kind: 'already-invited', invitationId: refusal.invitationId ?? null };
  if (refusal.reason === REASON.recipient_is_member) return { kind: 'already-member' };
  if (refusal.reason === REASON.invitation_answered) return { kind: 'invitation-answered' };
  if (refusal.reason === REASON.brain_access_blocked) return { kind: 'brain-access-blocked' };
  if (refusal.reason === REASON.sole_brain_owner)
    return { kind: 'sole-brain-owner', count: refusal.brainCount };
  return domainRefusalOf(data);
}

function memberRefusalOf(data: unknown): WorkspaceActionRefusal | undefined {
  return MemberInvitationRefusalSchema.safeParse(data).success
    ? { kind: 'outside-company-domains' }
    : undefined;
}

function refusesSharingABrain(error: unknown): boolean {
  const failure = classifyPublicApiError(error);
  return (
    (failure.cause === 'INSUFFICIENT_ROLE' || failure.cause === 'WORKSPACE_READ_ONLY') &&
    failure.data.permission !== undefined
  );
}

function failureOf(error: unknown): WorkspaceActionFailure {
  if (error instanceof WorkspaceMemberGoneError) return { kind: 'gone' };
  if (refusesSharingABrain(error)) return { kind: 'brain-unshareable' };
  return classifyWorkspaceActionFailure(error, (code, data) =>
    code === 'FORBIDDEN' ? memberRefusalOf(data) : conflictOf(data),
  );
}

function membersRead(scope: WorkspaceScope): QueryKey {
  return settingsKeys(scope.accountId).workspaceActiveMembers(scope.workspaceId);
}

function rosterRead(scope: WorkspaceScope): QueryKey {
  return settingsKeys(scope.accountId).workspaceRoster(scope.workspaceId);
}

function invitationsRead(scope: WorkspaceScope): QueryKey {
  return settingsKeys(scope.accountId).workspaceInvitations(scope.workspaceId);
}

interface InvitationList {
  readonly queryKey: QueryKey;
  readonly unlist: (client: QueryClient, invitationId: string) => Promise<void>;
}

function invitationList<TList extends { readonly items: readonly InvitationListItem[] }>(
  queryKey: QueryKey,
): InvitationList {
  return {
    queryKey,
    unlist: (client, invitationId) => unlistInvitation<TList>(client, queryKey, invitationId),
  };
}

function invitationLists(scope: WorkspaceScope): readonly InvitationList[] {
  const keys = settingsKeys(scope.accountId);
  return [
    invitationList<PublicApiOutputs['workspaces']['invitations']['list']>(invitationsRead(scope)),
    invitationList<PublicApiOutputs['workspaces']['invitations']['list']>(
      keys.workspaceSentInvitations(scope.workspaceId),
    ),
    invitationList<PublicApiOutputs['workspaces']['invitations']['list']>(
      keys.brainInvitationLists(),
    ),
  ];
}

function invitationReads(scope: WorkspaceScope): readonly QueryKey[] {
  return invitationLists(scope).map((list) => list.queryKey);
}

export function closesActionDialog(error: unknown): boolean {
  return (
    error instanceof WorkspaceActionError &&
    workspaceActionFailureRefresh(error.failure.kind) === 'access'
  );
}

function readsAfterFailure(
  scope: WorkspaceScope,
  definition: WorkspaceActionDefinition<never>,
  failure: WorkspaceActionFailure,
): readonly QueryKey[] {
  switch (workspaceActionFailureRefresh(failure.kind)) {
    case 'access':
      return settingsAccessReads(scope);
    case 'access-and-stale-reads':
      return [
        ...settingsAccessReads(scope),
        ...definition.staleReads(scope),
        ...(failure.kind === 'brain-unshareable'
          ? [settingsKeys(scope.accountId).brains(scope.workspaceId)]
          : []),
      ];
    case 'stale-reads':
      return definition.staleReads(scope);
    case null:
      return [];
  }
}

export function workspaceActionKey(
  definition: WorkspaceActionDefinition<never>,
  scope: WorkspaceScope,
): QueryKey {
  return ['ok-workspace-action', definition.action, ...settingsScopeKey(scope)];
}

export function workspaceActionOptions<TVariables, TResult>(
  host: SettingsWriteClients,
  definition: WorkspaceActionDefinition<TVariables, WorkspaceAction, TResult>,
  scope: WorkspaceScope,
): UseMutationOptions<TResult, Error, TVariables> {
  return {
    mutationKey: workspaceActionKey(definition, scope),
    networkMode: 'offlineFirst',
    retry: false,
    meta: {
      staleReads: definition.staleReads(scope),
      failureReads: (error) =>
        error instanceof WorkspaceActionError
          ? readsAfterFailure(scope, definition, error.failure)
          : [],
    },
    mutationFn: async (variables, { client }) => {
      let result: TResult;
      try {
        result = await definition.send(host, scope, variables);
      } catch (error) {
        throw new WorkspaceActionError(definition.action, failureOf(error), error);
      }
      await definition.storeLanded?.(client, scope, variables);
      return result;
    },
  };
}

export interface BrainHandover extends SoleOwnedBrain {
  readonly owner: { readonly userId: string; readonly name: string };
}

export type SettledHandovers = HandedOver<BrainHandover>;

const NO_SETTLED_HANDOVERS: SettledHandovers = { resolved: [], granted: [] };

class BrainHandoverError extends Error {
  override name = 'BrainHandoverError';
  readonly handover: BrainHandover | null;
  readonly settled: SettledHandovers;

  constructor(handover: BrainHandover | null, settled: SettledHandovers, cause: unknown) {
    super('The workspace departure did not finish.', { cause });
    this.handover = handover;
    this.settled = { resolved: [...settled.resolved], granted: [...settled.granted] };
  }
}

export function settledWorkspaceHandovers(error: unknown): SettledHandovers {
  return error instanceof BrainHandoverError ? error.settled : NO_SETTLED_HANDOVERS;
}

export type WorkspaceLeaveFailure =
  | WorkspaceActionFailureBase
  | Exclude<LeaveRefusalReason, { readonly kind: 'unspecified' }>
  | {
      readonly kind: 'handover-failed';
      readonly handover: BrainHandover;
      readonly failure:
        | Exclude<BrainActionFailure, { readonly kind: 'superseded' | 'misaddressed' }>
        | { readonly kind: 'owner-ineligible' };
    };

export function workspaceLeaveFailure(error: unknown): WorkspaceLeaveFailure {
  if (error instanceof BrainHandoverError) {
    if (error.handover === null) return workspaceLeaveFailure(error.cause);
    const failure =
      error.cause instanceof BrainActionError
        ? error.cause.failure
        : classifyActionFailure(error.cause, 'read');
    if (failure.kind === 'superseded') return failure;
    return {
      kind: 'handover-failed',
      handover: error.handover,
      failure:
        failure.kind === 'misaddressed' ||
        (failure.kind === 'declined' && failure.refusal.reason === REASON.members_ineligible)
          ? { kind: 'owner-ineligible' }
          : failure,
    };
  }
  return classifyWorkspaceActionFailure<
    Exclude<LeaveRefusalReason, { readonly kind: 'unspecified' }>
  >(error, (code, data) => {
    if (code !== 'CONFLICT') return undefined;
    const refusal = classifyLeaveRefusal(data);
    return refusal.kind === 'unspecified' ? undefined : refusal;
  });
}

interface DepartureTiming {
  readonly handoverMs: number[];
  leaveMs?: number;
  rereadMs?: number;
  listUpdateMs?: number;
}

function elapsedSince(started: number): number {
  return Math.round(performance.now() - started);
}

function reportDepartureTiming(
  started: number,
  timing: DepartureTiming,
  failure: WorkspaceLeaveFailure['kind'] | undefined,
): void {
  console.info(
    JSON.stringify({
      event: 'workspace-leave-timing',
      outcome: failure === undefined ? 'left' : 'failed',
      ...(failure === undefined ? {} : { failure }),
      totalMs: elapsedSince(started),
      ...timing,
    }),
  );
}

function leaveMayHaveApplied(
  workspaceId: string,
  before: { readonly items: readonly WorkspaceEntry[] } | undefined,
  error: unknown,
): boolean {
  return (
    publicApiChangeMayHaveApplied(classifyPublicApiError(error)) &&
    before?.items.some((entry) => entry.id === workspaceId) === true
  );
}

export function workspaceLeaveOptions(
  host: SettingsWriteClients,
  scope: Pick<WorkspaceScope, 'accountId' | 'workspaceId'>,
): UseMutationOptions<readonly WorkspaceEntry[], Error, readonly BrainHandover[]> {
  const keys = settingsKeys(scope.accountId);
  const listKey = workspaceListReadOptions(host, scope).queryKey;
  const listReads = [...workspaceReads(scope.accountId), keys.brains(scope.workspaceId)];
  return {
    mutationKey: ['ok-workspace-action', 'workspaces.leave', scope.accountId, scope.workspaceId],
    networkMode: 'offlineFirst',
    retry: false,
    meta: {
      staleReads: listReads,
      reportFailure: (error) => {
        if (workspaceLeaveFailure(error).kind !== 'superseded')
          console.warn('[workspace-leave] departure did not finish', error);
      },
      failureReads: (error) => {
        const failure = workspaceLeaveFailure(error);
        if (
          failure.kind === 'last-owner' ||
          failure.kind === 'last-brain-owner' ||
          failure.kind === 'handover-failed'
        )
          return [...listReads, keys.workspaceActiveMembers(scope.workspaceId)];
        switch (workspaceActionFailureRefresh(failure.kind)) {
          case 'access':
          case 'access-and-stale-reads':
            return [
              ...listReads,
              keys.workspaceActiveMembers(scope.workspaceId),
              keys.workspaceRoster(scope.workspaceId),
            ];
          case 'stale-reads':
            return listReads;
          case null:
            return [];
        }
      },
    },
    mutationFn: async (handovers, { client }) => {
      const started = performance.now();
      const timing: DepartureTiming = { handoverMs: [] };
      const resolved: SettledHandovers['resolved'][number][] = [];
      const granted: BrainHandover[] = [];
      const settled: SettledHandovers = { resolved, granted };
      try {
        for (const handover of handovers) {
          const brainScope = {
            ...scope,
            layer: 'project' as const,
            brainId: handover.brainId,
            brainPath: shellBrainPath(scope.workspaceId, handover.brainId),
          };
          const handoverStarted = performance.now();
          try {
            await client.query(brainReadOptions(host, brainScope));
            const chosenIsOwner = await executeBrainAction(
              client,
              host,
              brainOwnerAssignment,
              brainScope,
              { owner: handover.owner.userId, leaver: scope.accountId },
            );
            resolved.push({ ...handover, at: serverReadsLanded() });
            if (chosenIsOwner === true) granted.push(handover);
          } catch (cause) {
            throw new BrainHandoverError(handover, settled, cause);
          } finally {
            timing.handoverMs.push(elapsedSince(handoverStarted));
          }
        }
        const before = client.getQueryData(listKey);
        let reread: WorkspacePage | undefined;
        const leaveStarted = performance.now();
        try {
          await host.accountApi.workspaces.leave({ workspaceId: scope.workspaceId });
          timing.leaveMs = elapsedSince(leaveStarted);
        } catch (error) {
          timing.leaveMs = elapsedSince(leaveStarted);
          if (leaveMayHaveApplied(scope.workspaceId, before, error)) {
            const rereadStarted = performance.now();
            reread = await workspaceListWithout(host, scope.workspaceId);
            timing.rereadMs = elapsedSince(rereadStarted);
          }
          if (reread === undefined) throw new BrainHandoverError(null, settled, error);
        }
        const listUpdateStarted = performance.now();
        await client.cancelQueries({ queryKey: listKey });
        const listed = client.getQueryData(listKey);
        const remaining = ((reread ?? listed)?.items ?? []).filter(
          (entry) => entry.id !== scope.workspaceId,
        );
        if (listed !== undefined)
          client.setQueryData(listKey, {
            ...(reread ?? listed),
            items: remaining,
            nextCursor: null,
          });
        timing.listUpdateMs = elapsedSince(listUpdateStarted);
        reportDepartureTiming(started, timing, undefined);
        return remaining;
      } catch (error) {
        reportDepartureTiming(started, timing, workspaceLeaveFailure(error).kind);
        throw error;
      }
    },
  };
}
