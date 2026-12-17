import type { PublicApiClient, PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { MutationObserver, type QueryKey, useMutationState } from '@tanstack/react-query';
import { siteAddress } from '@/lib/app-route';
import { patchCachedReads } from '@/lib/data/cached-reads';
import {
  type KeptFailures,
  type PendingActionSource,
  requireReadAfterEveryOutcome,
  usePendingActionInputs,
} from '@/lib/data/pending-action-inputs';
import { accountQueryPrefix, queryClient } from '@/lib/data/query-client';
import { settingsKeys, workspaceReads } from '@/lib/data/settings-keys';
import type { readInvitationsForYou } from '@/lib/data/settings-reads';
import {
  type ClassifiedAnswerFailure,
  classifyInvitationAnswerFailure,
  type SeatFailure,
} from '@/lib/invitation-answer-failure';
import type { InvitationHoldUp } from '@/lib/invitation-hold-up';
import type { InvitationForYou, JoinRow } from '@/lib/invitations-for-you';
import { workspaceArrivalPath } from '@/lib/workspace-arrival';

export type InvitationAnswerFailure =
  | 'unusable'
  | 'membership-limit'
  | 'signed-out'
  | 'offline'
  | 'unavailable'
  | 'unconfirmed'
  | 'failed'
  | SeatFailure['reason']
  | InvitationHoldUp['reason'];

export type InvitationAnswerResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: InvitationAnswerFailure;
      readonly classified?: ClassifiedAnswerFailure;
    };

function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

interface AnswerFailure {
  readonly reason: InvitationAnswerFailure;
  readonly classified: ClassifiedAnswerFailure;
}

async function answerFailure(error: unknown, offlineBeforeCall: boolean): Promise<AnswerFailure> {
  const publicApi = await import('@inkeep/openknowledge-core/public-api');
  const classified = classifyInvitationAnswerFailure(
    publicApi,
    publicApi.classifyPublicApiError(error),
    offlineBeforeCall,
  );
  return { reason: inboxFailure(classified), classified };
}

function inboxFailure(failure: ClassifiedAnswerFailure): InvitationAnswerFailure {
  switch (failure.kind) {
    case 'offline':
    case 'signed-out':
    case 'unconfirmed':
    case 'failed':
      return failure.kind;
    case 'unavailable':
      return failure.seat?.reason ?? 'unavailable';
    case 'refused':
      switch (failure.refusal.kind) {
        case 'seat':
          return failure.refusal.seat.reason;
        case 'held':
          return failure.refusal.holdUp.reason;
        case 'unusable':
          return 'unusable';
        case 'membership-limit':
          return 'membership-limit';
        case 'answered':
        case 'unrecognized':
        case 'unexplained':
          return failure.status === 'conflict' ? 'failed' : 'unusable';
      }
  }
}

function invitationAnswerReads(accountId: string): readonly QueryKey[] {
  const keys = settingsKeys(accountId);
  return [keys.invitationsForYou(), keys.companyWorkspaces()];
}

function invalidate(queryKeys: readonly QueryKey[]): Promise<unknown> {
  return Promise.all(queryKeys.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
}

function readsAfterAnswer(accountId: string): readonly QueryKey[] {
  return [...invitationAnswerReads(accountId), ...workspaceReads(accountId)];
}

function refreshAfterAnswer(accountId: string): void {
  void invalidate(readsAfterAnswer(accountId));
}

const JOIN_KEPT_AFTER: KeptFailures<InvitationAnswerFailure> = { unconfirmed: true };

function readsAfterJoin(accountId: string): readonly QueryKey[] {
  return workspaceReads(accountId);
}

function readsAfterJoinFailure(
  accountId: string,
  reason: InvitationAnswerFailure,
): readonly QueryKey[] {
  if (reason === 'unusable') return readsAfterAnswer(accountId);
  return JOIN_KEPT_AFTER[reason] === true ? workspaceReads(accountId) : [];
}

async function refreshAfterJoin(
  accountId: string,
  workspaceId: string,
  invitationId: string,
): Promise<void> {
  await invalidate([...readsAfterJoin(accountId), settingsKeys(accountId).brains(workspaceId)]);
  await forgetAnsweredInvitation(accountId, invitationId);
  void invalidate(invitationAnswerReads(accountId));
}

export async function refreshAfterCompanyJoin(
  accountId: string,
  workspaceId: string,
): Promise<void> {
  const keys = settingsKeys(accountId);
  await invalidate([...readsAfterJoin(accountId), keys.brains(workspaceId)]);
  void invalidate([keys.companyWorkspaces()]);
}

export function refreshAfterJoinFailure(
  accountId: string,
  outcome: 'offer-gone' | 'may-have-joined',
): Promise<unknown> {
  return invalidate(
    outcome === 'offer-gone' ? readsAfterAnswer(accountId) : workspaceReads(accountId),
  );
}

type InvitationsForYou = Awaited<ReturnType<typeof readInvitationsForYou>>;
type JoinableWorkspaces = PublicApiOutputs['me']['joinableWorkspaces']['list'];

function withoutItems<TList extends { items: readonly unknown[]; totalCount?: number }>(
  listed: TList,
  keep: (item: TList['items'][number]) => boolean,
): TList {
  const items = listed.items.filter(keep);
  const removed = listed.items.length - items.length;
  return listed.totalCount === undefined
    ? { ...listed, items }
    : { ...listed, items, totalCount: Math.max(0, listed.totalCount - removed) };
}

export async function forgetRefusedJoinRow(accountId: string, row: JoinRow): Promise<void> {
  if (row.kind === 'invitation') await forgetAnsweredInvitation(accountId, row.invitation.id);
  else
    await patchCachedReads<JoinableWorkspaces>(
      queryClient,
      settingsKeys(accountId).companyWorkspaces(),
      (listed) => withoutItems(listed, (workspace) => workspace.id !== row.workspace.id),
    );
  void invalidate(invitationAnswerReads(accountId));
}

function forgetAnsweredInvitation(accountId: string, invitationId: string): Promise<void> {
  return patchCachedReads<InvitationsForYou>(
    queryClient,
    settingsKeys(accountId).invitationsForYou(),
    (listed) => withoutItems(listed, (invitation) => invitation.id !== invitationId),
  );
}

export type WorkspaceInvitationJoinResult =
  | { readonly ok: true; readonly href: string }
  | Extract<InvitationAnswerResult, { readonly ok: false }>;

export type JoinedInvitation = Pick<InvitationForYou, 'id' | 'workspaceId' | 'workspaceName'>;

export interface WorkspaceJoin extends JoinedInvitation {
  readonly sentOffline: boolean;
}

export class WorkspaceJoinError extends Error {
  override name = 'WorkspaceJoinError';
  readonly reason: InvitationAnswerFailure;
  readonly classified: ClassifiedAnswerFailure | undefined;
  constructor(reason: InvitationAnswerFailure, classified?: ClassifiedAnswerFailure) {
    super(`The workspace join ended ${reason}.`);
    this.reason = reason;
    this.classified = classified;
  }
}

function workspaceJoinKey(accountId: string): QueryKey {
  return ['ok-workspace-join', accountQueryPrefix(accountId)];
}

export function pendingWorkspaceJoins(
  accountId: string,
  workspacesRead: QueryKey,
): PendingActionSource<WorkspaceJoin> {
  requireReadAfterEveryOutcome('workspace join', workspacesRead, {
    afterSuccess: readsAfterJoin(accountId),
    keptAfter: JOIN_KEPT_AFTER,
    afterFailure: (reason) => readsAfterJoinFailure(accountId, reason),
  });
  return {
    mutationKey: workspaceJoinKey(accountId),
    readKey: workspacesRead,
    inputOf: (variables) => variables as WorkspaceJoin,
    keptAfterFailure: (error) =>
      error instanceof WorkspaceJoinError && JOIN_KEPT_AFTER[error.reason] === true,
  };
}

export function useWorkspacesBeingJoined(
  accountId: string | null,
  workspacesRead: QueryKey,
): readonly WorkspaceJoin[] {
  return usePendingActionInputs(
    accountId === null ? null : pendingWorkspaceJoins(accountId, workspacesRead),
  ).filter((join) => !join.sentOffline);
}

export function useWorkspaceJoinsInFlight(accountId: string): readonly WorkspaceJoin[] {
  return useMutationState({
    filters: { mutationKey: workspaceJoinKey(accountId), exact: true, status: 'pending' },
    select: (mutation) => mutation.state.variables as WorkspaceJoin,
  }).filter((join) => !join.sentOffline);
}

export function joinsNotYetListed(
  joining: readonly JoinedInvitation[],
  listedIds: readonly string[],
): readonly JoinedInvitation[] {
  const shown = new Map<string, JoinedInvitation>();
  for (const join of joining)
    if (!listedIds.includes(join.workspaceId)) shown.set(join.workspaceId, join);
  return [...shown.values()];
}

export function useSentOrJoinedWorkspaceJoins(accountId: string): readonly WorkspaceJoin[] {
  return useMutationState({
    filters: {
      mutationKey: workspaceJoinKey(accountId),
      exact: true,
      predicate: ({ state }) => state.status === 'pending' || state.status === 'success',
    },
    select: (mutation) => mutation.state.variables as WorkspaceJoin,
  });
}

async function sendWorkspaceJoin(api: PublicApiClient, accountId: string, join: WorkspaceJoin) {
  const observer = new MutationObserver(queryClient, {
    mutationKey: workspaceJoinKey(accountId),
    networkMode: 'offlineFirst',
    retry: false,
    mutationFn: async ({ id, sentOffline }: WorkspaceJoin) => {
      const accepted = await api.me.invitations
        .accept({ invitationId: id })
        .catch(async (error: unknown) => {
          const failure = await answerFailure(error, sentOffline);
          throw new WorkspaceJoinError(failure.reason, failure.classified);
        });
      if (accepted.kind !== 'workspace') {
        refreshAfterAnswer(accountId);
        throw new WorkspaceJoinError('failed');
      }
      return accepted;
    },
  });
  try {
    return await observer.mutate(join);
  } finally {
    observer.reset();
  }
}

export async function joinInvitedWorkspace(
  api: PublicApiClient,
  accountId: string,
  invitation: JoinedInvitation,
): Promise<WorkspaceInvitationJoinResult> {
  const { id, workspaceId, workspaceName } = invitation;
  const join = { id, workspaceId, workspaceName, sentOffline: isOffline() };
  try {
    const accepted = await sendWorkspaceJoin(api, accountId, join);
    await refreshAfterJoin(accountId, accepted.workspaceId, id);
    return { ok: true, href: workspaceArrivalPath(accepted.workspaceId, 'invited') };
  } catch (error) {
    if (!(error instanceof WorkspaceJoinError)) throw error;
    void invalidate(readsAfterJoinFailure(accountId, error.reason));
    return {
      ok: false,
      reason: error.reason,
      ...(error.classified === undefined ? {} : { classified: error.classified }),
    };
  }
}

export async function declineInvitationForYou(
  api: PublicApiClient,
  accountId: string,
  invitationId: string,
): Promise<InvitationAnswerResult> {
  const offlineBeforeCall = isOffline();
  try {
    await api.me.invitations.decline({ invitationId });
    await forgetAnsweredInvitation(accountId, invitationId);
    refreshAfterAnswer(accountId);
    return { ok: true };
  } catch (error) {
    const { reason, classified } = await answerFailure(error, offlineBeforeCall);
    if (reason === 'unusable') refreshAfterAnswer(accountId);
    return { ok: false, reason, classified };
  }
}

export type FileInvitationOpenResult =
  | { readonly ok: true; readonly address: string }
  | { readonly ok: false; readonly reason: InvitationAnswerFailure };

export async function acceptFileInvitationForYou(
  api: PublicApiClient,
  accountId: string,
  invitationId: string,
): Promise<FileInvitationOpenResult> {
  const offlineBeforeCall = isOffline();
  const refresh = () =>
    void queryClient.invalidateQueries({
      queryKey: settingsKeys(accountId).fileInvitationsForYou(),
    });
  try {
    const accepted = await api.me.invitations.accept({ invitationId });
    refresh();
    if (accepted.kind !== 'document') return { ok: false, reason: 'failed' };
    return { ok: true, address: siteAddress(accepted.url) };
  } catch (error) {
    const { reason } = await answerFailure(error, offlineBeforeCall);
    if (reason === 'unusable') refresh();
    return { ok: false, reason };
  }
}
