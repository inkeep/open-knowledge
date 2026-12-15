import type {
  CloudFolderRemoveResult,
  CloudFolderState,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { TriangleAlert } from 'lucide-react';
import { type RefObject, useRef, useState } from 'react';
import { ConfirmationDialog } from '@/components/confirmation/confirmation';
import { renderEntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import { folderRemovalChanges } from '@/lib/cloud-folder-safety';
import { isolatePath } from '@/lib/path-utils';
import { trashNounLabel } from '@/lib/platform-labels';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsRowLabel,
} from '@/settings/kit/settings-action-row';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import {
  type DesktopOperationWrite,
  useDesktopOperationWrite,
} from '@/settings/kit/use-desktop-operation-write';
import { type FolderLinkHold, SETTLED, UNLINKED } from './folder-link-hold';

type RemovalReason = Extract<CloudFolderRemoveResult, { ok: false }>['reason'];
type VisibleReason = Exclude<RemovalReason, 'busy' | 'not-bound'>;

interface Props {
  readonly unlink: DesktopOperationWrite<string>;
  readonly hold: FolderLinkHold;
  readonly state: CloudFolderState | null | undefined;
  readonly unavailable: boolean;
  readonly brainName: string;
  readonly bridge: OkDesktopBridge;
  readonly projectUrl: string;
  readonly busy: boolean;
  readonly folderAction: RefObject<HTMLButtonElement | null>;
}

export function CloudFolderRemoval({
  state,
  unavailable,
  brainName,
  bridge,
  projectUrl: brainUrl,
  busy,
  unlink,
  hold,
  folderAction,
}: Props) {
  const { t } = useLingui();
  const [dialog, setDialog] = useState<{
    folder: string;
    open: boolean;
    step: 'confirm' | 'removing' | 'removed' | VisibleReason | 'unlinking';
  } | null>(null);
  const folder = dialog?.folder ?? null;
  const step = dialog?.step;
  const close = () => setDialog((current) => current && { ...current, open: false });
  const trigger = useRef<HTMLButtonElement>(null);
  const trash = trashNounLabel(bridge.platform, t);
  const changes = state == null ? null : folderRemovalChanges(state);
  const remove = useDesktopOperationWrite(async (path: string) => {
    const result = await hold.track(
      () => bridge.cloud.removeFolder({ projectUrl: brainUrl, confirmedFolder: path }),
      (answer) => (answer.ok ? UNLINKED : SETTLED),
    );
    if (!result.ok) {
      console.warn('[folder-sync] removal refused:', result.reason, result.message);
      if (result.reason === 'not-bound' || result.reason === 'busy') {
        close();
        return { kind: 'cancelled' };
      }
      setDialog({ folder: path, open: true, step: result.reason });
      return { kind: 'refused', reason: result.reason };
    }
    setDialog({ folder: path, open: true, step: 'removed' });
    const target = (
      <code className="font-mono" translate="no">
        {isolatePath(path)}
      </code>
    );
    toast.show({
      title: renderLocalizedMessage(
        msg({ message: '{target} moved to the {trash} and stopped syncing.' }),
        { target, trash },
      ),
      tone: 'success',
    });
    return { kind: 'succeeded' };
  });
  const recovery =
    step === 'folder-missing' ||
    step === 'moved-not-turned-off' ||
    step === 'trash-refused' ||
    step === 'unlinking';
  const failure = (() => {
    if (folder === null) return null;
    switch (step) {
      case 'unlinking':
        return typeof unlink.status === 'object' ? unlink.status.message : null;
      case 'removed':
      case 'removing':
      case 'confirm':
      case undefined:
        return null;
      case 'signed-out':
        return t`Sign in to this brain to remove its folder from this device.`;
      case 'folder-changed':
        return t`This brain is now linked to a different folder. Nothing was removed.`;
      case 'folder-missing':
        return t`OpenKnowledge couldn’t find the folder at this location, so nothing was moved to the ${trash}. The folder is still linked.`;
      case 'stop-refused':
        return t`The folder is still linked because OpenKnowledge can’t save some edits. Keep OpenKnowledge open and try again when it can save files on this device.`;
      case 'trash-refused':
        return t`OpenKnowledge didn’t move the folder to the ${trash}, so nothing was removed. The folder is still linked. Choose Stop syncing to keep its files where they are.`;
      case 'moved-not-turned-off':
        return t`Your folder moved to the ${trash}, but it’s still linked. Choose Stop syncing to finish.`;
      case 'error':
        return t`OpenKnowledge couldn’t confirm whether the folder was removed. Check its location and the ${trash} before trying again.`;
      default:
        return assertNeverRemovalStep(step);
    }
  })();
  const pending =
    dialog?.open === true &&
    (hold.holding || step === 'removing' || (step === 'unlinking' && unlink.saving));
  if (
    dialog?.open &&
    !pending &&
    ((state != null && state.folder !== folder) ||
      state === null ||
      (step === 'confirm' && unavailable))
  ) {
    close();
  }

  return (
    <>
      {state != null && !unavailable && (
        <SettingsSectionLayout entry="folderSync.dangerZone" searchUnit="whole">
          <SettingsActionGroup>
            <SettingsActionRow
              entry={null}
              action={
                <Button
                  ref={trigger}
                  size="sm"
                  variant="destructive"
                  disabled={busy}
                  onClick={() => setDialog({ folder: state.folder, open: true, step: 'confirm' })}
                >
                  <Trans>Remove from this device</Trans>
                </Button>
              }
            >
              <SettingsRowLabel label={<Trans>Remove from this device</Trans>} />
            </SettingsActionRow>
          </SettingsActionGroup>
        </SettingsSectionLayout>
      )}
      <ConfirmationDialog
        open={dialog?.open === true}
        onOpenChange={close}
        title={
          recovery ? (
            t`Stop syncing this folder?`
          ) : (
            <Trans>Remove {renderEntityName(brainName)} from this device?</Trans>
          )
        }
        description={
          <>
            {recovery ? (
              <bdi dir="ltr" translate="no" className="font-mono break-all">
                {folder}
              </bdi>
            ) : (
              <span>
                <Trans>
                  <bdi dir="ltr" translate="no" className="font-mono break-all">
                    {folder}
                  </bdi>{' '}
                  stops syncing and moves to the {trash}. {renderEntityName(brainName)} stays in the
                  cloud.
                </Trans>
              </span>
            )}
            <span role="status" className="block text-popover-foreground">
              {state === undefined && !pending ? (
                <span className="mt-6 block">
                  <Trans>Checking for changes that have not synced</Trans>
                </span>
              ) : null}
              {!recovery && changes === 'may-have-changes' ? (
                <span className="mt-6 flex gap-2 rounded-md border border-warning/30 bg-warning/5 p-3 text-sm">
                  <TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-warning" />
                  {t`This folder may have changes that have not synced to the cloud. If it does, they move to the ${trash} with the folder.`}
                </span>
              ) : null}
            </span>
          </>
        }
        action={recovery ? t`Stop syncing` : t`Remove from this device`}
        pendingAction={recovery ? t`Stopping` : t`Removing`}
        destructive={!recovery}
        failure={failure}
        available={state !== undefined && (!unavailable || recovery)}
        pending={pending}
        onConfirm={() => {
          if (folder === null || state === undefined) return;
          hold.start();
          if (recovery) {
            if (unlink.commit(folder)) setDialog({ folder, open: true, step: 'unlinking' });
          } else if (remove.commit(folder)) {
            setDialog({ folder, open: true, step: 'removing' });
          }
        }}
        finalFocus={() =>
          step === 'removed' ? folderAction.current : (trigger.current ?? folderAction.current)
        }
      />
    </>
  );
}

function assertNeverRemovalStep(step: never): never {
  throw new Error(`Unhandled folder removal step: ${JSON.stringify(step)}`);
}
