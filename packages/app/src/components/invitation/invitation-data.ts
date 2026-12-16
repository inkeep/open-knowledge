import type { PublicApiClient, PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { isUnauthorized } from '@/components/launcher/web-launcher-data';
import { SETUP_PATH, type SetupNotice } from '@/components/setup/setup-workspace';
import { siteAddress } from '@/lib/app-route';
import { endAccountSession } from '@/lib/data/resource';
import {
  type ClassifiedAnswerFailure,
  classifyInvitationAnswerFailure,
  type SeatFailure,
} from '@/lib/invitation-answer-failure';
import type { InvitationHoldUp } from '@/lib/invitation-hold-up';
import { msUntil } from '@/lib/time';
import { workspaceArrivalPath } from '@/lib/workspace-arrival';

type PublicInvitationPreview = PublicApiOutputs['invitations']['preview'];
type InvitationForYou = PublicApiOutputs['me']['invitations']['get'];
export type InvitationPreview = Extract<PublicInvitationPreview, { kind: 'workspace' }>;
type InvitationDetail = Extract<InvitationForYou, { kind: 'workspace' }>;
type SignedInAccount = PublicApiOutputs['me']['get'];
export type InvitationAccount = Pick<SignedInAccount, 'email' | 'image'>;
export type InvitationPerson = Pick<SignedInAccount, 'name'>;

export type InvitationEnding = 'expired' | 'canceled' | 'declined' | 'used' | 'removed' | 'unknown';

export type InvitationViewer = 'invitee' | 'other-account' | 'signed-out';

export type InvitationView =
  | { readonly kind: 'deactivated'; readonly account: SignedInAccount }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unavailable' }
  | {
      readonly kind: 'ended';
      readonly ending: InvitationEnding;
      readonly preview: InvitationPreview;
      readonly viewer: InvitationViewer;
    }
  | { readonly kind: 'signed-out'; readonly preview: InvitationPreview }
  | {
      readonly kind: 'wrong-account';
      readonly preview: InvitationPreview;
      readonly account: InvitationAccount;
    }
  | {
      readonly kind: 'already-joined';
      readonly workspaceId: string;
      readonly workspaceName: string;
    }
  | {
      readonly kind: 'pending';
      readonly preview: InvitationPreview;
      readonly detail: InvitationDetail;
      readonly account: InvitationAccount;
      readonly person: InvitationPerson | null;
    };

const INVITATION_PATH = /^\/invitations\/([^/]+)\/?$/;

export function invitationIdOf(pathname: string): string | null {
  const match = INVITATION_PATH.exec(pathname);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

function endingOf(
  status: string,
  expiresAt: string,
  now: number,
): Exclude<InvitationEnding, 'used' | 'removed'> | 'accepted' | null {
  if (status === 'accepted') return 'accepted';
  if (status === 'expired') return 'expired';
  if (status === 'pending') {
    const left = msUntil(expiresAt, now);
    return left !== null && left <= 0 ? 'expired' : null;
  }
  if (status === 'declined' || status === 'canceled') return status;
  return 'unknown';
}

export interface InvitationReads {
  readonly preview: PromiseSettledResult<PublicInvitationPreview>;
  readonly account: PromiseSettledResult<SignedInAccount>;
  readonly detail: PromiseSettledResult<InvitationForYou>;
  readonly workspaces: PromiseSettledResult<PublicApiOutputs['workspaces']['list']>;
}

function signedOutBy(account: InvitationReads['account']): boolean {
  return account.status === 'rejected' && isUnauthorized(account.reason);
}

function failedRead(read: PromiseRejectedResult): boolean {
  return errorCode(read.reason) !== 'NOT_FOUND' && !isUnauthorized(read.reason);
}

export function classifyInvitationView(reads: InvitationReads, now: number): InvitationView {
  const { preview: previewRead, account: accountRead, detail: detailRead, workspaces } = reads;
  if (accountRead.status === 'fulfilled' && accountRead.value.deactivatedAt !== null)
    return { kind: 'deactivated', account: accountRead.value };
  if (previewRead.status === 'rejected')
    return errorCode(previewRead.reason) === 'NOT_FOUND'
      ? { kind: 'not-found' }
      : { kind: 'unavailable' };
  const preview = previewRead.value;
  if (preview.kind === 'unknown') return { kind: 'unsupported' };
  if (preview.kind !== 'workspace') return { kind: 'not-found' };
  const signedOut = signedOutBy(accountRead);
  const account: InvitationAccount | null =
    accountRead.status === 'fulfilled'
      ? { email: accountRead.value.email, image: accountRead.value.image ?? null }
      : null;
  const previewEnding = endingOf(preview.status, preview.expiresAt, now);
  if (previewEnding !== null && previewEnding !== 'accepted') {
    const viewer: InvitationViewer = signedOut
      ? 'signed-out'
      : detailRead.status === 'fulfilled'
        ? 'invitee'
        : 'other-account';
    return { kind: 'ended', ending: previewEnding, preview, viewer };
  }
  if (signedOut) return { kind: 'signed-out', preview };
  if (accountRead.status === 'rejected' || account === null) return { kind: 'unavailable' };
  if (detailRead.status === 'rejected') {
    if (errorCode(detailRead.reason) === 'NOT_FOUND')
      return { kind: 'wrong-account', preview, account };
    if (isUnauthorized(detailRead.reason)) return { kind: 'signed-out', preview };
    return { kind: 'unavailable' };
  }
  const detail = detailRead.value;
  if (detail.kind === 'unknown') return { kind: 'unsupported' };
  if (detail.kind !== 'workspace') return { kind: 'not-found' };
  const ending = endingOf(detail.status, detail.expiresAt, now);
  if (ending === 'accepted') {
    if (detail.acceptedByYou && detail.member)
      return {
        kind: 'already-joined',
        workspaceId: detail.workspaceId,
        workspaceName: detail.workspaceName,
      };
    return {
      kind: 'ended',
      ending: detail.acceptedByYou ? 'removed' : 'used',
      preview,
      viewer: 'invitee',
    };
  }
  if (ending !== null) return { kind: 'ended', ending, preview, viewer: 'invitee' };
  const person = personAskedAbout({
    member: detail.member,
    workspaceCount: workspaces.status === 'fulfilled' ? workspaces.value.items.length : 0,
    name: accountRead.value.name,
  });
  return { kind: 'pending', preview, detail, account, person };
}

export function personAskedAbout({
  member,
  workspaceCount,
  name,
}: {
  readonly member: boolean;
  readonly workspaceCount: number;
  readonly name: string;
}): InvitationPerson | null {
  return member || workspaceCount > 0 ? null : { name };
}

function reportInvitationReads(reads: InvitationReads, view: InvitationView): void {
  if (view.kind === 'deactivated') return;
  const { preview, account, detail, workspaces } = reads;
  if (preview.status === 'rejected') {
    if (errorCode(preview.reason) !== 'NOT_FOUND')
      console.warn('[invitation] preview failed', preview.reason);
    return;
  }
  if (preview.value.kind !== 'workspace') return;
  if (signedOutBy(account)) endAccountSession();
  else if (account.status === 'rejected')
    console.warn('[invitation] account failed', account.reason);
  const detailWasNeeded =
    (view.kind === 'ended' && view.viewer !== 'signed-out') ||
    (view.kind === 'unavailable' && account.status === 'fulfilled');
  if (detailWasNeeded && detail.status === 'rejected' && failedRead(detail))
    console.warn('[invitation] invitation failed', detail.reason);
  if (view.kind === 'pending' && workspaces.status === 'rejected')
    console.warn('[invitation] workspaces you belong to unavailable', workspaces.reason);
}

export async function loadInvitation(
  api: PublicApiClient,
  invitationId: string,
  options: { signal: AbortSignal; now?: () => number },
): Promise<InvitationView> {
  const { signal } = options;
  const now = options.now ?? Date.now;
  const [preview, account, detail, workspaces] = await Promise.allSettled([
    api.invitations.preview({ invitationId }, { signal }),
    api.me.get(undefined, { signal }),
    api.me.invitations.get({ invitationId }, { signal }),
    api.workspaces.list({ limit: 1 }, { signal }),
  ]);
  signal.throwIfAborted();
  const reads = { preview, account, detail, workspaces };
  const view = classifyInvitationView(reads, now());
  reportInvitationReads(reads, view);
  return view;
}

export type InvitationRefusalAdvice = 'new-invitation' | 'contact-support';

export type InvitationActionFailure =
  | SeatFailure
  | InvitationHoldUp
  | { readonly reason: 'membership-limit' }
  | { readonly reason: 'refused'; readonly advice: InvitationRefusalAdvice }
  | { readonly reason: 'signed-out' }
  | { readonly reason: 'unavailable' }
  | { readonly reason: 'unknown' };

export type InvitationActionResult =
  | { readonly ok: true; readonly href: string }
  | ({ readonly ok: false } & InvitationActionFailure);

const DECLINED_NOTICE: SetupNotice = 'invitation-declined';

async function actionFailure(error: unknown): Promise<InvitationActionFailure> {
  const publicApi = await import('@inkeep/openknowledge-core/public-api');
  const classified = publicApi.classifyPublicApiError(error);
  console.warn('[invitation] action failed', classified.kind, error);
  const failure = classifyInvitationAnswerFailure(publicApi, classified, false);
  if (failure.kind === 'signed-out') endAccountSession();
  return pageFailure(failure);
}

export function pageFailure(failure: ClassifiedAnswerFailure): InvitationActionFailure {
  switch (failure.kind) {
    case 'signed-out':
      return { reason: 'signed-out' };
    case 'refused':
      if (failure.refusal.kind === 'seat') return failure.refusal.seat;
      if (failure.refusal.kind === 'held') return failure.refusal.holdUp;
      if (failure.refusal.kind === 'membership-limit') return { reason: 'membership-limit' };
      return {
        reason: 'refused',
        advice:
          failure.status === 'conflict' && failure.refusal.kind === 'unexplained'
            ? 'contact-support'
            : 'new-invitation',
      };
    case 'unavailable':
      return failure.seat ?? { reason: 'unavailable' };
    case 'unconfirmed':
      return { reason: 'unknown' };
    case 'offline':
    case 'failed':
      return { reason: 'unavailable' };
  }
}

export async function acceptInvitation(
  api: PublicApiClient,
  invitationId: string,
): Promise<InvitationActionResult> {
  try {
    const accepted = await api.me.invitations.accept({ invitationId });
    switch (accepted.kind) {
      case 'document':
        return { ok: true, href: siteAddress(accepted.url) };
      case 'workspace':
        return { ok: true, href: workspaceArrivalPath(accepted.workspaceId, 'invited') };
      case 'unknown':
        return { ok: false, reason: 'unknown' };
    }
  } catch (error) {
    return { ok: false, ...(await actionFailure(error)) };
  }
}

export async function afterDeclineHref(api: PublicApiClient): Promise<string> {
  const workspaces = await api.workspaces.list({ limit: 1 }).catch(() => null);
  return workspaces?.items.length === 0 ? `${SETUP_PATH}?notice=${DECLINED_NOTICE}` : '/';
}

export async function declineInvitation(
  api: PublicApiClient,
  invitationId: string,
): Promise<InvitationActionResult> {
  try {
    await api.me.invitations.decline({ invitationId });
  } catch (error) {
    return { ok: false, ...(await actionFailure(error)) };
  }
  return { ok: true, href: await afterDeclineHref(api) };
}

export interface InvitationAnswers {
  readonly accept: () => Promise<InvitationActionResult>;
  readonly decline: () => Promise<InvitationActionResult>;
}

export function invitationAnswers(api: PublicApiClient, invitationId: string): InvitationAnswers {
  return {
    accept: () => acceptInvitation(api, invitationId),
    decline: () => declineInvitation(api, invitationId),
  };
}
