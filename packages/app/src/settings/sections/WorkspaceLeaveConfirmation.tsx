import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { BRAIN_ACCESS_BLOCKED_REASON } from '@inkeep/openknowledge-core/public-api-values';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { forgetGuestWorkspace } from '@/cloud-web/shared-files';
import { shellQueries } from '@/cloud-web/shell-data';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import { renderEntityName, renderEntityNameList } from '@/components/entity-name';
import { type ServerReadOrder, serverReadsLanded } from '@/lib/data/query-client';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import {
  settledWorkspaceHandovers,
  workspaceLeaveFailure,
  workspaceLeaveOptions,
} from '@/lib/data/workspace-actions';
import type { HandedOver, LeaveRefusalReason, SoleOwnedBrain } from '@/lib/data/workspace-leave';
import { namedMessage, type ProseMessage } from '@/lib/named-message';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';

type WorkspaceEntry = PublicApiOutputs['workspaces']['list']['items'][number];

export interface WorkspaceLeaveConfirmationProps {
  readonly host: SettingsWriteHost;
  readonly accountId: string;
  readonly workspace: Pick<WorkspaceEntry, 'id' | 'name'>;
  readonly guest?: boolean;
  readonly onRefusal?: (refusal: LeaveRefusalReason, at: ServerReadOrder) => void;
  readonly onHandedOver?: (handedOver: HandedOver) => void;
  readonly saved?: readonly SoleOwnedBrain[];
  readonly open: boolean;
  readonly close: () => void;
  readonly left: (remaining: readonly WorkspaceEntry[]) => void;
  readonly finalFocus: () => HTMLElement | null;
}

const NOTHING_SAVED: readonly SoleOwnedBrain[] = [];

export function useSavedOwnersNotice(saved: readonly SoleOwnedBrain[]) {
  const { i18n } = useLingui();
  if (saved.length === 0) return null;
  return renderLocalizedMessage(
    msg({ message: "New Owners were saved for {brains}. Closing this won't undo those changes." }),
    {
      brains: renderEntityNameList(
        saved.map((brain) => brain.name),
        i18n.locale,
      ),
    },
  );
}

export function useWorkspaceLeave({
  host,
  accountId,
  workspace,
  guest = false,
  onRefusal,
  onHandedOver,
  saved = NOTHING_SAVED,
  close,
  left,
}: Pick<
  WorkspaceLeaveConfirmationProps,
  | 'host'
  | 'accountId'
  | 'workspace'
  | 'guest'
  | 'close'
  | 'left'
  | 'onRefusal'
  | 'onHandedOver'
  | 'saved'
>) {
  const { t } = useLingui();
  const queryClient = useQueryClient();
  const savedNotice = useSavedOwnersNotice(saved);
  const name = workspace.name;
  const leave = useMutation({
    ...workspaceLeaveOptions(host, { accountId, workspaceId: workspace.id }),
    onError: (error) => {
      const handedOver = settledWorkspaceHandovers(error);
      if (handedOver.resolved.length > 0) onHandedOver?.(handedOver);
      const refusal = workspaceLeaveFailure(error);
      if (refusal.kind === 'last-brain-owner' || refusal.kind === 'last-owner')
        onRefusal?.(refusal, serverReadsLanded());
    },
    onSuccess: (remaining) => {
      if (guest) {
        forgetGuestWorkspace(accountId, workspace.id);
        void queryClient.invalidateQueries({
          queryKey: shellQueries(accountId).sharedFiles().queryKey,
        });
      }
      toast.show({
        title: renderLocalizedMessage(msg({ message: 'You left {name}' }), {
          name: renderEntityName(name),
        }),
        tone: 'success',
      });
      close();
      left(remaining);
    },
  });
  const handoverFailureMessage = (
    refusal: Extract<ReturnType<typeof workspaceLeaveFailure>, { kind: 'handover-failed' }>,
  ): ProseMessage | null => {
    const owner = refusal.handover.owner.name;
    const brain = refusal.handover.name;
    switch (refusal.failure.kind) {
      case 'refused':
      case 'hidden':
        return namedMessage(
          msg({ message: "Couldn't change the Owner of {brain}. Your access has changed." }),
          { brain },
        );
      case 'declined':
        if (refusal.failure.refusal.reason === BRAIN_ACCESS_BLOCKED_REASON)
          return t`Couldn't leave this workspace: access to one of your brains can't change until we fix a problem with it.`;
        return namedMessage(
          msg({
            message: "Couldn't make {owner} an Owner of {brain}. You haven't left. Try again.",
          }),
          { owner, brain },
        );
      case 'owner-ineligible':
        return namedMessage(
          msg({
            message: '{owner} can no longer become an Owner of {brain}. Choose someone else.',
          }),
          { owner, brain },
        );
      case 'unanswered':
      case 'unconfirmed':
        return namedMessage(
          msg({
            message:
              "It isn't clear whether {owner} became an Owner of {brain}. You haven't left. Reload the page to check.",
          }),
          { owner, brain },
        );
      case 'outdated':
      case 'busy':
      case 'failed':
        return namedMessage(
          msg({
            message: "Couldn't make {owner} an Owner of {brain}. You haven't left. Try again.",
          }),
          { owner, brain },
        );
    }
  };
  const failureMessage = (): ProseMessage | null => {
    if (!leave.isError) return null;
    const refusal = workspaceLeaveFailure(leave.error);
    switch (refusal.kind) {
      case 'superseded':
        return null;
      case 'workspace-unavailable':
        return t`This workspace is no longer available.`;
      case 'last-owner':
        return t`Couldn't leave this workspace. Make someone else an Owner first.`;
      case 'last-brain-owner': {
        const brains = refusal.brains.map((brain) => brain.name);
        return namedMessage(
          msg({
            message: "Couldn't leave this workspace. Make someone else an Owner of {brains} first.",
          }),
          { brains },
        );
      }
      case 'handover-failed':
        return handoverFailureMessage(refusal);
      case 'brain-access-blocked':
        return t`Couldn't leave this workspace: access to one of your brains can't change until we fix a problem with it.`;
      case 'refused':
        return t`Couldn't leave this workspace. Your access has changed.`;
      case 'unanswered':
        return t`It isn't clear whether you left this workspace. Reload the page to check.`;
      case 'busy':
      case 'invitation-unavailable':
      case 'failed':
        return namedMessage(msg({ message: "Couldn't leave {name}. Try again." }), { name });
    }
  };
  return { leave, failure: failureMessage, savedOwners: savedNotice };
}

export function WorkspaceLeaveConfirmation({
  host,
  accountId,
  workspace,
  guest = false,
  onRefusal,
  onHandedOver,
  saved,
  open,
  close,
  left,
  finalFocus,
}: WorkspaceLeaveConfirmationProps) {
  const { t } = useLingui();
  const name = workspace.name;
  const { leave, failure, savedOwners } = useWorkspaceLeave({
    host,
    accountId,
    workspace,
    guest,
    close,
    left,
    onRefusal,
    onHandedOver,
    saved,
  });
  return (
    <ConfirmationDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      title={renderLocalizedMessage(msg({ message: 'Leave {name}?' }), {
        name: renderEntityName(name),
      })}
      description={
        <>
          {guest
            ? t`You'll lose access to the files shared with you there.`
            : t`You'll lose access to everything in this workspace.`}
          {savedOwners === null ? null : (
            <>
              {' '}
              <span className="mt-2 block text-destructive">{savedOwners}</span>
            </>
          )}
        </>
      }
      action={t`Leave`}
      pendingAction={t`Leaving`}
      destructive
      pending={leave.isPending}
      failure={failure()}
      onConfirm={() => leave.mutate([])}
      finalFocus={finalFocus}
    />
  );
}
