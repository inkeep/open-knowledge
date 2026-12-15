import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';

export const INVITATIONS_FOR_YOU_LIMIT = 100;

export const FILE_INVITATIONS_FOR_YOU_LIMIT = 50;

type ReceivedInvitation = PublicApiOutputs['me']['invitations']['list']['items'][number];

export type InvitationForYou = Extract<ReceivedInvitation, { readonly kind: 'workspace' }>;

export type FileInvitationForYou = Extract<ReceivedInvitation, { readonly kind: 'document' }>;

export function isWorkspaceInvitationForYou(
  invitation: ReceivedInvitation,
): invitation is InvitationForYou {
  return invitation.kind === 'workspace';
}

export function isFileInvitationForYou(
  invitation: ReceivedInvitation,
): invitation is FileInvitationForYou {
  return invitation.kind === 'document';
}

export type CompanyWorkspace =
  PublicApiOutputs['me']['joinableWorkspaces']['list']['items'][number];

export type JoinRow =
  | { readonly kind: 'invitation'; readonly invitation: InvitationForYou }
  | { readonly kind: 'company'; readonly workspace: CompanyWorkspace };

export function rowWorkspaceId(row: JoinRow): string {
  return row.kind === 'invitation' ? row.invitation.workspaceId : row.workspace.id;
}

export function rowName(row: JoinRow): string {
  return row.kind === 'invitation' ? row.invitation.workspaceName : row.workspace.name;
}

export interface InvitationsForYouSplit {
  readonly joinRows: readonly JoinRow[];
  readonly inboxRows: readonly InvitationForYou[];
}

export function splitInvitationsForYou(
  invitations: readonly InvitationForYou[],
  companyWorkspaces: readonly CompanyWorkspace[],
): InvitationsForYouSplit {
  const rows = new Map<string, JoinRow>();
  for (const invitation of invitations)
    if (!invitation.member && !rows.has(invitation.workspaceId))
      rows.set(invitation.workspaceId, { kind: 'invitation', invitation });
  for (const workspace of companyWorkspaces)
    if (!rows.has(workspace.id)) rows.set(workspace.id, { kind: 'company', workspace });
  return { joinRows: [...rows.values()], inboxRows: invitations };
}
