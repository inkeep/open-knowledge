import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import type { InvitationForYou, JoinRow } from '@/lib/invitations-for-you';
import {
  type InvitationAnswerFailure,
  joinInvitedWorkspace,
  refreshAfterCompanyJoin,
  refreshAfterJoinFailure,
} from '@/lib/invitations-for-you-actions';
import { workspaceArrivalPath } from '@/lib/workspace-arrival';
import { type JoinFailure, joinSetupWorkspace } from './setup-workspace';

export type JoinWorkspacesFailure =
  | { readonly kind: 'company'; readonly name: string; readonly cause: JoinFailure }
  | {
      readonly kind: 'invitation';
      readonly action: 'join' | 'decline';
      readonly invitation: InvitationForYou;
      readonly cause: InvitationAnswerFailure;
    };

export type JoinRowResult =
  | { readonly kind: 'joined'; readonly href: string; readonly membershipPending: boolean }
  | { readonly kind: 'signed-out' }
  | {
      readonly kind: 'failed';
      readonly failure: JoinWorkspacesFailure;
      readonly rowGone: boolean;
    };

export async function joinRow(
  api: PublicApiClient,
  accountId: string,
  row: JoinRow,
): Promise<JoinRowResult> {
  if (row.kind === 'company') {
    const { id, name } = row.workspace;
    const result = await joinSetupWorkspace(api, id);
    if (result.ok) {
      await refreshAfterCompanyJoin(accountId, id);
      return {
        kind: 'joined',
        href: workspaceArrivalPath(id, 'joined'),
        membershipPending: !result.membershipApplied,
      };
    }
    if (result.reason === 'signed-out') return { kind: 'signed-out' };
    if (result.reason === 'not-eligible') void refreshAfterJoinFailure(accountId, 'offer-gone');
    if (result.reason === 'unconfirmed')
      await refreshAfterJoinFailure(accountId, 'may-have-joined');
    return {
      kind: 'failed',
      failure: { kind: 'company', name, cause: result },
      rowGone: result.reason === 'not-eligible',
    };
  }
  const { invitation } = row;
  const result = await joinInvitedWorkspace(api, accountId, invitation);
  if (result.ok) return { kind: 'joined', href: result.href, membershipPending: false };
  if (result.reason === 'signed-out') return { kind: 'signed-out' };
  if (result.reason === 'unconfirmed') await refreshAfterJoinFailure(accountId, 'may-have-joined');
  return {
    kind: 'failed',
    failure: { kind: 'invitation', action: 'join', invitation, cause: result.reason },
    rowGone: result.reason === 'unusable',
  };
}
