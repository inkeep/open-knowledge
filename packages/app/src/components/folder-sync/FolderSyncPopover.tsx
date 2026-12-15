import type { FolderSync, FolderSyncPause } from '@inkeep/openknowledge-core/schemas/cc1';
import { FOLDER_PAUSE_ICON } from '@inkeep/openknowledge-core/sync-tone';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { Trans, useLingui } from '@lingui/react/macro';
import { createLucideIcon, FolderOpen, Settings } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { isCloudHost } from '@/lib/brain-capabilities';
import { useFolderSync } from '@/lib/folder-sync-store';
import { revealInFileManagerLabel } from '@/lib/platform-labels';
import { useBrain } from '@/lib/use-brain';
import { useOpenBrainSettings } from '@/settings/open-brain-settings';
import {
  FolderSyncConfirmCopy,
  FolderSyncSwitchProblem,
  FolderSyncWayOutButton,
  FolderSyncWayOutLabel,
  useFocusNextWhenRemoved,
  useFolderSyncSwitch,
} from './FolderSyncSwitch';
import { GitName, LockUnreadableText, lockUnreadablePause } from './folder-sync-copy';

const FolderPause = createLucideIcon(
  'folder-pause',
  FOLDER_PAUSE_ICON.map(([tag, attrs]) => [tag, { ...attrs }]),
);

function folderName(folder: string): string {
  const parts = folder.split(/[\\/]/).filter((part) => part !== '');
  return escapeNameForDisplay(parts.at(-1) ?? folder);
}

function Where({ pause, folder }: { readonly pause: FolderSyncPause; readonly folder: string }) {
  if (pause.path !== '' && pause.kind !== 'submodule') return <GitName name={pause.path} />;
  if (folder === '') return <Trans>The folder</Trans>;
  return (
    <bdi dir="ltr" translate="no">
      {folderName(folder)}
    </bdi>
  );
}

function PauseTitle({
  pause,
  where,
}: {
  readonly pause: FolderSyncPause;
  readonly where: ReactNode;
}) {
  const { lockedBranch, checkedOutBranch } = pause;
  switch (pause.kind) {
    case 'mismatch':
      return checkedOutBranch === null ? (
        <Trans>{where} is on another branch</Trans>
      ) : (
        <Trans>
          {where} is on <GitName name={checkedOutBranch} />
        </Trans>
      );
    case 'ref_missing':
      return lockedBranch === null ? (
        <Trans>The branch this brain syncs from no longer exists</Trans>
      ) : (
        <Trans>
          <GitName name={lockedBranch} /> no longer exists
        </Trans>
      );
    case 'detached':
      return <Trans>{where} isn't on a branch</Trans>;
    case 'busy':
      return <Trans>A Git operation is in progress in {where}</Trans>;
    case 'submodule':
      return <Trans>{where} contains a submodule</Trans>;
    case 'git_removed':
      return <Trans>{where} is no longer a repository</Trans>;
    case 'repository_changed':
      return <Trans>{where} is now a different repository</Trans>;
    case 'unreadable':
      return <Trans>Git data in {where} can't be read</Trans>;
    case 'lock_unreadable':
      return null;
  }
}

function PauseDetail({
  pause,
  where,
}: {
  readonly pause: FolderSyncPause;
  readonly where: ReactNode;
}) {
  const { lockedBranch, checkedOutBranch } = pause;
  switch (pause.kind) {
    case 'mismatch':
      return lockedBranch === null ? (
        <Trans>Check out the branch this brain syncs from and sync resumes on its own.</Trans>
      ) : (
        <Trans>
          Folder sync was enabled on <GitName name={lockedBranch} />. Check out{' '}
          <GitName name={lockedBranch} /> and sync resumes on its own.
        </Trans>
      );
    case 'ref_missing':
      if (lockedBranch === null || checkedOutBranch === null)
        return <Trans>It was deleted or merged.</Trans>;
      return (
        <Trans>
          Folder sync was enabled on <GitName name={lockedBranch} />, which was deleted or merged.{' '}
          {where} is on <GitName name={checkedOutBranch} /> now.
        </Trans>
      );
    case 'detached':
      return lockedBranch === null ? (
        <Trans>
          Folder sync needs a branch checked out. Check out a branch and sync resumes on its own.
        </Trans>
      ) : (
        <Trans>
          Folder sync needs a branch checked out. Check out <GitName name={lockedBranch} /> and sync
          resumes on its own.
        </Trans>
      );
    case 'busy':
      return <Trans>Folder sync waits until it finishes, then resumes on its own.</Trans>;
    case 'submodule':
      return (
        <Trans>
          Folder sync can't sync <GitName name={pause.path} />. Remove the submodule from the folder
          to resume.
        </Trans>
      );
    case 'git_removed':
      return (
        <Trans>
          Sync was paused when its Git data was removed. Resume to sync the folder as it is now.
          Edits you made here are merged in.
        </Trans>
      );
    case 'repository_changed':
      return (
        <Trans>
          Folder sync was enabled on another Git repository here. Put it back and sync resumes on
          its own.
        </Trans>
      );
    case 'unreadable':
      return <Trans>Folder sync resumes on its own once Git can read the repository again.</Trans>;
    case 'lock_unreadable':
      return null;
  }
}

function FooterIconButton({
  label,
  onClick,
  testId,
  children,
}: {
  readonly label: string;
  readonly onClick: () => void;
  readonly testId: string;
  readonly children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={label}
            data-testid={testId}
            onClick={onClick}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

export function FolderSyncPopover() {
  const folderSync = useFolderSync();
  if (folderSync?.kind !== 'paused' || isCloudHost()) return null;
  return <PausedFolderSync folderSync={folderSync} />;
}

function PausedFolderSync({
  folderSync,
}: {
  readonly folderSync: Extract<FolderSync, { readonly kind: 'paused' }>;
}) {
  const { t } = useLingui();
  const control = useFolderSyncSwitch(folderSync);
  const brain = useBrain();
  const openBrainSettings = useOpenBrainSettings();
  const [open, setOpen] = useState(false);
  const actionRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  useFocusNextWhenRemoved(triggerRef, popupRef);
  const wasConfirming = useRef(false);
  const { wayOut, confirming, problem } = control;
  const lockUnreadable = lockUnreadablePause(folderSync.pauses);

  useEffect(() => {
    if (confirming) cancelRef.current?.focus();
    else if (wasConfirming.current) actionRef.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);

  const folder = brain?.contentDir ?? '';
  const bridge = window.okDesktop;
  const label = t`Folder sync paused`;
  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) control.setConfirming(false);
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <Tooltip>
        <PopoverTrigger
          render={
            <TooltipTrigger
              render={
                <Button
                  ref={triggerRef}
                  variant="warning"
                  size="icon-sm"
                  className="shrink-0"
                  aria-label={label}
                  data-testid="folder-sync-indicator"
                />
              }
            />
          }
        >
          <FolderPause aria-hidden="true" className="size-4" />
        </PopoverTrigger>
        <TooltipContent hidden={open}>{label}</TooltipContent>
      </Tooltip>
      <PopoverContent
        ref={popupRef}
        align="end"
        aria-label={t`Folder sync`}
        data-testid="folder-sync-popover"
        className="w-88 gap-0 p-0"
      >
        <div className="flex flex-col gap-3 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="font-mono text-xs text-muted-foreground uppercase">
              <Trans>Folder sync</Trans>
            </span>
            <Badge variant="warning">
              <Trans>Paused</Trans>
            </Badge>
          </div>
          {lockUnreadable === undefined ? null : (
            <p className="font-medium">
              <LockUnreadableText pause={lockUnreadable} canSwitch={wayOut !== null} />
            </p>
          )}
          {(lockUnreadable === undefined ? folderSync.pauses : []).map((pause) => {
            const where = <Where pause={pause} folder={folder} />;
            return (
              <div key={`${pause.kind}:${pause.path}`} className="flex flex-col gap-1">
                <p className="font-medium">
                  <PauseTitle pause={pause} where={where} />
                </p>
                {confirming ? null : (
                  <p className="text-muted-foreground text-xs">
                    <PauseDetail pause={pause} where={where} />
                  </p>
                )}
              </div>
            );
          })}
          {wayOut === null ? null : confirming ? (
            <>
              <p className="-mt-2 text-muted-foreground text-xs">
                <FolderSyncConfirmCopy wayOut={wayOut} />
              </p>
              <div className="flex items-center gap-2">
                <Button
                  ref={cancelRef}
                  variant="outline-mono"
                  size="xs"
                  onClick={() => control.setConfirming(false)}
                >
                  <Trans>Cancel</Trans>
                </Button>
                <Button size="xs" onClick={() => control.confirm(wayOut)}>
                  <FolderSyncWayOutLabel wayOut={wayOut} />
                </Button>
              </div>
            </>
          ) : (
            <FolderSyncWayOutButton
              ref={actionRef}
              wayOut={wayOut}
              variant="outline-mono"
              size="xs"
              className="self-start"
              onClick={() => control.setConfirming(true)}
            />
          )}
          <p role="alert" className="text-destructive text-xs empty:sr-only">
            {problem === null ? null : <FolderSyncSwitchProblem problem={problem} />}
          </p>
        </div>
        <div className="flex items-center gap-1 border-t bg-muted/50 py-1.5 ps-3 pe-1.5">
          <span className="min-w-0 flex-1">
            <span dir="rtl" className="block truncate font-mono text-muted-foreground text-xs">
              <bdi dir="ltr" translate="no" title={escapeNameForDisplay(folder)}>
                {escapeNameForDisplay(folder)}
              </bdi>
            </span>
          </span>
          {bridge === undefined || folder === '' ? null : (
            <FooterIconButton
              label={revealInFileManagerLabel(bridge.platform)}
              testId="folder-sync-popover-open-folder"
              onClick={() => void bridge.shell.showItemInFolder(folder)}
            >
              <FolderOpen aria-hidden="true" className="size-3.5" />
            </FooterIconButton>
          )}
          <FooterIconButton
            label={t`Folder sync settings`}
            testId="folder-sync-popover-settings"
            onClick={() => {
              onOpenChange(false);
              openBrainSettings('folder-sync');
            }}
          >
            <Settings aria-hidden="true" className="size-3.5" />
          </FooterIconButton>
        </div>
      </PopoverContent>
    </Popover>
  );
}
