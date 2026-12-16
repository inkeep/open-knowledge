import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { Undo2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { ConfirmationAction, ConfirmationFailure } from '@/components/confirmation/confirmation';
import {
  type ConfirmationRequest,
  confirmationReturnFocus,
} from '@/components/confirmation/confirmation-request';
import { renderEntityName } from '@/components/entity-name';
import { LiveRegion } from '@/components/LiveAnnouncement';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import type { ServerReadOrder } from '@/lib/data/query-client';
import { workspacePickablePeopleReadOptions } from '@/lib/data/settings-reads';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import { settledWorkspaceHandovers, workspaceLeaveFailure } from '@/lib/data/workspace-actions';
import type { HandedOver, LeaveRefusalReason, SoleOwnedBrain } from '@/lib/data/workspace-leave';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { type OwnerCandidate, OwnerPicker } from './OwnerPicker';
import { useWorkspaceLeave } from './WorkspaceLeaveConfirmation';

type WorkspaceEntry = PublicApiOutputs['workspaces']['list']['items'][number];
type Person = PublicApiOutputs['workspaces']['members']['list']['items'][number]['user'];

function personLabel(person: Person): string {
  return person.name || person.email;
}

export function WorkspaceLeaveNewOwners({
  host,
  accountId,
  workspace,
  brains,
  brainList,
  readBrainList,
  onRefusal,
  onHandedOver,
  saved,
  request,
  close,
  left,
}: {
  readonly host: SettingsWriteHost;
  readonly accountId: string;
  readonly workspace: Pick<WorkspaceEntry, 'id' | 'name'>;
  readonly brains: readonly SoleOwnedBrain[];
  readonly brainList: 'reading' | 'waiting' | 'read' | 'unread';
  readonly readBrainList: () => void;
  readonly onRefusal: (refusal: LeaveRefusalReason, at: ServerReadOrder) => void;
  readonly onHandedOver: (handedOver: HandedOver) => void;
  readonly saved: readonly SoleOwnedBrain[];
  readonly request: ConfirmationRequest<unknown>;
  readonly close: () => void;
  readonly left: (remaining: readonly WorkspaceEntry[]) => void;
}) {
  const { t, i18n } = useLingui();
  const workspaceName = workspace.name;
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [picks, setPicks] = useState<ReadonlyMap<string, string>>(() => new Map());
  const directory = useQuery(
    workspacePickablePeopleReadOptions(async () => host, {
      accountId,
      workspaceId: workspace.id,
    }),
  );
  const people = (directory.data?.items ?? [])
    .filter((person) => person.userId !== accountId)
    .sort((a, b) => personLabel(a).localeCompare(personLabel(b), i18n.locale));
  const { leave, failure, savedOwners } = useWorkspaceLeave({
    host,
    accountId,
    workspace,
    close,
    left,
    onRefusal,
    onHandedOver,
    saved,
  });
  const handovers = brains.flatMap((brain) => {
    const picked = picks.get(brain.brainId);
    const owner = people.find((person) => person.userId === picked);
    return owner === undefined
      ? []
      : [{ ...brain, owner: { userId: owner.userId, name: personLabel(owner) } }];
  });
  const choose = (brain: SoleOwnedBrain, userId: string | undefined) =>
    setPicks((previous) => {
      const next = new Map(previous);
      if (userId === undefined) next.delete(brain.brainId);
      else next.set(brain.brainId, userId);
      return next;
    });
  const forget = (handedOver: readonly SoleOwnedBrain[]) =>
    setPicks((previous) => {
      const next = new Map(previous);
      for (const brain of handedOver) next.delete(brain.brainId);
      return next;
    });
  return (
    <Dialog
      open={request.open}
      onOpenChange={(next) => {
        if (!next && !leave.isPending) close();
      }}
    >
      <DialogContent
        className={brains.length === 0 ? undefined : 'sm:max-w-2xl'}
        closeDisabled={leave.isPending}
        finalFocus={() => confirmationReturnFocus(request, true)}
      >
        <DialogHeader>
          <DialogTitle multiline>
            {brains.length === 0
              ? renderLocalizedMessage(msg({ message: 'Leave {workspaceName}?' }), {
                  workspaceName: renderEntityName(workspaceName),
                })
              : renderLocalizedMessage(msg({ message: "You can't leave {workspaceName} yet" }), {
                  workspaceName: renderEntityName(workspaceName),
                })}
          </DialogTitle>
          <DialogDescription>
            {brains.length === 0 ? (
              <Trans>You'll lose access to its brains.</Trans>
            ) : (
              <Trans>First, choose a new Owner for each brain you own alone.</Trans>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          {brains.length > 0 ? (
            <div className="pb-6">
              {directory.isPending ? (
                <p role="status">
                  <Trans>Loading people</Trans>
                </p>
              ) : directory.isError ? (
                <div role="alert">
                  <p>
                    <Trans>Couldn't load people.</Trans>
                  </p>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      cancelRef.current?.focus();
                      void directory.refetch();
                    }}
                  >
                    <Trans>Try again</Trans>
                  </Button>
                </div>
              ) : people.length === 0 ? (
                <p role="status">
                  {renderLocalizedMessage(msg({ message: 'No one else is in {workspaceName}' }), {
                    workspaceName: renderEntityName(workspaceName),
                  })}
                </p>
              ) : null}
              <ul aria-label={t`Brains you're the only Owner of`} className="flex flex-col gap-2">
                {brains.map((brain) => (
                  <li
                    key={brain.brainId}
                    className="flex flex-col gap-2 sm:grid sm:grid-cols-2 sm:items-center sm:gap-4"
                  >
                    <span className="font-medium wrap-anywhere" translate="no">
                      {brain.name}
                    </span>
                    <BrainOwnerPicker
                      brainName={brain.name}
                      workspaceName={workspaceName}
                      people={people}
                      chosen={people.find((person) => person.userId === picks.get(brain.brainId))}
                      onChosenChange={(userId) => choose(brain, userId)}
                      disabled={leave.isPending || !directory.isSuccess}
                    />
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <div className="flex items-center justify-between gap-3 text-sm">
            <LiveRegion aria-live="polite">
              {brainList === 'reading' ? (
                <span>
                  <Trans>Loading brains</Trans>
                </span>
              ) : brainList === 'waiting' ? (
                <span>
                  <Trans>Waiting for connection</Trans>
                </span>
              ) : brainList === 'unread' ? (
                <span>
                  <Trans>Brains couldn't be loaded.</Trans>
                </span>
              ) : (
                <span className="sr-only">
                  <Trans>Brains loaded</Trans>
                </span>
              )}
            </LiveRegion>
            {brainList === 'unread' ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  cancelRef.current?.focus();
                  readBrainList();
                }}
              >
                <Trans>Try again</Trans>
              </Button>
            ) : null}
          </div>
          <ConfirmationFailure failure={failure()} />
          <p role="status" className="text-sm text-destructive">
            {savedOwners}
          </p>
        </DialogBody>
        <DialogFooter>
          <DialogCancel ref={cancelRef} disabled={leave.isPending}>
            <Trans>Cancel</Trans>
          </DialogCancel>
          <ConfirmationAction
            truncateLabel
            pending={leave.isPending}
            label={t`Leave ${workspaceName}`}
            pendingLabel={t`Leaving`}
            variant="destructive"
            available={
              brainList === 'read' &&
              (brains.length === 0 || (directory.isSuccess && handovers.length === brains.length))
            }
            onConfirm={() =>
              leave.mutate(handovers, {
                onError: (error) => {
                  forget(settledWorkspaceHandovers(error).resolved);
                  const refused = workspaceLeaveFailure(error);
                  if (
                    refused.kind === 'handover-failed' &&
                    refused.failure.kind === 'owner-ineligible'
                  )
                    choose(refused.handover, undefined);
                },
              })
            }
          />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function BrainOwnerPicker({
  workspaceName,
  brainName,
  people,
  chosen,
  onChosenChange,
  disabled,
}: {
  readonly workspaceName: string;
  readonly brainName: string;
  readonly people: readonly Person[];
  readonly chosen: Person | undefined;
  readonly onChosenChange: (userId: string | undefined) => void;
  readonly disabled: boolean;
}) {
  const { t } = useLingui();
  const [changed, setChanged] = useState(false);
  if (chosen !== undefined) {
    const ownerName = personLabel(chosen);
    return (
      <div className="flex h-9 min-h-9 w-full min-w-0 flex-1 items-center gap-2 rounded-lg border border-input ps-3 pe-2 text-sm">
        <bdi translate="no" className="min-w-0 flex-1 truncate">
          {ownerName}
        </bdi>
        <Tooltip>
          <TooltipTrigger
            aria-label={t`Undo ${ownerName} as the new Owner of ${brainName}`}
            render={
              <Button
                variant="ghost"
                size="icon-xs"
                autoFocus={changed}
                disabled={disabled}
                onClick={() => {
                  setChanged(true);
                  onChosenChange(undefined);
                }}
              />
            }
          >
            <Undo2 aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent>
            <Trans>Undo</Trans>
          </TooltipContent>
        </Tooltip>
      </div>
    );
  }
  const candidates: OwnerCandidate[] = people.map((person) => ({
    userId: person.userId,
    name: personLabel(person),
    email: person.email,
    image: person.image,
  }));
  return (
    <OwnerPicker
      inline
      autoFocus={changed}
      label={t`Choose an Owner for ${brainName}`}
      workspaceName={workspaceName}
      people={candidates}
      placeholder={t`Choose an Owner`}
      disabled={disabled}
      onPick={(person) => {
        setChanged(true);
        onChosenChange(person.userId);
      }}
    />
  );
}
