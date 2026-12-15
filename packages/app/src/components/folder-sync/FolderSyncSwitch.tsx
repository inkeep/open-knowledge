import { type FolderSync, isKnownFolderSyncPause } from '@inkeep/openknowledge-core/schemas/cc1';
import { Trans } from '@lingui/react/macro';
import { type ComponentProps, type RefObject, useLayoutEffect, useState } from 'react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { Button } from '@/components/ui/base-button';
import { getFolderSync } from '@/lib/folder-sync-store';
import {
  type FolderSyncSwitchAnswer,
  type FolderSyncWayOut,
  folderSyncWayOut,
  requestFolderSyncSwitch,
} from '@/lib/folder-sync-switch';
import {
  BranchList,
  FolderSyncPauseText,
  GitName,
  SyncBranchesInsteadLabel,
  SyncBranchesInsteadTitle,
} from './folder-sync-copy';

type SwitchProblem = Exclude<FolderSyncSwitchAnswer, { kind: 'switched' }>;

interface ShownProblem {
  readonly problem: SwitchProblem;
  readonly against: FolderSync | null;
}

export interface FolderSyncSwitch {
  readonly wayOut: FolderSyncWayOut | null;
  readonly confirming: boolean;
  readonly problem: SwitchProblem | null;
  readonly setConfirming: (open: boolean) => void;
  readonly confirm: (wayOut: FolderSyncWayOut) => void;
}

const FOCUSABLE =
  'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function neighboursOf(anchor: Element, removed: (element: Element) => boolean): HTMLElement[] {
  const scope =
    anchor.closest('[role="dialog"], [role="alertdialog"]') ?? anchor.ownerDocument.body;
  const candidates = [...scope.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (element) => !removed(element),
  );
  const following = candidates.filter(
    (element) => anchor.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING,
  );
  const preceding = candidates.filter(
    (element) => anchor.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_PRECEDING,
  );
  return [...following, ...preceding.reverse()];
}

export function focusFirstConnected(candidates: readonly HTMLElement[]): HTMLElement | undefined {
  for (const target of candidates) {
    if (!target.isConnected) continue;
    target.focus();
    if (target.ownerDocument.activeElement === target) return target;
  }
  return undefined;
}

export function useFocusNextWhenRemoved(
  anchorRef: RefObject<HTMLElement | null>,
  popupRef?: RefObject<HTMLElement | null>,
  neighboursRef?: RefObject<readonly HTMLElement[]>,
): void {
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (anchor === null) return;
    return () => {
      const removed = [anchor, popupRef?.current ?? null].filter((root) => root !== null);
      const inRemoved = (element: Element) => removed.some((root) => root.contains(element));
      const neighbours = neighboursOf(anchor, inRemoved);
      if (neighboursRef !== undefined) neighboursRef.current = neighbours;
      const ownerDocument = anchor.ownerDocument;
      const focused = ownerDocument.activeElement;
      if (focused !== null && focused !== ownerDocument.body && !inRemoved(focused)) return;
      queueMicrotask(() => {
        const now = ownerDocument.activeElement;
        if (now === null || now === ownerDocument.body || !now.isConnected)
          focusFirstConnected(neighbours);
      });
    };
  }, [anchorRef, popupRef, neighboursRef]);
}

export function useFolderSyncSwitch(folderSync: FolderSync | null): FolderSyncSwitch {
  const [confirming, setConfirming] = useState(false);
  const [shown, setShown] = useState<ShownProblem | null>(null);
  const wayOut = folderSyncWayOut(folderSync);
  if (confirming && wayOut === null) setConfirming(false);
  const confirm = (wayOut: FolderSyncWayOut) => {
    setConfirming(false);
    setShown(null);
    void requestFolderSyncSwitch(wayOut).then((answer) => {
      if (answer.kind !== 'switched') setShown({ problem: answer, against: getFolderSync() });
    });
  };
  return {
    wayOut,
    confirming,
    problem: shown !== null && shown.against === folderSync ? shown.problem : null,
    setConfirming,
    confirm,
  };
}

export function FolderSyncWayOutLabel({ wayOut }: { readonly wayOut: FolderSyncWayOut }) {
  switch (wayOut.action) {
    case 'resume':
      return <Trans>Resume sync</Trans>;
    case 'repair':
      return wayOut.branch === null ? (
        <Trans>Sync from the checked-out branches</Trans>
      ) : (
        <Trans>
          Sync from <GitName name={wayOut.branch} />
        </Trans>
      );
    case 'switch':
      return <SyncBranchesInsteadLabel branches={wayOut.branches} />;
  }
}

function DialogTitle({ wayOut }: { readonly wayOut: FolderSyncWayOut }) {
  switch (wayOut.action) {
    case 'resume':
      return <Trans>Resume sync?</Trans>;
    case 'repair':
      return wayOut.branch === null ? (
        <Trans>Sync from the checked-out branches?</Trans>
      ) : (
        <Trans>
          Sync from <GitName name={wayOut.branch} />?
        </Trans>
      );
    case 'switch':
      return <SyncBranchesInsteadTitle branches={wayOut.branches} />;
  }
}

export function FolderSyncWayOutButton({
  wayOut,
  ...button
}: { readonly wayOut: FolderSyncWayOut } & Omit<ComponentProps<typeof Button>, 'children'>) {
  return (
    <Button {...button}>
      <FolderSyncWayOutLabel wayOut={wayOut} />
    </Button>
  );
}

function RepairConfirmCopy({ branch }: { readonly branch: string | null }) {
  return branch === null ? (
    <Trans>
      This brain will sync from the checked-out branches. Pages whose files are missing on those
      branches are removed from this brain, unless you edited them while sync was paused. Those are
      kept and written into the folder.
    </Trans>
  ) : (
    <Trans>
      This brain will sync from <GitName name={branch} />. Pages whose files are missing on{' '}
      <GitName name={branch} /> are removed from this brain, unless you edited them while sync was
      paused. Those are kept and written into the folder.
    </Trans>
  );
}

export function FolderSyncConfirmCopy({ wayOut }: { readonly wayOut: FolderSyncWayOut }) {
  if (wayOut.action === 'repair') return <RepairConfirmCopy branch={wayOut.branch} />;
  if (wayOut.action === 'resume')
    return (
      <Trans>
        This brain will take the folder's files as they are now. Edits you made here since sync
        paused are merged in; where they conflict, both versions are kept. Files only in the folder
        are added. Pages that aren't in the folder are removed from this brain, unless you edited
        them while sync was paused.
      </Trans>
    );
  const { branches } = wayOut;
  return (
    <Trans>
      This brain will take the files on <BranchList branches={branches} />. Edits you made here
      since sync paused are merged in; where they conflict, both versions are kept. Files only on{' '}
      <BranchList branches={branches} /> are added. Pages that aren't on{' '}
      <BranchList branches={branches} /> are removed from this brain, unless you edited them while
      sync was paused.
    </Trans>
  );
}

export function FolderSyncSwitchDialog({
  control,
  finalFocus,
}: {
  readonly control: FolderSyncSwitch;
  readonly finalFocus?: ComponentProps<typeof AlertDialogContent>['finalFocus'];
}) {
  const { wayOut, confirming, setConfirming, confirm } = control;
  if (wayOut === null) return null;
  return (
    <AlertDialog open={confirming} onOpenChange={setConfirming}>
      <AlertDialogContent data-testid="folder-sync-switch-dialog" finalFocus={finalFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            <DialogTitle wayOut={wayOut} />
          </AlertDialogTitle>
          <AlertDialogDescription>
            <FolderSyncConfirmCopy wayOut={wayOut} />
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>
            <Trans>Cancel</Trans>
          </AlertDialogCancel>
          <AlertDialogAction onClick={() => confirm(wayOut)}>
            <FolderSyncWayOutLabel wayOut={wayOut} />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function FolderSyncSwitchProblem({ problem }: { readonly problem: SwitchProblem }) {
  switch (problem.kind) {
    case 'refused': {
      const known = problem.reasons.filter(isKnownFolderSyncPause);
      return (
        <>
          <Trans>Nothing changed.</Trans>{' '}
          {known.map((pause) => (
            <span key={`${pause.kind}:${pause.path}`}>
              <FolderSyncPauseText pause={pause} />{' '}
            </span>
          ))}
          {known.length < problem.reasons.length ? (
            <span>
              <Trans>
                Sync is paused for a reason this version of OpenKnowledge doesn't recognize. Update
                OpenKnowledge to see why.
              </Trans>
            </span>
          ) : null}
        </>
      );
    }
    case 'not-checked-out':
      return (
        <Trans>
          Nothing changed: <GitName name={problem.branch} /> is no longer checked out.
        </Trans>
      );
    case 'may-have-applied':
      return (
        <Trans>
          The switch didn't answer in time and may still finish. If sync is still paused in a
          moment, try again.
        </Trans>
      );
    case 'failed':
      return <Trans>Couldn't switch the brain to the checked-out branch. Try again.</Trans>;
  }
}
