import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type { CloudBrain } from '@inkeep/openknowledge-core/public-api';
import { BRAIN_ACCESS_BLOCKED_REASON } from '@inkeep/openknowledge-core/public-api-values';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useIsMutating, useMutation, useQuery } from '@tanstack/react-query';
import { TriangleAlert } from 'lucide-react';
import { useId, useState, useSyncExternalStore } from 'react';
import { Confirmation } from '@/components/confirmation/confirmation';
import { renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import { Checkbox } from '@/components/ui/base-checkbox';
import { Field, FieldLabel } from '@/components/ui/base-field';
import { useShownBrain } from '@/lib/brain-scope';
import {
  cloudFolderStateIsRead,
  subscribeCloudFolderState,
  useCloudFolderState,
} from '@/lib/cloud-folder-state';
import {
  BrainActionError,
  brainActionKey,
  brainActionOptions,
  brainActionOutcomeUnknown,
  brainDeletion,
  brainTransfer,
  isOutdatedBrainAction,
} from '@/lib/data/brain-actions';
import {
  type KnownBrainSettingsAccess,
  offersBrainDeletion,
  offersBrainTransfer,
  offersBrainTransferTo,
} from '@/lib/data/settings-access';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import { workspaceListReadOptions } from '@/lib/data/settings-reads';
import type { SettingsWriteHost } from '@/lib/data/settings-write';
import type {
  CloudFolderRemoveResult,
  CloudFolderUnbindResult,
  OkDesktopBridge,
} from '@/lib/desktop-bridge-types';
import { trashNounLabel } from '@/lib/platform-labels';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { DeletionDialog } from '@/settings/kit/deletion-dialog';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsRowLabel,
} from '@/settings/kit/settings-action-row';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import { BrainTransferDialog, type BrainTransferDialogProps } from './BrainTransferDialog';

export interface BrainDangerZoneSectionProps {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'project'>;
  readonly brain: CloudBrain;
  readonly access: KnownBrainSettingsAccess;
  readonly deleted: () => void;
  readonly moved: BrainTransferDialogProps['transferred'];
  readonly peopleLink: BrainTransferDialogProps['peopleLink'];
}

export function BrainDangerZoneSection({
  host,
  scope,
  brain,
  access,
  deleted,
  moved,
  peopleLink,
}: BrainDangerZoneSectionProps) {
  const workspaces = useQuery({
    ...workspaceListReadOptions(host, scope),
    enabled: offersBrainTransfer(access),
  });
  const offered = {
    transfer: offersBrainTransferTo(access, workspaces.data?.items, scope.workspaceId),
    delete: offersBrainDeletion(access),
  };
  if (!offered.transfer && !offered.delete) return null;
  return (
    <SettingsSectionLayout entry="brainGeneral.dangerZone">
      <DangerZoneRows
        host={host}
        scope={scope}
        brain={brain}
        offered={offered}
        deleted={deleted}
        moved={moved}
        peopleLink={peopleLink}
      />
    </SettingsSectionLayout>
  );
}

function DangerZoneRows({
  host,
  scope,
  brain,
  offered,
  deleted,
  moved,
  peopleLink,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'project'>;
  readonly brain: CloudBrain;
  readonly offered: {
    readonly transfer: boolean;
    readonly delete: boolean;
  };
  readonly deleted: () => void;
  readonly moved: BrainTransferDialogProps['transferred'];
  readonly peopleLink: BrainTransferDialogProps['peopleLink'];
}) {
  const { t } = useLingui();
  const [confirming, setConfirming] = useState<'transfer' | 'delete' | null>(null);
  const busy =
    useIsMutating({ mutationKey: brainActionKey(brainDeletion, scope) }) +
      useIsMutating({ mutationKey: brainActionKey(brainTransfer, scope) }) >
    0;
  return (
    <SettingsActionGroup>
      {offered.transfer ? (
        <SettingsActionRow
          entry="brainGeneral.transfer"
          action={
            <Button
              variant="outline-mono"
              size="sm"
              aria-label={t`Transfer to another workspace`}
              onClick={() => setConfirming('transfer')}
            >
              <Trans>Transfer</Trans>
            </Button>
          }
        >
          <SettingsRowLabel />
        </SettingsActionRow>
      ) : null}
      {offered.delete ? (
        <SettingsActionRow
          entry="brainGeneral.delete"
          action={
            <Button
              variant="destructive"
              size="sm"
              aria-label={t`Delete brain`}
              onClick={() => setConfirming('delete')}
            >
              <Trans>Delete</Trans>
            </Button>
          }
        >
          <SettingsRowLabel />
        </SettingsActionRow>
      ) : null}
      <Confirmation
        open={confirming !== null}
        pending={busy}
        onOpenChange={(next) => {
          if (!next) setConfirming(null);
        }}
      >
        {confirming === 'delete' ? (
          <BrainDeletionDialog host={host} scope={scope} brain={brain} deleted={deleted} />
        ) : null}
        {confirming === 'transfer' ? (
          <BrainTransferDialog
            host={host}
            scope={scope}
            brain={brain}
            transferred={moved}
            gone={deleted}
            peopleLink={peopleLink}
          />
        ) : null}
      </Confirmation>
    </SettingsActionGroup>
  );
}

function useDeletionFailure() {
  const { t } = useLingui();
  return (error: unknown): string | null => {
    if (!(error instanceof BrainActionError))
      return t`Something went wrong, and this brain wasn't deleted. Try again.`;
    switch (error.failure.kind) {
      case 'superseded':
      case 'hidden':
      case 'misaddressed':
        return null;
      case 'refused':
        return t`This brain wasn't deleted. Only brain owners can delete a brain. If your role on this brain changed, ask a brain owner to delete it or change your role. If this workspace is read-only, a workspace owner needs to subscribe in Billing.`;
      case 'unanswered':
      case 'unconfirmed':
        return t`We couldn't confirm whether this brain was deleted. Refresh the page or reopen the app to check before trying again.`;
      case 'declined':
        return error.failure.refusal.reason === BRAIN_ACCESS_BLOCKED_REASON
          ? t`This brain wasn't deleted because of an access problem on our side. Contact support so we can fix it.`
          : t`Something went wrong, and this brain wasn't deleted. Try again.`;
      case 'outdated':
        return t`This brain changed or moved. Review it in its current workspace before deleting it.`;
      case 'busy':
      case 'failed':
        return t`Something went wrong, and this brain wasn't deleted. Try again.`;
    }
  };
}

interface DesktopCloudBrain {
  readonly bridge: OkDesktopBridge;
  readonly projectUrl: string;
}

function useDesktopCloudBrain(scope: SettingsLayerScope<'project'>): DesktopCloudBrain | null {
  const shown = useShownBrain();
  const bridge = typeof window === 'undefined' ? undefined : window.okDesktop;
  if (bridge === undefined || shown?.kind !== 'cloud' || shown.brain.brainId !== scope.brainId)
    return null;
  return {
    bridge,
    projectUrl: cloudBrainBaseUrl(shown.brain.account.server, shown.brain.brainId),
  };
}

interface FolderChoice {
  readonly folder: string;
  readonly keep: boolean;
}

function sentences(first: string, second: string | null): string {
  return second === null ? first : `${first} ${second}`;
}

type MovedFolderRelease = 'none' | 'freed' | 'pending';

type SyncAfterFailure = 'back-on' | 'not-started' | 'still-off';

type FolderTrashOutcome = 'trashed' | 'not-moved' | 'unknown';

type FolderAfterDelete = 'kept-copy' | FolderTrashOutcome;

function trashRefusalOutcome(
  reason: Extract<CloudFolderRemoveResult, { readonly ok: false }>['reason'],
): FolderTrashOutcome {
  switch (reason) {
    case 'moved-not-turned-off':
      return 'trashed';
    case 'error':
    case 'folder-missing':
      return 'unknown';
    case 'signed-out':
    case 'not-bound':
    case 'busy':
    case 'folder-changed':
    case 'stop-refused':
    case 'trash-refused':
      return 'not-moved';
  }
}

type DeletionOutcome =
  | {
      readonly kind: 'folder-refused';
      readonly reason: Extract<CloudFolderUnbindResult, { readonly ok: false }>['reason'] | null;
    }
  | {
      readonly kind: 'failed';
      readonly error: unknown;
      readonly folderSync: SyncAfterFailure | null;
    }
  | {
      readonly kind: 'deleted' | 'gone';
      readonly folder: FolderAfterDelete | null;
      readonly release: MovedFolderRelease;
    };

function BrainDeletionDialog({
  host,
  scope,
  brain,
  deleted,
}: {
  readonly host: SettingsWriteHost;
  readonly scope: SettingsLayerScope<'project'>;
  readonly brain: CloudBrain;
  readonly deleted: () => void;
}) {
  const { t } = useLingui();
  const name = brain.name;
  const failureMessage = useDeletionFailure();
  const keepId = useId();
  const keepNoteId = `${keepId}-note`;
  const behindId = `${keepId}-behind`;
  const desktop = useDesktopCloudBrain(scope);
  const brainUrl = desktop?.projectUrl ?? null;
  const folderState = useCloudFolderState(brainUrl);
  const folderRead = useSyncExternalStore(
    (listener) => subscribeCloudFolderState(brainUrl, listener),
    () => brainUrl === null || cloudFolderStateIsRead(brainUrl),
    () => true,
  );
  const folderUnreadable = folderState !== undefined && !folderRead;
  const trash = desktop === null ? '' : trashNounLabel(desktop.bridge.platform, t);
  const [keepCopy, setKeepCopy] = useState(true);
  const [deleteAnyway, setDeleteAnyway] = useState(false);
  const [confirmedFolder, setConfirmedFolder] = useState<string | null>(null);
  const [warnedNotUpToDate, setWarnedNotUpToDate] = useState(false);
  const shownFolder = folderState?.folder ?? confirmedFolder;
  if (!warnedNotUpToDate && folderState != null && folderState.phase !== 'up-to-date')
    setWarnedNotUpToDate(true);
  const behind = keepCopy && warnedNotUpToDate && shownFolder !== null;

  const turnOffFolderSync = async (
    target: DesktopCloudBrain,
  ): Promise<Extract<DeletionOutcome, { readonly kind: 'folder-refused' }> | null> => {
    try {
      const answer = await target.bridge.cloud.unbindFolder({ projectUrl: target.projectUrl });
      if (answer.ok) return null;
      console.warn(
        '[BrainDeletionDialog] folder sync did not turn off:',
        answer.reason,
        answer.message,
      );
      return { kind: 'folder-refused', reason: answer.reason };
    } catch (error) {
      console.warn('[BrainDeletionDialog] turning folder sync off failed:', error);
      return { kind: 'folder-refused', reason: null };
    }
  };

  const turnFolderSyncBackOn = async (
    target: DesktopCloudBrain,
    folder: string,
  ): Promise<SyncAfterFailure> => {
    try {
      const answer = await target.bridge.cloud.bindFolder({
        projectUrl: target.projectUrl,
        folder,
      });
      if (answer.ok) return 'back-on';
      console.warn(
        '[BrainDeletionDialog] folder sync did not turn back on:',
        answer.reason,
        answer.message,
      );
      if (answer.reason === 'not-started') return 'not-started';
    } catch (error) {
      console.warn('[BrainDeletionDialog] turning folder sync back on failed:', error);
    }
    return 'still-off';
  };

  const releaseMovedFolder = async (target: DesktopCloudBrain): Promise<MovedFolderRelease> => {
    try {
      const answer = await target.bridge.cloud.convertRelease({ projectUrl: target.projectUrl });
      if (answer.ok) return answer.folder === null ? 'none' : 'freed';
      console.warn('[BrainDeletionDialog] convertRelease did not finish:', answer.message);
      return 'pending';
    } catch (error) {
      console.warn('[BrainDeletionDialog] convertRelease failed:', error);
      return 'none';
    }
  };

  const trashFolder = async (
    target: DesktopCloudBrain,
    folder: string,
  ): Promise<FolderTrashOutcome> => {
    try {
      const answer = await target.bridge.cloud.removeFolder({
        projectUrl: target.projectUrl,
        confirmedFolder: folder,
      });
      if (answer.ok) return 'trashed';
      console.warn(
        '[BrainDeletionDialog] folder did not move to the trash:',
        answer.reason,
        answer.message,
      );
      return trashRefusalOutcome(answer.reason);
    } catch (error) {
      console.warn('[BrainDeletionDialog] moving the folder to the trash failed:', error);
      return 'unknown';
    }
  };

  const goneFolder = (
    folder: FolderAfterDelete | null,
    release: MovedFolderRelease,
  ): string | null => {
    switch (folder) {
      case null:
        return release === 'none' ? null : t`Your folder was kept on this computer.`;
      case 'kept-copy':
        return t`Folder sync is now off, and your folder is still on this computer.`;
      case 'trashed':
        return t`Your folder was moved to the ${trash}.`;
      case 'not-moved':
        return t`Your folder couldn't be moved to the ${trash}, so it's still on this computer.`;
      case 'unknown':
        return t`OpenKnowledge couldn't confirm whether your folder moved to the ${trash}. Check its location and the ${trash}.`;
    }
  };

  const deletedMessage = (folder: FolderAfterDelete | null, release: MovedFolderRelease) => {
    switch (folder) {
      case 'trashed':
        return renderLocalizedMessage(
          msg({ message: '{name} deleted. Your folder was moved to the {trash}.' }),
          { name: renderEntityName(name), trash: trash },
        );
      case 'not-moved':
        return renderLocalizedMessage(
          msg({
            message:
              "{name} deleted. Your folder couldn't be moved to the {trash}, so it's still on this computer.",
          }),
          { name: renderEntityName(name), trash: trash },
        );
      case 'unknown':
        return renderLocalizedMessage(
          msg({
            message:
              "{name} deleted. OpenKnowledge couldn't confirm whether your folder moved to the {trash}. Check its location and the {trash}.",
          }),
          { name: renderEntityName(name), trash: trash },
        );
      case 'kept-copy':
      case null:
        return folder !== null || release !== 'none'
          ? renderLocalizedMessage(
              msg({ message: '{name} deleted. Your folder was kept on this computer.' }),
              { name: renderEntityName(name) },
            )
          : renderLocalizedMessage(msg({ message: '{name} deleted' }), {
              name: renderEntityName(name),
            });
    }
  };

  const deletion = useMutation(brainActionOptions(host, brainDeletion, scope));
  const sequence = useMutation({
    mutationKey: [...brainActionKey(brainDeletion, scope), 'sequence'],
    networkMode: 'offlineFirst',
    retry: false,
    mutationFn: async (chosen: FolderChoice | null): Promise<DeletionOutcome> => {
      const folderTarget = desktop !== null && chosen !== null ? { desktop, chosen } : null;
      if (folderTarget !== null) {
        const refused = await turnOffFolderSync(folderTarget.desktop);
        if (refused !== null) return refused;
      }
      let gone = false;
      try {
        await deletion.mutateAsync(undefined);
      } catch (error) {
        if (!(error instanceof BrainActionError) || error.failure.kind !== 'hidden') {
          const folderSync =
            folderTarget === null
              ? null
              : await turnFolderSyncBackOn(folderTarget.desktop, folderTarget.chosen.folder);
          return { kind: 'failed', error, folderSync };
        }
        gone = true;
      }
      const release = desktop === null ? 'none' : await releaseMovedFolder(desktop);
      const folder: FolderAfterDelete | null =
        folderTarget === null
          ? null
          : folderTarget.chosen.keep
            ? 'kept-copy'
            : await trashFolder(folderTarget.desktop, folderTarget.chosen.folder);
      return { kind: gone ? 'gone' : 'deleted', folder, release };
    },
    onSuccess: (outcome) => {
      if (outcome.kind === 'folder-refused' || outcome.kind === 'failed') return;
      const { folder, release } = outcome;
      const partial = folder === 'not-moved' || folder === 'unknown';
      const restart =
        release === 'pending' && folder !== 'trashed'
          ? t`To open it as a local brain, restart OpenKnowledge and then use File > Open folder…`
          : null;
      const message =
        outcome.kind === 'gone'
          ? sentences(t`This brain is no longer available.`, goneFolder(folder, release))
          : deletedMessage(folder, release);
      const tone = partial ? 'warning' : outcome.kind === 'gone' ? 'info' : 'success';
      toast.show({
        title:
          restart === null ? (
            message
          ) : (
            <>
              {message} {restart}
            </>
          ),
        tone,
        lifetime: partial || restart !== null ? { kind: 'until-closed' } : undefined,
      });
      deleted();
    },
  });

  const confirm = () => {
    const chosen =
      desktop !== null && shownFolder !== null ? { folder: shownFolder, keep: keepCopy } : null;
    if (chosen !== null) setConfirmedFolder(chosen.folder);
    sequence.mutate(chosen);
  };

  const folderSyncAfterFailure = (
    folderSync: SyncAfterFailure | null,
    outcomeUnknown: boolean,
  ): string | null => {
    switch (folderSync) {
      case null:
        return null;
      case 'back-on':
        return t`Folder sync was turned back on, and your folder is still on this computer.`;
      case 'not-started':
        return t`This folder is linked, but folder sync couldn't start.`;
      case 'still-off':
        return outcomeUnknown
          ? t`Folder sync is now off, and your folder is still on this computer.`
          : t`Your folder is still on this computer, but folder sync is off because we couldn't turn it back on. You can turn it on again in the brain's Folder sync settings.`;
    }
  };

  const deletionFailure = (error: unknown, folderSync: SyncAfterFailure | null) => {
    const message = failureMessage(error);
    const folder = folderSyncAfterFailure(folderSync, brainActionOutcomeUnknown(error));
    return message === null ? folder : sentences(message, folder);
  };

  const outcome = sequence.data;
  const failure =
    outcome?.kind === 'folder-refused'
      ? outcome.reason === 'stop-refused'
        ? t`We couldn't turn off folder sync because OpenKnowledge can't save some edits, so this brain wasn't deleted. Keep OpenKnowledge open and try again when it can save files on this device.`
        : t`We couldn't turn off folder sync, so this brain wasn't deleted. Try again.`
      : outcome?.kind === 'failed'
        ? deletionFailure(outcome.error, outcome.folderSync)
        : null;
  const unavailableReason =
    folderUnreadable && confirmedFolder === null
      ? t`OpenKnowledge couldn't check folder sync for this brain, so it can't be deleted right now. Restart OpenKnowledge and try again.`
      : null;
  const pending = sequence.isPending;
  return (
    <DeletionDialog
      name={name}
      description={
        shownFolder === null ? (
          <Trans>
            Everyone loses access, and its published pages come down. People who sync it to a folder
            keep their files.
          </Trans>
        ) : (
          <Trans>
            Everyone loses access, and its published pages come down. Other people who sync it to a
            folder keep their files.
          </Trans>
        )
      }
      actionLabel={t`Delete brain`}
      copyLabel={t`Copy brain name`}
      pending={pending}
      available={
        !isOutdatedBrainAction(deletion.error) &&
        (desktop === null ||
          confirmedFolder !== null ||
          (folderState !== undefined && !folderUnreadable)) &&
        (!behind || deleteAnyway)
      }
      unavailableReason={unavailableReason}
      unavailableDescribedBy={behind && !deleteAnyway ? behindId : undefined}
      failure={failure}
      onConfirm={confirm}
      options={
        shownFolder === null ? null : (
          <div className="mb-2 flex flex-col gap-1 rounded-md border border-border px-3 py-2">
            <Field>
              <div className="flex items-center gap-2">
                <Checkbox
                  id={keepId}
                  checked={keepCopy}
                  disabled={pending}
                  aria-describedby={keepNoteId}
                  onCheckedChange={(checked) => setKeepCopy(checked === true)}
                />
                <FieldLabel htmlFor={keepId}>
                  <Trans>Keep a copy on this computer</Trans>
                </FieldLabel>
              </div>
            </Field>
            <bdi
              dir="ltr"
              translate="no"
              className="ps-6 font-mono text-xs break-all text-muted-foreground"
            >
              {shownFolder}
            </bdi>
            <p id={keepNoteId} className="ps-6 text-1sm text-muted-foreground">
              {keepCopy ? (
                <Trans>
                  Folder sync turns off, and this folder is kept on this computer as an ordinary
                  folder. You can open it as a local brain later.
                </Trans>
              ) : (
                <Trans>Deleting this brain also moves this folder to the {trash}.</Trans>
              )}
            </p>
            <div
              className={
                behind
                  ? 'ms-6 mt-1 flex flex-col gap-2 rounded-md border border-warning/30 bg-warning/5 p-3 text-1sm'
                  : 'contents'
              }
            >
              <p id={behindId} role="status" className="flex gap-2 empty:sr-only">
                {behind ? (
                  <>
                    <TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-warning" />
                    <span>
                      <Trans>
                        This folder may not be up to date with the cloud brain. Changes made in the
                        cloud that haven't reached it won't be in your copy.
                      </Trans>
                    </span>
                  </>
                ) : null}
              </p>
              {behind ? (
                <Field>
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id={`${keepId}-anyway`}
                      checked={deleteAnyway}
                      disabled={pending}
                      aria-describedby={behindId}
                      onCheckedChange={(checked) => setDeleteAnyway(checked === true)}
                    />
                    <FieldLabel htmlFor={`${keepId}-anyway`}>
                      <Trans>Delete anyway</Trans>
                    </FieldLabel>
                  </div>
                </Field>
              ) : null}
            </div>
          </div>
        )
      }
    />
  );
}
