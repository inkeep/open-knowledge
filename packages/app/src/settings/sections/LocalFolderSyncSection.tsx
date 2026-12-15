import type { FolderSyncPause, FolderSyncRepository } from '@inkeep/openknowledge-core/schemas/cc1';
import { Trans } from '@lingui/react/macro';
import { type RefObject, useRef } from 'react';
import {
  type FolderSyncSwitch,
  FolderSyncSwitchDialog,
  FolderSyncSwitchProblem,
  FolderSyncWayOutButton,
  focusFirstConnected,
  useFocusNextWhenRemoved,
  useFolderSyncSwitch,
} from '@/components/folder-sync/FolderSyncSwitch';
import {
  FolderSyncPauseText,
  GitName,
  LockUnreadableText,
  lockUnreadablePause,
} from '@/components/folder-sync/folder-sync-copy';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/base-badge';
import { useFolderSync } from '@/lib/folder-sync-store';
import { type FolderSyncWayOut, folderSyncFollowsGit } from '@/lib/folder-sync-switch';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsRowLabel,
} from '@/settings/kit/settings-action-row';
import { SETTINGS_ROW_DESCRIPTION_CLASS } from '@/settings/kit/settings-row-classes';

function RepositoryBranches({ repository }: { readonly repository: FolderSyncRepository }) {
  const { path, lockedBranch, checkedOutBranch } = repository;
  return (
    <li className="flex min-w-0 flex-col gap-1" data-repository-path={path}>
      {path === '' ? null : <GitName name={path} />}
      <dl className="grid grid-cols-[minmax(6rem,max-content)_minmax(0,1fr)] gap-x-4 gap-y-1">
        <dt className="text-muted-foreground">
          <Trans>Syncs from</Trans>
        </dt>
        <dd>
          {lockedBranch === null ? (
            <span>
              <Trans>Doesn't sync from a branch yet</Trans>
            </span>
          ) : (
            <GitName name={lockedBranch} />
          )}
        </dd>
        {checkedOutBranch !== null && checkedOutBranch === lockedBranch ? null : (
          <>
            <dt className="text-muted-foreground">
              <Trans>Checked out</Trans>
            </dt>
            <dd>
              {checkedOutBranch === null ? (
                <span className="text-muted-foreground">
                  <Trans>None</Trans>
                </span>
              ) : (
                <GitName name={checkedOutBranch} />
              )}
            </dd>
          </>
        )}
      </dl>
    </li>
  );
}

function BranchPauseText({ pause }: { readonly pause: FolderSyncPause }) {
  if (pause.kind === 'ref_missing') {
    return (
      <>
        <span>
          {pause.path === '' ? (
            <span>
              <Trans>The folder</Trans>
            </span>
          ) : (
            <GitName name={pause.path} />
          )}
        </span>
        : <FolderSyncPauseText pause={pause} />
      </>
    );
  }
  if (pause.kind === 'detached' && pause.lockedBranch !== null) {
    return (
      <>
        {pause.path === '' ? null : (
          <span>
            <GitName name={pause.path} />:{' '}
          </span>
        )}
        <span>
          <Trans>
            Folder sync needs a branch checked out. Check out <GitName name={pause.lockedBranch} />{' '}
            and sync resumes on its own.
          </Trans>
        </span>
      </>
    );
  }
  return <FolderSyncPauseText pause={pause} />;
}

function WayOutButton({
  ref,
  neighboursRef,
  wayOut,
  control,
}: {
  readonly ref: RefObject<HTMLButtonElement | null>;
  readonly neighboursRef: RefObject<readonly HTMLElement[]>;
  readonly wayOut: FolderSyncWayOut;
  readonly control: FolderSyncSwitch;
}) {
  useFocusNextWhenRemoved(ref, undefined, neighboursRef);
  return (
    <FolderSyncWayOutButton
      ref={ref}
      wayOut={wayOut}
      variant="outline-mono"
      size="sm"
      className="h-auto min-h-7 max-w-full whitespace-normal"
      onClick={() => control.setConfirming(true)}
    />
  );
}

export function LocalFolderSyncSection() {
  const folderSync = useFolderSync();
  const control = useFolderSyncSwitch(folderSync);
  const wayOutRef = useRef<HTMLButtonElement>(null);
  const afterWayOut = useRef<readonly HTMLElement[]>([]);
  if (folderSync === null || !folderSyncFollowsGit(folderSync)) return null;
  const pauses = folderSync.kind === 'paused' ? folderSync.pauses : [];
  const { wayOut, problem } = control;
  const lockUnreadable = lockUnreadablePause(pauses);
  return (
    <SettingsActionGroup>
      <SettingsActionRow entry={null} action={null}>
        <div className="flex items-center justify-between gap-3">
          <SettingsRowLabel label={<Trans>Git branches</Trans>} />
          {folderSync.kind === 'paused' ? (
            <Badge variant="warning">
              <Trans>Paused</Trans>
            </Badge>
          ) : null}
        </div>
        <div className="mt-3 flex min-w-0 flex-col gap-3">
          <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>
            {folderSync.repositories.length === 1 ? (
              <Trans>Folder sync follows one branch. Checking out another pauses it.</Trans>
            ) : (
              <Trans>
                Folder sync follows one branch in each repository. Checking out another pauses it.
              </Trans>
            )}
          </p>
          <ul className="flex flex-col gap-2 text-sm" data-testid="local-folder-sync-branches">
            {folderSync.repositories.map((repository) => (
              <RepositoryBranches key={repository.path} repository={repository} />
            ))}
          </ul>
          <div
            role="status"
            aria-atomic="true"
            className={folderSync.kind === 'paused' ? undefined : 'sr-only'}
          >
            {folderSync.kind === 'paused' ? (
              <Alert role="none" variant="warning" className="text-start">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex min-w-0 basis-48 grow flex-col gap-1">
                    {lockUnreadable === undefined ? (
                      pauses.map((pause) => (
                        <p key={`${pause.kind}:${pause.path}`}>
                          <BranchPauseText pause={pause} />
                        </p>
                      ))
                    ) : (
                      <p>
                        <LockUnreadableText pause={lockUnreadable} canSwitch={wayOut !== null} />
                      </p>
                    )}
                  </div>
                  {wayOut === null ? null : (
                    <WayOutButton
                      ref={wayOutRef}
                      neighboursRef={afterWayOut}
                      wayOut={wayOut}
                      control={control}
                    />
                  )}
                </div>
              </Alert>
            ) : null}
          </div>
        </div>
        <p role="alert" className="text-sm text-destructive empty:sr-only">
          {problem === null ? null : <FolderSyncSwitchProblem problem={problem} />}
        </p>
      </SettingsActionRow>
      <FolderSyncSwitchDialog
        control={control}
        finalFocus={() => {
          const wayOutButton = wayOutRef.current;
          if (wayOutButton?.isConnected === true) return wayOutButton;
          return focusFirstConnected(afterWayOut.current) ?? true;
        }}
      />
    </SettingsActionGroup>
  );
}
