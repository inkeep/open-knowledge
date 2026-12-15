import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { type RefObject, useState } from 'react';
import {
  type ConfirmationRequest,
  confirmationReturnFocus,
} from '@/components/confirmation/confirmation-request';
import { renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { useLandedReadOrder } from '@/lib/data/pending-action-inputs';
import { readLandedSince, type ServerReadOrder, serverReadsLanded } from '@/lib/data/query-client';
import { workspaceBrainsReadOptions, workspaceListReadOptions } from '@/lib/data/settings-reads';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import {
  followLeaveStanding,
  type HandedOver,
  type LeaveDialog,
  type LeaveEvent,
  type LeaveRefusalReason,
  outstandingLeave,
  type SoleOwnedBrain,
  savedHandovers,
} from '@/lib/data/workspace-leave';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { useSavedOwnersNotice, WorkspaceLeaveConfirmation } from './WorkspaceLeaveConfirmation';
import { WorkspaceLeaveNewOwners } from './WorkspaceLeaveNewOwners';

type WorkspaceEntry = PublicApiOutputs['workspaces']['list']['items'][number];

export function WorkspaceLeaveFlow({
  host,
  accountId,
  entry,
  request,
  close,
  left,
  fallbackFocus,
}: {
  readonly host: SettingsWriteHost;
  readonly accountId: string;
  readonly entry: WorkspaceEntry;
  readonly request: ConfirmationRequest<unknown> | null;
  readonly close: () => void;
  readonly left: (remaining: readonly WorkspaceEntry[]) => void;
  readonly fallbackFocus: RefObject<HTMLElement | null>;
}) {
  if (request === null) return null;
  return (
    <WorkspaceLeaveDialog
      key={request.attempt}
      host={host}
      accountId={accountId}
      entry={entry}
      request={request}
      close={close}
      left={left}
      fallbackFocus={fallbackFocus}
    />
  );
}

function WorkspaceLeaveDialog({
  host,
  accountId,
  entry,
  request,
  close,
  left,
  fallbackFocus,
}: {
  readonly host: SettingsWriteHost;
  readonly accountId: string;
  readonly entry: WorkspaceEntry;
  readonly request: ConfirmationRequest<unknown>;
  readonly close: () => void;
  readonly left: (remaining: readonly WorkspaceEntry[]) => void;
  readonly fallbackFocus: RefObject<HTMLElement | null>;
}) {
  const [openedAt] = useState(serverReadsLanded);
  const brainsRead = workspaceBrainsReadOptions(host, {
    accountId,
    workspaceId: entry.id,
  });
  const brains = useQuery({ ...brainsRead, refetchOnMount: 'always' });
  const [events, setEvents] = useState<readonly LeaveEvent[]>([]);
  const workspacesRead = workspaceListReadOptions(host, { accountId });
  const workspaces = useQuery({ ...workspacesRead, enabled: false });
  const listedEntry = workspaces.data?.items.find((listed) => listed.id === entry.id) ?? entry;
  const reads = {
    workspace: useLandedReadOrder(workspacesRead.queryKey),
    brains: useLandedReadOrder(brainsRead.queryKey),
  };
  const standing = outstandingLeave({
    capabilities: listedEntry.capabilities,
    accountId,
    listed: brains.data?.items,
    reads,
    events,
  });
  const saved = savedHandovers(events);
  const [dialog, setDialog] = useState<LeaveDialog>(() => followLeaveStanding(null, standing));
  const followed = followLeaveStanding(dialog, standing);
  const onRefusal = (refusal: LeaveRefusalReason, at: ServerReadOrder) => {
    setEvents((previous) => [...previous, { kind: 'refused', refusal, at }]);
    setDialog({ kind: 'refusal', refusal });
  };
  const onHandedOver = (handedOver: HandedOver) =>
    setEvents((previous) => [...previous, { kind: 'handed-over', ...handedOver }]);
  if (followed !== dialog) setDialog(followed);
  if (followed.kind === 'confirm')
    return (
      <WorkspaceLeaveConfirmation
        host={host}
        accountId={accountId}
        workspace={entry}
        open={request.open}
        close={close}
        left={left}
        onRefusal={onRefusal}
        onHandedOver={onHandedOver}
        saved={saved}
        finalFocus={() => confirmationReturnFocus(request, fallbackFocus.current)}
      />
    );
  if (followed.refusal.kind === 'last-brain-owner')
    return (
      <WorkspaceLeaveNewOwners
        host={host}
        accountId={accountId}
        workspace={entry}
        brains={standing.kind === 'last-brain-owner' ? standing.brains : []}
        brainList={
          readLandedSince(reads.brains, openedAt)
            ? 'read'
            : brains.fetchStatus === 'paused'
              ? 'waiting'
              : brains.fetchStatus === 'fetching'
                ? 'reading'
                : 'unread'
        }
        readBrainList={() => void brains.refetch()}
        onRefusal={onRefusal}
        onHandedOver={onHandedOver}
        saved={saved}
        request={request}
        close={close}
        left={left}
      />
    );
  return (
    <LeaveRefusal
      request={request}
      workspaceName={entry.name}
      refusal={followed.refusal}
      canLeaveNow={standing.kind === 'allowed'}
      saved={saved}
      continueToLeave={() => setDialog({ kind: 'confirm' })}
      close={close}
    />
  );
}

function LeaveRefusal({
  request,
  workspaceName,
  refusal,
  canLeaveNow,
  saved,
  continueToLeave,
  close,
}: {
  readonly request: ConfirmationRequest<unknown>;
  readonly workspaceName: string;
  readonly refusal: Exclude<LeaveRefusalReason, { readonly kind: 'last-brain-owner' }>;
  readonly canLeaveNow: boolean;
  readonly saved: readonly SoleOwnedBrain[];
  readonly continueToLeave: () => void;
  readonly close: () => void;
}) {
  const { t } = useLingui();
  const savedOwners = useSavedOwnersNotice(saved);
  const description = (() => {
    switch (refusal.kind) {
      case 'last-owner':
        return (
          <Trans>
            You're the only Owner of {renderEntityName(workspaceName)}. Make someone else an Owner
            first, then leave.
          </Trans>
        );
      case 'brain-access-blocked':
      case 'unspecified':
        return t`You can't leave this workspace.`;
    }
  })();
  return (
    <Dialog
      open={request.open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <DialogContent finalFocus={() => confirmationReturnFocus(request, true)}>
        <DialogHeader>
          <DialogTitle multiline>
            {renderLocalizedMessage(msg({ message: "You can't leave {workspaceName} yet" }), {
              workspaceName: renderEntityName(workspaceName),
            })}
          </DialogTitle>
          <DialogDescription>
            {description}
            {savedOwners === null ? null : (
              <>
                {' '}
                <span className="mt-2 block text-destructive">{savedOwners}</span>
              </>
            )}
          </DialogDescription>
        </DialogHeader>
        <div role="status">
          {canLeaveNow ? (
            <div className="flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm">
              <span>
                <Trans>You can leave now.</Trans>
              </span>
              <Button variant="outline" size="sm" onClick={continueToLeave}>
                <Trans>Continue to leave</Trans>
              </Button>
            </div>
          ) : null}
        </div>
        <DialogFooter>
          <DialogCancel>
            <Trans>Got it</Trans>
          </DialogCancel>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
