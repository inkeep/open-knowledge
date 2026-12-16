import type { PublicApiOutputs, UnknownVariant } from '@inkeep/openknowledge-core/public-api';

export interface DeviceChecklistFacts {
  readonly brainCount: number | null;
  readonly brainOpen: boolean;
  readonly openBrainFiles: number | null;
}

export function deviceChecklistStarts({
  brainCount,
  brainOpen,
  openBrainFiles,
}: DeviceChecklistFacts): boolean {
  if (brainCount === null) return false;
  return brainOpen ? brainCount <= 1 && openBrainFiles === 0 : brainCount === 0;
}

export interface ChecklistSteps {
  readonly brain: boolean;
  readonly file: boolean;
  readonly invited: boolean | null;
  readonly usedAgents: boolean;
}

export function checklistProgress({ brain, file, invited, usedAgents }: ChecklistSteps): {
  readonly done: number;
  readonly total: number;
} {
  const shown = invited === null ? [brain, file, usedAgents] : [brain, file, invited, usedAgents];
  return { done: shown.filter((complete) => complete).length, total: shown.length };
}

type KnownInvitation = Exclude<
  PublicApiOutputs['workspaces']['invitations']['list']['items'][number],
  UnknownVariant
>;

export interface InviteFacts {
  readonly you: string;
  readonly members: readonly { readonly user: { readonly userId: string } }[];
  readonly invitations: readonly (
    | Pick<KnownInvitation, 'kind' | 'status'>
    | Pick<UnknownVariant, 'kind'>
  )[];
}

export function someoneInvited({ you, members, invitations }: InviteFacts): boolean {
  return (
    members.some(({ user }) => user.userId !== you) ||
    invitations.some(
      (invitation) => invitation.kind === 'workspace' && invitation.status === 'pending',
    )
  );
}
