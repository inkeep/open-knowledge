import { Trans } from '@lingui/react/macro';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { TriangleAlertIcon } from 'lucide-react';
import { type RefObject, useEffect, useLayoutEffect } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { useWatchedCreations } from '@/components/launcher/creation-watch';
import type { WatchedCreation } from '@/components/launcher/creation-watch-state';
import { Button } from '@/components/ui/base-button';
import { recheckBrainAccess } from '@/lib/brain-admission';
import { type CatalogWorkspace, catalogWorkspace } from '@/lib/cloud-brain-catalog';
import type { FailedPendingBrain } from '@/lib/pending-brain-record';
import { requestArrivalFocus } from './brain-switch';
import { DiscardSetupWriting } from './DiscardSetupWriting';
import { usePendingBrainRecords } from './failed-writing';
import { homeActionsShown } from './home-actions';
import { MoveSetupWritingButton } from './MoveSetupWritingButton';
import { downloadWritingLeftOnDevice } from './pending-writing-download';
import { ShellCachedLanguage } from './ShellCachedLanguage';
import { ShellCreateBrainDialog } from './ShellCreateBrainDialog';
import { focusLeftOnShellPage } from './ShellPage';
import { ShellPageState } from './ShellPageState';
import { GoToHome } from './ShellUnavailablePage';
import { writingMoveEligibility } from './setup-writing-move';
import { shellQueries } from './shell-data';
import { shellBrains } from './shell-lists';
import { usePresentedRoute } from './use-shell-location';

export interface Recreation {
  readonly accountId: string;
  readonly workspace: CatalogWorkspace;
  readonly creation: WatchedCreation;
  readonly writing: FailedPendingBrain | undefined;
}

function CreateAgain({
  accountId,
  creation,
  writing,
  triggerRef,
  onCreateAgain,
}: {
  accountId: string;
  creation: WatchedCreation;
  writing: FailedPendingBrain | undefined;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onCreateAgain: (recreation: Recreation) => void;
}) {
  const queryClient = useQueryClient();
  const workspaces = useQuery(shellQueries(accountId).workspaces());
  const brains = shellQueries(accountId).brains(creation.workspaceId);
  const listedBrains = useQuery(brains).data;
  const records = usePendingBrainRecords(accountId);
  const eligibility = writingMoveEligibility(
    writing,
    records,
    listedBrains === undefined ? undefined : shellBrains(listedBrains),
    creation.workspaceAlias,
  );
  if (eligibility.kind === 'deciding') return null;
  if (eligibility.kind === 'move')
    return (
      <MoveSetupWritingButton
        accountId={accountId}
        writing={eligibility.writing}
        target={eligibility.target}
        triggerRef={triggerRef}
        refreshBrains={() => queryClient.invalidateQueries({ queryKey: brains.queryKey })}
      />
    );
  if (workspaces.data === undefined) return null;
  const listed = workspaces.data.items.find((item) => item.id === creation.workspaceId);
  const workspace =
    listed === undefined ? null : { ...catalogWorkspace(listed), lastOpenedAt: null };
  if (workspace === null || !homeActionsShown([], workspace).newBrain)
    return writing === undefined ? null : (
      <p className="max-w-sm text-muted-foreground text-sm">
        <Trans>
          You can't create brains in this workspace, so this writing can't go into a new one here.
          Download keeps a copy.
        </Trans>
      </p>
    );
  return (
    <Button
      ref={triggerRef}
      onClick={() => onCreateAgain({ accountId, workspace, creation, writing })}
    >
      {writing === undefined ? (
        <Trans>Create it again</Trans>
      ) : (
        <Trans>Create it again with this writing</Trans>
      )}
    </Button>
  );
}

export function BrainSetupFailed({
  accountId,
  creation,
  writing,
  createAgainRef,
  onCreateAgain,
}: {
  accountId: string | undefined;
  creation: WatchedCreation;
  writing: FailedPendingBrain | undefined;
  createAgainRef: RefObject<HTMLButtonElement | null>;
  onCreateAgain: (recreation: Recreation) => void;
}) {
  const { workspaceAlias, brainPath } = usePresentedRoute();
  const brainName = renderEntityName(creation.name);
  useLayoutEffect(() => {
    if (brainPath !== null && focusLeftOnShellPage()) requestArrivalFocus(brainPath);
  }, [brainPath]);
  return (
    <>
      <ShellCachedLanguage />
      <ShellPageState
        icon={<TriangleAlertIcon aria-hidden="true" />}
        arrivalPath={brainPath}
        announcement="alert"
        title={<Trans>Couldn't set up {brainName}</Trans>}
        description={
          writing === undefined ? (
            <Trans>
              Something went wrong while this brain was being set up, so it wasn't created.
            </Trans>
          ) : (
            <Trans>
              Something went wrong while this brain was being set up, so it wasn't created. Your
              writing is still on this device.
            </Trans>
          )
        }
      >
        {accountId === undefined ? null : (
          <CreateAgain
            accountId={accountId}
            creation={creation}
            writing={writing}
            triggerRef={createAgainRef}
            onCreateAgain={onCreateAgain}
          />
        )}
        {accountId === undefined || writing === undefined ? null : (
          <>
            <Button
              variant="outline-mono"
              onClick={() => downloadWritingLeftOnDevice(accountId, writing.brainId, writing.name)}
            >
              <Trans>Download</Trans>
            </Button>
            <DiscardSetupWriting accountId={accountId} writing={writing} />
          </>
        )}
        <GoToHome workspaceAlias={workspaceAlias} homeFallback="account" />
      </ShellPageState>
    </>
  );
}

export function BrainRecreationDialog({
  recreation,
  open,
  onOpenChange,
  returnFocusRef,
  onCarry,
}: {
  recreation: Recreation;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  onCarry: (carrying: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const { accountId, workspace, creation, writing } = recreation;
  const brains = shellQueries(accountId).brains(workspace.workspaceId);
  const acceptedHere = useWatchedCreations().some(
    (watched) =>
      watched.phase === 'pending' &&
      watched.workspaceId === creation.workspaceId &&
      watched.alias === creation.alias,
  );
  useEffect(() => {
    if (acceptedHere) void recheckBrainAccess();
  }, [acceptedHere]);
  return (
    <ShellCreateBrainDialog
      accountId={accountId}
      workspace={workspace}
      open={open}
      onOpenChange={onOpenChange}
      returnFocusRef={returnFocusRef}
      refreshBrains={() => {
        void queryClient.invalidateQueries({ queryKey: brains.queryKey });
        void recheckBrainAccess();
      }}
      prefill={{
        name: creation.name,
        description: creation.description,
        audience: creation.audience,
      }}
      carryWritingFrom={writing?.brainId ?? null}
      onCarry={onCarry}
    />
  );
}
